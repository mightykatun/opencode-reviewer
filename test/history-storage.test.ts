import assert from "node:assert/strict"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { build } from "esbuild"
import { HistorySQL } from "../src/history-schema.js"
import type { HistorySelection, HistoryTotals, HistoryResolution } from "../src/history-schema.js"
import { encodeEvent, HistoryBusy, HistoryInvalid, entryID, reviewID, rootID, sessionID } from "../src/history-records.js"
import type { HistoryEvent, HistoryOutcome, HistoryPayload, HistoryReview } from "../src/history-records.js"
import { privateDatabase } from "../src/history-storage-worker.js"
import { HistoryWorker } from "../src/history-store.js"
import { StreamingAssessment } from "../src/streaming-assessment.js"
import { displayText } from "../src/controller.js"

const context: HistoryReview = { root: "root", session: "child", permission: "permission", review: "review",
  category: "bash", configuredModel: "configured", provider: "https://openrouter.ai/api/v1" }
const payload: HistoryPayload = { safe: true, completedAt: 100, desc: "Resolved private report", reportedModel: "reported", usage: { cost: 0 } }
const resolve = (c = context, p = payload, outcome: HistoryOutcome = "manual"): HistoryEvent =>
  ({ type: "permissionResolved", context: c, at: 200, outcome, payload: p })

test("YOLO confirmations deduplicate across writers with no report or ordinary outcome", t => {
  const f = fixture(t)
  const event = { type: "yoloConfirmed" as const, at: 101, context: { root: "root", session: "child", permission: "p1" } }
  f.apply(event)
  const second = f.second()
  second.apply("writer2", 1, encodeEvent({ ...event, at: 999 }))
  f.apply({ ...event, at: 202, context: { root: "another", session: "another", permission: "p2" } })
  assert.deepEqual(f.db.prepare("SELECT * FROM yolo_approvals ORDER BY at").all().map(row => ({ ...row })), [
    { entry: entryID({ ...context, permission: "p1" }), root: rootID(context), at: 101 },
    { entry: entryID({ ...context, permission: "p2" }), root: rootID({ root: "another" }), at: 202 },
  ])
  const totals = second.query({ type: "totals", conversation: { root: "root" } }) as HistoryTotals
  assert.equal(totals.totals.activity.yoloApproved, 2)
  assert.equal(totals.conversation!.totals.activity.yoloApproved, 1)
  assert.equal(totals.totals.activity.autoApproved, 0)
  assert.equal(totals.totals.activity.reviews, 0)
  assert.equal(f.history().total, 0)
  for (const table of ["reviews", "payloads", "history", "approvals", "attempts"]) {
    assert.equal(f.db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n, 0)
  }
  assert.throws(() => encodeEvent({ ...event, context }))
})

test("opening a counts-only YOLO store preserves old counts and dates only new permissions", t => {
  const f = fixture(t)
  const event = { type: "yoloConfirmed" as const, at: 101, context: { root: "root", session: "child", permission: "old" } }
  f.apply(event)
  f.db.exec("DROP TABLE yolo_approvals")
  const reopened = f.second()
  reopened.apply("writer2", 1, encodeEvent({ ...event, at: 202 }))
  reopened.apply("writer2", 2, encodeEvent({ ...event, at: 303, context: { ...event.context, permission: "new" } }))
  const totals = reopened.query({ type: "totals", conversation: { root: "root" } }) as HistoryTotals
  assert.equal(totals.totals.activity.yoloApproved, 2)
  assert.equal(totals.conversation!.totals.activity.yoloApproved, 2)
  assert.deepEqual(f.db.prepare("SELECT at FROM yolo_approvals").all().map(row => row.at), [303])
})

test("validated report controls survive resolved storage and remain escaped for display", t => {
  const f = fixture(t), parser = new StreamingAssessment()
  const desc = "Report\u0000with\u001bcontrols\u202e"
  parser.push(JSON.stringify({ safe: true, reason: "Decisive reason.", desc }))
  const assessment = parser.finish()
  f.apply({ type: "reviewAccepted", context, at: 100, accepted: { safe: assessment.safe, completedAt: 100 } })
  assert.equal(f.db.prepare("SELECT count(*) n FROM payloads").get()!.n, 0)
  f.apply(resolve(context, { ...payload, safe: assessment.safe, desc: assessment.desc }))
  assert.equal(f.history().record?.payload.desc, desc)
  assert.equal(displayText(f.history().record!.payload.desc), "Report\\u0000with\\u001bcontrols\\u202e")
})

test("saved indexed order selects next newer after deletion, then nearest older, without jumping newest", t => {
  const f = fixture(t)
  for (let n = 1; n <= 5; n++) f.apply(resolve({ ...context, session: `child-${n}`, permission: `p-${n}`, review: `r-${n}` }, { ...payload, completedAt: n }))
  const query = { type: "history" as const, root: context.root }
  const middle = f.sql.query({ ...query, entry: reviewID({ ...context, review: "r-3" }) }) as HistorySelection
  f.db.prepare("DELETE FROM history WHERE id=?").run(middle.entry!)
  const newer = f.sql.query({ ...query, entry: middle.entry, order: middle.order }) as HistorySelection
  assert.equal(newer.record?.context.permission, "p-4"); assert.equal(newer.rank, 3); assert.equal(newer.total, 4)
  for (const n of [4, 5]) f.db.prepare("DELETE FROM history WHERE id=?").run(reviewID({ ...context, review: `r-${n}` }))
  const older = f.sql.query({ ...query, entry: middle.entry, order: middle.order }) as HistorySelection
  assert.equal(older.record?.context.permission, "p-2")
  assert.throws(() => f.sql.query({ ...query, entry: middle.entry, order: { ...middle.order!, id: "b".repeat(64) } }))
})

test("data-only resolution queries observe independent clients without reading or admitting report bodies", t => {
  const f = fixture(t), second = f.second()
  const query = { type: "resolution" as const, root: context.root, session: context.session, permission: context.permission }
  f.apply({ type: "reviewAccepted", context, at: 100, accepted: { safe: true, completedAt: 100 } })
  assert.deepEqual(second.query(query), { uncertain: false, conflict: false, deleted: false, outcome: undefined })
  assert.throws(() => second.query({ ...query, root: "another-root" }), /ownership/)
  f.apply({ type: "approvalDispatched", context, at: 200, approval: "write", automatic: true })
  assert.equal((second.query(query) as HistoryResolution).uncertain, true)
  f.apply({ type: "approvalConfirmed", context, at: 201, approval: "write", automatic: true })
  assert.equal((second.query(query) as HistoryResolution).outcome, "auto")
  assert.equal(f.db.prepare("SELECT count(*) n FROM payloads").get()!.n, 0)
  f.apply(resolve(context, payload, "rejected"))
  assert.equal((second.query(query) as HistoryResolution).conflict, true)
  assert.equal((second.query(query) as HistoryResolution).outcome, undefined)
})

test("late outcome updates remain strict, data-only and deletion-aware", t => {
  const f = fixture(t)
  f.apply(resolve(context, payload, "cancelled"))
  f.apply({ type: "permissionOutcome", context, at: 300, outcome: "rejected" })
  assert.equal(f.history().record?.outcome, "rejected")
  assert.equal(f.history().record?.payload.desc, payload.desc)
  assert.throws(() => encodeEvent({ type: "permissionOutcome", context, at: 300, outcome: "rejected", payload } as any))
  f.apply({ type: "sessionDeleted", context: { root: context.root, session: context.session }, at: 400 })
  assert.equal(f.db.prepare("SELECT count(*) n FROM sessions").get()!.n, 1)
  const facts = f.sql.query({ type: "resolution", root: context.root, session: context.session, permission: context.permission }) as HistoryResolution
  assert.equal(facts.deleted, false); assert.equal(facts.outcome, "rejected")
})

test("resolution facts reject corrupt attribution rather than authorize cancelled history", t => {
  const f = fixture(t)
  f.apply({ type: "approvalConfirmed", context, at: 200, approval: "write", automatic: true })
  f.db.exec("UPDATE approvals SET automatic=-1")
  assert.throws(() => f.sql.query({ type: "resolution", root: context.root, session: context.session, permission: context.permission }), /ownership/)
})
function fixture(t: any) {
  const directory = mkdtempSync(path.join(tmpdir(), "history-test-"))
  const file = path.join(directory, "private/history-v2.sqlite")
  privateDatabase(file)
  const db = new DatabaseSync(file), sql = new HistorySQL(db)
  const clients = [sql]
  t.after(() => { for (const client of clients) client.close(); rmSync(directory, { recursive: true, force: true }) })
  let sequence = 0
  return { directory, file, db, sql, apply: (e: HistoryEvent) => sql.apply("writer", ++sequence, encodeEvent(e)),
    totals: () => (sql.query({ type: "totals" }) as HistoryTotals).totals,
    history: () => sql.query({ type: "history", root: context.root }) as HistorySelection,
    second: () => { const second = new HistorySQL(new DatabaseSync(file)); clients.push(second); return second } }
}

test("real transactions roll back every effect, detect gaps, and replay a commit without acknowledgement", t => {
  const f = fixture(t), event: HistoryEvent = { type: "reviewAccepted", context, at: 100, accepted: { safe: true, completedAt: 100 } }
  assert.throws(() => f.sql.apply("writer", 1, encodeEvent(event), () => { throw Error("before commit") }))
  assert.equal(f.totals().safe, 0)
  assert.equal(f.db.prepare("SELECT count(*) n FROM reviews").get()!.n, 0)
  assert.throws(() => f.sql.apply("writer", 2, encodeEvent(event)), /gap/)
  f.sql.apply("writer", 1, encodeEvent(event)) // Simulate commit whose acknowledgement was lost.
  const second = f.second()
  assert.deepEqual(second.apply("writer", 1, encodeEvent(event)), { replay: true })
  second.apply("other", 1, encodeEvent(event)) // Duplicate lifecycle identity across writers.
  assert.equal(f.totals().safe, 1)
  assert.equal((second.query({ type: "totals" }) as HistoryTotals).totals.activity.reviews, 1)
  assert.equal((second.query({ type: "totals" }) as HistoryTotals).revision, 1)
  second.apply("other", 2, encodeEvent({ type: "attemptDispatched", context, at: 100, attempt: "initial", retry: "initial" }))
  assert.equal((second.query({ type: "totals" }) as HistoryTotals).revision, 1, "empty contributions do not advance aggregate revision")
})

test("self-contained dropped predecessors never synthesize dispatch, acceptance or usage", t => {
  const f = fixture(t)
  f.apply({ type: "attemptFinalized", context, at: 100, attempt: "one", usage: { input: 4, output: 2 } })
  f.apply(resolve())
  assert.equal(f.totals().requests, 1); assert.equal(f.totals().activity.retries, 0); assert.equal(f.totals().safe, 0)
  assert.equal(f.history().record?.payload.desc, payload.desc)
  assert.equal(f.db.prepare("SELECT dispatched FROM attempts").get()!.dispatched, null)
  assert.equal(f.db.prepare("SELECT accepted FROM reviews").get()!.accepted, null)
  f.apply({ type: "attemptDispatched", context, at: 101, attempt: "two", retry: "transport" })
  f.apply({ type: "attemptFinalized", context, at: 102, attempt: "two" })
  assert.equal(f.totals().requests, 1); assert.equal(f.totals().activity.retries, 1)
})

test("two clients count distinct attempts and accepted reviews; latest Unsafe report retains earlier auto outcome", t => {
  const f = fixture(t), second = f.second(), later = { ...context, review: "review-2" }
  f.apply({ type: "reviewAccepted", context, at: 100, accepted: { safe: true, completedAt: 100, timing: { fullReportMs: 100, ratingMs: 10 } } })
  second.apply("second", 1, encodeEvent({ type: "reviewAccepted", context: later, at: 150, accepted: { safe: false, completedAt: 150, timing: { fullReportMs: 300, ratingMs: 30 } } }))
  f.apply({ type: "attemptFinalized", context, at: 100, attempt: "1", usage: { cost: 0 } })
  second.apply("second", 2, encodeEvent({ type: "attemptFinalized", context: later, at: 150, attempt: "1", usage: { input: 8, output: 3, cost: 0.1 } }))
  f.apply({ type: "approvalConfirmed", context, at: 200, approval: "write", automatic: true })
  second.apply("second", 3, encodeEvent(resolve(later, { ...payload, safe: false, completedAt: 150, desc: "New Unsafe" })))
  f.apply(resolve())
  const h = f.history()
  assert.equal(h.total, 1)
  assert.equal(h.older, undefined)
  assert.equal(h.record?.payload.safe, false); assert.equal(h.record?.outcome, "auto")
  assert.equal(h.record?.approvingReview, reviewID(context)); assert.equal(h.record?.context.configuredModel, "configured")
  assert.equal(h.record?.payload.reportedModel, "reported")
  const totals = f.totals()
  assert.equal(totals.safe, 1); assert.equal(totals.unsafe, 1); assert.equal(totals.requests, 2)
  assert.equal(totals.tokenRequests, 1); assert.equal(totals.priced, 2)
  assert.equal(totals.activity.meanFullReportMs, 200); assert.equal(totals.activity.meanRatingMs, 20)
  assert.equal(totals.activity.autoApproved, 1)
})

test("cross-window dispatch observations never hide proven native approval while attribution is pending", t => {
  const f = fixture(t), second = f.second()
  f.apply(resolve())
  second.apply("second", 1, encodeEvent({ type: "approvalDispatched", context, at: 190, approval: "write", automatic: true }))
  assert.equal(f.history().record?.outcome, "manual")
  f.apply(resolve(context, payload, "cancelled"))
  second.apply("second", 2, encodeEvent({ type: "approvalSettled", context, at: 201, approval: "write", result: "uncertain" }))
  assert.equal(f.history().record?.outcome, "manual"); assert.equal(f.totals().activity.autoApproved, 0)
  second.apply("second", 3, encodeEvent({ type: "approvalConfirmed", context, at: 202, approval: "write", automatic: true }))
  second.apply("second", 4, encodeEvent({ type: "approvalDispatched", context, at: 190, approval: "write", automatic: true }))
  assert.equal(f.history().record?.outcome, "auto")
  assert.equal(f.totals().activity.autoApproved, 1)
})

test("equal completion timestamps cannot resurrect a superseded report on another writer's replay", t => {
  const f = fixture(t), later = { ...context, review: "later" }
  f.apply(resolve())
  f.apply(resolve(later, { ...payload, desc: "Newer candidate" }))
  f.second().apply("another", 1, encodeEvent(resolve()))
  assert.equal(f.history().total, 1)
  assert.equal(f.history().record?.context.review, later.review)
  assert.equal(f.history().record?.payload.desc, "Newer candidate")
})

test("native once keeps the latest review readable through uncertainty and refines attribution without duplicate bodies", t => {
  const f = fixture(t), later = { ...context, review: "later" }
  f.apply(resolve(context, payload, "approved"))
  f.apply(resolve(later, { ...payload, safe: false, completedAt: 150 }, "approved"))
  f.apply({ type: "approvalDispatched", context, at: 200, approval: "write", automatic: true })
  f.apply({ type: "approvalSettled", context, at: 201, approval: "write", result: "uncertain" })
  assert.equal(f.history().total, 1)
  assert.equal(f.history().record?.outcome, "approved")
  assert.equal(f.totals().activity.autoApproved, 0)
  f.apply({ type: "approvalConfirmed", context, at: 202, approval: "write", automatic: true })
  assert.equal(f.history().record?.outcome, "auto")
  assert.equal(f.history().total, 1)
  assert.equal(f.db.prepare("SELECT count(*) n FROM payloads").get()!.n, 1)
  assert.equal(f.totals().activity.autoApproved, 1)
})

test("permission notification lookup selects that permission's newest review, never an unrelated newer entry", t => {
  const f = fixture(t), later = { ...context, review: "later" }
  f.apply(resolve())
  f.apply(resolve(later, { ...payload, safe: false, completedAt: 150 }))
  f.apply(resolve({ ...context, permission: "other", review: "other" }, { ...payload, completedAt: 200 }))
  const query = { type: "history" as const, root: context.root,
    permission: { session: context.session, permission: context.permission } }
  const selected = f.sql.query(query) as HistorySelection
  assert.equal(selected.entry, reviewID(later))
  assert.equal(selected.record?.payload.safe, false)
  assert.equal(selected.rank, 1)
  assert.equal(selected.total, 2)
  const plan = f.db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM history WHERE root=? AND outcome IS NOT NULL
    AND entry=? AND session=? ORDER BY completed DESC,tie DESC,id DESC LIMIT 1`).all(
    rootID(context), entryID(context), sessionID(context))
  assert.match(JSON.stringify(plan), /SEARCH history USING INDEX sqlite_autoindex_history_/)
  assert.doesNotMatch(JSON.stringify(plan), /SCAN history|TEMP B-TREE/)
  assert.equal((f.sql.query({ ...query, permission: { ...query.permission, session: "other" } }) as HistorySelection).record, undefined)
  assert.throws(() => f.sql.query({ ...query, entry: selected.entry }))
})

test("self-contained resolved approval facts survive stale manual/cancelled updates; contradictions stay omitted", t => {
  const f = fixture(t)
  f.apply(resolve(context, payload, "auto"))
  f.apply(resolve({ ...context, review: "new" }, { ...payload, completedAt: 150, safe: false }, "manual"))
  f.apply(resolve(context, payload, "cancelled"))
  assert.equal(f.history().record?.outcome, "auto"); assert.equal(f.history().record?.payload.safe, false)
  assert.equal(f.totals().activity.autoApproved, 0, "resolved payload never invents a dropped accounting contribution")
  f.apply(resolve(context, payload, "rejected"))
  assert.equal(f.history().total, 0, "contradictory known approval/rejection is not guessed")
})

test("completion ordering, stable ties, neighbors and rank use one snapshot; roots are isolated", t => {
  const f = fixture(t)
  const middle = { ...context, permission: "middle", review: "b" }, oldest = { ...context, permission: "old", review: "a" }
  f.apply(resolve(middle)); f.apply(resolve()); f.apply(resolve(oldest, { ...payload, completedAt: 50 }))
  f.apply(resolve({ ...context, root: "other", session: "other", permission: "other", review: "other" }))
  const latest = f.history()
  assert.equal(latest.total, 3); assert.equal(latest.rank, 3); assert.equal(latest.entry, reviewID(context))
  const selected = f.sql.query({ type: "history", root: context.root, entry: latest.entry, direction: "older" }) as HistorySelection
  assert.equal(selected.entry, reviewID(middle)); assert.equal(selected.rank, 2)
  assert.equal(selected.newer, reviewID(context)); assert.equal(selected.older, reviewID(oldest))
})

test("payload corruption retains placeholder, repair is revalidated, invalid index fails whole read", t => {
  const f = fixture(t); f.apply(resolve())
  f.db.prepare("UPDATE payloads SET body=?").run('{"safe":false}')
  const invalid = f.history()
  assert.equal(invalid.unreadable, true); assert.equal(invalid.rank, 1); assert.equal(invalid.total, 1); assert.equal(invalid.record, undefined)
  f.db.prepare("UPDATE payloads SET body=?").run("x".repeat(600000))
  assert.equal(f.history().unreadable, true, "oversized stored payload is bounded before transfer/JSON decoding")
  f.apply(resolve()); assert.equal(f.history().record?.payload.desc, payload.desc)
  f.db.exec("UPDATE history SET completed=-1")
  assert.throws(() => f.history(), /index/)
})

test("pending operations reject text, credentials, unsafe integers and unknown fields; no pending body on disk", t => {
  const f = fixture(t)
  const event: HistoryEvent = { type: "reviewAccepted", context, at: 100, accepted: { safe: true, completedAt: 100 } }
  assert.throws(() => encodeEvent({ ...event, accepted: { ...event.accepted, desc: "SECRET_BODY" } } as any))
  assert.throws(() => encodeEvent({ ...event, context: { ...context, provider: "https://key@example.com" } }))
  assert.throws(() => encodeEvent({ type: "attemptFinalized", context, at: 1, attempt: "1", usage: { input: 2 ** 53, output: 0 } }))
  assert.throws(() => encodeEvent(resolve(context, { ...payload, desc: "x".repeat(65537) })))
  f.apply(event)
  for (const name of readdirSync(path.dirname(f.file))) assert.equal(readFileSync(path.join(path.dirname(f.file), name)).includes(Buffer.from("SECRET_BODY")), false)
  assert.equal(f.db.prepare("SELECT count(*) n FROM payloads").get()!.n, 0)
})

test("private directory/database/WAL protection rejects symlinks, public modes and corrupt stores without resetting", t => {
  const f = fixture(t)
  for (const name of readdirSync(path.dirname(f.file))) assert.equal(statSync(path.join(path.dirname(f.file), name)).mode & 0o077, 0)
  const other = path.join(f.directory, "other"); mkdirSync(other, { mode: 0o700 })
  const file = path.join(other, "history-v2.sqlite"), target = path.join(f.directory, "target")
  writeFileSync(target, "do not change", { mode: 0o600 }); symlinkSync(target, file)
  assert.throws(() => privateDatabase(file)); assert.equal(readFileSync(target, "utf8"), "do not change")
  rmSync(file); writeFileSync(file, "corrupt database", { mode: 0o600 })
  assert.throws(() => { const db = new DatabaseSync(file); try { new HistorySQL(db) } finally { db.close() } })
  assert.equal(readFileSync(file, "utf8"), "corrupt database")
  rmSync(file); writeFileSync(file, "", { mode: 0o644 }); assert.throws(() => privateDatabase(file))
  rmSync(file); privateDatabase(file); symlinkSync(target, file + "-wal"); assert.throws(() => privateDatabase(file))
  const publicDir = path.join(f.directory, "public"); mkdirSync(publicDir, { mode: 0o755 })
  assert.throws(() => privateDatabase(path.join(publicDir, "history-v2.sqlite")))
})

test("unsupported schema is not reset; precomputed totals survive reopen and ignore legacy files", t => {
  const f = fixture(t)
  writeFileSync(path.join(f.directory, "usage-v4.json"), '{"cost":999}')
  f.apply({ type: "attemptFinalized", context, at: 1, attempt: "1", usage: { cost: 3 } })
  assert.equal((f.second().query({ type: "totals" }) as HistoryTotals).totals.cost, 3)
  assert.equal(readFileSync(path.join(f.directory, "usage-v4.json"), "utf8"), '{"cost":999}')
  f.db.exec("UPDATE meta SET version=99")
  const other = new DatabaseSync(f.file)
  try {
    assert.throws(() => new HistorySQL(other), error => error instanceof HistoryInvalid && error.message === "Unsupported history schema")
    assert.equal(other.prepare("SELECT version FROM meta").get()!.version, 99)
  }
  finally { other.close() }
})

test("real worker distinguishes private-path initialization failure from invalid admitted transactions", async t => {
  const directory = mkdtempSync(path.join(tmpdir(), "history-worker-initialization-"))
  const target = path.join(directory, "target"), alias = path.join(directory, "alias")
  mkdirSync(target, { mode: 0o700 }); symlinkSync(target, alias)
  const bundle = await build({ entryPoints: ["src/history-storage-worker.ts"], bundle: true, write: false,
    platform: "node", format: "cjs", external: ["bun:sqlite", "node:sqlite"] })
  const worker = new HistoryWorker(bundle.outputFiles[0]!.text)
  t.after(async () => { await worker.terminate(); rmSync(directory, { recursive: true, force: true }) })
  await assert.rejects(worker.call({ type: "open", file: path.join(alias, "private/history-v2.sqlite"), adapter: "node" }), error => {
    assert.ok(error instanceof Error); assert.equal(error instanceof HistoryInvalid, false)
    assert.equal(error.message, "History initialization unavailable")
    return true
  })
  assert.equal(existsSync(path.join(target, "private")), false)
  assert.deepEqual(await worker.call({ type: "open", file: path.join(directory, "private/history-v2.sqlite"), adapter: "node" }),
    { environmentKeys: 0, cleanup: true })
  await assert.rejects(worker.call({ type: "apply", writer: "writer", sequence: 2, event: encodeEvent(resolve()) }), error => {
    assert.ok(error instanceof HistoryInvalid); assert.equal(error.message, "Invalid history operation")
    return true
  })
  await worker.call({ type: "apply", writer: "writer", sequence: 1, event: encodeEvent(resolve()) })
  assert.equal((await worker.call({ type: "query", query: { type: "history", root: context.root } })).record.payload.desc, payload.desc)
})

test("two real worker clients concurrently initialize schema and share committed Node SQLite data", async t => {
  const directory = mkdtempSync(path.join(tmpdir(), "history-workers-"))
  const file = path.join(directory, "private/history-v2.sqlite")
  const bundle = await build({ entryPoints: ["src/history-storage-worker.ts"], bundle: true, write: false,
    platform: "node", format: "cjs", external: ["bun:sqlite", "node:sqlite"] })
  const workers = [new HistoryWorker(bundle.outputFiles[0]!.text), new HistoryWorker(bundle.outputFiles[0]!.text)]
  t.after(async () => { await Promise.all(workers.map(w => w.terminate())); rmSync(directory, { recursive: true, force: true }) })
  // The worker reports a cold open that lost to the other initializer for longer than
  // its 250 ms SQLite budget (slow fsync on CI disks) as busy, never initialization.
  // Like HistoryStore, retry only busy within the 3 s read deadline. Anything else fails.
  const open = async (worker: HistoryWorker, target: string) => {
    const end = performance.now() + 3000
    for (;;) {
      try { return await worker.call({ type: "open", file: target, adapter: "node" }) }
      catch (error) { if (!(error instanceof HistoryBusy) || performance.now() >= end) throw error }
    }
  }
  // Keep only two actual workers, but exercise cold WAL negotiation repeatedly.
  for (let round = 0; round < 50; round++) {
    const cold = path.join(directory, `cold-${round}`, "history-v2.sqlite")
    assert.deepEqual(await Promise.all(workers.map(w => open(w, cold))),
      [{ environmentKeys: 0, cleanup: true }, { environmentKeys: 0, cleanup: true }])
    await Promise.all(workers.map(w => w.call({ type: "close" })))
  }
  const ready = await Promise.all(workers.map(w => open(w, file)))
  assert.deepEqual(ready, [{ environmentKeys: 0, cleanup: true }, { environmentKeys: 0, cleanup: true }])
  await Promise.all(workers.map((w, i) => w.call({ type: "apply", writer: `worker${i}`, sequence: 1, event: encodeEvent({
    type: "attemptFinalized", context: { ...context, review: `worker${i}` }, attempt: "1", at: 1, usage: { cost: 1 },
  }) })))
  const totals = await workers[0]!.call({ type: "query", query: { type: "totals" } })
  assert.equal(totals.totals.requests, 2); assert.equal(totals.totals.cost, 2)
  const marker = "PRIVATE_WORKER_REPORT_TO_ERASE_8b183f"
  await workers[0]!.call({ type: "apply", writer: "worker0", sequence: 2, event: encodeEvent(resolve(context, { ...payload, desc: marker.repeat(1000) })) })
  const resolvedTotals = { ...totals, revision: totals.revision + 1,
    totals: { ...totals.totals, activity: { ...totals.totals.activity, manuallyApproved: 1 } } }
  assert.deepEqual(await workers[1]!.call({ type: "query", query: { type: "totals" } }), resolvedTotals)
  const reader = new DatabaseSync(file)
  try {
    reader.exec("BEGIN"); reader.prepare("SELECT body FROM payloads").get()
    await workers[0]!.call({ type: "apply", writer: "worker0", sequence: 3,
      event: encodeEvent(resolve({ ...context, review: "replacement" }, { ...payload, completedAt: 300 })) })
    assert.deepEqual(await workers[0]!.call({ type: "cleanup" }), { pending: true })
    assert.ok(readFileSync(file + "-wal").includes(Buffer.from(marker)))
    reader.exec("ROLLBACK")
    assert.deepEqual(await workers[1]!.call({ type: "cleanup" }), { pending: false })
    for (const suffix of ["", "-wal", "-shm"]) {
      assert.equal(readFileSync(file + suffix).includes(Buffer.from(marker)), false)
    }
    assert.equal(reader.prepare("SELECT count(*) n FROM payloads").get()!.n, 1)
    assert.deepEqual(await workers[1]!.call({ type: "query", query: { type: "totals" } }), resolvedTotals)
  } finally { reader.close() }
})

test("approval identity cannot change review attribution or manual/automatic accounting", t => {
  const f = fixture(t)
  const confirmed: HistoryEvent = { type: "approvalConfirmed", context, at: 200, approval: "write", automatic: false }
  f.apply(confirmed); f.apply(resolve())
  assert.throws(() => f.sql.apply("other", 1, encodeEvent({ ...confirmed, automatic: true })), /identity/)
  assert.throws(() => f.sql.apply("other", 1, encodeEvent({ ...confirmed, context: { ...context, review: "other" } })), /identity/)
  assert.equal(f.totals().activity.autoApproved, 0)
  assert.equal(f.history().record?.outcome, "manual")
  assert.equal(f.history().record?.approvingReview, reviewID(context))
})

test("settlement without dispatch can later receive a self-contained automatic confirmation", t => {
  const f = fixture(t)
  f.apply({ type: "approvalSettled", context, at: 190, approval: "write", result: "uncertain" })
  f.apply({ type: "approvalConfirmed", context, at: 200, approval: "write", automatic: true })
  f.apply(resolve()); assert.equal(f.history().record?.outcome, "auto")
  assert.equal(f.totals().activity.autoApproved, 1)
})

test("late dispatch fills missing approval identity without undoing settlement", t => {
  const f = fixture(t)
  f.apply({ type: "approvalSettled", context, at: 190, approval: "write", result: "not-sent" })
  f.apply({ type: "approvalDispatched", context, at: 180, approval: "write", automatic: true })
  f.apply(resolve()); assert.equal(f.history().record?.outcome, "manual")
  assert.throws(() => f.sql.apply("other", 1, encodeEvent({ type: "approvalConfirmed", context, at: 200, approval: "write", automatic: false })), /identity/)
  assert.equal(f.totals().activity.autoApproved, 0)
})

test("review identity ignores object property insertion order", t => {
  const f = fixture(t); f.apply(resolve())
  const reordered = Object.fromEntries(Object.entries(context).reverse()) as unknown as HistoryReview
  f.apply(resolve(reordered)); assert.equal(f.history().total, 1)
})

test("serialized pending events are revalidated before admission", () => {
  const accepted = { safe: true, completedAt: 100 }
  Object.defineProperty(accepted, "toJSON", { value: () => ({ ...accepted, desc: "SECRET_PENDING_TEXT" }) })
  assert.throws(() => encodeEvent({ type: "reviewAccepted", context, at: 100, accepted }), /Invalid history event/)
  const pending: HistoryEvent = { type: "reviewAccepted", context, at: 100, accepted: { safe: true, completedAt: 100 } }
  Object.defineProperty(pending, "toJSON", { value: () => resolve() })
  assert.throws(() => encodeEvent(pending), /Invalid history event/, "a pending event cannot serialize as a valid resolved event")
  const changing = { ...context }
  Object.defineProperty(changing, "root", { enumerable: true, get: () => "another root" })
  assert.throws(() => encodeEvent(resolve(changing)), /Invalid history event/)
})

test("symlinked ancestors are rejected before creating directories in their target", t => {
  const directory = mkdtempSync(path.join(tmpdir(), "history-path-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const target = path.join(directory, "target"), alias = path.join(directory, "alias")
  mkdirSync(target, { mode: 0o700 }); symlinkSync(target, alias)
  assert.throws(() => privateDatabase(path.join(alias, "new", "private", "history-v2.sqlite")))
  assert.equal(existsSync(path.join(target, "new")), false)
})

test("serialized bounds cover maximum escaped context and payload shapes without weakening decoded limits", t => {
  const f = fixture(t), text = "x" + "\u0001".repeat(4095)
  const c = { ...context, root: text, session: text,
    permission: text, review: text, configuredModel: text, provider: "https://example.com/" + "x".repeat(4076) }
  assert.equal(Buffer.byteLength(c.provider), 4096)
  f.apply(resolve(c))
  assert.equal((f.sql.query({ type: "history", root: c.root }) as HistorySelection).record?.context.configuredModel, text)
  const p = { ...payload, reportedModel: text, desc: "\u0001".repeat(65536),
    timing: { fullReportMs: Number.MAX_VALUE, ratingMs: Number.MIN_VALUE },
    usage: { input: Number.MAX_SAFE_INTEGER, output: Number.MAX_SAFE_INTEGER, cost: Number.MAX_VALUE } }
  f.apply(resolve(context, p))
  assert.deepEqual(f.history().record?.payload, p)
  assert.throws(() => encodeEvent(resolve(context, { ...p, desc: p.desc + "x" })))
  assert.throws(() => encodeEvent(resolve({ ...context, configuredModel: text + "x" })))
  assert.throws(() => encodeEvent(resolve(c, p)), "the independent event admission ceiling still bounds combined envelopes")
})
