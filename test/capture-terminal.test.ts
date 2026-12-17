import assert from "node:assert/strict"
import { test } from "node:test"
import { InvocationCapture } from "../src/invocation-capture.js"

const captures = () => new InvocationCapture({ protocol: 2, hostVersion: "test", epoch: "test",
  location: { directory: "/fixture" }, project: { id: "test", directory: "/fixture", canonical: "/fixture" } })
const call = { sessionID: "session", messageID: "message", id: "call", tool: "lookup", input: {}, codemode: false }
const terminal = (id: string) => ({ sessionID: call.sessionID, assistantMessageID: call.messageID, id })
const read = (capture: InvocationCapture, id: string) => capture.read(call.sessionID, call.messageID, id)

test("missing tools and later hook refusals can fail before execute.after without exhausting capture slots", () => {
  const capture = captures()
  capture.before(call)
  for (let i = 0; i < 600; i++) {
    const id = `missing-${i}`
    capture.before({ ...call, id, tool: "missing", codemode: i % 2 === 0 })
    assert.ok(read(capture, id))
    // Resolution fails after the before hooks. Only session.tool.failed follows.
    capture.terminal(terminal(id))
    assert.equal(read(capture, id), undefined)
  }
  for (let i = 0; i < 600; i++) {
    const id = `refused-${i}`
    capture.before({ ...call, id, input: null })
    capture.terminal(terminal(id))
  }
  capture.before({ ...call, id: "next" })
  assert.ok(read(capture, "next"))
  assert.ok(read(capture, call.id))
})

test("terminal evidence needs all three public IDs and restores bytes exactly once", () => {
  const capture = captures(), event = terminal(call.id)
  const large = { ...call, input: { data: "x".repeat(9 * 1024 * 1024) } }
  capture.before(large)
  for (const other of [{ ...event, sessionID: "elsewhere" }, { ...event, assistantMessageID: "elsewhere" }, terminal("other")]) {
    capture.terminal(other)
    assert.ok(read(capture, call.id))
  }
  capture.terminal(event)
  capture.terminal(event)
  capture.after(call)
  capture.before({ ...large, id: "next" })
  capture.before({ ...large, id: "over" })
  assert.ok(read(capture, "next"))
  assert.equal(read(capture, "over"), undefined)
})

test("suspended execute groups and nested calls wait for their own delayed hooks", () => {
  const capture = captures()
  const outer = { ...call, tool: "execute", input: { code: "opaque" } }
  const nested = { ...call, codemode: true }
  const group = () => capture.readCodeMode(call.sessionID, call.messageID, call.id)
  capture.before(outer)
  capture.terminal(terminal(call.id))
  assert.ok(group())
  capture.before(nested)
  capture.before({ ...nested, id: "distinct" })
  capture.terminal(terminal(call.id))
  assert.equal(group()!.candidates.calls.length, 2)
  assert.ok(read(capture, "distinct"))
  capture.after(outer)
  capture.terminal(terminal(call.id))
  capture.before(call)
  assert.equal(read(capture, call.id), undefined, "A shared identity is still held by the delayed nested hook")
  capture.after(nested)
  capture.after(call)
  capture.before(call)
  assert.ok(read(capture, call.id))
})

test("a duplicate or overflowing group never releases its remaining sibling on a terminal event", () => {
  for (const overflow of [false, true]) {
    const capture = captures()
    if (overflow) for (let i = 0; i < 512; i++) capture.before({ ...call, id: String(i) })
    capture.before(call)
    capture.before(call)
    capture.terminal(terminal(call.id))
    capture.after(call)
    capture.terminal(terminal(call.id))
    if (overflow) capture.after({ ...call, id: "0" })
    capture.before(call)
    assert.equal(read(capture, call.id), undefined)
    capture.after(call)
    capture.after(call)
    capture.before(call)
    assert.ok(read(capture, call.id))
  }
})

test("a terminal event also retires a lone overflow tombstone", () => {
  const capture = captures()
  for (let i = 0; i < 512; i++) capture.before({ ...call, id: String(i) })
  capture.before(call)
  assert.equal(read(capture, call.id), undefined)
  capture.terminal(terminal(call.id))
  capture.after({ ...call, id: "0" })
  capture.before(call)
  assert.ok(read(capture, call.id))
})
