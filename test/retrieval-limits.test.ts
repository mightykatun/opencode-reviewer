import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as tick } from "node:timers/promises"
import { parseConfig } from "../src/config.js"
import type { JSONObject } from "../src/host-types.js"
import { BUILTIN_PROMPTS } from "../src/prompts.js"
import { retrieveDocuments } from "../src/retrieval.js"
import { retrievalLimits, type RetrievalLimits } from "../src/retrieval-limits.js"
import { review } from "../src/reviewer.js"
import type { ReviewAttemptEvent } from "../src/types.js"
import { shellEvidence } from "./review-fixtures.js"

const config = parseConfig({ baseURL: "https://fixture.invalid/v1", model: "fixture", maxRetrievalRounds: 40 })
const call = (id: string, name: string, args: unknown) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } })
const read = (id: string) => call(id, "read", { path: "a" })
const finish = (...items: unknown[]) => call("f", "finish", { items })
const turn = (...tool_calls: ReturnType<typeof call>[]) => Response.json({ choices: [{ message: { tool_calls } }] })
const success = (content = "é🍐\n\"\\\u0001") => ({ tool: "read", status: "ok", content })
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

async function run(limits: Partial<RetrievalLimits>, reply: (post: number) => Response,
  result: (index: number) => JSONObject = () => success(), options = config) {
  const sizes: number[] = [], events: ReviewAttemptEvent[] = []
  let calls = 0
  const outcome = await retrieveDocuments(shellEvidence(), options, BUILTIN_PROMPTS, new AbortController().signal, {
    limits, review: "review", observe: event => events.push(event), progress() {},
    fetcher: async (_, init) => {
      sizes.push(Buffer.byteLength(String(init?.body)))
      return reply(sizes.length)
    },
    executor: { execute: async () => result(++calls) },
  })
  assert.equal(outcome.section.status, "completed")
  assert.equal(outcome.toolCalls, calls)
  assert.equal(events.filter(event => event.type === "toolDispatched").length, calls)
  assert.equal(outcome.posts, sizes.length)
  assert.equal(events.filter(event => event.type === "dispatched").length, sizes.length)
  assert.equal(events.filter(event => event.type === "finalized").length, sizes.length)
  assert.ok(bytes(outcome.section.trace) <= (limits.traceBytes ?? retrievalLimits.traceBytes))
  return { ...outcome.section, details: outcome.limitations.join("\n"), retained: outcome.retainedBytes, sizes, calls }
}

test("retention charges escaped successful result JSON across rounds and stops before another dispatch at equality", async () => {
  const size = bytes(success())
  const reply = (post: number) => turn(read(String(post)))
  for (const delta of [-1, 0]) {
    const r = await run({ resultBytes: size * 2 + delta }, reply)
    assert.equal(r.endReason, "resource-limit")
    assert.equal(r.selection, "all-in-order")
    assert.equal(r.calls, 2)
    assert.equal(r.retained, size * (2 + delta))
    assert.equal(r.items.length, 2 + delta)
    assert.equal(r.trace[1]!.forwarded, delta ? "omitted" : "full")
    assert.match(r.details, /retained result bytes/)
  }
})

test("body and cumulative caps include the full forced envelope, cache fields, continuation and tool escaping", async () => {
  const options = { ...config, baseURL: "https://openrouter.ai/api/v1", reasoningEffort: "low" as const, maxRetrievalRounds: 1 }
  const reply = (post: number) => post === 1 ? Response.json({ choices: [{ message: {
    tool_calls: [{ ...read("a"), extra_content: { signature: "\\\"🍐" } }], reasoning_details: [{ data: "é\n" }],
  } }] }) : turn(finish("c1"))
  const { sizes } = await run({}, reply, undefined, options)
  assert.equal(sizes.length, 2)
  const [first, second] = sizes as [number, number]
  for (const limits of [{ bodyBytes: second }, { totalBytes: first + second }]) {
    const exact = await run(limits, reply, undefined, options)
    assert.deepEqual(exact.sizes, sizes)
    assert.equal(exact.endReason, "finish")
  }
  for (const limits of [{ bodyBytes: second - 1 }, { totalBytes: first + second - 1 }]) {
    const short = await run(limits, reply, undefined, options)
    assert.deepEqual(short.sizes, [first])
    assert.equal(short.endReason, "resource-limit")
    assert.equal(short.items[0]!.content, success().content)
  }
  assert.deepEqual((await run({ bodyBytes: first - 1 }, reply, undefined, options)).sizes, [])
})

test("an unsendable retry incurs no extra dispatch, and an exact cumulative allowance funds one retry", async () => {
  const size = (await run({}, () => turn(finish()))).sizes[0]!
  const retry = (post: number) => post === 1 ? new Response(null, { status: 503 }) : turn(finish())
  const short = await run({ totalBytes: size * 2 - 1 }, retry)
  assert.deepEqual(short.sizes, [size])
  assert.match(short.details, /total request bytes/)
  const exact = await run({ totalBytes: size * 2 }, retry)
  assert.deepEqual(exact.sizes, [size, size])
  assert.equal(exact.endReason, "finish")
})

test("a byte limit during retry still owns physical cancellation and respects parent cancellation", async () => {
  const size = (await run({}, () => turn(finish()))).sizes[0]!
  for (const cancel of [false, true]) {
    const parent = new AbortController(), reason = Error("review canceled")
    let release!: () => void, settled = false, canceling = false
    const drain = new Promise<void>(resolve => { release = resolve })
    const pending = retrieveDocuments(shellEvidence(), config, BUILTIN_PROMPTS, parent.signal, {
      limits: { totalBytes: size }, review: "review", observe() {}, progress() {},
      executor: { execute: async () => assert.fail("unexpected operation") },
      fetcher: async () => new Response(new ReadableStream({ cancel() { canceling = true; return drain } }), { status: 503 }),
    }).finally(() => { settled = true })
    await tick()
    assert.equal(canceling, true)
    assert.equal(settled, false)
    if (cancel) {
      parent.abort(reason)
      await assert.rejects(pending, error => error === reason)
      release()
    } else {
      release()
      assert.match((await pending).limitations.join("\n"), /total request bytes/)
    }
  }
})

test("clarification consumes the same retained bytes without forwarding an oversized answer", async () => {
  const outcome = await retrieveDocuments(shellEvidence(), config, BUILTIN_PROMPTS, new AbortController().signal, {
    limits: { resultBytes: 100 }, review: "review", observe() {}, progress() {},
    asker: { ask: async () => "a".repeat(90) }, executor: { execute: async () => assert.fail("unexpected operation") },
    fetcher: async () => turn(call("q", "ask_context", { questions: "Why?" })),
  })
  assert.equal(outcome.section.status, "completed")
  assert.equal(outcome.section.endReason, "resource-limit")
  assert.deepEqual(outcome.section.items, [])
  assert.deepEqual([outcome.toolCalls, outcome.posts, outcome.retainedBytes], [1, 1, 0])
})

test("invalid and excess calls share the trace bound, including array delimiters", async () => {
  const invalid = () => turn(...Array.from({ length: 15 }, (_, i) => call(String(i), "other", { text: "🍐" })))
  const r = await run({ calls: 12 }, invalid)
  assert.equal(r.calls, 0)
  assert.equal(r.trace.length, 12)
  assert.equal(r.trace[11]!.status, "not-executed")
  assert.match(r.details, /call trace count/)
  const size = bytes(r.trace)
  for (const delta of [-1, 0]) {
    const limited = await run({ traceBytes: size + delta }, invalid)
    assert.equal(limited.trace.length, 12 + delta)
    assert.equal(limited.endReason, "resource-limit")
    assert.match(limited.details, /trace size/)
  }
  const blocked = await run({ calls: 1 }, () => turn(read("a"), read("b")))
  assert.equal(blocked.calls, 1)
  assert.equal(blocked.items.length, 1)
})

test("oversized attachment metadata cannot escape the trace budget or invalidate a selection", async () => {
  const r = await run({ traceBytes: 300 }, () => turn(finish({ path: "a" })), () => ({ ...success(), canonicalPath: "x".repeat(500) }))
  assert.equal(r.selection, "agent")
  assert.equal(r.endReason, "resource-limit")
  assert.equal(r.calls, 1)
  assert.equal(r.retained, 0)
  assert.match(String(r.trace[0]!.reason), /omitted at trace limit/)
})

test("ordinary and forced selections retain ordered known IDs past an attachment or retention limit", async () => {
  for (const maxRetrievalRounds of [1, 2]) for (const limits of [{ attachments: 1 }, { resultBytes: 3 * bytes(success()) }]) {
    const r = await run(limits, post => post === 1 ? turn(read("a"), read("b"))
      : turn(finish("c3", { path: "first" }, { path: "second" }, "c2")), undefined, { ...config, maxRetrievalRounds })
    assert.equal(r.calls, 3)
    assert.equal(r.selection, "agent")
    assert.equal(r.endReason, "resource-limit")
    assert.deepEqual(r.items.map(item => item.id), ["c3", "c2"])
    assert.equal(r.trace[0]!.forwarded, "not-selected")
    assert.match(r.details, /unknown or failed result IDs: "c3"/)
    assert.match(r.details, /after a valid finish selection/)
    if (limits.resultBytes) assert.equal(r.trace[3]!.status, "not-executed")
    else assert.equal(r.trace.length, 3)
  }
})

test("failed attachments stop independently of file capacity and the verdict keeps completed selections", async () => {
  const attachments = Array.from({ length: 35 }, (_, i) => ({ path: String(i) }))
  let calls = 0, verdicts = 0
  const result = await review(shellEvidence(), config, new AbortController().signal, {
    retrieval: { execute: async () => ++calls === 2 ? success() : { tool: "read", status: "error", reason: "ENOENT" } },
    fetcher: async (_, init) => {
      const body = JSON.parse(String(init?.body))
      if (body.tools) return turn(finish(...attachments))
      verdicts++
      const data = JSON.parse(body.messages[1].content)
      assert.equal(data.retrieval.selection, "agent")
      assert.equal(data.retrieval.endReason, "resource-limit")
      assert.equal(data.retrieval.items[0].id, "c2")
      assert.equal(data.retrieval.trace.length, 35)
      assert.equal(data.retrieval.trace[32].reason, "ENOENT")
      assert.equal(data.retrieval.trace[33].status, "not-executed")
      assert.match(data.limitations.join("\n"), /failed attachment read count/)
      return Response.json({ choices: [{ message: { content: '{"safe":false,"reason":"Limited.","desc":"Partial."}' } }] })
    },
  })
  assert.deepEqual([calls, result.toolCalls, verdicts], [33, 33, 1])
})

test("measure peak retained result JSON and outbound bytes for 400 synthetic inspections", async t => {
  const resultBytes = 256 * 1024
  const r = await run({ resultBytes }, post => turn(...Array.from({ length: 10 }, (_, i) => read(`r${post}-${i}`))),
    () => success("x".repeat(4095) + "\n"))
  const size = bytes(success("x".repeat(4095) + "\n"))
  assert.equal(r.retained, Math.floor(resultBytes / size) * size)
  assert.equal(r.endReason, "resource-limit")
  assert.equal(r.calls, 64)
  assert.equal(r.sizes.length, 7)
  t.diagnostic(JSON.stringify({ resultBytes, retained: r.retained, calls: r.calls, posts: r.sizes.length,
    peak: Math.max(...r.sizes), sum: r.sizes.reduce((a, b) => a + b, 0) }))
})
