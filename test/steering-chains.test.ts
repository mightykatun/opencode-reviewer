import assert from "node:assert/strict"
import { test } from "node:test"
import { SteeringChains, chainLimits, compactAttempt, shellCompleted, type ChainInput, type ChainSnapshot,
  type ChainHandle, type OperationSummary } from "../src/steering-chains.js"
import { serializedBytes } from "../src/steering-claim.js"
import type { ChainSelection } from "../src/steering-selection.js"

const fresh = { kind: "new" } as const
const none = { kind: "none" } as const
const uncertain = { kind: "uncertain" } as const
const retry = (ref: string): ChainSelection => ({ kind: "retry", ref })
const investigate = (ref: string): ChainSelection => ({ kind: "investigate", ref })
const resolve = (...refs: string[]): ChainSelection => ({ kind: "resolve", refs })
const feedback = { reason: "Too broad.", steering: "Narrow the scope." }
const completed = { status: "completed", exit: 0 }
const edit: OperationSummary = { category: "edit", tool: "edit", input: { path: "build.txt" } }
const directory: OperationSummary = { category: "external-directory", tool: "shell", input: { directories: ["/outside"] } }
const child = { sessionID: "child", root: "root" }
type Bound = { input: ChainInput; handle: ChainHandle; snapshot: ChainSnapshot }

function fixture(limits: ConstructorParameters<typeof SteeringChains>[2] = {}, draw?: () => string) {
  let now = 0, sequence = 0, draws = 0, approvals = 0
  const chains = new SteeringChains(() => {
    draws++
    return draw ? draw() : draws.toString(16).toUpperCase().padStart(6, "0")
  }, () => now, limits)
  const input = (changes: Partial<ChainInput> = {}): ChainInput => {
    const id = ++sequence
    return { sessionID: "root", root: "root", prompt: "prompt-A", assistantID: `step-${id}`, callID: `call-${id}`,
      permissionID: `permission-${id}`, review: `review-${id}`, tool: "shell", digest: `digest-${id}`,
      operation: { category: "shell", tool: "shell", input: { command: "echo fixture" } }, claim: { status: "missing" }, ...changes }
  }
  function begin(changes?: Partial<ChainInput>): Bound {
    const request = input(changes)
    const bound = chains.begin(request)
    assert.ok(bound, `expected a review for ${request.permissionID}`)
    return { ...bound, input: request }
  }
  function reply({ input }: Bound, decision = "once") {
    chains.replied(input.sessionID, input.permissionID, decision)
  }
  function terminal({ input }: Bound) {
    const sink = chains.terminal(input)
    assert.ok(sink, `expected an owned terminal for ${input.callID}`)
    return sink
  }
  // Inspect through the next real review. Release the probe without adding an attempt.
  function inspect(changes?: Partial<ChainInput>) {
    const probe = begin(changes)
    chains.abandon(probe.handle)
    chains.terminal(probe.input)?.finish(false)
    return probe.snapshot
  }
  const refs = (changes?: Partial<ChainInput>) => inspect(changes).issues.map(issue => issue.ref)
  function prepare(review: Bound, choice?: ChainSelection, max = 1, text = feedback, attempt = 0) {
    const approval = `approval-${++approvals}`
    assert.equal(chains.eligible(review.handle, choice, max), true)
    const ticket = chains.prepare(review.handle, choice, max, approval, attempt, text)
    assert.ok(ticket)
    assert.equal(ticket.valid(), true)
    assert.equal(ticket.approval, approval)
    assert.equal(ticket.attempt, attempt)
    return ticket
  }
  function reject(review: Bound, choice?: ChainSelection, max = 1, text = feedback) {
    chains.accepted(review.handle, false, choice, 0)
    const ticket = prepare(review, choice, max, text)
    ticket.dispatch()
    reply(review, "reject")
    ticket.settle(true)
    chains.terminal(review.input)?.finish(false)
    return ticket.ref
  }
  function open(changes?: Partial<ChainInput>, max = 1) {
    const review = begin(changes)
    return reject(review, review.snapshot.issues.length ? fresh : undefined, max)
  }
  function grant(review: Bound, choice: ChainSelection, decision = "once") {
    chains.accepted(review.handle, choice.kind !== "retry" && choice.kind !== "new", choice, 0)
    reply(review, decision)
  }
  return { chains, input, begin, inspect, refs, prepare, reject, open, grant, reply, terminal,
    advance: (ms: number) => { now += ms }, draws: () => draws }
}

test("only owned handles admit the selection offered to that review, without allocating on lookup", () => {
  const f = fixture(), other = fixture()
  const first = f.begin()
  assert.deepEqual(first.snapshot.issues, [])
  assert.equal(f.chains.begin(first.input), undefined)
  assert.equal(f.chains.eligible({ ...first.handle }, undefined, 1), false)
  assert.equal(other.chains.eligible(first.handle, undefined, 1), false)
  for (const choice of [fresh, none, uncertain, retry("R-000001")]) {
    assert.equal(f.chains.eligible(first.handle, choice, 1), false)
    assert.equal(f.chains.prepare(first.handle, choice, 1, "invalid", 0, feedback), undefined)
  }
  for (const max of [0, -1, 1.5, NaN, Infinity, 101]) assert.equal(f.chains.eligible(first.handle, undefined, max), false)
  for (let i = 0; i < 50; i++) assert.ok(f.chains.eligible(first.handle, undefined, 1))
  assert.equal(f.draws(), 0)
  const ref = f.reject(first)
  const next = f.begin()
  for (const choice of [undefined, none, uncertain, investigate(ref), resolve(ref), retry("R-FFFFFF")])
    assert.equal(f.chains.eligible(next.handle, choice, 1), false)
  assert.ok(f.chains.eligible(next.handle, retry(ref), 1))
  assert.ok(f.chains.eligible(next.handle, fresh, 1))
  assert.equal(f.draws(), 1)
  assert.equal(f.chains.begin(f.input({ root: "unrelated" })), undefined)
  for (const prompt of [undefined, "", "x".repeat(513)]) {
    const review = f.begin({ prompt })
    assert.equal(f.chains.eligible(review.handle, fresh, 1), false)
    assert.equal(f.chains.eligible(review.handle, retry(ref), 1), false)
  }
  assert.deepEqual(other.refs(), [])
})

test("detached snapshots and tickets keep the original operation, claim and exact sent text", () => {
  const f = fixture(), data = { nested: [{ command: "echo original" }] }
  const claim = { status: "missing" as const, explanation: "Original explanation" }
  const first = f.begin({ operation: { category: "shell", tool: "shell", input: data }, claim })
  data.nested[0]!.command = "changed"
  claim.explanation = "changed"
  const text = { ...feedback }
  const ticket = f.prepare(first, undefined, 1, text, 2)
  text.steering = "changed"
  assert.equal(Reflect.set(ticket, "ref", "R-FFFFFF"), false)
  ticket.dispatch()
  f.reply(first, "reject")
  ticket.settle(true)
  const prior = f.inspect(), original = prior.issues[0]!.original
  assert.deepEqual(original, { ...feedback, explanation: "Original explanation",
    operation: { category: "shell", tool: "shell", input: { nested: [{ command: "echo original" }] } } })
  assert.deepEqual(prior.boundaries, [{ assistantID: first.input.assistantID, callID: first.input.callID }])
  assert.equal(Reflect.set(original, "reason", "changed"), false)
  assert.equal(Reflect.set((original.operation.input as typeof data).nested[0]!, "command", "changed"), false)
  assert.equal(Reflect.set(prior.issues[0]!, "ref", "R-FFFFFF"), false)
  assert.equal(f.reject(f.begin(), retry(ticket.ref)), ticket.ref)
  assert.deepEqual(prior.issues[0]!.recent, [])
  assert.equal(f.inspect().issues[0]!.recent.length, 1)
})

for (const [max, total] of [[1, 10], [2, 15], [100, 505]] as const) {
  test(`M=${max} permits ${1 + max} sends per chain and ${total} per prompt`, () => {
    const f = fixture()
    const labels = Array.from({ length: 5 }, () => f.open({}, max))
    let sends = labels.length
    for (const ref of labels) {
      for (let count = 0; count < max; count++) {
        assert.equal(f.reject(f.begin(), retry(ref), max), ref)
        sends++
      }
      const otherPrompt = f.begin({ prompt: "prompt-B" })
      assert.equal(f.chains.eligible(otherPrompt.handle, retry(ref), max), false, "a new prompt cannot renew a chain")
      assert.ok(f.chains.eligible(otherPrompt.handle, fresh, max))
    }
    assert.equal(sends, total)
    assert.equal(f.draws(), 5)
    const exhausted = f.begin()
    assert.equal(f.chains.eligible(exhausted.handle, fresh, max), false)
    assert.equal(f.chains.prepare(exhausted.handle, fresh, max, "over-limit", 0, feedback), undefined)
    assert.deepEqual(f.refs(), labels)
    const fix = f.begin()
    f.grant(fix, resolve(...labels))
    f.terminal(fix).finish(true, completed)
    assert.deepEqual(f.refs(), [])
    assert.equal(f.chains.eligible(f.begin().handle, undefined, max), false, "closure never refunds a prompt")
    assert.ok(f.chains.eligible(f.begin({ prompt: "prompt-B" }).handle, undefined, max))
  })
}

test("new issues evict by creation order while approvals and a reappearing prompt keep their original spending", () => {
  const f = fixture()
  const labels = Array.from({ length: 5 }, () => f.open())
  const oldest = labels[0]!
  const stale = f.begin()
  f.reject(f.begin(), retry(oldest))
  const draft = f.prepare(f.begin(), fresh)
  draft.settle(false)
  assert.deepEqual(f.refs(), labels, "preparation cannot evict")
  const unconfirmed = f.prepare(f.begin(), fresh)
  unconfirmed.dispatch()
  unconfirmed.settle(false)
  assert.deepEqual(f.refs(), labels, "an uncertain send spends without evicting")
  const sixth = f.open()
  assert.deepEqual(f.refs(), [...labels.slice(1), sixth], "a retry does not refresh creation order")
  assert.equal(f.chains.eligible(stale.handle, retry(oldest), 2), false)
  for (const decision of ["once", "always", "reject"]) {
    const unrelated = f.begin()
    f.grant(unrelated, none, decision)
    f.chains.terminal(unrelated.input)?.finish(true, completed)
  }
  const delayed = f.begin()
  f.inspect({ prompt: "prompt-B" })
  f.reject(delayed, fresh)
  const last = f.open()
  assert.equal(f.chains.eligible(f.begin().handle, fresh, 1), false)
  assert.equal(f.chains.eligible(f.begin().handle, retry(last), 1), false)
  assert.equal(f.reject(f.begin({ prompt: "prompt-B" }), retry(last)), last)
  assert.equal(f.chains.eligible(f.begin({ prompt: "prompt-B" }).handle, retry(last), 1), false)
  assert.equal(f.chains.eligible(f.begin({ prompt: "prompt-A" }).handle, fresh, 1), false)
  assert.deepEqual(f.refs(child), [])
  const independent = f.open(child)
  assert.deepEqual(f.refs(child), [independent])
  assert.equal(f.chains.eligible(f.begin(child).handle, retry(independent), 1), true)
})

test("repeated new selections cannot evade the ten-send limit through eviction or a policy change", () => {
  const f = fixture()
  const refs = Array.from({ length: 10 }, () => f.open())
  assert.deepEqual(f.refs(), refs.slice(-5))
  f.chains.invalidate()
  const next = f.begin()
  assert.equal(f.chains.eligible(next.handle, fresh, 1), false)
  const ref = f.reject(next, fresh, 2)
  f.reject(f.begin(), retry(ref), 2)
  f.chains.invalidate("root")
  const later = f.begin({ prompt: "prompt-B" })
  assert.equal(f.chains.eligible(later.handle, retry(ref), 1), false)
  assert.ok(f.chains.eligible(later.handle, retry(ref), 2))
  f.reject(later, retry(ref), 2)
  assert.equal(f.chains.eligible(f.begin().handle, retry(ref), 2), false)
  assert.equal(f.chains.eligible(f.begin().handle, fresh, 1), false)
})

test("cancelled preparations release labels, invalid draws and active, reserved or retired collisions stop after eight tries", () => {
  let draw = "A00001"
  const f = fixture({}, () => draw)
  const a = f.begin(), b = f.begin()
  const ticket = f.prepare(a)
  assert.equal(ticket.ref, "R-A00001")
  for (let i = 0; i < 20; i++) assert.ok(ticket.valid())
  assert.equal(f.draws(), 1)
  const blocked = (review: Bound, choice?: ChainSelection) => {
    const before = f.draws()
    assert.equal(f.chains.prepare(review.handle, choice, 1, "blocked", 0, feedback), undefined)
    assert.equal(f.draws() - before, 8)
  }
  blocked(b)
  ticket.settle(false)
  ticket.dispatch()
  ticket.settle(true)
  assert.equal(ticket.valid(), false)
  assert.equal(f.chains.pending("root"), undefined)
  assert.equal(f.reject(b), ticket.ref)
  const next = f.begin()
  blocked(next, fresh)
  draw = "abcdef"
  blocked(next, fresh)
  draw = "B00002"
  const uncertainTicket = f.prepare(next, fresh)
  uncertainTicket.dispatch()
  uncertainTicket.settle(false)
  blocked(f.begin(), fresh)
  const fix = f.begin()
  f.grant(fix, resolve(ticket.ref))
  f.terminal(fix).finish(true, completed)
  draw = "A00001"
  blocked(f.begin())
  assert.equal(f.open(child), ticket.ref, "another session can own the same display label")
})

test("a failed random draw leaves no reservation and a matched retry needs no new label", () => {
  let available = false
  const f = fixture({ prompts: 1 }, () => {
    if (!available) throw Error("Unavailable")
    return "ABCDEF"
  })
  const review = f.begin()
  assert.equal(f.chains.prepare(review.handle, undefined, 1, "unavailable", 0, feedback), undefined)
  assert.equal(f.chains.pending("root"), undefined)
  available = true
  const ref = f.open({ prompt: "prompt-B" })
  available = false
  assert.equal(f.reject(f.begin({ prompt: "prompt-B" }), retry(ref)), ref)
  assert.equal(f.draws(), 2)
})

test("a recycled label cannot revive a retired target or its outstanding closure", () => {
  let value = 0
  const f = fixture({}, () => (++value).toString(16).padStart(6, "0").toUpperCase())
  const ref = f.open(), stale = f.begin(), late = f.begin()
  f.grant(late, resolve(ref))
  const fix = f.begin()
  f.grant(fix, resolve(ref))
  f.terminal(fix).finish(true, completed)
  for (let i = 0; i < chainLimits.retired; i++) {
    const ticket = f.prepare(f.begin(), undefined, 100)
    ticket.dispatch()
    ticket.settle(false)
  }
  value = 0
  assert.equal(f.open({}, 100), ref)
  assert.equal(f.chains.eligible(stale.handle, retry(ref), 100), false)
  f.terminal(late).finish(true, completed)
  assert.deepEqual(f.refs(), [ref])
})

test("a pending ticket blocks only its session and settles once even when the fast report fails", async () => {
  const f = fixture()
  const first = f.begin(), late = f.input()
  const ticket = f.prepare(first, undefined, 1, feedback, 3)
  const prior = f.begin()
  assert.equal(f.chains.pending("root"), undefined)
  ticket.dispatch()
  ticket.dispatch()
  assert.equal(ticket.valid(), false)
  assert.equal(f.chains.pending("root"), ticket.settled)
  assert.equal(f.chains.pending("child"), undefined)
  assert.equal(f.chains.begin(late), undefined)
  assert.equal(f.chains.eligible(prior.handle, undefined, 1), false)
  assert.deepEqual(f.refs(child), [])
  let released = false
  const ready = ticket.settled.then(() => { released = true })
  f.reply(first, "reject")
  f.chains.abandon(first.handle)
  f.chains.terminal(first.input)?.finish(false)
  await Promise.resolve()
  assert.equal(released, false, "an exact event without acknowledgement cannot publish the issue")
  ticket.settle(true)
  ticket.settle(false)
  await ready
  assert.equal(f.chains.pending("root"), undefined)
  assert.equal(f.chains.eligible(prior.handle, undefined, 1), false, "an empty offer became stale")
  const next = f.begin(late)
  assert.deepEqual(next.snapshot.issues, [{ ref: ticket.ref, original: { operation: first.input.operation, ...feedback }, recent: [] }])
  for (let i = 1; i < 10; i++) f.open()
  assert.equal(f.chains.eligible(f.begin().handle, fresh, 1), false)
})

test("a debit invalidates stale new and matched choices but leaves an independent issue actionable", () => {
  const f = fixture(), a = f.open(), b = f.open()
  const oldNew = f.begin(), oldRetry = f.begin(), independent = f.begin(), oldFix = f.begin()
  const newTicket = f.prepare(oldNew, fresh)
  const retryTicket = f.prepare(oldRetry, retry(b), 2)
  const independentTicket = f.prepare(independent, retry(a))
  f.grant(oldFix, resolve(b))
  const changed = f.begin({ tool: "edit", operation: edit, claim: { status: "present", refs: [a], explanation: "Wrong label" } })
  assert.equal(f.reject(changed, retry(b), 2), b)
  assert.equal(newTicket.valid(), false)
  assert.equal(retryTicket.valid(), false)
  assert.equal(f.chains.eligible(oldRetry.handle, retry(b), 2), false)
  assert.equal(f.chains.eligible(oldRetry.handle, fresh, 2), false)
  assert.ok(independentTicket.valid())
  for (const ticket of [newTicket, retryTicket, independentTicket]) ticket.settle(false)
  f.terminal(oldFix).finish(true, completed)
  const [first, second] = f.inspect().issues
  assert.deepEqual(first?.recent, [])
  assert.deepEqual(second?.recent, [{ operation: edit, ...feedback, explanation: "Wrong label", outcome: "rejected" }])
  const fix = f.begin()
  f.grant(fix, resolve(a))
  assert.equal(f.reject(f.begin(), retry(b), 2), b)
  f.terminal(fix).finish(true, completed)
  assert.deepEqual(f.refs(), [b])
  assert.equal(f.chains.eligible(independent.handle, retry(a), 1), false)
})

test("an uncertain retry consumes its allowance without becoming confirmed feedback or a manual override", () => {
  const f = fixture(), ref = f.open(), stale = f.begin(), attempt = f.begin()
  const old = f.prepare(stale, retry(ref), 2)
  f.chains.accepted(attempt.handle, false, retry(ref), 0)
  const ticket = f.prepare(attempt, retry(ref))
  ticket.dispatch()
  f.reply(attempt, "once")
  ticket.settle(false)
  ticket.settle(true)
  f.chains.terminal(attempt.input)?.finish(true, completed)
  assert.equal(old.valid(), false)
  old.settle(false)
  const current = f.begin()
  assert.deepEqual(current.snapshot.issues.map(issue => [issue.ref, issue.recent]), [[ref, []]])
  assert.equal(f.chains.eligible(current.handle, retry(ref), 1), false)
  assert.ok(f.chains.eligible(current.handle, retry(ref), 2))
})

test("same-step fanout and late siblings cannot create, debit or close an issue", () => {
  const f = fixture(), assistantID = "one-step"
  const first = f.begin({ assistantID }), sibling = f.begin({ assistantID })
  const ref = f.reject(first)
  f.reply(sibling, "reject")
  f.chains.terminal(sibling.input)?.finish(false)
  const late = f.begin({ assistantID })
  assert.equal(f.chains.eligible(late.handle, fresh, 1), false)
  assert.equal(f.chains.eligible(late.handle, retry(ref), 1), false)
  f.grant(late, resolve(ref))
  f.terminal(late).finish(true, completed)
  assert.deepEqual(f.refs(), [ref])
  assert.equal(f.reject(f.begin(), retry(ref)), ref)
  assert.equal(f.inspect().issues[0]!.recent.length, 1)
})

test("investigations and failed corrections retain the original and latest rejection with exact omissions", () => {
  const f = fixture(), ref = f.open()
  const next = { reason: "Still too broad.", steering: "Limit the edit." }
  assert.equal(f.reject(f.begin({ tool: "edit", operation: edit }), retry(ref), 2, next), ref)
  for (let i = 0; i < 5; i++) {
    const review = f.begin({ claim: { status: "missing", explanation: `attempt ${i}` } })
    f.grant(review, i === 4 ? resolve(ref) : investigate(ref))
    f.terminal(review).finish(i !== 4, completed)
  }
  const issue = f.inspect().issues[0]!
  assert.equal(issue.original.reason, feedback.reason)
  assert.equal(issue.omittedAttempts, 3)
  assert.deepEqual(issue.recent.map(record => [record.outcome, record.reason, record.explanation]), [
    ["rejected", next.reason, undefined], ["investigated", undefined, "attempt 3"], ["executionFailed", undefined, "attempt 4"],
  ])
  assert.equal(f.reject(f.begin(), retry(ref), 2), ref)
  assert.equal(f.inspect().issues[0]!.omittedAttempts, 4)
})

function* permutations<T>(events: readonly T[]): Generator<T[]> {
  if (!events.length) yield []
  for (const [index, event] of events.entries()) {
    const rest = events.filter((_, i) => i !== index)
    for (const tail of permutations(rest)) yield [event, ...tail]
  }
}

test("fast approval closes only after all four proofs in any order, with a gap at every possible position", () => {
  let runs = 0
  for (const order of permutations(["native", "confirmed", "accepted", "terminal", "gap"] as const)) {
    const f = fixture(), ref = f.open(), fix = f.begin()
    f.chains.approval(fix.handle, "fast", 2)
    const sink = f.terminal(fix)
    const events = {
      native: () => f.reply(fix),
      confirmed: () => f.chains.settleApproval(fix.handle, "fast", true),
      accepted: () => f.chains.accepted(fix.handle, true, resolve(ref), 2),
      terminal: () => sink.finish(true, completed),
      gap: () => f.chains.invalidate(),
    }
    for (const [index, event] of order.entries()) {
      events[event]()
      const closed = order.at(-1) === "gap" && index >= 3
      assert.deepEqual(f.refs(), closed ? [] : [ref], `${order.join(" / ")} after ${event}`)
    }
    runs++
  }
  assert.equal(runs, 120)
})

test("external once and always require an accepted match before approval, even with an early terminal event", () => {
  for (const decision of ["once", "always"]) for (const safe of [true, false]) {
    for (const order of permutations(["native", "accepted", "terminal"] as const)) {
      const f = fixture(), a = f.open(), b = f.open(), fix = f.begin()
      const events = {
        native: () => f.reply(fix, decision),
        accepted: () => f.chains.accepted(fix.handle, safe, safe ? resolve(b) : retry(b), 0),
        terminal: () => f.terminal(fix).finish(true, completed),
      }
      for (const [index, event] of order.entries()) {
        events[event]()
        const closed = index === 2 && order.indexOf("accepted") < order.indexOf("native")
        assert.deepEqual(f.refs(), closed ? [a] : [a, b], `${decision} safe=${safe} ${order.join(" / ")} after ${event}`)
      }
    }
  }
})

test("incomplete or conflicting fast approval facts cannot be treated as external approval", () => {
  for (const missing of ["native", "confirmed", "accepted", "terminal", "wrong approval", "wrong attempt", "changed rating",
    "uncertain", "always", "reject", "abandoned", "no match", "wrong session", "wrong permission"]) {
    const f = fixture(), ref = f.open(), fix = f.begin()
    const sink = f.terminal(fix)
    f.chains.approval(fix.handle, "mine", 1)
    if (missing === "abandoned") f.chains.abandon(fix.handle)
    if (missing === "wrong session") f.chains.replied("foreign", fix.input.permissionID, "once")
    else if (missing === "wrong permission") f.chains.replied("root", "foreign", "once")
    else if (missing !== "native") f.reply(fix, missing === "always" || missing === "reject" ? missing : "once")
    if (missing !== "terminal") sink.finish(true, completed)
    if (missing !== "confirmed") f.chains.settleApproval(fix.handle, missing === "wrong approval" ? "other" : "mine", missing !== "uncertain")
    if (missing !== "accepted") {
      if (missing === "changed rating") f.chains.accepted(fix.handle, false, retry(ref), 1)
      else f.chains.accepted(fix.handle, true, missing === "no match" ? uncertain : resolve(ref), missing === "wrong attempt" ? 2 : 1)
    }
    assert.deepEqual(f.refs(), [ref], missing)
  }
})

test("first native decision, first accepted selection and first terminal outcome are single-use", () => {
  const f = fixture(), ref = f.open()
  for (const conflict of ["native", "selection", "terminal"]) {
    const fix = f.begin(), sink = f.terminal(fix), second = f.terminal(fix)
    if (conflict === "selection") f.chains.accepted(fix.handle, true, none, 0)
    f.chains.accepted(fix.handle, true, resolve(ref), 0)
    if (conflict === "native") f.reply(fix, "reject")
    f.reply(fix)
    if (conflict === "terminal") sink.finish(false)
    second.finish(true, completed)
    sink.finish(true, completed)
    assert.deepEqual(f.refs(), [ref], conflict)
    assert.equal(f.chains.terminal(fix.input), undefined)
  }
  assert.deepEqual(f.inspect().issues[0]!.recent.map(item => item.outcome), ["executionFailed"])
})

test("unowned and pre-review events supply no proof, and a different call tuple cannot complete the tracked operation", () => {
  const f = fixture(), ref = f.open(), early = f.input()
  assert.equal(f.chains.terminal(early), undefined)
  f.chains.observe(early, early.permissionID)
  f.chains.replied(early.sessionID, early.permissionID, "once")
  assert.equal(f.chains.begin(early), undefined)
  f.chains.terminal(early)?.finish(true, completed)
  const fix = f.begin({ assistantID: "a\u0000b", callID: "c" })
  f.grant(fix, resolve(ref))
  for (const change of [{ sessionID: "another" }, { assistantID: "a" }, { callID: "other" }, { assistantID: "a", callID: "b\u0000c" }])
    assert.equal(f.chains.terminal({ ...fix.input, ...change }), undefined)
  const sink = f.terminal(fix)
  assert.deepEqual([sink.tool, sink.digest], [fix.input.tool, fix.input.digest])
  assert.deepEqual(f.refs(), [ref])
  sink.finish(true, completed)
  assert.deepEqual(f.refs(), [])
})

test("shell approval needs foreground completion and numeric exit zero, including directory permissions", () => {
  const invalid: unknown[] = [undefined, null, "exit 0", {}, { exit: 0 }, { status: "completed" },
    { ...completed, status: "running" }, { ...completed, exit: "0" }, { ...completed, exit: 1 }, { ...completed, exit: null },
    { ...completed, signal: "SIGTERM" }, { ...completed, timeout: true }, { ...completed, timedOut: true },
    { ...completed, killed: true }, { ...completed, background: true }, { ...completed, backgrounded: true }, { ...completed, jobID: "job" }]
  assert.equal(shellCompleted(completed), true)
  for (const metadata of invalid) {
    assert.equal(shellCompleted(metadata), false, JSON.stringify(metadata))
    const f = fixture(), ref = f.open(), fix = f.begin({ operation: directory })
    f.grant(fix, retry(ref), "always")
    f.terminal(fix).finish(true, metadata)
    assert.deepEqual(f.refs(), [ref])
    assert.equal(f.inspect().issues[0]!.recent[0]?.outcome, "approvedWithoutSuccessProof")
    const later = f.begin({ operation: directory })
    f.grant(later, retry(ref))
    f.terminal(later).finish(true, completed)
    assert.deepEqual(f.refs(), [])
  }
})

test("a different tool can resolve an issue, and Code Mode requires the exact outer terminal", () => {
  const outer: OperationSummary = { category: "tool", tool: "execute", outerOnly: true, input: { code: "return 1" } }
  for (const operation of [edit, outer]) {
    const f = fixture(), ref = f.open(), fix = f.begin({ operation, tool: operation.tool })
    f.grant(fix, resolve(ref))
    assert.equal(f.chains.terminal({ ...fix.input, callID: "inner" }), undefined)
    assert.deepEqual(f.refs(), [ref])
    f.terminal(fix).finish(true)
    assert.deepEqual(f.refs(), [])
  }
})

test("all observed permissions must agree on the targets and approve the same successful invocation", () => {
  const cases = ["combined", "neutral", "same override", "other investigation", "incompatible sets", "different overrides",
    "mixed ratings", "investigation conflict", "uncertain", "rejected", "unanswered", "unreviewed", "missing report", "failed"] as const
  for (const scenario of cases) {
    const f = fixture(), a = f.open(), b = f.open()
    const first = f.begin({ operation: directory })
    const second = f.input({ assistantID: first.input.assistantID, callID: first.input.callID, digest: first.input.digest })
    f.chains.observe(second, second.permissionID)
    f.chains.observe(second, second.permissionID)
    const combined = scenario === "combined" || scenario === "neutral"
    const override = scenario === "same override" || scenario === "different overrides"
    const choice = combined ? resolve(a, b) : override ? retry(a) : resolve(a)
    f.grant(first, choice)
    assert.deepEqual(f.refs(), [a, b], scenario)
    const other = scenario === "unreviewed" ? undefined : f.begin(second)
    const sink = f.terminal(first)
    sink.finish(scenario !== "failed", completed)
    assert.deepEqual(f.refs(), [a, b], `${scenario} before second permission`)
    if (!other) f.chains.replied(second.sessionID, second.permissionID, "once")
    else {
      const next = scenario === "combined" ? resolve(b, a) : scenario === "neutral" ? none
        : scenario === "incompatible sets" ? resolve(b) : scenario === "different overrides" ? retry(b)
        : scenario === "mixed ratings" ? retry(a) : scenario === "investigation conflict" ? investigate(a)
        : scenario === "other investigation" ? investigate(b) : scenario === "uncertain" ? uncertain : choice
      if (scenario !== "missing report") f.chains.accepted(other.handle, next.kind !== "retry", next, 0)
      if (scenario !== "unanswered") f.reply(other, scenario === "rejected" ? "reject" : "always")
    }
    const expected = combined ? [] : scenario === "same override" || scenario === "other investigation" ? [b] : [a, b]
    assert.deepEqual(f.refs(), expected, scenario)
  }
})

test("a tool or digest mismatch across permissions and ambiguous permission reuse veto closure", () => {
  for (const change of ["tool", "digest", "identity"]) {
    const f = fixture(), ref = f.open(), fix = f.begin()
    const second = change === "identity" ? f.input({ permissionID: fix.input.permissionID })
      : f.input({ assistantID: fix.input.assistantID, callID: fix.input.callID, digest: fix.input.digest, [change]: "changed" })
    assert.equal(f.chains.begin(second), undefined)
    f.grant(fix, resolve(ref))
    f.chains.terminal(fix.input)?.finish(true, completed)
    assert.deepEqual(f.refs(), [ref], change)
  }
})

test("a late terminal or final report cannot close at or beyond the ten-minute deadline, with or without a sweep", () => {
  assert.equal(chainLimits.lifetime, 600_000)
  for (const early of [false, true]) for (const sweep of [false, true]) for (const elapsed of [599_999, 600_000, 600_001]) {
    const f = fixture(), ref = f.open(), fix = f.begin()
    const sink = f.terminal(fix)
    f.chains.approval(fix.handle, "fast", 0)
    if (early) sink.finish(true, completed)
    else f.chains.accepted(fix.handle, true, resolve(ref), 0)
    f.reply(fix)
    f.chains.settleApproval(fix.handle, "fast", true)
    f.advance(elapsed - 1)
    f.reply(fix)
    f.advance(1)
    if (sweep) f.chains.sweep()
    if (early) f.chains.accepted(fix.handle, true, resolve(ref), 0)
    else sink.finish(true, completed)
    assert.deepEqual(f.refs(), elapsed < 600_000 ? [] : [ref], JSON.stringify({ early, sweep, elapsed }))
  }
})

test("a continuity break releases pending work and invalidates old proofs while keeping confirmed feedback and debits", async () => {
  for (const sent of [false, true]) {
    const f = fixture(), ref = f.open(), next = f.begin()
    const ticket = f.prepare(next, retry(ref))
    if (sent) {
      ticket.dispatch()
      f.reply(next, "reject")
    }
    f.chains.invalidate()
    assert.equal(f.chains.pending("root"), undefined)
    assert.equal(ticket.valid(), false)
    ticket.dispatch()
    ticket.settle(true)
    await ticket.settled
    assert.equal(f.chains.eligible(next.handle, retry(ref), 2), false)
    const current = f.begin()
    assert.deepEqual(current.snapshot.issues.map(issue => [issue.ref, issue.recent]), [[ref, []]])
    assert.equal(f.chains.eligible(current.handle, retry(ref), 1), !sent)
    assert.ok(f.chains.eligible(current.handle, retry(ref), 2))
  }
})

test("an old terminal sink and review cannot affect a new generation of the same permission and call", () => {
  const f = fixture(), ref = f.open(), before = f.begin()
  const sink = f.terminal(before)
  f.chains.accepted(before.handle, true, resolve(ref), 0)
  f.chains.invalidate("root")
  const current = f.begin({ ...before.input, review: "replacement" })
  f.chains.accepted(before.handle, true, resolve(ref), 0)
  f.chains.approval(before.handle, "old", 0)
  f.chains.settleApproval(before.handle, "old", true)
  f.grant(current, resolve(ref))
  sink.finish(true, completed)
  assert.deepEqual(f.refs(), [ref])
  f.terminal(current).finish(true, completed)
  assert.deepEqual(f.refs(), [])
})

test("after a gap a different grant cannot replace a missing decision on the same outer call", () => {
  for (const prior of ["unresolved", "dispatched", "changed-input", "unverified-terminal"]) {
    const f = fixture(), ref = f.open()
    const first = f.begin({ tool: "execute", operation: { category: "tool", tool: "execute", outerOnly: true, input: { code: "return 1" } } })
    f.chains.accepted(first.handle, true, none, 0)
    if (prior === "dispatched") f.chains.approval(first.handle, "tx", 0)
    f.chains.invalidate()
    if (prior === "unverified-terminal") assert.equal(f.chains.terminal(first.input, false), undefined)
    const next = f.begin({ ...first.input, review: "new",
      permissionID: prior === "unresolved" || prior === "unverified-terminal" ? "different" : first.input.permissionID,
      digest: prior === "changed-input" ? "changed" : first.input.digest })
    f.grant(next, resolve(ref))
    f.terminal(next).finish(true)
    assert.deepEqual(f.refs(), [ref], prior)
  }
})

test("root moves retain child issues and invalidate joins, deletion releases the family, and disposal is final", () => {
  const f = fixture()
  const independent = { sessionID: "other", root: "other" }
  f.open()
  const ref = f.open(child), separate = f.open(independent)
  f.reject(f.begin(child), retry(ref))
  const fix = f.begin(child), other = f.begin(independent)
  f.grant(fix, resolve(ref))
  const sink = f.terminal(fix)
  f.chains.forget("root", true)
  sink.finish(true, completed)
  assert.deepEqual(f.refs(), [])
  assert.deepEqual(f.refs(child), [ref])
  assert.equal(f.chains.eligible(f.begin(child).handle, retry(ref), 1), false)
  assert.ok(f.chains.eligible(other.handle, retry(separate), 1))
  f.chains.forget("child", true)
  assert.deepEqual(f.refs(child), [])
  f.open(child)
  f.open()
  f.chains.forget("root")
  assert.deepEqual(f.refs(), [])
  assert.deepEqual(f.refs(child), [])
  assert.deepEqual(f.refs(independent), [separate])
  const ticket = f.prepare(other, retry(separate))
  ticket.dispatch()
  f.chains.dispose()
  ticket.settle(true)
  assert.equal(f.chains.pending("other"), undefined)
  assert.equal(f.chains.begin(other.input), undefined)
  assert.equal(f.chains.terminal(other.input), undefined)
  assert.equal(f.chains.eligible(other.handle, retry(separate), 1), false)
  assert.deepEqual(fixture().refs(independent), [])
})

test("prompt capacity is charged only at dispatch and checked again across concurrently prepared sessions", () => {
  assert.equal(chainLimits.prompts, 16_384)
  const f = fixture({ prompts: 1 })
  const waiting = f.begin(child), prepared = f.prepare(waiting)
  for (let i = 0; i < 5; i++) {
    const unused = f.begin({ prompt: `unused-${i}` })
    f.prepare(unused).settle(false)
  }
  const ref = f.open()
  assert.equal(prepared.valid(), false)
  prepared.dispatch()
  prepared.settle(true)
  assert.deepEqual(f.refs(child), [])
  assert.equal(f.chains.eligible(f.begin({ prompt: "prompt-B" }).handle, fresh, 1), false)
  f.chains.invalidate()
  assert.equal(f.chains.eligible(f.begin(child).handle, undefined, 1), false)
  assert.equal(f.reject(f.begin(), retry(ref)), ref, "a full map still admits an existing bucket")
  f.chains.forget("root", true)
  assert.ok(f.chains.eligible(f.begin(child).handle, undefined, 1))
})

test("permission pressure vetoes a partially tracked call without evicting another session's live work", () => {
  assert.equal(chainLimits.permissions, 16_384)
  const f = fixture({ permissions: 2 }), ref = f.open()
  const fix = f.begin(), live = f.begin(child)
  f.chains.observe(fix.input, "too-many")
  assert.equal(f.chains.begin(f.input()), undefined)
  assert.ok(f.chains.eligible(live.handle, undefined, 1))
  f.grant(fix, resolve(ref))
  f.terminal(fix).finish(true, completed)
  assert.deepEqual(f.refs(), [ref])
  f.chains.abandon(live.handle)
  f.advance(chainLimits.lifetime)
  f.chains.sweep()
  assert.equal(f.chains.terminal(live.input), undefined)
  assert.ok(f.chains.eligible(f.begin(child).handle, undefined, 1))
})

test("permission pressure on the first permission cannot turn a later grant into proof for the whole call", () => {
  const f = fixture({ permissions: 1 }), ref = f.open()
  const occupied = f.begin(child)
  // A Code Mode program can handle a denied inner call and still complete successfully.
  const operation: OperationSummary = { category: "tool", tool: "execute", outerOnly: true, input: { code: "return 1" } }
  const first = f.input({ tool: "execute", operation })
  f.chains.observe(first, first.permissionID)
  f.chains.replied(first.sessionID, first.permissionID, "reject")
  f.chains.abandon(occupied.handle)
  f.chains.terminal(occupied.input)?.finish(false)
  const second = f.input({ assistantID: first.assistantID, callID: first.callID, digest: first.digest, tool: "execute", operation })
  const review = f.chains.begin(second)
  if (review) {
    f.chains.accepted(review.handle, true, resolve(ref), 0)
    f.chains.replied(second.sessionID, second.permissionID, "once")
  }
  f.chains.terminal(second)?.finish(true)
  assert.deepEqual(f.refs(), [ref], "a rejected sibling was observed before capacity recovered")
})

test("inventory sweeps expire unreviewed omissions without renewing them or losing a live join", () => {
  const f = fixture({ permissions: 2 })
  const unreviewed = f.input(), live = f.begin()
  f.chains.observe(unreviewed, unreviewed.permissionID)
  const inventory = [{ sessionID: live.input.sessionID, id: live.input.permissionID }]
  f.chains.sweep(inventory)
  f.advance(chainLimits.lifetime - 1)
  f.chains.sweep(inventory)
  assert.equal(f.chains.begin(f.input()), undefined)
  f.advance(1)
  f.chains.sweep(inventory)
  assert.ok(f.chains.eligible(live.handle, undefined, 1))
  assert.equal(f.chains.terminal(unreviewed), undefined)
  assert.ok(f.chains.begin(f.input()))
})

test("losing an earlier sibling cannot turn a later approval into complete proof", () => {
  for (const reason of ["rejection", "unreviewed", "expired", "oversized", "reused", "conflict"]) {
    const f = fixture(), ref = f.open(), first = f.input()
    const later = () => f.begin({ assistantID: first.assistantID, callID: first.callID, digest: first.digest })
    if (reason === "oversized") f.chains.observe(first, "x".repeat(513))
    else if (reason === "reused") {
      const other = f.begin()
      f.chains.observe(first, other.input.permissionID)
    } else if (reason !== "conflict") {
      f.chains.observe(first, first.permissionID)
      if (reason !== "unreviewed") f.chains.replied(first.sessionID, first.permissionID, "reject")
      if (reason === "expired") { f.advance(chainLimits.lifetime); f.chains.sweep() }
      else f.chains.invalidate()
    }
    const fix = later()
    f.grant(fix, resolve(ref))
    if (reason === "conflict") f.reply(fix, "reject")
    f.terminal(fix).finish(true, completed)
    assert.deepEqual(f.refs(), [ref], reason)
  }
})

test("abandoning an unsent draft releases its reservation immediately", async () => {
  const f = fixture({}, () => "012345"), draft = f.begin()
  const ticket = f.prepare(draft)
  f.chains.abandon(draft.handle)
  assert.equal(ticket.valid(), false)
  assert.equal(f.chains.eligible(draft.handle, undefined, 1), false)
  assert.equal(f.open(), ticket.ref)
  await ticket.settled
})

test("a stale target in a combined resolution leaves a still-current target independently closable", () => {
  const f = fixture(), a = f.open(), b = f.open(), fix = f.begin(), check = f.begin()
  f.grant(fix, resolve(a, b))
  f.grant(check, investigate(a))
  f.terminal(check).finish(true, completed)
  f.terminal(fix).finish(true, completed)
  assert.deepEqual(f.refs(), [a])
})

test("serialized entry bytes include escaping, preserve complete input or mark omission and never split code points", () => {
  assert.equal(chainLimits.entryBytes, 4096)
  const size = chainLimits.entryBytes
  const base = { operation: edit, ...feedback, explanation: "" }
  const exact = { ...base, explanation: "x".repeat(size - serializedBytes(base)) }
  assert.equal(serializedBytes(exact), size)
  assert.deepEqual(compactAttempt(exact, size), exact)
  const over = compactAttempt({ ...exact, explanation: exact.explanation + "x" }, size)
  assert.deepEqual(over, { operation: edit, ...feedback, truncated: true })
  const huge = 'é🚀\n"\\\u0000'.repeat(1500)
  const operation: OperationSummary = { category: "shell", tool: "shell", input: { command: huge } }
  for (const limit of [384, 512, 1024, 2048, 4096]) {
    const record = compactAttempt({ operation, reason: huge, steering: huge, explanation: huge }, limit)
    assert.ok(serializedBytes(record) <= limit)
    assert.equal(record.truncated, true)
    assert.equal(record.explanation, undefined)
    assert.deepEqual(record.operation.input, { omitted: "Input exceeds the summary limit." })
    for (const value of [record.reason, record.steering]) {
      assert.ok(value && huge.startsWith(value))
      assert.doesNotMatch(value, /[\uD800-\uDBFF]$/)
    }
  }
  const f = fixture(), ref = f.open({ operation })
  f.reject(f.begin({ operation }), retry(ref), 1, { reason: huge, steering: huge })
  const issue = f.inspect().issues[0]!
  for (const entry of [issue.original, ...issue.recent]) {
    assert.ok(serializedBytes(entry) <= size)
    assert.equal(entry.truncated, true)
  }
})

test("global payload capacity includes reserved sends, releases unsent bytes once and recovers on session deletion", () => {
  assert.equal(chainLimits.payload, 16 * 1024 * 1024)
  const tiny = fixture({ payload: 1 })
  assert.equal(tiny.chains.begin(tiny.input()), undefined)
  const f = fixture({ payload: 1400 })
  const a = f.begin(), b = f.begin(child)
  const huge = { reason: "a".repeat(5000), steering: "b".repeat(5000) }
  for (let i = 0; i < 4; i++) {
    const draft = f.prepare(a, undefined, 1, huge)
    assert.equal(f.chains.prepare(b.handle, undefined, 1, "blocked", 0, feedback), undefined)
    draft.settle(false)
    draft.settle(false)
  }
  const ref = f.reject(b, undefined, 1, huge)
  assert.equal(f.chains.prepare(a.handle, undefined, 1, "still-full", 0, feedback), undefined)
  f.chains.forget("child")
  assert.ok(f.reject(a))
  assert.ok(!f.refs().includes(ref))
})
