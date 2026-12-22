import assert from "node:assert/strict"
import { test } from "node:test"
import { viewerFixture } from "./viewer-fixture.js"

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
