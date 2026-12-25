import { randomBytes } from "node:crypto"
import { clipText, serializedBytes, type SteeringClaim } from "./steering-claim.js"
import type { ChainSelection } from "./steering-selection.js"
import type { JSONValue } from "./host-types.js"
import type { ReviewKind } from "./types.js"

export const chainLimits = {
  issues: 5, entries: 3, entryBytes: 4096, contextBytes: 16384, claimBytes: 1024, excerptBytes: 4096,
  prompts: 16384, permissions: 16384, payload: 16 * 1024 * 1024, lifetime: 600_000, retired: 64,
} as const

export interface OperationSummary {
  category: ReviewKind
  tool: string
  input: JSONValue
  outerOnly?: boolean
}
export interface ChainAttempt {
  operation: OperationSummary
  reason?: string
  steering?: string
  explanation?: string
  explanationOmitted?: boolean
  truncated?: boolean
  outcome?: "rejected" | "executionFailed" | "investigated" | "approvedWithoutSuccessProof"
}
export interface OfferedIssue {
  ref: string
  original: ChainAttempt
  recent: readonly ChainAttempt[]
  omittedAttempts?: number
}
export interface ChainSnapshot {
  issues: readonly OfferedIssue[]
  boundaries: readonly { assistantID: string; callID: string }[]
  claim: SteeringClaim
}
/** The only projection permitted in a verdict. The native boundaries and
 * internal issue versions stay on the server. */
export interface SteeringContext {
  issues: readonly OfferedIssue[]
  claim: SteeringClaim & { liveRefs?: readonly string[] }
  recentOutput: readonly unknown[]
  limitations?: readonly string[]
  omittedOlderItems?: number
}
export interface CallIdentity { sessionID: string; assistantID: string; callID: string }
export interface ChainInput extends CallIdentity {
  permissionID: string
  review: string
  root: string
  prompt?: string
  tool: string
  digest: string
  operation: OperationSummary
  claim: SteeringClaim
}
export interface ChainHandle { readonly review: string }
interface Version { ref: string; ordinal: number; revision: number }
interface Issue extends Version {
  sent: number
  original: ChainAttempt
  recent: ChainAttempt[]
  omitted: number
  assistantID: string
  callID: string
}
interface Session {
  root: string
  issues: Issue[]
  revision: number
  retired: Set<string>
  prompts: Map<string, number>
  steps: Set<string>
  reservations: Map<SteeringTicket, ChainHandle>
  pending?: SteeringTicket
  calls: Set<Call>
}
interface Permission {
  key: string
  call: Call
  review?: Review
  decision?: string
}
interface Review {
  handle: ChainHandle
  owner: Permission
  session: Session
  prompt?: string
  revision: number
  offered: Version[]
  operation: OperationSummary
  bytes: number
  accepted?: { selection?: ChainSelection; safe: boolean; attempt: number }
  approval?: { id: string; attempt: number; confirmed: boolean }
}
interface Call extends CallIdentity {
  key: string
  permissions: Set<Permission>
  session?: Session
  claim?: SteeringClaim
  tool?: string
  digest?: string
  expires?: number
  veto?: boolean
  outcome?: "completed" | "executionFailed" | "approvedWithoutSuccessProof"
}
interface MissingDecision {
  sessionID: string
  root?: string
  /** A still-pending permission can be reviewed again only with the same binding. */
  rebind?: { permission: string; tool: string; digest: string }
}
export interface SteeringTicket {
  readonly ref: string
  readonly approval: string
  readonly attempt: number
  readonly settled: Promise<void>
  valid(): boolean
  dispatch(): void
  settle(confirmed: boolean): void
}
const callKey = ({ sessionID, assistantID, callID }: CallIdentity) => JSON.stringify([sessionID, assistantID, callID])
const usable = (value: string | undefined): value is string => !!value && value.length <= 512
const noClaim = Object.freeze({ status: "unavailable" as const })
const explanation = (claim?: SteeringClaim) => ({
  ...(claim?.explanation && { explanation: claim.explanation }),
  ...(claim?.explanationOmitted && { explanationOmitted: true }),
})
function detached<T>(value: T): T {
  return JSON.parse(JSON.stringify(value), (_, item) => item && typeof item === "object" ? Object.freeze(item) : item)
}

/** Never shorten an operation's arguments to a different executable operation. */
export function compactAttempt(value: ChainAttempt, limit: number): ChainAttempt {
  if (serializedBytes(value) <= limit) return value
  const copy = { ...value, truncated: true }
  delete copy.explanation
  if (serializedBytes(copy) <= limit) return copy
  copy.operation = { ...copy.operation, input: { omitted: "Input exceeds the summary limit." } }
  if (serializedBytes(copy) <= limit) return copy
  const { reason, steering } = copy
  delete copy.reason
  delete copy.steering
  if (serializedBytes(copy) + 48 > limit) copy.operation.tool = "(name omitted)"
  const budget = Math.floor((limit - serializedBytes(copy) - 28) / 2)
  if (reason && budget > 2) copy.reason = clipText(reason, budget)
  if (steering && budget > 2) copy.steering = clipText(steering, budget)
  return copy
}

export function shellCompleted(metadata: unknown) {
  if (!metadata || typeof metadata !== "object") return false
  const data = metadata as Record<string, unknown>
  return data.status === "completed" && data.exit === 0 && !data.signal && !data.timeout && !data.timedOut
    && !data.killed && !data.background && !data.backgrounded && !data.jobID
}

/** One instance per server location and companion epoch. Handles and proposals are
 * capabilities of this instance. Neither a label nor a transcript creates one. */
export class SteeringChains {
  private sessions = new Map<string, Session>()
  private calls = new Map<string, Call>()
  private permissions = new Map<string, Permission>()
  // A handled inner error may still produce outer success. Keep negative
  // ownership even when the very first permission could not enter the join.
  private incomplete = new Map<string, MissingDecision>()
  private lostOwnership = false
  private reviews = new Map<ChainHandle, Review>()
  private ordinal = 0
  private buckets = 0
  private bytes = 0
  private stopped = false
  private limits: { prompts: number; permissions: number; payload: number }
  constructor(private draw = () => randomBytes(3).toString("hex").toUpperCase(), private now = () => performance.now(),
    limits: Partial<Record<"prompts" | "permissions" | "payload", number>> = {}) {
    this.limits = { ...chainLimits, ...limits }
  }

  /** Register even disabled or unreadable permissions when their call is known.
   * A missing verdict for any such permission prevents completion of the call. */
  observe(identity: CallIdentity, permissionID: string) { this.permission(identity, permissionID) }
  private incompleteCall(tuple: string, sessionID: string, rebind?: MissingDecision["rebind"]) {
    const call = this.calls.get(tuple)
    if (call) call.veto = true
    if (this.incomplete.size < chainLimits.permissions || this.incomplete.has(tuple))
      this.incomplete.set(tuple, { sessionID, root: call?.session?.root ?? this.sessions.get(sessionID)?.root, rebind })
    else this.lostOwnership = true
  }
  private permission(identity: CallIdentity, permissionID: string) {
    const { sessionID, assistantID, callID } = identity
    if (this.stopped || ![sessionID, assistantID, callID].every(usable)) return
    if (!usable(permissionID)) { this.incompleteCall(callKey(identity), sessionID); return }
    const key = JSON.stringify([sessionID, permissionID]), tuple = callKey(identity)
    const previous = this.permissions.get(key)
    if (previous) {
      if (previous.call.key === tuple) return previous
      previous.call.veto = true
      this.incompleteCall(tuple, sessionID)
      return
    }
    if (this.permissions.size >= this.limits.permissions) {
      this.incompleteCall(tuple, sessionID)
      return
    }
    const call: Call = this.calls.get(tuple) ?? { key: tuple, sessionID, assistantID, callID, permissions: new Set() }
    const missing = this.incomplete.get(tuple)
    if (this.lostOwnership || (missing && missing.rebind?.permission !== key)) call.veto = true
    this.calls.set(tuple, call)
    const permission: Permission = { call, key }
    call.permissions.add(permission)
    this.permissions.set(key, permission)
    return permission
  }

  pending(sessionID: string) { return this.sessions.get(sessionID)?.pending?.settled }
  hasIssues(sessionID: string) { return !!this.sessions.get(sessionID)?.issues.length }

  begin(input: ChainInput): { handle: ChainHandle; snapshot: ChainSnapshot } | undefined {
    const { sessionID, root, review, operation, prompt, claim } = input
    if (!usable(root) || !usable(review) || !usable(input.tool) || !usable(input.digest)) return
    const owner = this.permission(input, input.permissionID)
    if (!owner || owner.decision || owner.review) return
    const call = owner.call
    const session: Session = this.sessions.get(sessionID) ?? {
      root, issues: [], revision: 0, retired: new Set(), prompts: new Map(), steps: new Set(), reservations: new Map(), calls: new Set(),
    }
    if (session.root !== root || session.pending || call.outcome !== undefined) return
    if (call.digest && (call.digest !== input.digest || call.tool !== input.tool)) { call.veto = true; return }
    const missing = this.incomplete.get(call.key)
    if (missing?.rebind && (missing.root !== root || missing.rebind.tool !== input.tool || missing.rebind.digest !== input.digest)) call.veto = true
    const offered = session.issues.map(({ ref, ordinal, revision }) => ({ ref, ordinal, revision }))
    // Allow for the bounded accepted selection and call claim even after the
    // controller discards the full report. Index keys are independently bounded.
    const bytes = serializedBytes([operation, offered, claim]) + 256
    if (this.bytes + bytes > this.limits.payload) return
    if (missing && !call.veto) this.incomplete.delete(call.key)
    const handle = Object.freeze({ review })
    const bound: Review = { owner, session, handle, offered, operation: detached(operation), bytes, prompt: usable(prompt) ? prompt : undefined, revision: session.revision }
    this.sessions.set(sessionID, session)
    session.calls.add(call)
    call.session = session
    call.digest = input.digest
    call.tool = input.tool
    call.claim = !call.claim || JSON.stringify(claim) === JSON.stringify(call.claim) ? detached(claim) : noClaim
    this.bytes += bytes
    this.reviews.set(handle, bound)
    owner.review = bound
    const issues = session.issues.map(({ ref, original, recent, omitted }) =>
      Object.freeze({ ref, original, recent: Object.freeze([...recent]), ...(omitted ? { omittedAttempts: omitted } : {}) }))
    const boundaries = session.issues.map(({ assistantID, callID }) => Object.freeze({ assistantID, callID }))
    return { handle, snapshot: Object.freeze({ issues: Object.freeze(issues), boundaries: Object.freeze(boundaries), claim: call.claim }) }
  }

  private current(review: Review, ref: string) {
    const version = review.offered.find(item => item.ref === ref)
    return version && review.session.issues.find(issue => issue.ordinal === version.ordinal && issue.revision === version.revision)
  }
  private allowed(review: Review, selection: ChainSelection | undefined, max: number) {
    const { session, prompt, owner } = review
    if (!Number.isInteger(max) || max < 1 || max > 100 || !prompt || owner.decision || session.pending || session.steps.has(owner.call.assistantID)
      || (session.prompts.get(prompt) ?? 0) >= chainLimits.issues * (1 + max)
      || (!session.prompts.has(prompt) && this.buckets >= this.limits.prompts)) return false
    if (selection?.kind === "retry") {
      const issue = this.current(review, selection.ref)
      return !!issue && issue.sent < max
    }
    return session.revision === review.revision && (review.offered.length ? selection?.kind === "new" : !selection)
  }
  eligible(handle: ChainHandle, selection: ChainSelection | undefined, max: number) {
    const review = this.reviews.get(handle)
    return !!review && this.allowed(review, selection, max)
  }
  private label(session: Session) {
    for (let i = 0; i < 8; i++) {
      let ref: string
      try { ref = `R-${this.draw()}` } catch { return }
      if (/^R-[A-F0-9]{6}$/.test(ref) && !session.retired.has(ref) && !session.issues.some(issue => issue.ref === ref)
        && ![...session.reservations.keys()].some(ticket => ticket.ref === ref)) return ref
    }
  }
  private retire(session: Session, ref: string) {
    session.retired.add(ref)
    if (session.retired.size > chainLimits.retired) session.retired.delete(session.retired.values().next().value!)
  }
  private remove(session: Session, issue: Issue) {
    session.issues.splice(session.issues.indexOf(issue), 1)
    session.revision++
    this.retire(session, issue.ref)
    this.bytes -= serializedBytes(issue.original)
    for (const item of issue.recent) this.bytes -= serializedBytes(item)
  }
  private append(issue: Issue, record: ChainAttempt) {
    if (issue.recent.length === chainLimits.entries) {
      const last = issue.recent.findLastIndex(item => item.outcome === "rejected")
      const index = last === 0 && record.outcome !== "rejected" ? 1 : 0
      this.bytes -= serializedBytes(issue.recent.splice(index, 1)[0]!)
      issue.omitted++
    }
    issue.recent.push(record)
  }

  prepare(handle: ChainHandle, selection: ChainSelection | undefined, max: number, approval: string, attempt: number,
    text: { reason: string; steering: string }): SteeringTicket | undefined {
    const review = this.reviews.get(handle)
    if (!review || !this.allowed(review, selection, max)) return
    const { session, owner, operation } = review
    const { assistantID, callID, claim } = owner.call
    const target = selection?.kind === "retry" ? this.current(review, selection.ref) : undefined
    const ref = target?.ref ?? this.label(session)
    if (!ref) return
    const stepBytes = serializedBytes(assistantID)
    const space = Math.min(chainLimits.entryBytes, this.limits.payload - this.bytes - stepBytes)
    if (space < 384) return
    const record = detached(compactAttempt({ operation, reason: text.reason, steering: text.steering, ...(target && { outcome: "rejected" }),
      ...explanation(claim) }, space))
    const bytes = serializedBytes(record)
    if (bytes > space) return
    const prompt = review.prompt!
    let release!: () => void
    const settled = new Promise<void>(resolve => { release = resolve })
    let sent = false, done = false
    const ticket: SteeringTicket = {
      ref, approval, attempt, settled,
      valid: () => !done && !sent && this.reviews.get(handle) === review && this.allowed(review, selection, max),
      dispatch: () => {
        if (!ticket.valid()) return
        sent = true
        owner.call.veto = true
        session.pending = ticket
        if (!session.prompts.has(prompt)) this.buckets++
        session.prompts.set(prompt, (session.prompts.get(prompt) ?? 0) + 1)
        session.steps.add(assistantID)
        session.revision++
        if (target) { target.sent++; target.revision++ }
      },
      settle: confirmed => {
        if (done) return
        done = true
        session.reservations.delete(ticket)
        if (session.pending === ticket) session.pending = undefined
        if (!sent || !confirmed) {
          this.bytes -= bytes
          if (!sent) this.bytes -= stepBytes
          if (sent && !target) this.retire(session, ref)
        } else if (target) {
          this.append(target, record)
          target.revision++
        } else {
          if (session.issues.length === chainLimits.issues) this.remove(session, session.issues[0]!)
          session.issues.push({ ref, ordinal: ++this.ordinal, revision: 0, sent: 0, original: record, recent: [], omitted: 0, assistantID, callID })
        }
        if (sent) session.revision++
        release()
      },
    }
    session.reservations.set(ticket, handle)
    this.bytes += bytes + stepBytes
    return Object.freeze(ticket)
  }

  accepted(handle: ChainHandle, safe: boolean, selection: ChainSelection | undefined, attempt: number) {
    const review = this.reviews.get(handle)
    if (!review || review.accepted) return
    review.accepted = { safe, selection: selection && detached(selection), attempt }
    this.complete(review.owner.call)
  }
  approval(handle: ChainHandle, id: string, attempt: number) {
    const review = this.reviews.get(handle)
    if (review) review.approval = { id, attempt, confirmed: false }
  }
  settleApproval(handle: ChainHandle, id: string, confirmed: boolean) {
    const review = this.reviews.get(handle)
    if (review?.approval?.id !== id) return
    if (!confirmed) review.owner.call.veto = true
    else review.approval.confirmed = true
    this.complete(review.owner.call)
  }
  replied(sessionID: string, permissionID: string, decision: string) {
    const permission = this.permissions.get(JSON.stringify([sessionID, permissionID]))
    if (!permission) return
    if (permission.decision) {
      if (permission.decision !== decision) permission.call.veto = true
      return
    }
    const { call, review } = permission
    permission.decision = decision
    call.expires ??= this.now() + chainLimits.lifetime
    if (!review || !["once", "always"].includes(decision) || (!review.accepted && !review.approval)) call.veto = true
    this.complete(call)
  }
  abandon(handle: ChainHandle) {
    const review = this.reviews.get(handle)
    if (!review) return
    this.reviews.delete(handle)
    for (const [ticket, owner] of review.session.reservations)
      if (owner === handle && review.session.pending !== ticket) ticket.settle(false)
    review.owner.call.veto = true
    review.owner.call.expires ??= this.now() + chainLimits.lifetime
    this.complete(review.owner.call)
  }
  /** Capture a single-use sink before any asynchronous scoped verification. */
  terminal(identity: CallIdentity, located = true) {
    const key = callKey(identity)
    const call = this.calls.get(key)
    if (located) this.incomplete.delete(key)
    if (!call || call.outcome !== undefined) return
    return { tool: call.tool, digest: call.digest, finish: (success: boolean, metadata?: unknown) => {
      if (this.calls.get(call.key) !== call || call.outcome !== undefined) return
      this.incomplete.delete(key)
      call.outcome = !success ? "executionFailed" : call.tool !== "shell" || shellCompleted(metadata) ? "completed"
        : "approvedWithoutSuccessProof"
      call.expires ??= this.now() + chainLimits.lifetime
      this.complete(call)
    } }
  }

  private complete(call: Call) {
    if (call.expires !== undefined && call.expires <= this.now()) return this.drop(call)
    if (call.outcome === undefined) return
    const session = call.session
    if (call.veto || !session || session.steps.has(call.assistantID)) return this.drop(call)
    let targets: string[] | undefined, unsafe = false
    const investigated = new Set<string>()
    const stale = new Set<string>()
    const evidence = new Map<Issue, Review>()
    for (const { decision, review } of call.permissions) {
      if (!decision || !review?.accepted) return
      const { approval, accepted } = review
      if (approval && !approval.confirmed) return
      if (approval && (decision !== "once" || !accepted.safe || approval.attempt !== accepted.attempt)) return this.drop(call)
      const choice = accepted.selection
      if (!choice || choice.kind === "uncertain" || choice.kind === "new") return this.drop(call)
      if (choice.kind === "none" && accepted.safe) continue
      if (choice.kind === "investigate" && accepted.safe) {
        investigated.add(choice.ref)
        const issue = this.current(review, choice.ref)
        if (issue) evidence.set(issue, review)
        continue
      }
      const refs = choice.kind === "retry" && !accepted.safe ? [choice.ref]
        : choice.kind === "resolve" && accepted.safe ? [...choice.refs].sort() : undefined
      if (!refs || (targets && (unsafe === accepted.safe || targets.join() !== refs.join()))) return this.drop(call)
      targets = refs
      unsafe = !accepted.safe
      for (const ref of refs) {
        const issue = this.current(review, ref)
        if (!issue) stale.add(ref)
        else evidence.set(issue, review)
      }
    }
    if (targets?.some(ref => investigated.has(ref))) return this.drop(call)
    for (const [issue, review] of evidence) {
      if (stale.has(issue.ref)) continue
      if (call.outcome === "completed" && targets?.includes(issue.ref)) this.remove(session, issue)
      else {
        const record = compactAttempt({ operation: review.operation, outcome: call.outcome === "completed" ? "investigated" : call.outcome,
          ...explanation(call.claim) }, chainLimits.entryBytes)
        const bytes = serializedBytes(record)
        if (this.bytes + bytes <= this.limits.payload) { this.bytes += bytes; this.append(issue, Object.freeze(record)) }
        else issue.omitted++
        issue.revision++
        session.revision++
      }
    }
    this.drop(call)
  }
  private drop(call: Call) {
    if (call.outcome === undefined) {
      // A gap can hide the decision on a single reviewed prerequisite. Keep
      // its identity until a fresh review binds it again or the call ends.
      const only = call.permissions.size === 1 ? call.permissions.values().next().value : undefined
      const rebind = only?.review && !only.decision && !only.review.approval
        && !call.veto && call.expires === undefined && call.tool && call.digest
        ? { permission: only.key, tool: call.tool, digest: call.digest } : undefined
      this.incompleteCall(call.key, call.sessionID, rebind)
    }
    this.calls.delete(call.key)
    for (const owner of call.permissions) {
      this.permissions.delete(owner.key)
      if (owner.review) {
        this.reviews.delete(owner.review.handle)
        this.bytes -= owner.review.bytes
      }
    }
    const session = call.session
    session?.calls.delete(call)
    if (session && !session.calls.size && !session.prompts.size && !session.reservations.size) this.sessions.delete(call.sessionID)
  }
  sweep(inventory?: readonly { sessionID: string; id: string }[]) {
    const now = this.now()
    const pending = inventory && new Set(inventory.map(({ sessionID, id }) => JSON.stringify([sessionID, id])))
    for (const call of this.calls.values()) {
      if (pending && call.expires === undefined && ![...call.permissions].some(item => pending.has(item.key)))
        call.expires = now + chainLimits.lifetime
      if (call.expires !== undefined && call.expires <= now) this.drop(call)
    }
  }
  /** Mode changes revoke closure proofs and unsent work. A dispatched reply
   * remains owned by its transaction while the confirmation stream is live. */
  invalidate(id?: string, preserveDispatched = false) {
    for (const [key, session] of this.sessions) if (!id || key === id || session.root === id)
      for (const ticket of session.reservations.keys())
        if (!preserveDispatched || ticket !== session.pending) ticket.settle(false)
    for (const call of this.calls.values()) if (!id || call.sessionID === id || call.session?.root === id) this.drop(call)
  }
  forget(id: string, moved = false) {
    this.invalidate(id)
    for (const [key, item] of this.incomplete) if (item.sessionID === id || (!moved && item.root === id)) this.incomplete.delete(key)
    for (const [key, session] of this.sessions) if (key === id || (!moved && session.root === id)) {
      for (const issue of [...session.issues]) this.remove(session, issue)
      for (const step of session.steps) this.bytes -= serializedBytes(step)
      this.buckets -= session.prompts.size
      this.sessions.delete(key)
    }
  }
  dispose() {
    this.stopped = true
    this.invalidate()
    this.sessions.clear()
    this.incomplete.clear()
    this.bytes = this.buckets = 0
  }
}
