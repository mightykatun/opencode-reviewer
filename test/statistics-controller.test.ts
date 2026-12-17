import { test } from "node:test"
import assert from "node:assert/strict"
import { monotonicTimers } from "./reviewer-clock.js"
import { setImmediate as settle } from "node:timers/promises"
import { StatisticsController } from "../src/statistics-controller.js"
import { empty } from "../src/lifetime.js"
import type { HistoryRead } from "../src/history-store.js"
import type { HistoryResult } from "../src/history-schema.js"
import type { HistoryQuery } from "../src/history-records.js"
import { SessionAncestry } from "../src/session-ancestry.js"
import { HistoryCoordinator } from "../src/history-coordinator.js"
import { viewerHistory } from "../src/viewer-history.js"
import type { ViewerFeed } from "../src/viewer-feed.js"

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function fixture(t: any, inline = true) {
  const queries: HistoryQuery[] = [], calls: {
    value: ReturnType<typeof deferred<HistoryResult>>
    cleanup: ReturnType<typeof deferred<void>>
    signal?: AbortSignal
  }[] = []
  const commits = new Set<() => void>(), failures = new Set<() => void>()
  const controller = new StatisticsController({
    query(query, signal): HistoryRead {
      queries.push(query)
      const value = deferred<HistoryResult>(), cleanup = deferred<void>(); calls.push({ value, cleanup, signal })
      return Object.assign(value.promise, { settled: cleanup.promise })
    },
    onCommit(fn) { commits.add(fn); return () => { commits.delete(fn) } },
    onWriteFailure(fn) { failures.add(fn); return () => { failures.delete(fn) } },
  }, () => {}, inline)
  const finish = (index: number, input = 10) => {
    const totals = { ...empty(), requests: 1, tokenRequests: 1, input, output: 2, since: 1 }
    const q = queries[index]!
    calls[index]!.value.resolve({ revision: index, totals,
      ...(q.type === "totals" && q.conversation ? { conversation: { totals, partialHistory: false } } : {}) })
    calls[index]!.cleanup.resolve()
  }
  const reject = (index: number) => {
    calls[index]!.value.reject(Error("RPC unavailable")); calls[index]!.cleanup.resolve()
  }
  t.after(async () => { controller.dispose(); calls.forEach((_, i) => finish(i)); await settle() })
  return { controller, state: () => controller.state, calls, queries, finish, reject,
    fail: () => failures.forEach(fn => fn()), commit: () => commits.forEach(fn => fn()) }
}

test("hidden statistics pause idle reads, retaining the physical slot across route and dialog changes", async t => {
  const clock = monotonicTimers(t, true), f = fixture(t, false)
  f.commit()
  clock.tick(4000)
  assert.equal(f.calls.length, 0)
  f.controller.follow(true)
  assert.equal(f.calls.length, 1)
  f.controller.follow(false)
  f.commit()
  clock.tick(4000)
  const token = f.controller.open("child")
  f.controller.select("conversation")
  f.controller.follow(false)
  f.calls[0]!.value.resolve({ revision: 0, totals: empty() })
  await settle()
  assert.equal(f.state().totals, undefined)
  assert.equal(f.calls.length, 1)
  f.calls[0]!.cleanup.resolve()
  await settle()
  assert.deepEqual(f.queries[1], { type: "totals", conversation: { root: "child" } })
  f.finish(1)
  await settle()
  clock.tick(2000)
  assert.equal(f.calls.length, 3, "the dialog still polls for other writers")
  f.controller.close(token)
  f.finish(2)
  await settle()
  clock.tick(4000)
  assert.equal(f.calls.length, 3)
  f.controller.follow(true)
  assert.deepEqual(f.queries[3], { type: "totals" })
})

test("conversation reads address the selected descendant and both views share one coalesced snapshot read", async t => {
  const f = fixture(t)
  f.finish(0); await settle()
  const token = f.controller.open("child")
  f.controller.select("conversation"); await settle()
  assert.equal(f.calls.length, 2)
  assert.equal(f.state().ancestry, "loading")
  f.finish(1); await settle()
  assert.deepEqual(f.queries[2], { type: "totals", conversation: { root: "child" } })
  f.finish(2, 200); await settle()
  assert.equal(f.state().ancestry, "ready")
  assert.equal(f.state().conversation?.totals.input, 200)
  f.controller.select("lifetime"); f.finish(3, 300); await settle()
  assert.equal(f.state().totals?.input, 300)
  assert.equal(f.state().view, "lifetime")
  f.controller.close(token); f.finish(4); await settle()
  assert.equal(f.state().open, false)
})

test("returning from lifetime retains this conversation's report until its refreshed snapshot settles", async t => {
  const f = fixture(t)
  f.finish(0); await settle()
  f.controller.open("child"); f.controller.select("conversation"); await settle()
  f.finish(1); await settle(); f.finish(2, 200); await settle()
  const conversation = f.state().conversation
  assert.equal(conversation?.totals.input, 200)
  f.controller.select("lifetime"); f.finish(3, 300); await settle()
  assert.equal(f.state().totals?.input, 300)
  assert.equal(f.state().conversation, conversation, "Lifetime-only reads must not clear the loaded conversation")
  f.controller.select("conversation")
  assert.equal(f.state().conversation, conversation, "No loading frame while a fresh scoped read is pending")
  assert.deepEqual(f.queries[4], { type: "totals", conversation: { root: "child" } })
  await settle()
  assert.equal(f.state().conversation, conversation)
  f.finish(4, 400); await settle()
  assert.equal(f.state().conversation?.totals.input, 400)
  f.controller.open("other"); f.controller.select("conversation")
  assert.equal(f.state().conversation, undefined, "A different dialog/session cannot inherit retained totals")
})

test("cached conversation totals never conceal a failed scoped refresh", async t => {
  const f = fixture(t)
  f.finish(0); await settle()
  f.controller.open("root"); f.controller.select("conversation"); await settle()
  f.finish(1); await settle(); f.finish(2, 200); await settle()
  f.controller.select("lifetime"); f.finish(3, 300); await settle()
  f.controller.select("conversation")
  f.reject(4); await settle()
  assert.equal(f.state().unavailable, true, "A cached report is not proof that storage is healthy")
  assert.equal(f.state().ancestry, "unavailable")
})

test("old aggregate results and old dialog cleanup cannot replace a newly selected session", async t => {
  const f = fixture(t)
  f.finish(0); await settle()
  const old = f.controller.open("a"); f.controller.select("conversation"); await settle()
  f.finish(1); await settle()
  f.controller.open("b"); f.controller.select("conversation"); f.controller.close(old); await settle()
  f.finish(2, 999); await settle()
  assert.equal(f.state().conversation, undefined)
  assert.equal(f.state().ancestry, "loading")
  assert.equal(f.state().open, true)
  assert.deepEqual(f.queries[3], { type: "totals", conversation: { root: "b" } })
  f.finish(3, 20); await settle()
  assert.equal(f.state().conversation?.totals.input, 20)
})

test("conversation RPC failures stay unavailable and home has no fabricated conversation statistics", async t => {
  const f = fixture(t)
  f.finish(0); await settle()
  f.controller.open("child"); f.controller.select("conversation")
  f.finish(1); await settle()
  f.reject(2); await settle()
  assert.equal(f.state().ancestry, "unavailable")
  assert.equal(f.state().conversation, undefined)
  f.controller.open(); f.controller.select("conversation")
  assert.equal(f.state().ancestry, "none"); assert.equal(f.state().conversation, undefined)
  f.finish(3); await settle()
  assert.deepEqual(f.queries[4], { type: "totals" })
})

test("conversation reads retry through the regular refresh poll and recover without reselecting", async t => {
  const clock = monotonicTimers(t, true), f = fixture(t)
  f.finish(0); await settle()
  f.controller.open("child"); f.controller.select("conversation")
  f.finish(1); await settle()
  f.reject(2); await settle()
  assert.equal(f.state().ancestry, "unavailable")
  clock.tick(1999); await settle(); assert.equal(f.calls.length, 3)
  clock.tick(1); await settle(); assert.equal(f.calls.length, 4)
  assert.deepEqual(f.queries[3], { type: "totals", conversation: { root: "child" } })
  f.reject(3); await settle()
  clock.tick(2000); await settle()
  f.finish(4, 30); await settle()
  assert.equal(f.state().ancestry, "ready")
  assert.equal(f.state().unavailable, false)
  assert.equal(f.state().conversation?.totals.input, 30)
})

for (const action of ["close", "lifetime", "dispose", "open"] as const) {
  test(`${action} invalidates a late conversation RPC result and its queued follow-up`, async t => {
    const clock = monotonicTimers(t, true), f = fixture(t)
    f.finish(0); await settle()
    const token = f.controller.open("child"); f.controller.select("conversation")
    f.finish(1); await settle()
    clock.tick(2000)
    if (action === "close") f.controller.close(token)
    else if (action === "lifetime") f.controller.select("lifetime")
    else if (action === "dispose") f.controller.dispose()
    else f.controller.open("new")
    f.finish(2, 999); await settle()
    assert.equal(f.state().conversation, undefined)
    assert.equal(f.state().totals?.input, 10, "The old scoped result cannot update either aggregate")
    if (action === "dispose") {
      assert.equal(f.calls.length, 3)
      assert.equal(f.calls[2]!.signal?.aborted, true)
    } else {
      assert.deepEqual(f.queries[3], { type: "totals" })
      f.finish(3, 20); await settle()
      assert.equal(f.state().totals?.input, 20)
    }
  })
}

for (const outcome of ["resolve", "reject"] as const) test(`scoped RPC cleanup remains owned through late ${outcome} and disposal`, async t => {
  const clock = monotonicTimers(t, true), f = fixture(t)
  f.finish(0); await settle()
  f.controller.open("child"); f.controller.select("conversation")
  f.finish(1); await settle()
  for (let n = 0; n < 10; n++) { clock.tick(2000); await settle() }
  assert.equal(f.calls.length, 3)
  if (outcome === "resolve") f.calls[2]!.value.resolve({ revision: 1, totals: empty(),
    conversation: { totals: empty(), partialHistory: false } })
  else f.calls[2]!.value.reject(Error("expired"))
  await settle()
  assert.equal(f.state().ancestry, outcome === "resolve" ? "ready" : "unavailable")
  clock.tick(2000); await settle(); assert.equal(f.calls.length, 3)
  f.controller.dispose(); f.calls[2]!.cleanup.resolve(); await settle()
  clock.tick(10000); await settle()
  assert.equal(f.calls.length, 3)
})

test("a new session supersedes a failed RPC only after its physical read settles", async t => {
  const clock = monotonicTimers(t, true), f = fixture(t)
  f.finish(0); await settle()
  f.controller.open("old"); f.controller.select("conversation")
  f.finish(1); await settle()
  f.calls[2]!.value.reject(Error("expired")); await settle()
  assert.equal(f.state().ancestry, "unavailable")
  for (let i = 0; i < 20; i++) { f.controller.open(`new-${i}`); f.controller.select("conversation") }
  clock.tick(20000); await settle(); assert.equal(f.calls.length, 3)
  f.calls[2]!.cleanup.resolve(); await settle()
  assert.deepEqual(f.queries[3], { type: "totals", conversation: { root: "new-19" } })
  assert.equal(f.state().ancestry, "loading")
  f.finish(3, 40); await settle()
  assert.equal(f.state().conversation?.totals.input, 40)
})

test("noncooperative RPC reads coalesce rapid reopen and disposal drops their result", async t => {
  const f = fixture(t)
  f.finish(0); await settle()
  f.controller.open("old"); f.controller.select("conversation")
  f.finish(1); await settle()
  for (let i = 0; i < 50; i++) { f.controller.open(`session-${i}`); f.controller.select("conversation") }
  await settle(); assert.equal(f.calls.length, 3)
  f.finish(2, 999); await settle()
  assert.equal(f.state().conversation, undefined)
  assert.deepEqual(f.queries[3], { type: "totals", conversation: { root: "session-49" } })
  f.controller.dispose(); f.finish(3, 999); await settle()
  assert.equal(f.state().conversation, undefined)
})

test("write failures and actual read cleanup guard scoped snapshots and recover without resetting stored metrics", async t => {
  const f = fixture(t)
  f.finish(0); await settle()
  f.controller.open("root"); f.controller.select("conversation"); await settle()
  f.finish(1); await settle()
  f.calls[2]!.value.reject(new Error("read expired")); await settle()
  assert.equal(f.state().unavailable, true)
  for (let i = 0; i < 20; i++) { f.commit(); f.controller.select("conversation") }
  assert.equal(f.calls.length, 3)
  f.calls[2]!.cleanup.resolve(); await settle()
  f.fail(); f.finish(3, 999); await settle()
  assert.equal(f.state().unavailable, true); assert.equal(f.state().conversation, undefined)
  f.commit(); f.finish(4, 40); await settle()
  assert.equal(f.state().unavailable, false); assert.equal(f.state().conversation?.totals.input, 40)
})

for (const failed of [false, true]) test(`statistics adapter delegates descendant ancestry to the server with failure=${failed}`, async t => {
  const sessions: (string | undefined)[] = [], roots: string[] = []
  const ancestry = new SessionAncestry(async id => failed ? undefined
    : { id, ...(id === "child" ? { parentID: "root" } : {}) })
  const h = new HistoryCoordinator({ admit: () => true, query: async () => ({ revision: 1, totals: empty() }),
    onCommit: () => () => {} }, (id, signal) => ancestry.root(id, signal))
  const adapter = viewerHistory({
    signal: new AbortController().signal, location: { directory: "/project" },
    rpc: { statistics: async ({ sessionID }: { sessionID?: string }, { signal }: { signal: AbortSignal }) => {
      sessions.push(sessionID)
      if (sessionID) roots.push(await h.root(sessionID, signal))
      return { revision: 1, totals: empty(), ...(sessionID
        ? { conversation: { totals: empty(), partialHistory: false } } : {}) }
    } },
  } as unknown as ViewerFeed, () => true)
  const controller = new StatisticsController(adapter.reader, () => {})
  t.after(() => { controller.dispose(); h.dispose() })
  await settle()
  controller.open("child"); controller.select("conversation"); await settle()
  assert.deepEqual(sessions, [undefined, undefined, "child"])
  assert.deepEqual(roots, failed ? [] : ["root"])
  assert.equal(controller.state.ancestry, failed ? "unavailable" : "ready")
  assert.equal(controller.state.unavailable, failed)
})

test("a conversation RPC without conversation totals is unavailable rather than an empty report", async t => {
  const f = fixture(t)
  f.finish(0); await settle()
  f.controller.open("child"); f.controller.select("conversation")
  f.finish(1); await settle()
  f.calls[2]!.value.resolve({ revision: 1, totals: empty() }); f.calls[2]!.cleanup.resolve(); await settle()
  assert.equal(f.state().ancestry, "unavailable")
  assert.equal(f.state().conversation, undefined)
})
