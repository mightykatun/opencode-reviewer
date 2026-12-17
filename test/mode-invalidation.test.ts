import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { setImmediate as settle } from "node:timers/promises"
import { SessionAncestry } from "../src/session-ancestry.js"
import { SessionModes, SessionModeStore, type ModeStore } from "../src/session-mode.js"
import { monotonicTimers } from "./reviewer-clock.js"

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
  assert.equal(f.modes.status("root"), "unavailable")
  await f.load()
  assert.deepEqual(f.reads, ["original", "moved"])
  assert.equal(f.modes.status("root"), "disabled")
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
  const reasons: string[] = []
  const stop = f.modes.subscribe((_, reason) => reasons.push(reason))
  f.state.readable = false
  await f.refresh()
  stop()
  assert.equal(f.modes.status("root"), "unavailable")
  assert.deepEqual(reasons, ["unavailable"])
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

test("separately loaded bundles synchronously retire proofs for the same state directory and root", async t => {
  const second = await import(`../src/session-mode.ts?copy=${t.name}`) as typeof import("../src/session-mode.js")
  assert.notEqual(second.SessionModes, SessionModes)
  const directory = await mkdtemp(path.join(tmpdir(), "reviewer-shared-mode-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const signal = new AbortController().signal
  const ancestry = () => new SessionAncestry(async id => ({ id }))
  const writer = new SessionModes(new SessionModeStore(directory, "home"), ancestry())
  const remote = new second.SessionModes(new second.SessionModeStore(directory, "home"), ancestry())
  const isolated = new SessionModes(new SessionModeStore(path.join(directory, "other"), "home"), ancestry())
  const changes: string[] = []
  const stop = remote.subscribe((root, reason) => changes.push(`${root}:${reason}:${remote.status(root)}`))
  t.after(stop)
  t.after(isolated.subscribe(() => changes.push("unrelated directory")))
  await writer.load("root", signal)
  await remote.load("root", signal)
  await remote.load("other", signal)
  await isolated.load("root", signal)
  const original = await remote.prepare("root", signal)
  assert.ok(original && original())
  await writer.set("root", true)
  assert.ok(original())
  assert.deepEqual(changes, [], "an enable of the current record is silent")

  const disabling = writer.set("root", false)
  assert.equal(original(), false)
  assert.deepEqual(changes, ["root:mode:disabled"])
  const enabling = writer.set("root", true)
  assert.equal(remote.enabled("root"), false)
  await Promise.all([disabling, enabling])
  assert.deepEqual(changes, ["root:mode:disabled", "root:mode:enabled"])
  assert.equal(original(), false)
  assert.ok(remote.enabled("other"))
  assert.ok(isolated.enabled("root"))
  const fresh = await remote.prepare("root", signal)
  assert.ok(fresh && fresh())
  await writer.set("root", true)
  assert.ok(fresh())
  writer.deleted("root")
  assert.equal(fresh(), false)
  assert.deepEqual(changes, ["root:mode:disabled", "root:mode:enabled", "root:unavailable:unavailable"])
  stop()
  await remote.load("root", signal)
  await writer.set("root", false)
  assert.equal(remote.status("root"), "enabled", "cleanup removes the runtime from synchronous broadcasts")
  assert.equal(changes.length, 3, "an unsubscribed runtime receives no more changes")
})

test("preparation rejects a replaced enabled record even if both switches escaped observation", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "reviewer-versioned-mode-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const signal = new AbortController().signal
  const store = new SessionModeStore(directory, "home")
  const modes = new SessionModes(store, new SessionAncestry(async id => ({ id })))
  const changes: string[] = []
  t.after(modes.subscribe((_, reason) => changes.push(reason)))
  await store.write("root", true)
  await modes.load("root", signal)
  const proof = await modes.prepare("root", signal)
  assert.ok(proof && proof())
  modes.refresh(signal, new Set(["root"]))
  await modes.refreshSettled()
  assert.ok(proof())
  await store.write("root", false)
  await store.write("root", true)
  assert.equal(await modes.prepare("root", signal), undefined)
  assert.equal(proof(), false)
  assert.deepEqual(changes, ["mode"])
  assert.ok((await modes.prepare("root", signal))?.())
  await store.write("root", false)
  assert.equal(await modes.prepare("root", signal), undefined)
  assert.equal(modes.status("root"), "disabled")
})

test("failed preparation revokes prior proofs and owns a late read until physical cleanup", async t => {
  const clock = monotonicTimers(t)
  const f = await fixture()
  const proof = await f.modes.prepare("root", f.signal)
  assert.ok(proof && proof())
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const read = f.store.read
  let calls = 0
  f.store.read = async () => { calls++; await held; return true }
  const verifying = f.modes.prepare("root", f.signal)
  await settle()
  clock.tick(5000)
  assert.equal(f.modes.status("root"), "unavailable", "a stalled verification expires before timer microtasks")
  assert.equal(await verifying, undefined)
  assert.equal(f.modes.status("root"), "unavailable")
  assert.equal(proof(), false)
  await assert.rejects(f.load())
  assert.equal(calls, 1)
  release()
  await f.modes.refreshSettled()
  assert.equal(f.modes.status("root"), "unavailable")
  f.store.read = read
  await f.load()
  assert.equal(f.modes.status("root"), "enabled")
  assert.equal(proof(), false)
})
