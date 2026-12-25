import type { HostRequest } from "./host-types.js"
import type { AssessmentPreview, ReviewProgress, ReviewResult, ReviewTiming, VerdictProgress, VerdictResult } from "./types.js"
import type { Config, ReviewOptions } from "./config.js"
import { isDeepStrictEqual } from "node:util"
import { randomUUID } from "node:crypto"
import { withDeadline } from "./deadline.js"
import type { SessionModeGate } from "./session-mode.js"
import { SCANNER_INTERVAL_MS } from "./appearance.js"
import { reviewStage } from "./deadline.js"
import { reviewFailureText } from "./review-failure-text.js"
import { ReviewAdmission, type ReviewEvaluation } from "./review-admission.js"
import type { NativeApprovalTransport, NativeDecision } from "./host-permissions.js"
import { ApprovalTransaction } from "./approval-transaction.js"
import { normalizeSteering, renderSteering, steeringReady } from "./steering.js"
import type { ChainHandle, SteeringChains, SteeringTicket } from "./steering-chains.js"
import type { ChainSelection } from "./steering-selection.js"
import { displayText } from "./display-text.js"
export { displayText }

export type AutoApproval = { status: "countdown"; seconds: number } | { status: "waiting" | "checking" | "allowing" | "cancelled" | "failed" | "approved" }

export interface RequestIdentity { readonly id: string; readonly sessionID: string }

export interface View<R extends RequestIdentity = HostRequest> {
  request: R
  /** Identity of this review attempt. Viewer controls must name it. */
  review?: string
  status: "identifying" | "unidentified" | "analyzing" | "complete" | "unavailable" | "unrelated" | "suspended"
  assessment?: ReviewResult
  progress?: ReviewProgress
  error?: string
  autoApproval?: AutoApproval
  /** Decision of the armed automatic reply. reject is steering. */
  autoDecision?: NativeDecision
  /** Steering sent with an armed or dispatched automatic rejection. */
  steering?: string
  /** The completed Unsafe report qualifies for a steering rejection once native gates allow it. */
  steerable?: boolean
  approvalPendingConfirmed?: boolean
  /** Fast-mode dispatched review retained independently of native permission lifetime. */
  retained?: boolean
  resolved?: boolean
}

export type Evaluate<R extends RequestIdentity = HostRequest> = (request: R, signal: AbortSignal, onIdentified: () => void, onProgress: (progress: VerdictProgress) => void,
  execution?: { review: string; root?: string; attachChain?: (handle: ChainHandle) => void }) => ReviewEvaluation<VerdictResult | null>
interface Entry<R extends RequestIdentity = HostRequest> {
  view: View<R>; abort: AbortController; root?: string; gateRevision: number
  yolo?: object
  bypassReady?: boolean
  /** Holds the same pending request's cache during a fresh ancestry check. */
  previousModeRoot?: string
  suspension?: "mode" | "unavailable"
  cancelTimer?: () => void; deadline?: number; approvalAbort?: AbortController
  attempt: number; progressGeneration: number; pendingProgress?: ReviewProgress; cancelProgress?: () => void
  startedAt?: number; ratingAt?: number
  review: string
  approvalDispatched?: boolean
  /** Armed automatic decision and, for steering, the exact text that will be sent. */
  decision?: NativeDecision
  steering?: { reason: string; steering: string }
  chain?: ChainHandle
  selection?: ChainSelection
  armedSelection?: ChainSelection
  steeringFailed?: boolean
  approvalRefresh?: boolean
  /** Once started, real cancellation remains durable even between Safe ratings. */
  approvalArmed?: boolean
  /** The revoked reservation still owns its physical verification read. */
  approvalPaused?: boolean
  eligibilityPending?: boolean
  fastApproval?: "pending" | "confirmed"
  /** Pending-inventory disappearance is not native resolution authority. Exact native
   * resolution supersedes reconciliation and alone releases manual tombstones. */
  retainedResolution?: "resolved" | "reconciled"
}

export interface ApprovalClock {
  now(): number
  after(ms: number, callback: () => void): () => void
}
const clock: ApprovalClock = {
  now: () => performance.now(),
  after: (ms, callback) => { const timer = setTimeout(callback, ms); return () => clearTimeout(timer) },
}
const permissionResolved = Object.freeze({ reason: "permission resolved" })
const requestChanged = Object.freeze({ reason: "pending request changed" })
type Options = ReviewOptions & Partial<Pick<Config, "autoApprove" | "autoRejectSteering" | "maxSteeringRejections" | "fastMode" | "autoApproveDelaySeconds" | "stream">>
type ManualReason = "cancelled" | "failed" | "preparation-failed"
/** Host closures own admitted snapshots/location/epoch. The controller sees only
 * reviewer requests, never snapshot envelopes or projected requests. */
export interface NativeApproval<R extends RequestIdentity = HostRequest> extends NativeApprovalTransport<R> {
  /** Read only the request's session in native order. Never reconcile this result. */
  verify(signal: AbortSignal, request: R, decision: NativeDecision): Promise<readonly R[]>
  /** Only the inventory owner may commit a global refresh. */
  recover?(): Promise<void>
}
export interface NativePermissionReply { sessionID: string; requestID: string; decision: string }

export type ApprovalFact<R extends RequestIdentity = HostRequest> = { type: "dispatched" | "confirmed" | "settled"; request: R; automatic: boolean;
  yoloRoot?: string
  approval?: string; review?: string; result?: "not-sent" | "uncertain"
  /** Present only for steering rejections. Absent means a native once approval. */
  decision?: "reject"; steering?: string
  /** Exact native reject message, present only for steering rejections. */
  message?: string }
export type ApprovalObserver<R extends RequestIdentity = HostRequest> = (fact: ApprovalFact<R>) => unknown
export type ReviewLifecycleFact<R extends RequestIdentity = HostRequest> =
  | { type: "superseded"; request: R }
  | { type: "accepted"; request: R; result: ReviewResult; timing: ReviewTiming; root?: string; review: string; completedAt: number }
  | { type: "cancelled"; request: R; reason: "explicit" | "mode" }
  | { type: "removed"; request: R; reason: "resolved" | "reconciled" | "deleted" | "disposed" }
export type ReviewLifecycleObserver<R extends RequestIdentity = HostRequest> = (fact: ReviewLifecycleFact<R>) => unknown

/** Policy replacements carry manual decisions, never reports
 * or countdown deadlines. Pending requests receive a fresh review. */
export interface ControllerCheckpoint {
  manual: ReadonlyMap<string, ManualReason>
}

export interface ControllerOptions<R extends RequestIdentity = HostRequest> {
  /** Exact native identity exists, but mandatory request data is unavailable. */
  unavailable?: (request: R) => string | undefined
  checkpoint?: ControllerCheckpoint
  reviewOptions?: Options
  nativeApproval?: NativeApproval<R>
  clock?: ApprovalClock
  modes?: SessionModeGate
  yolo?: {
    active(): boolean
    token(root: string): object | undefined
    prepare(request: R, root: string, token: object, signal: AbortSignal): ReviewEvaluation<boolean>
  }
  /** Classification is host-owned. Missing predicates admit no review work. */
  candidate?: (request: R, options: ReviewOptions) => boolean
  /** Current server automation policy. False is a
   * recoverable wait, never cancellation. Rechecked at the native write boundary. */
  approvalReady?: (request: R, root: string | undefined) => boolean
  /** Managed decisions and potentially affected siblings need native controls. */
  manualOnly?: (request: R, decision: NativeDecision) => boolean
  onApproval?: ApprovalObserver<R>
  onLifecycle?: ReviewLifecycleObserver<R>
  chains?: Pick<SteeringChains, "eligible" | "pending" | "prepare" | "accepted" | "approval" | "settleApproval" | "replied" | "abandon">
  /** Native head of one session's own queue, including unreviewed blockers.
   * Other sessions progress independently. Missing, throwing or unavailable
   * observations never grant approval. */
  sessionHead?: (sessionID: string) => string | undefined
  /** Durable reservation immediately before the single native write. False means no write. */
  reserve?: (request: R, review: string) => boolean
  /** Durable record of an explicit cancellation before it is acknowledged. */
  cancelled?: (request: R, review: string) => boolean
}

/** Reviews remain advisory unless explicitly configured with a once-only writer. */
export class Controller<R extends RequestIdentity = HostRequest> {
  private entries = new Map<string, Entry<R>>()
  private stopped = false
  private version = 0
  private modeChanges = new Map<string, number>()
  private manual = new Map<string, ManualReason>()
  private workers = new Set<Promise<unknown>>()
  private admission = new ReviewAdmission()
  private approvalTransactions = new Set<ApprovalTransaction<R>>()
  private approvalWorkers = new Set<Promise<unknown>>()
  private approvalRead?: Promise<readonly R[]>
  private reconciliation = 0
  private reconciliationPublished = false
  private releasedRoots = new Set<string>()
  private options: Options
  private nativeApproval?: NativeApproval<R>
  private time: ApprovalClock
  private modes?: SessionModeGate
  private yolo?: ControllerOptions<R>["yolo"]
  private candidate: NonNullable<ControllerOptions<R>["candidate"]>
  private approvalReady?: ControllerOptions<R>["approvalReady"]
  private manualOnly?: ControllerOptions<R>["manualOnly"]
  private approvalObserver?: ApprovalObserver<R>
  private lifecycleObserver?: ReviewLifecycleObserver<R>
  private unavailable?: ControllerOptions<R>["unavailable"]
  private chains?: ControllerOptions<R>["chains"]
  private sessionHead?: ControllerOptions<R>["sessionHead"]
  private reserve?: ControllerOptions<R>["reserve"]
  private cancelRecord?: ControllerOptions<R>["cancelled"]
  constructor(private evaluate: Evaluate<R>, private changed: ((views: View<R>[]) => void) | { invalidate(): void },
    { reviewOptions = { reviewBash: true, reviewEdits: true }, nativeApproval, clock: time = clock, modes,
      onApproval, onLifecycle, candidate = () => false, approvalReady, checkpoint, unavailable, chains,
      sessionHead, reserve, cancelled, manualOnly, yolo }: ControllerOptions<R> = {}) {
    this.yolo = yolo
    this.manualOnly = manualOnly
    this.unavailable = unavailable
    this.chains = reviewOptions.autoRejectSteering ? chains : undefined
    this.sessionHead = sessionHead
    this.reserve = reserve
    this.cancelRecord = cancelled
    this.manual = new Map(checkpoint?.manual)
    this.options = reviewOptions
    this.nativeApproval = nativeApproval
    this.time = time
    this.modes = modes
    this.candidate = candidate
    this.approvalReady = approvalReady
    this.approvalObserver = onApproval
    this.lifecycleObserver = onLifecycle
  }
  get revision() { return this.version }
  invalidateVerification() { this.version++ }
  interruptApprovals(sessionID?: string, decision?: NativeDecision) {
    for (const transaction of this.approvalTransactions) {
      if (!transaction.dispatched || (decision && transaction.decision !== decision)) continue
      if (!sessionID || transaction.root === sessionID || transaction.request.sessionID === sessionID) transaction.abort()
    }
  }
  /** Reconciliation publishes synchronous facts and one final server snapshot revision. */
  get reconciling() { return this.reconciliation > 0 }
  get views(): View<R>[] {
    return [...this.entries.values()].map(entry => {
      if (!entry.approvalDispatched && !this.manual.has(entry.view.request.id) && this.managed(entry))
        return { ...entry.view, autoApproval: { status: "failed" }, approvalPendingConfirmed: true, steerable: undefined, steering: undefined }
      if (this.manual.get(entry.view.request.id) !== "preparation-failed") return entry.view
      // The missing record fences any write. It is a visible decision failure
      // only while the verdict qualifies for a configured automatic decision.
      if (this.automatic(entry)) return { ...entry.view, autoApproval: { status: "failed" } }
      return { ...entry.view, approvalPendingConfirmed: undefined }
    })
  }
  /** The resolved conversation root of a pending request, once its ancestry read completed. */
  root(requestID: string): string | undefined { return this.entries.get(requestID)?.root }
  get pendingViews() { return this.views.filter(view => !view.resolved) }
  modeRoots() {
    const roots = new Set<string>()
    for (const entry of this.entries.values()) {
      const root = entry.root ?? entry.previousModeRoot
      if (root && !entry.view.resolved && entry.view.status !== "unrelated") roots.add(root)
    }
    return roots
  }
  private releaseMode(root?: string) {
    if (!root || !this.modes?.forget) return
    if (this.reconciling) this.releasedRoots.add(root)
    else if (!this.modeRoots().has(root)) this.modes.forget(root)
  }
  checkpoint(): ControllerCheckpoint {
    return { manual: new Map(this.manual) }
  }
  private publish() {
    if (this.stopped) return
    if (this.reconciling) { this.reconciliationPublished = true; return }
    if (typeof this.changed === "function") this.changed(this.views)
    else this.changed.invalidate()
  }
  private approvalFact(fact: ApprovalFact<R>) {
    if (this.stopped) return
    try { void Promise.resolve(this.approvalObserver?.(fact)).catch(() => {}) } catch {}
  }
  private lifecycleFact(fact: ReviewLifecycleFact<R>) {
    try { void Promise.resolve(this.lifecycleObserver?.(fact)).catch(() => {}) } catch {}
  }
  private abandon(entry: Entry<R>) {
    if (!entry.chain) return
    try { this.chains?.abandon(entry.chain) } catch { /* Already manual. */ }
    entry.chain = undefined
  }

  /** Automatic replies require the head of this request's own session. */
  private headFor(entry: Entry<R>) {
    try { return this.sessionHead?.(entry.view.request.sessionID) }
    catch { return undefined }
  }

  /** Local state is already switched; invalidate snapshots before any publication. */
  modeChanged(root: string, reason: "mode" | "unavailable" = "mode") {
    if (this.stopped) return
    if (reason === "mode" && this.yolo?.token(root)) {
      this.invalidateVerification()
      return
    }
    this.modeChanges.set(root, ++this.version)
    for (const entry of this.entries.values()) if (entry.root === root) this.suspend(entry, reason)
    this.publish()
  }

  /** Replace only unsent work. A mode switch is not a durable Cancel. The
   * next accepted inventory supplies fresh request identities and attempts. */
  yoloChanged(root: string) {
    if (this.stopped) return
    this.version++
    for (const [id, entry] of this.entries) {
      if (entry.approvalDispatched) continue
      // Categories excluded before ancestry resolution must get another
      // chance to resolve their root when a grant becomes available.
      if (entry.root !== root && (entry.root !== undefined || entry.view.status !== "unrelated")) continue
      if (entry.root === root && this.manualOnly?.(entry.view.request, "once") && !this.manual.has(id)) this.manual.set(id, "failed")
      entry.cancelTimer?.()
      this.clearProgress(entry)
      entry.approvalAbort?.abort()
      entry.abort.abort()
      this.abandon(entry)
      this.entries.delete(id)
      this.lifecycleFact({ type: "superseded", request: entry.view.request })
    }
    this.releaseMode(root)
    this.publish()
  }

  private suspend(entry: Entry<R>, reason: "mode" | "unavailable" = "mode") {
    // A dispatched fast approval cannot be unsent. Finish its acknowledgement and
    // assessment even if review is disabled while the POST is settling.
    if (entry.fastApproval) return
    const id = entry.view.request.id
    const state = entry.view.autoApproval?.status
    if (reason === "mode" && entry.approvalArmed && !this.manual.has(id) && !entry.approvalDispatched) {
      try { this.cancelRecord?.(entry.view.request, entry.review) } catch { /* The local checkpoint still fences dispatch. */ }
      this.lifecycleFact({ type: "cancelled", request: entry.view.request, reason: "mode" })
    }
    const uncertain = state === "failed" || (state === "allowing" && entry.approvalDispatched)
    if (uncertain || (reason === "mode" && (state || entry.approvalArmed))) this.manual.set(id, uncertain ? "failed" : "cancelled")
    entry.cancelTimer?.()
    this.clearProgress(entry)
    entry.approvalAbort?.abort()
    entry.abort.abort()
    this.abandon(entry)
    entry.suspension = reason
    entry.view = { request: entry.view.request, status: "suspended",
      // Suspension hides the report, but cannot turn an uncertain/dispatched
      // approval into a confirmed manual wait. Read-only reconciliation still
      // owns that confirmation, and the existing tombstone still forbids retry.
      ...(uncertain ? { autoApproval: { status: "failed" as const },
        ...(state === "failed" && entry.view.approvalPendingConfirmed ? { approvalPendingConfirmed: true } : {}) } : {}),
    }
  }

  /** Fresh native observations wake waiting automation. The policy getter still
   * runs synchronously before writes. */
  refreshApprovalEligibility() {
    if (this.stopped || !this.approvalReady) return
    // One head observation per session is only a wake-up filter. Final eligibility
    // rechecks the head, so publication or reentrancy cannot admit a stale owner.
    const heads = new Map<string, string | undefined>()
    for (const entry of this.entries.values()) {
      this.refreshSteering(entry)
      if (!this.automatic(entry) || this.manual.has(entry.view.request.id)) continue
      const session = entry.view.request.sessionID
      if (!heads.has(session)) heads.set(session, this.headFor(entry))
      if (heads.get(session) !== entry.view.request.id) continue
      this.startApproval(entry)
      if (entry.view.autoApproval?.status === "waiting" && !entry.approvalAbort && !entry.approvalRefresh && this.eligible(entry)) {
        entry.view = { ...entry.view, autoApproval: { status: "countdown", seconds: this.countdownSeconds(entry) } }
        this.publish()
      }
      if (entry.view.autoApproval?.status === "countdown" && !entry.cancelTimer && !entry.approvalAbort
        && !entry.approvalRefresh && this.eligible(entry)) this.schedule(entry)
    }
  }

  /** A stale selection is terminal for this report. A pending send for a
   * different issue may merely defer the same selection until settlement. */
  private refreshSteering(entry: Entry<R>) {
    if (!this.chains || entry.approvalDispatched || this.manual.has(entry.view.request.id)
      || !this.active(entry) || entry.view.resolved) return
    if (this.automatic(entry) === "reject") {
      if (entry.view.status === "complete" && !entry.view.steerable) {
        entry.view = { ...entry.view, steerable: true }
        this.publish()
      }
      return
    }
    if (entry.decision !== "reject" && !entry.view.steerable) return
    try { if (this.chains.pending(entry.view.request.sessionID)) return } catch { /* Deny steering. */ }
    entry.cancelTimer?.()
    entry.cancelTimer = undefined
    entry.approvalRefresh = false
    this.pauseRating(entry)
    entry.view = { ...entry.view, steerable: undefined, autoApproval: undefined, autoDecision: undefined, steering: undefined }
    this.publish()
  }

  private countdownSeconds(entry: Entry<R>, limit = this.options.autoApproveDelaySeconds ?? 15) {
    return Math.min(limit, Math.max(0, Math.ceil((entry.deadline! - this.time.now()) / 1000)))
  }

  /** Rating and settlement may start work only under fresh native policy. */
  private startApproval(entry: Entry<R>) {
    if (entry.view.autoApproval || entry.approvalAbort || entry.approvalRefresh || !this.eligible(entry)) return
    entry.approvalArmed = true
    entry.decision = this.automatic(entry)
    entry.steering = entry.decision === "reject" ? this.steeringText(entry) : undefined
    entry.armedSelection = entry.decision === "reject" ? entry.selection : undefined
    entry.view = { ...entry.view, autoDecision: entry.decision, steering: entry.steering?.steering }
    if (entry.yolo || this.options.fastMode) {
      entry.view = { ...entry.view, autoApproval: { status: "checking" } }
      this.publish()
      void this.approveNow(entry.view.request.id, true)
      return
    }
    const seconds = this.options.autoApproveDelaySeconds ?? 15
    // A short initial grace makes the starting value observable without adding
    // a full second. Zero remains an immediate attempt.
    if (entry.deadline === undefined)
      entry.deadline = this.time.now() + seconds * 1000 + (seconds > 0 ? 200 : 0)
    entry.view = { ...entry.view, autoApproval: { status: "countdown", seconds: this.countdownSeconds(entry, seconds) } }
    this.publish()
    // Even zero delay goes through the same cancellable single-flight path.
    this.schedule(entry)
  }

  /** A required decision record failed before the verdict. Keep the assessment
   * running and use the ordinary failed-approval state for manual attention. */
  failApprovalPreparation(id: string, review: string) {
    const entry = this.entries.get(id)
    if (!entry || entry.review !== review || !this.reviewing(entry) || entry.approvalArmed || this.manual.has(id)) return
    this.manual.set(id, "preparation-failed")
    this.publish()
  }

  /** Returns whether the cancellation was recorded durably. The in-memory
   * tombstone always holds, so a failed record can only delay recovery, never
   * dispatch. */
  cancelAutoApproval(id: string): boolean {
    const entry = this.entries.get(id)
    const manual = this.manual.get(id)
    // An unrecorded birth already blocks dispatch. An explicit Cancel may
    // still replace that preparation failure with a committed cancellation.
    if (manual && !(manual === "preparation-failed" && this.cancelRecord)) return false
    if (!entry || !this.active(entry) || entry.view.resolved || entry.approvalDispatched
      || (!entry.approvalArmed && !this.automatic(entry))) return false
    let durable = true
    if (this.cancelRecord) { try { durable = this.cancelRecord(entry.view.request, entry.review) } catch { durable = false } }
    if (manual && !durable) return false
    this.lifecycleFact({ type: "cancelled", request: entry.view.request, reason: "explicit" })
    entry.cancelTimer?.()
    entry.cancelTimer = undefined
    entry.approvalAbort?.abort()
    const decision = entry.view.autoDecision ?? this.automatic(entry)
    this.manual.set(id, "cancelled")
    entry.view = { ...entry.view, autoDecision: decision, autoApproval: { status: "cancelled" } }
    this.publish()
    return durable
  }

  private active(entry: Entry<R>) {
    return !this.stopped && !entry.abort.signal.aborted && this.entries.get(entry.view.request.id) === entry
  }

  private reviewing(entry: Entry<R>) {
    return this.active(entry) && entry.view.status === "analyzing"
      && (!!entry.fastApproval || !this.modes || (entry.root !== undefined && this.modes.enabled(entry.root)
        && (this.modeChanges.get(entry.root) ?? 0) <= entry.gateRevision))
  }

  private clearProgress(entry: Entry<R>) {
    entry.progressGeneration++
    entry.cancelProgress?.()
    entry.cancelProgress = undefined
    entry.pendingProgress = undefined
  }

  private progress(entry: Entry<R>, value: VerdictProgress) {
    if (!this.reviewing(entry) || !Number.isSafeInteger(value.attempt) || value.attempt < 0 || value.attempt < entry.attempt) return
    // Retrieval precedes the first verdict attempt (ordinal -1) and never advances
    // ordinals; that attempt's ordinary start then replaces the retrieval phase.
    if (value.phase === "retrieving" || value.phase === "retrieval-retrying" || value.phase === "asking") {
      if (value.attempt !== 0 || entry.attempt !== -1 || entry.view.progress?.phase === value.phase) return
      entry.view = { ...entry.view, progress: { attempt: 0, phase: value.phase } }
      this.publish()
      return
    }
    // Reasoning before any answer text of the current streamed attempt. The first
    // report preview of that attempt replaces it.
    if (value.phase === "thinking") {
      const current = entry.view.progress
      if (this.options.stream !== true || value.attempt !== entry.attempt || current?.attempt !== value.attempt
        || (current.phase !== "evaluating" && current.phase !== "retrying")) return
      entry.view = { ...entry.view, progress: { attempt: value.attempt, phase: "thinking" } }
      this.publish()
      return
    }
    if (value.attempt > entry.attempt) {
      // Only an explicit attempt start can advance the generation. Delayed chunks
      // from an old attempt cannot restart it or clear a newer report.
      if (value.attempt !== entry.attempt + 1 || value.phase !== (value.attempt ? "retrying" : "evaluating")) return
      this.clearProgress(entry)
      entry.attempt = value.attempt
      entry.selection = undefined
      entry.ratingAt = undefined
      entry.view = { ...entry.view, progress: { attempt: value.attempt, phase: value.phase } }
      this.pauseRating(entry)
      this.publish()
      return
    }
    if (value.phase !== "streaming" || this.options.stream !== true) return
    if (!value.preview) {
      this.clearProgress(entry)
      entry.selection = undefined
      entry.view = { ...entry.view, progress: { attempt: value.attempt, phase: value.phase } }
      this.pauseRating(entry)
      this.publish()
      return
    }
    const source = value.preview, preview: AssessmentPreview = {}
    const selection = source.chainComplete ? source.chain : undefined
    const changed = !isDeepStrictEqual(entry.selection, selection)
    entry.selection = selection
    if (typeof source.safe === "boolean") preview.safe = source.safe
    for (const key of ["reason", "steering", "desc"] as const) if (typeof source[key] === "string") preview[key] = source[key]
    for (const key of ["reasonComplete", "steeringComplete"] as const) if (source[key] === true) preview[key] = true
    if (typeof preview.safe === "boolean" && entry.ratingAt === undefined) entry.ratingAt = this.time.now()
    entry.pendingProgress = { attempt: value.attempt, phase: "streaming", preview }
    const current = entry.view.progress?.preview
    const ready = !!steeringReady(preview, false)
    if (changed || preview.safe !== current?.safe || ready !== !!steeringReady(current, false)) {
      const desc = current?.desc
      const { desc: _, ...rating } = preview
      entry.view = { ...entry.view, progress: { attempt: value.attempt, phase: "streaming",
        preview: { ...rating, ...(desc === undefined ? {} : { desc }) } } }
      if (!this.matches(entry)) this.pauseRating(entry)
      this.publish() // Rating and steering readiness are immediate; text remains on the coalesced cadence.
      if (this.options.fastMode) this.startApproval(entry)
    }
    if (!this.reviewing(entry) || entry.cancelProgress || !entry.pendingProgress) return
    const generation = entry.progressGeneration
    const attempt = entry.attempt
    entry.cancelProgress = this.time.after(SCANNER_INTERVAL_MS, () => {
      if (!this.reviewing(entry) || entry.progressGeneration !== generation || entry.attempt !== attempt) return
      entry.cancelProgress = undefined
      const progress = entry.pendingProgress
      entry.pendingProgress = undefined
      if (progress) { entry.view = { ...entry.view, progress }; this.publish() }
    })
  }

  private safe(entry: Entry<R>) {
    return entry.view.status === "complete" ? entry.view.assessment?.safe === true
      : this.options.fastMode === true && entry.view.status === "analyzing" && entry.view.progress?.preview?.safe === true
  }

  /** Complete Unsafe reason and steering, or a fast-mode preview with both closed. */
  private steeringText(entry: Entry<R>) {
    if (entry.view.status === "complete") return steeringReady(entry.view.assessment, true)
    return this.options.fastMode === true && entry.view.status === "analyzing" ? steeringReady(entry.view.progress?.preview, false) : undefined
  }

  /** The automatic reply this entry qualifies for now, before native gates. */
  private automatic(entry: Entry<R>): NativeDecision | undefined {
    if (entry.yolo) return entry.bypassReady ? "once" : undefined
    if (this.options.autoApprove === true && this.safe(entry)) return "once"
    if (!entry.steeringFailed && this.chains && entry.chain && this.nativeApproval?.reject && this.steeringText(entry)) {
      try { if (this.chains.eligible(entry.chain, entry.selection, this.options.maxSteeringRejections ?? 1)) return "reject" }
      catch { /* A failed policy cannot authorize a rejection. */ }
    }
  }

  /** Still qualifies for the armed decision (or any decision before arming). */
  private matches(entry: Entry<R>) {
    const decision = this.automatic(entry)
    if (!decision || (entry.decision && entry.decision !== decision)) return false
    return entry.decision !== "reject" || (isDeepStrictEqual(entry.armedSelection, entry.selection)
      && isDeepStrictEqual(entry.steering, this.steeringText(entry)))
  }

  private managed(entry: Entry<R>) {
    const decision = this.automatic(entry)
    return !!decision && this.manualOnly?.(entry.view.request, decision)
  }

  private approvalState(entry: Entry<R>): "pending" | "ready" {
    if (!this.nativeApproval || !this.sessionHead || !this.approvalReady || !this.active(entry) || entry.view.resolved || this.managed(entry)
      || entry.fastApproval || (!entry.yolo && this.options.autoApprove !== true && this.options.autoRejectSteering !== true)
      || (this.modes && (!entry.root || this.yolo?.token(entry.root) !== entry.yolo
        || !this.modes.enabled(entry.root)))) return "pending"
    try {
      // Mode-less controllers have no ancestry provider and treat sessions independently.
      const root = this.modes ? entry.root : entry.view.request.sessionID
      if (!root || this.headFor(entry) !== entry.view.request.id) return "pending"
      return this.approvalReady(entry.view.request, root) ? "ready" : "pending"
    } catch { return "pending" }
  }

  private eligible(entry: Entry<R>) {
    if (this.manual.has(entry.view.request.id) || entry.approvalPaused || !this.matches(entry)) return false
    const state = this.approvalState(entry)
    return state === "ready"
  }

  /** Rating rejection revokes the reservation, even if Safe returns before its GET.
   * Keep the armed lifetime so explicit Cancel remains durable. */
  private pauseRating(entry: Entry<R>) {
    if (!entry.approvalArmed || entry.approvalDispatched || this.manual.has(entry.view.request.id)) return
    if (entry.view.status !== "analyzing") {
      // A terminal non-Safe result needs manual attention now, independently of
      // a timed-out GET. Retain the read/token and armed lifetime through actual
      // settlement, but stop displaying or reconciling an automation wait.
      entry.approvalRefresh = false
      entry.approvalPaused = !!entry.approvalAbort
      entry.approvalAbort?.abort()
      entry.decision = undefined; entry.steering = undefined
      entry.view = { ...entry.view, autoApproval: undefined, autoDecision: undefined, steering: undefined }
      return
    }
    // Repeated parser clears and retry starts revoke only the current rating.
    if (entry.approvalPaused || !entry.view.autoApproval) return
    entry.approvalPaused = !!entry.approvalAbort
    entry.approvalAbort?.abort()
    if (!entry.approvalRefresh) { entry.decision = undefined; entry.steering = undefined }
    entry.view = { ...entry.view, autoApproval: entry.approvalRefresh ? { status: "checking" } : undefined,
      ...(entry.approvalRefresh ? {} : { autoDecision: undefined, steering: undefined }) }
  }

  private approvalEligible(entry: Entry<R>) {
    const state = this.approvalState(entry)
    if (state === "pending") entry.eligibilityPending = true
    else if (!this.matches(entry)) this.pauseRating(entry)
    return this.eligible(entry)
  }

  /** Do not await noncooperative I/O in the caller, or release its reservation on
   * timeout. The callback runs only after the physical slot has actually settled. */
  private afterApprovalRead(entry: Entry<R>, abort: AbortController, run: () => void | Promise<void>): Promise<void> {
    const settled = async () => {
      if (entry.approvalAbort !== abort || !this.active(entry) || this.manual.has(entry.view.request.id)) return
      await run()
    }
    if (this.approvalRead) {
      void this.approvalRead.then(settled, settled).catch(() => {})
      return Promise.resolve()
    }
    return settled()
  }

  private async recoverApproval(entry: Entry<R>, abort: AbortController) {
    await this.afterApprovalRead(entry, abort, async () => {
      // Invalidate polls started before physical settlement. The inventory
      // owner alone reads and commits recovery data.
      ++this.version
      entry.approvalAbort = undefined
      entry.approvalPaused = false
      await this.nativeApproval?.recover?.().catch(() => {})
    })
  }

  private schedule(entry: Entry<R>) {
    if (!this.active(entry) || entry.view.autoApproval?.status !== "countdown" || entry.cancelTimer) return
    const remaining = Math.max(0, entry.deadline! - this.time.now())
    // Wake at the next displayed-second boundary, including the initial grace,
    // rather than letting a fixed one-second polling cadence lag behind it.
    const next = remaining > 0 ? remaining - (Math.ceil(remaining / 1000) - 1) * 1000 : 0
    entry.cancelTimer = this.time.after(next, () => {
      entry.cancelTimer = undefined
      if (!this.active(entry) || entry.view.autoApproval?.status !== "countdown") return
      const eligible = this.approvalEligible(entry)
      if (this.manual.has(entry.view.request.id) || !entry.view.autoApproval) return
      const seconds = this.countdownSeconds(entry)
      if (entry.view.autoApproval.seconds !== seconds) {
        entry.view = { ...entry.view, autoApproval: { status: "countdown", seconds } }
        this.publish()
      }
      if (seconds === 0) {
        // No polling loop or grace restart while waiting for native eligibility.
        if (eligible) void this.approveNow(entry.view.request.id, true)
        else {
          entry.view = { ...entry.view, autoApproval: { status: "waiting" } }
          this.publish()
        }
        return
      }
      this.schedule(entry)
    })
  }

  /** A deadline can stop waiting, but only actual list settlement frees the slot. */
  private async verifyHead(signal: AbortSignal, entry: Entry<R>) {
    while (this.approvalRead) {
      await this.approvalRead.catch(() => {})
      reviewStage(signal, "Approval verification")
    }
    reviewStage(signal, "Approval verification")
    const read = this.nativeApproval!.verify(signal, entry.view.request, entry.decision ?? "once")
    this.approvalRead = read
    try { return (await read)[0] }
    finally { if (this.approvalRead === read) this.approvalRead = undefined }
  }

  /** Whether an expedite control would start a dispatch attempt right now. */
  expeditable(id: string): boolean {
    const entry = this.entries.get(id)
    return !!entry && !!this.nativeApproval && !entry.approvalRefresh && entry.view.autoApproval?.status === "countdown" && this.approvalEligible(entry)
  }

  /** The transaction calls this guard again after asynchronous native preparation.
   * The ledger reservation and invocation follow synchronously. */
  private admissionPolicy(entry: Entry<R>, revision: number, verified: R, transaction: ApprovalTransaction<R>,
    automatic: boolean, attempt: number, ticket?: SteeringTicket) {
    const { id } = entry.view.request
    return {
      guard: () => {
        if (!this.approvalEligible(entry) || revision !== this.version || entry.attempt !== attempt
          || entry.decision !== transaction.decision) return false
        if (transaction.decision === "reject") {
          try { if (!ticket || ticket.approval !== transaction.approval || ticket.attempt !== attempt || !ticket.valid()) return false }
          catch { entry.steeringFailed = true; return false }
        }
        if (!isDeepStrictEqual(verified, entry.view.request)) throw requestChanged
        return true
      },
      reserve: () => {
        try { return !this.reserve || this.reserve(entry.view.request, entry.review) }
        catch { return false }
      },
      dispatch: () => {
        this.manual.set(id, "failed")
        entry.approvalDispatched = true
        if (ticket) ticket.dispatch()
        else if (entry.chain) {
          try { this.chains?.approval(entry.chain, transaction.approval, attempt) }
          catch { this.abandon(entry) }
        }
        if (!entry.yolo && this.options.fastMode && automatic) {
          entry.fastApproval = "pending"
          entry.view = { ...entry.view, retained: true }
        }
      },
      dispatched: () => {
        if (this.active(entry) && entry.view.autoApproval?.status === "checking") {
          entry.view = { ...entry.view, autoApproval: { status: "allowing" } }
          this.publish()
        }
      },
      confirming: () => {
        if (entry.fastApproval && this.active(entry)) {
          entry.fastApproval = "confirmed"
          entry.retainedResolution = "resolved"
          entry.view = { ...entry.view, resolved: true, autoApproval: { status: "approved" } }
        }
      },
      confirmed: () => {
        if (entry.fastApproval && this.active(entry)) { this.publish(); this.finishFast(entry) }
      },
    }
  }

  private async settleManual(entry: Entry<R>) {
    const id = entry.view.request.id
    if (entry.fastApproval) {
      entry.fastApproval = undefined
      if (entry.retainedResolution) { this.replied(id, true, entry.retainedResolution); return }
      entry.view = { ...entry.view, retained: undefined }
    }
    this.manual.set(id, "failed")
    entry.view = { ...entry.view, autoApproval: { status: "failed" } }
    if (entry.yolo) entry.view = { ...entry.view, status: "unrelated" }
    else if (entry.root !== undefined && this.modes && !this.modes.enabled(entry.root)) this.suspend(entry)
    this.publish()
    // An uncertain outcome can trigger a read, never another write.
    if (!this.approvalRead) await this.nativeApproval?.recover?.().catch(() => {})
  }

  async approveNow(id: string, automatic = false) {
    const entry = this.entries.get(id)
    if (!entry || !this.nativeApproval || entry.approvalRefresh || !(entry.view.autoApproval?.status === "countdown"
      || ((entry.yolo || this.options.fastMode) && automatic && entry.view.autoApproval?.status === "checking" && !entry.approvalAbort))) return
    if (!this.approvalEligible(entry)) return
    entry.cancelTimer?.()
    entry.cancelTimer = undefined
    const abort = entry.approvalAbort = new AbortController()
    entry.eligibilityPending = false
    entry.view = { ...entry.view, autoApproval: { status: "checking" } }
    this.publish()
    const decision = entry.decision ?? "once", steering = entry.steering
    const approval = randomUUID(), attempt = entry.attempt, handle = entry.chain
    let ticket: SteeringTicket | undefined, feedback: { message: string; text: string } | undefined
    if (decision === "reject") {
      try {
        if (steering && handle && this.chains) {
          const normalized = normalizeSteering(steering.reason, steering.steering)
          ticket = this.chains.prepare(handle, entry.selection, this.options.maxSteeringRejections ?? 1, approval, attempt, normalized)
          if (ticket) feedback = { message: renderSteering(normalized, ticket.ref), text: steering.steering }
        }
      } catch { /* Missing or failed preparation leaves the report manual. */ }
      if (!feedback) {
        ticket?.settle(false)
        entry.steeringFailed = true
        entry.approvalAbort = undefined
        this.refreshSteering(entry)
        return
      }
    }
    const transaction = new ApprovalTransaction(entry.view.request, entry.root, entry.review, automatic, permissionResolved,
      fact => this.approvalFact(entry.yolo ? { ...fact, yoloRoot: entry.root } : fact), decision, feedback, confirmed => {
        if (ticket) ticket.settle(confirmed)
        else if (handle) this.chains?.settleApproval(handle, approval, confirmed)
        if (handle) queueMicrotask(() => this.refreshApprovalEligibility())
      }, approval)
    this.approvalTransactions.add(transaction)
    try {
      await withDeadline(AbortSignal.any([entry.abort.signal, abort.signal]), 5000, async (signal) => {
        // Three sequential reads bound churn without accepting a stale snapshot
        // or replenishing the original five-second read/write budget.
        for (let reads = 0; reads < 3; reads++) {
          reviewStage(signal, "Approval verification")
          if (!this.approvalEligible(entry)) return
          const revision = this.version
          const current = await this.verifyHead(signal, entry)
          reviewStage(signal, "Approval verification")
          if (!this.approvalEligible(entry)) return
          if (revision !== this.version) continue
          if (current?.id !== id) {
            entry.approvalRefresh = true
            await this.recoverApproval(entry, abort)
            return
          }
          if (!isDeepStrictEqual(current, entry.view.request)) throw requestChanged
          const verified = structuredClone(current)
          if (!this.approvalEligible(entry)) return
          const admission = this.admissionPolicy(entry, revision, verified, transaction, automatic, attempt, ticket)
          const write = transaction.submit(signal, this.nativeApproval!, admission)
            .finally(() => { if (transaction.dispatched) this.approvalTransactions.delete(transaction) })
          this.approvalWorkers.add(write)
          void write.then(() => this.approvalWorkers.delete(write), () => this.approvalWorkers.delete(write))
          await write
          signal.throwIfAborted()
          if (transaction.dispatched) return
          if (transaction.state === "not-sent" && this.active(entry) && !this.manual.has(id)) {
            if (entry.yolo && revision === this.version && this.eligible(entry)) {
              // The head was stable but final invocation verification failed.
              // Return it to native attention instead of silently checking forever.
              await this.settleManual(entry)
              return
            }
            entry.approvalRefresh = true
            entry.view = { ...entry.view, autoApproval: { status: "checking" } }
            this.publish()
          }
          if (entry.approvalRefresh) return
          if (!this.approvalEligible(entry)) return
          entry.view = { ...entry.view, autoApproval: { status: "checking" } }
          this.publish()
        }
        // Exhausted stale snapshots are neither cancellation nor uncertain writes.
        // Stay silent until ordinary fresh reconciliation releases this reservation.
        // Repeated eligibility wakes and controls cannot create an unbounded verification loop.
        if (this.active(entry)) {
          entry.approvalRefresh = true
          entry.view = { ...entry.view, autoApproval: { status: "checking" } }
          this.publish()
        }
      })
    } catch (error) {
      // A native reply may abort our in-flight HTTP response after accepting it.
      if (!this.active(entry) || entry.view.autoApproval?.status === "cancelled") return
      if (!transaction.dispatched && error !== requestChanged && !this.manual.has(id)) {
        if (entry.approvalPaused) return
        entry.approvalRefresh = true
        entry.view = { ...entry.view, autoApproval: { status: "checking" } }
        this.publish()
        await this.recoverApproval(entry, abort)
        return
      }
      await this.settleManual(entry)
    } finally {
      if (!transaction.dispatched) {
        transaction.finish()
        this.approvalTransactions.delete(transaction)
        if (decision === "reject") this.refreshSteering(entry)
        if (entry.approvalPaused) await this.afterApprovalRead(entry, abort, () => {
          entry.approvalAbort = undefined
          entry.approvalPaused = false
          if ((entry.yolo || this.options.fastMode) && !entry.approvalRefresh) this.startApproval(entry)
        })
        else if (!entry.approvalRefresh && entry.approvalAbort === abort) entry.approvalAbort = undefined
        // Exhausted churn has already settled its reads, but still needs a poll.
        else if (entry.approvalRefresh && entry.approvalAbort === abort && !this.approvalRead) {
          entry.approvalAbort = undefined
          void this.nativeApproval.recover?.().catch(() => {})
        }
        if (entry.eligibilityPending && !entry.approvalAbort && !entry.approvalRefresh && this.active(entry)
          && !this.manual.has(id) && this.automatic(entry)) {
          entry.eligibilityPending = false
          entry.view = { ...entry.view, autoApproval: entry.yolo || this.options.fastMode ? undefined : { status: "countdown",
            seconds: this.countdownSeconds(entry) } }
          this.publish()
          // Only a fresh synchronous proof can resume. Preserve the original end.
          if (this.eligible(entry)) {
            if (entry.yolo || this.options.fastMode) this.startApproval(entry)
            else this.schedule(entry)
          }
        }
      }
    }
  }

  asked(request: R) {
    this.startRequest(request)
  }

  private startRequest(request: R, previousModeRoot?: string) {
    if (this.stopped || this.entries.has(request.id)) return
    this.version++
    const error = this.unavailable?.(request)
    const enabled = !!error || this.candidate(request, this.options)
    const manual = this.manual.get(request.id)
    const review = randomUUID()
    const entry: Entry<R> = {
      abort: new AbortController(),
      review,
      attempt: -1, progressGeneration: 0,
      gateRevision: this.version,
      previousModeRoot,
      view: {
        request,
        review,
        status: enabled || this.yolo?.active() ? "identifying" : "unrelated",
        ...(manual === "cancelled" || manual === "failed" ? { autoApproval: { status: manual } } : {}),
      },
    }
    this.entries.set(request.id, entry)
    this.publish()
    if (entry.view.status === "unrelated") { this.releaseMode(previousModeRoot); return }
    const active = () => !this.stopped && !entry.abort.signal.aborted && this.entries.get(request.id) === entry
    const worker = Promise.resolve().then(async () => {
      entry.abort.signal.throwIfAborted()
      if (this.modes) {
        try {
          const root = await this.modes.root(request.sessionID, entry.abort.signal)
          if (!active()) return null
          entry.root = root
          entry.previousModeRoot = undefined
          if (previousModeRoot !== root) this.releaseMode(previousModeRoot)
          await this.modes.load(root, entry.abort.signal)
          if (!active()) return null
          const token = this.yolo?.token(root)
          if (token && this.yolo && this.modes.enabled(root)) {
            entry.yolo = token
            if (error || this.manual.has(request.id) || this.manualOnly?.(request, "once")) return null
            const prepare = this.yolo.prepare
            const ready = await this.admission.run(root, entry.abort.signal, () => prepare(request, root, token, entry.abort.signal))
              .catch(() => false)
            if (active() && ready && token === this.yolo.token(root)) {
              entry.bypassReady = true
              this.startApproval(entry)
            }
            return null
          }
          if (!enabled) return null
          if (!this.modes.enabled(root) || (this.modeChanges.get(root) ?? 0) > entry.gateRevision) {
            this.suspend(entry); this.publish(); return null
          }
        } catch {
          if (active()) {
            entry.previousModeRoot = undefined
            this.releaseMode(previousModeRoot)
            this.suspend(entry, "unavailable"); this.publish()
          }
          return null
        }
      }
      if (error) throw Error(error)
      return this.admission.run(entry.root ?? request.sessionID, entry.abort.signal, () => {
        if (!active()) return Promise.resolve(null)
        if (this.modes && (!this.modes.enabled(entry.root!) || (this.modeChanges.get(entry.root!) ?? 0) > entry.gateRevision)) {
          this.suspend(entry); this.publish(); return Promise.resolve(null)
        }
        entry.startedAt = this.time.now()
        return this.evaluate(request, entry.abort.signal, () => {
          // A timed-out evaluator may still call back after its review has settled.
          if (active() && (entry.view.status === "identifying" || entry.view.status === "analyzing")) {
            entry.view = { ...entry.view, status: "analyzing" }; this.publish()
          }
        }, (progress) => this.progress(entry, progress), { review: entry.review, root: entry.root,
          ...(this.chains && { attachChain: (handle: ChainHandle) => {
            if (!this.reviewing(entry) || entry.chain || entry.attempt >= 0 || handle.review !== entry.review)
              throw Error("Steering review unavailable")
            entry.chain = handle
          } }) })
      })
    }).then((verdict) => {
      this.clearProgress(entry)
      if (active()) {
        if (entry.bypassReady) return
        let assessment: ReviewResult | null = verdict
        if (verdict) {
          entry.selection = verdict.chain
          if ("chain" in verdict) {
            const { chain: _, ...report } = verdict
            assessment = report
          }
          if (entry.chain) {
            try { this.chains?.accepted(entry.chain, verdict.safe, verdict.chain, entry.attempt) }
            catch { this.abandon(entry) }
          }
        } else this.abandon(entry)
        entry.view = assessment ? { ...entry.view, status: "complete", assessment, progress: undefined }
          : { ...entry.view, status: "unrelated", progress: undefined }
        if (!assessment) this.releaseMode(entry.root)
        if (!this.manual.has(request.id) && this.automatic(entry) === "reject") entry.view = { ...entry.view, steerable: true }
        if (!this.matches(entry)) this.pauseRating(entry)
        // Count final accepted reviews, not previews, transport attempts or UI
        // publications. Accounting failures cannot affect review or approval.
        if (assessment) {
          try {
            const fullReportMs = Math.max(0, this.time.now() - entry.startedAt!)
            const ratingMs = entry.ratingAt === undefined ? fullReportMs : Math.max(0, entry.ratingAt - entry.startedAt!)
            this.lifecycleFact({ type: "accepted", request, result: assessment, timing: { fullReportMs, ratingMs },
              root: entry.root, review: entry.review, completedAt: Date.now() })
          } catch {}
        }
        this.publish()
        this.finishFast(entry)
        this.startApproval(entry)
      }
    }, (error: unknown) => {
      this.clearProgress(entry)
      if (active()) {
        this.abandon(entry)
        entry.view = { ...entry.view, status: entry.view.status === "identifying" ? "unidentified" : "unavailable", progress: undefined, error: reviewFailureText(error) }
        this.pauseRating(entry)
        this.publish()
        this.finishFast(entry)
      }
    })
    this.workers.add(worker)
    void worker.finally(() => this.workers.delete(worker))
  }

  replied(id: string, resolved = true, reason: "resolved" | "reconciled" = "resolved") {
    if (this.stopped) return
    // Increment even for an unknown ID: an in-flight snapshot may still contain it.
    this.version++
    this.entries.get(id)?.cancelTimer?.()
    const entry = this.entries.get(id)
    if (entry?.fastApproval && resolved) {
      if (entry.retainedResolution !== "resolved") entry.retainedResolution = reason
      entry.view = { ...entry.view, resolved: true }
      this.releaseMode(entry.root)
      this.publish()
      this.finishFast(entry)
      return
    }
    if (entry) this.lifecycleFact({ type: "removed", request: entry.view.request, reason: resolved ? reason : "deleted" })
    if (entry) this.clearProgress(entry)
    this.entries.get(id)?.abort.abort(resolved ? permissionResolved : undefined)
    if (!resolved || reason !== "reconciled") this.manual.delete(id)
    if (this.entries.delete(id)) {
      this.releaseMode(entry?.root ?? entry?.previousModeRoot)
      this.publish()
    }
  }

  /** Feed only events admitted by the connected host's location/epoch boundary.
   * Session and request ownership must both match; events carry no client ID. */
  permissionReplied(event: NativePermissionReply) {
    if (this.stopped || !this.nativeApproval) return
    const confirmation = [...this.approvalTransactions].find(transaction => transaction.dispatched && transaction.request.id === event.requestID)
    const entry = this.entries.get(event.requestID)
    if ((confirmation && confirmation.request.sessionID !== event.sessionID)
      || (entry && entry.view.request.sessionID !== event.sessionID)) return
    try { this.chains?.replied(event.sessionID, event.requestID, event.decision) }
    catch { if (entry) this.abandon(entry) }
    if (!entry && !confirmation) {
      // Unknown events invalidate pending reads but cannot release a tombstone
      // without a tracked request or transaction proving session ownership.
      this.version++
      return
    }
    confirmation?.resolved(event)
    this.replied(event.requestID)
  }

  private finishFast(entry: Entry<R>) {
    if (!this.active(entry) || entry.fastApproval !== "confirmed" || entry.view.status === "analyzing") return
    entry.fastApproval = undefined
    this.replied(entry.view.request.id)
  }

  deleted(sessionID: string) {
    if (this.stopped) return
    // A startup snapshot may contain requests for a session not yet tracked here.
    this.version++
    for (const transaction of this.approvalTransactions)
      if (transaction.request.sessionID === sessionID || transaction.root === sessionID) transaction.abort()
    for (const entry of this.entries.values()) if (entry.view.request.sessionID === sessionID || entry.root === sessionID) this.replied(entry.view.request.id, false)
    this.modeChanges.delete(sessionID)
  }

  /** Reject stale HTTP snapshots if permission events arrived during the request. */
  reconcile(requests: readonly R[], revision: number) {
    if (this.stopped || this.version !== revision) return
    this.reconciliation++
    try {
      const ids = new Set(requests.map((request) => request.id))
      for (const [id, entry] of this.entries) if (!ids.has(id) && !entry.view.resolved) this.replied(id, true, "reconciled")
      for (const request of requests) {
        let entry = this.entries.get(request.id)
        if (entry && (entry.yolo || this.options.autoApprove || this.options.autoRejectSteering) && !entry.approvalDispatched && !this.manual.has(request.id)
          && !isDeepStrictEqual(request, entry.view.request)) {
          this.manual.set(request.id, "failed")
          entry.cancelTimer?.()
          entry.approvalAbort?.abort(requestChanged)
          entry.view = { ...entry.view, ...(entry.yolo && { status: "unrelated" }), autoApproval: { status: "failed" } }
          this.publish()
        }
        if (entry && !entry.fastApproval && this.unavailable?.(entry.view.request) !== this.unavailable?.(request)) {
          this.replied(request.id, true, "reconciled")
          entry = undefined
        }
        if (entry?.approvalRefresh && !entry.approvalAbort && !this.approvalRead && !this.manual.has(request.id)
          && entry.view.autoApproval?.status === "checking") {
          entry.approvalRefresh = false
          entry.approvalAbort = undefined
          entry.view = { ...entry.view, autoApproval: undefined }
          this.publish()
        }
        if (entry && !entry.view.approvalPendingConfirmed
          && (entry.view.autoApproval?.status === "failed" || this.manual.get(request.id) === "preparation-failed")) {
          entry.view = { ...entry.view, approvalPendingConfirmed: true }
          this.publish()
        }
        if (entry && !entry.root) entry.gateRevision = this.version
        if (entry?.view.status === "suspended" && (entry.suspension === "unavailable" || !entry.root || this.modes?.enabled(entry.root))) {
          // A failed saved-mode read is unknown, not a cached disabled choice.
          // Only an accepted fresh snapshot may retry the gate, never enrichment directly.
          this.entries.delete(request.id)
          this.startRequest(request, entry.root)
        } else this.asked(request)
      }
    } finally {
      this.reconciliation--
      if (!this.reconciling && this.releasedRoots.size) {
        const active = this.modeRoots()
        for (const root of this.releasedRoots) if (!active.has(root)) this.modes?.forget?.(root)
        this.releasedRoots.clear()
      }
      if (!this.reconciling && this.reconciliationPublished) {
        this.reconciliationPublished = false
        this.publish()
      }
    }
  }

  async dispose() {
    this.stopped = true
    for (const transaction of this.approvalTransactions) transaction.abort()
    for (const entry of this.entries.values()) {
      this.lifecycleFact({ type: "removed", request: entry.view.request, reason: "disposed" })
      entry.cancelTimer?.(); this.clearProgress(entry); entry.abort.abort()
    }
    this.entries.clear()
    await Promise.allSettled([...this.workers])
    await this.admission.settled()
    await Promise.allSettled([...this.approvalWorkers])
    this.approvalTransactions.clear()
    this.manual.clear()
  }
}
