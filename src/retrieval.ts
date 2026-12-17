import { randomUUID } from "node:crypto"
import type { Config } from "./config.js"
import { DeadlineError, remainingTime, reviewStage, withDeadline } from "./deadline.js"
import type { HostReviewEvidence } from "./host-evidence.js"
import type { JSONObject, JSONValue } from "./host-types.js"
import { RETRIEVAL_CONTRACT, type PromptSet } from "./prompts.js"
import { abortable, cancelBody, modelApiKey, responseText } from "./chat-transport.js"
import { isOpenRouter, reasoningRequest } from "./model-endpoint.js"
import { AssessmentStreamError, httpFailure, networkFailure, transientFailure, TransportRetries } from "./transport-retry.js"
import { TransportOwnership, transportOwnership } from "./transport-ownership.js"
import { leadingLines, lineCount } from "./truncate.js"
import { sumUsage, usageAttempt, type PricingLookup, type Usage } from "./usage.js"
import type { ReviewAttemptEvent } from "./types.js"
import { retrievalArguments, type RetrievalToolName } from "./retrieval-arguments.js"
import { RetrievalLimit, RetrievalRequests, RetrievalResults, retrievalLimits, type RetrievalLimits } from "./retrieval-limits.js"
import { askContext, askContextTool, clarificationEnabled, clarificationQuestions, invalidQuestions, type ContextAsker } from "./clarification.js"

/** One read-only operation executed by the scoped server companion. */
export interface RetrievalExecutor {
  execute(call: { tool: RetrievalToolName; arguments: JSONObject }, base: string, timeoutMs: number, signal: AbortSignal): Promise<JSONObject>
}

/** A lost companion response cannot establish physical server completion. */
export class RetrievalCompletionError extends Error {
  constructor() { super("Companion retrieval completion unavailable") }
}

export type RetrievalEndReason = "finish" | "no-finish" | "retrieval-timeout" | "tools-rejected" | "provider-error"
  | "transport-error" | "malformed-response" | "resource-limit"
export type RetrievalSection = { status: "disabled" | "unavailable" } | {
  status: "completed"
  selection: "agent" | "all-in-order"
  endReason: RetrievalEndReason
  base: string
  notes?: string
  trace: JSONObject[]
  items: JSONObject[]
}
export interface RetrievalOutcome { section: RetrievalSection; limitations: string[]; posts: number; toolCalls: number; usage?: Usage; retainedBytes: number }

export const maxCallsPerRound = 10

const path = { type: "string", description: "Absolute, ~/..., or relative to the stated base directory." }
const offset = { type: "integer", minimum: 1, description: "First line, 1-based." }
const lineLimit = { type: "integer", minimum: 1, description: "Maximum lines." }
const entryLimit = { type: "integer", minimum: 1, maximum: 500, description: "Maximum entries or matches. Default 50." }
const definition = (name: string, description: string, properties: Record<string, unknown>, required: string[]) =>
  ({ type: "function", function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } } })
/** Fixed, byte-stable definitions in a fixed order so provider prompt caches stay valid. */
export const retrievalTools = [
  definition("read", "Inspect UTF-8 text, default 100 lines. Set limit for more. Returns exact line numbers and nextOffset when cut. Use finish to attach files without inspecting them.",
    { path, offset, limit: lineLimit }, ["path"]),
  definition("list", "List one directory (not recursive): names, types and file sizes.", { path, limit: entryLimit }, ["path"]),
  definition("glob", "Find paths matching a glob relative to path (default: base). Supports **, *, ?, [set] and {a,b}. Symlinked directories are listed, not descended.",
    { pattern: { type: "string" }, path, limit: entryLimit }, ["pattern"]),
  definition("grep", "Search UTF-8 files under path (default: base) with a JavaScript regular expression. include filters files by glob; without a slash it matches file names.",
    { pattern: { type: "string" }, path, include: { type: "string" }, ignoreCase: { type: "boolean" }, limit: entryLimit }, ["pattern"]),
  definition("finish", "End retrieval. items selects result IDs or file attachments, most important first. Attachments go directly to the reviewer, without another retrieval turn. Omit limit to attach from offset to EOF within the evidence budget.",
    { items: { type: "array", items: { anyOf: [{ type: "string" }, { type: "object", properties: { path, offset, limit: lineLimit },
      required: ["path"], additionalProperties: false }] } }, notes: { type: "string" } }, ["items"]),
]
/** Root-conversation reviews add the single clarification call before finish. */
export const clarifyingRetrievalTools = [
  ...retrievalTools.slice(0, -1),
  definition(askContextTool, "Ask the conversation's own model about this pending operation. It answers from the session context, not from files: why the operation is needed and what the conversation established. Allowed once per review, so put every question in this one call.",
    { questions: { type: "string", description: "Every question, in one text." } }, ["questions"]),
  retrievalTools.at(-1)!,
]

/** Retrieval ends early for a factual reason; gathered results are still forwarded. */
class RetrievalStop extends Error {
  constructor(readonly reason: RetrievalEndReason, message: string) { super(message) }
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
type Attachment = { path: string; offset?: number; limit?: number }
interface Finish { items: (string | Attachment)[]; notes?: string }
interface Selection { items: string[]; unknown: string[]; notes?: string }
const invalidFinish = "invalid arguments: finish requires items (result IDs or files with path and optional positive offset/limit) and optional notes (string)"
function attachment(value: unknown): value is Attachment {
  return object(value) && typeof value.path === "string" && value.path.length > 0 && value.path.length <= 16384 && !value.path.includes("\0")
    && Object.keys(value).every(key => key === "path" || ((key === "offset" || key === "limit") && Number.isSafeInteger(value[key]) && (value[key] as number) > 0))
}

interface ToolCall { id: string; name: string; arguments: string; extra?: Record<string, unknown> }
/** Provider reasoning continuation fields on an assistant tool-call message. */
const continuation = ["reasoning_details", "reasoning_content"] as const
function parseTurn(envelope: unknown): { message: Record<string, unknown>; calls: ToolCall[] } {
  const choices = object(envelope) ? envelope.choices : undefined
  if (!object(envelope) || envelope.error != null || !Array.isArray(choices) || choices.length !== 1)
    throw new RetrievalStop("provider-error", "Retrieval API did not return one completion")
  const choice = choices[0], message = object(choice) ? choice.message : undefined
  if (!object(choice) || !object(message) || choice.error != null || (message.refusal != null && message.refusal !== "")
    || choice.finish_reason === "content_filter")
    throw new RetrievalStop("provider-error", "Retrieval API returned an error, refusal or filtered completion")
  if (choice.finish_reason === "length") throw new AssessmentStreamError("Retrieval output token limit reached")
  const raw = message.tool_calls
  if (raw != null && !Array.isArray(raw)) throw new RetrievalStop("malformed-response", "Retrieval tool calls are malformed")
  const calls = (raw ?? []).map((call: unknown) => {
    const fn = object(call) ? call.function : undefined
    if (!object(call) || typeof call.id !== "string" || !call.id || (call.type !== undefined && call.type !== "function")
      || !object(fn) || typeof fn.name !== "string" || typeof fn.arguments !== "string")
      throw new RetrievalStop("malformed-response", "Retrieval tool calls are malformed")
    return { id: call.id, name: fn.name, arguments: fn.arguments,
      ...(object(call.extra_content) ? { extra: call.extra_content } : {}) }
  })
  return { message, calls }
}

interface Dependencies {
  fetcher: typeof fetch
  environment?: NodeJS.ProcessEnv
  pricing?: PricingLookup
  onUsage?: (usage: Usage) => void
  onRetry?: () => unknown
  observe: (event: ReviewAttemptEvent) => void
  review: string
  progress: (phase: "retrieving" | "retrieval-retrying" | "asking") => void
  executor: RetrievalExecutor
  /** Offered only when clarificationEnabled holds for this review. */
  asker?: ContextAsker
  /** Smaller ceilings for offline boundary tests. */
  limits?: Partial<RetrievalLimits>
}

/** The retrieval stage: a tool-calling loop that chooses documents, then a
 * forced finish turn for selection. Never produces a verdict. */
export async function retrieveDocuments(evidence: HostReviewEvidence, config: Config, prompts: PromptSet,
  signal: AbortSignal, deps: Dependencies): Promise<RetrievalOutcome> {
  const base = evidence.kind === "shell" ? evidence.cwd : evidence.location.directory
  const cached = (text: string) => isOpenRouter(config.baseURL)
    ? [{ type: "text", text, cache_control: { type: "ephemeral" } }] : text
  const retries = new TransportRetries(), ownership = new TransportOwnership(transportOwnership(signal))
  const limits = { ...retrievalLimits, ...deps.limits }
  const retained = new RetrievalResults(limits), { results, trace } = retained
  const asker = deps.asker && clarificationEnabled(config, evidence) ? deps.asker : undefined
  const tools = asker ? clarifyingRetrievalTools : retrievalTools
  const requests = new RetrievalRequests(limits, (messages, forced) => ({ model: config.model, messages, tools,
    ...(forced ? { tool_choice: { type: "function", function: { name: "finish" } } } : {}),
    max_tokens: config.maxOutputTokens, ...reasoningRequest(config), stream: false }))
  let posts = 0, usage: Usage | undefined, rounds = 0, toolCalls = 0, asked = false
  let selection: Selection | undefined, endReason: RetrievalEndReason = "no-finish", stopDetail = ""
  let completionFailure: RetrievalCompletionError | undefined
  let key: string | undefined
  const execute = (call: Parameters<RetrievalExecutor["execute"]>[0], timeout: number, stage: AbortSignal) =>
    ownership.track(deps.executor.execute(call, base, timeout, stage).catch(error => {
      // A transport failure can arrive after the stage's visible timeout. Keep
      // it through the drain instead of treating it as a completed attachment.
      if (error instanceof RetrievalCompletionError) completionFailure = error
      throw error
    }))

  const post = async (stage: AbortSignal, forced = false) => {
    const request = requests.prepare(forced)
    for (let attempt = 0; ; attempt++) {
      reviewStage(stage, "Retrieval response")
      if (attempt) deps.progress("retrieving")
      stage.throwIfAborted()
      request.charge()
      const accounting = usageAttempt(config.baseURL, config.model, deps.pricing, deps.onUsage), attemptID = randomUUID()
      const requestAbort = new AbortController()
      let failure: unknown, dispatched = false
      try {
        let response: Response
        try {
          dispatched = true
          let pending: Promise<Response>
          try {
            pending = deps.fetcher(`${config.baseURL}/chat/completions`, { method: "POST", redirect: "error",
              signal: AbortSignal.any([stage, requestAbort.signal]),
              headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) }, body: request.body })
          } finally {
            deps.observe({ type: "dispatched", review: deps.review, attempt: attemptID, retry: attempt ? "transport" : "initial" })
            if (attempt) { try { void Promise.resolve(deps.onRetry?.()).catch(() => {}) } catch {} }
          }
          response = await abortable(pending, stage, ownership, cancelBody)
        } catch (error) {
          stage.throwIfAborted()
          throw networkFailure(error, "Retrieval network request failed")
        }
        if (!response.ok) {
          ownership.track(cancelBody(response))
          const failed = httpFailure(response)
          if (!transientFailure(failed)) throw new RetrievalStop("tools-rejected", `Retrieval endpoint rejected the request (HTTP ${response.status})`)
          throw failed
        }
        let envelope: unknown
        try { envelope = JSON.parse(await responseText(response, stage, ownership)) }
        catch (error) {
          stage.throwIfAborted()
          if (error instanceof SyntaxError) throw new RetrievalStop("provider-error", "Retrieval API returned invalid JSON")
          throw error
        }
        accounting.observe(envelope)
        return parseTurn(envelope)
      } catch (error) {
        requestAbort.abort()
        failure = error
      } finally {
        const current = accounting.finalize()
        if (dispatched) {
          deps.observe({ type: "finalized", review: deps.review, attempt: attemptID,
            ...(current ? { usage: { ...current } } : {}), ...(accounting.model() ? { reportedModel: accounting.model() } : {}) })
          usage = posts++ ? sumUsage(usage, current) : current
        }
      }
      stage.throwIfAborted()
      if (transientFailure(failure)) request.check()
      if (failure instanceof RetrievalStop || !await retries.wait(failure, stage, () => deps.progress("retrieval-retrying"))) {
        if (failure instanceof RetrievalStop) throw failure
        throw new RetrievalStop("transport-error", failure instanceof Error ? failure.message : "Retrieval request failed")
      }
      await abortable(ownership.settled(), stage)
    }
  }

  const answer = (call: ToolCall, result: JSONObject) => {
    requests.append({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) })
  }
  const beginInspection = (call: ToolCall, args: JSONValue) => {
    retained.beforeRead()
    return retained.record(rounds, call.name, args, { status: "error", reason: "inspection interrupted before completion" })
  }
  const completeInspection = (id: string, call: ToolCall, result: JSONObject) => {
    retained.update(id, summary(result))
    retained.retain(id, result)
    answer(call, { id, ...result })
  }
  const finishArgs = (call: ToolCall): Finish | undefined => {
    try {
      const value = JSON.parse(call.arguments) as unknown
      if (object(value) && Array.isArray(value.items) && value.items.every(item => typeof item === "string" || attachment(item))
        && (value.notes === undefined || typeof value.notes === "string") && Object.keys(value).every(key => key === "items" || key === "notes"))
        return { items: value.items, ...(typeof value.notes === "string" && value.notes ? { notes: value.notes } : {}) }
    } catch {}
  }
  const finishSelection = async (finished: Finish, stage: AbortSignal, calls: ToolCall[], finish: ToolCall, forced = false) => {
    // Bind all references against the inspection results before reading any
    // attachments. A guessed future ID cannot select an attachment.
    const selected: Selection = { items: [], unknown: [], ...(finished.notes ? { notes: finished.notes } : {}) }
    selection = selected
    endReason = "finish"
    let overflow: RetrievalLimit | undefined
    const pending: (string | { id: string; args: Attachment })[] = []
    // Even if trace space runs out, later references to inspected results
    // still belong to this selection. Only traced attachments may run.
    const record = (tool: string, args: JSONValue, fields: Partial<JSONObject>) => {
      if (overflow) return
      try { return retained.record(rounds, tool, args, fields) }
      catch (error) {
        if (!(error instanceof RetrievalLimit)) throw error
        overflow = error
      }
    }
    for (const [index, call] of calls.entries()) {
      if (call === finish || (forced && index < maxCallsPerRound)) continue
      record(call.name, call.arguments,
        { status: "not-executed", reason: index >= maxCallsPerRound ? "not executed: per-round call limit" : "not executed: finish called" })
    }
    for (const item of finished.items) {
      if (typeof item === "string") {
        if (results.has(item)) { selected.items.push(item); pending.push(item) }
        else selected.unknown.push(item)
      } else {
        const id = record("read", item,
          { delivery: "reviewer", status: "not-executed", reason: "not executed: retrieval ended before attachment collection" })
        if (id) { selected.items.push(id); pending.push({ id, args: item }) }
      }
    }
    const budget = forwarding(config, finished.notes), seen = new Set<string>()
    let failed = 0
    for (const item of pending) {
      if (typeof item === "string") {
        if (!seen.has(item)) { budget.add(item, results.get(item)!); seen.add(item) }
        continue
      }
      reviewStage(stage, "Retrieval attachments")
      if (!budget.capacity) {
        retained.update(item.id, { reason: "not executed: attachment forwarding capacity exhausted" })
        continue
      }
      if (failed >= limits.failedAttachments) throw new RetrievalLimit("failed attachment read count")
      retained.beforeRead()
      const timeout = Math.min(3600000, remainingTime(stage))
      if (timeout <= 0) throw new DeadlineError("Retrieval")
      retained.update(item.id, { status: "error", reason: "attachment read interrupted before completion" })
      deps.observe({ type: "toolDispatched", review: deps.review, call: String(++toolCalls), tool: "read" })
      const result = await execute({ tool: "read", arguments: item.args }, timeout, stage)
      stage.throwIfAborted()
      retained.update(item.id, summary(result))
      retained.retain(item.id, result)
      if (result.status === "ok") budget.add(item.id, result)
      else failed++
    }
    if (overflow) throw overflow
  }

  try {
    await withDeadline(signal, config.retrievalTimeoutMs, async stage => {
      const finishTurn = async () => {
        deps.progress("retrieving")
        try {
          const { calls } = await post(stage, true)
          const finish = calls.slice(0, maxCallsPerRound).find(call => call.name === "finish")
          const finished = finish && finishArgs(finish)
          if (finish && finished) return await finishSelection(finished, stage, calls, finish, true)
          for (const call of calls.slice(maxCallsPerRound)) retained.record(rounds, call.name, call.arguments,
            { status: "not-executed", reason: "not executed: per-round call limit" })
          stopDetail = "The forced finish turn returned no valid finish call."
        } catch (error) {
          if (!(error instanceof RetrievalStop)) throw error
          stopDetail = `The forced finish turn failed (${error.message}).`
        }
      }
      try { key = modelApiKey(config, deps.environment ?? process.env) }
      catch { throw new RetrievalStop("provider-error", "Retrieval API key environment variable is unset or empty") }
      requests.append({ role: "system", content: cached([prompts[evidence.kind].instructions, prompts.retrieval, RETRIEVAL_CONTRACT].join("\n\n")) })
      requests.append({ role: "user", content: cached(JSON.stringify({ ...evidence, relativePathBase: base })) })
      for (;;) {
        if (rounds >= config.maxRetrievalRounds) return finishTurn()
        deps.progress("retrieving")
        const { message, calls } = await post(stage)
        rounds++
        if (!calls.length) return finishTurn()
        const finish = calls.slice(0, maxCallsPerRound).find(call => call.name === "finish")
        const finished = finish && finishArgs(finish)
        if (finish && finished) return finishSelection(finished, stage, calls, finish)
        // Echo provider continuation data unchanged: Gemini rejects a later turn
        // without its thought signatures. It is bounded by the response cap and
        // never reaches evidence, reports or history.
        requests.append({ role: "assistant", content: typeof message.content === "string" ? message.content : null,
          ...Object.fromEntries(continuation.filter(key => message[key] != null).map(key => [key, message[key]])),
          tool_calls: calls.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments },
            ...(call.extra ? { extra_content: call.extra } : {}) })) })
        for (const [index, call] of calls.entries()) {
          let args: JSONValue = call.arguments
          try { args = JSON.parse(call.arguments) as JSONValue } catch {}
          if (index >= maxCallsPerRound) {
            const id = retained.record(rounds, call.name, args, { status: "not-executed", reason: "not executed: per-round call limit" })
            answer(call, { id, status: "error", reason: "not executed: per-round call limit" })
            continue
          }
          if (call === finish) {
            const id = retained.record(rounds, call.name, args, { status: "error", reason: invalidFinish })
            answer(call, { id, status: "error", reason: invalidFinish })
            continue
          }
          if (asker && call.name === askContextTool) {
            const questions = clarificationQuestions(args)
            if (!questions || asked) {
              const [status, reason] = questions ? ["not-executed", `not executed: ${askContextTool} is allowed once per review`] : ["error", invalidQuestions]
              const id = retained.record(rounds, call.name, args, { status, reason })
              answer(call, { id, tool: call.name, status: "error", reason })
              continue
            }
            stage.throwIfAborted()
            const id = beginInspection(call, args)
            asked = true
            deps.observe({ type: "toolDispatched", review: deps.review, call: String(++toolCalls), tool: "ask_context" })
            deps.progress("asking")
            const result = await ownership.track(askContext(asker, prompts.clarification, evidence, questions, config.maxEvidenceBytes, stage))
            stage.throwIfAborted()
            deps.progress("retrieving")
            completeInspection(id, call, result)
            continue
          }
          const validated = retrievalArguments(call.name, args)
          if (!validated.ok) {
            const reason = validated.reason
            const id = retained.record(rounds, call.name, args, { status: "error", reason })
            answer(call, { id, tool: call.name, status: "error", reason })
            continue
          }
          const timeout = Math.min(3600000, remainingTime(stage))
          if (timeout <= 0) throw new DeadlineError("Retrieval")
          stage.throwIfAborted()
          const id = beginInspection(call, args)
          deps.observe({ type: "toolDispatched", review: deps.review, call: String(++toolCalls), tool: call.name as RetrievalToolName })
          const requested = validated.args
          const inspection = { ...requested, limit: requested.limit === undefined ? (call.name === "read" ? 100 : 50) : requested.limit }
          const result = await execute({ tool: call.name as RetrievalToolName, arguments: inspection }, timeout, stage)
          stage.throwIfAborted()
          completeInspection(id, call, result)
        }
      }
    }, "Retrieval")
  } catch (error) {
    // The review's own deadline or cancellation ends the whole review.
    if (signal.aborted || remainingTime(signal) <= 0) throw error
    if (error instanceof RetrievalLimit) { endReason = "resource-limit"; stopDetail = `${error.message}.` }
    else if (error instanceof RetrievalStop) { endReason = error.reason; stopDetail = `${error.message}.` }
    else if (error instanceof DeadlineError) { endReason = "retrieval-timeout"; stopDetail = "The retrieval time budget (retrievalTimeoutMs) expired." }
    else throw error
  }
  // Never let an unsettled retrieval transaction overlap the verdict request.
  await abortable(ownership.settled(), signal)
  if (completionFailure) throw completionFailure
  const forwarded = forward(trace, results, selection, config)
  const limitations = [...forwarded.limitations]
  if (!selection) limitations.unshift(`Retrieval ended without a valid finish selection (${endReason}). ${stopDetail} Retained successful results were forwarded in call order within the forwarding budget.`.replace("  ", " "))
  else if (endReason !== "finish") limitations.unshift(`Retrieval ended after a valid finish selection (${endReason}). ${stopDetail} Retained results from that selection were forwarded within the forwarding budget.`)
  const entries = [...trace.values()]
  if (entries.some(entry => entry.delivery === "reviewer" && entry.status !== "ok"))
    limitations.push("Some selected attachments failed or were not read.")
  return { posts, toolCalls, usage, retainedBytes: retained.retainedBytes, limitations,
    section: { status: "completed", selection: selection ? "agent" : "all-in-order", endReason, base,
      ...(forwarded.notes ? { notes: forwarded.notes } : {}), trace: entries, items: forwarded.items } }
}

/** Trace metadata for one executed call, without content or echoed questions,
 * which the trace already holds as the call's arguments. */
function summary(result: JSONObject): Partial<JSONObject> {
  const { tool: _, content, entries, matches, questions: __, ...rest } = result
  const size: Record<string, number> = {}
  if (typeof content === "string") { size.bytes = Buffer.byteLength(content); size.lines = lineCount(content) }
  if (Array.isArray(entries)) size.entries = entries.length
  if (Array.isArray(matches)) size.matches = matches.length
  return { ...rest, ...(Object.keys(size).length ? { size } : {}) }
}

/** Forward selected (or all) successful results within maxFiles read items and
 * maxEvidenceBytes of content, truncating to exact leading lines or entries. */
function forward(trace: Map<string, Record<string, JSONValue>>, results: Map<string, JSONObject>, selection: Selection | undefined,
  config: Pick<Config, "maxFiles" | "maxEvidenceBytes">) {
  const mark = (id: string, forwarded: string, reason?: string) => {
    const entry = trace.get(id)
    if (entry) { entry.forwarded = forwarded; if (reason) entry.omittedReason = reason }
  }
  for (const id of results.keys()) mark(id, "not-selected")
  const output = forwarding(config, selection?.notes, mark)
  const order = selection ? [...new Set(selection.items)] : [...results.keys()]
  for (const id of order) {
    const result = results.get(id)
    if (result) output.add(id, result)
  }
  const forwarded = output.finish(), unknown = [...new Set(selection?.unknown)]
  if (unknown.length) forwarded.limitations.unshift(`The finish selection referenced unknown or failed result IDs: ${unknown.slice(0, 20).map(id => JSON.stringify(id)).join(", ")}.`)
  return forwarded
}

/** One budget algorithm serves attachment admission and final evidence assembly. */
function forwarding(config: Pick<Config, "maxFiles" | "maxEvidenceBytes">, notes?: string,
  mark: (id: string, forwarded: string, reason?: string) => void = () => {}) {
  const limitations: string[] = [], items: JSONObject[] = []
  let budget = config.maxEvidenceBytes, files = 0, omitted = false
  if (notes !== undefined) {
    const size = Buffer.byteLength(notes)
    if (size > budget) { notes = undefined; limitations.push("Retriever notes were omitted because they exceed the forwarding byte budget.") }
    else budget -= size
  }
  const add = (id: string, result: JSONObject) => {
    const { status: _, tool, content, entries, matches, ...rest } = result
    if (tool === "read" && files >= config.maxFiles) { mark(id, "omitted", "file-count limit"); omitted = true; return }
    const item: Record<string, JSONValue> = { id, tool: tool ?? null, ...rest }
    if (typeof content === "string") {
      const size = Buffer.byteLength(content)
      if (size <= budget) { item.content = content; budget -= size; mark(id, "full") }
      else {
        const prefix = leadingLines(content, budget)
        if (!prefix.lines) { mark(id, "omitted", "forwarded byte budget exhausted"); omitted = true; return }
        item.content = prefix.text
        if (typeof rest.startLine === "number") item.endLine = rest.startLine + prefix.lines - 1
        // A clarification answer may already have been cut to the result size limit.
        const earlier = object(rest.truncated) && typeof rest.truncated.omittedLines === "number" ? rest.truncated.omittedLines : 0
        item.truncated = { omittedLines: lineCount(content) - prefix.lines + earlier }
        delete item.totalLines; delete item.nextOffset
        budget -= prefix.bytes; omitted = true
        mark(id, "truncated")
      }
      if (tool === "read") files++
    } else {
      const key = Array.isArray(entries) ? "entries" : "matches", list = (Array.isArray(entries) ? entries : matches) as JSONValue[] ?? []
      const kept: JSONValue[] = []
      for (const value of list) {
        const size = Buffer.byteLength(JSON.stringify(value)) + 1
        if (size > budget) break
        kept.push(value); budget -= size
      }
      if (list.length && !kept.length) { mark(id, "omitted", "forwarded byte budget exhausted"); omitted = true; return }
      item[key] = kept
      if (kept.length < list.length) { item.truncated = { omittedEntries: list.length - kept.length }; omitted = true; mark(id, "truncated") }
      else mark(id, "full")
    }
    items.push(item as JSONObject)
  }
  return { add, get capacity() { return budget > 0 && files < config.maxFiles }, finish() {
    return { items, notes, limitations: [...limitations, ...(omitted
      ? ["Some retrieved results were omitted or truncated to fit maxFiles read items and the maxEvidenceBytes forwarding budget; truncated items keep exact leading lines or entries."] : [])] }
  } }
}
