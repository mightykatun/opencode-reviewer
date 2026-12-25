import assert from "node:assert/strict"
import test from "node:test"
import { SteeringChains, compactAttempt, type ChainInput } from "../src/steering-chains.js"
import { serializedBytes } from "../src/steering-claim.js"

function sample(i: number): ChainInput {
  return { sessionID: "s", root: "r", prompt: "u", assistantID: `a${i}`, callID: "c", permissionID: `p${i}`, review: `v${i}`,
    digest: "binding", tool: "shell", operation: { category: "shell", tool: "shell", input: { command: "echo first" } },
    claim: { status: "present", refs: ["R-001234"], explanation: "The command was narrowed." } }
}
const text = { reason: "Unexpected effect.", steering: "Please change the target." }

test("retention measures escaped JSON, preserves complete operations or omits them and prefers the sent text", () => {
  const operation = sample(1).operation
  const exact = { operation, ...text, explanation: "" }
  exact.explanation = "x".repeat(4096 - serializedBytes(exact))
  assert.equal(serializedBytes(exact), 4096)
  assert.deepEqual(compactAttempt(exact, 4096), exact)
  assert.deepEqual(compactAttempt({ ...exact, explanation: exact.explanation + '"' }, 4096), { operation, ...text, truncated: true })
  for (const budget of [384, 800, 1024, 2048, 4096]) {
    const huge = "🌙\n\"".repeat(2000)
    const value = compactAttempt({ operation: { ...operation, input: { command: huge } }, reason: huge, steering: huge }, budget)
    assert.ok(serializedBytes(value) <= budget)
    assert.ok(value.truncated && value.reason && value.steering)
    assert.equal(Buffer.from(value.reason).toString(), value.reason)
    assert.equal(Buffer.from(value.steering).toString(), value.steering)
    assert.deepEqual(value.operation.input, { omitted: "Input exceeds the summary limit." })
  }
})

test("snapshots are detached, keep the latest confirmed rejection and count omitted investigations", () => {
  const chains = new SteeringChains(() => "001234")
  const input = sample(1)
  const first = chains.begin(input)!
  input.operation.input = { command: "changed" }
  input.claim.explanation = "changed"
  const send = chains.prepare(first.handle, undefined, 1, "tx1", 0, text)!
  send.dispatch()
  send.settle(true)
  const second = chains.begin(sample(2))!
  const issue = second.snapshot.issues[0]!
  assert.deepEqual(issue.original.operation.input, { command: "echo first" })
  assert.equal(issue.original.explanation, "The command was narrowed.")
  assert.throws(() => { issue.original.reason = "changed" }, TypeError)
  const next = chains.prepare(second.handle, { kind: "retry", ref: issue.ref }, 1, "tx2", 0, text)!
  next.dispatch()
  next.settle(true)
  for (let i = 3; i < 13; i++) {
    const current = sample(i)
    const { handle } = chains.begin(current)!
    chains.accepted(handle, true, { kind: "investigate", ref: issue.ref }, 0)
    chains.replied("s", current.permissionID, "once")
    chains.terminal(current)!.finish(true, { status: "completed", exit: 0 })
  }
  assert.equal(issue.recent.length, 0)
  const retained = chains.begin(sample(13))!.snapshot.issues[0]!
  assert.equal(retained.omittedAttempts, 8)
  assert.deepEqual(retained.recent.map(item => item.outcome), ["rejected", "investigated", "investigated"])
  assert.deepEqual(Object.keys(retained).sort(), ["omittedAttempts", "original", "recent", "ref"])
})

test("sharing a call never imports a conflicting explanation or binding", () => {
  const chains = new SteeringChains()
  const a = sample(1)
  const b = { ...sample(2), assistantID: a.assistantID }
  assert.equal(chains.begin(a)!.snapshot.claim.status, "present")
  b.claim.explanation = "different"
  assert.equal(chains.begin(b)!.snapshot.claim.status, "unavailable")
  assert.equal(chains.begin({ ...sample(3), assistantID: a.assistantID, digest: "other" }), undefined)
})

test("the runtime join ceiling never drops a live review to admit another session", () => {
  let now = 0
  const store = new SteeringChains(undefined, () => now)
  const original = store.begin(sample(0))!
  const input = sample(1)
  for (let i = 1; i < 16384; i++) store.observe({ ...input, sessionID: `s${i}` }, input.permissionID)
  assert.equal(store.begin(sample(2)), undefined)
  assert.ok(store.eligible(original.handle, undefined, 1))
  store.sweep([{ sessionID: "s", id: "p0" }])
  now = 600_000
  store.sweep()
  assert.ok(store.begin(sample(2)))
  assert.ok(store.eligible(original.handle, undefined, 1))
})

test("a missing terminal status is unproven, not evidence of a failed operation", () => {
  const store = new SteeringChains(() => "001234")
  const { handle } = store.begin(sample(0))!
  const send = store.prepare(handle, undefined, 1, "tx", 0, text)!
  send.dispatch()
  send.settle(true)
  const current = sample(1)
  const approval = store.begin(current)!
  store.accepted(approval.handle, true, { kind: "resolve", refs: [send.ref] }, 0)
  store.replied("s", current.permissionID, "once")
  store.terminal(current)!.finish(true)
  const next = store.begin(sample(2))!
  assert.equal(next.snapshot.issues[0]?.recent[0]?.outcome, "approvedWithoutSuccessProof")
})

test("failed random allocation and invalid limits cannot authorize a send", () => {
  const store = new SteeringChains(() => { throw Error("unavailable") })
  const { handle } = store.begin(sample(0))!
  for (const max of [NaN, Infinity, 0, 1.5, 101]) assert.equal(store.eligible(handle, undefined, max), false)
  assert.equal(store.prepare(handle, undefined, 1, "tx", 0, text), undefined)
  assert.equal(store.pending("s"), undefined)
  assert.ok(store.eligible(handle, undefined, 1))
})

test("the last real prompt slot stays charged after evictions, approval and continuity loss", () => {
  let count = 0
  const store = new SteeringChains(() => (++count).toString(16).toUpperCase().padStart(6, "0"))
  for (let i = 0; i < 16384; i++) {
    const current = { ...sample(i), prompt: `prompt${i}` }
    const { handle } = store.begin(current)!
    const send = store.prepare(handle, i ? { kind: "new" } : undefined, 1, `tx${i}`, 0, text)!
    send.dispatch()
    send.settle(true)
    store.replied("s", current.permissionID, "reject")
    store.terminal(current)!.finish(false)
  }
  store.invalidate()
  const spare = store.begin({ ...sample(-1), prompt: "unseen" })!
  assert.equal(store.eligible(spare.handle, { kind: "new" }, 1), false)
  store.replied("s", "p-1", "once")
  const previous = store.begin({ ...sample(-2), prompt: "prompt0" })!
  assert.ok(store.eligible(previous.handle, { kind: "new" }, 1))
  store.forget("s")
  assert.ok(store.eligible(store.begin(sample(-1))!.handle, undefined, 1))
})
