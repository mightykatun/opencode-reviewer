import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as tick } from "node:timers/promises"
import { EventEmitter } from "node:events"
import { CliRenderEvents } from "@opentui/core"
import { viewerFixture } from "./viewer-fixture.js"
import type { ViewerRow } from "../src/viewer-feed.js"
import type { HostRequest } from "../src/host-types.js"
import type { View } from "../src/controller.js"
import { HostNotifications } from "../src/host-notifications.js"
import { setupHostRuntime } from "../src/host-runtime.js"
import { parseNotificationConfig } from "../src/notification-config.js"
import { PluginLifecycle } from "../src/plugin-lifecycle.js"

function row(id: string, sessionID: string): ViewerRow & { view: View<HostRequest> } {
  return { root: "root", attempt: `attempt-${id}`, head: true,
    view: { review: `attempt-${id}`, request: { id, sessionID, action: "shell", resources: [] },
      status: "complete", assessment: { safe: true, desc: "Test report" }, autoApproval: { status: "countdown", seconds: 3 } } }
}

test("the native family front selects by root, session and permission even when a child completes first", async t => {
  const f = viewerFixture()
  t.after(() => f.life.stop())
  const parent = row("a", "root"), child = row("b", "child")
  f.snapshot.views = [child, parent]
  for (const queue of [f.pending, f.native]) {
    queue.set("root", [parent.view.request])
    queue.set("child", [child.view.request])
  }
  await f.refresh()
  assert.equal(f.runtime.selected(), parent)
  f.snapshot.views = [child]
  assert.equal(f.runtime.selected(), undefined)
  f.pending.delete("root")
  await f.refresh()
  assert.equal(f.runtime.selected(), undefined)
  f.native.delete("root")
  await f.refresh()
  assert.equal(f.runtime.selected(), child)
  f.runtime.control("b", "old-attempt", "expedite")
  f.runtime.control("a", child.attempt, "cancel")
  assert.equal(f.calls.some(call => call.method === "control"), false)
  f.runtime.control("b", child.attempt, "cancel")
  assert.deepEqual(f.calls.filter(call => call.method === "control"), [
    { method: "control", location: f.home.feed.location, input: { permissionID: "b", sessionID: "child",
      attempt: child.attempt, action: "cancel" } },
  ])
  f.snapshot.views = [{ ...child, head: false }]
  assert.equal(f.runtime.selected(), f.snapshot.views[0], "the server head flag does not select the TUI prompt")
  f.route({ type: "session", sessionID: "child" })
  assert.equal(f.runtime.rootRoute(), undefined)
  assert.equal(f.runtime.selected(), undefined)
  f.runtime.control("b", child.attempt, "expedite")
  assert.equal(f.calls.filter(call => call.method === "control").length, 1)
})

test("the sidebar verifies the pinned identity even behind another request in the same session", async t => {
  const f = viewerFixture()
  t.after(() => f.life.stop())
  const shown = row("shown", "child"), earlier = row("earlier-in-list", "child"), parent = row("parent", "root")
  f.snapshot.views = [parent, earlier, shown]
  for (const queue of [f.native, f.pending]) queue.set("child", [shown.view.request])
  await f.refresh()
  assert.equal(f.runtime.selected(), shown)
  shown.head = false
  for (const queue of [f.native, f.pending]) {
    queue.set("child", [earlier.view.request, shown.view.request])
    queue.set("root", [parent.view.request])
  }
  await f.refresh()
  assert.equal(f.runtime.selected(), shown)
  f.pending.set("child", [earlier.view.request])
  await f.refresh()
  assert.equal(f.runtime.selected(), undefined, "matching first entries cannot verify a missing pinned request")
  f.pending.set("child", [earlier.view.request, shown.view.request])
  f.route({ type: "home" })
  await f.refresh()
  f.route({ type: "session", sessionID: "root" })
  await f.refresh()
  assert.equal(f.runtime.selected(), parent)
})

for (const change of ["arrival", "deletion", "move", "gap"]) {
  test(`a stalled empty family read cannot publish stale controls across ${change}`, async t => {
    const f = viewerFixture()
    await tick()
    const value = row("new", "child")
    f.snapshot.views = [value]
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    t.after(async () => { release(); await f.life.stop() })
    const list = f.ctx.client.permission.list
    let waiting = false
    t.mock.method(f.ctx.client.permission, "list", async (...args: Parameters<typeof list>) => {
      const result = await list(...args)
      if (!waiting && args[0].sessionID === "child") { waiting = true; await held }
      return result
    })
    // A missing native cache entry also needs the direct empty-list proof.
    const native = f.ctx.data.session.permission.list
    t.mock.method(f.ctx.data.session.permission, "list", (id: string) => id === "root" ? undefined : native(id))
    await f.refresh()
    assert.equal(waiting, true)
    for (const queues of [f.native, f.pending]) queues.set("child", [value.view.request])
    if (change === "deletion") f.sessions.delete("child")
    if (change === "move") f.sessions.set("child", { id: "child", parentID: "other", location: { directory: "/other" } })
    if (change === "gap") Object.assign(f.ctx, { client: { ...f.ctx.client } })
    await f.refresh()
    assert.equal(f.runtime.selected(), undefined)
    release()
    await tick()
    assert.equal(f.runtime.selected(), change === "arrival" ? value : undefined)
    f.runtime.control("new", value.attempt, "cancel")
    assert.equal(f.calls.filter(call => call.method === "control").length, Number(change === "arrival"))
  })
}

test("a disproven report and its controls are withdrawn before corrective sync finishes", async t => {
  const f = viewerFixture()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  t.after(async () => { release(); await f.life.stop() })
  const first = row("first", "root"), next = row("next", "root")
  f.snapshot.views = [first, next]
  for (const queue of [f.native, f.pending]) queue.set("root", [first.view.request])
  await f.refresh()
  assert.equal(f.runtime.selected(), first)

  let correcting = false
  t.mock.method(f.ctx.data.session.permission, "invalidate", () => { correcting = true })
  t.mock.method(f.ctx.data.session.permission, "sync", async () => {
    if (correcting) {
      await held
      f.native.set("root", [next.view.request])
    }
  })
  f.pending.set("root", [next.view.request])
  await f.refresh()
  assert.equal(correcting, true)
  assert.equal(f.runtime.selected(), undefined)
  f.runtime.control("first", first.attempt, "cancel")
  assert.equal(f.calls.some(call => call.method === "control"), false)
  release()
  await tick()
  assert.equal(f.runtime.selected(), next)
})

for (const condition of ["present", "finished", "navigated"] as const) {
  test(`retained click with report ${condition} uses a genuine frame and never looks up a different report`, async t => {
    const f = viewerFixture()
    t.after(() => f.life.stop())
    const value = row("a", "child")
    value.view.retained = true
    value.view.resolved = true
    f.snapshot.views = [value]
    await f.refresh()
    const abort = new AbortController()
    f.runtime.openHistory("root", { session: "child", permission: "a" },
      { signal: abort.signal, current: () => !abort.signal.aborted, cancel: () => abort.abort(), commit() {} })
    assert.deepEqual(f.dispatched, [])
    if (condition === "finished") f.snapshot.views = []
    if (condition === "navigated") {
      f.route({ type: "home" })
      abort.abort()
      f.route({ type: "session", sessionID: "root" })
    }
    f.renderer.emit(CliRenderEvents.FRAME)
    f.renderer.emit(CliRenderEvents.FRAME)
    assert.deepEqual(f.dispatched, condition === "present" ? ["session.sidebar.toggle"] : [])
    assert.ok(!f.calls.some(call => call.method === "history"))
    assert.equal(f.runtime.records.state().open, false)
  })
}

test("a reviewer RPC outage keeps the native observer and the last delivery settings until a snapshot changes them", async t => {
  let created = 0, disposed = 0
  const f = viewerFixture({ notifications: () => { created++; return { show: async () => undefined, dispose() { disposed++ } } } })
  t.after(() => f.life.stop())
  const tui = { notify: true, notifySound: false, customSounds: false, staleReminderSeconds: 60, notifications: {}, soundGeneration: 0 }
  f.snapshot.tui = tui as never
  await f.refresh()
  assert.deepEqual([created, disposed], [1, 0], "validated tui settings start delivery once")
  // The reviewer RPC fails while the native connection stays alive: nothing is torn down.
  f.available(false); f.runtime.changed(f.home); await tick()
  assert.deepEqual([created, disposed], [1, 0])
  f.available(true); f.runtime.changed(f.home); await tick()
  assert.deepEqual([created, disposed], [1, 0], "the same settings after the gap change nothing")
  // Only a received snapshot changes delivery: new settings replace it, a snapshot without tui ends it.
  f.snapshot.tui = { ...tui, staleReminderSeconds: 120 } as never; f.runtime.changed(f.home); await tick()
  assert.deepEqual([created, disposed], [2, 1])
  delete (f.snapshot as { tui?: unknown }).tui; f.runtime.changed(f.home); await tick()
  assert.deepEqual([created, disposed], [2, 2])
})

const notifications = () => ({ show: async () => undefined, dispose() {} })
const tui = { ...parseNotificationConfig(), customSounds: false, soundGeneration: 0 }
const confirmed = (sessionID: string, permissionID: string) => ({ sessionID, permissionID, attempt: `attempt-${permissionID}`, decision: "once" as const, revision: 1 })

for (const childAutomatic of [false, true]) test(`a Safe worktree permission uses child automation (${childAutomatic}) for its attention banner`, async t => {
  const f = viewerFixture()
  t.after(() => f.life.stop())
  const events = new EventEmitter()
  t.mock.method(f.ctx.data, "listen", (listener: () => void) => {
    events.on("event", listener)
    return () => { events.off("event", listener) }
  })
  const location = { directory: "/worktree" }
  f.sessions.set("child", { id: "child", parentID: "root", location })
  const enabled = { autoApprove: true, autoRejectSteering: true, fastMode: false }
  const advisory = { autoApprove: false, autoRejectSteering: false, fastMode: false, unavailable: "ledger" as const }
  f.snapshot.automation = childAutomatic ? advisory : enabled
  f.snapshot.tui = tui
  const value = row("pending", "child")
  delete value.view.autoApproval
  const snapshot = { ...f.snapshot, location, views: [value], automation: childAutomatic ? enabled : advisory }
  const child = { feed: { ...f.home.feed, location }, snapshot: () => snapshot }
  const banners: string[] = []
  const runtime = setupHostRuntime(f.ctx, f.life, { notifications: () => ({
    async show(message) { if (message.banner) banners.push(message.kind); return undefined }, dispose() {},
  }) }, f.home, at => at.directory === location.directory ? child : f.home)
  runtime.changed(f.home, "baseline")
  runtime.changed(child, "baseline")
  await tick()
  f.native.set("child", [value.view.request])
  events.emit("event", { details: { type: "permission.asked", location, data: value.view.request } })
  await tick()
  assert.deepEqual(banners, childAutomatic ? [] : ["attention"])
  if (childAutomatic) {
    snapshot.automation = advisory
    runtime.changed(child, "live")
    await tick()
    assert.deepEqual(banners, ["attention"], "losing the child's ledger makes the same waiting request actionable")
  }
})

test("a fast rejection resolved before acknowledgement delivers only its later confirmation", t => {
  const f = viewerFixture({ notifications })
  t.after(() => f.life.stop())
  const handed = t.mock.method(HostNotifications.prototype, "confirmed")
  f.snapshot.tui = tui
  f.runtime.changed(f.home, "baseline")
  const retained = row("early", "root")
  Object.assign(retained.view, { resolved: true, retained: true, autoDecision: "reject", autoApproval: { status: "allowing" } })
  f.snapshot.views = [retained]
  f.runtime.changed(f.home, "live")
  assert.equal(handed.mock.callCount(), 0)
  f.snapshot.views = []
  f.snapshot.recent = [{ ...confirmed("root", "early"), decision: "reject" }]
  f.runtime.changed(f.home, "live")
  f.runtime.changed(f.home, "live")
  assert.deepEqual(handed.mock.calls.map(call => call.arguments[0].autoDecision), ["reject"])
})

test("baseline views and recent decisions stay silent when their session first becomes known", t => {
  const f = viewerFixture({ notifications })
  t.after(() => f.life.stop())
  const handed = t.mock.method(HostNotifications.prototype, "confirmed")
  f.snapshot.tui = tui
  const retained = row("retained", "missing")
  retained.view.resolved = true
  f.snapshot.views = [retained]
  f.snapshot.recent = [confirmed("missing", "old")]
  f.runtime.changed(f.home, "baseline")
  f.sessions.set("missing", { id: "missing", location: f.home.feed.location })
  f.snapshot.recent = [...f.snapshot.recent, confirmed("missing", "fresh")]
  f.runtime.changed(f.home, "live")
  f.runtime.changed(f.home, "live")
  assert.deepEqual(handed.mock.calls.map(call => call.arguments[0].request.id), ["fresh"])
})

test("five locations with full recent lists cannot evict one another's baseline confirmations", t => {
  const f = viewerFixture()
  t.after(() => f.life.stop())
  const life = new PluginLifecycle()
  t.after(() => life.stop())
  const handed = t.mock.method(HostNotifications.prototype, "confirmed")
  f.snapshot.tui = tui
  const sources = Array.from({ length: 5 }, (_, index) => {
    const location = index ? { directory: `/member-${index}` } : f.home.feed.location
    const snapshot = index ? { ...f.snapshot, location } : f.snapshot
    const source = index ? { feed: { ...f.home.feed, location }, snapshot: () => snapshot } : f.home
    const session = `member-${index}`
    f.sessions.set(session, { id: session, location })
    snapshot.recent = Array.from({ length: 64 }, (_, n) => confirmed(session, `old-${n}`))
    return source
  })
  const runtime = setupHostRuntime(f.ctx, life, { notifications }, f.home,
    location => sources.find(source => source.feed.location.directory === location.directory))
  for (const source of sources) runtime.changed(source, "baseline")
  for (const source of sources) runtime.changed(source, "live")
  assert.equal(handed.mock.callCount(), 0)
  f.snapshot.recent = [...f.snapshot.recent.slice(2), confirmed("member-1", "foreign"), confirmed("member-0", "fresh")]
  runtime.changed(f.home, "live")
  assert.deepEqual(handed.mock.calls.map(call => call.arguments[0].request.id), ["fresh"])
})
