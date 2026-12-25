import type { PermissionRequest } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, createRoot, untrack } from "solid-js"
import type { View, RequestIdentity } from "./controller.js"
import type { HostRequest } from "./host-types.js"
import type { PluginLifecycle } from "./plugin-lifecycle.js"
import { atLocation, type ReviewLocation } from "./host-locations.js"
import { hostPermissionIdentities, nativeObservationLimit } from "./host-queue.js"
import { nativeRoot, refreshNativeFamily } from "./host-native-observations.js"
import { setupHostNotifications, type HostNotificationOptions, type ViewerNotifications } from "./host-notifications.js"
import { PendingRefresh } from "./pending-refresh.js"
import { conversationRoot } from "./route-approval.js"
import { TransportOwnership } from "./transport-ownership.js"
import { SessionAncestry, type AncestryReader } from "./session-ancestry.js"
import { notificationEvent, notificationSession, notificationWorkEvent } from "./host-background-work.js"
import type { ViewerCache } from "./viewer-cache.js"
import { withDeadline } from "./deadline.js"

const familySlots = 4
const idleVisitsPerRefresh = 8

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
  type Family = { values: HostRequest[]; members: readonly string[]; until: number }
  const accepted = new Map<string, Family>()
  const staged = new Map<string, Family | undefined>()
  const active = new Map<string, { stale: boolean }>(), queued = new Map<string, Set<string>>()
  const formHealth = new Map<string, number>()
  const formRefreshes = new Map<string, { refresh: PendingRefresh<boolean>; busy: boolean; members: readonly string[]; generation: number }>()
  let globalFormsUntil = 0
  const owned = <T>(work: Promise<T>) => reads.track(work)
  const settled = () => reads.settled()
  // A family can span locations, for example a subagent moved into a worktree.
  // Its sessions are read wherever they live. The root's location owns them.
  const session = (id: string) => {
    if (deleted.has(id)) return
    try {
      const value = ctx.data.session.get(id)
      return value?.id === id ? value : undefined
    } catch { return }
  }
  /** A known root decides by its own location. Otherwise the observed location does. */
  const here = (id: string, observed: unknown) => {
    const root = conversationRoot(id, session), value = root ? session(root) : undefined
    return atLocation(value ? value.location : observed, location)
  }
  const ancestry = new SessionAncestry((id, signal) => owned(cache.client.session.get({ sessionID: id }, { signal })))
  const resolveRoot: AncestryReader = records.root ?? ((id, parent) => ancestry.root(id, parent))
  const emptyForms = new Map<string, number>()
  const notifications = setupHostNotifications(ctx, state, {
    location, client: cache.client, signal, nativeQueue: records.nativeQueue, resolveRoot, openHistory: records.openHistory, checkpoint: records.checkpoint,
    formsEmpty: id => cache.current() && performance.now() < (emptyForms.get(id) ?? 0),
  })
  // Failed/disabled desktop setup is isolated from the read-only history owner.
  if (!notifications) return

  const publish = () => {
    const now = performance.now(), deadlines = new Map<string, number>()
    if (cache.current()) for (const [root, family] of accepted) {
      if (family.until > now) deadlines.set(root, family.until)
    }
    notifications.snapshot(views, new Set(deadlines.keys()), deadlines,
      new Map([...formHealth].map(([root, until]) => [root, Math.min(until, globalFormsUntil)])))
  }
  const invalidate = (root?: string) => {
    if (root) {
      const read = active.get(root), forms = formRefreshes.get(root)
      if (read) read.stale = true
      if (forms) forms.generation++
      accepted.delete(root); staged.delete(root); queued.delete(root); formHealth.delete(root)
    } else {
      revision++
      accepted.clear(); staged.clear(); queued.clear(); formHealth.clear(); globalFormsUntil = 0
    }
    publish()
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
    const forms = ctx.data.session.form.list(id, scope)
    if (forms === undefined && id !== "global") {
      // As for permissions, an unpopulated native cache needs independent proof.
      const fresh = await owned(cache.client.session.form.list({ sessionID: id }, { signal: parent }))
      parent.throwIfAborted()
      if (!Array.isArray(fresh) || fresh.length || !cache.current()) throw Error("Native forms unavailable")
      if (emptyForms.size >= nativeObservationLimit) emptyForms.clear()
      emptyForms.set(id, performance.now() + 5000)
    } else {
      emptyForms.delete(id)
      if (!hostPermissionIdentities(id, forms)) throw Error("Native forms unavailable")
    }
  }
  const setFormHealth = (id: string, healthy: boolean) => {
    const until = healthy ? performance.now() + 5000 : 0
    if (id === "global") globalFormsUntil = until
    else if (healthy) formHealth.set(id, until)
    else formHealth.delete(id)
    publish()
  }
  const retireForms = (id: string) => {
    const entry = formRefreshes.get(id)
    if (!entry || id === "global" || accepted.has(id)) return
    formHealth.delete(id)
    if (!entry.busy) { entry.refresh.dispose(); formRefreshes.delete(id) }
  }
  // Each form transaction has its own budget and retains its physical read slot.
  // A stalled global or family read cannot hold permission admission or another family.
  const refreshForms = (roots: Iterable<string>) => {
    for (const id of roots) {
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
      const members = accepted.get(id)?.members ?? []
      if (members.length !== entry.members.length || members.some((member, index) => member !== entry.members[index])) {
        entry.members = members
        entry.generation++
        formHealth.delete(id)
      }
      void entry.refresh.refresh()
    }
  }
  const readFamily = async (seeds: Set<string>, parent: AbortSignal) => {
    if (seeds.size > nativeObservationLimit) throw Error("Native seeds unavailable")
    let root: string | undefined
    for (const id of seeds) {
      const owner = await nativeRoot(id, familyReader, parent)
      if (root && root !== owner) throw Error("Native family scope changed")
      root = owner
    }
    if (!root) throw Error("Native family unavailable")
    // Resolve again during sync. A move can change ownership before or during queue reads.
    const members = await refreshNativeFamily(seeds, familyReader, parent)
    const verify = () => {
      if (members.some(id => conversationRoot(id, session) !== root)) throw Error("Native family scope changed")
    }
    verify()
    const values: HostRequest[] = []
    for (const id of members) {
      parent.throwIfAborted()
      if (!atLocation(session(root)?.location, location)) throw Error("Native family moved")
      const pending = await owned(cache.permissions(id))
      parent.throwIfAborted()
      if (values.length + pending.length > nativeObservationLimit) throw Error("Native permission limit reached")
      for (const value of pending) values.push(request(value))
    }
    verify()
    return { root, values, members: Object.freeze(members), until: performance.now() + 5000 }
  }
  // One update per group of completions. Never publish a partial family's
  // permission list or let an unrelated success extend another family's health.
  let publishing = false, globalPending = false
  const commit = (root: string, result?: Family) => {
    staged.set(root, result)
    if (publishing) return
    publishing = true
    queueMicrotask(() => {
      publishing = false
      if (signal.aborted) return
      try {
        const changed: string[] = []
        for (const [id, family] of staged) {
          if (!family) accepted.delete(id)
          else { accepted.set(id, family); changed.push(id) }
        }
        staged.clear()
        const ids = new Set<string>()
        let members = 0
        const values: HostRequest[] = []
        for (const family of accepted.values()) {
          members += family.members.length
          if (members > nativeObservationLimit) throw Error("Native family limit reached")
          for (const value of family.values) {
            if (ids.has(value.id) || ids.size >= nativeObservationLimit) throw Error("Native permission identities unavailable")
            ids.add(value.id)
            values.push(value)
          }
        }
        views = values.map(records.project)
        native = values
        for (const id of formRefreshes.keys()) retireForms(id)
        if (changed.length && globalPending) { changed.unshift("global"); globalPending = false }
        refreshForms(changed)
        publish()
      } catch { invalidate() }
    })
  }
  const run = async (key: string, seeds: Set<string>) => {
    const at = revision, read = { stale: false }
    active.set(key, read)
    const current = () => !signal.aborted && revision === at && !read.stale
    let work: ReturnType<typeof readFamily> | undefined
    try {
      const family = await withDeadline(signal, 5000, parent => work = readFamily(seeds, parent))
      if (!current()) return
      // A previously unknown seed can now join its native root's next read.
      // It cannot publish over that root's own transaction.
      if (family.root !== key) { void refresh.refresh(); return }
      commit(key, family)
    } catch {
      if (current()) commit(key)
    } finally {
      // Logical timeout revokes health but keeps this physical lane reserved.
      await work?.catch(() => {})
      active.delete(key)
      pump()
    }
  }
  const pump = () => {
    if (signal.aborted) return
    for (const [key, seeds] of queued) {
      if (active.size >= familySlots) return
      if (active.has(key)) continue
      // A full set of stalled idle visits must leave one slot for live work.
      if (active.size === familySlots - 1 && !notifications.live(key)) continue
      queued.delete(key)
      owned(run(key, seeds))
    }
  }
  let scheduled = false
  const refresh = { async refresh() {
    if (scheduled || signal.aborted) return
    scheduled = true
    await Promise.resolve()
    scheduled = false
    if (signal.aborted) return
    try {
      queued.clear()
      for (const id of notifications.trackedSessions(idleVisitsPerRefresh, visited)) {
        const key = conversationRoot(id, session) ?? id
        const seeds = queued.get(key) ?? new Set<string>()
        seeds.add(id)
        queued.set(key, seeds)
      }
      for (const key of accepted.keys()) if (!queued.has(key)) commit(key)
      for (const key of formRefreshes.keys()) if (!queued.has(key)) retireForms(key)
      globalPending = true
      pump()
    } catch { invalidate() }
  } }

  /** Also usable by the caller's existing app composition, without another slot. */
  const visit = (id?: string) => {
    if (stopped || signal.aborted) return
    try {
      notifications.routeChanged()
      const cached = id && session(id)
      if (!id || deleted.has(id) || (cached && !here(id, cached.location))) {
        if (visited) publish()
        visited = undefined
        return
      }
      notifications.visit(id)
      if (visited !== id) { visited = id; invalidate(); void refresh.refresh() }
    } catch { invalidate() }
  }
  const observeRoute = () => {
    const route = ctx.ui.router.current()
    untrack(() => visit(route.type === "session" ? route.sessionID : undefined))
  }
  // Establish the visit boundary synchronously before accepting event births.
  // The owned Solid root observes native route changes without an app surface.
  try { observeRoute() } catch { invalidate() }
  let removeEffect = () => {}
  createRoot(dispose => {
    removeEffect = dispose
    createEffect(() => { try { observeRoute() } catch { invalidate() } })
  })
  let off = () => {}, timer: ReturnType<typeof setInterval> | undefined
  let disposal: Promise<void> | undefined
  const dispose = () => {
    if (disposal) return disposal
    stopped = true; abort.abort(); queued.clear(); accepted.clear(); staged.clear()
    for (const entry of formRefreshes.values()) entry.refresh.dispose()
    formRefreshes.clear(); formHealth.clear()
    clearInterval(timer); off(); removeEffect()
    life.signal.removeEventListener("abort", onAbort)
    views = []; native = []; visited = undefined; deleted.clear()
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
      if (id && (event.type.startsWith("form.") || event.type === "session.deleted" || event.type === "session.moved")) emptyForms.delete(id)
      if (!id && (!notificationWorkEvent(event) || !event.location)) return
      if (id && id !== "global") {
        if (deleted.has(id)) return
        // A session event belongs to the home of its conversation, wherever it occurred.
        if (!here(id, session(id)?.location ?? event.location)) {
          if (event.type === "session.moved" || event.type === "session.deleted") {
            invalidate(notifications.activityRoot(event)); void refresh.refresh()
          }
          return
        }
      } else if (event.location && !atLocation(event.location, location)) return
      observeRoute()
      // Revoke stale native ownership before publishing births or terminal facts.
      invalidate(notifications.activityRoot(event))
      notifications.event(event)
      if (event.type === "session.deleted") { remember(deleted, event.data.sessionID); if (visited === event.data.sessionID) visited = undefined }
      void refresh.refresh()
    } catch { invalidate() }
  })
  timer = setInterval(() => { if (!stopped) { try { observeRoute() } catch { invalidate() }; void refresh.refresh() } }, 2000)
  void refresh.refresh()
  const changed = (confirmed: readonly View<RequestIdentity>[]) => {
    for (const view of confirmed) notifications.confirmed(view)
    views = native.map(records.project)
    publish()
  }
  return { notifications, refresh, visit, views: () => views, dispose, settled, changed }
}
