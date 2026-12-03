import assert from "node:assert/strict"
import { test } from "node:test"
import { localStateRoot } from "../src/local-state.js"

test("local state preserves literal XDG paths and never derives a scope from terminal cwd", () => {
  assert.equal(localStateRoot({ XDG_STATE_HOME: "/state/$literal" }, "/home/test"), "/state/$literal/opencode")
  assert.equal(localStateRoot({ XDG_STATE_HOME: "relative" }, "/home/test"), "/home/test/.local/state/opencode")
  assert.equal(localStateRoot({}, "/home/test"), "/home/test/.local/state/opencode")
  assert.throws(() => localStateRoot({}, "relative"), /unavailable/)
})
