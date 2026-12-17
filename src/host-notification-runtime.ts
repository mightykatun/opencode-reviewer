import type { PermissionRequest } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, createRoot, untrack } from "solid-js"
import type { View, RequestIdentity } from "./controller.js"
import type { HostRequest } from "./host-types.js"
import type { PluginLifecycle } from "./plugin-lifecycle.js"
import { atLocation, type ReviewLocation } from "./host-locations.js"
import { hostPermissionIdentities, nativeObservationLimit } from "./host-queue.js"
import { refreshNativeFamilies } from "./host-native-observations.js"
import { setupHostNotifications, type HostNotificationOptions, type ViewerNotifications } from "./host-notifications.js"
import { PendingRefresh } from "./pending-refresh.js"
import { conversationRoot } from "./route-approval.js"
import { TransportOwnership } from "./transport-ownership.js"
import { SessionAncestry, type AncestryReader } from "./session-ancestry.js"
import { notificationEvent, notificationSession, notificationWorkEvent } from "./host-background-work.js"
import type { ViewerCache } from "./viewer-cache.js"

/** Native cache data supplies notification identity, not review provenance. */
function request(value: PermissionRequest): HostRequest {
  return { id: value.id, sessionID: value.sessionID, action: value.action, resources: [...value.resources],
    ...(value.source ? { source: { assistantID: value.source.messageID, id: value.source.id } } : {}) }
}

/** Merge scoped reviewer views with this viewer's native queues and event births. */
export function setupHostNotificationOnly(ctx: Plugin.Context, state: ViewerNotifications, life: PluginLifecycle,
  records: { location: ReviewLocation
    cache: ViewerCache
    nativeQueue: HostNotificationOptions["nativeQueue"]
    root?: AncestryReader
    project(request: HostRequest): View<HostRequest>
    openHistory?: HostNotificationOptions["openHistory"]
    checkpoint?: HostNotificationOptions["checkpoint"]
  }) {
  const { location, cache } = records
  const abort = new AbortController()
  const signal = AbortSignal.any([life.signal, abort.signal])
  const reads = new TransportOwnership()
  const deleted = new Set<string>()
  let visited: string | undefined
  let revision = 0, stopped = false
  let views: View<HostRequest>[] = []
  let native: HostRequest[] = []
  let healthyRoots: ReadonlySet<string> = new Set()
  let healthAt = 0
  const formHealth = new Map<string, number>()
  const formRefreshes = new Map<string, { refresh: PendingRefresh<boolean>; busy: boolean; members: readonly string[]; generation: number }>()
  let formRoots: ReadonlySet<string> = new Set()
  let globalFormsUntil = 0
  const owned = <T>(work: Promise<T>) => reads.track(work)
  const settled = () => reads.settled()
  // A family can span locations, for example a subagent moved into a worktree.
  // Its sessions are read wherever they live. The root's location owns them.
  const session = (id: string) => {
    if (deleted.has(id)) return
    const value = ctx.data.session.get(id)
    return value?.id === id ? value : undefined
  }
  /** A known root decides by its own location. Otherwise the observed location does. */
  const here = (id: string, observed: unknown) => {
    const root = conversationRoot(id, session), value = root ? session(root) : undefined
    return atLocation(value ? value.location : observed, location)
  }
  const ancestry = new SessionAncestry((id, signal) => owned(cache.client.session.get({ sessionID: id }, { signal })))
  const resolveRoot: AncestryReader = records.root ?? ((id, parent) => ancestry.root(id, parent))
  const notifications = setupHostNotifications(ctx, state, {
    location, client: cache.client, signal, nativeQueue: records.nativeQueue, resolveRoot, openHistory: records.openHistory, checkpoint: records.checkpoint,
  })
  // Failed/disabled desktop setup is isolated from the read-only history owner.
  if (!notifications) return

  const publish = (healthy: boolean | ReadonlySet<string>) => {
    if (!cache.current() || performance.now() - healthAt >= 5000) healthy = false
    if (healthy === false) healthyRoots = new Set()
    else if (healthy !== true) healthyRoots = healthy
    notifications.snapshot(views, healthy, healthAt + 5000,
      new Map([...formHealth].map(([root, until]) => [root, Math.min(until, globalFormsUntil)])))
  }
  const invalidate = (root?: string) => {
    if (root) formHealth.delete(root)
    else { formHealth.clear(); globalFormsUntil = 0 }
    publish(root ? new Set([...healthyRoots].filter(id => id !== root)) : false)
  }
  const remember = (set: Set<string>, id: string) => {
    if (!id || set.has(id) || set.size >= 16384) return false
    set.add(id); return true
  }
  const root: AncestryReader = (id, parent) => {
    const cached = conversationRoot(id, session)
    if (cached) return Promise.resolve(cached)
    const read = resolveRoot(id, parent)
    if (read.settled) owned(read.settled)
    return owned(read)
  }
  const familyReader = {
    resolveRoot: root, session, family: (id: string) => ctx.data.session.family(id),
    sync: cache.sync, owned,
  }
  const syncForms = async (id: string, parent: AbortSignal) => {
    parent.throwIfAborted()
    const scope = id === "global" ? location : undefined
    ctx.data.session.form.invalidate(id, scope)
    await owned(ctx.data.session.form.sync(id, scope))
    parent.throwIfAborted()
    if (!hostPermissionIdentities(id, ctx.data.session.form.list(id, scope))) throw Error("Native forms unavailable")
  }
  const setFormHealth = (id: string, healthy: boolean) => {
    const until = healthy ? performance.now() + 5000 : 0
    if (id === "global") globalFormsUntil = until
    else if (healthy) formHealth.set(id, until)
    else formHealth.delete(id)
    publish(healthyRoots)
  }
  const retireForms = (id: string) => {
    const entry = formRefreshes.get(id)
    if (!entry || id === "global" || formRoots.has(id)) return
    formHealth.delete(id)
    if (!entry.busy) { entry.refresh.dispose(); formRefreshes.delete(id) }
  }
  // Each form transaction has its own budget and retains its physical read slot.
  // A stalled global or family read cannot hold permission admission or another family.
  const refreshForms = (roots: ReadonlySet<string>, families: ReadonlyMap<string, readonly string[]>) => {
    formRoots = roots
    for (const id of formRefreshes.keys()) retireForms(id)
    for (const id of ["global", ...roots]) {
      let entry = formRefreshes.get(id)
      if (!entry) {
        // Match the permission observer's root bound, plus global forms.
        // Retired physical reads can fill it only while still draining.
        if (formRefreshes.size >= nativeObservationLimit + 1) {
          if (id === "global") globalFormsUntil = 0
          else formHealth.delete(id)
          continue
        }
        const owner = { busy: false, members: [] as readonly string[], generation: 0, refresh: undefined! as PendingRefresh<boolean> }
        owner.refresh = new PendingRefresh<boolean>({
          get revision() { return revision + owner.generation },
          reconcile(healthy) { setFormHealth(id, healthy) },
        }, parent => owned((async () => {
          owner.busy = true
          try {
            if (id === "global") { await syncForms(id, parent); return true }
            // This immutable roster passed the permission epoch's metadata and
            // ancestry checks. Forms retain their own I/O, deadline and health.
            const members = owner.members
            if (!members.length) return false
            for (const member of members) await syncForms(member, parent)
            return true
          } finally { owner.busy = false; retireForms(id) }
        })()), signal, (healthy, stale) => { if (!healthy && !stale) setFormHealth(id, false) })
        entry = owner
        formRefreshes.set(id, entry)
      }
      const members = families.get(id) ?? []
      if (members.length !== entry.members.length || members.some((member, index) => member !== entry.members[index])) {
        entry.members = members
        entry.generation++
        formHealth.delete(id)
      }
      void entry.refresh.refresh()
    }
  }
  const refresh = new PendingRefresh<{ values: HostRequest[]; roots: ReadonlySet<string>; families: ReadonlyMap<string, readonly string[]> }>({
    get revision() { return revision },
    reconcile({ values, roots, families }, at) {
      if (stopped || at !== revision) return
      native = values
      views = values.map(records.project)
      healthAt = performance.now()
      refreshForms(roots, families)
      publish(roots)
    },
  }, parent => owned((async () => {
    parent.throwIfAborted()
    const values: HostRequest[] = [], identities = new Set<string>(), families = new Map<string, string[]>()
    let duplicate = false
    // The bridge already bounds visited roots and live births. Refresh each
    // complete native family without a second lifetime inventory of old visits.
    const roots = await refreshNativeFamilies(notifications.trackedSessions(), familyReader, parent, async (id, root) => {
      parent.throwIfAborted()
      if (!atLocation(session(root)?.location, location)) throw Error("Native family moved")
      const pending = await owned(cache.permissions(id))
      parent.throwIfAborted()
      const members = families.get(root) ?? []
      members.push(id); families.set(root, members)
      for (const value of pending) {
        if (identities.has(value.id) || identities.size >= 16384) {
          duplicate = true
          throw Error("Native permission identities unavailable")
        }
        identities.add(value.id); values.push(request(value))
      }
    })
    parent.throwIfAborted()
    if (duplicate) throw Error("Native permission identities unavailable")
    return { values, roots, families: new Map([...roots].map(root => [root, Object.freeze(families.get(root) ?? [])])) }
  })()), signal, (healthy, stale) => { if (!healthy) publish(stale ? healthyRoots : false) })

  /** Also usable by the caller's existing app composition, without another slot. */
  const visit = (id?: string) => {
    if (stopped || signal.aborted) return
    try {
      notifications.routeChanged()
      const cached = id && session(id)
      if (!id || deleted.has(id) || (cached && !here(id, cached.location))) {
        if (visited) publish(healthyRoots)
        visited = undefined
        return
      }
      notifications.visit(id)
      if (visited !== id) { visited = id; revision++; invalidate(); void refresh.refresh() }
    } catch { publish(false) }
  }
  const observeRoute = () => {
    const route = ctx.ui.router.current()
    untrack(() => visit(route.type === "session" ? route.sessionID : undefined))
  }
  // Establish the visit boundary synchronously before accepting event births.
  // The owned Solid root observes native route changes without an app surface.
  try { observeRoute() } catch { publish(false) }
  let removeEffect = () => {}
  createRoot(dispose => {
    removeEffect = dispose
    createEffect(() => { try { observeRoute() } catch { publish(false) } })
  })
  let off = () => {}, timer: ReturnType<typeof setInterval> | undefined
  let disposal: Promise<void> | undefined
  const dispose = () => {
    if (disposal) return disposal
    stopped = true; abort.abort(); refresh.dispose()
    for (const entry of formRefreshes.values()) entry.refresh.dispose()
    formRefreshes.clear(); formHealth.clear()
    clearInterval(timer); off(); removeEffect()
    life.signal.removeEventListener("abort", onAbort)
    views = []; visited = undefined; deleted.clear()
    return disposal = Promise.allSettled([notifications.dispose(), settled()]).then(() => {})
  }
  const onAbort = () => { void dispose() }
  life.addCleanup(dispose, false)
  life.signal.addEventListener("abort", onAbort, { once: true })
  if (life.signal.aborted) { void dispose(); return { notifications, refresh, visit, views: () => views, dispose, settled } }
  off = ctx.data.listen(({ details: event }) => {
    // Connection revocation belongs to the supervisor, after its checkpoint.
    if (stopped || signal.aborted || event.type === "server.connected") return
    cache.invalidate(event)
    if (event.type === "session.deleted" || event.type === "session.moved") ancestry.deleted(event.data.sessionID)
    if (!notificationEvent(event)) return
    try {
      const id = notificationSession(event)
      if (!id && (!notificationWorkEvent(event) || !event.location)) return
      if (id && id !== "global") {
        if (deleted.has(id)) return
        // A session event belongs to the home of its conversation, wherever it occurred.
        if (!here(id, session(id)?.location ?? event.location)) {
          if (event.type === "session.moved" || event.type === "session.deleted") {
            revision++; invalidate(notifications.activityRoot(event)); void refresh.refresh()
          }
          return
        }
      } else if (event.location && !atLocation(event.location, location)) return
      observeRoute()
      // Revoke stale native ownership before publishing births or terminal facts.
      revision++; invalidate(notifications.activityRoot(event))
      notifications.event(event)
      if (event.type === "session.deleted") { remember(deleted, event.data.sessionID); if (visited === event.data.sessionID) visited = undefined }
      void refresh.refresh()
    } catch { publish(false) }
  })
  timer = setInterval(() => { if (!stopped) { try { observeRoute() } catch { publish(false) }; void refresh.refresh() } }, 2000)
  void refresh.refresh()
  const changed = (confirmed: readonly View<RequestIdentity>[]) => {
    for (const view of confirmed) notifications.confirmed(view)
    views = native.map(records.project)
    publish(healthyRoots)
  }
  return { notifications, refresh, visit, views: () => views, dispose, settled, changed }
}
