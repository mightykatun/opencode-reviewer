import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as tick } from "node:timers/promises"
import { EventEmitter, on } from "node:events"
import type { Plugin } from "@opencode/plugin/tui"
import { PluginLifecycle } from "../src/plugin-lifecycle.js"
import { setupCli } from "../src/cli-plugin.js"
import { viewerFixture } from "./viewer-fixture.js"
import { monotonicTimers } from "./reviewer-clock.js"
import { empty } from "../src/lifetime.js"

test("empty family verification reads only that family even at a shared location", async t => {
  for (const size of [1, 8, 64]) for (const locations of size === 1 ? [1] : [1, 4]) {
    const f = viewerFixture()
    await tick()
    const family = Array.from({ length: size }, (_, i) => i ? `child-${i}` : "root")
    const directories = Array.from({ length: locations }, (_, i) => i ? `/project-${i}` : f.home.feed.location.directory)
    family.slice(1).forEach((id, i) => f.sessions.set(id, { id, parentID: "root", location: { directory: directories[(i + 1) % locations]! } }))
    const unrelated = { id: "private", sessionID: "outside", action: "edit", resources: ["outside"], metadata: { patch: "x".repeat(65536) } }
    const reads: string[] = []
    let directBytes = 0, inventoryBytes = 0, inventories = 0
    t.mock.method(f.ctx.data.session, "family", () => family.slice(1))
    t.mock.method(f.ctx.client.permission, "list", async ({ sessionID }: { sessionID: string }) => {
      reads.push(sessionID)
      const result = sessionID === unrelated.sessionID ? [unrelated] : []
      directBytes += Buffer.byteLength(JSON.stringify(result))
      return result
    })
    // Measure the public location envelope before any client-side filtering.
    const request = { list: async ({ location }: { location: { directory: string } }) => {
      inventories++
      const value = { location, data: location.directory === directories[0] ? [unrelated] : [] }
      inventoryBytes += Buffer.byteLength(JSON.stringify(value))
      return value
    } }
    Object.assign(f.ctx.client.permission, { request })
    try {
      await f.refresh()
      assert.deepEqual(reads, family)
      assert.equal(inventories, 0)
      const proposed = await Promise.all(directories.map(directory => request.list({ location: { directory } })))
      assert.equal(inventories, locations)
      assert.equal(proposed.flatMap(v => v.data).some(item => family.includes(item.sessionID)), false)
      assert.ok(inventoryBytes > directBytes + 65536, "the location response includes unrelated operation data")
      t.diagnostic(JSON.stringify({ size, locations, directBytes, inventoryBytes }))
    } finally { await f.life.stop() }
  }
})

test("eight independent locations bound publication work and recover missed changes on the next poll", async t => {
  const clock = monotonicTimers(t, true), f = viewerFixture(), life = new PluginLifecycle()
  t.after(() => Promise.all([life.stop(), f.life.stop()]))
  const sessions = Array.from({ length: 8 }, (_, i) => ({ id: `root-${i}`, location: { directory: `/project-${i}` } }))
  for (const session of sessions) f.sessions.set(session.id, session)
  let current = sessions[0]!.location, revision = 1, snapshots = 0, bytes = 0
  const events = new EventEmitter(), statistics: string[] = []
  const family = new Map<string, string[]>()
  const ctx = {
    get location() { return current },
    renderer: f.ctx.renderer, keymap: f.ctx.keymap,
    data: { ...f.ctx.data, session: { ...f.ctx.data.session, family: (id: string) => family.get(id) ?? [] }, on: () => () => {} },
    ui: { ...f.ctx.ui, tabs: { enabled: () => true, list: () => sessions.map(({ id: sessionID }) => ({ sessionID })) } },
    client: { ...f.ctx.client, rpc: () => ({
      events: { async *subscribe(_name: string, { signal }: { signal: AbortSignal }) {
        for await (const [event] of on(events, "changed", { signal })) yield event
      } },
      statistics: async (_input: unknown, { location }: { location: typeof current }) => {
        statistics.push(location.directory)
        return { revision: 1, totals: empty() }
      },
      snapshot: async (_input: unknown, { location }: { location: typeof current }) => {
        const index = sessions.findIndex(value => value.location.directory === location.directory)
        const snapshot = { ...f.snapshot, location, revision, historyRevision: 0,
          nonce: `10000000-1000-4000-8000-10000000000${index}` }
        snapshots++
        bytes += Buffer.byteLength(JSON.stringify(snapshot))
        return snapshot
      },
    }) },
  } as unknown as Plugin.Context
  f.route({ type: "session", sessionID: sessions[0]!.id })
  const cli = setupCli(ctx, life, {})
  await tick()
  const callbacks = sessions.map(({ location }) => {
    current = location
    return t.mock.method(cli.runtime!, "changed")
  })
  current = sessions[0]!.location
  const counts = () => callbacks.map(fn => fn.mock.callCount())
  snapshots = bytes = statistics.length = 0
  clock.tick(2000)
  await tick()
  t.diagnostic(JSON.stringify({ idle: { snapshots, bytes, statistics: statistics.length } }))
  assert.equal(snapshots, 8)
  assert.deepEqual(statistics, [current.directory])
  assert.deepEqual(counts(), Array(8).fill(0))
  revision++
  for (const { location } of sessions) events.emit("changed", { location, data: { revision } })
  await tick()
  t.diagnostic(JSON.stringify({ publications: 8, callbacks: counts().reduce((a, b) => a + b) }))
  assert.equal(snapshots, 16)
  assert.deepEqual(counts(), Array(8).fill(1))
  revision++
  clock.tick(2000)
  await tick()
  assert.equal(snapshots, 24)
  assert.deepEqual(counts(), Array(8).fill(2), "a silent stream still recovers all locations in two seconds")
  assert.deepEqual(statistics, [current.directory, current.directory], "cross-writer polling remains active")

  const child = { id: "away", location: sessions[2]!.location, parentID: sessions[0]!.id }
  f.sessions.set(child.id, child)
  family.set(child.parentID, [child.id])
  clock.tick(2000)
  await tick()
  const change = async () => {
    events.emit("changed", { location: child.location, data: { revision: ++revision } })
    await tick()
  }
  await change()
  assert.deepEqual(counts(), [3, 2, 3, 2, 2, 2, 2, 2], "a member publication reaches its home")
  f.sessions.set("off-tab", { id: "off-tab", location: child.location, parentID: sessions[1]!.id })
  f.snapshot.recent = [{ sessionID: "off-tab", permissionID: "resolved", decision: "once", attempt: "a", revision }]
  await change()
  assert.deepEqual(counts(), [4, 3, 4, 2, 2, 2, 2, 2], "a recent decision still reaches its conversation")
})
