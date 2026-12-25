import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client"
import { withDeadline } from "./deadline.js"
import { hostBackgroundIdle, notificationSession } from "./host-background-work.js"
import type { HostLocation } from "./host-types.js"
import { TransportOwnership } from "./transport-ownership.js"

const key = (location: HostLocation) => JSON.stringify([location.directory, location.workspaceID ?? null])

function pending(queue: readonly { id: string; sessionID: string }[], sessionID: string) {
  if (!Array.isArray(queue) || queue.length > 16384) throw Error("Invalid conversation queue")
  const ids = new Set<string>()
  for (const item of queue) {
    if (item?.sessionID !== sessionID || typeof item.id !== "string" || !item.id || ids.has(item.id))
      throw Error("Invalid conversation queue")
    ids.add(item.id)
  }
  return ids.size > 0
}

/** The server has no TUI family cache. Enumerate children across locations and
 * require an empty inbox of permissions and forms for every member. */
export async function conversationIdle(client: OpenCodeClient, root: string, home: HostLocation, signal: AbortSignal,
  members: Set<string>) {
  const family = [root]
  const locations = new Map([[key(home), home]])
  members.add(root)
  const seen = new Set(family)
  for (const sessionID of family) {
    signal.throwIfAborted()
    if (pending(await client.permission.list({ sessionID }, { signal }), sessionID)) return false
    signal.throwIfAborted()
    if (pending(await client.session.form.list({ sessionID }, { signal }), sessionID)) return false
    let cursor: string | undefined
    const cursors = new Set<string>()
    do {
      signal.throwIfAborted()
      const page = await client.session.list({ parentID: sessionID, limit: 100, cursor }, { signal })
      if (!Array.isArray(page.data) || page.data.length > 100 || !page.cursor || typeof page.cursor !== "object" || Array.isArray(page.cursor))
        throw Error("Invalid conversation page")
      for (const child of page.data) {
        if (typeof child.id !== "string" || !child.id || seen.has(child.id) || child.parentID !== sessionID
          || typeof child.location.directory !== "string" || !child.location.directory || seen.size >= 16384)
          throw Error("Invalid conversation family")
        seen.add(child.id)
        members.add(child.id)
        family.push(child.id)
        locations.set(key(child.location), child.location)
      }
      cursor = page.cursor.next ?? undefined
      if (cursor !== undefined && (typeof cursor !== "string" || !cursor || cursors.has(cursor) || !page.data.length))
        throw Error("Invalid family cursor")
      if (cursor) cursors.add(cursor)
    } while (cursor)
  }
  return hostBackgroundIdle(client, [...locations.values()], family, signal)
}

interface Grant {
  owner: SessionYolo
  home: string
  abort: AbortController
  seq: number
  revision: number
  completed: boolean
  members: Set<string>
  locations: Set<SessionYolo>
  reading?: boolean
  timer?: ReturnType<typeof setTimeout>
}
interface Service { grants: Map<string, Grant>; peers: Set<SessionYolo> }
const registryKey = Symbol.for("opencode-reviewer.session-yolo.v1")
const shared = globalThis as typeof globalThis & { [registryKey]?: Map<string, Service> }
const services = shared[registryKey] ??= new Map<string, Service>()

/** The root's home owns expiration. Other location runtimes share the same
 * revocable object identity, even across review engine replacements. */
export class SessionYolo {
  private service: Service
  private reads = new TransportOwnership()
  constructor(private directory: string, private home: HostLocation, private client: () => OpenCodeClient | undefined,
    private changed: (root: string) => void) {
    this.service = services.get(directory) ?? { grants: new Map(), peers: new Set() }
    services.set(directory, this.service)
    this.service.peers.add(this)
  }
  get any() { return this.service.grants.size > 0 }
  token(root: string, location?: HostLocation): object | undefined {
    const grant = this.service.grants.get(root)
    if (grant && location && grant.home === key(location)) {
      grant.locations.add(this)
      return grant
    }
  }
  /** The command can arrive after root success while a child still needs a
   * decision. An already quiet conversation must instead arm for the next run. */
  async finishing(root: string, parent: AbortSignal) {
    const client = this.client()
    if (!client) throw Error("YOLO unavailable")
    return withDeadline(parent, 5000, signal => this.reads.track((async () => {
      const session = await client.session.get({ sessionID: root }, { signal })
      signal.throwIfAborted()
      if (session.id !== root || session.parentID || key(session.location) !== key(this.home)) throw Error("YOLO root changed")
      return session.outcome === "succeeded" && !await conversationIdle(client, root, this.home, signal, new Set())
    })()), "Conversation activity")
  }
  set(root: string, enabled: boolean, finishing = false) {
    const grant = this.service.grants.get(root)
    if (!!grant === enabled) return
    if (grant) {
      this.service.grants.delete(root)
      clearTimeout(grant.timer)
      grant.abort.abort()
    } else {
      if (this.service.grants.size >= 256 || !this.service.peers.has(this)) throw Error("YOLO unavailable")
      const next: Grant = { owner: this, home: key(this.home), abort: new AbortController(),
        members: new Set([root]), locations: new Set([this]), seq: -1, revision: 0, completed: finishing }
      this.service.grants.set(root, next)
      if (finishing) this.check(root, next)
    }
    for (const peer of this.service.peers) peer.changed(root)
  }
  invalidate() {
    for (const [root, grant] of this.service.grants) if (grant.locations.has(this)) this.set(root, false)
  }
  event(event: OpenCodeEvent) {
    const id = notificationSession(event)
    for (const [root, grant] of this.service.grants) {
      if (grant.owner !== this) continue
      if (id === root && (event.type === "session.deleted" || event.type === "session.moved")) {
        this.set(root, false)
        continue
      }
      if (id === root && (event.type === "session.execution.started" || event.type === "session.execution.succeeded"
        || event.type === "session.execution.failed" || event.type === "session.execution.interrupted")) {
        if (event.durable.aggregateID !== root || event.durable.seq <= grant.seq) continue
        grant.seq = event.durable.seq
        grant.revision++
        if (event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
          this.set(root, false)
          continue
        }
        grant.completed = event.type === "session.execution.succeeded"
        if (grant.completed) this.check(root, grant)
      } else if (grant.completed && (!id || grant.members.has(id) || event.type === "session.created" || event.type === "session.moved")) {
        grant.revision++
      }
    }
  }
  private check(root: string, grant: Grant) {
    if (grant.reading || grant.abort.signal.aborted || !grant.completed) return
    const client = this.client()
    if (!client) return this.set(root, false)
    clearTimeout(grant.timer)
    grant.reading = true
    const revision = grant.revision
    const members = new Set([root])
    grant.members = members
    let physical: Promise<boolean> | undefined
    const read = withDeadline(grant.abort.signal, 5000, signal => {
      physical = conversationIdle(client, root, this.home, signal, members)
      return physical
    }, "Conversation completion").then(idle => {
      if (idle && revision === grant.revision && !grant.abort.signal.aborted) this.set(root, false)
    }, () => {
      if (!grant.abort.signal.aborted && revision === grant.revision) this.set(root, false)
    }).finally(async () => {
      await physical?.catch(() => {})
      grant.reading = false
      if (!grant.abort.signal.aborted && grant.completed) grant.timer = setTimeout(() => this.check(root, grant), 500)
    })
    this.reads.track(read)
  }
  dispose() {
    this.invalidate()
    this.service.peers.delete(this)
    if (!this.service.peers.size) services.delete(this.directory)
    return this.reads.settled()
  }
}
