import assert from "node:assert/strict"
import { test } from "node:test"
import { hostFamilyIDs, hostPermissionIdentities, NativePrompt, nativeObservationLimit, type HostQueueReader } from "../src/host-queue.js"
import type { HostRequest } from "../src/host-types.js"

const request = (sessionID: string, id: string, action = "shell"): HostRequest => ({ id, sessionID, action, resources: ["scope"] })
function fixture() {
  const sessions = new Map([["root", { id: "root" }], ["child", { id: "child", parentID: "root" }],
    ["deep", { id: "deep", parentID: "child" }]])
  const pending = new Map<string, HostRequest[]>([["root", []], ["child", []], ["deep", []]])
  const reader: HostQueueReader = { session: id => sessions.get(id), family: () => ["deep", "child", "root"], permissions: id => pending.get(id) }
  let route: string | undefined = "root"
  const prompt = new NativePrompt(reader, () => route)
  return { sessions, pending, reader, prompt, front: () => prompt.front("root"),
    navigate(id?: string) { route = id; return prompt.observe() } }
}
const front = (id: string, sessionID: string, family = ["root", "deep", "child"]) => ({
  state: "front", request: { id, sessionID }, family,
})

test("a late start uses root, family and session list order until the shown request is answered", () => {
  const f = fixture()
  f.pending.set("root", [request("root", "z-root", "unknown")])
  f.pending.set("child", [request("child", "a-child")])
  f.pending.set("deep", [request("deep", "z-deep"), request("deep", "a-deep")])
  assert.deepEqual(f.front(), front("z-root", "root"))
  f.pending.set("root", [])
  assert.deepEqual(f.front(), front("z-deep", "deep"))
  f.pending.set("deep", [])
  assert.deepEqual(f.front(), front("a-child", "child"))
})
test("a mounted request stays pinned across arrivals and an unreadable cache until it is answered", () => {
  const f = fixture()
  const shown = request("child", "shown")
  f.pending.set("child", [shown])
  assert.deepEqual(f.front(), front("shown", "child"))
  f.pending.set("child", [request("child", "another"), shown])
  f.pending.set("deep", [request("deep", "deep-first")])
  assert.deepEqual(f.front(), front("shown", "child"))
  f.pending.delete("deep")
  f.pending.set("root", [request("root", "root-first")])
  assert.deepEqual(f.front(), { state: "unknown" })
  f.pending.set("deep", [])
  assert.deepEqual(f.front(), front("shown", "child"))
  f.pending.set("child", [request("child", "another")])
  assert.deepEqual(f.front(), front("root-first", "root"))
})

test("a child route shows only its requests and returning to a root starts a new pin", () => {
  const f = fixture()
  const shown = request("child", "shown"), next = request("child", "next")
  f.pending.set("deep", [request("deep", "deep-first")])
  assert.deepEqual(f.front(), front("deep-first", "deep"))
  f.pending.set("root", [request("root", "root-first")])
  f.pending.set("child", [shown])
  assert.deepEqual(f.front(), front("deep-first", "deep"))
  assert.deepEqual(f.navigate("child"), front("shown", "child", ["child"]))
  assert.deepEqual(f.front(), front("root-first", "root"))
  f.pending.set("child", [next, shown])
  assert.deepEqual(f.prompt.observe(), front("shown", "child", ["child"]))
  f.navigate()
  assert.deepEqual(f.navigate("child"), front("next", "child", ["child"]))
  f.pending.set("child", [])
  assert.deepEqual(f.prompt.observe(), { state: "empty", family: ["child"] })
  assert.deepEqual(f.navigate("root"), front("root-first", "root"))
})

test("a root remount releases the child's pin even when both routes had shown the same request", () => {
  const f = fixture()
  f.pending.set("child", [request("child", "C")])
  assert.deepEqual(f.front(), front("C", "child"))
  f.pending.set("root", [request("root", "R")])
  assert.deepEqual(f.front(), front("C", "child"))
  assert.deepEqual(f.navigate("child"), front("C", "child", ["child"]))
  assert.deepEqual(f.navigate("root"), front("R", "root"))
})

test("losing the pinned child's list transfers its pin during the unknown observation", () => {
  const f = fixture()
  const child = request("child", "C")
  f.pending.set("child", [child])
  assert.deepEqual(f.front(), front("C", "child"))
  f.pending.set("root", [request("root", "R")])
  assert.deepEqual(f.front(), front("C", "child"))
  f.pending.delete("child")
  assert.deepEqual(f.front(), { state: "unknown" })
  f.pending.set("child", [child])
  assert.deepEqual(f.front(), front("R", "root"))
})

test("a child becomes pinned while the root list is missing and stays pinned when it loads", () => {
  const f = fixture()
  f.pending.delete("root")
  f.pending.set("child", [request("child", "C")])
  assert.deepEqual(f.front(), { state: "unknown" })
  f.pending.set("root", [request("root", "R")])
  assert.deepEqual(f.front(), front("C", "child"))
})

test("a sparse list pins the first present request while its observation stays unknown", () => {
  const f = fixture()
  const child = request("child", "C"), sparse: HostRequest[] = []
  sparse[1] = child
  f.pending.set("child", sparse)
  assert.deepEqual(f.front(), { state: "unknown" })
  f.pending.set("child", [child])
  f.pending.set("root", [request("root", "R")])
  assert.deepEqual(f.front(), front("C", "child"))
})

test("a roster over budget stops before permission reads and leaves an ambiguous pin unknown", () => {
  const f = fixture()
  f.pending.set("child", [request("child", "C")])
  assert.deepEqual(f.front(), front("C", "child"))
  const family = f.reader.family
  const reads: string[] = []
  f.reader.permissions = id => { reads.push(id); return f.pending.get(id) }
  for (const size of [nativeObservationLimit * 4, nativeObservationLimit]) {
    const children = Array.from({ length: size }, (_, i) => `child-${i}`)
    f.reader.family = () => children
    assert.deepEqual(f.front(), { state: "unknown" })
    assert.equal(reads.length, 0, "the route also counts toward the family limit")
  }
  f.reader.family = family
  f.pending.set("root", [request("root", "R")])
  assert.deepEqual(f.front(), { state: "unknown" }, "neither the old child nor the new first request is proven")
  f.pending.set("child", [])
  assert.deepEqual(f.front(), front("R", "root"))
  f.pending.set("child", [request("child", "C")])
  assert.deepEqual(f.front(), front("R", "root"))
})

test("a combined request overflow stops at the offending list before scanning its entries", () => {
  const f = fixture()
  const reads: string[] = []
  let inspected = 0
  const overBudget = new Proxy(Array<HostRequest>(nativeObservationLimit).fill(request("deep", "later")), {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) inspected++
      return Reflect.get(target, key, receiver)
    },
  })
  f.reader.permissions = id => { reads.push(id); return f.pending.get(id) }
  f.pending.set("root", [request("root", "R")])
  f.pending.set("deep", overBudget)
  assert.deepEqual(f.front(), { state: "unknown" })
  assert.deepEqual(reads, ["root", "deep"])
  assert.equal(inspected, 0)
  f.pending.set("deep", [request("deep", "D")])
  assert.deepEqual(f.front(), { state: "unknown" })
  f.navigate("child")
  assert.deepEqual(f.navigate("root"), front("R", "root"), "a fresh mount has no ambiguous prior pin")
})

test("losing session metadata and permission caches drops the pin before recovery", () => {
  const f = fixture()
  f.pending.set("child", [request("child", "C")])
  assert.deepEqual(f.prompt.observe(), front("C", "child"))
  f.pending.set("root", [request("root", "R")])
  assert.deepEqual(f.front(), front("C", "child"))

  const sessions = new Map(f.sessions), pending = new Map(f.pending)
  f.sessions.clear()
  f.pending.clear()
  assert.deepEqual(f.prompt.observe(), { state: "unknown" })
  for (const [id, session] of sessions) f.sessions.set(id, session)
  for (const [id, requests] of pending) f.pending.set(id, requests)
  assert.deepEqual(f.front(), front("R", "root"))
})

test("a request can become pinned while its ancestry or permission ownership is invalid", () => {
  for (const gap of ["root metadata", "child ancestry", "permission owner", "duplicate identity"]) {
    const f = fixture()
    const child = request("child", "C")
    f.pending.set("child", [child])
    if (gap === "root metadata") f.sessions.delete("root")
    if (gap === "child ancestry") f.sessions.set("deep", { id: "deep", parentID: "deep" })
    if (gap === "permission owner") f.pending.set("child", [request("other", "C")])
    if (gap === "duplicate identity") f.pending.set("child", [child, child])
    assert.deepEqual(f.front(), { state: "unknown" }, gap)
    f.sessions.set("root", { id: "root" })
    f.sessions.set("deep", { id: "deep", parentID: "child" })
    f.pending.set("child", [child])
    f.pending.set("root", [request("root", "R")])
    assert.deepEqual(f.front(), front("C", "child"), gap)
  }
})

test("unknown ancestry, unreadable caches, cycles and mismatched ownership fail closed", () => {
  for (const change of ["ancestry", "cache", "cycle", "owner", "duplicate"] as const) {
    const f = fixture()
    f.pending.set("child", [request("child", "permission")])
    if (change === "ancestry") f.sessions.delete("deep")
    if (change === "cache") f.pending.delete("deep")
    if (change === "cycle") f.sessions.set("root", { id: "root", parentID: "child" })
    if (change === "owner") f.pending.set("deep", [request("other", "wrong")])
    if (change === "duplicate") f.reader.family = () => ["deep", "deep"]
    assert.deepEqual(f.front(), { state: "unknown" }, change)
  }
})

test("an unreadable later member makes even a root request unknown", () => {
  for (const change of ["ancestry", "cache", "owner", "throw"] as const) {
    const f = fixture()
    f.pending.set("root", [request("root", "front")])
    if (change === "ancestry") f.sessions.delete("deep")
    if (change === "cache") f.pending.delete("deep")
    if (change === "owner") f.pending.set("deep", [request("other", "wrong")])
    if (change === "throw") f.reader.permissions = id => {
      if (id === "deep") throw Error("Later cache unavailable")
      return f.pending.get(id)
    }
    assert.deepEqual(f.front(), { state: "unknown" }, change)
  }
})

test("full native observations distinguish empty, unknown and exact public front", () => {
  const f = fixture()
  assert.deepEqual(f.front(), { state: "empty", family: ["root", "deep", "child"] })
  f.pending.set("deep", [request("deep", "z-first"), request("deep", "a-next")])
  f.pending.set("child", [request("child", "earlier-event")])
  assert.deepEqual(f.front(), {
    state: "front", family: ["root", "deep", "child"], request: { id: "z-first", sessionID: "deep" },
  })
  f.pending.set("child", [request("child", "z-first")])
  assert.deepEqual(f.front(), { state: "unknown" }, "duplicate IDs across owners are unavailable")
})

test("every entry in the route's own queue must have a valid identity", () => {
  for (const values of [
    [request("root", "front"), request("root", "front")],
    [request("root", "front"), request("other", "later")],
    [request("root", "front"), request("root", "x".repeat(16385))],
    [request("root", "front"), undefined],
  ]) {
    const f = fixture()
    f.pending.set("root", values as HostRequest[])
    assert.deepEqual(f.front(), { state: "unknown" })
  }
})

test("full queue health validates later identities, owners, ancestry and observer exceptions", () => {
  for (const change of ["duplicate", "empty-id", "owner", "cycle", "identity", "family", "permissions", "metadata"] as const) {
    const f = fixture()
    f.pending.set("root", [request("root", "front")])
    if (change === "duplicate") f.pending.set("deep", [request("deep", "later"), request("deep", "later")])
    if (change === "empty-id") f.pending.set("deep", [request("deep", "")])
    if (change === "owner") f.pending.set("deep", [request("other", "later")])
    if (change === "cycle") f.sessions.set("deep", { id: "deep", parentID: "deep" })
    if (change === "identity") f.sessions.set("deep", { id: "child", parentID: "root" })
    if (change === "family") f.reader.family = () => { throw Error("Family unavailable") }
    if (change === "permissions") f.reader.permissions = () => { throw Error("Queue unavailable") }
    if (change === "metadata") f.reader.session = () => { throw Error("Metadata unavailable") }
    assert.deepEqual(f.front(), { state: "unknown" }, change)
  }
})

test("family ID validation is bounded, root-first, exact-order and duplicate closed", () => {
  assert.deepEqual(hostFamilyIDs("root", ["deep", "root", "child"]), ["root", "deep", "child"])
  assert.deepEqual(hostFamilyIDs("root", []), ["root"])
  for (const values of [undefined, ["root", "root"], ["deep", "deep"], [""], [undefined], Array(16385).fill("child")]) {
    assert.equal(hostFamilyIDs("root", values as string[] | undefined), undefined)
  }
  const ids = Array.from({ length: 16383 }, (_, index) => `child-${index}`)
  assert.equal(hostFamilyIDs("root", ids)?.length, 16384)
  assert.equal(hostFamilyIDs("root", [...ids, "extra"]), undefined)
})

test("queue identities are bounded globally and do not inspect native request payloads", () => {
  const identities = new Set<string>()
  const value = new Proxy(request("root", "permission"), {
    get(target, key) {
      if (key === "id" || key === "sessionID") return Reflect.get(target, key)
      throw Error("Native request payload must not be inspected")
    },
    ownKeys() { throw Error("Native request must not be snapshotted") },
    getOwnPropertyDescriptor() { throw Error("Native request descriptors must not be inspected") },
  })
  const values = hostPermissionIdentities("root", [value], identities)
  assert.equal(values?.length, 1)
  assert.equal(values?.[0], value, "validation retains typed native entries without inspecting their payload")
  assert.equal(hostPermissionIdentities("child", [request("child", "permission")], identities), undefined)
  assert.equal(hostPermissionIdentities("root", Array(16385).fill(value)), undefined)
  const many = Array.from({ length: 16384 }, (_, index) => request("root", `permission-${index}`))
  const seen = new Set<string>()
  assert.equal(hostPermissionIdentities("root", many, seen)?.length, 16384)
  assert.equal(hostPermissionIdentities("child", [request("child", "extra")], seen), undefined)
  const f = fixture()
  f.pending.set("root", [value])
  assert.deepEqual(f.front(), {
    state: "front", family: ["root", "deep", "child"], request: { id: "permission", sessionID: "root" },
  })
})
