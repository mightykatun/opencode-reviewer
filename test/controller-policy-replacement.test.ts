import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as settle } from "node:timers/promises"
import { Controller, type ControllerCheckpoint } from "../src/controller.js"
import type { HostRequest } from "../src/host-types.js"

const request: HostRequest = { id: "permission", sessionID: "root", action: "shell", resources: ["pwd"],
  source: { id: "call", assistantID: "assistant" } }
function fixture() {
  let now = 0, writes = 0, reviews = 0
  const timers = new Map<() => void, number>()
  const pending = [request]
  const create = (checkpoint?: ControllerCheckpoint) => new Controller<HostRequest>(async () => {
    reviews++; return { safe: true, desc: "Reads current directory." }
  }, () => {}, {
    checkpoint, candidate: () => true, sessionHead: session => pending.find(value => value.sessionID === session)?.id, approvalReady: () => true,
    reviewOptions: { reviewBash: true, reviewEdits: true, autoApprove: true, autoApproveDelaySeconds: 15 },
    clock: { now: () => now, after: (ms, callback) => { timers.set(callback, now + ms); return () => { timers.delete(callback) } } },
    nativeApproval: { verify: async () => [...pending], once: async (_request, _signal, dispatch) => {
      if (!dispatch()) return { status: "unavailable" }
      writes++; return { status: "uncertain" }
    } },
  })
  return { create, pending, writes: () => writes, reviews: () => reviews,
    async advance(ms: number) {
      now += ms
      for (const [callback, at] of [...timers]) if (at <= now) { timers.delete(callback); callback() }
      await settle()
    } }
}

test("policy replacement re-reviews fresh evidence and starts a full new countdown", async t => {
  const f = fixture(), first = f.create()
  t.after(() => first.dispose())
  first.asked(request); await settle()
  const attempt = first.views[0]?.review
  assert.deepEqual(first.views[0]?.autoApproval, { status: "countdown", seconds: 15 })
  await f.advance(10000)
  const checkpoint = first.checkpoint()
  await first.dispose()
  const next = f.create(checkpoint); t.after(() => next.dispose())
  assert.equal(next.views.length, 0, "A policy replacement carries no old report or assessment")
  next.asked(structuredClone(request)); await settle()
  assert.equal(f.reviews(), 2)
  assert.notEqual(next.views[0]?.review, attempt)
  assert.deepEqual(next.views[0]?.autoApproval, { status: "countdown", seconds: 15 })
  await f.advance(5200); assert.equal(f.writes(), 0, "The replaced engine's deadline cannot dispatch")
  await f.advance(9999); assert.equal(f.writes(), 0)
  await f.advance(1); assert.equal(f.writes(), 1)
})

for (const reason of ["cancelled", "failed"] as const) test(`policy replacement cannot erase a ${reason} approval tombstone`, async t => {
  const f = fixture(), first = f.create()
  t.after(() => first.dispose())
  first.asked(request); await settle()
  if (reason === "cancelled") first.cancelAutoApproval(request.id)
  else await first.approveNow(request.id, true)
  const before = f.writes(), checkpoint = first.checkpoint()
  assert.equal(checkpoint.manual.get(request.id), reason)
  await first.dispose()
  const next = f.create(checkpoint); t.after(() => next.dispose())
  next.asked(request); await settle(); await f.advance(60000)
  await next.approveNow(request.id, true)
  assert.equal(next.views[0]?.autoApproval?.status, reason)
  assert.equal(f.writes(), before)
  const newer = { ...request, id: "fresh-permission" }
  f.pending.splice(0, 1, newer)
  next.reconcile(f.pending, next.revision); await settle()
  await f.advance(15200)
  assert.equal(f.writes(), before + 1, "A protected old request does not disable subsequent live review")
})

