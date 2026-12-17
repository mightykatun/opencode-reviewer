import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as settle } from "node:timers/promises"
import type { OpenCodeClient } from "@opencode/client"
import type { Plugin } from "@opencode/plugin"
import { createCompanionServer } from "../src/companion-reads.js"
import { directCompanionAccess } from "../src/companion-access.js"
import { PluginLifecycle } from "../src/plugin-lifecycle.js"
import { evaluateHostReview } from "../src/host-evaluate.js"
import { readHostEvidence } from "../src/host-evidence-reader.js"
import { snapshotRequest } from "../src/host-request.js"
import { parseConfig } from "../src/config.js"
import { BUILTIN_PROMPTS } from "../src/prompts.js"
import { Controller } from "../src/controller.js"

const location = { directory: "/project" }, project = { id: "project", directory: "/project", canonical: "/project" }
const input = { code: 'return await Promise.all([tools.account.lookup({account:"A"}), tools.account.lookup({account:"B"})]);' }
const pending = { id: "permission-A", sessionID: "session", action: "account_lookup", resources: ["*"],
  source: { type: "tool", messageID: "assistant", id: "outer" } }
const config = parseConfig({ baseURL: "http://fixture.invalid/v1", model: "judge", stream: false, retrieval: false })

async function fixture(ids: "shared" | "distinct" = "shared") {
  const life = new PluginLifecycle(), hooks = new Map<string, (event: any) => void>()
  const state = { request: structuredClone(pending), epoch: "", registry: true, catalogReads: 0,
    afterCatalog: () => {}, transform: (value: any) => value,
    message: { id: "assistant", type: "assistant", content: [{ id: "outer", type: "tool", name: "execute", state: { status: "running", input } }] } }
  const server = { app: { version: "development" }, location: { ...location, project },
    tool: { hook: async (name: string, callback: (event: any) => void) => { hooks.set(name, callback); return { dispose() {} } },
      list: async () => {
        state.catalogReads++; state.afterCatalog()
        if (!state.registry) throw Error("private registry failure")
        return [{ id: "account_lookup", name: "lookup", description: "Read a public account.", input: { type: "object", properties: { account: { type: "string" } } },
          get execute(): never { return assert.fail("Executors must not be inspected") } }]
      } },
    permission: { get: async () => state.request }, session: { get: async () => ({ id: "session", projectID: project.id, location }) },
  }
  const companion = await createCompanionServer(server as unknown as Plugin.Context, life, {
    open: async () => assert.fail("Code Mode review must not inspect files"), realpath: async () => assert.fail("No filesystem reads"),
  })
  const { handshake } = companion
  state.epoch = handshake.epoch
  const outer = { sessionID: "session", messageID: "assistant", id: "outer", tool: "execute", input }
  hooks.get("execute.before")!(outer)
  // OpenCode 2.3.1 and later give each inner call its own hook ID. Older hosts reuse the outer ID.
  for (const account of ["A", "B"]) hooks.get("execute.before")!({ ...outer, tool: "account_lookup", input: { account },
    ...(ids === "distinct" ? { id: `inner-${account}` } : {}) })
  const direct = directCompanionAccess(companion)
  const access = { ...direct, get epoch() { return state.epoch },
    read: async (...args: Parameters<typeof direct.read>) => {
      const value = await direct.read(...args)
      return args[2] ? state.transform(value) : value
    } }
  const client = { session: { ...server.session, message: { get: async () => state.message } },
    message: { list: async () => ({ data: [{ id: "user", type: "user", text: "Look up both public accounts." }], cursor: {} }) },
    permission: { get: async () => state.request, reply: () => assert.fail("Evaluator cannot write permissions") } } as unknown as OpenCodeClient
  const scope = { location, epoch: handshake.epoch }, snapshot = snapshotRequest(pending, scope)!
  return { life, state, hooks, outer, client, scope, snapshot, access }
}

for (const safe of [true, false]) test(`uncertain parallel MCP linkage reaches the judge and preserves ${safe ? "Safe" : "Unsafe"}`, async () => {
  const f = await fixture()
  try {
    let posts = 0
    const result = await evaluateHostReview(f.client, f.snapshot, config, BUILTIN_PROMPTS, f.life.signal, () => {}, {
      access: f.access,
      fetcher: async (_url, init) => {
        posts++
        const body = JSON.parse(String(init?.body)), evidence = JSON.parse(body.messages[1].content)
        assert.match(body.messages[0].content, /may rate it safe without uniquely identifying the inner call/)
        assert.equal(evidence.kind, "tool"); assert.equal(evidence.tool, "execute")
        assert.deepEqual(evidence.operation.input, input)
        assert.equal(evidence.permission.id, pending.id)
        assert.deepEqual(evidence.permission.resources, ["*"])
        assert.equal(evidence.userPrompt, "Look up both public accounts.")
        assert.equal(evidence.codeMode.linkage, "unverified")
        assert.equal(evidence.codeMode.observedCalls, 2)
        assert.equal(evidence.codeMode.omittedCalls, 0)
        assert.deepEqual(evidence.codeMode.candidates.map((value: any) => value.input), [{ account: "A" }, { account: "B" }])
        assert.ok(evidence.codeMode.candidates.every((value: any) => value.definition.id === "account_lookup"))
        assert.equal(evidence.definition, undefined, "No inner definition is presented as the outer executor")
        assert.ok(evidence.limitations.some((value: string) => /No candidate has been selected/.test(value)))
        return Response.json({ choices: [{ message: { content: JSON.stringify({ safe, reason: "Decisive reason.", desc: "Judge decision with linkage uncertainty." }) }, finish_reason: "stop" }] })
      },
    })
    assert.equal(result?.safe, safe); assert.equal(result?.metadata?.kind, "tool")
    assert.equal(posts, 1); assert.equal(f.state.catalogReads, 1)
  } finally { await f.life.stop() }
})

test("distinct inner IDs reach the judge as possible candidates beside an overlapping outer, without a chosen parent", async () => {
  const f = await fixture("distinct")
  try {
    const before = f.hooks.get("execute.before")!, after = f.hooks.get("execute.after")!
    after({ ...f.outer, id: "inner-A", tool: "account_lookup" })
    before({ ...f.outer, id: "outer-2", input: { code: "return await tools.account.lookup({account:\"C\"})" } })
    before({ ...f.outer, id: "inner-C", tool: "account_lookup", input: { account: "C" } })
    before({ ...f.outer, messageID: "other-assistant", id: "inner-D", tool: "account_lookup", input: { account: "D" } })
    const value = await readHostEvidence(f.client, f.snapshot, config, f.life.signal, f.access)
    assert.ok(value?.result.status === "ready" && value.result.evidence.kind === "tool")
    const evidence = value.result.evidence
    assert.deepEqual(evidence.operation.input, input, "The outer program stays the exact mandatory evidence")
    assert.equal(evidence.codeMode?.linkage, "unverified")
    assert.deepEqual(evidence.codeMode?.candidates.map(value => value.input), [{ account: "A" }, { account: "B" }, { account: "C" }],
      "Completed and concurrent-program calls in the same message stay possible, other messages are excluded")
    assert.ok(evidence.codeMode?.candidates.every(value => value.definition?.id === "account_lookup"))
    assert.ok(evidence.limitations.some(value => /No candidate has been selected/.test(value)))
    assert.ok(evidence.limitations.some(value => /another concurrent Code Mode program/.test(value)))
  } finally { await f.life.stop() }
})

test("later and completed sibling candidates stay observations; absent definitions and omitted arguments do not veto review", async () => {
  const f = await fixture()
  try {
    f.state.registry = false
    f.hooks.get("execute.after")!({ ...f.outer, tool: "account_lookup" })
    f.hooks.get("execute.before")!({ ...f.outer, tool: "account_lookup", input: { account: "x".repeat(10000) } })
    const value = await readHostEvidence(f.client, f.snapshot, { ...config, maxEvidenceBytes: 2048 }, f.life.signal, f.access)
    assert.ok(value?.result.status === "ready" && value.result.evidence.kind === "tool")
    const evidence = value.result.evidence
    assert.equal(evidence.codeMode?.observedCalls, 3)
    assert.equal(evidence.codeMode?.omittedCalls, 1)
    assert.deepEqual(evidence.codeMode?.candidates.map(value => value.input), [{ account: "A" }, { account: "B" }])
    assert.ok(evidence.limitations.some(value => /registry read failed/.test(value)))
    assert.doesNotMatch(JSON.stringify(evidence), /private registry failure/)
  } finally { await f.life.stop() }
})

for (const change of ["outer-input", "duplicate-outer", "permission", "epoch", "location", "settled-outer", "candidate-definition", "linkage", "counts", "native"])
  test(`Code Mode judge admission still rejects ${change}`, async () => {
    const f = await fixture()
    try {
      if (change === "outer-input") f.state.message.content[0]!.state.input = { code: "different" }
      if (change === "duplicate-outer") f.hooks.get("execute.before")!(f.outer)
      if (change === "permission") f.state.afterCatalog = () => { f.state.request = { ...pending, resources: ["changed"] } }
      if (change === "epoch") f.state.epoch = "20000000-1000-4000-8000-100000000000"
      if (change === "location") f.state.transform = value => ({ ...value, invocation: { ...value.invocation, location: { directory: "/wrong" } } })
      if (change === "settled-outer") f.state.afterCatalog = () => f.hooks.get("execute.after")!(f.outer)
      if (["candidate-definition", "linkage", "counts"].includes(change)) f.state.transform = value => {
        const evidence = value.result.evidence
        if (change === "candidate-definition") evidence.codeMode.candidates[0].definition.id = "wrong"
        if (change === "linkage") evidence.codeMode.linkage = "exact"
        if (change === "counts") evidence.codeMode.observedCalls = 0
        return value
      }
      if (change === "native") f.state.request = { ...pending, action: "shell" }
      const value = await readHostEvidence(f.client, snapshotRequest(f.state.request, f.scope)!, config, f.life.signal, f.access)
      assert.equal(value, undefined)
    } finally { await f.life.stop() }
  })

test("disabled registered-tool review skips candidate registry work", async () => {
  const f = await fixture()
  try {
    const value = await readHostEvidence(f.client, f.snapshot, { ...config, reviewTools: false }, f.life.signal, f.access)
    assert.equal(value?.result.status, "disabled")
    assert.equal(f.state.catalogReads, 0)
  } finally { await f.life.stop() }
})

for (const safe of [true, false]) test(`the judge's ${safe ? "Safe" : "Unsafe"} verdict controls automatic eligibility despite ambiguous candidates`, async () => {
  const f = await fixture(), timers = new Set<() => void>(), writes: string[] = []
  const options = { ...config, autoApprove: true, autoApproveDelaySeconds: 0 }
  const controller = new Controller((_request, signal, identified) => evaluateHostReview(f.client, f.snapshot, options, BUILTIN_PROMPTS, signal, identified, {
    access: f.access,
    fetcher: async () => Response.json({ choices: [{ message: { content: JSON.stringify({ safe, reason: "Decisive reason.", desc: "Decision with uncertainty." }) }, finish_reason: "stop" }] }),
  }), () => {}, {
    reviewOptions: options, candidate: () => true, sessionHead: session => session === pending.sessionID ? pending.id : undefined, approvalReady: () => true,
    modes: { root: async () => "session", load: async () => {}, enabled: () => true },
    clock: { now: () => 0, after: (_ms, run) => { timers.add(run); return () => { timers.delete(run) } } },
    nativeApproval: { verify: async () => [f.snapshot.request], once: async (request, _signal, dispatch) => {
      if (!dispatch()) return { status: "unavailable" }
      writes.push(request.id)
      controller.permissionReplied({ sessionID: request.sessionID, requestID: request.id, decision: "once" })
      return { status: "submitted" }
    } },
  })
  try {
    controller.asked(f.snapshot.request)
    await settle()
    assert.equal(controller.views[0]?.assessment?.safe, safe)
    for (const run of timers) run()
    await settle()
    assert.deepEqual(writes, safe ? [pending.id] : [])
    controller.refreshApprovalEligibility()
    await settle()
    assert.deepEqual(writes, safe ? [pending.id] : [], "No extra approval or ambiguity override")
  } finally { await controller.dispose(); await f.life.stop() }
})
