import assert from "node:assert/strict"
import { test } from "node:test"
import { JsonSchema, Schema, SchemaRepresentation } from "effect"
import { readIdentity, reviewerRpc } from "../src/reviewer-protocol.js"
import { empty } from "../src/lifetime.js"

/** OpenCode 2.4.4 packages/core/src/rpc.ts:213-228 uses the default importer and decoder. */
function decoder(schema: JsonSchema.JsonSchema) {
  const document = JsonSchema.fromSchemaDraft2020_12(schema)
  return Schema.decodeUnknownSync(Schema.make<Schema.Codec<unknown>>(SchemaRepresentation.fromJsonSchemaDocument(document).ast))
}

function accepts(method: "snapshot" | "history" | "statistics") {
  const decode = decoder(reviewerRpc.methods[method].output)
  return (value: unknown) => {
    try { decode(value); return true } catch { return false }
  }
}

test("the native default importer compiles every method, error and event schema", () => {
  for (const method of Object.values(reviewerRpc.methods)) {
    decoder(method.input)
    decoder(method.output)
    if ("errors" in method) for (const error of Object.values(method.errors)) decoder(error)
  }
  for (const event of Object.values(reviewerRpc.events)) decoder(event.schema)
  const invalid = { nonce: "x".repeat(36), pid: 1 }
  assert.deepEqual(decoder(reviewerRpc.methods.identity.output)(invalid), invalid)
  assert.equal(readIdentity(invalid), undefined)
})

test("control, instruction, history and sound RPCs retain their closed shapes and limits", () => {
  const { control, instructions, history, sound } = reviewerRpc.methods
  const command = { sessionID: "s", permissionID: "p", attempt: "a", action: "expedite" }
  for (const [schema, valid, invalid] of [
    [control.input, command, { ...command, action: "always" }],
    [control.output, { result: "late" }, { result: "ignored" }],
    [instructions.input, { sessionID: "s", set: "" }, { sessionID: "" }],
    [instructions.output, { root: "s", text: "", limit: 0 }, { root: "s", text: "", limit: -1 }],
    [history.input, { sessionID: "s", permission: { session: "child", permission: "p" } },
      { sessionID: "s", permission: { session: "child" } }],
    [sound.input, { kind: "steered" }, { kind: "steered", format: "ogg" }],
    [sound.output, { data: "YQ==", format: "wav" }, { format: "wav" }],
    [reviewerRpc.events.changed.schema, { revision: 0 }, { revision: 1.5 }],
  ] as const) {
    const decode = decoder(schema)
    assert.deepEqual(decode(valid), valid)
    assert.throws(() => decode(invalid))
  }
  assert.equal(decoder(sound.output)(null), null)
  assert.equal(control.input.additionalProperties, false)
  assert.deepEqual(control.input.required, Object.keys(command))
  assert.deepEqual(instructions.input.properties.set, { type: "string", maxLength: 16 * 1024 * 1024 })
})

test("snapshot RPC validates identity, statuses, report progress and recent decisions", () => {
  const valid = accepts("snapshot")
  const request = { id: "p", sessionID: "s" }
  const progress = { phase: "streaming", attempt: 0, preview: { safe: false, reason: "Partial" } }
  const view = { request, status: "analyzing", progress, review: "r" }
  const row = { head: true, view, attempt: "r" }
  const recent = { sessionID: "s", permissionID: "q", attempt: "a", decision: "once", revision: 1 }
  const snapshot = { nonce: "10000000-1000-4000-8000-100000000000", revision: 2, historyRevision: 1, location: { directory: "/project" },
    hosting: { status: "verified" }, review: { enabled: true }, views: [row], recent: [recent] }
  assert.ok(valid(snapshot))
  for (const change of [
    { nonce: "foreign" }, { revision: Infinity }, { historyRevision: NaN },
    { hosting: { status: "pending" } }, { review: { enabled: false, reason: "unknown" } },
    { automation: { autoApprove: "yes", autoRejectSteering: false, fastMode: false } },
    { recent: [{ ...recent, decision: "always" }] }, { recent: [{ ...recent, attempt: "" }] },
    { recent: [{ ...recent, revision: -1 }] }, { views: [{ ...row, view: { ...view, status: "approved" } }] },
    { views: [{ ...row, view: { ...view, progress: { ...progress, phase: "typo" } } }] },
    { views: [{ ...row, view: { ...view, progress: { ...progress, preview: { safe: 1 } } } }] },
    { views: [{ ...row, view: { ...view, autoApproval: { status: "countdown", seconds: NaN } } }] },
  ]) assert.equal(valid({ ...snapshot, ...change }), false, Object.keys(change).join(","))
})

test("history RPC rejects malformed saved records and accepts empty or unreadable selections", () => {
  const valid = accepts("history")
  const selection = { rank: 1, total: 1, revision: 1 }
  const context = { root: "root", session: "child", permission: "p", review: "r", configuredModel: "model",
    provider: "https://example.test", category: "tool" }
  const payload = { safe: false, desc: "Saved", completedAt: 10, timing: { fullReportMs: 8, ratingMs: 3 }, usage: { cost: 0 } }
  const record = { context, payload, outcome: "rejected", reason: "Reason", steering: "Steering" }
  assert.ok(valid({ rank: 0, total: 0, revision: 0 }))
  assert.ok(valid({ ...selection, unreadable: true }))
  assert.ok(valid({ ...selection, record }))
  for (const change of [
    { payload: { ...payload, desc: null } }, { payload: { ...payload, safe: "false" } },
    { payload: { ...payload, usage: { input: 3 } } }, { payload: { ...payload, usage: { cost: Infinity } } },
    { payload: { ...payload, timing: { fullReportMs: 8 } } }, { context: { ...context, permission: "" } },
    { outcome: "unknown" },
  ]) assert.equal(valid({ ...selection, record: { ...record, ...change } }), false)
})

test("statistics RPC validates both sets of totals and rejects nonfinite costs and durations", () => {
  const valid = accepts("statistics")
  const totals = empty()
  const conversation = { totals, partialHistory: false }
  const statistics = { revision: 0, totals, conversation }
  assert.ok(valid(statistics))
  assert.equal(valid({ ...statistics, totals: { ...totals, cost: Infinity } }), false)
  assert.equal(valid({ ...statistics, totals: { ...totals, activity: { ...totals.activity, meanRatingMs: NaN } } }), false)
  assert.equal(valid({ ...statistics, conversation: { ...conversation, totals: {} } }), false)
})
