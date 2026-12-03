import assert from "node:assert/strict"
import { monotonicTimers } from "./reviewer-clock.js"
import { test } from "node:test"
import { setImmediate as settle } from "node:timers/promises"
import { HistoryController, type HistoryViewState } from "../src/history-controller.js"
import type { HistorySelection } from "../src/history-schema.js"
import type { HistoryQuery } from "../src/history-records.js"
import { opaque } from "../src/history-records.js"
import { historyLayout, historyMetadata } from "../src/history-layout.js"
import { uiText } from "../src/ui-text.js"
import { SessionAncestry } from "../src/session-ancestry.js"
import { HistoryCoordinator } from "../src/history-coordinator.js"
import { viewerHistory } from "../src/viewer-history.js"
import type { ViewerFeed } from "../src/viewer-feed.js"

const tick = async () => { for (let n = 0; n < 8; n++) await Promise.resolve() }
const entry = "a".repeat(64)
const selection: HistorySelection = { revision: 1, total: 1, rank: 1, entry,
  order: { completed: 1, tie: "r", id: entry }, record: { outcome: "manual",
    context: { root: "root", session: "root", permission: "p", review: "r", category: "bash", configuredModel: "m", provider: "https://example.com" },
    payload: { safe: true, completedAt: 1, desc: "report" } } }
function fixture(t: any, history?: (id: string, signal: AbortSignal) => Promise<HistorySelection>) {
  const pending: { query: HistoryQuery; signal: AbortSignal; resolve: (s: HistorySelection) => void; reject: () => void }[] = []
  let published: HistoryViewState | undefined
  const adapter = viewerHistory({
    signal: new AbortController().signal, location: { directory: "/project" },
    rpc: { history: (input: { sessionID: string }, options: { signal: AbortSignal }) => {
      const { sessionID, ...cursor } = input
      if (history) return history(sessionID, options.signal)
      return new Promise((resolve, reject) => pending.push({
        query: { type: "history", root: sessionID, ...cursor }, signal: options.signal,
        resolve, reject: () => reject(Error("RPC unavailable")),
      }))
    } },
  } as unknown as ViewerFeed, () => true)
  const controller = new HistoryController(adapter.reader, state => { published = state })
  t.after(() => controller.dispose())
  return { controller, pending, commit: adapter.changed, get published() { return published } }
}
test("history has independent exact copy and extreme footer layouts", () => {
  assert.deepEqual(uiText.history.outcomes, { auto: "Auto approved", manual: "Manually approved", approved: "Manually approved", cancelled: "Canceled", rejected: "Rejected" })
  assert.equal(uiText.commands.history, "Reviewer: Report history")
  assert.deepEqual([uiText.history.heading, uiText.history.close, uiText.history.older, uiText.history.newer,
    uiText.history.empty, uiText.history.loading, uiText.history.unavailable, uiText.history.unreadable],
  ["Analysis history", "Close", "<", ">", "No history entries", "Loading history", "History could not be read", "! Unreadable entry"])
  assert.equal(uiText.history.model("fixture"), "model: fixture")
  assert.equal(uiText.history.provider("https://example.com"), "provider: https://example.com")
  assert.equal(uiText.history.index(12, 300), "12/300")
  assert.deepEqual(historyLayout("Manually approved", "1/1"), { label: "Manually approved", rows: 1 })
  for (const [label, short] of [["Auto approved", "Aut..ved"], ["Manually approved", "Man..ved"], ["Canceled", "Canceled"], ["Rejected", "Rejected"], ["Approved", "Approved"]]) {
    assert.deepEqual(historyLayout(label, "123456789/123456789"), { label: short, rows: 1 })
    assert.deepEqual(historyLayout(label, "123456789/1234567890"), { label, rows: 2 })
  }
  assert.deepEqual(historyLayout("Manually approved", "9007199254740991/9007199254740991"), { label: "Manually approved", rows: 3 })
  assert.equal(historyLayout("Manually approved", "12345678/123456789").label, "Manu..ved")
})
test("historical metadata order, fallback, usage independence and control sanitization", () => {
  assert.equal(historyMetadata(selection.record!), "cost: $0.0000\nmodel: m\nprovider: https://example.com")
  assert.equal(historyMetadata({ ...selection.record!, payload: { ...selection.record!.payload, reportedModel: "reported",
    usage: { input: 12, output: 3, cost: 0.0001 }, timing: { ratingMs: 1250, fullReportMs: 3500 } } }),
    "tokens: 12 in 3 out\ncost: $0.0001\nmodel: reported\nprovider: https://example.com\nTime to first rating: 1.25s\nTime to full report: 3.50s")
  const unsafe = historyMetadata({ ...selection.record!, payload: { ...selection.record!.payload, reportedModel: "x\x1b[31m\u202ey" } })
  assert.ok(!unsafe.includes("\x1b")); assert.ok(!unsafe.includes("\u202e")); assert.ok(!unsafe.includes("lifetime"))
})
test("the history RPC receives the selected descendant and resolves its root on the server", async t => {
  const sessions: string[] = [], roots: string[] = []
  const ancestry = new SessionAncestry(async id => ({ id, ...(id === "child" ? { parentID: "root" } : {}) }))
  const h = new HistoryCoordinator({ admit: () => true, query: async () => selection, onCommit: () => () => {} },
    (id, signal) => ancestry.root(id, signal))
  t.after(() => h.dispose())
  const f = fixture(t, async (id, signal) => {
    sessions.push(id); roots.push(await h.root(id, signal)); return selection
  })
  f.controller.open("child"); await settle()
  assert.deepEqual(sessions, ["child"]); assert.deepEqual(roots, ["root"])
  assert.equal(f.controller.state.selection, selection)
})
for (const kind of ["missing", "cycle", "depth"] as const) test(`history RPC reports unavailable for server ${kind} ancestry`, async t => {
  const sessions: string[] = []
  const ancestry = new SessionAncestry(async id => {
    if (kind === "missing") return undefined
    return { id, parentID: kind === "cycle" ? id : String(Number(id) + 1) } as any
  })
  const f = fixture(t, async (id, signal) => {
    sessions.push(id); await ancestry.root(id, signal); return selection
  })
  f.controller.open("0"); await settle()
  assert.equal(f.controller.state.status, "error"); assert.deepEqual(sessions, ["0"])
})
test("unavailable history RPC retries after two seconds and close cancels polling", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] })
  let attempts = 0
  const f = fixture(t, async () => { if (++attempts === 1) throw Error("unavailable"); return selection })
  f.controller.open("child"); await tick(); assert.equal(f.controller.state.status, "error")
  t.mock.timers.tick(1999); await tick(); assert.equal(attempts, 1)
  t.mock.timers.tick(1); await tick(); assert.equal(attempts, 2)
  assert.equal(f.controller.state.status, "ready")
  f.controller.close(); t.mock.timers.tick(4000); await tick(); assert.equal(attempts, 2)
})
test("open, insertion refresh, replacement and repeat preserve identity but reset appropriate scroll", async t => {
  const f = fixture(t), c = f.controller
  c.open("child"); await tick(); assert.deepEqual(f.pending[0]!.query, { type: "history", root: "child" })
  f.pending.shift()!.resolve(selection); await tick(); c.scroll = 17
  f.commit(); f.pending.shift()!.resolve({ ...selection, total: 2 }); await tick()
  assert.equal(c.scroll, 17); assert.equal(c.state.selection?.entry, entry)
  f.commit(); f.pending.shift()!.resolve({ ...selection, record: { ...selection.record!, outcome: "auto" } }); await tick()
  assert.equal(c.scroll, 17)
  f.commit(); f.pending.shift()!.resolve({ ...selection, order: { ...selection.order!, tie: "new" } }); await tick()
  assert.equal(c.scroll, 0)
  c.scroll = 20; c.open("child"); await tick(); assert.equal(c.scroll, 0); assert.equal((f.pending[0]!.query as any).entry, undefined)
})
test("close, route change and disposal invalidate pending snapshots", async t => {
  for (const action of ["close", "route", "dispose"] as const) {
    const f = fixture(t), c = f.controller
    c.open("root"); assert.equal(c.isCurrent("root"), true); assert.equal(c.isCurrent("child"), false); await tick()
    if (action === "route") c.route("child")
    else c[action]()
    f.pending[0]!.resolve(selection); await tick(); assert.equal(c.state.open, false)
    assert.equal(c.isCurrent("root"), false)
  }
})

for (const action of ["close", "route", "durable-deleted", "dispose"] as const)
  test(`${action} releases a loaded report from current and published state despite late reads`, async t => {
    const f = fixture(t), c = f.controller
    c.open("child"); await tick(); f.pending.shift()!.resolve(selection); await tick()
    assert.equal(c.state.selection?.record?.payload.desc, "report")
    assert.equal(f.published?.selection?.record?.payload.desc, "report")
    c.recordScroll(17)
    f.commit(); const late = f.pending.shift()!
    if (action === "route") c.route("other")
    else if (action === "durable-deleted") { late.resolve({ revision: 2, total: 0, rank: 0, deleted: true }); await tick() }
    else c[action]()
    const released = () => {
      assert.equal(c.state.open, false)
      assert.equal(c.state.selection, undefined, "the controller must release the selected report, not merely hide it")
      assert.equal(f.published?.selection, undefined, "the latest publication must also release the report")
      assert.equal(Reflect.get(c, "target"), undefined, "no pending notification target may remain")
      assert.equal(Reflect.get(c, "refresh"), undefined, "the terminal controller must detach its refresh owner")
    }
    released()
    if (action !== "durable-deleted") { late.resolve(selection); await tick(); released() }
  })

test("temporary read failure preserves scroll and requests layout restoration for the same report", async t => {
  const f = fixture(t), c = f.controller
  c.open("root"); await tick(); f.pending.shift()!.resolve(selection); await tick()
  c.scroll = 17
  const reset = c.state.reset
  f.commit(); f.pending.shift()!.reject(); await tick()
  assert.equal(c.state.status, "error")
  assert.equal(c.state.selection?.record?.payload, selection.record!.payload)
  c.recordScroll(0) // The temporary message's measured scroll extent collapses.
  assert.equal(c.scroll, 17)
  f.commit(); f.pending.shift()!.resolve(selection); await tick()
  assert.equal(c.scroll, 17)
  assert.ok(c.state.reset > reset, "the remounted Markdown must restore its saved offset after layout")
  c.recordScroll(23); assert.equal(c.scroll, 23)
})
test("selection races discard old reads and navigation ends do not issue queries", async t => {
  const f = fixture(t), c = f.controller
  c.open("root"); await tick(); f.pending.shift()!.resolve(selection); await tick()
  c.navigate("older"); c.navigate("newer"); assert.equal(f.pending.length, 0)
  f.commit(); c.open("other"); await tick()
  f.pending[0]!.resolve({ ...selection, total: 99 }); await tick()
  assert.equal(c.state.selection, undefined)
  f.pending[1]!.resolve({ revision: 0, total: 0, rank: 0 }); await tick()
  assert.equal((c.state.selection as HistorySelection | undefined)?.total, 0)
})
test("durable selected-child removal refreshes by saved cursor and retains adjacent navigation", async t => {
  const f = fixture(t), c = f.controller
  const child: HistorySelection = { ...selection, session: "child", older: "b".repeat(64), newer: "c".repeat(64),
    record: { ...selection.record!, context: { ...selection.record!.context, session: "child" },
      payload: { ...selection.record!.payload, desc: "deleted child plaintext" } } }
  c.open("root"); await tick(); f.pending.shift()!.resolve(child); await tick()
  assert.equal(f.published?.selection?.record?.payload.desc, "deleted child plaintext")
  c.recordScroll(23); const reset = c.state.reset
  f.commit()
  assert.deepEqual(f.pending[0]!.query, { type: "history", root: "root", entry: child.entry, order: child.order })
  const adjacent: HistorySelection = { ...selection, entry: child.newer, order: { completed: 2, tie: "next", id: child.newer! }, older: child.older }
  f.pending.shift()!.resolve(adjacent); await tick()
  assert.equal(c.state.selection, adjacent); assert.equal(c.state.status, "ready")
  assert.equal(c.scroll, 0); assert.ok(c.state.reset > reset)
  c.navigate("older")
  assert.deepEqual(f.pending[0]!.query, { type: "history", root: "root", entry: adjacent.entry, order: adjacent.order, direction: "older" })
})

const target = { session: "root", permission: "p" }
const targeted: HistorySelection = { ...selection, entry: opaque("/project", "p"),
  order: { ...selection.order!, id: opaque("/project", "p") } }

test("notification selection waits for its exact committed entry, then retains it and permits browsing", async t => {
  const f = fixture(t), c = f.controller
  let ready = 0
  c.openPermission("root", target, () => ready++)
  await tick()
  assert.equal(c.state.open, false)
  assert.deepEqual(f.pending[0]!.query, { type: "history", root: "root", permission: target })
  f.pending.shift()!.resolve({ revision: 1, total: 2, rank: 0 }); await tick()
  assert.equal(c.state.open, false)
  f.commit(); f.pending.shift()!.resolve({ ...targeted, total: 3, rank: 1, newer: "b".repeat(64) }); await tick()
  assert.equal(c.state.open, true); assert.equal(c.state.selection?.entry, targeted.entry); assert.equal(ready, 1)
  c.scroll = 10
  f.commit(); f.pending.shift()!.resolve({ ...targeted, total: 4, rank: 1, newer: "b".repeat(64) }); await tick()
  assert.equal(c.scroll, 10); assert.equal(ready, 1)
  c.navigate("newer")
  assert.equal((f.pending[0]!.query as Extract<HistoryQuery, { type: "history" }>).direction, "newer")
})

test("missing, unreadable, wrong-scope or wrong-permission targets never show another saved report", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] })
  for (const value of [{ revision: 1, total: 4, rank: 0 }, { ...targeted, record: undefined, unreadable: true },
    ...["root", "session", "permission"].map(field => ({ ...targeted,
      record: { ...targeted.record!, context: { ...targeted.record!.context, [field]: "wrong" } } }))]) {
    const f = fixture(t); let ready = 0
    f.controller.openPermission("root", target, () => ready++); await tick()
    f.pending.shift()!.resolve(value); await tick()
    assert.equal(f.controller.state.open, false)
    t.mock.timers.tick(5000); await tick()
    f.commit()
    for (const read of f.pending) read.resolve(targeted)
    await tick(); assert.equal(f.controller.state.open, false); assert.equal(ready, 0)
  }
})

test("targeted open cancellation defeats late reads and never overrides a newer history command", async t => {
  for (const action of ["close", "route", "dispose", "open", "cancelPendingPermission"] as const) {
    const f = fixture(t); let ready = 0
    f.controller.open("root"); await tick(); f.pending.shift()!.resolve(selection); await tick()
    assert.equal(f.published?.selection?.record?.payload.desc, "report")
    const childTarget = { ...target, session: "child" }
    f.controller.openPermission("root", childTarget, () => ready++); await tick()
    assert.equal(f.published?.selection, undefined)
    assert.equal(Reflect.get(f.controller, "target")?.session, "child")
    const read = f.pending.shift()!
    if (action === "route") f.controller.route("other")
    else if (action === "open") f.controller.open("root")
    else f.controller[action]()
    assert.equal(Reflect.get(f.controller, "target"), undefined, "cancellation releases the target and its ready callback")
    assert.equal(f.published?.selection, undefined)
    await tick(); read.resolve({ ...targeted, record: { ...targeted.record!, context: { ...targeted.record!.context, session: "child" } } }); await tick()
    assert.equal(ready, 0); assert.equal(f.controller.state.selection, undefined)
    assert.equal(f.published?.selection, undefined)
    assert.equal(f.controller.state.open, action === "open")
  }
})

test("targeted history waits for its report and retains actual read cleanup ownership", async t => {
  let commit = () => {}, finish!: (value: HistorySelection) => void, settleRead!: () => void
  let reads = 0, ready = 0
  const read = Object.assign(new Promise<HistorySelection>(resolve => { finish = resolve }),
    { settled: new Promise<void>(resolve => { settleRead = resolve }) })
  const c = new HistoryController({
    onCommit: cb => { commit = cb; return () => {} }, onWriteFailure: () => () => {},
    query: () => ++reads === 1 ? read : Promise.resolve(targeted),
  }, () => {})
  t.after(() => c.dispose())
  c.openPermission("root", target, () => ready++); await tick()
  finish({ revision: 1, total: 0, rank: 0 }); await tick()
  assert.equal(c.state.open, false)
  commit(); await tick(); assert.equal(reads, 1)
  settleRead(); await tick()
  assert.equal(reads, 2); assert.equal(c.state.open, true); assert.equal(ready, 1)
})

test("changing the selected session aborts the RPC and drops its late response", async t => {
  const f = fixture(t)
  f.controller.open("old")
  const old = f.pending.shift()!
  f.controller.open("new")
  const current = f.pending.shift()!
  assert.equal(old.signal.aborted, true)
  assert.equal(current.signal.aborted, false)
  assert.deepEqual(current.query, { type: "history", root: "new" })
  current.resolve({ ...selection, total: 2 }); await tick()
  old.resolve({ ...selection, total: 99 }); await tick()
  assert.equal(f.controller.state.selection?.total, 2)
  f.controller.close()
  assert.equal(current.signal.aborted, true)
})

for (const outcome of ["resolve", "reject"] as const) test(`history refresh retains RPC cleanup through late ${outcome} and close`, async t => {
  const clock = monotonicTimers(t, true)
  let release!: (v: HistorySelection) => void, reject!: (e: Error) => void, cleanup!: () => void, calls = 0
  const actual = new Promise<HistorySelection>((yes, no) => { release = yes; reject = no })
  const cleaning = new Promise<void>(yes => { cleanup = yes })
  const controller = new HistoryController({
    query: () => { calls++; return Object.assign(actual, { settled: cleaning }) }, onCommit: () => () => {},
  }, () => {})
  try {
    controller.open("old"); await settle()
    for (let n = 0; n < 10; n++) { clock.tick(2000); await settle() }
    assert.equal(calls, 1)
    if (outcome === "resolve") release(selection); else reject(Error("late failure"))
    await settle(); assert.equal(calls, 1)
    assert.equal(controller.state.status, outcome === "resolve" ? "ready" : "error")
    controller.close(); cleanup(); await settle()
    clock.tick(10000); await settle()
    assert.equal(calls, 1); assert.equal(controller.state.open, false)
  } finally { controller.dispose(); release(selection); cleanup(); await settle() }
})
