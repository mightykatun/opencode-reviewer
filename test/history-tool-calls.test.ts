import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { HistorySQL, type HistoryTotals, type HistorySelection } from "../src/history-schema.js"
import { encodeEvent, type HistoryEvent, type HistoryReview, type RetrievalCallTool } from "../src/history-records.js"
import { HistoryCoordinator } from "../src/history-coordinator.js"
import { historyMetadata } from "../src/history-layout.js"
import { hostStatisticsMessage } from "../src/host-statistics-view.js"
import { review } from "../src/reviewer.js"
import { parseConfig } from "../src/config.js"
import { shellEvidence } from "./review-fixtures.js"

const context: HistoryReview = { root: "root", session: "child", permission: "permission", review: "review",
  category: "bash", configuredModel: "model", provider: "https://example.com/v1" }
const tool = (call: string, c = context, kind?: RetrievalCallTool): HistoryEvent =>
  ({ type: "toolDispatched", context: c, at: 100, call, ...(kind ? { tool: kind } : {}) })
function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "history-tool-calls-")), file = path.join(dir, "history.sqlite")
  const db = new DatabaseSync(file), sql = new HistorySQL(db), clients = [sql]
  t.after(() => { clients.forEach(client => client.close()); rmSync(dir, { recursive: true, force: true }) })
  let sequence = 0
  return { db, sql, apply: (e: HistoryEvent) => sql.apply("writer", ++sequence, encodeEvent(e)),
    open: () => { const client = new HistorySQL(new DatabaseSync(file)); clients.push(client); return client } }
}
const totals = (sql: HistorySQL, c = context) => sql.query({ type: "totals", conversation: { root: c.root } }) as HistoryTotals

test("tool-call accounting commits both scopes atomically, deduplicates across writers and survives reopening and deletion", t => {
  const f = fixture(t), second = f.open()
  const usage: HistoryEvent = { type: "attemptFinalized", context, at: 100, attempt: "request", usage: { input: 19, output: 3, cost: 0.125 } }
  f.apply(usage); f.apply(tool("one"))
  const before = totals(f.sql)
  assert.equal(before.totals.activity.toolCalls, 1)
  assert.throws(() => second.apply("second", 1, encodeEvent(tool("two")), () => { throw Error("rollback") }), /rollback/)
  assert.deepEqual(totals(f.sql), before)
  assert.equal(f.db.prepare("SELECT count(*) n FROM retrieval_calls").get()!.n, 1)
  second.apply("second", 1, encodeEvent(tool("two")))
  second.apply("second", 1, encodeEvent(tool("two"))) // Lost acknowledgement replay.
  f.apply(tool("two")) // Duplicate fact through another writer.
  assert.equal(totals(f.sql).totals.activity.toolCalls, 2)
  const other = { ...context, root: "another", session: "another", permission: "other", review: "other" }
  f.apply(tool("one", other))
  const reopened = f.open(), result = totals(reopened)
  assert.equal(result.totals.activity.toolCalls, 3)
  assert.equal(result.conversation!.totals.activity.toolCalls, 2)
  assert.equal(totals(reopened, other).conversation!.totals.activity.toolCalls, 1)
  assert.deepEqual([result.totals.input, result.totals.output, result.totals.cost, result.totals.activity.reviews], [19, 3, 0.125, 0])
  f.apply({ type: "sessionDeleted", context: { root: context.root, session: context.session }, at: 200 })
  const after = totals(f.sql)
  f.apply(tool("one")); f.apply(tool("two")); f.apply(usage)
  assert.deepEqual(totals(f.open()), after, "detail deletion and replay cannot reduce or duplicate recorded totals")
  assert.equal(f.db.prepare("SELECT count(*) n FROM retrieval_calls").get()!.n, 3, "session invalidation cannot delete persisted calls")
})

test("retrieval calls retain their nullable kind without counting replays", t => {
  const f = fixture(t)
  f.apply(tool("unknown"))
  for (const kind of ["grep", "ask_context"] as const) {
    f.apply(tool(kind, context, kind))
    f.apply(tool(kind, context, kind))
  }
  assert.equal(totals(f.open()).totals.activity.toolCalls, 3)
  assert.deepEqual(f.db.prepare("SELECT tool FROM retrieval_calls ORDER BY tool").all().map(row => row.tool), [null, "ask_context", "grep"])
  for (const invalid of ["finish", "bash", "", null, 1]) assert.throws(() => encodeEvent({ ...tool("x"), tool: invalid } as any))
})

test("real retrieval, report resolution and interrupted work feed history and identical statistics fields", async t => {
  const f = fixture(t), config = parseConfig({ baseURL: context.provider, model: context.configuredModel })
  const coordinator = new HistoryCoordinator({
    admit(event) { f.apply(event); return true }, query: async query => f.sql.query(query), onCommit: () => () => {},
  }, async () => context.root, () => 100)
  t.after(() => coordinator.dispose())
  const request = { id: context.permission, sessionID: context.session, action: "shell", resources: ["pwd"] }
  const observation = coordinator.observation(request, "shell", config, { review: context.review, root: context.root })
  let posts = 0
  const fetcher: typeof fetch = async () => {
    posts++
    const toolCall = (name: string, args: unknown) => ({ id: name, type: "function", function: { name, arguments: JSON.stringify(args) } })
    return Response.json({ usage: { prompt_tokens: 10, completion_tokens: 2 }, choices: [{ finish_reason: posts < 3 ? "tool_calls" : "stop",
      message: posts === 1 ? { tool_calls: [toolCall("read", { path: "missing" }), toolCall("list", { path: "." })] }
        : posts === 2 ? { tool_calls: [toolCall("finish", { items: [] })] } : { content: '{"safe":false,"reason":"Decisive reason.","desc":"Missing context."}' } }] })
  }
  const result = await review(shellEvidence(), config, new AbortController().signal, { fetcher, observation,
    retrieval: { async execute(call) { return { tool: call.tool, status: "error", reason: "ENOENT" } } } })
  assert.equal(result.toolCalls, 2)
  assert.deepEqual(f.db.prepare("SELECT tool FROM retrieval_calls ORDER BY tool").all().map(row => row.tool), ["list", "read"],
    "dispatched kinds are recorded beside the count")
  coordinator.lifecycle({ type: "accepted", request, root: context.root, review: context.review, result,
    completedAt: 100, timing: { fullReportMs: 20, ratingMs: 20 } })
  coordinator.reply({ requestID: request.id, sessionID: request.sessionID, reply: "reject" })
  const saved = f.sql.query({ type: "history", root: context.root }) as HistorySelection
  assert.equal(saved.record!.payload.toolCalls, 2)
  assert.deepEqual(historyMetadata(saved.record!).split("\n").slice(0, 2), ["tokens: 30 in 6 out", "tool calls: 2"])
  const both = totals(f.sql)
  assert.deepEqual(both.totals, both.conversation!.totals)
  const state = { open: true, view: "lifetime" as const, unavailable: false, ancestry: "ready" as const,
    totals: both.totals, conversation: both.conversation }
  assert.equal(hostStatisticsMessage(state), hostStatisticsMessage({ ...state, view: "conversation" }))
  assert.match(hostStatisticsMessage(state), /Input tokens +30\n  Output tokens +6\n  Retrieval tool calls +2\n  Model retries +0\n  Total cost/)
  const abort = new AbortController(), interrupted = { review: "interrupted", root: context.root }
  posts = 0
  await assert.rejects(review(shellEvidence(), config, abort.signal, { fetcher,
    observation: coordinator.observation(request, "shell", config, interrupted),
    retrieval: { async execute() { abort.abort(Error("cancelled")); throw abort.signal.reason } } }), /cancelled/)
  assert.equal(totals(f.open()).totals.activity.toolCalls, 3, "interrupted work persists independently of saved reports")
  assert.equal((f.sql.query({ type: "history", root: context.root }) as HistorySelection).total, 1)
  assert.equal(totals(f.sql).totals.activity.retries, 0, "tool calls and normal retrieval turns are not retries")
})
