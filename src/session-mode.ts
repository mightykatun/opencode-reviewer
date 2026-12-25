import { constants, type BigIntStats } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { createHash } from "node:crypto"
import path from "node:path"
import { remainingTime, reviewStage, withDeadline } from "./deadline.js"
import type { SessionAncestry, AncestryRead } from "./session-ancestry.js"
import { privateRecordDirectory, readPrivateRecord, syncPrivateDirectory, validPrivateRecord, writePrivateRecord } from "./private-record.js"

const MAX_MODE_READS = 2
const MODE_READ_MS = 5000
interface ModeRead {
  wait?: Promise<void>
  physical?: Promise<unknown>
  obsolete?: boolean
  settled: boolean
  finished: boolean
}
interface ModeSlot {
  read: ModeRead
  admit(): void
  cancel(): void
}

type ModeStatus = "enabled" | "disabled" | "unavailable"
type ModeListener = (root: string, reason: "mode" | "unavailable") => void
type ModeRecord = { enabled: boolean; identity?: string }
type ModeValue = { status: ModeStatus; identity?: string }

// A service can load the server bundle more than once. Keep only subscribed
// runtimes and outstanding writes in the registry, never idle root records.
interface ModeDirectory {
  peers: Set<SessionModes>
  writes: Map<string, Promise<void>>
}
const registryKey = Symbol.for("opencode-reviewer.session-mode.v1")
const shared = globalThis as typeof globalThis & { [registryKey]?: Map<string, ModeDirectory> }
const directories = shared[registryKey] ??= new Map<string, ModeDirectory>()

export interface SessionModeGate {
  root(sessionID: string, signal: AbortSignal): AncestryRead
  load(root: string, signal: AbortSignal): Promise<void>
  enabled(root: string): boolean
  status?(root: string): ModeStatus
  prepare?(root: string, signal: AbortSignal): Promise<(() => boolean) | undefined>
  forget?(root: string): void
}
export interface ModeStore {
  readonly directory?: string
  readonly requiresHome?: boolean
  key?(root: string): string
  readVersioned?(root: string, signal: AbortSignal): Promise<ModeRecord>
  read(root: string, signal: AbortSignal): Promise<boolean>
  write(root: string, enabled: boolean): Promise<void>
  flush(): Promise<void>
}

function version(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

/** Independent root records avoid overwriting another conversation's updates. */
export class SessionModeStore implements ModeStore {
  private pending = Promise.resolve()
  constructor(readonly directory: string, private host: string | ((root: string) => string | undefined)) {
    if (!path.isAbsolute(directory) || path.normalize(directory) !== directory || directory.includes("\0")) throw new Error("Session mode directory must be absolute and normalized")
  }
  get requiresHome() { return typeof this.host !== "string" }
  key(root: string) {
    const host = typeof this.host === "string" ? this.host : this.host(root)
    if (host === undefined) throw new Error("Session mode root location unavailable")
    const key = createHash("sha256").update(JSON.stringify([host, root])).digest("hex")
    return path.join(this.directory, `${key}.json`)
  }
  async read(root: string, signal: AbortSignal): Promise<boolean> {
    return (await this.readVersioned(root, signal)).enabled
  }
  async readVersioned(root: string, signal: AbortSignal): Promise<ModeRecord> {
    signal.throwIfAborted()
    const name = this.key(root)
    const absent = { enabled: true, identity: `${name}:absent` }
    if (!await privateRecordDirectory(this.directory, false, "mode", signal)) { signal.throwIfAborted(); return absent }
    const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error })
    if (!file) { signal.throwIfAborted(); return absent }
    try {
      signal.throwIfAborted()
      const revision = version(await file.stat({ bigint: true }))
      const stat = await file.stat()
      signal.throwIfAborted()
      if (!validPrivateRecord(stat, 1024)) throw new Error("Invalid session mode record")
      const buffer = await readPrivateRecord(file, 1025, signal)
      signal.throwIfAborted()
      if (buffer.length !== stat.size || revision !== version(await lstat(name, { bigint: true }))) {
        throw new Error("Session mode record changed")
      }
      signal.throwIfAborted()
      const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer))
      if (!value || Array.isArray(value) || Object.keys(value).length !== 2 || value.version !== 1 || typeof value.enabled !== "boolean") {
        throw new Error("Invalid session mode record")
      }
      return { enabled: value.enabled, identity: `${name}:${revision}` }
    } finally { await file.close() }
  }
  async write(root: string, enabled: boolean): Promise<void> {
    const file = this.key(root)
    this.pending = this.pending.catch(() => {}).then(async () => {
      await privateRecordDirectory(this.directory, true, "mode")
      await writePrivateRecord(file, JSON.stringify({ version: 1, enabled }))
      await syncPrivateDirectory(this.directory)
    })
    return this.pending
  }
  flush() { return this.pending }
}

/** Only metadata needed to establish ownership is read before this gate opens. */
export class SessionModes implements SessionModeGate {
  private values = new Map<string, ModeValue>()
  private listeners = new Set<ModeListener>()
  private writes = new Map<string, Promise<void>>()
  private reads = new Map<string, ModeRead>()
  private loadQueue = new Map<string, ModeSlot>()
  private refreshQueue = new Map<string, ModeSlot>()
  private refreshes = new Map<string, { before: ModeValue; end: number; wait: Promise<void> }>()
  constructor(private store: ModeStore, private ancestry: Pick<SessionAncestry, "root" | "deleted" | "confirmRoot">,
    private readonly revokeUncached?: (root: string) => void) {}
  private directory() {
    const key = this.store.directory
    if (!key) return
    let directory = directories.get(key)
    if (!directory) {
      directory = { peers: new Set(), writes: new Map() }
      directories.set(key, directory)
    }
    return directory
  }
  private release(directory?: ModeDirectory) {
    if (directory && !directory.peers.size && !directory.writes.size) directories.delete(this.store.directory!)
  }
  subscribe(listener: ModeListener) {
    const directory = this.directory()
    directory?.peers.add(this)
    this.listeners.add(listener)
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size) return
      directory?.peers.delete(this)
      this.release(directory)
    }
  }
  private notify(root: string, reason: "mode" | "unavailable", changed?: ModeListener) {
    for (const listener of this.listeners) {
      try { listener(root, reason) } catch {}
    }
    if (changed && !this.listeners.has(changed)) changed(root, reason)
  }
  root(sessionID: string, signal: AbortSignal): AncestryRead { return this.ancestry.root(sessionID, signal) }
  async load(root: string, parent: AbortSignal) {
    parent.throwIfAborted()
    if (this.status(root) !== "unavailable") return
    const pending = this.pending(root)
    if (pending?.obsolete) throw new Error("Previous mode read still draining")
    if (pending) {
      await withDeadline(parent, MODE_READ_MS, () => pending.wait!, "Session mode loading")
      if (this.status(root) === "unavailable") throw Error("Session mode unavailable")
      return
    }
    return this.readMode(root, parent)
  }
  private pending(root: string) {
    return this.reads.get(root) ?? this.loadQueue.get(root)?.read ?? this.refreshQueue.get(root)?.read
  }
  /** Re-read after any earlier poll. A move, failure or switch retires the
   * cached object permanently, including a disable followed by an enable. */
  async prepare(root: string, parent: AbortSignal, additionalCheck?: () => boolean): Promise<(() => boolean) | undefined> {
    const before = this.values.get(root)
    const authorized = () => this.enabled(root) && (!additionalCheck || additionalCheck())
    if (!before || !authorized()) return
    const current = () => !parent.aborted && this.values.get(root) === before && authorized()
    try {
      return await withDeadline(parent, MODE_READ_MS, async signal => {
        const pending = this.pending(root)
        if (pending) await pending.wait
        signal.throwIfAborted()
        if (!current() || this.pending(root)) return
        await this.refreshRoot(root, before, signal)
        if (current()) return current
      }, "Session mode verification")
    } catch {
      parent.throwIfAborted()
      if (this.values.get(root) === before) {
        this.values.set(root, { status: "unavailable" })
        this.notify(root, "unavailable")
      }
    }
  }
  private readMode(root: string, parent: AbortSignal, changed?: ModeListener) {
    const read: ModeRead = { settled: true, finished: false }
    const before = this.values.get(root)
    let wake!: () => void
    const permit = new Promise<void>(resolve => { wake = resolve })
    const admit = () => {
      this.reads.set(root, read)
      wake()
    }
    const queue = changed ? this.refreshQueue : this.loadQueue
    const slot = { read, admit, cancel: () => {
      read.obsolete = true
      wake()
    } }
    queue.set(root, slot)
    const publish = (record?: ModeRecord) => {
      if (parent.aborted || read.obsolete || this.values.get(root) !== before) return
      const status = !record ? "unavailable" : record.enabled ? "enabled" : "disabled"
      if (before?.status === status && (status !== "enabled" || before.identity === record?.identity)) return
      this.values.set(root, { status, identity: record?.identity })
      if (changed && before) this.notify(root, record ? "mode" : "unavailable", changed)
    }
    read.wait = withDeadline(parent, MODE_READ_MS, async signal => {
      await permit
      signal.throwIfAborted()
      if (read.obsolete || this.values.get(root) !== before) return
      read.settled = false
      const worker = Promise.resolve().then(async () => {
        const saving = this.store.directory ? directories.get(this.store.directory)?.writes.get(root) : this.writes.get(root)
        if (saving) await saving.catch(() => {})
        await this.ancestry.confirmRoot(root, signal, !!this.store.requiresHome)
        reviewStage(signal, changed ? "Session mode refresh" : "Session mode loading")
        if (read.obsolete || this.values.get(root) !== before) return
        if (this.store.readVersioned) return this.store.readVersioned(root, signal)
        return { enabled: await this.store.read(root, signal) }
      })
      read.physical = worker
      const settled = () => { read.settled = true; this.releaseRead(root, read) }
      void worker.then(settled, settled)
      return worker
    }, changed ? "Session mode refresh" : "Session mode loading").then(publish, error => {
      if (!changed) throw error
      publish()
    }).finally(() => {
      if (queue.get(root) === slot) queue.delete(root)
      wake()
      read.finished = true
      this.releaseRead(root, read)
    })
    this.fillSlots()
    return read.wait
  }
  private releaseRead(root: string, read: ModeRead) {
    if (read.finished && read.settled && this.reads.get(root) === read) {
      this.reads.delete(root)
      this.fillSlots()
    }
  }
  private fillSlots() {
    this.admitQueued(this.loadQueue)
    this.admitQueued(this.refreshQueue)
  }
  private admitQueued(queue: Map<string, ModeSlot>) {
    for (const [root, slot] of queue) {
      if (this.reads.size >= MAX_MODE_READS) break
      if (this.reads.has(root)) continue
      queue.delete(root)
      const value = this.values.get(root)
      if (value) {
        this.values.delete(root)
        this.values.set(root, value)
      }
      slot.admit()
    }
  }
  status(root: string): ModeStatus {
    const value = this.values.get(root), refresh = this.refreshes.get(root)
    if (!value || (refresh?.before === value && performance.now() >= refresh.end)) return "unavailable"
    return value.status
  }
  enabled(root: string) { return this.status(root) === "enabled" }
  forget(root: string) {
    this.values.delete(root)
    const read = this.reads.get(root)
    if (read) read.obsolete = true
    for (const queue of [this.loadQueue, this.refreshQueue]) {
      queue.get(root)?.cancel()
      queue.delete(root)
    }
  }
  private refreshRoot(root: string, before: ModeValue, parent: AbortSignal, changed: ModeListener = () => {}) {
    const end = performance.now() + Math.min(MODE_READ_MS, remainingTime(parent))
    const wait = this.readMode(root, parent, changed).finally(() => this.refreshes.delete(root))
    this.refreshes.set(root, { before, end, wait })
    return wait
  }
  /** Each active root has one logical refresh budget including its wait for a
   * physical slot. Serviced roots move behind skipped roots on the next tick. */
  refresh(parent: AbortSignal, active: ReadonlySet<string>, changed?: ModeListener) {
    for (const root of this.values.keys()) if (!active.has(root)) this.forget(root)
    if (parent.aborted) return
    for (const [root, before] of [...this.values]) {
      if (!active.has(root) || this.refreshes.has(root) || this.writes.has(root) || this.loadQueue.has(root)) continue
      void this.refreshRoot(root, before, parent, changed)
    }
  }
  private broadcast(root: string, value: ModeValue, key?: string, moved = false) {
    const directory = this.store.directory ? directories.get(this.store.directory) : undefined
    const affected = new Set([this, ...(directory?.peers ?? [])])
    for (const peer of affected) {
      if (moved) peer.ancestry.deleted(root)
      if (!peer.values.has(root) && !peer.pending(root)) {
        affected.delete(peer)
        continue
      }
      peer.forget(root)
      let next = value
      if (key !== undefined) {
        // A peer with an unproven home must resolve it before accepting a positive.
        let matches = false
        try { matches = peer.store.key?.(root) === key } catch {}
        if (!matches) next = { status: "unavailable" }
      }
      peer.values.set(root, next)
    }
    // Revoke every outstanding proof before any listener can observe the change.
    // A terminal tool event can still be pending after the last permission
    // released its cached mode. Never repopulate a peer's cache to notify it.
    if (value.status !== "enabled") for (const peer of directory?.peers ?? []) {
      if (affected.has(peer)) continue
      try { peer.revokeUncached?.(root) } catch { /* Continue revoking the other peers. */ }
    }
    for (const peer of affected) peer.notify(root, peer.status(root) === "unavailable" ? "unavailable" : "mode")
  }
  /** Read and start the write in one turn after any other terminal's write. */
  async toggle(root: string, signal: AbortSignal) {
    for (;;) {
      await this.load(root, signal)
      signal.throwIfAborted()
      const saving = this.store.directory ? directories.get(this.store.directory)?.writes.get(root) : this.writes.get(root)
      if (saving) {
        await saving
        continue
      }
      const current = this.status(root)
      if (current === "unavailable") throw Error("Session mode unavailable")
      const enabled = current === "disabled"
      await this.set(root, enabled)
      return enabled
    }
  }
  async set(root: string, enabled: boolean): Promise<void> {
    const key = this.store.key?.(root)
    const directory = this.directory()
    const writes = directory?.writes ?? this.writes
    const previous = writes.get(root)
    const before = this.values.get(root)
    const alreadyEnabled = enabled && !previous && this.enabled(root)
    const read = this.store.readVersioned?.bind(this.store)
    const check = alreadyEnabled && read
    const pending: ModeValue = { status: enabled && before?.status !== "disabled" ? "unavailable" : "disabled" }
    if (!check) this.values.set(root, pending)
    const save = async () => {
      if (previous) try { await previous } catch {}
      if (check) {
        const current = await check(root, new AbortController().signal)
        if (current.enabled && current.identity === before?.identity && this.values.get(root) === before) return
      }
      if (this.store.key?.(root) !== key) throw Error("Session mode root changed")
      await this.store.write(root, enabled)
      if (!enabled || writes.get(root) !== saving) return
      const record = await read?.(root, new AbortController().signal)
      if (record && !record.enabled) throw Error("Session mode changed")
      if (writes.get(root) !== saving) return
      const local = this.values.get(root)
      if (local && local !== (check ? before : pending)) return
      if (alreadyEnabled && !record) {
        if (local) this.values.set(root, before!)
        return
      }
      this.broadcast(root, { status: "enabled", identity: record?.identity }, key)
    }
    const saving: Promise<void> = save()
    writes.set(root, saving)
    this.writes.set(root, saving)
    if (!enabled) this.broadcast(root, pending)
    try { await saving }
    catch (error) {
      if (writes.get(root) === saving) this.broadcast(root, { status: "unavailable" })
      throw error
    } finally {
      if (writes.get(root) === saving) writes.delete(root)
      if (this.writes.get(root) === saving) this.writes.delete(root)
      this.release(directory)
    }
  }
  deleted(id: string) { this.broadcast(id, { status: "unavailable" }, undefined, true) }
  async flush() {
    await Promise.allSettled(this.writes.values())
    await this.store.flush()
  }
  /** Optional cross-terminal refresh work, outside critical mode-write drains. */
  async refreshSettled() {
    await Promise.allSettled([...this.refreshes.values()].map(refresh => refresh.wait))
    await Promise.allSettled([...this.reads.values()].map(read => read.physical))
  }
}
