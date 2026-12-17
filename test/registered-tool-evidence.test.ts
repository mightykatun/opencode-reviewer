import assert from "node:assert/strict"
import { test } from "node:test"
import { FileAccess } from "../src/file-access.js"
import { collectHostOperation, readHostOperationResult } from "../src/host-evidence.js"
import { readHostInvocation, snapshotRequest } from "../src/host-request.js"
import type { CodeModeCandidates, HostInvocation, JSONObject } from "../src/host-types.js"
import { InvocationCapture } from "../src/invocation-capture.js"

const location = { directory: "/project" }, scope = { location, epoch: "test" }
const project = { id: "project", directory: "/project", canonical: "/project" }
const signal = new AbortController().signal
const files = new FileAccess()
const options = { reviewBash: true, reviewEdits: true, reviewExternalDirectories: true, reviewSkills: true,
  reviewTools: true, maxFiles: 6, maxEvidenceBytes: 131072 }
const call = { sessionID: "session", messageID: "message", id: "call", tool: "lookup", input: { key: "a" } }
const direct = { id: "lookup", name: "lookup", description: "Direct call", input: { type: "object", required: ["key"] } }
const overrides = { description: "Code Mode call", input: { type: "object", required: ["other"] } }
const entry = { ...direct, options: { codemode: overrides } }
const captures = () => new InvocationCapture({ protocol: 2, hostVersion: "test", ...scope, project })

function invocation(codemode?: boolean, execute = false): HostInvocation {
  const capture = captures()
  const event = { ...call, ...(execute ? { tool: "execute", input: { code: "opaque" } } : {}), codemode,
    get info(): never { return assert.fail("Hook info cannot prove the effective ID") } }
  capture.before(event)
  const { scope: captured, ...value } = capture.read(call.sessionID, call.messageID, call.id)!
  assert.ok(!Object.hasOwn(value, "info"))
  const result = readHostInvocation({ ...value, ...captured })
  assert.ok(result)
  assert.equal(readHostInvocation({ ...result, codemode: "true" }), undefined)
  return result
}

async function evidence(invocation: HostInvocation, data: unknown[], candidates?: CodeModeCandidates,
  maxEvidenceBytes = options.maxEvidenceBytes, metadata?: JSONObject, action = "lookup") {
  const snapshot = snapshotRequest({ id: "permission", sessionID: call.sessionID, action, resources: ["*"],
    source: { type: "tool", messageID: call.messageID, id: call.id }, ...(metadata && { metadata }) }, scope)!
  const owned = { snapshot, invocation }, config = { ...options, maxEvidenceBytes }
  const result = await collectHostOperation(owned, config, signal, files, undefined, async () => ({ location, data }), candidates)
  assert.equal(result.status, "ready")
  assert.equal(result.evidence.kind, "tool")
  assert.deepEqual(readHostOperationResult(result, owned, config, signal), result, `Round trip at ${maxEvidenceBytes} bytes`)
  assert.equal(readHostOperationResult({ ...result, evidence: { ...result.evidence,
    operation: { ...result.evidence.operation, codemode: !invocation.codemode } } }, owned, config, signal), undefined)
  return result.evidence
}

test("registered calls use the observed mode and fall back independently only for nullish overrides", async () => {
  for (const codemode of [false, true, undefined]) {
    const source = invocation(codemode)
    const current = await evidence(source, [entry])
    assert.equal(current.operation.codemode, codemode)
    assert.deepEqual(current.definition, codemode === true ? { ...direct, ...overrides }
      : codemode === false ? direct : { id: direct.id, name: direct.name })
    if (codemode === undefined) assert.match(current.limitations.join("\n"), /Code Mode.*unknown/)
    const partial = { ...direct, options: { codemode: { description: overrides.description, input: null } } }
    assert.deepEqual((await evidence(source, [partial])).definition?.input, direct.input)
    const schema = { ...direct, options: { codemode: { input: overrides.input } } }
    assert.equal((await evidence(source, [schema])).definition?.description, direct.description)
    assert.deepEqual((await evidence(source, [{ ...direct, options: { codemode: true } }])).definition, direct)
    const same = { ...direct, options: { codemode: { description: direct.description, input: { required: ["key"], type: "object" } } } }
    assert.deepEqual((await evidence(source, [same])).definition, direct)
  }
})

test("unreadable and unsupported overrides never run code or fall back to a different schema", async () => {
  let reads = 0
  const unreadable = () => { reads++ }
  const capture = captures()
  capture.before({ ...call, get codemode() { reads++; return true }, get info() { return unreadable() } })
  const value = capture.read(call.sessionID, call.messageID, call.id)!
  assert.ok(value && !Object.hasOwn(value, "codemode") && !Object.hasOwn(value, "info"))
  const hostile = { ...direct, get execute() { return unreadable() },
    options: { codemode: { description: overrides.description, get input() { return unreadable() } } } }
  const source = invocation(true)
  for (const item of [hostile, { ...direct, options: { codemode: { ...overrides, input: { "~standard": {} } } } }]) {
    const value = await evidence(source, [item])
    assert.deepEqual(value.definition, { id: direct.id, name: direct.name, description: overrides.description })
    assert.match(value.limitations.join("\n"), /input omitted/)
  }
  const inaccessible = { ...direct, get options() { return unreadable() } }
  assert.deepEqual((await evidence(invocation(false), [inaccessible])).definition, direct)
  for (const mode of [undefined, true]) {
    assert.deepEqual((await evidence(invocation(mode), [inaccessible])).definition, { id: direct.id, name: direct.name })
  }
  assert.equal(reads, 0)
})

test("mixed direct and nested observations retain each mode across simultaneous outer programs and both ID models", async () => {
  const capture = captures()
  for (const id of ["A", "B"]) capture.before({ ...call, id, tool: "execute", input: { code: id }, codemode: false })
  capture.before({ ...call, id: "A", codemode: true })
  capture.before({ ...call, id: "distinct", codemode: true })
  capture.before({ ...call, id: "direct", codemode: false })
  capture.after({ ...call, id: "distinct" })
  for (const id of ["A", "B"]) {
    const candidates = capture.readCodeMode(call.sessionID, call.messageID, id)!.candidates
    const value = await evidence(invocation(false, true), [entry], candidates)
    const observed = value.codeMode!
    assert.equal(observed.linkage, "unverified")
    assert.deepEqual(observed.candidates.map(candidate => candidate.codemode), id === "A" ? [true, true, false] : [true, false])
    for (const candidate of observed.candidates) {
      assert.deepEqual(candidate.definition, candidate.codemode ? { ...direct, ...overrides } : direct)
    }
  }
})

test("one registry scan for 64 candidates preserves missing, duplicate and malformed identity checks", async t => {
  const calls = Array.from({ length: 64 }, (_, index) => ({ tool: ["lookup", "duplicate", "absent"][index % 3]!, input: {} }))
  let visits = 0, bodies = 0
  const data = Array.from({ length: 16381 }, (_, i) => ({ id: String(i), get input() { return bodies++ } }))
  const entries = new Set<object>(data)
  const descriptor = Object.getOwnPropertyDescriptor
  t.mock.method(Object, "getOwnPropertyDescriptor", (object: object, key: PropertyKey) => {
    if (key === "id" && entries.has(object) && ++visits > data.length) throw Error("Repeated scan")
    return descriptor(object, key)
  })
  const duplicate = { id: "duplicate" }, candidates = { calls, omitted: 0 }
  const value = await evidence(invocation(false, true), [direct, duplicate, ...data, duplicate], candidates)
  assert.equal(visits, data.length)
  assert.equal(bodies, 0)
  assert.equal(value.codeMode!.candidates.length, 64)
  for (const candidate of value.codeMode!.candidates) assert.deepEqual(candidate.definition, candidate.tool === "lookup" ? direct : undefined)
  assert.match(value.limitations.join("\n"), /multiple definitions/)
  const invalid = await evidence(invocation(false, true), [direct, { get id() { return bodies++ } }], candidates)
  assert.ok(invalid.codeMode!.candidates.every(candidate => !candidate.definition))
  assert.equal(bodies, 0)
})

test("a wrapper can request a native-looking action without identifying an inner operation", async () => {
  for (const action of ["shell", "edit", "external_directory"]) {
    const value = await evidence(invocation(false), [entry], undefined, options.maxEvidenceBytes, undefined, action)
    assert.equal(value.tool, "lookup")
    assert.deepEqual(value.operation.input, call.input)
    assert.ok(!("command" in value) && !("changes" in value))
    assert.match(value.limitations.join("\n"), /nested.*arguments/)
  }
})

for (const execute of [false, true]) test(`exact ${execute ? "candidate" : "direct"} definition and metadata byte boundaries`, async () => {
  const source = invocation(undefined, execute)
  const candidates = execute ? { calls: [{ tool: direct.id, input: { key: "é" } }], omitted: 0 } : undefined
  const metadata = { detail: '"é\n' }
  const full = await evidence(source, [direct], candidates, options.maxEvidenceBytes, metadata)
  const { metadataStatus: _, metadata: __, ...permission } = full.permission
  const mandatory = { permission, operation: full.operation }
  const fields = { ...mandatory, ...(execute ? { codeMode: full.codeMode } : { definition: direct }) }
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
  for (const delta of [0, -1]) {
    const withMetadata = await evidence(source, [direct], candidates, size({ ...fields, metadata }) + delta, metadata)
    assert.deepEqual(withMetadata.permission.metadata, delta === 0 ? metadata : undefined)
    const withDefinition = await evidence(source, [direct], candidates, size(fields) + delta)
    const definition = execute ? withDefinition.codeMode!.candidates[0]!.definition : withDefinition.definition
    assert.deepEqual(definition?.input, delta === 0 ? direct.input : undefined)
    if (delta) assert.match(withDefinition.limitations.join("\n"), /input omitted/)
  }
  const minimal = await evidence(source, [], execute ? { calls: [], omitted: 0 } : undefined)
  const base = { ...mandatory, ...(execute && { codeMode: minimal.codeMode }) }
  const limit = size(base)
  for (const delta of [0, -1]) {
    const value = await evidence(source, [], undefined, size({ ...base, metadata }) + delta, metadata)
    assert.deepEqual(value.permission.metadata, delta === 0 ? metadata : undefined)
    if (delta) assert.match(value.permission.metadataStatus, /omitted whole/)
  }
  await evidence(source, [], execute ? { calls: [], omitted: 0 } : undefined, limit, metadata)
  await assert.rejects(evidence(source, [], candidates, limit - 1), /byte budget/)
})

test("candidate separators and a shorter omission count share the same exact byte limit", async () => {
  const source = invocation(false, true)
  const calls = Array.from({ length: 10 }, (_, key) => ({ tool: "lookup", input: { key }, codemode: true }))
  const full = await evidence(source, [], { calls, omitted: 0 })
  const { metadataStatus: _, ...permission } = full.permission
  const limit = Buffer.byteLength(JSON.stringify({ permission, operation: full.operation, codeMode: full.codeMode }))
  for (const delta of [0, -1]) {
    const value = await evidence(source, [], { calls, omitted: 0 }, limit + delta)
    assert.deepEqual(value.codeMode!.candidates, calls.slice(0, 10 + delta))
    assert.equal(value.codeMode!.omittedCalls, delta === 0 ? 0 : 1)
  }
})
