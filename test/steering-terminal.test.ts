import assert from "node:assert/strict"
import { test } from "node:test"
import type { OpenCodeClient } from "@opencode/client"
import { inputDigest, verifyTerminal } from "../src/steering-terminal.js"

const call = { sessionID: "session", assistantID: "message", callID: "outer" }
const location = { directory: "/app", workspaceID: "worktree" }
const input = { code: "return 1" }
const item = { id: "outer", type: "tool", name: "execute", state: { status: "completed", input,
  get content() { throw Error("Do not inspect results") } } }
const message = { type: "assistant", id: "message", content: [item] }
const session = { id: "session", location }

function verify(data: unknown, owner: unknown = session, success = true) {
  const signal = new AbortController().signal
  const client = { session: {
    message: { get: async (request: unknown, options: unknown) => {
      assert.deepEqual(request, { sessionID: "session", messageID: "message" })
      assert.deepEqual(options, { signal, location })
      return data
    } },
    get: async (request: unknown, options: unknown) => {
      assert.deepEqual(request, { sessionID: "session" })
      assert.deepEqual(options, { signal, location })
      return owner
    },
  } } as unknown as OpenCodeClient
  return verifyTerminal(client, location, call, "execute", inputDigest(input), success, signal)
}

test("locationless terminal evidence requires the exact scoped call, digest, terminal state and owner", async () => {
  assert.equal(await verify(message), true)
  assert.equal(await verify(message, session, false), false)
  const failed = { ...message, content: [{ ...item, state: { status: "error", input } }] }
  assert.equal(await verify(failed, session, false), true)
  for (const value of [failed, { ...message, content: [item, item] }, { ...message, id: "other" },
    { ...message, type: "user" }, ...[{ id: "inner" }, { name: "shell" }, { state: { status: "running", input } },
      { state: { status: "completed", input: { code: "return 2" } } }].map(change => ({ ...message, content: [{ ...item, ...change }] }))])
    assert.equal(await verify(value), false)
  for (const owner of [{ ...session, id: "child" }, { id: session.id }, { ...session, location: { directory: "/other" } },
    { ...session, location: { ...location, workspaceID: "other" } }]) assert.equal(await verify(message, owner), false)
  assert.equal(inputDigest({ a: 1, b: 2 }), inputDigest({ b: 2, a: 1 }))
})
