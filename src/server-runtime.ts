import { randomUUID } from "node:crypto"
import path from "node:path"
import timers from "node:timers/promises"
import type { Plugin } from "@opencode/plugin"
import type { ModelInfo, OpenCodeClient, ProviderInfo } from "@opencode/client"
import { Controller, type ApprovalFact, type ControllerCheckpoint, type ReviewLifecycleFact, type View } from "./controller.js"
import { hostPermissionTransport, manualOnly, permissionClient, steeringBlockers } from "./host-permissions.js"
import { evaluateHostReview, prepareChainReview } from "./host-evaluate.js"
import { bindPendingInvocation, verifyInvocationAttribution, type ReviewedAttribution } from "./host-reader.js"
import { sameRequest } from "./host-request.js"
import { shellCompleted, SteeringChains, type CallIdentity } from "./steering-chains.js"
import { verifyTerminal } from "./steering-terminal.js"
import { PendingRefresh } from "./pending-refresh.js"
import { SessionModes, SessionModeStore } from "./session-mode.js"
import { SessionYolo } from "./session-yolo.js"
import { ownedReview } from "./review-admission.js"
import { registeredInvocationProject } from "./host-project.js"
import { SessionInstructionsStore } from "./session-instructions.js"
import { SessionAncestry } from "./session-ancestry.js"
import { TransportOwnership } from "./transport-ownership.js"
import { localStateRoot, historyStateRoot } from "./local-state.js"
import { soundFiles } from "./sound-file.js"
import { createCompanionServer, type CompanionServer } from "./companion-reads.js"
import { directCompanionAccess } from "./companion-access.js"
import { HostingBinder, type HostingDependencies, type HostingState } from "./hosting.js"
import { loadPolicy, policyFile, PolicyWatcher, type PolicyGeneration } from "./policy.js"
import { reviewerRpc, type AutomationProjection, type ConfirmedDecisionProjection, type HostingProjection, type ReviewProjection, type ReviewerSnapshot,
  type ReviewerViewProjection } from "./reviewer-protocol.js"
import { DecisionLedger, DecisionLedgerBusy, DecisionLedgerUnavailable, canonicalJSON, decisionFingerprint, decisionKey, type DecisionBirth } from "./decision-ledger.js"
import { hostPricingLookup } from "./host-pricing.js"
import { HistoryStore, type HistoryStoreOptions } from "./history-store.js"
import { HistoryCoordinator, drainHistory } from "./history-coordinator.js"
import type { HistoryOrder, HistoryQuery, HistoryTarget } from "./history-records.js"
import type { HistorySelection, HistoryTotals } from "./history-schema.js"
import type { PricingLookup } from "./usage.js"
import type { HostInvocation, HostPendingRequest, HostPendingSnapshot, HostRequestSnapshot, HostScope } from "./host-types.js"
import type { HostReviewEvidence } from "./host-evidence.js"
import type { ReviewKind, ReviewObservation } from "./types.js"
import type { Config } from "./config.js"
import type { FileIO } from "./file-access.js"
import type { PluginLifecycle } from "./plugin-lifecycle.js"
import type { AncestryRead } from "./session-ancestry.js"
import { uiText } from "./ui-text.js"
import type { NotificationKind } from "./notification-types.js"

/** Outcome and usage recording. Wired to the history coordinator by the caller.
 * Accounting never changes review, approval or recovery. */
export interface ServerAccounting {
  observation?(request: HostPendingRequest, kind: ReviewKind, config: Config, execution: { review: string; root?: string }): ReviewObservation | undefined
  lifecycle?(fact: ReviewLifecycleFact<HostPendingRequest>): unknown
  approval?(fact: ApprovalFact<HostPendingRequest>): unknown
  reply?(event: { sessionID: string; requestID: string; reply: string }): unknown
  invalidateSession?(sessionID: string): unknown
}

export interface ServerRuntimeDependencies {
  fileIO?: FileIO
  /** Fixture seam for hosting discovery and client construction. */
  hosting?: Partial<Pick<HostingDependencies, "discover" | "makeClient" | "pid">>
  /** Fixture seams. Production discovers both from the process environment. */
  policyFile?: string
  registrationFile?: string
  /** `null` disables the ledger explicitly: review runs, automatic replies stay off. */
  ledger?: DecisionLedger | null
  /** Overrides the history coordinator. `null` disables history and statistics. */
  accounting?: ServerAccounting | null
  history?: HistoryStoreOptions
  stateRoot?: string
}

export interface ServerRuntime {
  readonly companion: CompanionServer
  readonly nonce: string
  readonly policy: () => PolicyGeneration | undefined
  readonly hosting: () => HostingState
  readonly snapshot: () => ReviewerSnapshot
  readonly engine: () => ServerEngine | undefined
  readonly modes: SessionModes
  readonly instructions: SessionInstructionsStore
  readonly stateRoot: string
}

/** One policy generation's review engine at one location. */
export interface ServerEngine {
  readonly generation: number
  /** The verified self-client this engine reads conversations through. */
  readonly client: OpenCodeClient
  readonly controller: Controller<HostPendingRequest>
  readonly refresh: PendingRefresh<readonly HostPendingSnapshot[]>
  readonly heads: ReadonlyMap<string, string>
  readonly snapshots: ReadonlyMap<string, HostRequestSnapshot>
  /** Location-filtered native events of this generation. */
  event(event: EngineEvent): void
  dispose(): Promise<void>
}

/** Only these facts can survive an engine drain. Never queue native previews,
 * tool arguments, step errors or permission metadata. */
type EngineEvent =
  | { type: "refresh" | "stream.lost" | "stream.resumed" }
  | { type: "session.deleted"; sessionID: string }
  | { type: "permission.replied"; sessionID: string; requestID: string; reply: "once" | "always" | "reject" }

/** Concurrent custom sound reads served to viewers. */
const MAX_SOUND_READS = 2
/** Concurrent locationless tool events awaiting scoped terminal evidence. */
const MAX_TERMINAL_READS = 4
/** Native events buffered while a policy edit replaces the engine. */
const MAX_BUFFERED_EVENTS = 256
/** Confirmed automatic decisions kept for viewers that fetch the next snapshot late. */
const MAX_RECENT_DECISIONS = 64
/** Permission IDs whose views left the engine, so controls can answer `resolved`. */
const MAX_RESOLVED_IDS = 1024
const MAX_TRACKED_IDS = 16384

function available(value: HostPendingSnapshot): value is HostRequestSnapshot {
  return !("unavailable" in value.request)
}

/** Pick named JSON fields, omitting optional properties that have no value. */
function fields<T extends object, K extends keyof T>(value: T, ...keys: K[]): Pick<T, K> {
  return Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]])) as Pick<T, K>
}

function viewerReport(view: View<HostPendingRequest>, automation?: AutomationProjection): ReviewerViewProjection["view"] {
  const { request, assessment, progress } = view
  // A presentation-only wait keeps Cancel available without arming a clock.
  const autoApproval = view.autoApproval ?? (automation?.autoApprove && view.status === "complete" && assessment?.safe && !view.resolved
    ? { status: "checking" as const } : undefined)
  const source = "source" in request ? request.source : undefined
  return {
    ...fields(view, "review", "status", "error", "autoDecision", "steering", "steerable", "approvalPendingConfirmed", "retained", "resolved"),
    request: { id: request.id, sessionID: request.sessionID, ...("action" in request && { action: request.action }),
      ...(source && { source: fields(source, "assistantID", "id") }) },
    ...(autoApproval && { autoApproval: autoApproval.status === "countdown" ? fields(autoApproval, "status", "seconds") : fields(autoApproval, "status") }),
    ...(assessment && { assessment: { ...fields(assessment, "safe", "reason", "desc", "steering", "toolCalls"),
      ...(assessment.usage && { usage: fields(assessment.usage, "input", "output", "cost") }) } }),
    ...(progress && { progress: { ...fields(progress, "phase", "attempt"), ...(progress.preview && {
      preview: fields(progress.preview, "safe", "desc", "reason", "steering", "reasonComplete", "steeringComplete") }) } }),
  }
}

function historySelection(value: HistorySelection): HistorySelection {
  const { record } = value
  return {
    ...fields(value, "revision", "total", "rank", "entry", "older", "newer", "session", "order", "unreadable", "deleted"),
    ...(record && { record: fields(record, "context", "payload", "outcome", "approvingReview", "reason", "steering") }),
  }
}

export async function setupServerRuntime(ctx: Plugin.Context, lifecycle: PluginLifecycle, dependencies: ServerRuntimeDependencies = {}): Promise<ServerRuntime> {
  // The companion runs in process only. No evidence, invocation or filesystem RPC is public.
  const companion = await createCompanionServer(ctx, lifecycle, dependencies.fileIO)
  const location = companion.handshake.location
  const scope: HostScope = { location, epoch: companion.handshake.epoch }
  /** Identity of this runtime instance: the RPC nonce and the ledger owner. */
  const nonce = randomUUID()
  const stateRoot = dependencies.stateRoot ?? localStateRoot()
  const reads = new TransportOwnership()
  lifecycle.addCleanup(() => reads.settled(), false)
  const owned = <T>(work: Promise<T>) => reads.track(work)
  // Confirmed steering and rejection counts belong to this location and companion epoch.
  // An evaluator still reading evidence has no chain handle to invalidate yet.
  const chains = new SteeringChains()
  const preparing = new Set<{ sessionID: string; root: string }>()
  const invalidateChains = (id?: string, reason?: "deleted" | "moved" | "mode") => {
    for (const pending of preparing) {
      if (!id || pending.sessionID === id || pending.root === id) preparing.delete(pending)
    }
    // A loss of ownership must seal the transaction before retiring its
    // ticket, including when native resolution already removed the view.
    if (reason !== "mode") engine?.controller.interruptApprovals(id, "reject")
    if (id && (reason === "deleted" || reason === "moved")) chains.forget(id, reason === "moved")
    else chains.invalidate(id, reason === "mode")
  }
  lifecycle.addCleanup(() => chains.dispose())
  const sameLocation = (value: { directory: string; workspaceID?: string } | undefined) =>
    !!value && value.directory === location.directory && (value.workspaceID ?? undefined) === (location.workspaceID ?? undefined)
  // Sessions are addressed by ID and a parent may live at another location.
  const ancestry = new SessionAncestry(async (id, signal) => {
    const session = await owned(ctx.session.get({ sessionID: id }, { signal }))
    signal.throwIfAborted()
    if (session.id !== id) return
    return session
  })
  // Mode records belong to the root's own location, so a descendant reviewed at another
  // location (for example a worktree) inherits the root's Disable. Unknown stays unknown.
  const modeHost = (root: string) => {
    const home = ancestry.location(root)
    return home?.directory ? JSON.stringify({ directory: home.directory, ...(home.workspaceID ? { workspaceID: home.workspaceID } : {}) }) : undefined
  }
  const modes = new SessionModes(new SessionModeStore(path.join(stateRoot, "session-mode-v2"), modeHost), ancestry,
    root => invalidateChains(root, "mode"))
  lifecycle.addCleanup(() => modes.flush())
  lifecycle.addCleanup(() => modes.refreshSettled(), false)
  const instructions = new SessionInstructionsStore(path.join(stateRoot, "session-instructions-v1"))
  lifecycle.addCleanup(() => instructions.flush(), false)
  let ledger: DecisionLedger | undefined
  const openLedger = () => dependencies.ledger ?? DecisionLedger.open(historyStateRoot(stateRoot))
  if (dependencies.ledger !== null) {
    try { ledger = openLedger() } catch { /* Retry under the runtime's backoff. */ }
    lifecycle.addCleanup(() => ledger?.close(), false)
  }
  const ledgerKey = (sessionID: string, requestID: string) => decisionKey(location, sessionID, requestID)
  let ledgerHealthy = !!ledger
  /** The configuration an engine runs. Without a ledger no automatic reply can be recorded,
   * so the engine is advisory: no countdown, no fast reply, no steering request. */
  const effectiveConfig = (configured: Config): Config => ledgerHealthy ? configured
    : { ...configured, autoApprove: false, autoRejectSteering: false, fastMode: false }
  const automationProjection = (configured: Config): AutomationProjection => {
    const config = effectiveConfig(configured)
    return { autoApprove: config.autoApprove, autoRejectSteering: config.autoRejectSteering, fastMode: config.fastMode,
      ...(!ledgerHealthy && (configured.autoApprove || configured.autoRejectSteering) ? { unavailable: "ledger" as const } : {}) }
  }
  // The server records outcomes and usage once in the shared v2 store. Storage
  // failures show unavailable and never gate review, approval or recovery.
  let store: HistoryStore | undefined, coordinator: HistoryCoordinator<HostPendingRequest> | undefined
  const historyRoot = (id: string, parent: AbortSignal): AncestryRead => {
    const read = ancestry.root(id, AbortSignal.any([parent, lifecycle.signal]))
    if (read.settled) owned(read.settled)
    return read
  }
  if (dependencies.accounting !== null && !dependencies.accounting) {
    try {
      store = new HistoryStore(historyStateRoot(stateRoot), dependencies.history)
      coordinator = new HistoryCoordinator<HostPendingRequest>(store, historyRoot, undefined, undefined, ctx.app.version)
    } catch { store = undefined; coordinator = undefined }
  }
  let engineWork: Promise<void> = Promise.resolve()
  const accounting: ServerAccounting = dependencies.accounting ?? (coordinator ? {
    observation: (request, kind, config, execution) => coordinator!.observation(request, kind, config, execution),
    lifecycle: coordinator.lifecycle, approval: coordinator.approval,
    reply: event => coordinator!.reply({ requestID: event.requestID, sessionID: event.sessionID, reply: event.reply as "once" | "always" | "reject" }),
    invalidateSession: id => coordinator!.invalidateSession(id),
  } : {})
  if (store) {
    const owning = store
    lifecycle.addCleanup(() => { const at = performance.now(); coordinator?.dispose(); return drainHistory(owning, engineWork, at) }, false)
  }

  // Revision and change publication for viewers. Small invalidations only.
  let revision = 0
  let historyRevision = 0
  let modeRevision = 0
  let publishTimer: ReturnType<typeof setTimeout> | undefined
  let emit: ((revision: number) => void) | undefined
  const changed = () => {
    revision++
    if (publishTimer || lifecycle.signal.aborted) return
    publishTimer = setTimeout(() => { publishTimer = undefined; try { emit?.(revision) } catch {} }, 50)
  }
  lifecycle.addCleanup(() => { if (publishTimer) clearTimeout(publishTimer) })
  if (store) lifecycle.addCleanup(store.onCommit(() => { historyRevision++; changed() }))
  /** Confirmed automatic decisions and recently resolved permissions, for viewers and controls. */
  const recent: ConfirmedDecisionProjection[] = []
  const resolvedIDs = new Set<string>()
  const rememberResolved = (id: string) => {
    resolvedIDs.add(id)
    if (resolvedIDs.size > MAX_RESOLVED_IDS) for (const old of resolvedIDs) { resolvedIDs.delete(old); if (resolvedIDs.size <= MAX_RESOLVED_IDS) break }
  }

  // Optional pricing from the location's own catalog. Never changes a review.
  let pricingCatalog: { models: ModelInfo[]; providers: ProviderInfo[] } | undefined
  let pricingWork: Promise<void> | undefined
  let pricingDirty = false
  let pricingRetry: ReturnType<typeof setTimeout> | undefined
  let pricingDelay = 1000
  const refreshPricing = () => {
    if (lifecycle.signal.aborted) return
    clearTimeout(pricingRetry)
    if (pricingWork) { pricingDirty = true; return }
    pricingDirty = false
    const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(5000)])
    pricingWork = Promise.allSettled([
      Promise.resolve().then(() => ctx.model.list({}, { signal })),
      Promise.resolve().then(() => ctx.provider.list({}, { signal })),
    ]).then(([models, providers]) => {
      if (pricingDirty || lifecycle.signal.aborted) return
      if (!signal.aborted && models.status === "fulfilled" && providers.status === "fulfilled"
        && models.value?.location?.directory === location.directory && providers.value?.location?.directory === location.directory
        && Array.isArray(models.value.data) && Array.isArray(providers.value.data)) {
        pricingCatalog = { models: models.value.data, providers: providers.value.data }
        pricingDelay = 1000
      } else {
        pricingRetry = setTimeout(refreshPricing, pricingDelay)
        pricingDelay = Math.min(30000, pricingDelay * 2)
      }
    }).finally(() => {
      pricingWork = undefined
      if (pricingDirty) refreshPricing()
    })
  }
  lifecycle.addCleanup(() => { clearTimeout(pricingRetry); return pricingWork }, false)

  const hostingBinder = new HostingBinder(location, ctx.app.channel, { ...dependencies.hosting, registrationFile: dependencies.registrationFile, identity: { nonce } }, lifecycle.signal)
  lifecycle.addCleanup(() => hostingBinder.dispose())
  // A new server policy or a change in ledger availability can replace the engine.
  let serverGeneration = 0
  // A nonsecret counter that changes with the configured sound source, so viewers can
  // drop prepared audio. Never the directory itself.
  let soundGeneration = 0, soundDirectory: string | undefined
  const watcher = new PolicyWatcher(dependencies.policyFile ?? policyFile(), change => {
    if (change.changed.server) {
      serverGeneration++
      if (engine) invalidateChains()
    }
    if (!watcher.current?.server) invalidateYolo()
    const directory = watcher.current?.tui?.notificationSoundDirectory
    if (directory !== soundDirectory) { soundDirectory = directory; soundGeneration++ }
    changed()
    void reconsider()
  }, lifecycle.signal, { load: loadPolicy })
  lifecycle.addCleanup(() => watcher.dispose())

  let engine: ServerEngine | undefined
  lifecycle.addCleanup(modes.subscribe((root, reason) => {
    invalidateChains(root, "mode")
    if (!modes.enabled(root)) {
      revokeActivation(root)
      yolo.set(root, false)
    }
    modeRevision++
    changed()
    engine?.controller.modeChanged(root, reason)
    void engine?.refresh.refresh()
  }))
  /** Native events arriving while a replacement engine is being created. */
  let replacing = false
  const buffered: EngineEvent[] = []
  /** The native event stream is the only confirmation channel. Without it, automatic
   * writes are fenced until a fresh subscription and an accepted inventory. */
  let eventsHealthy = false
  const client = (): OpenCodeClient | undefined => { const state = hostingBinder.current; return state.status === "verified" ? state.client : undefined }
  const yolo = new SessionYolo(stateRoot, location, client, root => {
    invalidateChains(root, "mode")
    engine?.controller.yoloChanged(root)
    modeRevision++
    changed()
    void engine?.refresh.refresh()
  })
  const yoloToken = (root: string) => yolo.token(root, ancestry.location(root))
  lifecycle.addCleanup(() => yolo.dispose())
  // During ancestry resolution a command may belong to any root. Record
  // revocations only for those outstanding lookups, failing closed on overflow.
  const switching = new Map<Set<string>, string | undefined>()
  const revokeActivation = (root: string, before?: Set<string>) => {
    for (const [ticket, owner] of switching) {
      if (ticket === before) break
      if (owner === root || (!owner && ticket.size >= MAX_BUFFERED_EVENTS)) switching.delete(ticket)
      else if (!owner) ticket.add(root)
    }
  }
  const invalidateYolo = () => {
    switching.clear()
    yolo.invalidate()
  }
  const setYolo = async (sessionID: string, set: boolean | "toggle", signal: AbortSignal) => {
    if (switching.size >= MAX_BUFFERED_EVENTS) throw Error("YOLO unavailable")
    const generation = serverGeneration
    const ticket = new Set<string>()
    switching.set(ticket, undefined)
    try {
      const root = await historyRoot(sessionID, signal)
      if (!sameLocation(ancestry.location(root))) throw Error("YOLO root unavailable")
      if (!switching.has(ticket) || ticket.has(root)) throw Error("YOLO unavailable")
      // Only supersede earlier commands, even if their ancestry lookup is slower.
      revokeActivation(root, ticket)
      switching.set(ticket, root)
      ticket.clear()
      if (set === false || (set === "toggle" && yoloToken(root))) {
        yolo.set(root, false)
        return { root, yolo: false }
      }
      await modes.load(root, signal)
      if (modes.status(root) === "disabled") return { root, yolo: false, ignored: true }
      if (!switching.has(ticket) || !modes.enabled(root)) throw Error("YOLO unavailable")
      if (yoloToken(root)) return { root, yolo: true }
      const finishing = await yolo.finishing(root, signal)
      await modes.load(root, signal)
      signal.throwIfAborted()
      if (!engine || generation !== serverGeneration || engine.generation !== generation || engine.client !== client()
        || !watcher.current?.server || !ledgerHealthy || !eventsHealthy || lifecycle.signal.aborted
        || !switching.has(ticket) || !modes.enabled(root) || !sameLocation(ancestry.location(root))) throw Error("YOLO unavailable")
      yolo.set(root, true, finishing)
      return { root, yolo: true }
    } finally { switching.delete(ticket) }
  }

  /** Explicit manual decisions carried across engine generations. */
  let continuity: ControllerCheckpoint | undefined

  const setLedgerHealthy = (healthy: boolean) => {
    if (healthy === ledgerHealthy) return
    ledgerHealthy = healthy
    if (!healthy) invalidateYolo()
    const config = watcher.current?.server?.config
    if (config?.autoApprove || config?.autoRejectSteering) {
      serverGeneration++
      invalidateChains()
      changed()
      void reconsider()
    }
  }
  // Births and committed cancels witness the exact row for cleanup. Only the
  // ledger's observed state, owner and fingerprint can authorize dispatch.
  const resolutionReceipts = new Map<string, DecisionBirth>()
  const pendingResolutions = new Map<string, DecisionBirth>()
  let recoveryDelay = 250
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleRecovery = () => {
    if (recoveryTimer || lifecycle.signal.aborted || dependencies.ledger === null) return
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined
      if (lifecycle.signal.aborted) return
      try {
        ledger ??= openLedger()
        // A native resolution can make room in a full ledger. Drain a bounded
        // batch before testing capacity, even when no review engine exists.
        let drained = 0
        for (const [key, birth] of pendingResolutions) {
          ledger.resolve(key, Date.now(), birth)
          pendingResolutions.delete(key)
          resolutionReceipts.delete(key)
          if (++drained === 16) break
        }
        ledger.checkWritableCapacity()
        setLedgerHealthy(true)
        recoveryDelay = 250
        if (pendingResolutions.size) scheduleRecovery()
      } catch (error) {
        if (!(error instanceof DecisionLedgerBusy)) setLedgerHealthy(false)
        recoveryDelay = Math.min(30000, recoveryDelay * 2)
        scheduleRecovery()
      }
    }, recoveryDelay)
  }
  lifecycle.addCleanup(() => { if (recoveryTimer) clearTimeout(recoveryTimer) })
  if (!ledger) scheduleRecovery()

  const withLedger = <T>(run: (store: DecisionLedger) => T): T | undefined => {
    if (!ledger) return
    try { return run(ledger) }
    catch (error) {
      if (error instanceof DecisionLedgerUnavailable) setLedgerHealthy(false)
      if (error instanceof DecisionLedgerUnavailable || error instanceof DecisionLedgerBusy) scheduleRecovery()
    }
  }

  // Other processes can free and prune rows between our inventories. Only live
  // ledger keys need space here, at most the persistent ledger capacity.
  const compact = (store: DecisionLedger, entries: Map<string, DecisionBirth>) => {
    if (entries.size < MAX_TRACKED_IDS) return
    const live = new Set(store.unresolvedKeys())
    for (const key of entries.keys()) if (!live.has(key)) entries.delete(key)
  }
  const recordReceipt = (key: string, commit: (store: DecisionLedger) => DecisionBirth | false | undefined) => withLedger(store => {
    compact(store, resolutionReceipts)
    const receipt = commit(store)
    if (!receipt) return false
    // Cancel can commit another runtime's tombstone. Only its owner may
    // resolve it later from a disappearance in that owner's inventory.
    if (receipt.owner !== nonce) return true
    resolutionReceipts.set(key, receipt)
    const pending = pendingResolutions.get(key)
    if (pending && (pending.owner !== receipt.owner || pending.at !== receipt.at)) pendingResolutions.delete(key)
    return true
  }) === true
  const resolveBirth = (key: string, birth: DecisionBirth) => {
    const resolved = withLedger(store => store.resolve(key, Date.now(), birth))
    if (resolved !== undefined) {
      resolutionReceipts.delete(key)
      pendingResolutions.delete(key)
      return resolved
    } else {
      withLedger(store => compact(store, pendingResolutions))
      if (pendingResolutions.size < MAX_TRACKED_IDS || pendingResolutions.has(key)) pendingResolutions.set(key, birth)
      scheduleRecovery()
    }
  }
  const reconcileLedger = (requests: readonly HostPendingSnapshot[]) => {
    if (!resolutionReceipts.size) return
    const pending = new Set(requests.map(({ request }) => ledgerKey(request.sessionID, request.id)))
    for (const [key, birth] of resolutionReceipts) if (!pending.has(key) && !pendingResolutions.has(key)) resolveBirth(key, birth)
  }

  const createEngine = (generation: PolicyGeneration, verified: OpenCodeClient, generationID: number): ServerEngine => {
    const config = effectiveConfig(generation.server!.config), prompts = generation.server!.prompts
    const access = directCompanionAccess(companion)
    const permissions = permissionClient(ctx, verified)
    // Evaluation rechecks permission identity through the in-process, location-pinned
    // reads too. Only conversation reads (messages, sessions, projects) use the self-client.
    const evaluationClient = { session: verified.session, message: verified.message, project: verified.project, worktree: verified.worktree,
      permission: { get: permissions.permission.get } }
    const snapshots = new Map<string, HostRequestSnapshot>()
    let inventory: readonly HostPendingSnapshot[] = []
    let steeringBlocked = steeringBlockers(inventory)
    const heads = new Map<string, string>()
    const eventOwners = new Map<string, string>()
    const permissionReads = new TransportOwnership()
    const identity = (request: HostPendingRequest) => ledgerKey(request.sessionID, request.id)
    // Fingerprints of the exact request and its bound running invocation, recorded when
    // the review validated its evidence. A request without one never dispatches.
    const fingerprints = new Map<string, ReviewedAttribution & { value: string; candidates?: string[]; token?: object }>()
    const fingerprintOf = (snapshot: HostRequestSnapshot, invocation: HostInvocation, candidates?: string[]) => decisionFingerprint({
      location, request: snapshot.request,
      invocation,
      ...(candidates ? { candidates } : {}),
    })
    const fingerprint = (request: HostPendingRequest) => {
      const value = fingerprints.get(request.id)?.value
      if (!value) throw new Error("Decision fingerprint unavailable")
      return value
    }
    const recordFingerprint = (request: HostPendingRequest, evidence: HostReviewEvidence, invocation: HostInvocation) => {
      const snapshot = snapshots.get(request.id)
      if (!snapshot || "unavailable" in request || !snapshot.request.source) return
      // Bind the observed definition mode without storing tool definitions or executor data.
      const candidates = evidence.kind === "tool" ? evidence.codeMode?.candidates.map(({ tool, input, codemode }) =>
        canonicalJSON({ tool, input, ...(codemode !== undefined && { codemode }) })) : undefined
      const value = fingerprintOf(snapshot, invocation, candidates)
      fingerprints.set(request.id, { value, root: evidence.conversation.root, project: evidence.project, ...(candidates ? { candidates } : {}) })
      if (fingerprints.size > MAX_TRACKED_IDS) for (const id of fingerprints.keys()) { if (snapshots.has(id)) continue; fingerprints.delete(id); if (fingerprints.size <= MAX_TRACKED_IDS) break }
      return withLedger(store => store.fingerprint(identity(request), nonce, value))
    }
    const prepareYolo = (request: HostPendingRequest, root: string, token: object, parent: AbortSignal) =>
      ownedReview(parent, 5000, async signal => {
        const snapshot = snapshots.get(request.id)
        if (!snapshot || !snapshot.request.source || !current() || token !== yoloToken(root)) return false
        const read = await bindPendingInvocation(evaluationClient, snapshot, signal, access)
        if (!read) return false
        const { invocation } = read
        const home = await owned(verified.session.get({ sessionID: root }, { signal }))
        const session = root === request.sessionID ? home : await owned(verified.session.get({ sessionID: request.sessionID }, { signal }))
        const project = session.projectID === invocation.project.id ? invocation.project
          : await registeredInvocationProject(evaluationClient, invocation, session.projectID, signal)
        signal.throwIfAborted()
        if (!project || home.id !== root || home.parentID || session.id !== request.sessionID || !current()
          || yolo.token(root, home.location) !== token || yoloToken(root) !== token) return false
        // A takeover must reproduce the existing fingerprint, including any
        // Code Mode observations already bound by the ordinary review.
        const candidates = fingerprints.get(request.id)?.candidates
        const value = fingerprintOf(snapshot, invocation, candidates)
        if (!withLedger(store => store.fingerprint(identity(request), nonce, value))) return false
        fingerprints.set(request.id, { value, root: home, project, candidates, token })
        return true
      })
    /** Immediately before admission: rebind the running invocation and compare its fingerprint
     * with the one the validated evidence recorded. Any difference keeps the request manual. */
    const verify = async (snapshot: HostRequestSnapshot, signal: AbortSignal) => {
      const recorded = fingerprints.get(snapshot.request.id)
      if (!recorded) return false
      const read = await bindPendingInvocation(evaluationClient, snapshot, signal, access)
      signal.throwIfAborted()
      if (!read || fingerprintOf(read.snapshot, read.invocation, recorded.candidates) !== recorded.value
        || !await verifyInvocationAttribution(evaluationClient, read.invocation, recorded, signal)) return false
      const root = recorded.root.id
      if (recorded.token !== yoloToken(root)) return false
      return await modes.prepare(root, signal, recorded.token ? () => recorded.token === yoloToken(root) : undefined) ?? false
    }
    const transport = hostPermissionTransport(permissions, scope, access, { verify })
    /** Only an accepted inventory can publish snapshots, event ownership, native
     * heads and the live set for expiring permission joins. */
    const commitInventory = (values: readonly HostPendingSnapshot[]) => {
      if (!current()) return
      const orderChanged = values.length !== inventory.length || values.some(({ request }, i) => {
        const previous = inventory[i]!.request
        return previous.id !== request.id || previous.sessionID !== request.sessionID
      })
      reconcileLedger(values)
      if (!current()) return
      inventory = values
      if (config.autoRejectSteering) steeringBlocked = steeringBlockers(values)
      snapshots.clear()
      heads.clear()
      for (const value of values) {
        if (available(value)) {
          const { id, sessionID, source } = value.request
          snapshots.set(id, value)
          if (source && (config.autoRejectSteering || chains.hasIssues(sessionID)))
            chains.observe({ sessionID, assistantID: source.assistantID, callID: source.id }, id)
        }
        eventOwners.set(value.request.id, value.request.sessionID)
        if (!heads.has(value.request.sessionID)) heads.set(value.request.sessionID, value.request.id)
      }
      if (eventOwners.size > MAX_TRACKED_IDS) {
        const live = new Set(controller.views.map(value => value.request.id))
        for (const id of eventOwners.keys()) if (!snapshots.has(id) && !live.has(id)) eventOwners.delete(id)
      }
      const requests = values.map(value => value.request)
      chains.sweep(requests)
      acceptedEvents = events
      controller.reconcile(requests, controller.revision)
      if (eventsPendingReconcile) { eventsPendingReconcile = false; eventsHealthy = true }
      controller.refreshApprovalEligibility()
      if (orderChanged) changed()
    }
    const pending = (signal: AbortSignal) => owned(transport.pendingScope(signal))
    const current = () => !lifecycle.signal.aborted && serverGeneration === generationID && client() === verified && engine === engineInstance
    const controller = new Controller<HostPendingRequest>((request, signal, identified, onProgress, observation) => {
      const snapshot = snapshots.get(request.id)
      if (!snapshot) return Promise.reject(new Error(uiText.review.evidenceUnavailable))
      let pricing: PricingLookup | undefined, retrievalPricing: PricingLookup | undefined
      try {
        if (pricingCatalog) {
          pricing = hostPricingLookup(config.baseURL, pricingCatalog.models, pricingCatalog.providers)
          retrievalPricing = config.retrievalBaseURL && config.retrievalBaseURL !== config.baseURL
            ? hostPricingLookup(config.retrievalBaseURL, pricingCatalog.models, pricingCatalog.providers) : pricing
        }
      } catch { /* Optional. */ }
      const execution = observation && fields(observation, "review", "root")
      const preparingCall = config.autoRejectSteering && eventsHealthy && observation?.root && observation.attachChain
        ? { sessionID: request.sessionID, root: observation.root } : undefined
      if (preparingCall) preparing.add(preparingCall)
      const evaluation = evaluateHostReview(evaluationClient, snapshot, config, prompts, signal, identified, {
        onProgress, observation: execution, pricing, retrievalPricing, access,
        loadSessionInstructions: signal => execution?.root ? instructions.read(execution.root, config.maxEvidenceBytes, signal) : Promise.resolve(""),
        prepareSteering: preparingCall && observation?.attachChain
          ? prepareChainReview(chains, observation.review, preparingCall.root, () =>
            current() && eventsHealthy && ledgerHealthy && preparing.has(preparingCall) && !signal.aborted
            && modes.enabled(preparingCall.root) && !yoloToken(preparingCall.root), observation.attachChain)
          : undefined,
        observeEvidence: (evidence, invocation) => {
          let recorded: boolean | undefined
          try { recorded = recordFingerprint(request, evidence, invocation) } catch {}
          // Absent, spent, mismatched and foreign records cannot authorize a write.
          if (recorded !== true && execution && (config.autoApprove || config.autoRejectSteering))
            controller.failApprovalPreparation(request.id, execution.review)
          return execution ? accounting.observation?.(request, evidence.kind, config, execution) : undefined
        },
      })
      if (preparingCall) {
        const release = () => preparing.delete(preparingCall)
        void evaluation.then(release, release)
      }
      return evaluation
    }, { invalidate: changed }, {
      reviewOptions: config, modes, checkpoint: continuity,
      chains: config.autoRejectSteering ? chains : undefined,
      yolo: { active: () => yolo.any, token: yoloToken, prepare: prepareYolo },
      unavailable: request => "unavailable" in request ? uiText.review.evidenceUnavailable : undefined,
      // Policy generation, hosting, the event stream and the ledger gate every automatic reply.
      // The ledger needs this owner's observed birth and the recorded fingerprint.
      approvalReady: (request, root) => {
        if (!root || !current() || !eventsHealthy || acceptedEvents !== events || !ledgerHealthy) return false
        const recorded = fingerprints.get(request.id), key = identity(request)
        return recorded?.root.id === root && recorded.token === yoloToken(root) && !pendingResolutions.has(key)
          && withLedger(store => store.dispatchable(key, nonce, recorded.value)) === true
      },
      sessionHead: sessionID => heads.get(sessionID),
      manualOnly: (request, decision) => manualOnly(request) || (decision === "reject" && steeringBlocked(request)),
      reserve: request => ledgerHealthy && current() && eventsHealthy && acceptedEvents === events && withLedger(store => {
        store.reserve(identity(request), nonce, fingerprint(request))
        return true
      }) === true,
      cancelled: request => {
        const key = identity(request)
        return recordReceipt(key, store => store.cancel(key, nonce, fingerprints.get(request.id)?.value ?? ""))
      },
      onLifecycle: fact => {
        if (fact.type === "removed" && fact.reason !== "disposed") {
          rememberResolved(fact.request.id)
          fingerprints.delete(fact.request.id)
        }
        try { accounting.lifecycle?.(fact) } catch {}
      },
      onApproval: fact => {
        if (fact.type === "dispatched") withLedger(store => store.sent(identity(fact.request)))
        // Only the engine's own automatic decisions are recent automatic confirmations. An
        // expedited dispatch is a manual decision in accounting and stays out.
        if (fact.type === "confirmed" && fact.review && fact.automatic && !fact.yoloRoot) {
          recent.push({ sessionID: fact.request.sessionID, permissionID: fact.request.id, attempt: fact.review, decision: fact.decision === "reject" ? "reject" : "once", revision: revision + 1 })
          if (recent.length > MAX_RECENT_DECISIONS) recent.splice(0, recent.length - MAX_RECENT_DECISIONS)
          changed()
        }
        try { accounting.approval?.(fact) } catch {}
      },
      candidate: request => !("unavailable" in request) && !!request.source && ((request.action === "shell" && config.reviewBash)
        || (request.action === "edit" && config.reviewEdits) || (request.action === "external_directory" && config.reviewExternalDirectories)
        || (request.action === "skill" && config.reviewSkills) || config.reviewTools),
      nativeApproval: {
        verify: async (signal, request, decision) => {
          const snapshot = snapshots.get(request.id)
          if (!snapshot) return []
          const values = await permissionReads.track(transport.list(request.sessionID, signal))
          signal.throwIfAborted()
          const head = values[0]
          if (!head || !available(head) || !sameRequest(snapshot, head)) return []
          if (decision === "reject" && steeringBlockers(values)(request)) return []
          return [snapshot.request]
        },
        recover: async () => {
          // A failed fast verification can rearm immediately after reconciliation.
          // Coalesce repeated failures until the next periodic inventory.
          if (recovered) return
          recovered = true
          await refresh.refresh()
        },
        once: (request, signal, dispatch) => {
          const snapshot = snapshots.get(request.id)
          return snapshot ? owned(transport.once(snapshot, signal, dispatch)) : Promise.resolve({ status: "unavailable" as const })
        },
        reject: (request, signal, dispatch, message) => {
          const snapshot = snapshots.get(request.id)
          return snapshot ? owned(transport.reject(snapshot, signal, dispatch, message)) : Promise.resolve({ status: "unavailable" as const })
        },
      },
    })
    let events = 0, acceptedEvents = -1, recovered = false
    const refresh: PendingRefresh<readonly HostPendingSnapshot[]> = new PendingRefresh({ get revision() { return controller.revision },
      reconcile: commitInventory,
    }, signal => permissionReads.track(pending(signal)), lifecycle.signal)
    const timer = setInterval(() => {
      recovered = false
      chains.sweep()
      void refresh.refresh()
      modes.refresh(lifecycle.signal, controller.modeRoots())
      controller.refreshApprovalEligibility()
    }, 2000)
    const eligibility = setInterval(() => {
      if (config.autoApprove || config.autoRejectSteering || yolo.any) controller.refreshApprovalEligibility()
    }, 250)
    const engineInstance: ServerEngine = {
      generation: generationID, client: verified, controller, refresh, heads, snapshots,
      event(event) {
        events++
        controller.invalidateVerification()
        if (event.type === "stream.lost") {
          invalidateChains()
          controller.interruptApprovals()
          controller.refreshApprovalEligibility()
        }
        if (event.type === "permission.replied") {
          const { sessionID, requestID, reply } = event
          if (eventOwners.get(requestID) === sessionID) {
            const resolution = { sessionID, requestID, decision: reply }
            transport.resolved(resolution)
            try { accounting.reply?.({ sessionID, requestID, reply }) } catch {}
            controller.permissionReplied(resolution)
            eventOwners.delete(requestID)
            if (config.autoRejectSteering) controller.refreshApprovalEligibility()
          }
        } else if (event.type === "session.deleted") {
          const id = event.sessionID
          try { accounting.invalidateSession?.(id) } catch {}
          controller.deleted(id)
        }
        if (!replacing) void refresh.refresh()
      },
      async dispose() {
        clearInterval(timer)
        if (eligibility) clearInterval(eligibility)
        refresh.dispose()
        continuity = controller.checkpoint()
        await controller.dispose()
        await permissionReads.settled()
      },
    }
    return engineInstance
  }

  /** A policy or hosting change replaces the engine as a unit. Manual tombstones
   * carry over. Countdowns start fresh. In-flight physical work drains
   * first, and native events of the gap reach the replacement. */
  let reconciling = false, startDelay = 250
  let startRetry: ReturnType<typeof setTimeout> | undefined
  const reconsider = () => {
    if (reconciling || lifecycle.signal.aborted) return engineWork
    reconciling = true
    clearTimeout(startRetry)
    engineWork = Promise.resolve().then(async () => {
      try {
        while (!lifecycle.signal.aborted) {
          const generation = watcher.current, verified = client(), id = serverGeneration
          if (engine) {
            if (generation?.server && engine.generation === id && engine.client === verified) return
            const old = engine
            replacing = true
            engine = undefined
            changed()
            await old.dispose()
            // Policy, ledger health and hosting may all have changed while draining.
            continue
          }
          if (!generation?.server || !verified) {
            buffered.length = 0
            replacing = false
            return
          }
          engine = createEngine(generation, verified, id)
          startDelay = 250
          for (const event of buffered.splice(0)) engine.event(event)
          replacing = false
          void engine.refresh.refresh()
          changed()
          return
        }
      } catch {
        replacing = false
        buffered.length = 0
        changed()
        if (!lifecycle.signal.aborted) {
          startRetry = setTimeout(reconsider, startDelay)
          startDelay = Math.min(startDelay * 2, 30000)
        }
      } finally { reconciling = false }
    })
    return engineWork
  }
  hostingBinder.onChange(() => {
    if (!client() || (engine && engine.client !== client())) {
      invalidateChains()
      invalidateYolo()
    }
    changed()
    void reconsider()
  })
  lifecycle.addCleanup(async () => {
    clearTimeout(startRetry)
    await engineWork
    if (engine) { const old = engine; engine = undefined; await old.dispose() }
  })

  // The mode cache can be released as soon as a prompt disappears. Explicit
  // suspension, YOLO and continuity changes invalidate the captured call instead.
  const terminalReads = new Set<string>()
  const terminal = (call: CallIdentity, located: boolean, success: boolean, shell?: { status: unknown; exit: unknown }) => {
    const owner = engine
    const active = () => owner && owner === engine && owner.generation === serverGeneration && owner.client === client()
      && !lifecycle.signal.aborted && eventsHealthy && ledgerHealthy && watcher.current?.server?.config.autoRejectSteering
    if (!located && !active()) return
    const sink = chains.terminal(call, located)
    if (!sink) return
    const { tool, digest } = sink
    if (!tool || !digest) {
      // A locally observed but unreviewed call can release its tracking slot.
      if (located) sink.finish(success)
      return
    }
    if (!owner || !active()) return
    const finish = () => {
      if (!active()) return
      sink.finish(success, shell)
      owner.controller.refreshApprovalEligibility()
    }
    if (located) return finish()
    const key = JSON.stringify([call.sessionID, call.assistantID, call.callID])
    if (terminalReads.has(key) || terminalReads.size >= MAX_TERMINAL_READS) return
    terminalReads.add(key)
    const check = ownedReview(lifecycle.signal, 5000,
      signal => verifyTerminal(owner.client, location, call, tool, digest, success, signal))
    // Logical timeout leaves the slot occupied through the last client read.
    void owned(check.settled!.then(() => terminalReads.delete(key)))
    void check.then(verified => { if (verified) finish() }).catch(() => {})
  }

  // One location-filtered event loop for every engine generation. Births are observed
  // here, independent of the engine, because only an observed birth may ever dispatch.
  // Losing the stream fences automatic writes until a fresh subscription reconciled.
  let eventsPendingReconcile = false
  let soundReads = 0
  const subscriptions = new AbortController()
  lifecycle.addCleanup(() => subscriptions.abort())
  const eventLoop = (async () => {
    let attempt = 0
    while (!lifecycle.signal.aborted && !subscriptions.signal.aborted) {
      const started = performance.now()
      try {
        const stream = ctx.event.subscribe({ types: ["permission.asked", "permission.replied", "session.deleted", "session.moved", "session.step.failed",
          "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
          "form.created", "form.cancelled", "form.replied", "session.created", "experimental.job.updated", "shell.created",
          "persistent-pty.added", "persistent-pty.updated", "persistent-pty.removed", "session.shell.started", "session.shell.ended",
          "session.tool.failed", "session.tool.success", "model.updated", "provider.updated"], signal: subscriptions.signal })
        // Start consuming the live subscription before reading either catalog.
        queueMicrotask(refreshPricing)
        eventsPendingReconcile = true
        engine?.event({ type: "stream.resumed" })
        for await (const event of stream) {
          if (lifecycle.signal.aborted) return
          if (event.type === "session.execution.succeeded") revokeActivation(event.data.sessionID)
          if (event.type === "session.execution.interrupted" || event.type === "session.execution.failed"
            || event.type === "session.moved" || event.type === "session.deleted") {
            const id = event.data.sessionID, home = ancestry.location(id)
            revokeActivation(id)
            // A descendant can be here while its root is at another location.
            // A move can already be published at the destination.
            if (id && (event.type === "session.moved" || !event.location || sameLocation(event.location)
              || (home && event.location.directory === home.directory && event.location.workspaceID === home.workspaceID))) {
              invalidateChains(id, event.type === "session.moved" ? "moved" : event.type === "session.deleted" ? "deleted" : undefined)
              engine?.controller.refreshApprovalEligibility()
            }
          }
          if (yolo.any) yolo.event(event)
          if (event.type.startsWith("session.execution.") || event.type.startsWith("form.") || event.type.startsWith("session.shell.")
            || event.type.startsWith("persistent-pty.") || event.type === "session.created" || event.type === "experimental.job.updated"
            || event.type === "shell.created") continue
          if (event.type === "session.moved" || event.type === "session.deleted") {
            modes.deleted(event.data.sessionID)
            if (event.type === "session.moved") {
              engine?.event({ type: "refresh" })
              continue
            }
          }
          if (event.location && !sameLocation(event.location)) continue
          if (event.type === "session.tool.failed" || event.type === "session.tool.success") {
            const { sessionID, assistantMessageID, id, metadata } = event.data
            try {
              if ([sessionID, assistantMessageID, id].every(value => typeof value === "string" && value && value.length <= 512))
                terminal({ sessionID, assistantID: assistantMessageID, callID: id }, !!event.location, event.type === "session.tool.success",
                  metadata && shellCompleted(metadata) ? { status: metadata.status, exit: metadata.exit } : undefined)
            } catch {
              // Optional completion evidence cannot interrupt the native subscription.
            } finally {
              if (event.location) companion.captures.terminal(event.data)
            }
            continue
          }
          if (event.type === "model.updated" || event.type === "provider.updated") { refreshPricing(); continue }
          if (event.type === "session.step.failed" && event.data.error?.type !== "aborted") continue
          let fact: EngineEvent = { type: "refresh" }
          if (event.type === "permission.asked") {
            const data = event.data
            if (typeof data.sessionID === "string" && typeof data.id === "string") {
              if ((watcher.current?.server?.config.autoRejectSteering || chains.hasIssues(data.sessionID))
                && data.source?.type === "tool" && typeof data.source.messageID === "string" && typeof data.source.id === "string")
                chains.observe({ sessionID: data.sessionID, assistantID: data.source.messageID, callID: data.source.id }, data.id)
              const key = ledgerKey(data.sessionID, data.id)
              recordReceipt(key, store => store.admitBirth(key, nonce))
            }
          } else if (event.type === "permission.replied") {
            const data = event.data
            if (typeof data.sessionID === "string" && typeof data.requestID === "string"
              && (data.reply === "once" || data.reply === "always" || data.reply === "reject")) {
              fact = { type: event.type, sessionID: data.sessionID, requestID: data.requestID, reply: data.reply }
              const key = ledgerKey(data.sessionID, data.requestID)
              const local = resolutionReceipts.get(key)
              // A locationless event needs a local witness. A located native reply
              // can resolve a previous owner's row, but a later retry must still
              // match the exact incarnation witnessed by this reply.
              const row = event.location ? withLedger(store => store.read(key)) : undefined
              const birth = row ?? local
              if (birth && row?.state !== "resolved" && (row || !pendingResolutions.has(key))) resolveBirth(key, birth)
            }
          } else if (event.type === "session.deleted") fact = { type: event.type, sessionID: event.data.sessionID }
          if (engine) engine.event(fact)
          else if (replacing) {
            if (buffered.length === MAX_BUFFERED_EVENTS) {
              // A partial replay cannot establish ordering or confirmation.
              buffered.length = 0
              eventsHealthy = false
              invalidateChains()
              invalidateYolo()
              eventsPendingReconcile = true
            }
            buffered.push(fact)
          }
        }
      } catch { /* Subscription ended. */ }
      if (lifecycle.signal.aborted || subscriptions.signal.aborted) return
      // A reconciled stream must remain live for a full refresh budget before
      // resetting backoff. Iterable creation and immediate EOF prove no recovery.
      if (eventsHealthy && performance.now() - started >= 5000) attempt = 0
      // The stream ended without the plugin ending. Fence writes and resubscribe.
      eventsHealthy = false
      invalidateYolo()
      eventsPendingReconcile = false
      buffered.length = 0
      // Fence pending decisions even in the gap between engine generations.
      if (engine) engine.event({ type: "stream.lost" })
      else invalidateChains()
      changed()
      try { await timers.setTimeout(Math.min(5000, 250 * 2 ** Math.min(attempt++, 5)), undefined, { signal: subscriptions.signal }) }
      catch { if (subscriptions.signal.aborted) return }
    }
  })()
  lifecycle.addCleanup(async () => { subscriptions.abort(); await eventLoop })

  const hostingProjection = (): HostingProjection => {
    const state = hostingBinder.current
    return state.status === "verified" ? { status: "verified" } : { status: "unavailable", reason: state.reason }
  }
  const reviewProjection = (): ReviewProjection => {
    const generation = watcher.current
    if (!generation?.server) return { enabled: false, reason: generation?.serverError ? "invalid-policy" : "no-policy" }
    if (hostingBinder.current.status !== "verified") return { enabled: false, reason: "hosting" }
    if (!engine) return { enabled: false, reason: "engine" }
    return { enabled: true }
  }
  // Detailed validation errors can contain user-chosen values and remain local.
  const publicError = (text: string | undefined) => text ? "Reviewer policy invalid" : undefined
  const snapshot = (): ReviewerSnapshot => {
    const generation = watcher.current
    const tui = generation?.tui ? { ...fields(generation.tui, "notify", "notifySound", "staleReminderSeconds", "notifications"),
      customSounds: !!generation.tui.notificationSoundDirectory, soundGeneration } : undefined
    const config = generation?.server?.config
    const automation: AutomationProjection | undefined = config ? automationProjection(config) : undefined
    const views: ReviewerViewProjection[] = engine ? engine.controller.views.map(view => {
      const root = engine!.controller.root(view.request.id)
      return { attempt: view.review ?? "", ...(root ? { root } : {}), head: engine!.heads.get(view.request.sessionID) === view.request.id, view: viewerReport(view, automation) }
    }) : []
    const reviewError = publicError(generation?.serverError), tuiError = publicError(generation?.tuiError)
    return { nonce, revision, historyRevision, location, hosting: hostingProjection(), review: reviewProjection(),
      ...(reviewError ? { reviewError } : {}), ...(automation ? { automation } : {}), ...(tui && { tui }), ...(tuiError ? { tuiError } : {}), modeRevision, views, recent: [...recent] }
  }
  const rootOf = (sessionID: string, signal: AbortSignal): Promise<string> => historyRoot(sessionID, signal)
  const registration = await ctx.rpc.register(reviewerRpc, {
    identity: async () => ({ nonce, pid: process.pid }),
    snapshot: async () => snapshot(),
    history: async (input, call) => {
      const { sessionID, entry, direction, order, permission } = input as { sessionID: string; entry?: string; direction?: "older" | "newer"; order?: HistoryOrder; permission?: HistoryTarget }
      if (!store) return call.error("unavailable", "History storage unavailable", {})
      try {
        const root = await rootOf(sessionID, call.signal)
        const query: HistoryQuery = { type: "history", root, ...(entry ? { entry } : {}), ...(direction ? { direction } : {}),
          ...(order ? { order } : {}), ...(permission ? { permission } : {}) }
        return historySelection(await store.query(query, call.signal) as HistorySelection)
      } catch { return call.error("unavailable", "History unavailable", {}) }
    },
    statistics: async (input, call) => {
      const { sessionID } = input as { sessionID?: string }
      if (!store) return call.error("unavailable", "Statistics storage unavailable", {})
      try {
        const root = sessionID ? await rootOf(sessionID, call.signal) : undefined
        const result = await store.query({ type: "totals", ...(root ? { conversation: { root } } : {}) }, call.signal) as HistoryTotals
        return fields(result, "revision", "totals", "conversation")
      } catch { return call.error("unavailable", "Statistics unavailable", {}) }
    },
    mode: async (input, call) => {
      const { sessionID, set } = input as { sessionID: string; set?: boolean | "toggle" }
      try {
        const root = await rootOf(sessionID, call.signal)
        if (set === undefined) {
          await modes.load(root, call.signal)
          if (modes.status(root) === "unavailable") throw Error("Conversation mode unavailable")
          const enabled = modes.enabled(root)
          return { root, enabled, ...(enabled && yoloToken(root) && { yolo: true }) }
        }
        let enabled: boolean
        if (set === "toggle") enabled = await modes.toggle(root, call.signal)
        else {
          await modes.load(root, call.signal).catch(() => {})
          await modes.set(root, set)
          enabled = set
        }
        modeRevision++
        changed()
        return { root, enabled, ...(enabled && yoloToken(root) && { yolo: true }) }
      } catch { return call.error("unavailable", "Conversation mode unavailable", {}) }
    },
    yolo: async (input, call) => {
      const { sessionID, set } = input as { sessionID: string; set: boolean | "toggle" }
      try {
        return await setYolo(sessionID, set, call.signal)
      } catch { return call.error("unavailable", "YOLO unavailable", {}) }
    },
    instructions: async (input, call) => {
      const { sessionID, set } = input as { sessionID: string; set?: string }
      const limit = watcher.current?.server?.config.maxEvidenceBytes ?? 131072
      if (set !== undefined && Buffer.byteLength(set, "utf8") > limit) return call.error("invalid", "Reviewer instructions exceed the limit", {})
      try {
        const root = await rootOf(sessionID, call.signal)
        if (set !== undefined) { await instructions.write(root, set); changed() }
        return { root, text: await instructions.read(root, limit, call.signal, true), limit }
      } catch { return call.error("unavailable", "Reviewer instructions unavailable", {}) }
    },
    control: async (input) => {
      const { sessionID, permissionID, attempt, action } = input as { sessionID: string; permissionID: string; attempt: string; action: "cancel" | "expedite" }
      const view = engine?.controller.views.find(value => value.request.id === permissionID && value.request.sessionID === sessionID)
      if (!engine || !view) return { result: resolvedIDs.has(permissionID) ? "resolved" as const : "unavailable" as const }
      if (view.resolved) return { result: "resolved" as const }
      if (view.review !== attempt) return { result: "late" as const }
      if (action === "cancel") return { result: engine.controller.cancelAutoApproval(permissionID) ? "accepted" as const : "unavailable" as const }
      if (!engine.controller.expeditable(permissionID)) return { result: "unavailable" as const }
      void engine.controller.approveNow(permissionID)
      return { result: "accepted" as const }
    },
    sound: async (input, call) => {
      const { kind, format } = input as { kind: NotificationKind; format?: "wav" | "mp3" }
      const directory = watcher.current?.tui?.notificationSoundDirectory
      if (!directory) return null
      if (soundReads >= MAX_SOUND_READS) return call.error("unavailable", "Sound reads busy", {})
      soundReads++
      try { return await soundFiles(directory)(kind, call.signal, format) }
      finally { soundReads-- }
    },
  })
  emit = revision => { void registration.events.emit("changed", { revision }).catch(() => {}) }
  lifecycle.addCleanup(() => registration.dispose())
  lifecycle.signal.throwIfAborted()
  await watcher.start()
  await engineWork
  return { companion, nonce, policy: () => watcher.current, hosting: () => hostingBinder.current, snapshot, engine: () => engine,
    modes, instructions, stateRoot }
}
