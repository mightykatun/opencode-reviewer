import { types } from "node:util"
import { waitForCompanionCapacity, type CompanionAccess } from "../src/companion-access.js"
import { CompanionBusyError, type CompanionRead, type CompanionCollection } from "../src/companion-reads.js"
import { withDeadline } from "../src/deadline.js"
import type { HostScope, JSONObject } from "../src/host-types.js"
import { boundedHostJSON, hostJSONBytes, hostOperationJSONBytes, readHostInvocation, snapshotRequest } from "../src/host-request.js"
import { readHostOperationResult } from "../src/host-evidence.js"
import { transportOwnership } from "../src/transport-ownership.js"

export type RPCTestClient = { rpc: () => Record<string, Function> }

/** Only offline fixtures return a wire envelope. Check all descriptors before reading any component. */
export function readHostEnvelope(value: unknown, componentBudgets: Readonly<Record<string, number>>): JSONObject | undefined {
  try {
    if (!componentBudgets || types.isProxy(componentBudgets)) return
    const budgetKeys = Reflect.ownKeys(componentBudgets)
    const expected = budgetKeys.length === 2 ? ["request", "invocation"] : ["request", "invocation", "result"]
    if (budgetKeys.length !== expected.length || budgetKeys.some(key => typeof key !== "string" || !expected.includes(key))) return
    const budgets = expected.map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(componentBudgets, key)
      const cap = key === "result" ? hostOperationJSONBytes : hostJSONBytes
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value") || descriptor.value !== cap) throw new Error("Unsupported host envelope budget")
      return cap
    })
    if (!value || typeof value !== "object" || types.isProxy(value) || Array.isArray(value)) return
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return
    const keys = Reflect.ownKeys(value)
    if (keys.length !== expected.length || keys.some(key => typeof key !== "string" || !expected.includes(key))) return
    const descriptors = expected.map(key => Object.getOwnPropertyDescriptor(value, key)!)
    if (descriptors.some(descriptor => !descriptor.enumerable || !Object.hasOwn(descriptor, "value"))) return
    const result: JSONObject = {}
    for (let index = 0; index < expected.length; index++) {
      const copy = boundedHostJSON(descriptors[index]!.value, budgets[index]!)
      if (copy === undefined) return
      Object.defineProperty(result, expected[index]!, { value: copy, enumerable: true })
    }
    return Object.freeze(result)
  } catch { return undefined }
}

export function readFixtureCapture(value: unknown, scope: HostScope, signal: AbortSignal, collection?: CompanionCollection): CompanionRead | null {
  const data = readHostEnvelope(value, { request: hostJSONBytes, invocation: hostJSONBytes, ...(collection && { result: hostOperationJSONBytes }) })
  if (!data) return null
  const snapshot = snapshotRequest(data.request, scope), invocation = readHostInvocation(data.invocation)
  if (!snapshot || !invocation) return null
  const captured = { snapshot, invocation }
  if (!collection) return captured
  const result = readHostOperationResult(data.result, captured, collection.options, signal)
  return result ? { ...captured, result } : null
}

/** Adapt existing offline RPC-shaped fixtures to the in-process access boundary. */
export function rpcTestAccess(client: RPCTestClient, scope: HostScope, epoch = () => scope.epoch): CompanionAccess {
  const invoke = async (method: string, query: unknown, signal: AbortSignal): Promise<unknown> => {
    signal.throwIfAborted()
    const work = Promise.resolve().then(() => client.rpc()[method]!(query, { signal }))
    try {
      return await (transportOwnership(signal)?.track(work) ?? work)
    } catch (error) {
      if (error && typeof error === "object" && "type" in error) {
        if (error.type === "capacity_busy") throw new CompanionBusyError()
        if (error.type === "scope") return undefined
      }
      throw error
    }
  }
  return {
    get epoch() { return epoch() },
    read: (ids, parent, collection) => withDeadline(parent, Math.min(collection?.timeoutMs ?? 5000, 5000), async signal => {
      const value = await waitForCompanionCapacity(signal, () =>
        invoke(collection ? "evidence" : "invocation", { ...scope, ...ids, ...collection }, signal))
      return readFixtureCapture(value, scope, signal, collection)
    }, "Companion evidence lookup"),
    retrieve: (sessionID, requestID, base, call, timeoutMs, maxBytes, signal) =>
      invoke("retrieve", { ...scope, sessionID, requestID, base, call, timeoutMs, maxBytes }, signal),
  }
}
