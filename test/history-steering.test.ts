import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { setImmediate as settle } from "node:timers/promises"
import { DatabaseSync } from "node:sqlite"
import { HistorySQL, type HistorySelection, type HistoryTotals } from "../src/history-schema.js"
import { encodeEvent, type HistoryEvent, type HistoryReview } from "../src/history-records.js"
import { HistoryCoordinator } from "../src/history-coordinator.js"
import { parseConfig } from "../src/config.js"
import { historyOutcome } from "../src/review-lines.js"
import type { HostRequest } from "../src/host-types.js"

const context: HistoryReview = { root: "root", session: "child", permission: "permission", review: "review",
  category: "bash", configuredModel: "model", provider: "https://example.com/v1" }
const accepted = (c = context): HistoryEvent => ({ type: "reviewAccepted", context: c, at: 100,
  accepted: { safe: false, completedAt: 100 } })
const rejection = (c = context, steering = "Please narrow it."): HistoryEvent => ({ type: "rejectionConfirmed", context: c, at: 110, approval: "a", steering })
const resolved = (c = context, reason?: string): HistoryEvent => ({ type: "permissionResolved", context: c, at: 120, outcome: "rejected", ...(reason ? { reason } : {}),
  payload: { safe: false, completedAt: 100, desc: "Removes everything." } })
function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "history-steering-")), file = path.join(dir, "history.sqlite")
  const db = new DatabaseSync(file), sql = new HistorySQL(db), clients = [sql]
  t.after(() => { clients.forEach(client => client.close()); rmSync(dir, { recursive: true, force: true }) })
  let sequence = 0
  return { db, sql, apply: (e: HistoryEvent) => sql.apply("writer", ++sequence, encodeEvent(e)),
    open: () => { const client = new HistorySQL(new DatabaseSync(file)); clients.push(client); return client } }
}
const totals = (sql: HistorySQL, c = context) => sql.query({ type: "totals", conversation: { root: c.root } }) as HistoryTotals
const selection = (sql: HistorySQL) => sql.query({ type: "history", root: context.root }) as HistorySelection

test("reasons and confirmed steering are stored separately from the payload, the payload keeps its shape and the outcome label is Auto rejected", t => {
  const f = fixture(t)
  f.apply(accepted()); f.apply(rejection()); f.apply(resolved(context, "Deletes the whole tree."))
  const record = selection(f.sql).record!
  assert.equal(record.reason, "Deletes the whole tree.")
  assert.equal(record.steering, "Please narrow it.")
  assert.equal(record.outcome, "rejected")
  assert.deepEqual(Object.keys(JSON.parse(String(f.db.prepare("SELECT body FROM payloads").get()!.body))).sort(), ["completedAt", "desc", "safe"])
  assert.deepEqual(Object.keys(JSON.parse(String(f.db.prepare("SELECT accepted FROM reviews").get()!.accepted))).sort(), ["completedAt", "safe"])
  assert.equal(historyOutcome(record.outcome, record.steering), "Auto rejected")
  assert.equal(historyOutcome("rejected"), "Rejected")
  const manual = { ...context, permission: "manual", review: "manual-review" }
  f.apply(accepted(manual)); f.apply(resolved(manual))
  const older = f.sql.query({ type: "history", root: context.root, permission: { session: manual.session, permission: manual.permission } }) as HistorySelection
  assert.equal(older.record!.reason, undefined, "a report without a reason shows desc only")
  assert.equal(older.record!.steering, undefined)
})

test("the automatic rejection ledger counts once per permission in both scopes and never shrinks on deletion", t => {
  const f = fixture(t), second = f.open()
  f.apply(accepted()); f.apply(rejection())
  second.apply("second", 1, encodeEvent(rejection())) // the same fact from another writer
  f.apply(rejection(context, "Please do something else.")) // a repeated confirmation of the same permission
  const other = { ...context, root: "other-root", session: "other", permission: "p2", review: "r2" }
  f.apply(accepted(other)); f.apply(rejection(other))
  const value = totals(f.open())
  assert.equal(value.totals.activity.autoRejected, 2)
  assert.equal(value.conversation!.totals.activity.autoRejected, 1)
  assert.equal(value.totals.activity.rejected, 2, "confirmed fast rejections count even without a completed report")
  assert.equal(totals(f.sql, other).conversation!.totals.activity.autoRejected, 1)
  f.apply({ type: "sessionDeleted", context: { root: context.root, session: context.session }, at: 300 })
  assert.equal(f.db.prepare("SELECT count(*) n FROM auto_rejections").get()!.n, 2, "session invalidation preserves the ledger")
  assert.equal(f.db.prepare("SELECT count(*) n FROM reviews WHERE reason IS NOT NULL").get()!.n, 0)
  assert.equal(totals(f.sql).totals.activity.autoRejected, 2, "deletion never reduces recorded totals")
  f.apply(rejection())
  assert.equal(totals(f.sql).totals.activity.autoRejected, 2, "replay after deletion cannot count again")
})

test("invalid steering events are rejected and valid reasons survive reopening", t => {
  for (const steering of ["", " ", 7, null]) assert.throws(() => encodeEvent({ ...rejection(), steering } as any))
  assert.throws(() => encodeEvent({ ...resolved(), reason: "" } as any))
  const f = fixture(t)
  const reopened = f.open()
  assert.equal(totals(reopened).totals.activity.autoRejected, undefined, "no ledger row reads as zero without changing the shape")
  reopened.apply("reopened", 1, encodeEvent(resolved(context, "Reason.")))
  assert.equal(f.db.prepare("SELECT reason FROM reviews WHERE reason IS NOT NULL").get()!.reason, "Reason.")
})

test("the coordinator saves the reason and records a confirmed steering rejection without approval accounting", t => {
  const f = fixture(t), events: HistoryEvent[] = []
  const coordinator = new HistoryCoordinator({
    admit(event) { events.push(event); f.apply(event); return true }, query: async query => f.sql.query(query), onCommit: () => () => {},
  }, async () => context.root, () => 100)
  t.after(() => coordinator.dispose())
  const request = { id: context.permission, sessionID: context.session, action: "shell", resources: ["rm -rf build"] } as HostRequest
  const config = parseConfig({ baseURL: context.provider, model: context.configuredModel, autoRejectSteering: true })
  coordinator.observation(request, "shell", config, { review: context.review, root: context.root })
  const result = { safe: false, reason: "Deletes too much.", steering: "Please narrow it.", desc: "Removes everything.",
    metadata: { review: context.review, kind: "shell" as const, configuredModel: context.configuredModel, provider: context.provider } }
  coordinator.lifecycle({ type: "accepted", request, root: context.root, review: context.review, result, completedAt: 100, timing: { fullReportMs: 1, ratingMs: 1 } })
  assert.equal(f.db.prepare("SELECT count(*) n FROM reviews WHERE reason IS NOT NULL").get()!.n, 0, "unresolved reasons remain memory-only")
  const fact = { request, automatic: true, approval: "steer-1", review: context.review, decision: "reject" as const, steering: "Please narrow it.",
    message: "Rejected by opencode-reviewer: Deletes too much. Please narrow it. Correction reference: R-ABC123." }
  coordinator.approval({ ...fact, type: "dispatched" })
  coordinator.reply({ requestID: request.id, sessionID: request.sessionID, reply: "reject" })
  coordinator.approval({ ...fact, type: "confirmed" })
  coordinator.approval({ ...fact, type: "settled" })
  assert.deepEqual(events.map(event => event.type), ["reviewAccepted", "permissionResolved", "rejectionConfirmed"])
  assert.equal((events[1] as Extract<HistoryEvent, { type: "permissionResolved" }>).reason, "Deletes too much.")
  const value = totals(f.sql)
  assert.equal(value.totals.activity.autoApproved, 0)
  assert.equal(value.totals.activity.autoRejected, 1)
  assert.equal(value.totals.activity.rejected, 1)
  const record = selection(f.sql).record!
  assert.equal(historyOutcome(record.outcome, record.steering), "Auto rejected")
  assert.doesNotMatch(JSON.stringify([record, events, value]), /R-ABC123|Correction reference|steeringContext/)
  const sibling = { ...request, id: "sibling" }
  coordinator.observation(sibling, "shell", config, { review: "other", root: context.root })
  coordinator.lifecycle({ type: "accepted", request: sibling, root: context.root, review: "other",
    result: { ...result, metadata: { ...result.metadata, review: "other" } }, completedAt: 110, timing: { fullReportMs: 1, ratingMs: 1 } })
  coordinator.reply({ requestID: sibling.id, sessionID: sibling.sessionID, reply: "reject" })
  const fanout = totals(f.sql).totals.activity
  assert.deepEqual([fanout.rejected, fanout.autoRejected], [2, 1])
  assert.equal(selection(f.sql).record?.context.permission, "sibling")
  assert.equal(selection(f.sql).record?.steering, undefined)
})

test("another coordinator recovers a confirmed fast rejection whose remaining report failed", async t => {
  const f = fixture(t), secondSQL = f.open()
  const coordinator = (sql: HistorySQL, writer: string) => {
    let sequence = 0
    const result = new HistoryCoordinator({
      admit(event) { sql.apply(writer, ++sequence, encodeEvent(event)); return true },
      query: async query => sql.query(query), onCommit: () => () => {},
    }, async () => context.root, () => 100)
    t.after(() => result.dispose())
    return result
  }
  const first = coordinator(f.sql, "first"), second = coordinator(secondSQL, "second")
  const request = { id: context.permission, sessionID: context.session, action: "shell", resources: ["rm -rf build"] } as HostRequest
  const config = parseConfig({ baseURL: context.provider, model: context.configuredModel, autoRejectSteering: true, fastMode: true })
  first.observation(request, "shell", config, { review: "first-review", root: context.root })
  const fact = { request, automatic: true, approval: "steer-1", review: "first-review", decision: "reject" as const, steering: "Narrow it." }
  first.approval({ ...fact, type: "dispatched" })
  first.reply({ requestID: request.id, sessionID: request.sessionID, reply: "reject" })
  first.approval({ ...fact, type: "confirmed" })
  first.lifecycle({ type: "removed", request, reason: "resolved" })
  assert.equal(selection(f.sql).record, undefined)
  second.lifecycle({ type: "accepted", request, root: context.root, review: "second-review",
    result: { safe: false, reason: "Broad command.", desc: "Independent completed report.",
      metadata: { review: "second-review", kind: "shell", configuredModel: config.model, provider: config.baseURL } },
    completedAt: 120, timing: { fullReportMs: 10, ratingMs: 10 } })
  second.lifecycle({ type: "removed", request, reason: "resolved" })
  await settle()
  const record = selection(f.sql).record!
  assert.equal(record.outcome, "rejected")
  assert.equal(record.payload.desc, "Independent completed report.")
  assert.equal(record.steering, undefined, "another review's steering is not attributed to this report")
})

test("shared rejection resolution validates exact ownership and conflicts only with proven approvals", t => {
  const f = fixture(t)
  f.apply(rejection())
  const query = () => f.sql.query({ type: "resolution", root: context.root, session: context.session, permission: context.permission })
  assert.deepEqual(query(), { outcome: "rejected", uncertain: false, conflict: false, deleted: false })
  assert.equal((f.sql.query({ type: "resolution", root: context.root, session: context.session, permission: "unknown" }) as any).outcome, undefined)
  f.apply({ type: "approvalDispatched", context, at: 120, approval: "pending", automatic: true })
  assert.deepEqual(query(), { outcome: "rejected", uncertain: true, conflict: false, deleted: false })
  f.apply({ type: "approvalConfirmed", context, at: 130, approval: "pending", automatic: true })
  assert.deepEqual(query(), { outcome: undefined, uncertain: false, conflict: true, deleted: false })
  f.db.exec("UPDATE auto_rejections SET review='missing'")
  assert.throws(query, /Invalid resolution ownership/)
})
