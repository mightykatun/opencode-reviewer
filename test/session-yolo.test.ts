import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as tick } from "node:timers/promises"
import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client"
import { SessionYolo, conversationIdle } from "../src/session-yolo.js"

const home = { directory: "/project" }, other = { directory: "/tree" }
const event = (state: string, seq: number, sessionID = "root") => ({
  type: `session.execution.${state}`, data: { sessionID }, durable: { aggregateID: sessionID, seq },
} as OpenCodeEvent)
function fixture() {
  const busy = new Set<string>()
  const list = (key: string) => busy.has(key) ? [{}] : []
  const client = {
    permission: { list: async () => list("permission") },
    session: { active: async () => busy.has("child") ? { child: { type: "running" } } : {},
      form: { list: async () => list("form") },
      list: async ({ parentID }: { parentID: string }) => ({ cursor: {}, data: parentID === "root" ? [{ id: "child", parentID, location: other }] : [] }) },
    shell: { list: async ({ location }: { location: typeof home }) => ({ location, data: location === other && busy.has("shell")
      ? [{ id: "shell", status: "running", metadata: { sessionID: "child" } }] : [] }) },
    experimental: { persistentPty: { list: async ({ sessionID }: { sessionID: string }) => busy.has("pty")
      ? [{ id: "pty", sessionID, status: "running" }] : [] },
    job: { list: async () => busy.has("job") ? [{ id: "job", sessionID: "child" }] : [] } },
  } as unknown as OpenCodeClient
  return { busy, client }
}

test("all family blockers delay completion, including worktree processes", async () => {
  const { busy, client } = fixture()
  const idle = () => conversationIdle(client, "root", home, new AbortController().signal, new Set())
  for (const blocker of ["permission", "form", "child", "shell", "job", "pty"]) {
    busy.add(blocker)
    assert.equal(await idle(), false, blocker)
    busy.clear()
  }
  assert.equal(await idle(), true)
})

test("activation after root success distinguishes a finishing child from an idle conversation", async t => {
  const { busy, client } = fixture()
  Object.assign(client.session, { get: async () => ({ id: "root", location: home, outcome: "succeeded" }) })
  const state = new SessionYolo("finishing", home, () => client, () => {})
  t.after(() => state.dispose())
  const signal = new AbortController().signal
  assert.equal(await state.finishing("root", signal), false)
  busy.add("child")
  assert.equal(await state.finishing("root", signal), true)
  state.set("root", true, true)
  await tick()
  assert.equal(state.any, true)
  busy.clear()
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal(state.any, false)
})

test("YOLO arms when idle, spans worktrees and ignores stale completions", async t => {
  const { client } = fixture()
  const changes: string[] = []
  const root = new SessionYolo("test", home, () => client, id => changes.push(id))
  const peer = new SessionYolo("test", other, () => client, () => {})
  t.after(async () => { await peer.dispose(); await root.dispose() })
  root.set("root", true)
  const first = root.token("root", home)
  assert.ok(first)
  assert.equal(peer.token("root", home), first)
  assert.equal(peer.token("root", other), undefined)
  root.set("root", true)
  root.event(event("failed", 1, "child"))
  root.event(event("succeeded", 2))
  root.event(event("started", 3))
  await tick()
  assert.equal(root.token("root", home), first)
  root.event(event("succeeded", 4))
  await tick()
  assert.equal(root.any, false)
  assert.deepEqual(changes, ["root", "root"])
  for (const terminal of ["failed", "interrupted"]) {
    root.set("root", true)
    assert.notEqual(root.token("root", home), first)
    root.event(event(terminal, 5))
    assert.equal(peer.any, false)
  }
  root.set("root", true)
  peer.token("root", home)
  peer.invalidate()
  assert.equal(root.any, false)
})
