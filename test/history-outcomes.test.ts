import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { HistorySQL, type HistorySelection, type HistoryTotals } from "../src/history-schema.js"
import { encodeEvent, reviewID, type HistoryEvent, type HistoryOutcome, type HistoryReview } from "../src/history-records.js"

const context: HistoryReview = { root: "root", session: "child", permission: "permission", review: "review",
  category: "bash", configuredModel: "fixture", provider: "https://example.com/v1" }
const resolved = (outcome: HistoryOutcome, c = context): HistoryEvent => ({ type: "permissionResolved", context: c,
  at: 2, outcome, payload: { safe: false, completedAt: 1, desc: "Resolved report" } })
const deleted = (): HistoryEvent => ({ type: "sessionDeleted", at: 4,
  context: { root: context.root, session: context.session } })

function fixture(t: TestContext) {
  const directory = mkdtempSync(path.join(tmpdir(), "history-outcomes-")), file = path.join(directory, "history.sqlite")
  const db = new DatabaseSync(file), sql = new HistorySQL(db), clients = [sql]
  t.after(() => { clients.forEach(client => client.close()); rmSync(directory, { recursive: true, force: true }) })
  let sequence = 0
  const totals = (client = sql, c = context) => client.query({ type: "totals", conversation: { root: c.root } }) as HistoryTotals
  return { db, sql, totals, apply: (event: HistoryEvent) => sql.apply("writer", ++sequence, encodeEvent(event)),
    reopen() {
      const connection = new DatabaseSync(file)
      try { const next = new HistorySQL(connection); clients.push(next); return next }
      catch (error) { connection.close(); throw error }
    } }
}
function outcomes(result: HistoryTotals) {
  const pick = (activity: HistoryTotals["totals"]["activity"]) => [activity.manuallyApproved, activity.rejected]
  return { lifetime: pick(result.totals.activity), conversation: pick(result.conversation!.totals.activity) }
}

test("permission outcomes deduplicate across reports, writers and restart while retaining scoped totals through deletion", t => {
  const f = fixture(t), rejected = { ...context, permission: "rejected", review: "rejected" }
  f.apply(resolved("manual"))
  f.apply(resolved("manual", { ...context, review: "second-review" }))
  f.apply(resolved("rejected", rejected))
  const second = f.reopen()
  second.apply("second", 1, encodeEvent(resolved("manual")))
  second.apply("second", 2, encodeEvent(resolved("rejected", rejected)))
  // A separate approval confirmation proves the same permission, not another approval.
  f.apply({ type: "approvalConfirmed", context, at: 3, approval: "confirmation", automatic: false })
  assert.deepEqual(outcomes(f.totals(second)), { lifetime: [1, 1], conversation: [1, 1] })
  const other = { ...context, root: "other", session: "other", permission: "other", review: "other" }
  f.apply(resolved("manual", other))
  assert.deepEqual(outcomes(f.totals(second)), { lifetime: [2, 1], conversation: [1, 1] })
  assert.deepEqual(outcomes(f.totals(second, other)), { lifetime: [2, 1], conversation: [1, 0] })
  const before = f.totals(second)
  f.apply(deleted())
  f.apply(resolved("manual")); f.apply(resolved("rejected", rejected))
  assert.deepEqual(f.totals(f.reopen()), before)
})

test("unattributed approval and cancellation never count as manual, and late confirmation reconciles both scopes", t => {
  const f = fixture(t)
  f.apply(resolved("approved"))
  f.apply(resolved("cancelled"))
  f.apply({ type: "approvalDispatched", context, at: 3, approval: "write", automatic: true })
  f.apply({ type: "approvalSettled", context, at: 4, approval: "write", result: "uncertain" })
  assert.deepEqual(outcomes(f.totals()), { lifetime: [0, 0], conversation: [0, 0] })
  f.apply({ type: "approvalConfirmed", context, at: 5, approval: "write", automatic: true })
  assert.deepEqual(outcomes(f.totals()), { lifetime: [0, 0], conversation: [0, 0] })
  assert.equal(f.totals().totals.activity.autoApproved, 1)
  const late = { ...context, permission: "late", review: "late" }
  f.apply(resolved("manual", late))
  assert.deepEqual(outcomes(f.totals()), { lifetime: [1, 0], conversation: [1, 0] })
  f.apply({ type: "approvalConfirmed", context: late, at: 6, approval: "late-write", automatic: true })
  f.apply(resolved("manual", late))
  assert.deepEqual(outcomes(f.totals(f.reopen())), { lifetime: [0, 0], conversation: [0, 0] })
  assert.equal(f.totals().totals.activity.autoApproved, 2)
})

test("late native rejection is counted once, rollback is atomic, and contradictory outcomes lose attribution", t => {
  const f = fixture(t)
  f.apply(resolved("cancelled"))
  const event: HistoryEvent = { type: "permissionOutcome", context, at: 3, outcome: "rejected" }
  const before = f.totals()
  assert.throws(() => f.sql.apply("rollback", 1, encodeEvent(event), () => { throw new Error("rollback") }))
  assert.deepEqual(f.totals(), before)
  f.sql.apply("rollback", 1, encodeEvent(event))
  assert.equal(f.totals().revision, before.revision + 1)
  f.apply(event)
  assert.equal(f.totals().revision, before.revision + 1, "duplicate outcomes cannot advance aggregate revision")
  assert.deepEqual(outcomes(f.totals()), { lifetime: [0, 1], conversation: [0, 1] })
  f.apply(resolved("manual"))
  assert.deepEqual(outcomes(f.totals()), { lifetime: [0, 0], conversation: [0, 0] })
  assert.equal(f.totals().totals.activity.since, null)
  f.apply(event)
  assert.deepEqual(outcomes(f.totals()), { lifetime: [0, 0], conversation: [0, 0] })
})

test("manual confirmation before a report is counted once when the final report arrives", t => {
  const f = fixture(t)
  f.apply({ type: "approvalConfirmed", context, at: 1, approval: "write", automatic: false })
  assert.deepEqual(outcomes(f.totals()), { lifetime: [1, 0], conversation: [1, 0] })
  f.apply(resolved("approved"))
  f.apply({ type: "approvalConfirmed", context, at: 1, approval: "write", automatic: false })
  assert.deepEqual(outcomes(f.totals()), { lifetime: [1, 0], conversation: [1, 0] })
})

test("supersession, attribution and privacy cleanup commit together across a warm reader and writer replay", t => {
  const f = fixture(t), writer = f.reopen()
  const read = () => f.sql.query({ type: "history", root: context.root }) as HistorySelection
  const privacy = () => Number(f.db.prepare("SELECT generation FROM history_privacy").get()!.generation)
  const first = { type: "permissionResolved", context, at: 2, outcome: "approved", reason: "First reason",
    payload: { safe: true, completedAt: 1, desc: "First report" } } as const
  f.apply(first)
  const before = read(), generation = privacy()
  const later = { ...context, review: "later" }
  const event = encodeEvent({ ...first, context: later, outcome: "manual", reason: "Later reason",
    payload: { safe: true, completedAt: 3, desc: "Later report" }, at: 4 })
  assert.throws(() => writer.apply("replacement", 1, event, () => { throw Error("rollback") }), /rollback/)
  assert.deepEqual(read(), before)
  assert.equal(privacy(), generation)
  assert.deepEqual(outcomes(f.totals()), { lifetime: [0, 0], conversation: [0, 0] })
  assert.equal(writer.apply("replacement", 1, event).replay, false)
  assert.equal(f.sql.apply("replacement", 1, event).replay, true)
  assert.ok(privacy() > generation)
  const after = read()
  assert.equal(after.total, 1)
  assert.equal(after.entry, reviewID(later))
  assert.equal(after.record?.reason, "Later reason")
  assert.equal(after.record?.payload.desc, "Later report")
  assert.equal(after.record?.outcome, "manual")
  assert.equal(f.db.prepare("SELECT reason FROM reviews WHERE id=?").get(reviewID(context))!.reason, null)
  assert.equal(f.db.prepare("SELECT id FROM payloads WHERE id=?").get(reviewID(context)), undefined)
  assert.deepEqual(outcomes(f.totals()), { lifetime: [1, 0], conversation: [1, 0] })
})
