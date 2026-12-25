import assert from "node:assert/strict"
import { monotonicTimers } from "./reviewer-clock.js"
import { getEventListeners } from "node:events"
import { test } from "node:test"
import { setImmediate as settle } from "node:timers/promises"
import { ApprovalTransaction } from "../src/approval-transaction.js"
import type { ApprovalFact } from "../src/controller.js"
import type { OnceSubmission } from "../src/host-permissions.js"
import { remainingTime, withDeadline } from "../src/deadline.js"

const request = Object.freeze({ id: "request", sessionID: "session" })
const resolved = Object.freeze({ reason: "permission resolved" })
const once = { requestID: request.id, sessionID: request.sessionID, decision: "once" }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
function fixture(observe?: (fact: ApprovalFact<typeof request>) => unknown, settlement?: (confirmed: boolean) => void, approval?: string) {
  const parent = new AbortController(), ack = deferred<OnceSubmission>(), preparation = deferred<void>()
  const facts: ApprovalFact<typeof request>[] = []
  const outcomes: boolean[] = []
  const transaction = new ApprovalTransaction(request, "root", "review", true, resolved,
    fact => { facts.push(fact); return observe?.(fact) }, "once", undefined,
    confirmed => { outcomes.push(confirmed); return settlement?.(confirmed) }, approval)
  let signal!: AbortSignal, verification!: AbortSignal, calls = 0, publications = 0
  const policy = {
    guard: () => true,
    dispatch: () => {
      assert.equal(transaction.state, "dispatched")
      assert.equal(facts.length, 0, "the final admission boundary cannot run observers")
    },
    dispatched: () => { publications++; assert.equal(calls, 1) },
    confirming: () => {}, confirmed: () => {},
  }
  const writer = { async once(_request: typeof request, bounded: AbortSignal, dispatch: () => boolean) {
    signal = bounded
    await preparation.promise
    if (!dispatch()) return { status: "unavailable" as const }
    assert.equal(publications, 0, "no publication separates dispatch from actual invocation")
    assert.equal(dispatch(), false, "even a repeated transport callback cannot dispatch again")
    calls++
    return ack.promise
  } }
  return { transaction, parent, ack, preparation, facts, outcomes, policy, writer, signal: () => signal, verification: () => verification, calls: () => calls,
    start() { return withDeadline(parent.signal, 5000, signal => { verification = signal; return transaction.submit(signal, writer, policy) }) },
    submit(other: Parameters<typeof transaction.submit>[1], checks: Parameters<typeof transaction.submit>[2] = policy) {
      return withDeadline(parent.signal, 5000, signal => { verification = signal; return transaction.submit(signal, other, checks) })
    } }
}

test("native owner: preparing, dispatched, acknowledged and confirmed are distinct; exact ownership and cleanup", async () => {
  const f = fixture()
  assert.equal(f.transaction.state, "preparing")
  assert.match(f.transaction.approval, /^[0-9a-f-]{36}$/)
  assert.equal(f.transaction.resolved(once), false, "an event before our invocation has no attribution")
  const work = f.start(); await settle()
  assert.equal(f.transaction.state, "preparing")
  f.preparation.resolve(); await settle()
  assert.equal(f.transaction.state, "dispatched")
  f.ack.resolve({ status: "submitted" }); await settle()
  assert.equal(f.transaction.state, "acknowledged")
  assert.deepEqual(f.outcomes, [])
  assert.equal(f.transaction.resolved({ ...once, sessionID: "other" }), false)
  assert.equal(f.transaction.resolved({ ...once, requestID: "other" }), false)
  assert.equal(f.transaction.resolved(once), true)
  await work
  assert.equal(f.transaction.state, "confirmed")
  assert.equal(f.transaction.resolved(once), false)
  f.transaction.finish()
  assert.deepEqual(f.outcomes, [true])
  assert.deepEqual(f.facts.map(fact => fact.type), ["dispatched", "confirmed", "settled"])
  assert.ok(f.facts.every(fact => fact.request === request && fact.review === "review" && fact.automatic
    && fact.approval === f.transaction.approval && fact.result === undefined))
  assert.equal(getEventListeners(f.verification(), "abort").length, 0)
  assert.equal(getEventListeners(f.signal(), "abort").length, 0)
  await assert.rejects(f.start(), /already settled or submitting/)
  assert.equal(f.calls(), 1)
})

test("native owner: early first once survives native-resolution abort but still needs local ACK", async () => {
  const f = fixture()
  f.preparation.resolve()
  const work = f.start(), rejected = assert.rejects(work); await settle()
  assert.equal(f.transaction.resolved(once), true)
  assert.equal(f.transaction.resolved({ ...once, decision: "reject" }), false, "first native resolution owns the decision")
  f.parent.abort(resolved); await rejected; await settle()
  assert.equal(f.signal().aborted, false, "native resolution cannot cancel our already dispatched ACK")
  assert.equal(f.transaction.state, "dispatched")
  assert.deepEqual(f.facts.map(fact => fact.type), ["dispatched"])
  assert.deepEqual(f.outcomes, [])
  f.ack.resolve({ status: "submitted" }); await settle()
  assert.equal(f.transaction.state, "confirmed")
  assert.deepEqual(f.outcomes, [true])
})

test("native owner: first non-once cannot be replaced by a later once", async () => {
  const f = fixture()
  f.preparation.resolve()
  const work = f.start(); await settle()
  assert.equal(f.transaction.resolved({ ...once, decision: "reject" }), true)
  assert.equal(f.transaction.resolved(once), false)
  f.ack.resolve({ status: "submitted" })
  await assert.rejects(work, /did not match the dispatched decision/)
  assert.equal(f.transaction.state, "uncertain")
  assert.deepEqual(f.outcomes, [false])
  assert.deepEqual(f.facts.map(fact => [fact.type, fact.result]), [["dispatched", undefined], ["settled", "uncertain"]])
})

for (const earlyEvent of [false, true]) test(`native owner: timeout seals uncertainty against late ACK/event, early event ${earlyEvent}`, async t => {
  const clock = monotonicTimers(t)
  const f = fixture()
  f.preparation.resolve()
  const work = f.start()
  const rejected = assert.rejects(work)
  await settle()
  if (earlyEvent) assert.equal(f.transaction.resolved(once), true)
  clock.tick(5000)
  assert.deepEqual(f.outcomes, [false], "the timeout settles before asynchronous cleanup")
  await rejected; await settle()
  assert.equal(f.transaction.state, "uncertain")
  assert.equal(getEventListeners(f.verification(), "abort").length, 0)
  assert.equal(f.transaction.resolved(once), false)
  f.ack.resolve({ status: "submitted" }); await settle()
  assert.equal(f.transaction.state, "uncertain")
  assert.equal(getEventListeners(f.signal(), "abort").length, 0)
  f.transaction.finish()
  assert.deepEqual(f.outcomes, [false], "no second settlement on late acknowledgement or repeated finish")
  assert.deepEqual(f.facts.map(fact => [fact.type, fact.result]), [["dispatched", undefined], ["settled", "uncertain"]])
  await assert.rejects(f.start(), /already settled or submitting/)
  assert.equal(f.calls(), 1)
})

test("native owner: cancellation while preparing blocks a late dispatch and removes abort listeners", async () => {
  const f = fixture()
  const work = f.start(), rejected = assert.rejects(work)
  await settle(); f.parent.abort(Error("cancelled"))
  assert.deepEqual(f.outcomes, [false])
  await rejected
  assert.equal(f.transaction.state, "not-sent")
  f.transaction.finish()
  f.preparation.resolve(); await settle()
  assert.equal(f.calls(), 0)
  assert.deepEqual(f.outcomes, [false])
  assert.equal(getEventListeners(f.verification(), "abort").length, 0)
  assert.equal(getEventListeners(f.signal(), "abort").length, 0)
  assert.deepEqual(f.facts.map(fact => [fact.type, fact.result]), [["settled", "not-sent"]])
})

test("native owner: unavailable preparation never produces dispatch or automatic attribution", async () => {
  const f = fixture()
  await f.submit({ once: async () => ({ status: "unavailable" }) })
  assert.equal(f.transaction.state, "not-sent")
  assert.deepEqual(f.outcomes, [false])
  assert.equal(f.facts.length, 0, "private settlement precedes the owner's finish")
  assert.equal(f.transaction.dispatched, false)
  assert.equal(f.transaction.resolved(once), false)
  f.transaction.finish()
  assert.deepEqual(f.facts.map(fact => [fact.type, fact.result]), [["settled", "not-sent"]])
})

test("owner: pre-aborted preparation settles not-sent without calling a writer", async () => {
  const f = fixture()
  f.parent.abort()
  await assert.rejects(f.transaction.submit(f.parent.signal, f.writer, f.policy))
  assert.equal(f.transaction.state, "not-sent")
  assert.deepEqual(f.outcomes, [false])
  f.transaction.finish()
  assert.equal(f.calls(), 0)
  assert.equal(getEventListeners(f.parent.signal, "abort").length, 0)
  assert.equal(f.facts[0]?.result, "not-sent")
})

test("native owner: a read-only guard deferral allows fresh verification but never a second invocation", async () => {
  const f = fixture()
  let eligible = false, calls = 0
  const policy = { ...f.policy, guard: () => eligible, dispatched: undefined }
  const writer = { once: async (_request: typeof request, _signal: AbortSignal, dispatch: () => boolean) => {
    assert.equal(dispatch(), true); calls++; f.transaction.resolved(once); return { status: "submitted" as const }
  } }
  await f.submit(writer, policy)
  assert.equal(f.transaction.state, "preparing")
  assert.deepEqual(f.outcomes, [], "a guard deferral keeps the same proposal available")
  assert.equal(getEventListeners(f.verification(), "abort").length, 0)
  eligible = true
  await f.submit(writer, policy)
  assert.equal(f.transaction.state, "confirmed", "native acknowledgement and exact once confirm together")
  await assert.rejects(f.submit(writer, policy))
  assert.equal(calls, 1)
  assert.deepEqual(f.outcomes, [true])
  assert.deepEqual(f.facts.map(fact => fact.type), ["dispatched", "confirmed", "settled"])
})

test("native owner: verification and acknowledgement retain one five-second budget after an early native resolution", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let time = 0
  t.mock.method(performance, "now", () => time)
  const f = fixture(), read = deferred<void>()
  f.preparation.resolve()
  const work = withDeadline(f.parent.signal, 5000, async signal => {
    await read.promise
    await f.transaction.submit(signal, f.writer, f.policy)
  })
  const rejected = assert.rejects(work)
  await settle()
  time = 4000; t.mock.timers.tick(4000); read.resolve(); await settle()
  assert.equal(f.calls(), 1)
  f.transaction.resolved(once); f.parent.abort(resolved); await rejected; await settle()
  assert.equal(f.signal().aborted, false)
  time = 4999; t.mock.timers.tick(999); await settle()
  assert.equal(f.transaction.state, "dispatched")
  time = 5000; t.mock.timers.tick(1); await settle()
  assert.equal(f.transaction.state, "uncertain")
  assert.equal(f.signal().aborted, true)
  f.ack.resolve({ status: "submitted" }); await settle()
  assert.equal(f.facts.filter(fact => fact.type === "confirmed").length, 0)
  assert.deepEqual(f.facts.map(fact => [fact.type, fact.result]), [["dispatched", undefined], ["settled", "uncertain"]])
})

test("native owner: a pause during acknowledgement handoff cannot extend the original deadline after native resolution", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let time = 0, handing = false, reads = 0, verification!: AbortSignal
  t.mock.method(performance, "now", () => {
    if (handing && ++reads === 2) { time = 1000; t.mock.timers.tick(1000) }
    return time
  })
  const f = fixture()
  f.preparation.resolve()
  const work = withDeadline(f.parent.signal, 5000, async signal => {
    verification = signal
    handing = true
    await f.transaction.submit(signal, f.writer, f.policy)
  })
  const rejected = assert.rejects(work)
  await settle()
  assert.equal(f.calls(), 1)
  assert.equal(remainingTime(verification), 4000)
  assert.equal(remainingTime(f.signal()), 4000, "Handoff preserves the deadline, not a sampled duration plus a later clock")
  f.transaction.resolved(once); f.parent.abort(resolved); await rejected; await settle()
  assert.equal(f.signal().aborted, false, "Exact native resolution alone still waits for acknowledgement")
  time = 4999; t.mock.timers.tick(3999); await settle()
  assert.equal(f.transaction.state, "dispatched")
  time = 5000; t.mock.timers.tick(1); await settle()
  assert.equal(f.transaction.state, "uncertain")
  assert.equal(f.signal().aborted, true)
  f.ack.resolve({ status: "submitted" }); await settle()
  assert.equal(f.facts.filter(fact => fact.type === "confirmed").length, 0)
})

test("native owner: deletion abort after local ACK cannot be confirmed by a later native event", async () => {
  const f = fixture()
  f.preparation.resolve(); f.ack.resolve({ status: "submitted" })
  const work = f.start(), rejected = assert.rejects(work)
  await settle()
  assert.equal(f.transaction.state, "acknowledged")
  f.transaction.abort()
  assert.deepEqual(f.outcomes, [false])
  await rejected
  assert.equal(f.transaction.state, "uncertain")
  assert.equal(f.transaction.resolved(once), false)
  assert.equal(getEventListeners(f.verification(), "abort").length, 0)
  assert.equal(getEventListeners(f.signal(), "abort").length, 0)
  assert.equal(f.facts.at(-1)?.result, "uncertain")
})

for (const failure of ["throw", "reject"] as const) test(`owner: ${failure} from fact observers cannot change approval`, async () => {
  const f = fixture(() => {
    if (failure === "throw") throw Error("observer")
    return Promise.reject(Error("observer"))
  })
  f.preparation.resolve(); f.ack.resolve({ status: "submitted" })
  const work = f.start(); await settle()
  f.transaction.resolved(once); await work; await settle()
  assert.equal(f.transaction.state, "confirmed")
  assert.deepEqual(f.outcomes, [true])
  assert.deepEqual(f.facts.map(fact => fact.type), ["dispatched", "confirmed", "settled"])
})

test("an abandoned verification settles privately once before external finish, even without submit", () => {
  for (const abort of [false, true]) {
    const order: string[] = []
    const f = fixture(fact => order.push(fact.type), confirmed => {
      order.push(`private:${confirmed}`)
      throw Error("bookkeeping failed")
    })
    if (abort) {
      f.transaction.abort()
      assert.deepEqual(order, ["private:false"])
    }
    f.transaction.finish()
    f.transaction.abort()
    f.transaction.finish()
    assert.deepEqual(order, ["private:false", "settled"])
    assert.deepEqual(f.outcomes, [false])
    assert.equal(f.transaction.state, "not-sent")
    assert.equal(f.facts[0]?.result, "not-sent")
    assert.equal(f.calls(), 0)
  }
})

test("a refused reservation releases the proposal without dispatch", async () => {
  const f = fixture()
  f.preparation.resolve()
  await f.submit(f.writer, { ...f.policy, reserve: () => false })
  assert.equal(f.calls(), 0)
  assert.equal(f.transaction.state, "not-sent")
  assert.deepEqual(f.outcomes, [false])
  f.transaction.finish()
  assert.deepEqual(f.facts.map(fact => [fact.type, fact.result]), [["settled", "not-sent"]])
  await assert.rejects(f.start(), /already settled or submitting/)
  assert.deepEqual(f.outcomes, [false])
})

test("an abort in the dispatch publication gap seals the injected transaction before any fact", async () => {
  const order: string[] = []
  const f = fixture(fact => order.push(fact.type), confirmed => order.push(`private:${confirmed}`), "ticket-approval")
  const work = f.submit({ once: async (_request, _signal, dispatch) => {
    assert.equal(dispatch(), true)
    order.push(`invoke:${f.transaction.approval}`)
    assert.equal(f.transaction.resolved(once), true)
    f.transaction.abort(Error("lost continuity"))
    order.push(`after abort:${f.transaction.state}`)
    return { status: "submitted" }
  } }, { ...f.policy, dispatch: () => order.push(`dispatch:${f.transaction.approval}`), dispatched: undefined })
  await assert.rejects(work, /lost continuity/)
  f.transaction.finish()
  await assert.rejects(f.start(), /already settled or submitting/)
  assert.deepEqual(order, ["dispatch:ticket-approval", "invoke:ticket-approval", "private:false", "after abort:uncertain",
    "dispatched", "settled"])
  assert.deepEqual(f.outcomes, [false])
  assert.equal(f.facts.at(-1)?.result, "uncertain")
  assert.ok(f.facts.every(fact => fact.approval === "ticket-approval"))
})

test("private failures preserve the sealed outcome and cannot admit a second write", async () => {
  for (const failure of ["throw", "reject"]) for (const matches of [false, true]) {
    const order: string[] = []
    const f = fixture(fact => {
      order.push(fact.type)
      throw Error("observer failed")
    }, confirmed => {
      order.push(`private:${confirmed}:${f.transaction.state}`)
      f.transaction.finish()
      order.push("after cleanup")
      if (failure === "throw") throw Error("settlement failed")
      return Promise.reject(Error("settlement rejected"))
    })
    f.preparation.resolve()
    const work = f.start()
    await settle()
    assert.equal(f.transaction.resolved(matches ? once : { ...once, decision: "reject" }), true)
    f.ack.resolve({ status: "submitted" })
    if (matches) await work
    else await assert.rejects(work, /did not match the dispatched decision/)
    f.transaction.abort()
    f.transaction.finish()
    await assert.rejects(f.start(), /already settled or submitting/)
    assert.equal(f.calls(), 1)
    assert.deepEqual(f.outcomes, [matches])
    assert.deepEqual(order, matches ? ["dispatched", "private:true:confirmed", "after cleanup", "confirmed", "settled"]
      : ["dispatched", "private:false:uncertain", "after cleanup", "settled"])
  }
})

test("steering transaction sends its message through reject and confirms only on the native reject", async () => {
  for (const event of ["reject", "once"] as const) {
    const facts: ApprovalFact<typeof request>[] = [], sent: string[] = []
    const order: string[] = []
    const transaction = new ApprovalTransaction(request, "root", "review", true, resolved, fact => { facts.push(fact) }, "reject",
      { message: "Rejected by opencode-reviewer: Too broad. Please narrow it.", text: "Please narrow it." },
      confirmed => order.push(`${confirmed}:${facts.length}`), "steering-approval")
    const policy = { guard: () => true, dispatch: () => {}, confirming: () => {}, confirmed: () => {} }
    const writer = {
      once: async () => { throw Error("never Allow once for steering") },
      reject: async (_request: typeof request, _signal: AbortSignal, dispatch: () => boolean, message: string) => {
        assert.equal(dispatch(), true); sent.push(message); return { status: "submitted" as const }
      },
    }
    const work = withDeadline(new AbortController().signal, 5000, signal => transaction.submit(signal, writer, policy))
    await settle()
    assert.equal(transaction.resolved({ ...once, decision: event }), true)
    if (event === "reject") await work
    else await assert.rejects(work, /did not match the dispatched decision/)
    assert.deepEqual(sent, ["Rejected by opencode-reviewer: Too broad. Please narrow it."])
    assert.equal(transaction.state, event === "reject" ? "confirmed" : "uncertain")
    assert.deepEqual(order, [`${event === "reject"}:1`])
    assert.ok(facts.every(fact => fact.approval === "steering-approval"))
    assert.deepEqual(facts.map(fact => [fact.type, fact.decision, fact.steering]), event === "reject"
      ? [["dispatched", "reject", "Please narrow it."], ["confirmed", "reject", "Please narrow it."], ["settled", "reject", "Please narrow it."]]
      : [["dispatched", "reject", "Please narrow it."], ["settled", "reject", "Please narrow it."]])
  }
  const outcomes: boolean[] = []
  const missing = new ApprovalTransaction(request, "root", "review", true, resolved, () => {}, "reject",
    { message: "m", text: "t" }, confirmed => outcomes.push(confirmed))
  await withDeadline(new AbortController().signal, 5000, signal => missing.submit(signal,
    { once: async () => { throw Error("never") } }, { guard: () => true, dispatch: () => {}, confirming: () => {}, confirmed: () => {} }))
  assert.equal(missing.state, "not-sent", "a transport without reject writes nothing")
  assert.deepEqual(outcomes, [false])
})
