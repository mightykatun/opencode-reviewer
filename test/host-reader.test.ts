import assert from "node:assert/strict"
import { test } from "node:test"
import type { OpenCodeClient } from "@opencode/client"
import { bindPendingInvocation, preparePendingInvocation, finalizePendingInvocation, readPendingInvocation, verifyInvocationAttribution } from "../src/host-reader.js"
import { snapshotRequest } from "../src/host-request.js"
import { TransportOwnership, bindTransportOwnership } from "../src/transport-ownership.js"
import { withDeadline } from "../src/deadline.js"
import { rpcTestAccess } from "./companion-rpc-access.js"

const scope = { epoch: "10000000-1000-4000-8000-100000000000", location: { directory: "/server/project" } }
const request = () => ({ id: "request", sessionID: "session", action: "shell", resources: ["python3 task.py"],
  source: { type: "tool", messageID: "assistant", id: "call" } })
const invocation = () => ({ sessionID: "session", assistantID: "assistant", callID: "call", tool: "shell",
  input: { command: "python3 task.py", workdir: "subdir" }, ...scope,
  project: { id: "project", directory: "/server", canonical: "/canonical" } })

function fixture() {
  const calls: string[] = []
  const state = { response: { request: request(), invocation: invocation() }, current: request(), epoch: scope.epoch,
    input: invocation().input, messageSession: "session" }
  const client = {
    rpc: () => ({
      invocation: async (query: unknown, options: { signal: AbortSignal }) => {
        calls.push("capture")
        assert.deepEqual(query, { ...scope, sessionID: "session", requestID: "request" })
        assert.ok(options.signal instanceof AbortSignal)
        return state.response
      },
      handshake: async () => {
        calls.push("handshake")
        return { protocol: 2, hostVersion: "2.0.26", epoch: state.epoch, location: scope.location, project: invocation().project }
      },
    }),
    permission: { get: async (input: unknown) => {
      assert.deepEqual(input, { sessionID: "session", requestID: "request" }); calls.push("permission"); return state.current
    } },
    session: {
      message: { get: async (input: unknown) => {
        assert.deepEqual(input, { sessionID: state.messageSession, messageID: "assistant" }); calls.push("message")
        return { id: "assistant", type: "assistant", content: [{ id: "call", type: "tool", name: "shell", state: { status: "running", input: state.input } }] }
      } },
      get: async () => { calls.push("session"); return { id: "session", projectID: "project", location: scope.location } },
    },
    message: { list: async (input: { type?: string }) => {
      calls.push(input.type === "assistant" ? "questions" : "user")
      return { data: input.type === "assistant" ? [] : [{ id: "user", type: "user", text: "Inspect the task" }], cursor: {} }
    } },
  }
  return { client: client as unknown as OpenCodeClient, rawClient: client, access: rpcTestAccess(client, scope), state, calls }
}

test("reader joins actual source and root intent, then rechecks pending identity and connected epoch", async () => {
  const f = fixture()
  const result = await readPendingInvocation(f.client, scope, request(), new AbortController().signal, f.access)
  assert.equal(result?.invocation.input.command, "python3 task.py")
  assert.equal(result?.conversation.userPrompt, "Inspect the task")
  assert.equal(result?.conversation.rootMessageID, "user")
  assert.deepEqual(f.calls, ["capture", "message", "session", "user", "questions", "permission", "handshake"])
})

test("preparation owns capture binding and conversation, while explicit finalization performs only fresh identity and epoch checks", async () => {
  const f = fixture(), abort = new AbortController(), snapshot = snapshotRequest(request(), scope)!
  const prepared = await preparePendingInvocation(f.client, snapshot, abort.signal, f.access)
  assert.ok(prepared)
  assert.equal(prepared.snapshot, snapshot)
  assert.equal(prepared.conversation.userPrompt, "Inspect the task")
  assert.deepEqual(f.calls, ["capture", "message", "session", "user", "questions"])
  assert.equal(await finalizePendingInvocation(f.client, prepared, abort.signal, f.access), prepared)
  assert.deepEqual(f.calls, ["capture", "message", "session", "user", "questions", "permission", "handshake"])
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
  const f = fixture(), methods = f.rawClient.rpc()
  let attempts = 0
  f.rawClient.rpc = () => ({ ...methods, invocation: async (...args: Parameters<typeof methods.invocation>) => {
    attempts++
    if (attempts === 1) throw { type: "capacity_busy", data: {} }
    f.state.response.request.resources = ["changed while waiting"]
    return methods.invocation(...args)
  } })
  assert.equal(await readPendingInvocation(f.client, scope, request(), new AbortController().signal, f.access), undefined)
  assert.equal(attempts, 2, "Invalid identity is not retried as contention")
  assert.deepEqual(f.calls, ["capture"])
})

test("argument rewrites, late permission mutation and companion replacement reject the result", async () => {
  for (const change of ["arguments", "permission", "epoch"] as const) {
    const f = fixture()
    if (change === "arguments") f.state.input.command = "different"
    if (change === "permission") f.state.current.resources = ["different"]
    if (change === "epoch") f.state.epoch = "20000000-1000-4000-8000-100000000000"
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

test("request previews and invocation arguments each receive their own 16 MiB RPC allowance", async () => {
  const f = fixture(), command = "x".repeat(9 * 1024 * 1024)
  const pending = { ...request(), metadata: { preview: "p".repeat(9 * 1024 * 1024) } }
  f.state.response.request = pending
  f.state.current = pending
  f.state.response.invocation.input.command = command
  f.state.input.command = command
  const result = await readPendingInvocation(f.client, scope, pending, new AbortController().signal, f.access)
  assert.equal(result?.invocation.input.command, command)
  assert.deepEqual(result?.snapshot.request.metadata, pending.metadata)
  assert.deepEqual(f.calls, ["capture", "message", "session", "user", "questions", "permission", "handshake"])
})

test("invalid invocation envelope framing and over-cap components stop before source/context reads", async () => {
  let accessed = 0
  for (const change of [
    (value: unknown) => ({ ...(value as object), extra: true }),
    (value: unknown) => Object.defineProperty(value, "invocation", { get() { accessed++; return invocation() } }),
    (value: unknown) => new Proxy(value as object, { ownKeys() { accessed++; throw Error("Must not run") } }),
    (value: unknown) => ({ ...(value as object), request: { ...request(), metadata: { preview: "x".repeat(16 * 1024 * 1024) } } }),
    (value: unknown) => ({ ...(value as object), invocation: { ...invocation(), input: { command: "x".repeat(16 * 1024 * 1024) } } }),
  ]) {
    const f = fixture(), methods = f.rawClient.rpc()
    f.rawClient.rpc = () => ({ ...methods, invocation: async (...args: Parameters<typeof methods.invocation>) =>
      change(await methods.invocation(...args)) as typeof f.state.response })
    assert.equal(await readPendingInvocation(f.client, scope, request(), new AbortController().signal, f.access), undefined)
    assert.deepEqual(f.calls, ["capture"])
  }
  assert.equal(accessed, 0)
})

test("deadline expiry keeps the actual capture RPC owned until late settlement and prevents subsequent reads", async () => {
  const f = fixture(), abort = new AbortController(), ownership = new TransportOwnership()
  bindTransportOwnership(abort.signal, ownership)
  let resolve!: (value: typeof f.state.response) => void
  const pending = new Promise<typeof f.state.response>(yes => { resolve = yes })
  f.rawClient.rpc = () => ({ invocation: async () => { f.calls.push("capture"); return pending }, handshake: async () => {
    throw Error("Must not dispatch handshake after timeout")
  } })
  await assert.rejects(withDeadline(abort.signal, 10,
    signal => readPendingInvocation(f.client, scope, request(), signal, f.access)), /timed out/)
  let settled = false
  const actual = ownership.settled().then(() => { settled = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  resolve(f.state.response)
  await actual
  assert.deepEqual(f.calls, ["capture"])
})

test("standalone final reads remain owned through cancellation and cannot yield a late result", async () => {
  for (const stage of ["permission", "handshake"] as const) {
    const f = fixture(), abort = new AbortController(), ownership = new TransportOwnership()
    bindTransportOwnership(abort.signal, ownership)
    let started!: () => void, resolve!: (value: any) => void
    const dispatched = new Promise<void>(yes => { started = yes })
    const pending = new Promise<any>(yes => { resolve = yes })
    if (stage === "permission") f.rawClient.permission.get = async () => { f.calls.push("permission"); started(); return pending }
    else {
      const methods = f.rawClient.rpc()
      f.rawClient.rpc = () => ({ ...methods, handshake: async () => { f.calls.push("handshake"); started(); return pending } })
    }
    const reading = readPendingInvocation(f.client, scope, request(), abort.signal, f.access)
    await dispatched
    abort.abort(Error("Stop standalone read"))
    await assert.rejects(reading, /Stop standalone read/)
    let settled = false
    const actual = ownership.settled().then(() => { settled = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(settled, false, stage)
    resolve(stage === "permission" ? f.state.current
      : { protocol: 2, epoch: scope.epoch, location: scope.location, project: invocation().project })
    await actual
    assert.deepEqual(f.calls, ["capture", "message", "session", "user", "questions", "permission", ...(stage === "handshake" ? ["handshake"] : [])])
  }
})
