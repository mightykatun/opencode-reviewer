import type { Config } from "./config.js"
import type { PromptSet } from "./prompts.js"
import { readHostEvidence } from "./host-evidence-reader.js"
import type { HostReaderClient } from "./host-reader.js"
import type { HostReviewEvidence } from "./host-evidence.js"
import { review, type ReviewerDependencies } from "./reviewer.js"
import { ownedReview, type ReviewEvaluation } from "./review-admission.js"
import type { HostInvocation, HostRequestSnapshot, JSONObject } from "./host-types.js"
import type { ReviewObservation, VerdictResult } from "./types.js"
import { uiText } from "./ui-text.js"
import { sessionInstructionsSnapshot } from "./session-instructions-snapshot.js"
import { CompanionBusyError } from "./companion-reads.js"
import { waitForCompanionCapacity, type CompanionAccess } from "./companion-access.js"
import { boundedHostJSON } from "./host-request.js"
import { RetrievalCompletionError, type RetrievalExecutor } from "./retrieval.js"
import { DeadlineError, remainingTime, withDeadline } from "./deadline.js"
import { sessionContextAsker, type SessionGenerator } from "./clarification.js"
import { operationSummary, steeringContext } from "./steering-follow-up.js"
import { inputDigest } from "./steering-terminal.js"
import type { ChainHandle, ChainSnapshot, SteeringChains, SteeringContext } from "./steering-chains.js"
import type { SteeringClaim } from "./steering-claim.js"

export interface HostReviewerDependencies extends Omit<ReviewerDependencies, "steeringContext"> {
  loadSessionInstructions?: (signal: AbortSignal) => Promise<string>
  /** Synchronous accounting setup using the validated evidence kind. */
  observeEvidence?: (evidence: HostReviewEvidence, invocation: HostInvocation) => ReviewObservation | void
  /** The engine registers this review separately from optional accounting. */
  prepareSteering?: (evidence: HostReviewEvidence, invocation: HostInvocation, claim: SteeringClaim,
    signal: AbortSignal) => Promise<ChainSnapshot | undefined>
  /** The location's in-process evidence source. */
  access: CompanionAccess
}

/** A later call can arrive between native resolution and acknowledgement.
 * Wait only for the transaction, never for the previous evaluator's report. */
export function prepareChainReview(chains: SteeringChains, review: string, root: string,
  current: () => boolean, attach: (handle: ChainHandle) => void): NonNullable<HostReviewerDependencies["prepareSteering"]> {
  return async (evidence, invocation, claim, signal) => {
    if (!current() || root !== evidence.conversation.root.id) return
    const { sessionID, assistantID, callID, tool } = invocation
    const pending = chains.pending(sessionID)
    if (pending) await withDeadline(signal, Math.min(5000, remainingTime(signal) / 3), () => pending, "Steering confirmation")
    signal.throwIfAborted()
    if (!current()) return
    const context = chains.begin({ sessionID, assistantID, callID, tool, claim, review, root, permissionID: evidence.permission.id,
      prompt: evidence.conversation.rootMessageID, operation: operationSummary(evidence), digest: inputDigest(invocation.input) })
    if (!context) return
    try { attach(context.handle) } catch {
      chains.abandon(context.handle)
      return
    }
    return context.snapshot
  }
}

/** Advisory evaluation only. Admission/mode/queue/presentation are controller
 * responsibilities, and no permission write is available at this boundary.
 * Physical evidence, POSTs, retries and cleanup share one evaluator lease/budget.
 */
export function evaluateHostReview(client: HostReaderClient & SessionGenerator, snapshot: HostRequestSnapshot, config: Config,
  prompts: PromptSet, parent: AbortSignal, onIdentified: () => void, dependencies: HostReviewerDependencies): ReviewEvaluation<VerdictResult | null> {
  return ownedReview(parent, config.timeoutMs, async signal => {
    const { loadSessionInstructions, prepareSteering, access, ...captured } = dependencies
    const sessionInstructions = loadSessionInstructions
      ? await sessionInstructionsSnapshot(loadSessionInstructions, signal) : captured.sessionInstructions
    signal.throwIfAborted()
    const owned = await readHostEvidence(client, snapshot, config, signal, access, config.autoRejectSteering && !!prepareSteering)
    signal.throwIfAborted()
    if (!owned) throw new Error(uiText.review.evidenceUnavailable)
    if (owned.result.status !== "ready") return null
    onIdentified()
    signal.throwIfAborted()
    const { observeEvidence, ...reviewer } = captured
    let observation: ReviewObservation | void = undefined
    try { observation = observeEvidence?.(owned.result.evidence, owned.invocation) } catch { /* Accounting cannot change review. */ }
    signal.throwIfAborted()
    const evidence = owned.result.evidence
    let context: SteeringContext | undefined
    if (config.autoRejectSteering && prepareSteering && owned.claim) {
      try {
        const offered = await prepareSteering(evidence, owned.invocation, owned.claim, signal)
        if (offered?.issues.length) context = await steeringContext(client, offered, owned.snapshot.request, signal, owned.invocation)
      } catch { signal.throwIfAborted() }
    }
    signal.throwIfAborted()
    return review(evidence, config, signal, { ...reviewer, sessionInstructions, ...(observation ? { observation } : {}), prompts,
      ...(context && { steeringContext: context }),
      retrieval: reviewer.retrieval ?? companionRetrieval(access, config.maxEvidenceBytes),
      // Retrieval offers it only for root conversations (clarificationEnabled).
      clarification: reviewer.clarification ?? sessionContextAsker(client, evidence.conversation.current.id) })
  })
}

/** Model-chosen read-only operations run in the scoped companion at its location.
 * Ordinary failures become factual tool results; cancellation and deadlines propagate. */
export function companionRetrieval(access: CompanionAccess, maxBytes: number): RetrievalExecutor {
  return { async execute(call, base, timeoutMs, signal) {
    const end = performance.now() + Math.min(timeoutMs, remainingTime(signal))
    let raw: unknown, completionFailed = false
    try {
      raw = await waitForCompanionCapacity(signal, async () => {
        const remaining = Math.min(3600000, end - performance.now(), remainingTime(signal))
        if (remaining <= 0) throw new DeadlineError("Retrieval")
        try {
          // The caller races its logical deadline and owns this call until the
          // companion responds after draining. The companion enforces the sent budget.
          return await access.retrieve({ base, call, timeoutMs: remaining, maxBytes }, signal)
        } catch (error) {
          // Only explicit pre-admission refusals prove no work was started.
          if (!(error instanceof CompanionBusyError)) completionFailed = true
          throw error
        }
      }, timeoutMs)
    } catch {
      if (completionFailed) throw new RetrievalCompletionError()
      signal.throwIfAborted()
      return { tool: call.tool, status: "error", reason: "companion retrieval unavailable" }
    }
    signal.throwIfAborted()
    const value = boundedHostJSON(raw) as JSONObject | undefined
    if (!value || typeof value !== "object" || Array.isArray(value) || value.tool !== call.tool
      || (value.status !== "ok" && value.status !== "error"))
      return { tool: call.tool, status: "error", reason: "companion returned no usable result" }
    if (Buffer.byteLength(JSON.stringify(value)) > maxBytes) return { tool: call.tool, status: "error", reason: "result exceeds size limit" }
    return value
  } }
}
