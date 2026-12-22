import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, createRoot, createSignal, untrack } from "solid-js"
import { setupHostRuntime, type ViewerLocation } from "./host-runtime.js"
import { setupReviewerStatus } from "./host-reviewer-status.js"
import { hostLocation, locationKey, MAX_REVIEW_LOCATIONS, reviewHomes, reviewLocation, type ReviewLocation } from "./host-locations.js"
import type { HostNotificationCheckpoint } from "./host-notifications.js"
import { PluginLifecycle } from "./plugin-lifecycle.js"
import type { PluginDependencies } from "./plugin-dependencies.js"
import { viewerFeed, type ViewerSnapshot } from "./viewer-feed.js"
import { setupViewerPrompt } from "./viewer-front.js"
import { viewerCache } from "./viewer-cache.js"
import { conversationRoot } from "./route-approval.js"

export function setupCli(ctx: Plugin.Context, life: PluginLifecycle, dependencies: PluginDependencies) {
  type Scope = ViewerLocation & { life: PluginLifecycle
    targets: Set<string>
    runtime?: ReturnType<typeof setupHostRuntime> }
  const scopes = new Map<string, Scope>()
  const homesByMember = new Map<string, Set<string>>()
  const session = (id: string) => {
    try { return ctx.data.session.get(id) } catch { return }
  }
  function targets(key: string, data?: ViewerSnapshot) {
    const result = new Set([key, ...(homesByMember.get(key) ?? [])])
    if (!data || result.size === scopes.size) return result
    // A previously visited conversation can still own notification births
    // after its tab closes. Include its home even for a short-lived decision.
    const add = (root?: string) => {
      const at = root && reviewLocation(session(root)?.location)
      if (at && scopes.has(locationKey(at))) result.add(locationKey(at))
    }
    for (const row of data.views) add(row.root ?? conversationRoot(row.view.request.sessionID, session))
    for (const entry of data.recent) add(conversationRoot(entry.sessionID, session))
    return result
  }
  let cache = viewerCache(ctx)
  const prompt = setupViewerPrompt(ctx, life, () => cache)
  const notifications = new Map<string, HostNotificationCheckpoint>()
  const retiring = new Set<Promise<void>>()
  const [membership, setMembership] = createSignal(0)
  const lookup = (location: ReviewLocation) => {
    membership()
    return scopes.get(locationKey(location))
  }
  life.addCleanup(setupReviewerStatus(ctx, lookup))
  const retire = (key: string, scope: Scope) => {
    scopes.delete(key)
    for (const other of scopes.values()) other.targets.delete(key)
    void scope.life.stop()
    const work = scope.life.settled()
    retiring.add(work)
    void work.finally(() => retiring.delete(work))
  }
  const sync = (homes = reviewHomes(ctx), reconnect = false) => {
    if (life.signal.aborted) return
    const locations = new Map(homes.flatMap(home => [home.location, ...home.members]).map(at => [locationKey(at), at]))
    homesByMember.clear()
    for (const home of homes) for (const member of home.members) {
      const key = locationKey(member), owners = homesByMember.get(key) ?? new Set<string>()
      owners.add(locationKey(home.location))
      homesByMember.set(key, owners)
    }
    const replaced = reconnect || ctx.client !== cache.client
    if (replaced) cache = viewerCache(ctx)
    let changed = false
    for (const [key, scope] of scopes) {
      if (!replaced && locations.has(key)) continue
      const checkpoint = scope.runtime?.checkpoint()
      if (checkpoint && checkpoint.client === cache.client) {
        notifications.delete(key)
        if (notifications.size >= MAX_REVIEW_LOCATIONS) notifications.delete(notifications.keys().next().value!)
        notifications.set(key, checkpoint)
      }
      retire(key, scope)
      changed = true
    }
    for (const [key, location] of locations) {
      if (scopes.has(key)) continue
      const child = new PluginLifecycle()
      const [snapshot, setSnapshot] = createSignal<ViewerSnapshot>()
      const feed = viewerFeed(cache.client, location, child, (data, change) => {
        const scope = scopes.get(key)
        if (!scope || scope.life !== child) return
        const next = targets(key, data), previous = scope.targets
        if (scope.snapshot()) for (const id of next) {
          if (!previous.has(id)) scopes.get(id)?.runtime?.baseline(scope)
        }
        scope.targets = next
        setSnapshot(data)
        // Give a departing home one final update to withdraw its old views.
        for (const id of new Set([...next, ...previous])) scopes.get(id)?.runtime?.changed(scope, change)
      }, dependencies.observer)
      const scope: Scope = { feed, snapshot, life: child, targets: new Set() }
      scopes.set(key, scope)
      scope.runtime = createRoot(dispose => {
        child.addCleanup(dispose)
        return setupHostRuntime(ctx, child, dependencies, scope, lookup, prompt, notifications.get(key), cache)
      })
      notifications.delete(key)
      changed = true
    }
    if (changed) setMembership(n => n + 1)
  }
  life.addCleanup(async () => {
    for (const [key, scope] of scopes) retire(key, scope)
    notifications.clear()
    await Promise.allSettled(retiring)
  })
  sync()
  createRoot(dispose => {
    life.addCleanup(dispose)
    createEffect(() => {
      const homes = reviewHomes(ctx)
      untrack(() => sync(homes))
    })
  })
  life.addCleanup(ctx.data.on("server.connected", () => sync(reviewHomes(ctx), true)))
  const poll = setInterval(() => {
    sync()
    for (const scope of scopes.values()) void scope.feed.refresh()
  }, 2000)
  life.addCleanup(() => clearInterval(poll))
  return { get runtime() { return lookup(hostLocation(ctx))?.runtime } }
}
export type CliPluginState = ReturnType<typeof setupCli>
