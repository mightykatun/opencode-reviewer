import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { getEventListeners } from "node:events"
import path from "node:path"
import { verifiedSnapshot } from "../scripts/smoke-v2-rpc.mjs"
import { monitorSource, startMonitor } from "../scripts/smoke-monitor.mjs"
import { publishObservation, readObservation } from "../scripts/smoke-observations.mjs"
import { notificationSource, recordedBackend, setupNotifications } from "../scripts/smoke-notifications.mjs"

const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test("viewer fixture requires the service location and the expected policy state", async () => {
  const value = { location: { directory: "/project" }, hosting: { status: "verified" }, review: { enabled: true } }
  const service = { snapshot: async () => value }
  assert.equal(await verifiedSnapshot(service, "/project"), value)
  await assert.rejects(verifiedSnapshot(service, "/other"), assert.AssertionError)
  value.review = { enabled: false, reason: "no-policy" }
  assert.equal(await verifiedSnapshot(service, "/project", value.review), value)
  const invalid = { ...value, review: { enabled: false, reason: "invalid-policy" } }
  const replies = [value, invalid]
  assert.equal(await verifiedSnapshot({ snapshot: async () => replies.shift() }, "/project", invalid.review), invalid)
})

const paths = { project: "/fixture", initial: "/fixture/initial", control: "control", monitor: "monitor" }
const noOtherControls = () => ({ run: command => assert.fail(`Unexpected ${command.type}`) })
const kinds = ["review", "notifications", "steering", "worktree"]

for (const kind of kinds) {
  test(`${kind}: generated monitor executes a control and flushes events on disposal`, async t => {
    const dir = await mkdtemp("/tmp/opencode/reviewer-monitor-")
    t.after(() => rm(dir, { force: true, recursive: true }))
    const files = { ...paths, monitor: path.join(dir, "monitor"), control: path.join(dir, "control") }
    const entered = deferred()
    let listener
    const ctx = { app: { version: "test" }, entered,
      storage: { memory: (_key, { initial }) => [initial, update => update(initial)] },
      data: { listen(fn) { listener = fn; return () => { listener = undefined } } } }
    function configure(ctx, { location, record }) {
      return {
        run(command) { ctx.entered.resolve(); return { type: command.type, location, project: fixture.project } },
        dispose() { record.detached = true },
      }
    }
    const source = monitorSource(kind, files, configure)
    const { default: plugin } = await import(`data:text/javascript,${encodeURIComponent(source)}`)
    assert.equal(plugin.id, `fixture.${kind}.monitor`)
    await publishObservation(files.control, { type: "start", sequence: 1 })
    const stop = await plugin.setup(ctx)
    await entered.promise
    listener({ details: { type: "session.created", data: { sessionID: "probe" } } })
    await stop()
    const saved = await readObservation(files.monitor)
    assert.equal(listener, undefined)
    assert.equal(saved.detached, true)
    assert.deepEqual(saved.connectionBirths, [{ type: "session.created", data: { sessionID: "probe" } }])
    assert.deepEqual(saved.replies[1].value, { type: "start", location: { directory: kind === "review" ? paths.initial : paths.project }, project: paths.project })
  })

  test(`${kind}: disposal owns a late control read without consuming or dispatching its command`, async () => {
    const held = deferred(), entered = deferred(), snapshots = []
    let created = 0, closed = false, unsubscribed = false, memory
    const ctx = {
      app: { version: "fixture" },
      storage: { memory(_key, { initial }) { memory = structuredClone(initial); return [memory, update => update(memory)] } },
      data: { listen() { return () => { unsubscribed = true } } },
      client: { session: { async create(_input, options) {
        created++
        options.signal.throwIfAborted()
        return { id: "must-not-create" }
      } } },
    }
    const publisher = () => ({ publish(value) { snapshots.push(structuredClone(value)); return Promise.resolve() },
      flush: async () => {}, close: async () => { closed = true } })
    const read = () => { entered.resolve(); return held.promise }
    const stop = await startMonitor(ctx, kind, paths, noOtherControls, { read, publisher: publisher() })
    await entered.promise
    let settled = false
    const stopping = stop().then(() => { settled = true })
    await Promise.resolve()
    assert.equal(settled, false, "disposal retains the real unresolved file read")
    assert.equal(unsubscribed, true)
    held.resolve({ sequence: 1, type: "connection-probe" })
    await stopping
    assert.equal(created, 0, "no native transaction starts after disposal")
    assert.equal(memory.sequence, 0, "a fresh monitor may still consume this unstarted command")
    assert.deepEqual(memory.record.replies, {})
    assert.deepEqual(snapshots.at(-1).errors, [])
    assert.equal(snapshots.at(-1).cleaned, ["review", "notifications"].includes(kind) ? true : undefined)
    assert.equal(closed, true)
  })
}

test("notification monitor reload repeats an aborted read without replaying side effects", async () => {
  const entered = deferred(), replied = deferred()
  let memory, reads = 0, writes = 0
  const ctx = { app: { version: "fixture" },
    storage: { memory(_key, { initial }) { memory ??= structuredClone(initial); return [memory, update => update(memory)] } },
    data: { listen: () => () => {} },
    client: { plugin: { list(_input, { signal }) {
      if (++reads > 1) return Promise.resolve({ data: [] })
      entered.resolve()
      return new Promise((_yes, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
    } }, session: { create() { writes++; throw Error("No side effects") } } } }
  const publisher = () => ({ publish(value) {
    if (value.replies[1]) replied.resolve()
    return Promise.resolve()
  }, flush: async () => {}, close: async () => {} })
  const setup = () => startMonitor(ctx, "notifications", paths, noOtherControls, {
    read: async () => ({ sequence: 1, type: "plugins" }), publisher: publisher() })
  const stopFirst = await setup()
  await entered.promise
  await stopFirst()
  assert.equal(memory.sequence, 0, "an interrupted read remains unconsumed")
  const stopSecond = await setup()
  await replied.promise
  await stopSecond()
  assert.equal(reads, 2)
  assert.equal(writes, 0)
  assert.equal(memory.sequence, 1)
  assert.deepEqual(memory.record.replies[1].value, { data: [] })
})

test("read-only controls commit on settlement while dispatch and eager controls commit on admission", async () => {
  for (const [kind, command, eager] of [
    ["review", { type: "keymap", dispatch: false }, false],
    ["review", { type: "keymap", dispatch: true }, true],
    ["review", { type: "pending" }, false],
    ["notifications", { type: "form" }, false],
    ["notifications", { type: "answer" }, true],
    ["steering", { type: "pending" }, true],
    ["worktree", { type: "pending" }, true],
  ]) {
    const entered = deferred(), release = deferred()
    let memory
    const ctx = { app: {}, storage: { memory(_key, { initial }) {
      memory = initial
      return [initial, update => update(initial)]
    } }, data: { listen: () => () => {} } }
    const stop = await startMonitor(ctx, kind, paths, () => ({ run() { entered.resolve(); return release.promise } }), {
      read: async () => ({ ...command, sequence: 1 }), publisher: { publish() {}, flush() {}, close() {} },
    })
    await entered.promise
    try { assert.equal(memory.sequence, eager ? 1 : 0, `${kind}/${command.type}`) }
    finally { release.resolve(false); await stop() }
    assert.equal(memory.sequence, 1)
    assert.deepEqual(memory.record.replies[1], { value: false })
  }
})

for (const kind of kinds) {
  for (const type of ["connection-probe", "remove-probe"]) {
    test(`${kind}: reload drains ${type} and preserves its reply without replaying the native write`, async () => {
      const entered = deferred(), response = deferred()
      const budgets = [], timeoutMs = type === "connection-probe" ? 8500 : 60000
      const timeout = ms => { budgets.push(ms); return AbortSignal.timeout(ms) }
      let memory, signal, writes = 0, closed = 0
      const transaction = (_input, options) => {
        writes++; signal = options.signal; entered.resolve()
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          response.promise.then(resolve)
        })
      }
      const ctx = { app: { version: "fixture" },
        storage: { memory(_key, { initial }) { memory ??= structuredClone(initial); return [memory, update => update(memory)] } },
        data: { listen: () => () => {} },
        client: { session: { create: transaction, remove: transaction } } }
      const publisher = () => ({ publish: () => Promise.resolve(), flush: async () => {}, close: async () => { closed++ } })
      const setup = () => startMonitor(ctx, kind, paths, noOtherControls, { timeout, publisher: publisher(),
        read: async () => ({ sequence: 1, type, sessionID: "owned-probe", timeoutMs }) })
      const stopFirst = await setup()
      await entered.promise
      assert.equal(memory.sequence, 1, "Native writes are consumed before dispatch")
      let settled = false
      const stopping = stopFirst().then(() => { settled = true })
      await Promise.resolve()
      assert.equal(signal.aborted, false, "Reload must not discard the reply to an already-dispatched prompt-free write")
      const budget = ["review", "notifications"].includes(kind) ? Math.min(15000, timeoutMs) : 15000
      assert.deepEqual(budgets, [budget], "Drain preserves the fixture's native RPC budget")
      assert.equal(settled, false, "Disposal owns the exact native transaction through settlement")
      assert.equal(closed, 0)
      response.resolve(type === "connection-probe" ? { id: "owned-probe" } : undefined)
      await stopping
      const expected = { value: type === "connection-probe" ? { id: "owned-probe" } : null }
      assert.deepEqual(memory.record.replies[1], expected)
      assert.deepEqual(memory.record.errors, [])
      const stopSecond = await setup()
      await stopSecond()
      assert.equal(writes, 1, "The consumed control can never replay after reload")
      assert.deepEqual(memory.record.replies[1], expected)
      assert.equal(closed, 2)
    })
  }
}

test("notification fixture acknowledges dispatch before held observation writes, which disposal still owns", async () => {
  const held = deferred(), snapshots = []
  let hold = false, backend, closed = false
  const publisher = () => ({ publish(record) {
    snapshots.push(structuredClone(record))
    return hold ? held.promise : Promise.resolve()
  }, flush: () => hold ? held.promise : Promise.resolve(), close: async () => { closed = true } })
  const production = { withHistoryObservations(_history, _options, factory) { return {
    async setup() { backend = factory(() => {}, { notifications: {} }); return () => backend.dispose() },
  } } }
  const session = { family: () => ["fixture", "child"], permission: { list: () => [] }, status: () => "idle",
    form: { list: (id, location) => id === "global" ? [location.directory] : [] } }
  const stop = await setupNotifications({ data: { session } }, production,
    { project: paths.project, notifications: { main: "observation" }, setupControl: "control" },
    { publish: publisher, read: async () => ({ phase: "main" }) })
  hold = true
  const abort = new AbortController()
  const handle = await backend.show({ kind: "attention", sessionID: "fixture" }, abort.signal)
  await handle.dispatched
  assert.equal(snapshots.at(-1).events.filter(event => event.type === "show").length, 1)
  assert.deepEqual(snapshots.at(-1).events[0].native.family, ["fixture", "child"])
  assert.deepEqual(snapshots.at(-1).events[0].native.globalForms, [paths.project])
  let settled = false
  const stopping = stop().then(() => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false, "cleanup retains the actual observation write")
  assert.equal(closed, false)
  held.resolve()
  await stopping
  assert.equal(closed, true)
  assert.equal(snapshots.at(-1).cleaned, true)
  assert.equal(snapshots.at(-1).owned, 0)
  assert.deepEqual(snapshots.at(-1).events.map(event => event.type), ["show", "close", "disposed"])
  assert.deepEqual(getEventListeners(abort.signal, "abort"), [])
})

test("review click dispatch waits for the observation flush and releases each handle once", async () => {
  const entered = deferred(), flush = deferred(), abort = new AbortController()
  const record = { owned: 0, events: [], disposed: false }
  const backend = recordedBackend(record, { flush: () => { entered.resolve(); return flush.promise } }, () => {})
  let dispatched = false
  const first = backend.show({ kind: "approved" }, abort.signal).then(handle => { dispatched = true; return handle })
  await entered.promise
  assert.equal(dispatched, false)
  assert.equal(record.owned, 1)
  abort.abort()
  assert.equal(record.owned, 0)
  flush.resolve()
  const handle = await first
  handle.close()
  await handle.closed
  const other = new AbortController()
  const second = await backend.show({ kind: "approved" }, other.signal)
  await backend.dispose()
  await backend.dispose()
  await second.closed
  assert.equal(record.owned, 0)
  assert.deepEqual(getEventListeners(other.signal, "abort"), [])
  assert.deepEqual(record.events.map(({ event, id }) => [event, id]),
    [["show", 1], ["close", 1], ["show", 2], ["close", 2], ["disposed", undefined]])
  await assert.rejects(backend.show({}, other.signal), /unavailable/)
})

test("generated steering and worktree viewer flushes messages before returning handles", async t => {
  const dir = await mkdtemp("/tmp/opencode/reviewer-notifications-")
  t.after(() => rm(dir, { recursive: true, force: true }))
  const notifications = path.join(dir, "notifications.json")
  const mock = `export const withNotifications = factory => ({ setup(ctx) {
    ctx.backend = factory()
    return () => ctx.backend.dispose()
  } })`
  const source = notificationSource(`data:text/javascript,${encodeURIComponent(mock)}`, { notifications })
  const { default: plugin } = await import(`data:text/javascript,${encodeURIComponent(source)}`)
  assert.equal(plugin.id, "opencode-reviewer")
  const ctx = {}, stop = await plugin.setup(ctx)
  const message = { kind: "steered" }, abort = new AbortController()
  const first = ctx.backend.show(message, abort.signal)
  abort.abort()
  await (await first).closed
  assert.deepEqual(await readObservation(notifications), [message])
  const second = await ctx.backend.show(message, new AbortController().signal)
  await stop()
  await second.closed
  assert.deepEqual(await readObservation(notifications), [message, message])
})
