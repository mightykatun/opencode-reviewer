import { test } from "node:test"
import assert from "node:assert/strict"
import { setImmediate as settle } from "node:timers/promises"
import { Controller, type NativeApproval, type ControllerOptions, type Evaluate,
  type ReviewLifecycleFact, type View } from "../src/controller.js"
import type { HostRequest } from "../src/host-types.js"
import type { HostPermissionTransport, NativeApprovalTransport } from "../src/host-permissions.js"
import { PendingRefresh } from "../src/pending-refresh.js"
import { ReviewAdmission } from "../src/review-admission.js"

const safe = { safe: true, desc: "Reads fixture data." }
const request = (id: string, sessionID = "root", action = "shell", source = true): HostRequest => Object.freeze({
  id, sessionID, action, resources: Object.freeze(["pwd"]),
  ...(source ? { source: Object.freeze({ assistantID: "assistant", id: `call-${id}` }) } : {}) })
const sessions = new Map([["root", { id: "root" }], ["child", { id: "child", parentID: "root" }],
  ["deep", { id: "deep", parentID: "child" }]])
const session = (id: string) => sessions.get(id)
const candidate: NonNullable<ControllerOptions["candidate"]> = (value, options) => value.action === "shell" && !!value.source && options.reviewBash

test("controller default types and native submission retain native acknowledgement results", () => {
  const scoped: HostPermissionTransport["once"] extends NativeApproval["once"] ? true : false = false
  const compatible: NativeApprovalTransport<HostRequest>["once"] extends NativeApproval["once"] ? true : false = true
  const voidResult: ReturnType<HostPermissionTransport["once"]> extends Promise<void> ? true : false = false
  const value: View["request"] = request("native")
  assert.equal(value.action, "shell"); assert.equal(scoped, false); assert.equal(compatible, true); assert.equal(voidResult, false)
})
test("readonly native requests retain exact types through advisory evaluation and lifecycle facts", async t => {
  const values: HostRequest[] = [], facts: ReviewLifecycleFact[] = [], publications: View[][] = []
  const evaluate: Evaluate = async (value, _signal, identified) => { values.push(value); identified(); return safe }
  const controller = new Controller(evaluate, views => { publications.push(views) }, { candidate, session,
    reviewOptions: { reviewBash: true, reviewEdits: false, autoApprove: true }, onLifecycle: fact => { facts.push(fact) } })
  t.after(() => controller.dispose())
  const native = request("shell"), custom = request("custom", "root", "shell", false), edit = request("edit", "root", "edit")
  for (const value of [native, custom, edit]) { controller.asked(value); controller.asked(value) }
  await settle(); assert.deepEqual(values, [native]); assert.equal(values[0], native)
  assert.deepEqual(controller.views.map(v => [v.request.id, v.status]), [["shell", "complete"], ["custom", "unrelated"], ["edit", "unrelated"]])
  assert.ok(publications.every(views => views.every(v => typeof v.request.action === "string")))
  controller.refreshApprovalEligibility(); assert.equal(controller.views[0]?.autoApproval, undefined)
  assert.equal(facts[0]?.request, native); controller.replied(native.id); assert.equal(facts[1]?.type, "removed")
})
test("candidate classification must be supplied explicitly", async t => {
  let evaluated = 0
  const controller = new Controller(async () => { evaluated++; return safe }, () => {})
  t.after(() => controller.dispose()); controller.asked(request("native")); await settle()
  assert.equal(evaluated, 0); assert.equal(controller.views[0]?.status, "unrelated")
})
test("native reconciliation rejects same-ID changed nested evidence", async t => {
  const native = { ...request("identity"), metadata: { scope: { directory: "/fixture" } } }
  const controller = new Controller(async () => safe, () => {}, { candidate, reviewOptions: { reviewBash: true, reviewEdits: true, autoApprove: true } })
  t.after(() => controller.dispose()); controller.asked(native); await settle()
  const view = () => controller.views[0]
  controller.reconcile([structuredClone(native)], controller.revision); assert.equal(view()?.autoApproval, undefined)
  controller.reconcile([{ ...native, metadata: { scope: { directory: "/changed" } } }], controller.revision)
  assert.equal(view()?.autoApproval?.status, "failed"); assert.equal(view()?.request, native)
})
for (const field of ["resources", "session"] as const) test(`changed ${field} during an unarmed review stays manual after Safe completion`, async t => {
  const native = request("identity")
  let finish!: (value: typeof safe) => void, writes = 0
  const result = new Promise<typeof safe>(resolve => { finish = resolve })
  const controller = new Controller<HostRequest>((_request, _signal, identify) => { identify(); return result }, () => {}, {
    candidate, session, sessionHead: sessionID => sessionID === native.sessionID ? native.id : undefined,
    approvalReady: () => true, reviewOptions: { reviewBash: true, reviewEdits: true, autoApprove: true },
    nativeApproval: { verify: async () => [native], once: async () => { writes++; return { status: "uncertain" } } },
  })
  t.after(async () => { finish(safe); await controller.dispose() })
  const view = () => controller.views[0]
  controller.asked(native)
  await settle()
  assert.equal(view()?.status, "analyzing")
  assert.equal(view()?.autoApproval, undefined)
  const changed = field === "resources" ? { ...native, resources: ["different command"] } : { ...native, sessionID: "child" }
  controller.reconcile([changed], controller.revision)
  finish(safe)
  await settle()
  controller.reconcile([native], controller.revision)
  controller.refreshApprovalEligibility()
  await controller.approveNow(native.id, true)
  assert.equal(view()?.assessment, safe)
  assert.equal(view()?.autoApproval?.status, "failed")
  assert.equal(writes, 0)
})
test("per-session heads honor external order and disabled blockers while descendants progress independently", async t => {
  const deep = request("a-deep", "deep"), child = request("a-child", "child"), root = request("z-root"), blocker = request("disabled", "root", "edit")
  const queue = [blocker, root, child, deep], snapshots: HostRequest[][] = [], started: string[] = []
  const sessionHead: NonNullable<ControllerOptions["sessionHead"]> = (sessionID, pending) => {
    snapshots.push([...pending])
    return queue.find(value => value.sessionID === sessionID)?.id
  }
  const controller = new Controller(async value => { started.push(value.id); return safe }, () => {}, { candidate, session, sessionHead,
    modes: { root: async () => "root", load: async () => {}, enabled: () => true },
    reviewOptions: { reviewBash: true, reviewEdits: false, autoApprove: true }, approvalReady: () => true,
    nativeApproval: { verify: async (_signal, req) => queue.filter(value => value.sessionID === req.sessionID),
      once: async () => { assert.fail("No approval was expedited") } } })
  t.after(() => controller.dispose()); for (const value of [deep, child, root, blocker]) controller.asked(value)
  await settle(); assert.deepEqual(started, [deep.id, child.id, root.id]); assert.ok(snapshots.some(values => values.includes(blocker)))
  const expeditable = () => controller.pendingViews.filter(view => controller.expeditable(view.request.id)).map(view => view.request)
  assert.deepEqual(expeditable(), [deep, child], "a manual root head blocks only its own session")
  controller.refreshApprovalEligibility()
  assert.equal(controller.views.find(view => view.request.id === blocker.id)?.status, "unrelated")
  assert.deepEqual(expeditable(), [deep, child])
  controller.replied(blocker.id)
  assert.equal(controller.views.some(view => view.request.id === blocker.id), false)
  assert.deepEqual(expeditable(), [deep, child], "an external blocker still owns its session head")
  queue.shift()
  controller.refreshApprovalEligibility()
  assert.deepEqual(expeditable(), [deep, child, root])
})
test("controller retains an approved descendant response without making it a pending blocker", async t => {
  const deep = request("deep", "deep"), root = request("root")
  let finish!: (result: typeof safe) => void
  const result = new Promise<typeof safe>(resolve => { finish = resolve })
  const queue = [deep, root], snapshots: HostRequest[][] = []
  const controller = new Controller((value, _signal, identify, progress) => {
    identify()
    if (value === root) return Promise.resolve(safe)
    progress({ attempt: 0, phase: "evaluating" })
    progress({ attempt: 0, phase: "streaming", preview: safe })
    return result
  }, () => {}, { candidate, session,
    modes: { root: async () => "root", load: async () => {}, enabled: () => true },
    reviewOptions: { reviewBash: true, reviewEdits: true, autoApprove: true, fastMode: true, stream: true },
    approvalReady: value => value === deep,
    sessionHead: (session, pending) => { snapshots.push([...pending]); return queue.find(value => value.sessionID === session)?.id },
    nativeApproval: { verify: async (_signal, req) => queue.filter(value => value.sessionID === req.sessionID),
      once: async (value, _signal, dispatch) => {
        if (!dispatch()) return { status: "unavailable" }
        queue.shift()
        controller.permissionReplied({ sessionID: value.sessionID, requestID: value.id, decision: "once" })
        return { status: "submitted" }
      } },
  })
  t.after(async () => { finish(safe); await controller.dispose() })
  controller.asked(deep)
  controller.asked(root)
  await settle()
  const retained = controller.views.find(view => view.request.id === deep.id)
  assert.equal(retained?.request, deep)
  assert.equal(retained?.retained, true)
  assert.equal(retained?.resolved, true)
  assert.deepEqual(controller.pendingViews.map(view => view.request), [root])
  controller.refreshApprovalEligibility()
  assert.deepEqual(snapshots.at(-1), [root])
  finish(safe)
  await settle()
  assert.deepEqual(controller.views.map(view => view.request), [root])
})
for (const observation of ["missing", "throwing"] as const) test(`${observation} session head cannot invent approval priority`, async t => {
  const root = request("root")
  let writes = 0
  const controller = new Controller(async () => safe, () => {}, { candidate, session,
    sessionHead: observation === "missing" ? undefined : () => { throw Error("unavailable") },
    reviewOptions: { reviewBash: true, reviewEdits: true, autoApprove: true }, approvalReady: () => true,
    nativeApproval: { verify: async () => [root], once: async () => { writes++; return { status: "submitted" } } },
  })
  t.after(() => controller.dispose())
  controller.asked(root)
  await settle()
  controller.refreshApprovalEligibility()
  assert.equal(controller.views[0]?.status, "complete")
  assert.equal(controller.expeditable(root.id), false)
  await controller.approveNow(root.id)
  assert.equal(writes, 0)
})
test("PendingRefresh carries immutable native snapshots and rejects intervening event revisions", async t => {
  const controller = new Controller(async () => safe, () => {}, { candidate }), parent = new AbortController()
  let finish!: (values: readonly HostRequest[]) => void, reads = 0
  let pending = Object.freeze([request("snapshot")])
  const refresh = new PendingRefresh(controller, () => ++reads === 1 ? new Promise<readonly HostRequest[]>(resolve => { finish = resolve }) : Promise.resolve(pending), parent.signal)
  t.after(async () => { refresh.dispose(); await controller.dispose() })
  const initial = refresh.refresh(); await settle(); const event = request("event"); controller.asked(event)
  finish(pending); await initial; await settle(); assert.deepEqual(controller.views.map(v => v.request), [event])
  pending = Object.freeze([event, request("fresh")]); await refresh.refresh(); await settle(); assert.deepEqual(controller.views.map(v => v.request), pending)
})
test("ReviewAdmission evaluates work in FIFO order within a root", async () => {
  const admission = new ReviewAdmission(), signal = new AbortController().signal, started: string[] = []
  const results = await Promise.all(["first", "second"].map(id => admission.run("root", signal, async () => { started.push(id); return id })))
  assert.deepEqual(started, ["first", "second"])
  assert.deepEqual(results, started)
  await admission.settled()
})
