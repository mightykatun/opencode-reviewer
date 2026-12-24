import assert from "node:assert/strict"
import { test } from "node:test"
import type { KeyEvent } from "@opentui/core"
import { viewerFixture } from "./viewer-fixture.js"
import { reviewerStatus } from "../src/host-reviewer-status.js"
import { uiText } from "../src/ui-text.js"

test("root footer uses the activity square and rejects foreign or inconsistent modes", async t => {
  const f = viewerFixture()
  t.after(() => f.life.stop())
  const label = (result: unknown) => uiText.sessionMode.status[reviewerStatus("root", result)]
  assert.equal(label({ root: "root", enabled: true }), "■ Reviewer on")
  assert.equal(label({ root: "root", enabled: false }), "■ Reviewer off")
  assert.equal(label({ root: "root", enabled: true, yolo: true }), "■ Reviewer YOLO")
  for (const value of [{ root: "other", enabled: true, yolo: true }, { root: "root", enabled: false, yolo: true },
    { root: "root", enabled: true, yolo: 1 }]) assert.equal(label(value), "■ Reviewer unavailable")
  assert.equal(f.runtime.rootRoute(), "root")
  f.route({ type: "session", sessionID: "child" })
  assert.equal(f.runtime.rootRoute(), undefined)
})

const key = (sequence: string, extra = {}) => ({ sequence, eventType: "press", ...extra }) as KeyEvent

test("palette, slash and shortcut toggles share conversation controls and show one toast per change", async t => {
  const f = viewerFixture()
  t.after(() => f.life.stop())
  const toast = t.mock.method(f.ctx.ui.toast, "show")
  const reviewer = f.command("reviewer.toggle"), yolo = f.command("reviewer.yolo")
  for (const [command, title, name, bind] of [
    [reviewer, "Reviewer: Toggle for conversation", "reviewer", "alt+r"],
    [yolo, "Reviewer: Toggle YOLO for conversation", "reviewer-yolo", "alt+y"],
  ] as const) {
    assert.deepEqual([command.title, command.group, command.palette, command.slash, command.bind],
      [title, "Reviewer", true, { name }, bind])
  }
  for (const id of ["reviewer.enable", "reviewer.disable", "reviewer.yoloff"]) assert.equal(f.command(id), undefined)
  f.route({ type: "session", sessionID: "child" })
  f.handlers.yolo = async () => ({ root: "root", yolo: true })
  await yolo.run(undefined, key("\x1by"))
  f.handlers.yolo = async () => ({ root: "root", yolo: false })
  await yolo.run()
  f.handlers.mode = async () => ({ root: "root", enabled: false })
  await reviewer.run(undefined, key("\x1br"))
  f.handlers.yolo = async () => ({ root: "root", yolo: false, ignored: true })
  await yolo.run()
  f.handlers.mode = async () => ({ root: "root", enabled: true })
  await reviewer.run()
  assert.deepEqual(f.calls, ["yolo", "yolo", "mode", "yolo", "mode"].map(method =>
    ({ method, input: { sessionID: "child", set: "toggle" }, location: f.home.feed.location })))
  assert.deepEqual(toast.mock.calls.map(c => c.arguments[0]), ["YOLO enabled", "YOLO disabled", "Reviewer disabled", "Reviewer enabled"]
    .map(message => ({ message: `${message} for this conversation.`, variant: "success" })))
})

test("toggles ignore modal keys, Home, repeats and in-flight duplicates across family routes", async t => {
  const f = viewerFixture()
  t.after(() => f.life.stop())
  const reviewer = f.command("reviewer.toggle"), yolo = f.command("reviewer.yolo")
  f.route({ type: "home" })
  await reviewer.run()
  f.route({ type: "session", sessionID: "root" })
  f.available(false)
  await yolo.run()
  f.available(true)
  f.mode("modal")
  assert.equal(yolo.run(undefined, key("\x1by")), false)
  f.mode("base")
  await yolo.run(undefined, key("\x1by", { repeated: true }))
  await reviewer.run(undefined, key("\x1br", { eventType: "repeat" }))
  await reviewer.run(undefined, key("\x1br", { eventType: "release" }))
  assert.equal(f.calls.length, 0)
  let release!: () => void
  f.handlers.yolo = () => new Promise(resolve => { release = () => resolve({ yolo: false, ignored: true }) })
  const activation = yolo.run()
  f.route({ type: "session", sessionID: "child" })
  await yolo.run(undefined, key("\x1by"))
  f.handlers.mode = async () => ({ root: "root", enabled: false })
  await reviewer.run()
  release()
  await activation
  assert.deepEqual(f.calls.map(c => [c.method, c.input]), [
    ["yolo", { sessionID: "root", set: "toggle" }], ["mode", { sessionID: "child", set: "toggle" }],
  ])
})

test("failed toggles use fixed error messages and release their pending guards", async t => {
  const f = viewerFixture()
  t.after(() => f.life.stop())
  const toast = t.mock.method(f.ctx.ui.toast, "show")
  f.handlers.yolo = async () => { throw Error("private") }
  await f.command("reviewer.yolo").run()
  await f.command("reviewer.toggle").run()
  f.handlers.yolo = async () => ({ yolo: true })
  await f.command("reviewer.yolo").run()
  assert.deepEqual(toast.mock.calls.map(c => c.arguments[0]), [
    { message: "YOLO mode could not be changed.", variant: "error" },
    { message: "Reviewer mode could not be saved.", variant: "error" },
    { message: "YOLO enabled for this conversation.", variant: "success" },
  ])
})
