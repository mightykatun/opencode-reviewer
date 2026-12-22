import assert from "node:assert/strict"
import { test } from "node:test"
import { viewerFixture } from "./viewer-fixture.js"
import { reviewerStatus } from "../src/host-reviewer-status.js"
import { uiText } from "../src/ui-text.js"

test("root footer follows the flexible status area, rejects foreign modes and displays YOLO above saved disable", async t => {
  const f = viewerFixture()
  t.after(() => f.life.stop())
  assert.equal([...f.slots].filter(s => s.after === "prompt.footer.status").length, 1)
  const label = (result: unknown) => uiText.sessionMode.status[reviewerStatus("root", result)]
  assert.equal(label({ root: "root", enabled: true }), "◈ Reviewer on")
  assert.equal(label({ root: "root", enabled: false }), "◈ Reviewer off")
  assert.equal(label({ root: "root", enabled: false, yolo: true }), "◈ Reviewer YOLO")
  assert.equal(label({ root: "other", enabled: true, yolo: true }), "◈ Reviewer unavailable")
  assert.equal(label({ root: "root", enabled: true, yolo: 1 }), "◈ Reviewer unavailable")
  assert.equal(f.runtime.rootRoute(), "root")
  f.route({ type: "session", sessionID: "child" })
  assert.equal(f.runtime.rootRoute(), undefined)
})

test("YOLO palette and slash controls share the captured conversation and report errors", async t => {
  const f = viewerFixture()
  t.after(() => f.life.stop())
  const toast = t.mock.method(f.ctx.ui.toast, "show")
  f.route({ type: "session", sessionID: "child" })
  for (const [id, action] of [["yolo", "Enable"], ["yoloff", "Disable"]]) {
    const c = f.command(`reviewer.${id}`)
    assert.deepEqual([c.title, c.group, c.palette, c.slash],
      [`Reviewer: ${action} YOLO for conversation`, "Reviewer", true, { name: `reviewer-${id}` }])
    await c.run()
    assert.deepEqual(f.calls.at(-1), { method: "yolo", input: { sessionID: "child", set: id === "yolo" }, location: f.home.feed.location })
    assert.equal(toast.mock.calls.at(-1)!.arguments[0].message, `YOLO ${action!.toLowerCase()}d for this conversation.`)
  }
  f.handlers.yolo = async () => { throw Error("private") }
  await f.command("reviewer.yolo").run()
  assert.equal(toast.mock.calls.at(-1)!.arguments[0].variant, "error")
})

test("mode commands send the captured session only while the server is available", async t => {
  const f = viewerFixture()
  t.after(() => f.life.stop())
  const enable = f.command("reviewer.enable"), disable = f.command("reviewer.disable")
  assert.deepEqual([enable, disable].map(c => [c.title, c.group, c.palette, c.slash]), [
    ["Reviewer: Enable for conversation", "Reviewer", true, { name: "reviewer-enable" }],
    ["Reviewer: Disable for conversation", "Reviewer", true, { name: "reviewer-disable" }],
  ])
  f.route({ type: "home" })
  await enable.run()
  f.route({ type: "session", sessionID: "child" })
  await disable.run()
  f.route({ type: "session", sessionID: "root" })
  await enable.run()
  f.available(false)
  await disable.run()
  assert.deepEqual(f.calls.filter(call => call.method === "mode"), [
    { method: "mode", input: { sessionID: "child", set: false }, location: f.home.feed.location },
    { method: "mode", input: { sessionID: "root", set: true }, location: f.home.feed.location },
  ])
})
