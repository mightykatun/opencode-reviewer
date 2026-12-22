import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as tick } from "node:timers/promises"
import { EventEmitter, on } from "node:events"
import type { Plugin } from "@opencode/plugin/tui"
import type { KeymapLayer } from "@opencode/plugin/tui/context"
import { getOwner, onCleanup, runWithOwner } from "solid-js"
import { PluginLifecycle } from "../src/plugin-lifecycle.js"
import { viewerFeed } from "../src/viewer-feed.js"
import { setupCli } from "../src/cli-plugin.js"
import { viewerFixture } from "./viewer-fixture.js"
import { monotonicTimers } from "./reviewer-clock.js"

test("each subscription filters location, fences old snapshots and recovers from a restarted reviewer", async t => {
  const life = new PluginLifecycle()
  t.after(() => life.stop())
  const location = { directory: "/project" }
  let revision = 4
  let nonce = "10000000-1000-4000-8000-100000000000"
  const firstNonce = nonce
  const calls: string[] = []
  let off = 0
  const events = new EventEmitter()
  const changed = (event: { location: typeof location }) => events.emit("changed", event)
  const publish: (number | undefined)[] = []
  const client = { rpc: () => ({
    events: { async *subscribe(name: string, { signal }: { signal: AbortSignal }) {
      assert.equal(name, "changed")
      try {
        for await (const [event] of on(events, name, { signal })) yield event
      } finally { off++ }
    } },
    identity: async () => { calls.push("identity"); return { nonce, pid: 5 } },
    snapshot: async (_input: unknown, opts: { location: unknown }) => {
      calls.push("snapshot")
      assert.deepEqual(opts.location, location)
      return { nonce, location, revision, historyRevision: 0, views: [], recent: [], hosting: { status: "verified" }, review: { enabled: false, reason: "no-policy" } }
    },
  }) } as unknown as Plugin.Context["client"]
  const feed = viewerFeed(client, location, life, data => publish.push(data?.revision))
  await tick()
  revision = 5
  changed({ location: { directory: "/other" } })
  await tick()
  assert.deepEqual(publish, [4])
  changed({ location })
  await tick()
  revision = 3
  changed({ location })
  await tick()
  assert.deepEqual(publish, [4, 5])
  nonce = "x".repeat(36)
  changed({ location })
  await tick()
  nonce = "20000000-1000-4000-8000-100000000000"
  changed({ location })
  await tick()
  assert.deepEqual(publish, [4, 5, undefined, 3])
  nonce = firstNonce
  revision = 100
  changed({ location })
  await tick()
  assert.deepEqual(publish, [4, 5, undefined, 3], "a late snapshot of the retired runtime cannot replace the new baseline")
  assert.deepEqual(calls, Array(6).fill("snapshot"), "one snapshot RPC per refresh, including reconnect and recovery")
  for (let index = 0; index < 65; index++) {
    nonce = `30000000-1000-4000-8000-${index.toString(16).padStart(12, "0")}`
    await feed.refresh()
  }
  const count = publish.length
  nonce = firstNonce
  revision++
  await feed.refresh()
  assert.equal(publish.length, count, "the oldest retired nonce remains fenced beyond 64 replacements")
  await life.stop()
  assert.equal(off, 1)
})

for (const settle of ["during gap", "after resubscription"]) test(`a pre-gap read settling ${settle} cannot consume the replacement baseline`, async t => {
  const life = new PluginLifecycle()
  t.after(() => life.stop())
  const location = { directory: "/project" }, nonce = "10000000-1000-4000-8000-100000000000"
  const events = new EventEmitter()
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  let calls = 0, revision = 1
  const client = { rpc: () => ({
    events: { async *subscribe(_name: string, { signal }: { signal: AbortSignal }) {
      for await (const [event] of on(events, "changed", { signal })) {
        if (!event) return
        yield event
      }
    } },
    snapshot: async () => {
      const snapshot = { location, nonce, revision, historyRevision: 0, views: [], recent: revision < 3 ? [] : [
        { sessionID: "s", permissionID: "gap", attempt: "a", decision: "once", revision: 3 },
      ], review: { enabled: true }, hosting: { status: "verified" } }
      if (++calls === 2) await hold
      return snapshot
    },
  }) } as unknown as Plugin.Context["client"]
  const published: string[] = []
  const feed = viewerFeed(client, location, life, (value, change) => published.push(`${change}:${value?.revision}`))
  await tick()
  revision++
  events.emit("changed", { location })
  await tick()
  assert.equal(calls, 2)
  events.emit("changed", null)
  await tick()
  revision++
  if (settle === "during gap") {
    release()
    await tick()
    assert.equal(calls, 2, "no snapshot starts without a subscription")
  }
  const reconnected = feed.refresh()
  release()
  await reconnected
  revision++
  events.emit("changed", { location })
  await tick()
  assert.deepEqual(published, ["baseline:1", "baseline:undefined", "baseline:3", "live:4"])
})

test("subscription loss clears the last report once even when every replacement closes before its read fails", async t => {
  const life = new PluginLifecycle()
  t.after(() => life.stop())
  const events = new EventEmitter()
  const location = { directory: "/project" }
  let revision = 1, failing = false
  let rejectRead!: (error: Error) => void
  let reads = 0
  const client = { rpc: () => ({
    events: { async *subscribe(_name: string, { signal }: { signal: AbortSignal }) {
      for await (const [event] of on(events, "changed", { signal })) {
        if (!event) return
        yield event
      }
    } },
    snapshot: async () => {
      reads++
      if (failing) await new Promise<void>((_resolve, reject) => { rejectRead = reject })
      return { nonce: "10000000-1000-4000-8000-100000000000", location, revision, historyRevision: 0, recent: [],
        hosting: { status: "verified" }, review: { enabled: true },
        views: [{ attempt: "a", head: true, view: { request: { id: "p", sessionID: "s" }, review: "a", status: "complete",
          assessment: { safe: true, reason: "Read only", desc: "Lists files" } } }] }
    },
  }) } as unknown as Plugin.Context["client"]
  const published: string[] = []
  const feed = viewerFeed(client, location, life, (value, change) => published.push(`${change}:${value?.revision}`))
  await tick()
  events.emit("changed", null)
  await tick()
  assert.deepEqual(published, ["baseline:1", "baseline:undefined"], "stream closure alone clears the visible report")
  failing = true
  for (let i = 0; i < 6; i++) {
    const read = feed.refresh()
    events.emit("changed", null)
    await tick()
    rejectRead(Error("Reviewer unreachable"))
    await read
  }
  assert.equal(reads, 7)
  assert.deepEqual(published, ["baseline:1", "baseline:undefined"])
  failing = false
  revision++
  await feed.refresh()
  assert.deepEqual(published, ["baseline:1", "baseline:undefined", "baseline:2"])
})

test("same-route reconnect replaces location subscriptions and verifies the terminal's existing pin", async t => {
  const f = viewerFixture()
  t.after(() => f.life.stop())
  const life = new PluginLifecycle()
  t.after(() => life.stop())
  const calls: string[] = []
  let connected!: () => void
  let retired = 0
  const ctx = Object.create(f.ctx) as Plugin.Context
  Object.defineProperties(ctx, {
    client: { value: { ...f.ctx.client, rpc: () => ({
      events: { async *subscribe(_name: string, { signal }: { signal: AbortSignal }) {
        try { yield* on(new EventEmitter(), "changed", { signal }) }
        finally { retired++ }
      } },
      statistics: async () => null,
      snapshot: async (_input: unknown, { location }: { location: { directory: string } }) => {
        calls.push(location.directory)
        return { ...f.snapshot, location, nonce: "10000000-1000-4000-8000-100000000000", historyRevision: 0 }
      },
    }) } },
    data: { value: { ...f.ctx.data, on: (_name: string, cb: typeof connected) => { connected = cb
      return () => {} } } },
    ui: { value: { ...f.ctx.ui, tabs: { enabled: () => true, list: () => [{ sessionID: "other" }, { sessionID: "child" }] } } },
  })
  const child = { id: "C", sessionID: "child", action: "shell", resources: [] }
  const parent = { ...child, id: "R", sessionID: "root" }
  f.snapshot.views = [child, parent].map(request => ({ root: "root", attempt: request.id, head: true,
    view: { request, review: request.id, status: "analyzing" } }))
  for (const queue of [f.native, f.pending]) queue.set("child", [child])
  const cli = setupCli(ctx, life, {})
  await tick()
  assert.deepEqual(calls.sort(), ["/other", "/server/project"])
  assert.equal(cli.runtime?.selected()?.view.request.id, "C")
  for (const queue of [f.native, f.pending]) queue.set("root", [parent])
  await f.refresh()
  assert.equal(cli.runtime?.selected()?.view.request.id, "C")
  const before = cli.runtime
  connected()
  assert.notEqual(cli.runtime, before)
  assert.equal(cli.runtime?.selected(), undefined, "verification belongs to the new connection")
  await tick()
  assert.equal(retired, 2)
  assert.equal(calls.length, 4)
  assert.equal(cli.runtime?.selected()?.view.request.id, "C")
  await life.stop()
  assert.equal(retired, 4)

  const next = new PluginLifecycle()
  t.after(() => next.stop())
  const reloaded = setupCli(ctx, next, {})
  await tick()
  assert.equal(reloaded.runtime?.selected()?.view.request.id, "R", "plugin disposal drops the pin")
})

test("tab churn and reconnect dispose each location's commands and leave one owner for the real route", async t => {
  const clock = monotonicTimers(t, true), f = viewerFixture(), life = new PluginLifecycle()
  t.after(() => Promise.all([life.stop(), f.life.stop()]))
  const layers = new Set<KeymapLayer>(), slots = new Set<string>()
  const mounts = new Map<string, NonNullable<ReturnType<typeof getOwner>>>()
  let selected = f.ctx.location
  let connected!: () => void, tab = false
  const ctx = {
    get location() { return selected }, renderer: f.ctx.renderer,
    client: { ...f.ctx.client, rpc: () => ({
      events: { async *subscribe(_name: string, { signal }: { signal: AbortSignal }) {
        yield* on(new EventEmitter(), "changed", { signal })
      } },
      statistics: async () => null,
      snapshot: async (_input: unknown, { location }: { location: unknown }) =>
        ({ ...f.snapshot, location, nonce: "10000000-1000-4000-8000-100000000000", historyRevision: 0 }),
    }) },
    data: { ...f.ctx.data, on: (_name: string, cb: typeof connected) => { connected = cb; return () => {} } },
    keymap: { ...f.ctx.keymap, layer(factory: () => KeymapLayer) {
      assert.ok(getOwner(), "a timer or reconnect must install layers inside the location's Solid root")
      const layer = factory()
      layers.add(layer)
      onCleanup(() => layers.delete(layer))
    } },
    ui: { ...f.ctx.ui, tabs: { enabled: () => true, list: () => tab ? [{ sessionID: "other" }] : [] },
      slot(value: { prepend?: string; append?: string; after?: string }) {
        const id = `${value.append ?? value.prepend ?? value.after}:${slots.size}`
        slots.add(id)
        if (value.append === "app") mounts.set(id, getOwner()!)
        return () => { slots.delete(id); mounts.delete(id) }
      } },
  } as unknown as Plugin.Context
  const cli = setupCli(ctx, life, {})
  const mounted = new WeakSet<object>()
  const active = () => [...layers].filter(layer => typeof layer.enabled === "function" && layer.enabled())
  const assertOwners = (count: number) => {
    assert.equal(slots.size, count * 2 + 1, "one app and sidebar per location, one shared footer")
    assert.equal([...slots].filter(id => id.startsWith("prompt.footer.status:")).length, 1)
    assert.equal(mounts.size, count)
    // Mount the command portion of each app slot under its actual location owner.
    for (const [index, owner] of [...mounts.values()].entries()) {
      if (mounted.has(owner)) continue
      selected = index ? f.sessions.get("other")!.location : f.ctx.location
      runWithOwner(owner, () => cli.runtime!.registerCommands())
      mounted.add(owner)
    }
    selected = f.ctx.location
    assert.equal(layers.size, count * 5)
    assert.deepEqual(active().flatMap(layer => layer.commands?.map(c => c.id)).sort(),
      ["reviewer.disable", "reviewer.enable", "reviewer.history", "reviewer.history.toggle", "reviewer.instructions", "reviewer.lifetime", "reviewer.yolo", "reviewer.yoloff"])
  }
  await tick()
  assertOwners(1)
  for (let i = 0; i < 3; i++) {
    tab = true
    clock.tick(2000)
    await tick()
    assertOwners(2)
    const previous = active()
    f.route({ type: "session", sessionID: "other" })
    assertOwners(2)
    assert.ok(active().every(layer => !previous.includes(layer)))
    f.route({ type: "home" })
    assert.ok(active().every(layer => previous.includes(layer)))
    f.route({ type: "session", sessionID: "root" })
    connected()
    await tick()
    assertOwners(2)
    assert.ok(previous.every(layer => !layers.has(layer) && typeof layer.enabled === "function" && !layer.enabled()))
    tab = false
    clock.tick(2000)
    await tick()
    assertOwners(1)
  }
  await life.stop()
  assert.equal(layers.size, 0)
  assert.equal(slots.size, 0)
})
