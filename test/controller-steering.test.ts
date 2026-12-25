import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { setImmediate as settle } from "node:timers/promises"
import { Controller, type ApprovalFact, type ControllerCheckpoint, type NativeApproval, type ReviewLifecycleFact } from "../src/controller.js"
import type { HostRequest } from "../src/host-types.js"
import type { VerdictResult } from "../src/types.js"
import { SteeringChains, type ChainSnapshot } from "../src/steering-chains.js"
import { steeringFollowUpSentence, steeringMessage } from "../src/steering.js"
import { automaticCopy } from "../src/review-lines.js"

const make = (id: string, sessionID = "root"): HostRequest => Object.freeze({ id, sessionID, action: "shell", resources: Object.freeze(["rm -rf build"]),
  source: Object.freeze({ assistantID: `assistant-${id}`, id: `call-${id}` }) })
const identity = (request: HostRequest) => ({ sessionID: request.sessionID, assistantID: request.source!.assistantID, callID: request.source!.id })
const steered = { safe: false, reason: "Deletes the whole build tree.", steering: "Please remove only build/cache.", desc: "Removes everything." }
const safe = { safe: true, reason: "In scope.", desc: "Removes only the cache." }
const firstRef = "R-7BF014", secondRef = "R-39AC02"
const retry = (ref = firstRef): VerdictResult => ({ ...steered, chain: { kind: "retry", ref } })
const fix = (ref = firstRef): VerdictResult => ({ ...safe, chain: { kind: "resolve", refs: [ref] } })
const independent: VerdictResult = { ...steered, chain: { kind: "new" } }
const suffix = "Correction reference: R-7BF014. You may investigate first without the reference."
  + " Immediately before one corrected tool call, start a line with [R-7BF014] and explain in one or two sentences what changed or what evidence addresses the concern."
  + " Reuse the reference for later attempts. Ask the user if permission is missing. Do not repeat the same call without new evidence or authorization."
const message = `Rejected by opencode-reviewer: Deletes the whole build tree. Please remove only build/cache. ${suffix}`

type Stage = "verification" | "preparation" | "acknowledgement"
function fixture(t: TestContext, options: { autoApprove?: boolean; steering?: boolean; cap?: number; reject?: boolean; delay?: number
  checkpoint?: ControllerCheckpoint; chains?: SteeringChains; noPolicy?: boolean; noHandle?: boolean; noPrompt?: boolean; brokenObservers?: boolean } = {}) {
  let now = 0
  const timers = new Map<() => void, number>()
  const labels = ["7BF014", "39AC02", "00FFFF"]
  const chains = options.chains ?? new SteeringChains(() => labels.shift() ?? "ABCDE0", () => now)
  const snapshots = new Map<string, ChainSnapshot>()
  const results = new Map<string, VerdictResult>()
  const reservations: string[] = [], denied = new Set<string>()
  const pendingAtWrite: boolean[] = []
  const writes: { kind: string; id: string; message?: string }[] = []
  const facts: ApprovalFact<HostRequest>[] = []
  const lifecycle: ReviewLifecycleFact<HostRequest>[] = []
  const evaluations: string[] = []
  const gates = new Map<Stage, () => Promise<void>>()
  const releases = new Set<() => void>()
  function hold(stage: Stage) {
    let release!: () => void, started = false
    const wait = new Promise<void>(resolve => { release = resolve })
    releases.add(release)
    gates.set(stage, () => {
      gates.delete(stage)
      started = true
      return wait
    })
    return { release, started: () => started }
  }
  let pending: HostRequest[] = []
  let head: (session: string) => string | undefined = session => pending.find(value => value.sessionID === session)?.id
  const approval: NativeApproval<HostRequest> = {
    async verify(_signal, req) {
      const list = pending.filter(value => value.sessionID === req.sessionID)
      await gates.get("verification")?.()
      return list
    },
    async once(value, _signal, dispatch) {
      if (!dispatch()) return { status: "unavailable" }
      writes.push({ kind: "once", id: value.id })
      await gates.get("acknowledgement")?.()
      return { status: "submitted" }
    },
    ...(options.reject === false ? {} : { async reject(value: HostRequest, _signal: AbortSignal, dispatch: () => boolean, text: string) {
      await gates.get("preparation")?.()
      if (!dispatch()) return { status: "unavailable" as const }
      pendingAtWrite.push(!!chains.pending(value.sessionID))
      writes.push({ kind: "reject", id: value.id, message: text })
      await gates.get("acknowledgement")?.()
      return { status: "submitted" as const }
    } }),
  }
  const controller = new Controller<HostRequest>(async (value, signal, identified, progress, execution) => {
    evaluations.push(value.id)
    identified()
    if (options.steering !== false && !options.noPolicy && !options.noHandle) {
      assert.ok(execution?.root && execution.attachChain)
      await chains.pending(value.sessionID)
      signal.throwIfAborted()
      const bound = chains.begin({ ...identity(value), root: execution.root, review: execution.review, permissionID: value.id,
        prompt: options.noPrompt ? undefined : "private-prompt", tool: "shell", digest: `private-digest-${value.id}`,
        operation: { category: "shell", tool: "shell", input: { command: value.resources[0]! } },
        claim: { status: "missing", explanation: "private-claim" } })
      assert.ok(bound)
      execution.attachChain(bound.handle)
      snapshots.set(value.id, bound.snapshot)
    }
    progress({ attempt: 0, phase: "evaluating" })
    return results.get(value.id)!
  }, () => {}, { nativeApproval: approval, checkpoint: options.checkpoint, candidate: () => true, sessionHead: session => head(session),
    chains: options.noPolicy ? undefined : chains,
    reserve: value => {
      reservations.push(value.id)
      return !denied.has(value.id)
    },
    approvalReady: () => true, modes: { root: async () => "root", load: async () => {}, enabled: () => true },
    clock: { now: () => now, after: (ms, callback) => {
      timers.set(callback, now + ms)
      return () => { timers.delete(callback) }
    } },
    reviewOptions: { reviewBash: true, reviewEdits: true, autoApprove: options.autoApprove ?? false, autoRejectSteering: options.steering ?? true,
      maxSteeringRejections: options.cap ?? 1, stream: true, autoApproveDelaySeconds: options.delay ?? 15 },
    onApproval: fact => {
      facts.push(fact)
      if (options.brokenObservers) throw Error("Approval observer unavailable")
    },
    onLifecycle: fact => {
      lifecycle.push(fact)
      if (options.brokenObservers) throw Error("Lifecycle observer unavailable")
    },
  })
  t.after(() => {
    for (const release of releases) release()
    return controller.dispose()
  })
  const view = (id: string) => controller.views.find(view => view.request.id === id)
  const reply = (request: HostRequest, decision: string) => {
    pending = pending.filter(value => value.id !== request.id)
    controller.permissionReplied({ sessionID: request.sessionID, requestID: request.id, decision })
  }
  async function ask(request: HostRequest, result: VerdictResult = steered) {
    results.set(request.id, result)
    pending = [...pending, request]
    controller.asked(request)
    await settle()
  }
  async function reject(request: HostRequest, result: VerdictResult = steered, automatic = true) {
    await ask(request, result)
    assert.equal(view(request.id)?.autoDecision, "reject")
    const work = controller.approveNow(request.id, automatic)
    await settle()
    assert.equal(writes.at(-1)?.id, request.id)
    reply(request, "reject")
    await work
    await settle()
    assert.equal(chains.pending(request.sessionID), undefined)
  }
  return {
    controller, chains, writes, pendingAtWrite, facts, lifecycle, evaluations, reservations, denied, hold, ask, reply, reject, view,
    issues: (id: string) => snapshots.get(id)!.issues,
    terminal(request: HostRequest, exit = 0) {
      const sink = chains.terminal(identity(request))
      assert.ok(sink)
      sink.finish(true, { status: "completed", exit })
    },
    async advance(ms: number) {
      now += ms
      for (const [callback, at] of [...timers]) if (at <= now) {
        timers.delete(callback)
        callback()
      }
      await settle()
    },
    manual(id: string) {
      const report = view(id)
      assert.equal(report?.status, "complete", id)
      assert.equal(report?.assessment?.safe, false, id)
      assert.equal(report?.autoApproval, undefined, id)
      assert.equal(report?.autoDecision, undefined, id)
      assert.equal(report?.steering, undefined, id)
      assert.equal(report?.steerable, undefined, id)
      assert.equal(controller.expeditable(id), false, id)
    },
    head(value: (session: string) => string | undefined) { head = value },
  }
}

test("Unsafe steering arms the shared countdown, rejects natively with the exact message and confirms only on reject", async t => {
  const f = fixture(t)
  const request = make("a")
  await f.ask(request)
  assert.deepEqual(f.issues("a"), [])
  assert.equal(f.view("a")?.autoApproval?.status, "countdown")
  assert.equal(f.view("a")?.autoDecision, "reject")
  assert.equal(f.view("a")?.steering, steered.steering)
  assert.equal(f.view("a")?.steerable, true, "notifications stay silent while a rejection can still run")
  const work = f.controller.approveNow("a", true)
  await settle()
  assert.deepEqual(f.writes, [{ kind: "reject", id: "a", message }])
  assert.deepEqual(f.pendingAtWrite, [true], "dispatch installs the ticket before the observer microtask")
  assert.deepEqual(f.reservations, ["a"])
  assert.ok(f.chains.pending("root"))
  assert.deepEqual(f.facts.map(fact => fact.type), ["dispatched"])
  assert.equal(f.facts[0]?.message, message, "the dispatched fact carries the exact native message")
  assert.equal(f.view("a")?.autoApproval?.status, "allowing")
  f.reply(request, "reject")
  await work
  await settle()
  assert.deepEqual(f.facts.map(fact => [fact.type, fact.decision, fact.steering]),
    [["dispatched", "reject", steered.steering], ["confirmed", "reject", steered.steering], ["settled", "reject", steered.steering]])
  await f.ask(make("next"), retry())
  assert.deepEqual(f.issues("next").map(issue => issue.ref), [firstRef])
  assert.deepEqual(f.view("next")?.assessment, steered)
  assert.doesNotMatch(JSON.stringify([f.controller.views, f.lifecycle]), /"chain"|R-7BF014|private-(prompt|digest|claim)/)
})

test("a failed ledger preparation cannot suppress attention after the issue selection goes stale", async t => {
  const f = fixture(t, { checkpoint: { manual: new Map([["manual", "preparation-failed"]]) } })
  await f.ask(make("manual"))
  assert.equal(f.view("manual")?.autoApproval?.status, "failed")
  f.chains.invalidate()
  f.controller.refreshApprovalEligibility()
  f.manual("manual")
  assert.deepEqual(f.writes, [])
})

test("expedited rejections spend the same follow-up allowance even when accounting observers throw", async t => {
  const f = fixture(t, { brokenObservers: true })
  await f.reject(make("initial"), steered, false)
  await f.reject(make("retry"), retry(), false)
  assert.deepEqual(f.writes.map(write => write.message), [message, message])
  assert.equal(f.facts.filter(fact => fact.type === "confirmed").length, 2)
  assert.ok(f.facts.every(fact => !fact.automatic))
  for (const decision of ["once", "always"]) {
    const other = make(decision)
    await f.ask(other, { ...safe, chain: { kind: "none" } })
    f.reply(other, decision)
    f.terminal(other)
  }
  await f.ask(make("over"), retry())
  f.manual("over")
  assert.deepEqual(f.issues("over")[0]?.recent.map(item => item.outcome), ["rejected"])
  await f.controller.approveNow("over")
  assert.deepEqual(f.reservations, ["initial", "retry"])
  await f.ask(make("child", "child"))
  assert.deepEqual(f.issues("child"), [])
  assert.equal(f.view("child")?.autoDecision, "reject")
  f.reply(make("over"), "reject")
  await f.reject(make("independent"), independent)
  assert.match(f.writes.at(-1)!.message!, /Correction reference: R-39AC02\./)
  await f.ask(make("other-retry"), retry(secondRef))
  assert.equal(f.view("other-retry")?.autoDecision, "reject")
})

for (const choice of ["empty", "new", "retry"] as const) test(`a stale queued ${choice} selection returns to manual attention`, async t => {
  const f = fixture(t, { cap: 2 })
  if (choice !== "empty") await f.reject(make("initial"))
  const first = make("first")
  await f.ask(first, choice === "empty" ? steered : retry())
  await f.ask(make("waiting"), choice === "empty" ? steered : choice === "new" ? independent : retry())
  assert.equal(f.view("waiting")?.steerable, true)
  assert.equal(f.view("waiting")?.autoApproval, undefined)
  const work = f.controller.approveNow(first.id, true)
  await settle()
  f.reply(first, "reject")
  await work
  await settle()
  f.manual("waiting")
  for (let i = 0; i < 3; i++) f.controller.refreshApprovalEligibility()
  f.manual("waiting")
  await f.controller.approveNow("waiting")
  await f.advance(60_000)
  assert.equal(f.evaluations.filter(id => id === "waiting").length, 1)
  assert.equal(f.writes.at(-1)?.id, "first")
  assert.ok(!f.reservations.includes("waiting"))
})

test("a queued retry of an independent issue still arms after the previous head's dispatch settles", async t => {
  const f = fixture(t)
  await f.reject(make("initial"))
  await f.reject(make("independent"), independent)
  await f.ask(make("first"), retry())
  await f.ask(make("waiting"), retry(secondRef))
  const work = f.controller.approveNow("first", true)
  await settle()
  f.reply(make("first"), "reject")
  await work
  await settle()
  f.controller.refreshApprovalEligibility()
  assert.equal(f.view("waiting")?.steerable, true)
  assert.deepEqual(f.view("waiting")?.autoApproval, { status: "countdown", seconds: 15 })
})

for (const stage of ["verification", "preparation"] as const) test(`a successful correction during ${stage} invalidates the proposed retry before reserve`, async t => {
  const f = fixture(t)
  await f.reject(make("initial"))
  const correction = make("correction")
  await f.ask(correction, fix())
  f.reply(correction, "always")
  await f.ask(make("obsolete"), retry())
  assert.equal(f.view("obsolete")?.autoDecision, "reject")
  const hold = f.hold(stage)
  const work = f.controller.approveNow("obsolete")
  await settle()
  assert.ok(hold.started())
  f.terminal(correction)
  hold.release()
  await work
  f.controller.refreshApprovalEligibility()
  f.manual("obsolete")
  assert.deepEqual(f.reservations, ["initial"])
  assert.equal(f.writes.length, 1)
  assert.deepEqual(f.evaluations, ["initial", "correction", "obsolete"])
})

test("policy replacement carries only manual decisions in the checkpoint and recomputes limits from shared spend", async t => {
  const first = fixture(t)
  await first.reject(make("initial"))
  await first.reject(make("retry"), retry())
  await first.ask(make("cancelled"), independent)
  assert.ok(first.controller.cancelAutoApproval("cancelled"))
  const checkpoint = first.controller.checkpoint()
  assert.deepEqual(Object.keys(checkpoint), ["manual"])
  assert.equal(checkpoint.manual.get("cancelled"), "cancelled")
  const chains = first.chains
  chains.invalidate()
  await first.controller.dispose()
  const next = fixture(t, { chains, checkpoint })
  await next.ask(make("cancelled"), independent)
  assert.equal(next.view("cancelled")?.autoApproval?.status, "cancelled")
  next.reply(make("cancelled"), "reject")
  await next.ask(make("waiting"), retry())
  next.manual("waiting")
  const oldReview = next.view("waiting")?.review
  const latest = next.controller.checkpoint()
  chains.invalidate()
  await next.controller.dispose()
  const raised = fixture(t, { chains, checkpoint: latest, cap: 2 })
  await raised.ask(make("waiting"), retry())
  assert.notEqual(raised.view("waiting")?.review, oldReview)
  assert.equal(raised.issues("waiting")[0]?.ref, firstRef)
  assert.equal(raised.issues("waiting")[0]?.recent.length, 1)
  assert.deepEqual(raised.view("waiting")?.autoApproval, { status: "countdown", seconds: 15 })
})

test("steering requires a complete Unsafe verdict, transport, policy and an attached review with prompt ownership", async t => {
  for (const [name, options, result] of [
    ["no steering", {}, { safe: false, reason: "r", desc: "d" }],
    ["disabled", { steering: false }, steered],
    ["no reject transport", { reject: false }, steered],
    ["no policy", { noPolicy: true }, steered],
    ["no handle", { noHandle: true }, steered],
    ["no delivered prompt", { noPrompt: true }, steered],
    ["safe without autoApprove", {}, safe],
  ] as const) {
    const f = fixture(t, options)
    await f.ask(make("a"), result)
    assert.equal(f.view("a")?.status, "complete", name)
    assert.equal(f.view("a")?.autoApproval, undefined, name)
    assert.equal(f.view("a")?.autoDecision, undefined, name)
    assert.equal(f.view("a")?.steerable, undefined, name)
    await f.controller.approveNow("a", true)
    assert.deepEqual(f.writes, [], name)
  }
  const f = fixture(t, { autoApprove: true, noPolicy: true })
  await f.ask(make("a"), safe)
  assert.equal(f.view("a")?.autoDecision, "once", "ordinary Safe approval is independent of steering")
})

for (const failure of ["eligible", "prepare", "allocation"] as const) test(`a failed ${failure} leaves steering manual without a reservation`, async t => {
  const f = fixture(t, { autoApprove: true })
  if (failure === "allocation") t.mock.method(f.chains, "prepare", () => undefined)
  else if (failure === "eligible") t.mock.method(f.chains, "eligible", () => { throw Error("private-policy-error") })
  else t.mock.method(f.chains, "prepare", () => { throw Error("private-policy-error") })
  await f.ask(make("unsafe"))
  await f.controller.approveNow("unsafe")
  f.controller.refreshApprovalEligibility()
  await f.advance(60_000)
  f.manual("unsafe")
  assert.deepEqual(f.reservations, [])
  assert.deepEqual(f.writes, [])
  assert.doesNotMatch(JSON.stringify(f.controller.views), /private-policy-error/)
  f.reply(make("unsafe"), "reject")
  await f.ask(make("safe"), safe)
  assert.equal(f.view("safe")?.autoDecision, "once")
})

test("a failed reservation consumes no follow-up, a mismatched native answer spends once without confirmation", async t => {
  const f = fixture(t)
  await f.reject(make("initial"))
  f.denied.add("denied")
  await f.ask(make("denied"), retry())
  await f.controller.approveNow("denied", true)
  assert.deepEqual(f.reservations, ["initial", "denied"])
  assert.equal(f.writes.length, 1)
  assert.equal(f.chains.pending("root"), undefined)
  f.reply(make("denied"), "reject")
  await f.ask(make("mismatch"), retry())
  const work = f.controller.approveNow("mismatch", true)
  await settle()
  assert.equal(f.writes.length, 2)
  f.reply(make("mismatch"), "once")
  await work
  await settle()
  f.reply(make("mismatch"), "reject")
  assert.deepEqual(f.facts.filter(fact => fact.request.id === "mismatch").map(fact => [fact.type, fact.result]),
    [["dispatched", undefined], ["settled", "uncertain"]])
  await f.ask(make("over"), retry())
  f.manual("over")
  assert.deepEqual(f.issues("over")[0]?.recent, [])
})

test("zero delay still reserves once and a later review waits for confirmation after the early native event", async t => {
  const f = fixture(t, { delay: 0 })
  const ack = f.hold("acknowledgement")
  await f.ask(make("initial"))
  assert.deepEqual(f.view("initial")?.autoApproval, { status: "countdown", seconds: 0 })
  await f.advance(0)
  assert.ok(ack.started())
  assert.ok(f.chains.pending("root"))
  f.reply(make("initial"), "reject")
  await f.ask(make("next"), retry())
  assert.equal(f.view("next")?.status, "analyzing")
  assert.deepEqual(f.reservations, ["initial"])
  ack.release()
  await settle()
  assert.deepEqual(f.issues("next").map(issue => issue.ref), [firstRef])
  assert.equal(f.view("next")?.autoDecision, "reject")
  f.controller.refreshApprovalEligibility()
  await f.advance(0)
  assert.deepEqual(f.reservations, ["initial", "next"])
  f.reply(make("next"), "reject")
  await settle()
  assert.deepEqual(f.writes.map(write => write.message), [message, message])
})

test("a Safe approval needs confirmation and terminal success before the accepted resolution can close", async t => {
  const f = fixture(t, { autoApprove: true })
  await f.reject(make("initial"))
  const corrected = make("corrected")
  await f.ask(corrected, fix())
  assert.equal(f.view("corrected")?.autoDecision, "once")
  const ack = f.hold("acknowledgement")
  const work = f.controller.approveNow("corrected", true)
  await settle()
  assert.ok(ack.started())
  f.reply(corrected, "once")
  f.terminal(corrected)
  await f.ask(make("before"), { ...steered, chain: { kind: "uncertain" } })
  f.manual("before")
  assert.deepEqual(f.issues("before").map(issue => issue.ref), [firstRef])
  ack.release()
  await work
  await settle()
  f.reply(make("before"), "reject")
  await f.ask(make("after"))
  assert.deepEqual(f.issues("after"), [])
  assert.deepEqual(f.writes.map(write => write.kind), ["reject", "once"])
})

test("Cancel alone leaves an issue open, an external matched override needs exact foreground success", async t => {
  const f = fixture(t)
  await f.reject(make("initial"))
  for (const [id, decision, exit] of [["failed", "once", 1], ["success", "always", 0]] as const) {
    const request = make(id)
    await f.ask(request, retry())
    assert.equal(f.issues(id)[0]?.ref, firstRef)
    assert.ok(f.controller.cancelAutoApproval(id))
    f.reply(request, decision)
    await f.ask(make(`probe-${id}`), { ...safe, chain: { kind: "none" } })
    assert.equal(f.issues(`probe-${id}`)[0]?.ref, firstRef)
    f.reply(make(`probe-${id}`), "reject")
    f.terminal(request, exit)
  }
  await f.ask(make("after"))
  assert.deepEqual(f.issues("after"), [])
  assert.equal(f.writes.length, 1)
})

test("Cancel tombstones an armed rejection and the native session head gates it", async t => {
  const f = fixture(t)
  f.head(() => undefined)
  await f.ask(make("a"))
  assert.equal(f.view("a")?.autoApproval, undefined, "not the native session head: nothing armed")
  f.head(() => "a")
  f.controller.refreshApprovalEligibility()
  assert.equal(f.view("a")?.autoApproval?.status, "countdown")
  f.controller.cancelAutoApproval("a")
  assert.equal(f.view("a")?.autoApproval?.status, "cancelled")
  await f.controller.approveNow("a", true)
  f.controller.refreshApprovalEligibility()
  assert.deepEqual(f.writes, [])
})

test("Cancel during verification discards the prepared retry without spending its allowance", async t => {
  const f = fixture(t)
  await f.reject(make("initial"))
  await f.ask(make("held"), retry())
  const verification = f.hold("verification")
  const work = f.controller.approveNow("held", true)
  await settle()
  assert.ok(verification.started())
  assert.ok(f.controller.cancelAutoApproval("held"))
  verification.release()
  await work
  await settle()
  f.controller.refreshApprovalEligibility()
  assert.equal(f.view("held")?.autoApproval?.status, "cancelled")
  assert.deepEqual(f.reservations, ["initial"])
  f.reply(make("held"), "reject")
  await f.reject(make("fresh"), retry())
  assert.deepEqual(f.writes.map(write => write.message), [message, message])
})

test("Cancel before arming preserves rejection intent and cannot be reversed by restored eligibility", async t => {
  const f = fixture(t)
  f.head(() => undefined)
  await f.ask(make("held"))
  assert.equal(f.view("held")?.steerable, true)
  assert.equal(f.view("held")?.autoDecision, undefined)
  assert.equal(f.view("held")?.autoApproval, undefined)
  f.controller.cancelAutoApproval("held")
  assert.equal(f.view("held")?.autoDecision, "reject")
  assert.equal(automaticCopy(f.view("held")!).cancelled, "Auto-rejection canceled")
  for (const head of [undefined, "held", undefined, "held"]) {
    f.head(() => head)
    f.controller.refreshApprovalEligibility()
    await f.controller.approveNow("held", true)
    assert.equal(f.view("held")?.autoApproval?.status, "cancelled")
  }
  assert.deepEqual(f.writes, [])
  assert.deepEqual(f.facts, [])
})

test("only the fixed suffix supplies the reference and the native message stays on one line", () => {
  assert.equal(steeringFollowUpSentence(firstRef), suffix)
  assert.equal(steeringMessage("Too\n broad", "Please narrow\tit", firstRef),
    `Rejected by opencode-reviewer: Too broad. Please narrow it. ${suffix}`)
  assert.equal(steeringMessage("R-39AC02?", "Try again!", firstRef),
    `Rejected by opencode-reviewer: R-39AC02? Try again! ${suffix}`)
  assert.throws(() => steeringFollowUpSentence("R-7bf014"), /Invalid correction reference/)
})
