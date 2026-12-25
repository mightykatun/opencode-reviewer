import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { setImmediate as settle } from "node:timers/promises"
import type { HostRequest } from "../src/host-types.js"
import { Controller, displayText, type ApprovalClock } from "../src/controller.js"
import type { ReviewResult, VerdictPreview, VerdictProgress, VerdictResult } from "../src/types.js"
import { StreamingAssessment } from "../src/streaming-assessment.js"
import { SteeringChains, type ChainInput } from "../src/steering-chains.js"
import { steeringMessage } from "../src/steering.js"
import { SessionModes } from "../src/session-mode.js"
import { SessionAncestry } from "../src/session-ancestry.js"

const request: HostRequest = { id: "a", sessionID: "root", action: "shell", resources: ["fixture"] }
const final: ReviewResult = { safe: true, desc: "Final report" }
class Clock implements ApprovalClock {
  nowMs = 0
  jobs = new Set<{ due: number; callback: () => void }>()
  now() { return this.nowMs }
  after(ms: number, callback: () => void) {
    const job = { due: this.nowMs + ms, callback }
    this.jobs.add(job)
    return () => { this.jobs.delete(job) }
  }
  dequeue(ms: number) {
    this.nowMs += ms
    const jobs = [...this.jobs].filter((job) => job.due <= this.nowMs)
    for (const job of jobs) this.jobs.delete(job)
    return jobs.map((job) => job.callback)
  }
  jump(ms: number) { for (const run of this.dequeue(ms)) run() }
}

async function fixture(options: { stream?: boolean; identify?: boolean; modes?: SessionModes } = {}) {
  const clock = new Clock()
  const workers: { progress: (progress: VerdictProgress) => void; identify: () => void; signal: AbortSignal;
    finish: (value: VerdictResult | null) => void; fail: (error: Error) => void }[] = []
  let publications = 0, writes = 0, reads = 0
  const controller = new Controller((_, signal, identify, progress) => new Promise((finish, fail) => {
    workers.push({ progress, identify, signal, finish, fail })
    if (options.identify !== false) identify()
  }), () => { publications++ }, { candidate: () => true, approvalReady: () => true, sessionHead: session => session === request.sessionID ? request.id : undefined,
  reviewOptions: { reviewBash: true, reviewEdits: true, autoApprove: true, stream: options.stream ?? true }, nativeApproval: {
    verify: async () => { reads++; return [request] }, once: async (_request, _signal, dispatch) => {
      if (!dispatch()) return { status: "unavailable" }; writes++
      controller.permissionReplied({ sessionID: request.sessionID, requestID: request.id, decision: "once" })
      return { status: "submitted" }
    },
  }, clock, modes: options.modes })
  controller.asked(request)
  await settle()
  const view = () => controller.views[0]
  return { controller, clock, workers, view, counts: () => ({ publications, reads, writes }),
    dispose: async () => { const disposal = controller.dispose(); for (const worker of workers) worker.finish(null); await disposal } }
}

test("rating is immediate, text is latest-only at 40ms, and previews never arm approval", async () => {
  const f = await fixture()
  const worker = f.workers[0]!
  worker.progress({ attempt: 0, phase: "evaluating" })
  worker.progress({ attempt: 0, phase: "streaming", preview: { safe: true, desc: "first" } })
  assert.equal(f.view()?.progress?.preview?.safe, true)
  assert.equal(f.view()?.progress?.preview?.desc, undefined)
  assert.equal(f.view()?.assessment, undefined)
  f.controller.refreshApprovalEligibility()
  await f.controller.approveNow("a")
  assert.equal(f.view()?.autoApproval, undefined)
  const before = f.counts().publications
  for (let i = 0; i < 100; i++) worker.progress({ attempt: 0, phase: "streaming", preview: { safe: true, desc: `chunk ${i}` } })
  assert.equal(f.clock.jobs.size, 1)
  assert.equal(f.counts().publications, before)
  f.clock.jump(39)
  assert.equal(f.view()?.progress?.preview?.desc, undefined)
  f.clock.jump(1)
  assert.equal(f.view()?.progress?.preview?.desc, "chunk 99")
  assert.equal(f.counts().publications, before + 1)
  f.clock.jump(60_000)
  assert.deepEqual({ reads: f.counts().reads, writes: f.counts().writes }, { reads: 0, writes: 0 })
  await f.dispose()
})

test("retry clears provisional fields immediately and defeats dequeued old chunks and old attempts", async () => {
  const f = await fixture()
  const progress = f.workers[0]!.progress
  progress({ attempt: 0, phase: "evaluating" })
  progress({ attempt: 0, phase: "streaming", preview: { safe: true, desc: "old" } })
  const queued = f.clock.dequeue(40)
  progress({ attempt: 1, phase: "retrying" })
  assert.deepEqual(f.view()?.progress, { attempt: 1, phase: "retrying" })
  const before = f.counts().publications
  queued[0]!()
  progress({ attempt: 0, phase: "streaming", preview: { safe: true, desc: "late old" } })
  progress({ attempt: 0, phase: "evaluating" })
  assert.equal(f.counts().publications, before)
  progress({ attempt: 1, phase: "streaming", preview: { safe: false, desc: "new" } })
  assert.equal(f.view()?.progress?.preview?.safe, false)
  assert.equal(f.view()?.progress?.preview?.desc, undefined)
  f.clock.jump(40)
  assert.equal(f.view()?.progress?.preview?.desc, "new")
  progress({ attempt: 1, phase: "retrying" })
  assert.equal(f.view()?.progress?.preview?.desc, "new", "duplicate start cannot erase current chunks")
  await f.dispose()
})

test("validated completion flushes full final text without waiting for preview timer or allowing late progress", async () => {
  const f = await fixture()
  const worker = f.workers[0]!
  worker.progress({ attempt: 0, phase: "evaluating" })
  worker.progress({ attempt: 0, phase: "streaming", preview: { safe: true, desc: "pending" } })
  const queued = f.clock.dequeue(40)
  worker.finish(final)
  await settle()
  assert.equal(f.view()?.assessment, final)
  assert.equal(f.view()?.progress, undefined)
  assert.deepEqual(f.view()?.autoApproval, { status: "countdown", seconds: 15 })
  const before = f.counts().publications
  queued[0]!()
  worker.progress({ attempt: 1, phase: "retrying" })
  assert.equal(f.counts().publications, before)
  f.controller.refreshApprovalEligibility()
  assert.deepEqual(f.view()?.autoApproval, { status: "countdown", seconds: 15 })
  f.clock.jump(15_199)
  assert.equal(f.counts().writes, 0)
  f.clock.jump(1)
  await settle()
  assert.equal(f.counts().writes, 1)
  await f.dispose()
})

test("failed assessment removes preview and queued text without retaining a fabricated rating", async () => {
  const f = await fixture()
  const worker = f.workers[0]!
  worker.progress({ attempt: 0, phase: "evaluating" })
  worker.progress({ attempt: 0, phase: "streaming", preview: final })
  const queued = f.clock.dequeue(40)
  worker.fail(new Error("incomplete stream"))
  await settle()
  queued[0]!()
  assert.equal(f.view()?.status, "unavailable")
  assert.equal(f.view()?.assessment, undefined)
  assert.equal(f.view()?.progress, undefined)
  assert.equal(f.clock.jobs.size, 0)
  await f.dispose()
})

for (const action of ["reply", "delete", "dispose", "disable"] as const) test(`${action} defeats queued text, late progress and completion`, async () => {
  const modes = new SessionModes({ read: async () => true, write: async () => {}, flush: async () => {} }, new SessionAncestry(async (id) => ({ id })))
  const f = await fixture({ modes })
  const worker = f.workers[0]!
  worker.progress({ attempt: 0, phase: "evaluating" })
  worker.progress({ attempt: 0, phase: "streaming", preview: final })
  const queued = f.clock.dequeue(40)
  if (action === "reply") f.controller.replied("a")
  if (action === "delete") f.controller.deleted("root")
  if (action === "dispose") void f.controller.dispose()
  if (action === "disable") { const write = modes.set("root", false); f.controller.modeChanged("root"); await write }
  assert.ok(worker.signal.aborted)
  const before = f.counts().publications
  queued[0]!()
  worker.progress({ attempt: 1, phase: "retrying" })
  worker.progress({ attempt: 1, phase: "streaming", preview: final })
  worker.finish(final)
  await settle()
  assert.equal(f.counts().publications, before)
  assert.equal(f.clock.jobs.size, 0)
  if (action === "disable") assert.deepEqual(f.controller.views, [{ request, status: "suspended" }])
  else assert.deepEqual(f.controller.views, [])
  await f.dispose()
})

test("fresh enabled entry rejects prior entry callbacks even with the same attempt and request ID", async () => {
  const modes = new SessionModes({ read: async () => true, write: async () => {}, flush: async () => {} }, new SessionAncestry(async (id) => ({ id })))
  const f = await fixture({ modes })
  const old = f.workers[0]!
  old.progress({ attempt: 0, phase: "evaluating" })
  old.progress({ attempt: 0, phase: "streaming", preview: final })
  const queued = f.clock.dequeue(40)
  await modes.set("root", false); f.controller.modeChanged("root")
  await modes.set("root", true); f.controller.modeChanged("root")
  f.controller.reconcile([request], f.controller.revision)
  await settle()
  const fresh = f.workers[1]!
  fresh.progress({ attempt: 0, phase: "evaluating" })
  old.progress({ attempt: 1, phase: "retrying" }); old.finish(final); queued[0]!()
  await settle()
  assert.deepEqual(f.view()?.progress, { attempt: 0, phase: "evaluating" })
  assert.equal(f.view()?.assessment, undefined)
  fresh.progress({ attempt: 0, phase: "streaming", preview: { safe: false, desc: "fresh" } })
  f.clock.jump(40)
  assert.equal(f.view()?.progress?.preview?.desc, "fresh")
  await f.dispose()
})

test("root mode is checked again when coalesced text is delivered", async () => {
  const modes = new SessionModes({ read: async () => true, write: async () => {}, flush: async () => {} }, new SessionAncestry(async (id) => ({ id })))
  const f = await fixture({ modes })
  f.workers[0]!.progress({ attempt: 0, phase: "evaluating" })
  f.workers[0]!.progress({ attempt: 0, phase: "streaming", preview: { desc: "queued" } })
  await modes.set("root", false)
  f.clock.jump(40)
  assert.equal(f.view()?.progress?.preview, undefined)
  await f.dispose()
})

test("disabled streaming still reports evaluating/retrying but cannot display previews", async () => {
  const f = await fixture({ stream: false })
  const progress = f.workers[0]!.progress
  progress({ attempt: 0, phase: "evaluating" })
  progress({ attempt: 0, phase: "streaming", preview: final })
  progress({ attempt: 1, phase: "retrying" })
  assert.deepEqual(f.view()?.progress, { attempt: 1, phase: "retrying" })
  assert.equal(f.clock.jobs.size, 0)
  await f.dispose()
})

test("asking is a retrieval phase, and thinking holds only until its attempt's first preview", async () => {
  const f = await fixture()
  const progress = f.workers[0]!.progress
  progress({ attempt: 0, phase: "retrieving" })
  progress({ attempt: 0, phase: "asking" })
  assert.deepEqual(f.view()?.progress, { attempt: 0, phase: "asking" })
  progress({ attempt: 0, phase: "thinking" })
  assert.deepEqual(f.view()?.progress, { attempt: 0, phase: "asking" }, "no verdict attempt has started")
  progress({ attempt: 0, phase: "retrieving" })
  progress({ attempt: 0, phase: "evaluating" })
  progress({ attempt: 0, phase: "asking" })
  assert.deepEqual(f.view()?.progress, { attempt: 0, phase: "evaluating" }, "retrieval phases end with the first attempt")
  progress({ attempt: 0, phase: "thinking" })
  assert.deepEqual(f.view()?.progress, { attempt: 0, phase: "thinking" })
  progress({ attempt: 0, phase: "streaming", preview: { safe: true } })
  progress({ attempt: 0, phase: "thinking" })
  assert.deepEqual(f.view()?.progress, { attempt: 0, phase: "streaming", preview: { safe: true } }, "late reasoning never hides a report")
  progress({ attempt: 1, phase: "retrying" })
  progress({ attempt: 0, phase: "thinking" })
  assert.deepEqual(f.view()?.progress, { attempt: 1, phase: "retrying" }, "an old attempt cannot report thinking")
  progress({ attempt: 1, phase: "thinking" })
  assert.deepEqual(f.view()?.progress, { attempt: 1, phase: "thinking" })
  await f.dispose()
})

test("thinking is ignored when streaming is disabled", async () => {
  const f = await fixture({ stream: false })
  const progress = f.workers[0]!.progress
  progress({ attempt: 0, phase: "evaluating" })
  progress({ attempt: 0, phase: "thinking" })
  assert.deepEqual(f.view()?.progress, { attempt: 0, phase: "evaluating" })
  await f.dispose()
})

test("progress cannot identify a permission or create a newer attempt without its start", async () => {
  const f = await fixture({ identify: false })
  const worker = f.workers[0]!
  worker.progress({ attempt: 0, phase: "evaluating" })
  assert.equal(f.view()?.progress, undefined)
  worker.identify()
  for (const attempt of [-1, NaN, 0.5, 2]) worker.progress({ attempt, phase: "evaluating" })
  worker.progress({ attempt: 0, phase: "streaming", preview: final })
  assert.equal(f.view()?.progress, undefined)
  worker.progress({ attempt: 0, phase: "evaluating" })
  worker.progress({ attempt: 3, phase: "streaming", preview: final })
  assert.deepEqual(f.view()?.progress, { attempt: 0, phase: "evaluating" })
  await f.dispose()
})

test("prefixes are copied, absence clears queued fields, and displayed controls/bidi remain escaped", async () => {
  const f = await fixture()
  const progress = f.workers[0]!.progress
  progress({ attempt: 0, phase: "evaluating" })
  const preview = { safe: true, desc: "`\x1b[2J\u202e`\nnext" }
  progress({ attempt: 0, phase: "streaming", preview })
  preview.desc = "mutated"
  f.clock.jump(40)
  assert.equal(displayText(f.view()!.progress!.preview!.desc!), "`\\u001b[2J\\u202e`\nnext")
  progress({ attempt: 0, phase: "streaming", preview: final })
  const queued = f.clock.dequeue(40)
  progress({ attempt: 0, phase: "streaming" })
  queued[0]!()
  assert.deepEqual(f.view()?.progress, { attempt: 0, phase: "streaming" })
  await f.dispose()
})

const ref = "R-7BF014"
const unsafe = { safe: false, reason: "Too broad.", steering: "Please narrow it.", desc: "Full report." }
const retry = { kind: "retry", ref } as const
const resolution = { kind: "resolve", refs: [ref] } as const
const closed: VerdictPreview = { ...unsafe, desc: "Partial", reasonComplete: true, steeringComplete: true }

async function fastFixture(t: TestContext, options: { empty?: boolean; holdVerification?: boolean } = {}) {
  const clock = new Clock(), labels = ["7BF014", "39AC02"]
  const chains = new SteeringChains(() => labels.shift()!, () => clock.now())
  const input = (id: string, review: string): ChainInput => ({
    sessionID: "root", root: "root", assistantID: `step-${id}`, callID: `call-${id}`, permissionID: id,
    review, prompt: "private-prompt", tool: "shell", digest: `private-digest-${id}`,
    operation: { category: "shell", tool: "shell", input: { command: "echo fixture" } },
    claim: { status: "missing", explanation: "private-claim" },
  })
  if (!options.empty) {
    const prior = input("prior", "prior-review")
    const review = chains.begin(prior)!
    chains.accepted(review.handle, false, undefined, 0)
    const ticket = chains.prepare(review.handle, undefined, 1, "prior-approval", 0, unsafe)!
    assert.ok(ticket.valid())
    ticket.dispatch()
    chains.replied(prior.sessionID, prior.permissionID, "reject")
    ticket.settle(true)
    chains.terminal(prior)?.finish(false)
    assert.equal(ticket.ref, ref)
  }
  const active: HostRequest = { ...request, source: { assistantID: "step-a", id: "call-a" } }
  const writes: { decision: string; message?: string }[] = []
  const accepted: ReviewResult[] = [], published: string[] = []
  let reads = 0, reservations = 0, probes = 0
  let release!: () => void
  const held = new Promise<void>(done => { release = done })
  let finish!: (value: VerdictResult | null) => void, fail!: (error: Error) => void
  const result = new Promise<VerdictResult | null>((yes, no) => { finish = yes; fail = no })
  let progress!: (value: VerdictProgress) => void, current!: ChainInput
  const controller = new Controller<HostRequest>((value, _signal, identify, report, execution) => {
    identify()
    assert.ok(execution?.attachChain)
    current = input(value.id, execution.review)
    const bound = chains.begin(current)
    assert.ok(bound)
    execution.attachChain(bound.handle)
    progress = report
    report({ attempt: 0, phase: "evaluating" })
    return result
  }, views => { published.push(JSON.stringify(views)) }, {
    chains, clock, candidate: () => true, sessionHead: () => active.id, approvalReady: () => true,
    modes: { root: async () => "root", load: async () => {}, enabled: () => true },
    reviewOptions: { reviewBash: true, reviewEdits: true, autoApprove: true, autoRejectSteering: true,
      maxSteeringRejections: 1, fastMode: true, stream: true },
    reserve: () => {
      reservations++
      return true
    },
    onLifecycle: fact => { if (fact.type === "accepted") accepted.push(fact.result) },
    nativeApproval: {
      async verify() {
        reads++
        if (options.holdVerification && reads === 1) await held
        return [active]
      },
      async once(_request, _signal, dispatch) {
        if (!dispatch()) return { status: "unavailable" }
        writes.push({ decision: "once" })
        return { status: "submitted" }
      },
      async reject(_request, _signal, dispatch, message) {
        if (!dispatch()) return { status: "unavailable" }
        writes.push({ decision: "reject", message })
        return { status: "submitted" }
      },
    },
  })
  t.after(async () => {
    release()
    finish(null)
    await controller.dispose()
    chains.dispose()
  })
  controller.asked(active)
  await settle()
  assert.equal(controller.views[0]?.progress?.phase, "evaluating")
  return {
    clock, writes, accepted, progress, finish, fail, release,
    counts: () => ({ reads, reservations }),
    view: () => controller.views[0],
    stream: (preview?: VerdictPreview, attempt = 0) => progress({ attempt, phase: "streaming", preview }),
    reply: (decision: "once" | "reject") => controller.permissionReplied({ sessionID: active.sessionID, requestID: active.id, decision }),
    terminal() {
      const sink = chains.terminal(current)
      assert.ok(sink)
      sink.finish(true, { status: "completed", exit: 0 })
    },
    probe() {
      const id = `probe-${++probes}`
      const context = chains.begin(input(id, `review-${id}`))
      assert.ok(context)
      return { issues: context.snapshot.issues, canRetry: chains.eligible(context.handle, retry, 1) }
    },
    checkPrivacy() {
      const forbidden = /"chain"|"chainComplete"|R-7BF014|R-39AC02|private-(claim|prompt|digest)/
      for (const value of published) assert.doesNotMatch(value, forbidden)
      assert.doesNotMatch(JSON.stringify(accepted), forbidden)
    },
  }
}

test("fast baseline steering needs closed reason and steering, then retains the report until completion", async t => {
  const f = await fastFixture(t, { empty: true })
  f.stream({ safe: false, reason: unsafe.reason, reasonComplete: true, steering: "Please narr" })
  await settle()
  assert.deepEqual(f.writes, [])
  assert.equal(f.view()?.autoApproval, undefined)
  f.stream(closed)
  await settle()
  assert.deepEqual(f.writes, [{ decision: "reject", message: steeringMessage(unsafe.reason, unsafe.steering, ref) }])
  assert.equal(f.view()?.retained, true)
  f.reply("reject")
  await settle()
  assert.equal(f.view()?.autoApproval?.status, "approved")
  assert.equal(f.view()?.autoDecision, "reject")
  f.finish(unsafe)
  await settle()
  assert.equal(f.view(), undefined)
  assert.deepEqual(f.accepted, [unsafe])
  assert.deepEqual(f.probe().issues.map(issue => issue.ref), [ref])
  f.checkPrivacy()
})

test("closing the relationship alone wakes fast steering immediately and failed remaining text cannot erase confirmed feedback", async t => {
  const f = await fastFixture(t)
  const parser = new StreamingAssessment({ steering: true, offered: [ref] })
  parser.push(`{"safe":false,"reason":"Too broad.","steering":"Please narrow it.","chain":"retry:${ref}`)
  f.stream(parser.preview())
  f.clock.jump(40)
  await settle()
  assert.equal(f.view()?.progress?.preview?.steeringComplete, true)
  assert.deepEqual(f.counts(), { reads: 0, reservations: 0 })
  assert.deepEqual(f.writes, [])
  parser.push('"')
  assert.equal(parser.preview()?.chainComplete, true)
  f.stream(parser.preview())
  await settle()
  assert.deepEqual(f.counts(), { reads: 1, reservations: 1 })
  assert.deepEqual(f.writes, [{ decision: "reject", message: steeringMessage(unsafe.reason, unsafe.steering, ref) }])
  assert.equal(f.view()?.steering, unsafe.steering)
  parser.push(',"desc":"Unfinished')
  f.stream(parser.preview())
  f.clock.jump(40)
  assert.equal(f.view()?.progress?.preview?.desc, "Unfinished")
  f.reply("reject")
  await settle()
  assert.equal(f.view()?.autoApproval?.status, "approved")
  f.fail(Error("stream ended"))
  await settle()
  assert.equal(f.view(), undefined)
  assert.deepEqual(f.accepted, [])
  const next = f.probe()
  assert.equal(next.canRetry, false)
  assert.deepEqual(next.issues[0]?.recent.map(item => [item.outcome, item.reason, item.steering]),
    [["rejected", unsafe.reason, unsafe.steering]])
  f.checkPrivacy()
})

for (const clear of ["retry", "clear"] as const) test(`fast ${clear} during verification revokes the old ticket and cannot mix selection and text`, async t => {
  const f = await fastFixture(t, { holdVerification: true })
  const old: VerdictPreview = { ...closed, chain: retry, chainComplete: true }
  f.stream(old)
  await settle()
  assert.deepEqual(f.counts(), { reads: 1, reservations: 0 })
  const queued = f.clock.dequeue(40)
  const attempt = clear === "retry" ? 1 : 0
  if (clear === "retry") f.progress({ attempt, phase: "retrying" })
  else f.stream()
  for (const callback of queued) callback()
  if (clear === "retry") f.stream(old)
  assert.equal(f.view()?.progress?.preview, undefined)
  const replacement = { ...unsafe, reason: "Independent issue.", steering: "Ask first." }
  const preview = { ...closed, ...replacement }
  f.stream(preview, attempt)
  f.release()
  await settle()
  assert.deepEqual(f.counts(), { reads: 1, reservations: 0 })
  assert.deepEqual(f.writes, [])
  const chain = { kind: "new" } as const
  f.stream({ ...preview, chain, chainComplete: true }, attempt)
  await settle()
  assert.deepEqual(f.counts(), { reads: 2, reservations: 1 })
  assert.deepEqual(f.writes, [{ decision: "reject", message: steeringMessage(replacement.reason, replacement.steering, "R-39AC02") }])
  f.reply("reject")
  await settle()
  f.finish({ ...replacement, chain })
  await settle()
  const next = f.probe()
  assert.deepEqual(next.issues.map(issue => issue.ref), [ref, "R-39AC02"])
  assert.equal(next.canRetry, true)
  assert.deepEqual(f.accepted, [replacement])
  f.checkPrivacy()
})

for (const outcome of ["accepted", "failed", "corrected", "changed rating"] as const) {
  test(`fast Safe closure after early tool success requires the dispatching attempt's accepted resolution: ${outcome}`, async t => {
    const f = await fastFixture(t)
    f.stream({ safe: true })
    await settle()
    assert.deepEqual(f.writes, [{ decision: "once" }], "Safe previews remain independent of the relationship")
    f.reply("once")
    await settle()
    f.terminal()
    const corrected = { ...final, reason: "The correction is in scope." }
    f.stream({ safe: true, chain: resolution, chainComplete: true })
    f.clock.jump(40)
    assert.deepEqual(f.probe().issues.map(issue => issue.ref), [ref], "a preview cannot close an issue")
    if (outcome === "failed") f.fail(Error("invalid remainder"))
    else {
      if (outcome === "corrected") f.progress({ attempt: 1, phase: "retrying" })
      f.finish(outcome === "changed rating" ? { ...unsafe, chain: retry } : { ...corrected, chain: resolution })
    }
    await settle()
    assert.deepEqual(f.probe().issues.map(issue => issue.ref), outcome === "accepted" ? [] : [ref])
    assert.equal(f.view(), undefined)
    assert.equal(f.writes.length, 1)
    assert.deepEqual(f.accepted, outcome === "failed" ? [] : [outcome === "changed rating" ? unsafe : corrected])
    f.checkPrivacy()
  })
}
