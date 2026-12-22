import type { Plugin } from "@opencode/plugin/tui"
import { createComputed, createRoot, createSignal } from "solid-js"
import { refreshNativeFamily } from "./host-native-observations.js"
import { hostPermissionIdentities, NativePrompt, type HostQueueIdentity } from "./host-queue.js"
import { PendingRefresh } from "./pending-refresh.js"
import type { PluginLifecycle } from "./plugin-lifecycle.js"
import { TransportOwnership } from "./transport-ownership.js"
import { conversationRoot } from "./route-approval.js"
import type { ViewerCache } from "./viewer-cache.js"

export function setupViewerPrompt(ctx: Plugin.Context, life: PluginLifecycle, cache?: () => ViewerCache) {
  const prompt = new NativePrompt({
    session: id => ctx.data.session.get(id), family: id => ctx.data.session.family(id),
    permissions: id => cache ? cache().permissionList(id) : ctx.data.session.permission.list(id),
  }, () => {
    const route = ctx.ui.router.current()
    return route.type === "session" ? route.sessionID : undefined
  })
  // Track the mounted prompt even if neither a sidebar nor desktop delivery is active.
  createRoot(dispose => {
    life.addCleanup(dispose)
    createComputed(() => { prompt.observe() })
  })
  return prompt
}

export function viewerFront(ctx: Plugin.Context, rootRoute: () => string | undefined, life: PluginLifecycle, prompt: NativePrompt, cache: ViewerCache) {
  const session = ctx.data.session
  const reader = { session: (id: string) => session.get(id), family: (id: string) => session.family(id) }
  const work = new TransportOwnership()
  const [verified, setVerified] = createSignal<{ root: string
    front?: HostQueueIdentity }>()
  let revision = 0
  const verify = async (id: string, signal: AbortSignal, identities: Set<string>) => {
    signal.throwIfAborted()
    const pending = hostPermissionIdentities(id, await work.track(cache.client.permission.list({ sessionID: id }, { signal })), identities)
    signal.throwIfAborted()
    if (!pending) throw Error("Native permissions unavailable")
    const ids = new Set(pending.map(value => value.id))
    const agrees = () => {
      const native = hostPermissionIdentities(id, cache.permissionList(id))
      return native?.length === ids.size && native.every(value => ids.has(value.id))
    }
    if (!agrees()) {
      signal.throwIfAborted()
      setVerified(undefined)
      await work.track(cache.permissions(id))
      signal.throwIfAborted()
      if (!agrees()) throw Error("Native permissions unavailable")
    }
    return ids
  }
  const refresh = new PendingRefresh({
    get revision() { return revision },
    reconcile: setVerified,
  }, async signal => {
    const root = rootRoute()
    if (!root) return
    const family = await refreshNativeFamily([root], { ...reader, resolveRoot: async () => root,
      sync: cache.sync, owned: p => work.track(p) }, signal)
    const shown = prompt.front(root)
    const members = shown.state === "front" ? [shown.request.sessionID] : family
    const identities = new Set<string>(), pending = new Map<string, Set<string>>()
    for (const id of members) pending.set(id, await verify(id, signal, identities))
    const queue = prompt.front(root)
    if (queue.state === "front" && pending.get(queue.request.sessionID)?.has(queue.request.id)) return { root, front: queue.request }
    if (queue.state === "empty" && !identities.size && queue.family.every(id => pending.has(id))) return { root }
  }, life.signal, (healthy, stale) => { if (!healthy && !stale) setVerified(undefined) })
  const invalidate = () => {
    prompt.observe()
    revision++
    void refresh.refresh()
  }
  life.addCleanup(ctx.data.listen(({ details }) => {
    cache.invalidate(details)
    if (details.type === "session.moved" || details.type === "session.deleted") { setVerified(undefined); invalidate() }
    if (details.type === "permission.asked" || details.type === "permission.replied") {
      const routed = rootRoute()
      const root = conversationRoot(details.data.sessionID, reader.session)
      if (!routed || !root || root === routed) invalidate()
    }
  }))
  const tick = setInterval(() => { void refresh.refresh() }, 2000)
  life.addCleanup(() => {
    clearInterval(tick)
    refresh.dispose()
    return work.settled()
  })
  void refresh.refresh()
  return { invalidate, nativeQueue: (root: string) => prompt.front(root), current(root: string) {
    const value = verified()
    if (!cache.current() || !value || value.root !== root) return
    const queue = prompt.front(root)
    if (queue.state === "empty" && !value.front) return value
    if (queue.state === "front" && queue.request.id === value.front?.id && queue.request.sessionID === value.front.sessionID) return value
  } }
}
