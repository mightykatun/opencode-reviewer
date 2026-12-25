import assert from "node:assert/strict"
import { test } from "node:test"
import type { OpenCodeClient } from "@opencode/client"
import { bindPendingInvocation, preparePendingInvocation, finalizePendingInvocation, verifyInvocationAttribution } from "../src/host-reader.js"
import { directCompanionAccess, type CompanionAccess } from "../src/companion-access.js"
import { CompanionBusyError } from "../src/companion-reads.js"
import { readHostInvocation, serverRequestJSON, snapshotRequest } from "../src/host-request.js"
import { TransportOwnership, bindTransportOwnership } from "../src/transport-ownership.js"
import { withDeadline } from "../src/deadline.js"
import { companionDouble } from "./review-fixtures.js"

const scope = { epoch: "10000000-1000-4000-8000-100000000000", location: { directory: "/server/project" } }
const request = () => ({ id: "request", sessionID: "session", action: "shell", resources: ["python3 task.py"],
  source: { type: "tool", messageID: "assistant", id: "call" } })
const invocation = () => ({ sessionID: "session", assistantID: "assistant", callID: "call", tool: "shell",
  input: { command: "python3 task.py", workdir: "subdir" }, ...scope,
  project: { id: "project", directory: "/server", canonical: "/canonical" } })

function fixture() {
  const calls: string[] = []
  const state = { response: { request: request(), invocation: invocation() }, current: request(),
    input: invocation().input, messageSession: "session" }
  const server = companionDouble(scope, state.response.invocation.project, async (ids, signal, collection) => {
    calls.push("capture")
    assert.deepEqual(ids, { sessionID: "session", requestID: "request" })
    assert.ok(signal instanceof AbortSignal)
    assert.equal(collection, undefined)
    const snapshot = snapshotRequest(serverRequestJSON(state.response.request), scope)
    const captured = readHostInvocation(state.response.invocation)
    return snapshot && captured ? { snapshot, invocation: captured } : null
  })
  const client = {
    permission: { get: async (input: unknown) => {
      assert.deepEqual(input, { sessionID: "session", requestID: "request" }); calls.push("permission"); return state.current
    } },
    session: {
      message: { get: async (input: unknown) => {
        assert.deepEqual(input, { sessionID: state.messageSession, messageID: "assistant" }); calls.push("message")
        return { id: "assistant", type: "assistant", content: [{ type: "text", text: "[R-123ABC] Narrowed scope." },
          { id: "call", type: "tool", name: "shell", state: { status: "running", input: state.input } }] }
      } },
      get: async () => { calls.push("session"); return { id: "session", projectID: "project", location: scope.location } },
    },
    message: { list: async (input: { type?: string }) => {
      calls.push(input.type === "assistant" ? "questions" : "user")
      return { data: input.type === "assistant" ? [] : [{ id: "user", type: "user", text: "Inspect the task" }], cursor: {} }
    } },
  }
  const direct = directCompanionAccess(server)
  const access = { ...direct, get epoch() { calls.push("epoch"); return direct.epoch } }
  return { client: client as unknown as OpenCodeClient, rawClient: client, access, server, state, calls }
}

async function readPendingInvocation(client: OpenCodeClient, at: typeof scope, pending: unknown, parent: AbortSignal, access: CompanionAccess) {
  const snapshot = snapshotRequest(pending, at)!
  return withDeadline(parent, 5000, async signal => {
    const current = await preparePendingInvocation(client, snapshot, signal, access)
    return current && finalizePendingInvocation(client, current, signal, access)
  })
}

test("reader joins actual source and root intent, then rechecks pending identity and connected epoch", async () => {
  const f = fixture()
  const result = await readPendingInvocation(f.client, scope, request(), new AbortController().signal, f.access)
  assert.equal(result?.invocation.input.command, "python3 task.py")
  assert.equal(result?.conversation.userPrompt, "Inspect the task")
  assert.equal(result?.conversation.rootMessageID, "user")
  assert.deepEqual(f.calls, ["capture", "message", "session", "user", "questions", "permission", "epoch"])
})

test("preparation owns capture binding and conversation, while explicit finalization performs only fresh identity and epoch checks", async () => {
  const f = fixture(), abort = new AbortController(), snapshot = snapshotRequest(request(), scope)!
  const prepared = await preparePendingInvocation(f.client, snapshot, abort.signal, f.access)
  assert.ok(prepared)
  assert.equal(prepared.snapshot, snapshot)
  assert.equal(prepared.conversation.userPrompt, "Inspect the task")
  assert.deepEqual(f.calls, ["capture", "message", "session", "user", "questions"])
  assert.equal(await finalizePendingInvocation(f.client, prepared, abort.signal, f.access), prepared)
  assert.deepEqual(f.calls, ["capture", "message", "session", "user", "questions", "permission", "epoch"])
})

test("invocation rebinding reads only capture and source message, never conversation history", async () => {
  const f = fixture(), abort = new AbortController(), snapshot = snapshotRequest(request(), scope)!
  f.rawClient.message.list = async () => { throw new Error("history unavailable") }
  f.rawClient.session.get = async () => { throw new Error("session unavailable") }
  const bound = await bindPendingInvocation(f.client, snapshot, abort.signal, f.access)
  assert.equal(bound?.snapshot, snapshot)
  assert.equal(bound?.invocation.input.command, "python3 task.py")
  assert.deepEqual(f.calls, ["capture", "message"])
  await assert.rejects(preparePendingInvocation(f.client, snapshot, abort.signal, f.access))
  f.calls.length = 0
  f.state.input = { command: "python3 other.py", workdir: "subdir" }
  assert.equal(await bindPendingInvocation(f.client, snapshot, abort.signal, f.access), undefined)
  f.state.input = invocation().input
  f.state.response.request.resources = ["different"]
  assert.equal(await bindPendingInvocation(f.client, snapshot, abort.signal, f.access), undefined)
  assert.deepEqual(f.calls, ["capture", "message", "capture"])
})

test("claim preparation reuses the scoped read without changing capture, conversation or dispatch binding", async () => {
  const f = fixture(), snapshot = snapshotRequest(request(), scope)!, signal = new AbortController().signal
  const read = await preparePendingInvocation(f.client, snapshot, signal, f.access, true)
  assert.deepEqual(read?.claim, { status: "present", refs: ["R-123ABC"], explanation: "Narrowed scope." })
  assert.deepEqual(f.calls, ["capture", "message", "session", "user", "questions"])
  const bound = await bindPendingInvocation(f.client, snapshot, signal, f.access)
  assert.deepEqual(bound?.invocation, read?.invocation)
  assert.doesNotMatch(JSON.stringify([bound, read?.conversation]), /123ABC|Narrowed|claim/)
})

test("dispatch ancestry keeps the physical session read until it settles after cancellation", async () => {
  const f = fixture(), abort = new AbortController(), captured = invocation()
  const session = { id: captured.sessionID, projectID: captured.project.id, location: scope.location }
  let start!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  f.rawClient.session.get = async () => { start(); await held; return session }
  let finished = false
  const check = verifyInvocationAttribution(f.client, captured, { root: session, project: captured.project }, abort.signal)
    .finally(() => { finished = true })
  const rejected = assert.rejects(check, /stopped/)
  await started
  abort.abort(Error("stopped"))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  release()
  await rejected
  assert.deepEqual(f.calls, [])
})

test("missing source and changed capture request cannot dispatch message/context lookups", async () => {
  const f = fixture(), { source: _, ...unlinked } = request()
  assert.equal(await readPendingInvocation(f.client, scope, unlinked, new AbortController().signal, f.access), undefined)
  assert.deepEqual(f.calls, [])
  f.state.response.request.resources = ["different"]
  assert.equal(await readPendingInvocation(f.client, scope, request(), new AbortController().signal, f.access), undefined)
  assert.deepEqual(f.calls, ["capture"])
})

test("invocation contention retries exact scope/identity but a changed returned request stays unavailable", async () => {
  const f = fixture(), read = f.server.read
  let attempts = 0
  f.server.read = async (...args) => {
    attempts++
    if (attempts === 1) throw new CompanionBusyError()
    f.state.response.request.resources = ["changed while waiting"]
    return read(...args)
  }
  assert.equal(await readPendingInvocation(f.client, scope, request(), new AbortController().signal, f.access), undefined)
  assert.equal(attempts, 2, "Invalid identity is not retried as contention")
  assert.deepEqual(f.calls, ["capture"])
})

test("argument rewrites, late permission mutation and companion replacement reject the result", async () => {
  for (const change of ["arguments", "permission", "epoch"] as const) {
    const f = fixture()
    if (change === "arguments") f.state.input.command = "different"
    if (change === "permission") f.state.current.resources = ["different"]
    if (change === "epoch") f.server.handshake.epoch = "20000000-1000-4000-8000-100000000000"
    assert.equal(await readPendingInvocation(f.client, scope, request(), new AbortController().signal, f.access), undefined, change)
  }
})

test("captured source, session, epoch and location mismatches stop before conversation or final reads", async () => {
  for (const change of ["assistant", "call", "session", "epoch", "location"] as const) {
    const f = fixture(), captured = f.state.response.invocation
    if (change === "assistant") captured.assistantID = "other-assistant"
    if (change === "call") captured.callID = "other-call"
    if (change === "session") captured.sessionID = "other-session"
    if (change === "epoch") captured.epoch = "20000000-1000-4000-8000-100000000000"
    if (change === "location") captured.location = { directory: "/other-project" }
    assert.equal(await readPendingInvocation(f.client, scope, request(), new AbortController().signal, f.access), undefined, change)
    assert.deepEqual(f.calls, ["capture", "message"], change)
  }
})

test("request previews and invocation arguments each receive their own 16 MiB allowance", async () => {
  const f = fixture(), command = "x".repeat(9 * 1024 * 1024)
  const pending = { ...request(), metadata: { preview: "p".repeat(9 * 1024 * 1024) } }
  f.state.response.request = pending
  f.state.current = pending
  f.state.response.invocation.input.command = command
  f.state.input.command = command
  const result = await readPendingInvocation(f.client, scope, pending, new AbortController().signal, f.access)
  assert.equal(result?.invocation.input.command, command)
  assert.deepEqual(result?.snapshot.request.metadata, pending.metadata)
  assert.deepEqual(f.calls, ["capture", "message", "session", "user", "questions", "permission", "epoch"])
})

test("deadline expiry owns the direct companion read through late settlement and prevents subsequent reads", async () => {
  const f = fixture(), abort = new AbortController(), ownership = new TransportOwnership()
  bindTransportOwnership(abort.signal, ownership)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve }), read = f.server.read
  f.server.read = async (...args) => {
    const capture = await read(...args)
    await held
    return capture
  }
  await assert.rejects(withDeadline(abort.signal, 10,
    signal => readPendingInvocation(f.client, scope, request(), signal, f.access)), /timed out/)
  let settled = false
  const actual = ownership.settled().then(() => { settled = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  release()
  await actual
  assert.deepEqual(f.calls, ["capture"])
})

test("standalone final reads remain owned through cancellation and cannot yield a late result", async () => {
  const f = fixture(), abort = new AbortController(), ownership = new TransportOwnership()
  bindTransportOwnership(abort.signal, ownership)
  let started!: () => void, resolve!: (value: typeof f.state.current) => void
  const dispatched = new Promise<void>(yes => { started = yes })
  const pending = new Promise<typeof f.state.current>(yes => { resolve = yes })
  f.rawClient.permission.get = async () => { f.calls.push("permission"); started(); return pending }
  const reading = readPendingInvocation(f.client, scope, request(), abort.signal, f.access)
  await dispatched
  abort.abort(Error("Stop standalone read"))
  await assert.rejects(reading, /Stop standalone read/)
  let settled = false
  const actual = ownership.settled().then(() => { settled = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  resolve(f.state.current)
  await actual
  assert.deepEqual(f.calls, ["capture", "message", "session", "user", "questions", "permission"])
})
