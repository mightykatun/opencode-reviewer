import assert from "node:assert/strict"
import { test } from "node:test"
import { conversationRoot, type SessionLocation } from "../src/route-approval.js"
import { SessionAncestry } from "../src/session-ancestry.js"

const sessions = new Map<string, SessionLocation>([["root", { id: "root" }], ["child", { id: "child", parentID: "root" }],
  ["nested", { id: "nested", parentID: "child" }]])
const get = (id: string) => sessions.get(id)
test("root ancestry is exact, bounded, cycle-safe and requires every public parent", () => {
  assert.equal(conversationRoot("nested", get), "root")
  assert.equal(conversationRoot(undefined, get), undefined)
  assert.equal(conversationRoot("child", id => id === "child" ? get(id) : undefined), undefined)
  assert.equal(conversationRoot("child", () => ({ id: "wrong" })), undefined)
  assert.equal(conversationRoot("child", id => ({ id, parentID: id })), undefined)
  assert.equal(conversationRoot("child", id => ({ id, parentID: "" })), undefined)
  assert.equal(conversationRoot("0", id => ({ id, ...(Number(id) < 16 ? { parentID: String(Number(id) + 1) } : {}) })), "16")
  assert.equal(conversationRoot("0", id => ({ id, ...(Number(id) < 17 ? { parentID: String(Number(id) + 1) } : {}) })), undefined)
})
test("server invalidation requires a fresh complete parent chain", async () => {
  const current = new Map(sessions)
  const ancestry = new SessionAncestry(async id => current.get(id))
  const read = () => ancestry.root("nested", new AbortController().signal)
  assert.equal(await read(), "root")
  current.delete("child")
  ancestry.deleted("child")
  await assert.rejects(read(), /ancestry unavailable/)
  current.set("child", { id: "child", parentID: "other" })
  await assert.rejects(read(), /ancestry unavailable/)
  current.set("other", { id: "other" })
  assert.equal(await read(), "other")
})
