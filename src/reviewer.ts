import type { Config } from "./config.js"
import type { VerdictPreview, VerdictProgress, VerdictResult, ReviewObservation, ReviewAttemptEvent } from "./types.js"
import { randomUUID } from "node:crypto"
import { BUILTIN_PROMPTS, STEERING_FOLLOW_UP_CONTRACT, correctionPrompt, reviewContract, sessionInstructionsPrompt, type PromptSet } from "./prompts.js"
import type { usageAttempt, PricingLookup, Usage } from "./usage.js"
import { remainingTime, reviewStage, withDeadline } from "./deadline.js"
import { SSEParser } from "./sse.js"
import { AssessmentFormatError, StreamingAssessment } from "./streaming-assessment.js"
import { diagnosticAttempt, type DiagnosticObserver } from "./diagnostics.js"
import { AssessmentStreamError, httpFailure, TransportRetries } from "./transport-retry.js"
import { TransportOwnership, transportOwnership } from "./transport-ownership.js"
import { abortable, cancelBody, chatTransport, modelApiKey, readBody, responseText } from "./chat-transport.js"
import type { HostReviewEvidence } from "./host-evidence.js"
import { retrievalConnection, retrievalEnabled } from "./config.js"
import { retrieveDocuments, type RetrievalExecutor, type RetrievalSection } from "./retrieval.js"
import type { ContextAsker } from "./clarification.js"
import type { SteeringContext } from "./steering-chains.js"
import { reasoningRequest } from "./model-endpoint.js"
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const textMetadata = (message: Record<string, unknown>) => (message.role === undefined || message.role === "assistant")
  && message.function_call == null
  && (message.tool_calls == null || (Array.isArray(message.tool_calls) && message.tool_calls.length === 0))
  && (message.refusal == null || message.refusal === "")
const nonTextFinish = (value: unknown) => value === "content_filter" || value === "tool_calls" || value === "function_call"
// A valid non-text completion is terminal for review, but not for accounting.
// Invalid metadata retains its immediate, non-retryable failure policy.
const validMetadata = (delta: Record<string, unknown>) => (delta.role === undefined || delta.role === "assistant")
  && (delta.function_call == null || object(delta.function_call))
  && (delta.tool_calls == null || (Array.isArray(delta.tool_calls) && delta.tool_calls.every(object)))
  && (delta.refusal == null || typeof delta.refusal === "string")
class TerminalAssessmentRejection extends Error {}
const present = (value: unknown) => value != null && value !== "" && !(Array.isArray(value) && value.length === 0)
const reasoning = (delta: Record<string, unknown>) => [delta.reasoning, delta.reasoning_content, delta.reasoning_details].some(present)

/** Observations of one streamed attempt. firstReasoning fires once, only when
 * reasoning arrives before any answer text. */
interface StreamEvents {
  progress(preview?: VerdictPreview): void
  content(): void
  firstReasoning(): void
}

const previewKeys = ["safe", "chain", "chainComplete", "reason", "reasonComplete", "steering", "steeringComplete", "desc"] as const
const samePreview = (left?: VerdictPreview, right?: VerdictPreview) => previewKeys.every(key => left?.[key] === right?.[key])

async function streamedAssessment(response: Response, signal: AbortSignal, ownership: TransportOwnership, accounting: ReturnType<typeof usageAttempt>,
  assessment: StreamingAssessment, events: StreamEvents): Promise<void> {
  const progress = events.progress
  let answering = false, thinking = false
  if (response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "text/event-stream") {
    ownership.track(cancelBody(response))
    throw new Error("Reviewer expected an SSE response")
  }
  let stopped = false, done = false
  let finished: string | undefined
  let id: string | undefined, model: string | undefined
  let last: VerdictPreview | undefined
  let failure: AssessmentStreamError | TerminalAssessmentRejection | undefined
  function invalid(retryable = true): never {
    const message = "Reviewer API did not return a text assessment stream"
    throw retryable && !(failure instanceof TerminalAssessmentRejection) ? new AssessmentStreamError(message) : new Error(message)
  }
  function rejected(): void {
    if (failure instanceof TerminalAssessmentRejection) return
    failure = new TerminalAssessmentRejection("Reviewer API did not return a text assessment stream")
    progress()
  }
  const sse = new SSEParser(({ data, event }) => {
    try {
      reviewStage(signal, "Reviewer response body")
      if (data.trim() === "[DONE]") {
        if (failure instanceof AssessmentStreamError) return
        if (done || (!stopped && !failure) || event !== "message") invalid()
        done = true
        return
      }
      let body: unknown
      try { body = JSON.parse(data) } catch { throw new Error("Reviewer returned invalid SSE API JSON") }
      // Even an invalid/error/late frame can report real usage. Capture it before validation.
      // Usage-only frames may omit the response model. Keep the established identity
      // for generic catalog estimates rather than reverting to a requested alias.
      accounting.observe(object(body) && body.model === undefined && model !== undefined ? { ...body, model } : body)
      reviewStage(signal, "Reviewer response body")
      if (event === "error" || (object(body) && body.error != null)) invalid(false)
      // Once rejected, consume only usage until EOF under the original bounds.
      // No more provisional text can be published or merged into a later attempt.
      if (failure instanceof AssessmentStreamError) {
        const terminal = object(body) && Array.isArray(body.choices) && body.choices.some(choice => object(choice)
          && (choice.error != null || nonTextFinish(choice.finish_reason)
            || (object(choice.delta) && !textMetadata(choice.delta))
            || (object(choice.message) && !textMetadata(choice.message))))
        if (!terminal) return
        // This was already terminal under the invalid-metadata policy. Validate
        // the frame below before allowing any further accounting drain.
        rejected()
      }
      if (done || event !== "message" || !object(body)) invalid()
      if (body.object !== undefined && body.object !== "chat.completion.chunk") invalid()
      for (const key of ["id", "model"] as const) {
        const value = body[key]
        if (value === undefined) continue
        if (typeof value !== "string" || !value) invalid()
        const previous = key === "id" ? id : model
        if (previous !== undefined && previous !== value) invalid()
        if (key === "id") id = value
        else model = value
      }
      if (!Array.isArray(body.choices) || body.choices.length > 1) invalid()
      if (body.choices.length === 0) {
        if (!object(body.usage)) invalid()
        return
      }
      const choice: unknown = body.choices[0]
      if (!object(choice) || choice.index !== 0 || choice.message != null || choice.text != null) invalid()
      if (choice.error != null) invalid(false)
      const finish = choice.finish_reason
      const delta = choice.delta === undefined && (finish === "stop" || finish === "length" || nonTextFinish(finish)) ? {} : choice.delta
      if (!object(delta)) invalid(!nonTextFinish(finish))
      if (!validMetadata(delta)) invalid(false)
      const nonText = nonTextFinish(finish) || !textMetadata(delta)
      if (delta.content != null && typeof delta.content !== "string") invalid(!nonText)
      if (finish != null && finish !== "stop" && finish !== "length" && !nonTextFinish(finish)) invalid(!nonText)
      // A terminal rejection still has completion framing. Once any finish has
      // been accepted, only an identical empty finish or usage-only frames may
      // follow. Check before the rejection drain can discard further deltas.
      if (finished !== undefined && (finish !== finished || !textMetadata(delta)
        || present(delta.content) || reasoning(delta))) invalid(!nonText)
      if (typeof finish === "string") finished = finish
      if (nonText) { rejected(); return }
      // Keep validating framing/identity/metadata, but never parse or publish more
      // assessment text after a terminal rejection, including plausible Safe JSON.
      if (failure instanceof TerminalAssessmentRejection) {
        return
      }
      if (finish === "length") throw new AssessmentStreamError("Reviewer output token limit reached. Increase maxOutputTokens")
      if ((finish != null && finish !== "stop") || (stopped && finish !== "stop")) invalid()
      if (!answering && !thinking && reasoning(delta)) { thinking = true; events.firstReasoning() }
      if (typeof delta.content === "string" && delta.content) {
        answering = true
        events.content()
        assessment.push(delta.content)
        const preview = assessment.preview()
        if (!samePreview(preview, last)) {
          last = preview
          progress(preview)
        }
      }
      if (finish === "stop") stopped = true
    } catch (error) {
      if (!(error instanceof AssessmentStreamError)) throw error
      if (!failure) { failure = error; progress() }
    }
  })
  try { await readBody(response, signal, ownership, (bytes) => sse.push(bytes)) }
  catch (error) {
    signal.throwIfAborted()
    // Even a transient socket failure during accounting cannot retry a refusal.
    if (failure instanceof TerminalAssessmentRejection) throw new Error(error instanceof Error ? error.message : failure.message)
    throw error
  }
  sse.finish()
  if (failure) throw failure
  if (!done || !stopped) throw new AssessmentStreamError("Reviewer stream ended without stop and DONE")
}

export interface ReviewerDependencies {
  sessionInstructions?: string
  fetcher?: typeof fetch
  environment?: NodeJS.ProcessEnv
  prompts?: PromptSet
  pricing?: PricingLookup
  retrievalPricing?: PricingLookup
  onUsage?: (usage: Usage) => void
  onProgress?: (progress: VerdictProgress) => void
  onDiagnostics?: DiagnosticObserver
  onRetry?: () => unknown
  observation?: ReviewObservation
  /** Scoped server operations for the retrieval stage. Without one, an enabled
   * retrieval stage is reported unavailable and the verdict runs alone. */
  retrieval?: RetrievalExecutor
  /** The root conversation's own model, offered to retrieval as ask_context. */
  clarification?: ContextAsker
  /** Open issues and untrusted assistant evidence for the verdict only. */
  steeringContext?: SteeringContext
}

/** Detach the offered evidence before retrieval. Keep internal session and issue
 * identities outside the model conversation even if present on the source. */
function verdictContext({ issues, claim, recentOutput, limitations, omittedOlderItems }: SteeringContext): SteeringContext {
  return structuredClone({
    issues: issues.map(({ ref, original, recent, omittedAttempts }) => ({ ref, original, recent, omittedAttempts })),
    claim, recentOutput, limitations, omittedOlderItems,
  })
}

export async function review(
  evidence: HostReviewEvidence,
  config: Config,
  signal: AbortSignal,
  { fetcher = fetch, environment = process.env, prompts = BUILTIN_PROMPTS,
    pricing, retrievalPricing, onUsage, onProgress, onDiagnostics, onRetry, sessionInstructions, observation = { review: randomUUID() }, retrieval, clarification,
    steeringContext: context }: ReviewerDependencies = {},
): Promise<VerdictResult> {
  // Production already shares a deadline with evidence collection. Direct
  // callers get the same bound, including all internal backoff and POSTs.
  if (remainingTime(signal) === Infinity) {
    let worker: Promise<VerdictResult> | undefined
    try {
      return await withDeadline(signal, config.timeoutMs, (bounded) =>
        worker = review(evidence, config, bounded, { fetcher, environment, prompts, pricing, retrievalPricing, onUsage, onProgress, onDiagnostics, onRetry,
          sessionInstructions, observation, retrieval, clarification, steeringContext: context }))
    } finally { await worker?.catch(() => {}) }
  }
  const key = modelApiKey(config, environment)
  const steering = config.autoRejectSteering
  const steeringContext = steering && context?.issues.length ? verdictContext(context) : undefined
  const offered = steeringContext?.issues.map(issue => issue.ref)
  const chains = steeringContext !== undefined
  const observe = (event: ReviewAttemptEvent) => {
    try { void Promise.resolve(observation.observe?.(event)).catch(() => {}) } catch {}
  }
  // Retrieval POSTs precede the verdict and are summed into its report usage.
  let section: RetrievalSection, extra: string[] = [], prior: { posts: number; usage?: Usage } | undefined
  let toolCalls = 0
  if (!retrievalEnabled(config, evidence.kind)) {
    section = { status: "disabled" }
    extra = ["Retrieval is disabled for this review category; no files were read."]
  } else if (!retrieval) {
    section = { status: "unavailable" }
    extra = ["Retrieval executor unavailable; no files were read."]
  } else {
    const connection = retrievalConnection(config)
    const outcome = await retrieveDocuments(evidence, { ...config, ...connection }, prompts, signal, { fetcher, environment,
      pricing: retrievalPricing ?? (connection.baseURL === config.baseURL ? pricing : undefined), onUsage, onRetry, observe,
      review: observation.review, executor: retrieval, ...(clarification ? { asker: clarification } : {}), progress: phase => {
        if (signal.aborted) return
        try { void Promise.resolve(onProgress?.({ attempt: 0, phase })).catch(() => {}) } catch {}
      } })
    signal.throwIfAborted()
    section = outcome.section; extra = outcome.limitations; toolCalls = outcome.toolCalls
    prior = { posts: outcome.posts, usage: outcome.usage }
  }
  const prompt = prompts[evidence.kind]
  const messages = [
    { role: "system", content: [prompt.instructions, ...(config.autoApprove && config.extraCareful ? [prompts.extraCareful] : []),
      ...(sessionInstructions ? [sessionInstructionsPrompt(sessionInstructions)] : []),
      ...(steering ? [prompts.steering] : []), reviewContract(steering, chains),
      ...(chains ? [STEERING_FOLLOW_UP_CONTRACT] : [])].join("\n\n") },
    { role: "user", content: JSON.stringify({ ...evidence, limitations: [...evidence.limitations, ...extra], retrieval: section,
      ...(chains ? { steeringContext } : {}) }) },
  ]
  const transport = chatTransport("Reviewer", config, { fetcher, pricing, onUsage, onRetry, observe, review: observation.review }, prior)
  let corrections = 0
  const retries = new TransportRetries()
  let startedAttempt = -1
  let retry: "initial" | "transport" | "format" = "initial"
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    let previewActive = false
    const progress = (phase: VerdictProgress["phase"], preview?: VerdictPreview, ordinal = attempt) => {
      if (signal.aborted) return
      previewActive = !!preview
      try { void Promise.resolve(onProgress?.({ attempt: ordinal, phase, ...(preview ? { preview: { ...preview } } : {}) })).catch(() => {}) }
      catch { /* Observational callbacks cannot change review outcomes. */ }
    }
    if (startedAttempt !== attempt) { startedAttempt = attempt; progress(attempt ? "retrying" : "evaluating") }
    const ownership = new TransportOwnership(transportOwnership(signal))
    let contentStarted = false
    reviewStage(signal, "Reviewer response")
    const body = JSON.stringify({ model: config.model, messages, max_tokens: config.maxOutputTokens, ...reasoningRequest(config), stream: config.stream,
      ...(config.stream ? { stream_options: { include_usage: true } } : {}) })
    reviewStage(signal, "Reviewer response")
    const diagnose = onDiagnostics ? diagnosticAttempt(onDiagnostics, attempt) : undefined
    const parse = async (response: Response, accounting: ReturnType<typeof usageAttempt>) => {
      diagnose?.("headers")
      if (!response.ok) {
        ownership.track(cancelBody(response))
        throw httpFailure(response)
      }
      const assessment = new StreamingAssessment({ steering, offered })
      if (config.stream) await streamedAssessment(response, signal, ownership, accounting, assessment, {
        progress: preview => {
          if (typeof preview?.safe === "boolean") diagnose?.("first-rating")
          progress("streaming", preview)
        },
        content: () => { contentStarted = true; diagnose?.("first-content") },
        firstReasoning: () => progress("thinking"),
      })
      else {
        let envelope: unknown
        try { envelope = JSON.parse(await responseText(response, signal, ownership)) }
        catch (error) {
          signal.throwIfAborted()
          if (error instanceof SyntaxError) throw new Error("Reviewer returned invalid API JSON")
          throw error
        }
        accounting.observe(envelope)
        reviewStage(signal, "Assessment validation")
        const choices = object(envelope) ? envelope.choices : undefined
        if (!Array.isArray(choices) || choices.length !== 1) throw new Error("Reviewer API must return one completion")
        const choice = choices[0], message = choice?.message
        // Minimal non-stream providers may omit metadata; explicit values must describe text completion.
        if (!object(choice) || !object(message) || typeof message.content !== "string" || !textMetadata(message)
          || (object(envelope) && envelope.error != null)
          || choice.error != null
          || (choice.index !== undefined && choice.index !== 0)
          || (choice.finish_reason !== undefined && choice.finish_reason !== "stop")) {
          throw new Error("Reviewer API did not return a text assessment")
        }
        if (message.content) { contentStarted = true; diagnose?.("first-content") }
        assessment.push(message.content)
        if (diagnose && typeof assessment.preview()?.safe === "boolean") diagnose("first-rating")
      }
      reviewStage(signal, "Assessment validation")
      try {
        let result: VerdictResult
        try { result = assessment.finish() } finally { diagnose?.("final-validation") }
        if (config.stream) progress("streaming", { ...result, reasonComplete: true,
          ...(steering && { steeringComplete: true }), ...(result.chain && { chainComplete: true }) })
        signal.throwIfAborted()
        return { ...result, toolCalls, metadata: {
          review: observation.review, kind: evidence.kind, configuredModel: config.model, provider: config.baseURL,
          ...(accounting.model() ? { reportedModel: accounting.model() } : {}),
        } }
      }
      catch (error) {
        if (!(error instanceof AssessmentFormatError)) throw error
        if (previewActive) progress("streaming")
        if (corrections++ === config.formatRetries) throw new Error("Reviewer response format invalid after configured attempts")
        messages.push(
          { role: "assistant", content: assessment.content },
          { role: "user", content: correctionPrompt(error.message, steering, chains) },
        )
      }
    }
    try {
      const result = await transport.post({ signal, ownership, key, body, retry }, parse)
      if (result) {
        const { usage } = transport.totals
        return { ...result, ...(usage ? { usage } : {}) }
      }
      retry = "format"
    } catch (error) {
      if (previewActive) progress("streaming")
      if (contentStarted && !(error instanceof AssessmentStreamError)) throw error
      if (!await retries.wait(error, signal, () => {
        startedAttempt = attempt + 1
        progress("retrying", undefined, startedAttempt)
      })) throw error
      retry = "transport"
    }
    // No transport retry or format correction may amplify an unsettled read or
    // cancellation. This wait remains bounded by the original visible deadline.
    await abortable(ownership.settled(), signal)
  }
}
