import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as tick } from "node:timers/promises"
import { Controller, type RequestIdentity } from "../src/controller.js"
import { SteeringChains, type ChainHandle } from "../src/steering-chains.js"

test("durable reserve precedes debit, native submission precedes observers, and a gap before ACK keeps the charge", async t => {
  const store = new SteeringChains(() => "00ABCD")
  const order: string[] = []
  const first = { sessionID: "root", id: "first" }
  const input = { sessionID: "root", assistantID: "first-step", callID: "call", permissionID: "first", review: "first",
    root: "root", prompt: "prompt", tool: "shell", digest: "binding", claim: { status: "missing" } as const,
    operation: { category: "shell" as const, tool: "shell", input: { command: "echo first" } } }
  const initial = store.begin(input)!
  const ticket = store.prepare(initial.handle, undefined, 1, "first", 0, { reason: "Scope.", steering: "Narrow it." })!
  ticket.dispatch()
  ticket.settle(true)
  const retry = { kind: "retry" as const, ref: ticket.ref }
  const request = { ...first, id: "second" }
  let handle: ChainHandle | undefined, ack!: () => void
  const withheld = new Promise<void>(resolve => { ack = resolve })
  const lifecycle: unknown[] = []
  const controller = new Controller<RequestIdentity>(async (request, _, identified, progress, execution) => {
    identified()
    const tracked = store.begin({ ...input, assistantID: "second-step", permissionID: request.id, review: execution!.review })!
    handle = tracked.handle
    execution!.attachChain!(handle)
    progress({ attempt: 0, phase: "evaluating" })
    return { safe: false, chain: retry, reason: "Scope.", steering: "Narrow it.", desc: "Includes other files." }
  }, () => {}, { candidate: () => true, chains: store, approvalReady: () => true,
    reviewOptions: { reviewBash: true, reviewEdits: true, autoRejectSteering: true, autoApproveDelaySeconds: 0 },
    sessionHead: () => request.id,
    reserve: () => {
      order.push(store.eligible(handle!, retry, 1) && !store.pending("root") ? "reserve" : "incorrect charge")
      return true
    },
    nativeApproval: {
      verify: async () => [request],
      once: async () => { throw Error("Unexpected approval") },
      reject: async (_, __, dispatch, message) => {
        if (!dispatch()) return { status: "unavailable" }
        order.push(store.pending("root") && message.includes(ticket.ref) ? "write" : "missing charge")
        controller.permissionReplied({ requestID: request.id, sessionID: request.sessionID, decision: "reject" })
        controller.interruptApprovals()
        store.invalidate()
        await withheld
        return { status: "submitted" }
      },
    },
    onLifecycle: fact => { lifecycle.push(fact); throw Error("broken accounting") },
    onApproval: fact => { order.push(fact.type); throw Error("broken observer") },
  })
  t.after(() => { ack(); return controller.dispose() })
  controller.asked(request)
  await tick()
  const publicView = JSON.stringify([controller.views, lifecycle])
  assert.doesNotMatch(publicView, /chain|00ABCD|second-step|binding/)
  await controller.approveNow(request.id, true)
  ack()
  await tick()
  assert.deepEqual(order, ["reserve", "write", "dispatched", "settled"])
  const later = store.begin({ ...input, assistantID: "later", permissionID: "later", review: "later" })!
  assert.equal(store.eligible(later.handle, retry, 1), false)
  assert.equal(store.eligible(later.handle, retry, 2), true)
  assert.deepEqual(later.snapshot.issues[0]?.recent, [])
})
