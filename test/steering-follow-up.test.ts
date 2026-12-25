import assert from "node:assert/strict"
import { test } from "node:test"
import type { HostReviewEvidence } from "../src/host-evidence.js"
import type { MessageReader } from "../src/host-message-pages.js"
import type { HostRequest } from "../src/host-types.js"
import { chainLimits, SteeringChains, type ChainAttempt, type ChainSnapshot, type OfferedIssue } from "../src/steering-chains.js"
import { parseSteeringClaim, serializedBytes, type SteeringClaim } from "../src/steering-claim.js"
import { operationSummary, steeringContext } from "../src/steering-follow-up.js"
import { bindTransportOwnership, TransportOwnership } from "../src/transport-ownership.js"

const request: HostRequest = { sessionID: "child", id: "permission", action: "edit", resources: ["config"],
  source: { assistantID: "current", id: "pending" } }
const secret = "private-value"
const ref = "R-7BF014"
const other = "R-39AC02"
const text = (text: string) => ({ type: "text", text })
const tool = (id: string, name = "shell", input: unknown = { command: "inspect" }, status = "completed") =>
  ({ type: "tool", id, name, state: { status, input, content: [text(secret)], error: { message: secret }, metadata: { secret } } })
const pending = tool("pending", "edit", { path: "config", oldString: secret, newString: secret }, "running")
const message = (id: string, ...content: unknown[]) => ({ type: "assistant", id, content, metadata: { secret } })
const current = (...before: unknown[]) => message("current", ...before, pending)
const rejection = (index = 0) => message(`step-${index}`, text(secret), tool(`call-${index}`, "shell", { command: secret }, "error"),
  text(secret), tool("queued", "shell", { command: secret }))
const original: ChainAttempt = { operation: { category: "shell", tool: "shell", input: { command: "remove build", cwd: "/work" } },
  reason: "Too broad.", steering: "Remove only the cache." }
const issue = (ref: string): OfferedIssue => ({ ref, original, recent: [] })
const snapshot = (claim: SteeringClaim = { status: "missing" }, issues = [issue(ref)]): ChainSnapshot => ({
  issues, claim, boundaries: issues.map((_, index) => ({ assistantID: `step-${index}`, callID: `call-${index}` })),
})
const read = (get: (query: unknown, options: { signal: AbortSignal }) => Promise<unknown>): MessageReader =>
  ({ message: { list: get as unknown as MessageReader["message"]["list"] } })
function pages(data: unknown[][], seen: unknown[] = []) {
  return read(async query => {
    const index = seen.length
    seen.push(query)
    return { data: data[index], cursor: index + 1 < data.length ? { next: `page-${index + 1}` } : {} }
  })
}
const project = (reader: MessageReader, offered = snapshot(), signal = new AbortController().signal) =>
  steeringContext(reader, offered, request, signal)
const omitted = { issues: [issue(ref)], claim: { status: "missing" }, recentOutput: [],
  limitations: ["Earlier assistant output was unavailable."] }

test("clipped explanations stay marked on original, retry and investigation records in later verdicts", async () => {
  const chains = new SteeringChains(() => "7BF014")
  const claim = parseSteeringClaim([text(`[${ref}] ${"x".repeat(900)}`), pending], 1)
  assert.equal(claim.explanationOmitted, true)
  const input = (id: string) => ({ sessionID: "child", root: "parent", assistantID: id, callID: id,
    permissionID: id, review: id, prompt: "prompt", tool: "shell", digest: id, operation: original.operation, claim })
  for (const id of ["first", "retry"]) {
    const { handle } = chains.begin(input(id))!
    const ticket = chains.prepare(handle, id === "first" ? undefined : { kind: "retry", ref }, 1, id, 0,
      { reason: "Scope.", steering: "Narrow it." })!
    ticket.dispatch()
    ticket.settle(true)
  }
  const check = chains.begin(input("check"))!
  chains.accepted(check.handle, true, { kind: "investigate", ref }, 0)
  chains.replied("child", "check", "once")
  chains.terminal(input("check"))!.finish(true, { status: "completed", exit: 0 })
  const later = chains.begin(input("later"))!
  const context = await project(pages([[]]), later.snapshot)
  const issue = context.issues[0]!
  assert.equal(issue.recent.length, 2)
  for (const attempt of [issue.original, ...issue.recent]) {
    assert.equal(attempt.explanation, claim.explanation)
    assert.equal(attempt.explanationOmitted, true)
    assert.ok(serializedBytes(attempt) <= chainLimits.entryBytes)
  }
  assert.ok(serializedBytes(context) <= chainLimits.contextBytes)
})

function evidence(kind: HostReviewEvidence["kind"], tool: string, input: unknown, extra: object = {}): HostReviewEvidence {
  return { kind, tool, operation: { input, inputStatus: secret }, permission: { resources: ["/outside"], metadata: { secret } },
    changes: [{ file: "a", patch: secret }], definition: { input: { schema: secret }, description: secret },
    skill: { content: secret }, codeMode: { candidates: [secret] }, userPrompt: secret, ...extra } as unknown as HostReviewEvidence
}

test("summaries keep category-specific scope without previews, bodies, instructions, definitions or candidates", () => {
  const cases: [HostReviewEvidence, unknown][] = [
    [evidence("shell", "shell", { command: "inspect", description: secret }, { command: "inspect", cwd: "/work" }),
      { command: "inspect", cwd: "/work" }],
    [evidence("edit", "edit", { path: "a", oldString: secret, newString: secret, replaceAll: false }), { path: "a", replaceAll: false }],
    [evidence("edit", "write", { path: "a", content: secret }), { path: "a" }],
    [evidence("external-directory", "read", { path: "a" }), { path: "a", directories: ["/outside"] }],
    [evidence("external-directory", "write", { path: "a", content: secret }), { path: "a", directories: ["/outside"] }],
    [evidence("skill", "skill", { id: "check", content: secret }), { id: "check" }],
    [evidence("tool", "registered", { query: "yes" }), { query: "yes" }],
    [evidence("tool", "execute", { code: "return true" }), { code: "return true" }],
  ]
  const patchOperations = [{ operation: "move", path: "a", movePath: "b" }, { operation: "add", path: "c" }]
  for (const kind of ["edit", "external-directory"] as const) {
    cases.push([evidence(kind, "patch", {}, { operation: { input: { patchText: secret },
      patchOperations: patchOperations.map(operation => ({ ...operation, body: secret })) } }),
      { patchOperations, ...(kind === "external-directory" && { directories: ["/outside"] }) }])
  }
  for (const [data, input] of cases) {
    const summary = operationSummary(data)
    assert.deepEqual(summary, { category: data.kind, tool: data.tool, input, ...(data.tool === "execute" && { outerOnly: true }) })
    assert.ok(!JSON.stringify(summary).includes(secret))
  }
})

test("summary inputs are detached and deeply immutable", () => {
  const input = { nested: [{ value: "original", empty: null, enabled: false }] }
  const summary = operationSummary(evidence("tool", "registered", input))
  input.nested[0]!.value = "changed"
  const stored = summary.input as typeof input
  assert.equal(stored.nested[0]!.value, "original")
  for (const item of [summary, stored, stored.nested, stored.nested[0]]) assert.ok(Object.isFrozen(item))
})

test("the exact summary limit includes escaped UTF-8 and omits a whole command one byte over", () => {
  const summarize = (command: string) => operationSummary(evidence("shell", "shell", {}, { command, cwd: "/w" }))
  const prefix = 'echo "é🌏"\\\n'
  const command = prefix + "x".repeat(chainLimits.entryBytes - serializedBytes(summarize(prefix)))
  assert.deepEqual(summarize(command).input, { command, cwd: "/w" })
  assert.equal(serializedBytes(summarize(command)), chainLimits.entryBytes)
  assert.deepEqual(summarize(command + "x").input, { omitted: "Input exceeds the summary limit." })
  const huge = "x".repeat(2 ** 21)
  assert.deepEqual(operationSummary(evidence("external-directory", "shell", { command: huge })).input,
    { omitted: "Input exceeds the summary limit.", directories: ["/outside"] })
  assert.ok(serializedBytes(operationSummary(evidence("tool", huge, { query: huge }))) <= chainLimits.entryBytes)
})

test("one child-session walk covers five issues, keeps chronological output and excludes every original step", async () => {
  const seen: unknown[] = []
  const issues = [ref, other, "R-012345", "R-FEDCBA", "R-000000"].map(issue)
  const line = `[${other},R-FFFFFF,${ref}] I checked the scope.`
  const adjacent = [text("Earlier on the same step.\r\n[R-39"), text(line.slice(5) + "\r\n \t")]
  const claim = parseSteeringClaim([...adjacent, pending], adjacent.length)
  const data = [
    [message("later", text(secret)), message("current", { type: "reasoning", text: secret }, ...adjacent, pending,
      text(secret), tool("later", "shell", { command: secret })), rejection(4)],
    [message("check", tool("read", "read", { path: "config" })), rejection(3), rejection(2)],
    [message("older", text("Inspecting."), { type: "reasoning", text: secret }), rejection(1), rejection(0), message("before", text(secret))],
    [message("must-not-read", text(secret))],
  ]
  const result = await project(pages(data, seen), snapshot(claim, issues))
  assert.deepEqual(result, { issues, claim: { status: "present", refs: [other, "R-FFFFFF", ref], liveRefs: [other, ref],
    explanation: "I checked the scope." }, recentOutput: [
    text("Inspecting."), { type: "tool", tool: "read", input: { path: "config" } }, text("Earlier on the same step."),
  ] })
  assert.deepEqual(seen, [{ sessionID: "child", type: "assistant", order: "desc", limit: 100 },
    { sessionID: "child", type: "assistant", cursor: "page-1", limit: 100 },
    { sessionID: "child", type: "assistant", cursor: "page-2", limit: 100 }])
  assert.ok(!JSON.stringify(result).includes(secret))
})

test("stale, incomplete, plain and clipped claims keep only their preceding text in the excerpt", async () => {
  for (const line of ["[R-ABCDEF] A correction.", `[${ref}]`, "I checked.", `[${ref}] ${"🌏".repeat(400)}`]) {
    const part = text(`I am checking.\n${line}`)
    const claim = parseSteeringClaim([part, pending], 1)
    const result = await project(pages([[current(part), rejection()]]), snapshot(claim))
    assert.deepEqual(result.claim, { ...claim, ...(claim.refs && { liveRefs: line.includes(ref) ? [ref] : [] }) })
    assert.deepEqual(result.recentOutput, [text("I am checking.")])
    assert.ok(serializedBytes(result.claim) <= chainLimits.claimBytes)
  }
})

test("the earlier sibling's hint stays with that sibling across a reasoning barrier", async () => {
  const prior = text(`[${ref}] Earlier sibling.`)
  const result = await project(pages([[current(prior, tool("sibling", "read", { path: "a" }), { type: "reasoning", text: secret }), rejection()]]))
  assert.deepEqual(result.claim, { status: "missing" })
  assert.deepEqual(result.recentOutput, [prior, { type: "tool", tool: "read", input: { path: "a" } }])
})

test("historical calls never read reasoning, metadata, results, edit bodies or error payloads", async () => {
  const fail = () => { throw Error("Read a private field") }
  const edit = tool("edit", "edit", { path: "e", replaceAll: true, oldString: secret, newString: secret })
  for (const name of ["content", "metadata", "error"]) Object.defineProperty(edit.state, name, { get: fail })
  const write = tool("write", "write", Object.defineProperty({ path: "w" }, "content", { get: fail }))
  const patch = tool("patch", "patch", Object.defineProperty({}, "patchText", { get: fail }))
  const history = message("older", Object.defineProperty({ type: "reasoning" }, "text", { get: fail }), edit, write, patch,
    tool("skill", "skill", { id: "id", instructions: secret }), tool("execute", "execute", { code: "return 2" }),
    tool("fragment", "edit", secret, "streaming"))
  const result = await project(pages([[current(), history, rejection()]]))
  assert.deepEqual(result.recentOutput, [
    { type: "tool", tool: "edit", input: { path: "e", replaceAll: true } },
    { type: "tool", tool: "write", input: { path: "w" } },
    { type: "tool", tool: "patch", input: { omitted: "Patch body omitted." } },
    { type: "tool", tool: "skill", input: { id: "id" } },
    { type: "tool", tool: "execute", input: { code: "return 2" }, outerOnly: true },
    { type: "tool", tool: "edit", input: { omitted: "Tool input still streaming." } },
  ])
  assert.ok(!JSON.stringify(result).includes(secret))
})

test("excerpt bytes include array punctuation, preserve the newest Unicode tail and count older drops", async () => {
  const newest = text("newest")
  const end = 'é🌏"\\\0'
  const exact = "x".repeat(chainLimits.excerptBytes - serializedBytes([text(end), newest])) + end
  const result = await project(pages([[current(newest), message("older", text("drop"), text(exact)), rejection()]]))
  assert.equal(serializedBytes(result.recentOutput), chainLimits.excerptBytes)
  assert.deepEqual(result.recentOutput, [text(exact), newest])
  assert.equal(result.omittedOlderItems, 1)
  const over = await project(pages([[current(newest), message("older", text("drop"), text("🌏".repeat(3000) + end)), rejection()]]))
  assert.ok(serializedBytes(over.recentOutput) <= chainLimits.excerptBytes)
  const cut = over.recentOutput[0] as { text: string; truncated: boolean }
  assert.ok(cut.truncated && cut.text.startsWith("🌏") && cut.text.endsWith(end))
  assert.equal(Buffer.from(cut.text).toString("utf8"), cut.text)
  assert.deepEqual(over.recentOutput[1], newest)
  assert.equal(over.omittedOlderItems, 1)
})

test("a huge historical command is omitted whole and item selection has an independent bound", async () => {
  const input = { command: secret + "x".repeat(2 ** 21) }
  const result = await project(pages([[current(), message("older", tool("huge", "shell", input)), rejection()]]))
  assert.deepEqual(result.recentOutput, [{ type: "tool", tool: "shell", input: { omitted: "Input unavailable within the excerpt limit." } }])
  const many = await project(pages([[current(...Array.from({ length: 129 }, () => text("x"))), rejection()]]))
  assert.equal(many.recentOutput.length, 128)
  assert.equal(many.omittedOlderItems, 1)
})

test("every label, original and latest confirmed rejection survives the whole-context byte cap", async () => {
  const attempt = (label: string, outcome?: ChainAttempt["outcome"]): ChainAttempt => ({
    operation: original.operation, reason: `${label} ${"é".repeat(900)}`, steering: `${label} ${"\"\\".repeat(410)}`, outcome,
  })
  const issues = [ref, "R-000001", "R-000002", "R-000003", other].map(ref => ({
    ref, original: attempt("first"), recent: [attempt("retry", "rejected"), attempt("failure", "executionFailed"),
      attempt("investigation", "investigated")], omittedAttempts: 2,
  }))
  const hint = text(`[${other}] ${"🌏".repeat(300)}`)
  const claim = parseSteeringClaim([hint, pending], 1)
  const offered = snapshot(claim, issues)
  const result = await project(pages([[current(hint), message("earlier", text("é".repeat(3000))), rejection()]]), offered)
  assert.ok(serializedBytes(result) <= chainLimits.contextBytes)
  assert.ok(serializedBytes(result.claim) <= chainLimits.claimBytes)
  assert.ok(serializedBytes(result.recentOutput) <= chainLimits.excerptBytes)
  assert.deepEqual(result.issues.map(item => item.ref), issues.map(item => item.ref))
  assert.ok(serializedBytes(result.issues.at(-1)) > serializedBytes(result.issues[0]), "the cited issue receives spare capacity first")
  for (const projected of result.issues) {
    assert.ok(projected.original.reason?.startsWith("first"))
    assert.ok(projected.original.steering?.startsWith("first"))
    assert.equal(projected.recent[0]?.outcome, "rejected")
    assert.ok(projected.recent[0]?.reason?.startsWith("retry"))
    assert.equal(projected.recent.length + projected.omittedAttempts!, 5)
    assert.equal(projected.original.truncated, true)
  }
  assert.ok(!JSON.stringify(result).includes("step-"))
  assert.ok(!JSON.stringify(result).includes("call-"))
})

test("an exact 16 KiB context fits intact and one extra byte compacts detail without losing issues", async () => {
  const issues = [ref, other, "R-ABCDEF", "R-777777"].map(ref => ({ ref, original: { ...original, reason: "" }, recent: [] }))
  const expected = { issues, claim: { status: "missing" as const }, recentOutput: [] }
  const room = chainLimits.contextBytes - serializedBytes(expected)
  for (const [index, entry] of issues.entries()) {
    entry.original.reason = "x".repeat(Math.floor(room / issues.length) + (index === 0 ? room % issues.length : 0))
    assert.ok(serializedBytes(entry.original) <= chainLimits.entryBytes)
  }
  const context = () => project(pages([[current(), rejection()]]), snapshot(expected.claim, issues))
  const exact = await context()
  assert.equal(serializedBytes(exact), chainLimits.contextBytes)
  assert.deepEqual(exact, expected)
  issues.at(-1)!.original.reason += "x"
  assert.equal(serializedBytes(expected), chainLimits.contextBytes + 1)
  const smaller = await context()
  assert.ok(serializedBytes(smaller) <= chainLimits.contextBytes)
  assert.deepEqual(smaller.issues.map(value => value.ref), issues.map(value => value.ref))
  assert.ok(smaller.issues.at(-1)!.original.truncated)
})

test("small history is preserved in order and detached without leaking private state", async () => {
  const nested = { input: { nested: ["initial"] }, tool: "registered", category: "tool" as const }
  const attempt = { operation: nested, explanation: "Checked.", outcome: "investigated" as const }
  const known = { ref, original, recent: [attempt, { ...original, outcome: "rejected" as const },
    { operation: nested, outcome: "approvedWithoutSuccessProof" as const }], omittedAttempts: 9 }
  const issued = { ...known, revision: secret, cap: secret, ordinal: secret,
    original: { ...original, review: secret, operation: { ...original.operation, permission: secret } },
    recent: known.recent.map(item => ({ ...item, controller: secret })) }
  const claim = { status: "missing" as const, internal: secret }
  const offered = { ...snapshot(claim, [issued]), root: secret }
  const result = await project(pages([[current(), rejection()]]), offered)
  assert.deepEqual(result, { issues: [known], claim: { status: "missing" }, recentOutput: [] })
  nested.input.nested[0] = secret
  assert.ok(!JSON.stringify(result).includes(secret))
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.issues[0]!.recent[0]!.operation.input))
})

test("only a verified nearer boundary can rescue a partial walk, and everything before it is dropped", async () => {
  const offered = snapshot({ status: "missing" }, [issue(ref), issue(other)])
  const latest = current(text("visible"))
  const middle = message("older", text(secret))
  const first = [latest, rejection(1), middle]
  for (const reader of [pages([first]), pages([[...first, message("step-0", tool("wrong"))]]), read(async query => {
    if ("cursor" in (query as object)) throw Error("offline")
    return { data: first, cursor: { next: "next" } }
  })]) {
    const result = await project(reader, offered)
    assert.deepEqual(result.recentOutput, [text("visible")])
    assert.match(result.limitations?.join("") ?? "", /nearer verified rejection/)
    assert.ok(!JSON.stringify(result).includes(secret))
  }
  assert.deepEqual(await project(pages([[latest, middle]])), omitted)
})

test("one walk stops at four 100-message pages, at the output cap or at the oldest boundary", async () => {
  const data = Array.from({ length: 5 }, (_, page) => Array.from({ length: 100 }, (_, i) => message(`m-${page}-${i}`)))
  data[0]![0] = current(text("current remark"))
  data[4]![0] = rejection()
  const seen: unknown[] = []
  assert.deepEqual(await project(pages(data, seen)), omitted)
  assert.equal(seen.length, 4)
  data[3]![99] = rejection()
  const reached = await project(pages(data))
  assert.deepEqual(reached.recentOutput, [text("current remark")])
  data[0]![0] = current(text("x".repeat(5000)))
  const stopped: unknown[] = []
  assert.deepEqual(await project(pages(data, stopped)), omitted)
  assert.equal(stopped.length, 1)
  assert.deepEqual(await project(pages([[current(), rejection(), ...data[1]!]])), omitted, "oversized page")
})

test("inconsistent boundaries or malformed calls omit only the excerpt", async () => {
  const bad = [
    [rejection()], [rejection(), current()], [current()], [message("current"), rejection()],
    [current(), message("step-0")], [message("current", pending, pending), rejection()],
    [current(), message("step-0", tool("call-0"), tool("call-0"))],
    [current(), message("step-0", tool("call-0", "write"))],
    [message("current", tool("pending", "edit", {}, "completed")), rejection()],
    [message("current", tool("pending", "edit", "fragment", "streaming")), rejection()],
    [current(), message("step-0", tool("call-0", "shell", {}, "running"))],
    [current(), message("middle", tool("collision"), tool("collision")), rejection()],
    [current(), message("middle", tool("id", "", {})), rejection()],
    [current(), message("middle", tool("id", "read", [])), rejection()],
    [current(), message("middle", tool("id", "read", {}, "bogus")), rejection()],
    [current(), message("middle", { type: "tool", id: "id", name: "read" }), rejection()],
    [current({ type: "text" }), rejection()], [current(), message("middle", null), rejection()],
    [current(), { ...rejection(), type: "user" }], [current(), rejection(), current()],
  ]
  for (const data of bad) assert.deepEqual(await project(pages([data])), omitted)
  const same = { ...snapshot(), boundaries: [{ assistantID: "current", callID: "sibling" }] }
  assert.deepEqual(await project(pages([[current(tool("sibling"))]]), same), omitted)
  const hint = parseSteeringClaim([text(`[${ref}] Bound.`), pending], 1)
  const conflict = await project(pages([[current(text(`[${ref}] Changed.`)), rejection()]]), snapshot(hint))
  assert.deepEqual(conflict, { ...omitted, claim: { ...hint, liveRefs: [ref] } })
})

test("missing or repeated cursors, duplicate messages and transport failures never yield an unverified span", async () => {
  for (const cursor of [undefined, null, [], "bad", { next: "" }, { previous: 3 }]) {
    assert.deepEqual(await project(read(async () => ({ data: [current(), rejection()], cursor }))), omitted)
  }
  let calls = 0
  const repeated = read(async () => ({ data: [calls++ ? rejection() : current()], cursor: { next: "again" } }))
  assert.deepEqual(await project(repeated), omitted)
  assert.equal(calls, 2)
  assert.deepEqual(await project(pages([[current(), message("middle")], [message("middle"), rejection()]])), omitted)
  assert.deepEqual(await project(read(async () => { throw Error(secret) })), omitted)
  assert.deepEqual(await steeringContext(read(async () => assert.fail("unexpected lookup")), snapshot(),
    { ...request, source: undefined }, new AbortController().signal), omitted)
})

test("a parent abort propagates while transport ownership outlives the visible cancellation", async () => {
  const controller = new AbortController(), ownership = new TransportOwnership()
  bindTransportOwnership(controller.signal, ownership)
  let start!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  const reader = read(async (_query, { signal }) => {
    assert.ok(signal instanceof AbortSignal)
    start()
    await held
    return { data: [current(), rejection()], cursor: {} }
  })
  const result = project(reader, snapshot(), controller.signal)
  await started
  controller.abort(Error("cancelled by controller"))
  await assert.rejects(result, /cancelled by controller/)
  let settled = false
  const drained = ownership.settled().then(() => { settled = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  release()
  await drained
  await assert.rejects(project(reader, snapshot(), controller.signal), /cancelled by controller/)
})
