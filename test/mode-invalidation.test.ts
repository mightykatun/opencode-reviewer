import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as settle } from "node:timers/promises"
import { SessionAncestry } from "../src/session-ancestry.js"
import { SessionModes, type ModeStore } from "../src/session-mode.js"

async function fixture() {
  const signal = new AbortController().signal
  const state = { workspaceID: "original", metadataAvailable: true, readable: true }
  const ancestry = new SessionAncestry(async id => {
    if (id === "child") return { id, parentID: "root", location: { directory: "/worktree" } }
    if (id === "root" && !state.metadataAvailable) throw Error("metadata unavailable")
    return { id, location: { directory: "/project", workspaceID: state.workspaceID } }
  })
  const reads: string[] = [], changes: string[] = []
  const records = new Map([["original", true], ["moved", false]])
  const store: ModeStore = {
    async read(root, signal) {
      signal.throwIfAborted()
      const home = ancestry.location(root)
      reads.push(home?.workspaceID ?? "unknown")
      if (home?.directory !== "/project" || !home.workspaceID) throw Error("unknown home")
      if (!state.readable) throw Error("record unreadable")
      return records.get(home.workspaceID) ?? true
    },
    async write() { throw Error("unexpected write") },
    async flush() {},
  }
  const modes = new SessionModes(store, ancestry)
  const load = async () => {
    const root = await modes.root("child", signal)
    assert.equal(root, "root")
    await modes.load(root, signal)
  }
  const refresh = async () => {
    modes.refresh(signal, new Set(["root"]), root => changes.push(root))
    await modes.refreshSettled()
  }
  await load()
  assert.equal(modes.enabled("root"), true)
  return { ancestry, modes, state, store, records, reads, changes, signal, load, refresh }
}

for (const event of ["move", "deletion", "eviction"]) {
  test(`unrelated ${event} preserves an active root across mode refreshes`, async () => {
    const f = await fixture()
    if (event === "eviction") {
      for (let i = 0; i < 4096; i++) await f.ancestry.root(`other-${i}`, f.signal)
      assert.equal(f.ancestry.location("root"), undefined)
    } else if (event === "move") f.ancestry.deleted("other")
    else f.modes.deleted("other")

    await f.refresh()
    await f.refresh()
    assert.deepEqual(f.changes, [], "no transient disable of an unrelated conversation")
    assert.equal(f.modes.enabled("root"), true)
    assert.deepEqual(f.reads, ["original", "original", "original"])
  })
}

test("a root move revokes the old mode immediately and reads the new workspace's saved disable", async () => {
  const f = await fixture()
  f.state.workspaceID = "moved"
  f.modes.deleted("root")
  assert.equal(f.modes.enabled("root"), false)
  await f.load()
  assert.deepEqual(f.reads, ["original", "moved"])
  assert.equal(f.modes.enabled("root"), false)
  f.records.set("moved", true)
  await f.refresh()
  assert.equal(f.modes.enabled("root"), true)
  assert.equal(f.reads.at(-1), "moved")
})

test("a late refresh from the old home cannot restore authorization after a move", async () => {
  const f = await fixture()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const read = f.store.read
  f.store.read = async (root, signal) => {
    const enabled = await read(root, signal)
    await held
    return enabled
  }
  const refreshing = f.refresh()
  await settle()
  f.state.workspaceID = "moved"
  f.modes.deleted("root")
  release()
  await refreshing
  assert.deepEqual(f.reads, ["original", "original"])
  assert.equal(f.modes.enabled("root"), false)
  await f.load()
  assert.equal(f.reads.at(-1), "moved")
  assert.equal(f.modes.enabled("root"), false)
})

test("an unreadable refresh revokes authorization without caching a saved disable", async () => {
  const f = await fixture()
  f.state.readable = false
  await f.refresh()
  assert.equal(f.modes.enabled("root"), false)
  assert.deepEqual(f.changes, ["root"])
  await assert.rejects(f.load(), /record unreadable/)
  f.state.readable = true
  await f.load()
  assert.equal(f.modes.enabled("root"), true)
})

test("an unavailable home skips the store and recovers when fresh ancestry is accepted", async () => {
  const f = await fixture()
  f.state.metadataAvailable = false
  f.ancestry.deleted("other")
  await f.refresh()
  assert.equal(f.modes.enabled("root"), false)
  f.state.metadataAvailable = true
  await f.load()
  assert.equal(f.modes.enabled("root"), true)
  assert.deepEqual(f.reads, ["original", "original"])
})
