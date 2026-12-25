import type { OpenCodeClient, SessionInfo } from "@opencode/client"
import type { CompanionAccess } from "./companion-access.js"
import { issuedAt, readHostScope, readPendingInventory, sameRequest, serverRequestJSON, snapshotRequest } from "./host-request.js"
import { transportOwnership } from "./transport-ownership.js"
import type { HostPendingRequest, HostPendingSnapshot, HostRequestSnapshot, HostScope } from "./host-types.js"

/** Only an absent flag or explicit false permits an automated decision. */
export function manualOnly(request: HostPendingRequest) {
  if ("unavailable" in request) return true
  const metadata = request.metadata
  return !!metadata && Object.hasOwn(metadata, "required") && metadata.required !== false
}

/** Native Reject may settle the whole assistant step. An unreadable sibling
 * cannot prove that it belongs to another step. */
export function steeringBlockers(pending: readonly HostPendingSnapshot[]) {
  const unknown = new Set<string>(), protectedSteps = new Map<string, Set<string>>()
  for (const { request } of pending) {
    const { sessionID } = request
    if ("unavailable" in request || !request.source) unknown.add(sessionID)
    else if (manualOnly(request)) {
      const steps = protectedSteps.get(sessionID) ?? new Set<string>()
      steps.add(request.source.assistantID)
      protectedSteps.set(sessionID, steps)
    }
  }
  return (request: HostPendingRequest) => "unavailable" in request || !request.source
    || unknown.has(request.sessionID) || protectedSteps.get(request.sessionID)?.has(request.source.assistantID) === true
}

export type OnceSubmission = { status: "submitted" | "unavailable" | "uncertain" }
/** Automatic native replies: once for approval, reject with a message for steering. */
export type NativeDecision = "once" | "reject"
/** Preparation may await host reads. Call dispatch exactly once, synchronously
 * immediately before invoking the native reply, with no intervening work.
 * The caller proves same-conversation eligibility/native priority in that callback.
 * A false return means no write. submitted is only a successful local ack,
 * never a permission.replied confirmation event. */
export interface NativeApprovalTransport<R> {
  once(request: R, signal: AbortSignal, dispatch: () => boolean): Promise<OnceSubmission>
  /** Steering only: a native reject carrying the steering message. Never always or rule
   * writes. Without it, steering never rejects automatically. */
  reject?(request: R, signal: AbortSignal, dispatch: () => boolean, message: string): Promise<OnceSubmission>
}
export interface HostPermissionTransport extends NativeApprovalTransport<HostRequestSnapshot> {
  reject(request: HostRequestSnapshot, signal: AbortSignal, dispatch: () => boolean, message: string): Promise<OnceSubmission>
  /** Caller-admitted native resolution from this connected location/epoch only. */
  resolved(event: { sessionID: string; requestID: string; decision: string }): void
  /** Local source-test/embedding count, not configuration or UI diagnostics. */
  readonly retainedReservations: number
  /** Complete location snapshot, not one session's native queue. */
  pendingScope(signal: AbortSignal): Promise<readonly HostPendingSnapshot[]>
  /** Session verification preserves native queue order, including manual blockers. */
  list(sessionID: string, signal: AbortSignal): Promise<readonly HostPendingSnapshot[]>
  get(sessionID: string, requestID: string, signal: AbortSignal): Promise<HostRequestSnapshot | undefined>
}

type Permission = OpenCodeClient["permission"]
type DirectClient = {
  session: { get(...args: Parameters<OpenCodeClient["session"]["get"]>): Promise<Pick<SessionInfo, "id" | "location">> }
  permission: {
    get(...args: Parameters<Permission["get"]>): Promise<unknown>
    list(...args: Parameters<Permission["list"]>): Promise<unknown>
    reply: Permission["reply"]
  }
}
type InventoryClient = { permission: { request: Pick<Permission["request"], "list"> } }
export type PermissionClient = DirectClient & InventoryClient

/** Only the location inventory uses the verified self-client. The direct list
 * stays opaque until readPendingInventory checks its array and item descriptors. */
export function permissionClient(ctx: DirectClient, verified: InventoryClient): PermissionClient {
  return {
    session: ctx.session,
    permission: {
      get: async (input, options) => serverRequestJSON(await ctx.permission.get(input, options)),
      list: (input, options) => ctx.permission.list(input, options),
      reply: ctx.permission.reply,
      request: verified.permission.request,
    },
  }
}

export interface HostPermissionTransportOptions {
  /** Final asynchronous proof immediately before admission: for example rebinding the
   * running invocation and comparing its fingerprint. False keeps the request manual. */
  verify?: (snapshot: HostRequestSnapshot, signal: AbortSignal) => Promise<boolean | (() => boolean)>
}

export function hostPermissionTransport(client: PermissionClient, at: HostScope, companion: Pick<CompanionAccess, "epoch">,
  transportOptions: HostPermissionTransportOptions = {}): HostPermissionTransport {
  const scope = readHostScope(at)
  if (!scope) throw Error("Permission connection scope unavailable")
  type Reservation = { decision: NativeDecision; dispatched: boolean; acknowledged: boolean; resolved: boolean; cleanup(): void }
  // A null value permanently fences the identity without retaining its signal.
  const reservations = new Map<string, Reservation | null>()
  // Keep original snapshots spent without strongly retaining successful IDs.
  // Other snapshots still need a fresh native get, which fails after resolution.
  const dispatchedSnapshots = new WeakSet<HostRequestSnapshot>()
  const identity = (sessionID: string, requestID: string) => JSON.stringify([sessionID, requestID])
  const settle = (key: string, reservation: Reservation, uncertain = false) => {
    if (reservations.get(key) !== reservation) return
    if (!uncertain && !(reservation.acknowledged && reservation.resolved)) return
    if (uncertain) reservations.set(key, null)
    else reservations.delete(key)
    reservation.cleanup()
  }
  const owned = <T>(signal: AbortSignal, work: Promise<T>): Promise<T> => transportOwnership(signal)?.track(work) ?? work
  const options = (signal: AbortSignal) => ({ location: scope.location, signal })
  const session = async (sessionID: string, signal: AbortSignal) => {
    signal.throwIfAborted()
    const value = await owned(signal, client.session.get({ sessionID }, options(signal)))
    signal.throwIfAborted()
    return value.id === sessionID && value.location.directory === scope.location.directory
  }
  const currentEpoch = (signal: AbortSignal) => {
    signal.throwIfAborted()
    return companion.epoch === scope.epoch
  }
  const get = async (sessionID: string, requestID: string, signal: AbortSignal) => {
    if (!await session(sessionID, signal) || !currentEpoch(signal)) return
    const value = snapshotRequest(await owned(signal, client.permission.get({ sessionID, requestID }, options(signal))), scope)
    signal.throwIfAborted()
    return value?.request.sessionID === sessionID && value.request.id === requestID && currentEpoch(signal) ? value : undefined
  }
  const reply = async (snapshot: HostRequestSnapshot, signal: AbortSignal, dispatch: () => boolean,
    decision: NativeDecision, message?: string): Promise<OnceSubmission> => {
    if (!issuedAt(snapshot, scope) || manualOnly(snapshot.request)) return { status: "unavailable" }
    const key = identity(snapshot.request.sessionID, snapshot.request.id)
    if (reservations.has(key) || dispatchedSnapshots.has(snapshot)) return { status: "unavailable" }
    // Reserve before awaited reads so concurrent contenders cannot race past
    // the fresh identity check. No retries after dispatch, even on rejection.
    const reservation: Reservation = { decision, dispatched: false, acknowledged: false, resolved: false,
      cleanup: () => signal.removeEventListener("abort", aborted) }
    reservations.set(key, reservation)
    // Confirmation may outlive the physical ACK. Keep the same signal owner
    // until exact native resolution, so a timeout cannot later prune uncertainty.
    const aborted = () => { if (reservation.dispatched) settle(key, reservation, true) }
    signal.addEventListener("abort", aborted, { once: true })
    try {
      signal.throwIfAborted()
      const proof = transportOptions.verify ? await owned(signal, transportOptions.verify(snapshot, signal)) : true
      if (proof !== true && typeof proof !== "function") return { status: "unavailable" }
      const current = await get(snapshot.request.sessionID, snapshot.request.id, signal)
      if (!current || manualOnly(current.request) || !sameRequest(current, snapshot)) return { status: "unavailable" }
      signal.throwIfAborted()
      // The callback admits and records actual invocation. Nothing fallible or
      // asynchronous may separate it from the fixed native reply call.
      const input = { sessionID: snapshot.request.sessionID, requestID: snapshot.request.id, decision,
        ...(decision === "reject" ? { message } : {}) }
      const requestOptions = options(signal)
      // Allocate the weak receipt before final admission, not in the native
      // callback-to-invocation gap. An unsent reservation removes it below.
      dispatchedSnapshots.add(snapshot)
      if ((typeof proof === "function" && !proof()) || !dispatch()) return { status: "unavailable" }
      reservation.dispatched = true
      await owned(signal, client.permission.reply(input, requestOptions))
      // An ignored abort followed by a late physical ACK is still uncertain.
      signal.throwIfAborted()
      reservation.acknowledged = true
      settle(key, reservation)
      return { status: "submitted" }
    } catch {
      if (reservation.dispatched) settle(key, reservation, true)
      return { status: reservation.dispatched ? "uncertain" : "unavailable" }
    } finally {
      if (!reservation.dispatched) { reservation.cleanup(); reservations.delete(key); dispatchedSnapshots.delete(snapshot) }
    }
  }
  return {
    get,
    get retainedReservations() { return reservations.size },
    resolved(event) {
      const key = identity(event.sessionID, event.requestID), reservation = reservations.get(key)
      // Preparation and unrelated events cannot confirm our physical write.
      if (!reservation?.dispatched) return
      // A different outcome stays protected, even if another event follows it.
      reservation.resolved = true
      settle(key, reservation, event.decision !== reservation.decision)
    },
    async pendingScope(signal) {
      if (!currentEpoch(signal)) throw Error("Pending permission scope unavailable")
      const raw = await owned(signal, client.permission.request.list({ location: scope.location }, options(signal)))
      signal.throwIfAborted()
      const requests = readPendingInventory(raw, scope)
      if (!requests) throw Error("Pending permission location unavailable")
      if (!currentEpoch(signal)) throw Error("Pending permission connection replaced")
      return requests
    },
    async list(sessionID, signal) {
      if (!await session(sessionID, signal) || !currentEpoch(signal)) throw Error("Pending permission scope unavailable")
      const raw = await owned(signal, client.permission.list({ sessionID }, { signal }))
      signal.throwIfAborted()
      const requests = readPendingInventory(raw, scope, { sessionID })
      if (!requests) throw Error("Pending permission identity unavailable")
      if (!currentEpoch(signal)) throw Error("Pending permission connection replaced")
      return requests
    },
    once: (snapshot, signal, dispatch) => reply(snapshot, signal, dispatch, "once"),
    reject: (snapshot, signal, dispatch, message) => reply(snapshot, signal, dispatch, "reject", message),
  }
}
