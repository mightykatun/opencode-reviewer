import { types } from "node:util"
import { remainingTime, reviewStage, withDeadline } from "./deadline.js"
import type { HostReviewEvidence } from "./host-evidence.js"
import type { HostInvocation, HostRequest, JSONObject, JSONValue } from "./host-types.js"
import { sameHostJSON } from "./host-request.js"
import { codeModeToolAction, editTools } from "./host-tool-kind.js"
import { field } from "./host-catalog.js"
import { uniqueTool } from "./host-invocation.js"
import { InvalidHistory, messagePages, type MessageReader } from "./host-message-pages.js"
import { boundedCopy } from "./tool-evidence.js"
import { clipText, parseSteeringClaim, serializedBytes, type SteeringClaim } from "./steering-claim.js"
import { chainLimits, compactAttempt, type ChainAttempt, type ChainSnapshot, type OfferedIssue,
  type OperationSummary, type SteeringContext } from "./steering-chains.js"
import type { ReviewKind } from "./types.js"

/** Review category of a native permission action, matching the host candidate
 * classification. Native actions without their own review category have none. */
export function followUpCategory(action: string): ReviewKind | undefined {
  return action === "shell" ? "shell" : action === "edit" ? "edit" : action === "external_directory" ? "external-directory"
    : action === "skill" ? "skill" : codeModeToolAction(action) ? "tool" : undefined
}

/** Compact summary of a rejected operation: category, tool and its main input. */
export interface RejectedOperation {
  category: ReviewKind
  tool: string
  input: JSONValue
}

interface ReviewedOperation {
  rejected: RejectedOperation
  /** The steered request belongs to the root conversation session. */
  root: boolean
  rootMessageID?: string
}

/** One confirmed steering rejection waiting for the agent's corrected request. */
export interface SteeringRecord extends ReviewedOperation {
  sessionID: string
  assistantID: string
  callID: string
  message: string
}

interface Seen { sessionID: string; assistantID: string; callID: string; category?: ReviewKind; paired?: SteeringRecord }

const summaryInputBytes = 8192
const maxReviewed = 256
const maxCalls = 1024
const maxSeen = 16384
const maxOpen = 256
const maxOpenBytes = 1024 * 1024

function summaryInput(value: JSONValue): JSONValue {
  const serialized = JSON.stringify(value)
  return Buffer.byteLength(serialized) <= summaryInputBytes
    ? JSON.parse(serialized, (_key, item: JSONValue) => item && typeof item === "object" ? Object.freeze(item) : item) as JSONValue
    : Object.freeze({ omitted: "Input exceeds the 8 KiB summary limit." })
}

/** Compact summary of reviewed evidence, never diffs, descriptions or schemas. */
export function rejectedOperation(evidence: HostReviewEvidence): RejectedOperation {
  const input = evidence.kind === "shell" ? { command: evidence.command, cwd: evidence.cwd }
    : evidence.kind === "edit" ? { ...evidence.operation.input,
      ...(evidence.operation.patchOperations ? { patchOperations: evidence.operation.patchOperations as unknown as JSONValue } : {}) }
    : evidence.kind === "external-directory" ? { ...evidence.operation.input, directories: evidence.permission.resources }
    : evidence.operation.input
  return Object.freeze({ category: evidence.kind, tool: evidence.tool, input: summaryInput(input) })
}

const callKey = (sessionID: string, assistantID: string, callID: string) => `${sessionID}\0${assistantID}\0${callID}`

/** In-memory steering follow-up state for one review composition. Nothing is
 * persisted or carried across reconnection. Pairing follows request arrival order. */
export class SteeringFollowUps {
  private reviewed = new Map<string, ReviewedOperation>()
  private open = new Map<string, Set<SteeringRecord>>()
  /** Global insertion order and cached payload sizes, independent of session count. */
  private openSizes = new Map<SteeringRecord, number>()
  private openBytes = 0
  private calls = new Map<string, SteeringRecord>()
  private seen = new Map<string, Seen>()

  private removeOpen(record: SteeringRecord) {
    const size = this.openSizes.get(record)
    if (size === undefined) return
    this.openSizes.delete(record)
    this.openBytes -= size
    const queue = this.open.get(record.sessionID)
    queue?.delete(record)
    if (!queue?.size) this.open.delete(record.sessionID)
  }

  /** Summary of a validated review's evidence, keyed by review ID. */
  observe(review: string, evidence: HostReviewEvidence) {
    this.reviewed.delete(review)
    this.reviewed.set(review, { rejected: rejectedOperation(evidence),
      root: evidence.conversation.current.id === evidence.conversation.root.id,
      ...(evidence.conversation.rootMessageID ? { rootMessageID: evidence.conversation.rootMessageID } : {}) })
    for (const key of this.reviewed.keys()) { if (this.reviewed.size <= maxReviewed) break; this.reviewed.delete(key) }
  }

  /** A confirmed native steering rejection opens a record for its session. */
  steered(request: HostRequest, review: string, message: string) {
    const reviewed = this.reviewed.get(review)
    this.reviewed.delete(review)
    if (!reviewed || !request.source) return
    // A newer root user message ends older root-session steerings.
    for (const record of this.open.get(request.sessionID) ?? []) {
      if (reviewed.root && record.root && record.rootMessageID !== reviewed.rootMessageID) this.removeOpen(record)
    }
    const record = Object.freeze({ ...reviewed, sessionID: request.sessionID,
      assistantID: request.source.assistantID, callID: request.source.id, message })
    const size = Buffer.byteLength(JSON.stringify(record))
    if (size > maxOpenBytes) return
    const queue = this.open.get(request.sessionID) ?? new Set<SteeringRecord>()
    queue.add(record)
    this.open.set(request.sessionID, queue)
    this.openSizes.set(record, size)
    this.openBytes += size
    for (const oldest of this.openSizes.keys()) {
      if (this.openSizes.size <= maxOpen && this.openBytes <= maxOpenBytes) break
      this.removeOpen(oldest)
    }
  }

  /** Pair a newly seen request: the same tool call shares one steering, otherwise
   * the oldest open steering of the same category from an earlier assistant step. */
  asked(request: HostRequest) {
    if (this.seen.has(request.id) || !request.source) return
    const { sessionID } = request, { assistantID, id: callID } = request.source
    const category = followUpCategory(request.action)
    const key = callKey(sessionID, assistantID, callID)
    let paired = this.calls.get(key)
    if (!paired && category) {
      for (const record of this.open.get(sessionID) ?? []) {
        if (record.assistantID === assistantID || record.rejected.category !== category) continue
        paired = record
        this.removeOpen(record)
        this.calls.set(key, paired)
        for (const old of this.calls.keys()) { if (this.calls.size <= maxCalls) break; this.calls.delete(old) }
        break
      }
    }
    this.seen.set(request.id, { sessionID, assistantID, callID, ...(category ? { category } : {}), ...(paired ? { paired } : {}) })
    for (const old of this.seen.keys()) { if (this.seen.size <= maxSeen) break; this.seen.delete(old) }
  }

  paired(requestID: string): SteeringRecord | undefined { return this.seen.get(requestID)?.paired }

  /** An approval of an unpaired request from a later assistant step drops the
   * session's open steerings of its category. Every reply ends request tracking. */
  replied(sessionID: string, requestID: string, decision: string) {
    const seen = this.seen.get(requestID)
    this.seen.delete(requestID)
    if (!seen || seen.sessionID !== sessionID || seen.paired || !seen.category || (decision !== "once" && decision !== "always")) return
    for (const record of this.open.get(sessionID) ?? []) {
      if (record.assistantID !== seen.assistantID && record.rejected.category === seen.category) this.removeOpen(record)
    }
  }

  deleted(sessionID: string) {
    for (const record of this.open.get(sessionID) ?? []) this.removeOpen(record)
    for (const [id, seen] of this.seen) if (seen.sessionID === sessionID) this.seen.delete(id)
    for (const [key, record] of this.calls) if (record.sessionID === sessionID) this.calls.delete(key)
  }

  clear() {
    this.reviewed.clear()
    this.open.clear()
    this.openSizes.clear()
    this.openBytes = 0
    this.calls.clear()
    this.seen.clear()
  }

  /** Open records, oldest first, for tests and diagnostics. */
  pending(sessionID: string): readonly SteeringRecord[] { return [...this.open.get(sessionID) ?? []] }
}

const issueBytes = 2048
const maxOutputItems = 128
const maxParts = 16384
const omittedInput = { omitted: "Input exceeds the summary limit." }

/** Applied only to small, already bounded projections. */
function detached<T>(value: T): T {
  return JSON.parse(JSON.stringify(value), (_, item) => item && typeof item === "object" ? Object.freeze(item) : item)
}

/** Keep just the declared edit scope. Historical patches have no independently
 * validated header projection, so omit them without inspecting the patch body. */
function mainInput(tool: string, input: unknown, patches?: HostReviewEvidence["operation"]["patchOperations"]): JSONObject {
  if (tool === "patch") {
    if (!patches) return { omitted: "Patch body omitted." }
    if (patches.length * serializedBytes({ operation: "add", path: "" }) > chainLimits.entryBytes) return omittedInput
    return { patchOperations: patches.map(({ operation, path, movePath }) =>
      ({ operation, path, ...(movePath !== undefined && { movePath }) })) }
  }
  if (editTools.has(tool)) {
    const path = field(input, "path"), replaceAll = field(input, "replaceAll")
    if (typeof path !== "string") return { omitted: "Edit path unavailable." }
    return { path, ...(tool === "edit" && typeof replaceAll === "boolean" && { replaceAll }) }
  }
  if (tool === "skill") {
    const id = field(input, "id")
    return typeof id === "string" ? { id } : { omitted: "Skill ID unavailable." }
  }
  return input as JSONObject
}

/** The operation has passed host validation. Never retain the evidence graph,
 * any preview, registered definition, candidate or conversation fields. */
export function operationSummary(evidence: HostReviewEvidence): OperationSummary {
  const { kind: category, tool, operation } = evidence
  const identity = { category, tool, ...(tool === "execute" && { outerOnly: true }) }
  const directories = category === "external-directory" ? evidence.permission.resources : undefined
  const input = category === "shell" ? { command: evidence.command, cwd: evidence.cwd }
    : mainInput(tool, operation.input, operation.patchOperations)
  try {
    const value = directories ? { ...boundedCopy(input, chainLimits.entryBytes, maxParts, undefined, true).value, directories } : input
    return detached(boundedCopy({ ...identity, input: value }, chainLimits.entryBytes, maxParts, undefined, true).value)
  } catch {
    if (directories) {
      try {
        return detached(boundedCopy({ ...identity, input: { ...omittedInput, directories } }, chainLimits.entryBytes).value)
      } catch { /* The declared resources also exceed the limit. */ }
    }
    const result = { ...identity, input: omittedInput }
    if (tool.length > chainLimits.entryBytes || serializedBytes(result) > chainLimits.entryBytes) result.tool = "(name omitted)"
    return detached(result)
  }
}

type OutputItem = { type: "text"; text: string; truncated?: true }
  | { type: "tool"; tool: string; input: JSONValue; outerOnly?: boolean }
type Excerpt = Pick<SteeringContext, "recentOutput" | "limitations" | "omittedOlderItems">
const unavailable: Excerpt = { recentOutput: [], limitations: ["Earlier assistant output was unavailable."] }

function visibleText(value: string, bytes: number): OutputItem | undefined {
  const item = { type: "text" as const, text: value }
  if (value.length <= bytes && serializedBytes(item) <= bytes) return item
  // Keep the newest suffix. Bound the temporary copy before reversing by code point.
  const budget = bytes - serializedBytes({ type: "text", text: "", truncated: true }) + 2
  if (budget <= 2) return
  const backwards = Array.from(value.slice(-budget)).reverse().join("")
  const tail = Array.from(clipText(backwards, budget)).reverse().join("")
  if (tail) return { type: "text", text: tail, truncated: true }
}

function historicalCall(tool: string, input: unknown, bytes: number): OutputItem {
  const base = { type: "tool" as const, tool, ...(tool === "execute" && { outerOnly: true }) }
  if (typeof input === "string") return { ...base, input: { omitted: "Tool input still streaming." } }
  try {
    return boundedCopy({ ...base, input: mainInput(tool, input) }, bytes, maxParts, undefined, true).value
  } catch {
    return { ...base, input: { omitted: "Input unavailable within the excerpt limit." } }
  }
}

/** The full assistant message never escapes the page mapper. */
class Output {
  private items: OutputItem[] = []
  private remaining = chainLimits.excerptBytes - 2
  private omitted = 0
  get full() { return this.remaining <= 0 || this.items.length >= maxOutputItems }

  add(value: string, input?: unknown) {
    const text = input === undefined ? value.trim() : value
    if (!text) return
    if (this.full) { this.omitted++; return }
    const budget = this.remaining - (this.items.length ? 1 : 0)
    const item = input === undefined ? visibleText(text, budget) : historicalCall(text, input, budget)
    const size = item ? serializedBytes(item) : 0
    if (!item || size > budget) {
      this.remaining = 0
      this.omitted++
      return
    }
    this.items.push(item)
    this.remaining = item.type === "text" && item.truncated ? 0 : budget - size
  }

  checkpoint(complete: boolean): Excerpt {
    return { recentOutput: [...this.items].reverse(), ...(this.omitted && { omittedOlderItems: this.omitted }),
      ...(!complete && { limitations: ["Earlier assistant output starts after a nearer verified rejection. Older output was omitted."] }) }
  }
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 && !value.includes("\0")
}

function objectInput(input: unknown): boolean {
  return !!input && typeof input === "object" && !types.isProxy(input) && !Array.isArray(input)
    && (Object.getPrototypeOf(input) === Object.prototype || Object.getPrototypeOf(input) === null)
}

/** Check the projected parts without inspecting results, errors, metadata or reasoning text. */
function earlierParts(content: unknown[], end: number, output: Output) {
  const calls = new Set<string>()
  for (let i = end - 1; i >= 0; i--) {
    const part = field(content, String(i)), type = field(part, "type")
    if (type === "reasoning") continue
    if (type === "text") {
      const text = field(part, "text")
      if (typeof text !== "string") throw new InvalidHistory()
      output.add(text)
      continue
    }
    if (type !== "tool") throw new InvalidHistory()
    const id = field(part, "id"), tool = field(part, "name"), state = field(part, "state")
    const status = field(state, "status"), input = field(state, "input")
    if (!identifier(id) || !identifier(tool) || calls.has(id)) throw new InvalidHistory()
    calls.add(id)
    if (status === "streaming") {
      if (typeof input !== "string") throw new InvalidHistory()
    } else if ((status !== "running" && status !== "completed" && status !== "error") || !objectInput(input)) throw new InvalidHistory()
    output.add(tool, input)
  }
}

/** Remove only the final claimed line. The preceding text can share a part
 * with it, and the marker itself can cross multiple adjacent text parts. */
function beforeClaim(content: unknown[], end: number, claim: SteeringClaim, output: Output): number {
  if (!claim.refs && !claim.explanation) return end
  const observed = parseSteeringClaim(content, end)
  if (observed.status !== claim.status || observed.explanation !== claim.explanation || observed.explanationOmitted !== claim.explanationOmitted
    || observed.refs?.join(",") !== claim.refs?.join(",")) throw new InvalidHistory()
  const chunks: string[] = []
  while (end > 0 && field(content[end - 1], "type") === "text") {
    chunks.push(field(content[--end], "text") as string)
  }
  const block = chunks.reverse().join("").replaceAll("\r\n", "\n").trimEnd()
  const line = block.lastIndexOf("\n")
  if (line >= 0) output.add(block.slice(0, line))
  return end
}

async function readExcerpt(reader: MessageReader, snapshot: ChainSnapshot, request: HostRequest, signal: AbortSignal,
  invocation?: HostInvocation): Promise<Excerpt> {
  const { source, sessionID } = request, { boundaries, issues, claim } = snapshot
  if (!source || !identifier(source.assistantID) || !identifier(source.id) || !boundaries.length || boundaries.length !== issues.length
    || boundaries.some(item => !identifier(item.assistantID) || !identifier(item.callID))
    || new Set(boundaries.map(item => item.assistantID)).size !== boundaries.length) return unavailable
  const output = new Output()
  let current = false, done = false
  let verified: Excerpt | undefined, candidate: Excerpt | undefined
  try {
    await withDeadline(signal, Math.min(5000, remainingTime(signal) / 3), async bounded => {
      const read = messagePages(reader, sessionID, "assistant", message => {
        reviewStage(bounded, "Steering excerpt lookup")
        const id = field(message, "id"), content = field(message, "content")
        if (!identifier(id) || field(message, "type") !== "assistant" || types.isProxy(content)
          || !Array.isArray(content) || content.length > maxParts) throw new InvalidHistory()
        if (done || (!current && id !== source.assistantID)) return { id }
        const boundary = boundaries.findIndex(item => item.assistantID === id)
        let end = content.length
        if (!current) {
          const call = uniqueTool(message, id, source.id)
          if (boundary >= 0 || !call || call.status !== "running" || !identifier(call.name) || !objectInput(call.input)) throw new InvalidHistory()
          if (invocation && (call.name !== invocation.tool || !sameHostJSON(call.input, invocation.input))) throw new InvalidHistory()
          end = beforeClaim(content, call.position, claim, output)
          current = true
        } else if (boundary >= 0) {
          const call = uniqueTool(message, id, boundaries[boundary]!.callID)
          const expected = issues[boundary]!.original.operation.tool
          if (!call || !identifier(call.name) || (expected !== "(name omitted)" && call.name !== expected)
            || (call.status !== "completed" && call.status !== "error") || !objectInput(call.input)) {
            done = true
            return { id }
          }
          // Exclude the entire original step, including queued siblings.
          done = boundary === 0
          candidate = output.checkpoint(done)
          return { id }
        }
        earlierParts(content, end, output)
        return { id }
      })
      while (true) {
        const page = await read(bounded)
        // Publish a checkpoint only after every ID and cursor on its page validated.
        verified = candidate
        if (done || output.full || !page.more) return
      }
    }, "Steering excerpt lookup")
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof InvalidHistory) return unavailable
  }
  return verified ?? unavailable
}

/** Only these attempt fields may leave the server. */
function attempt({ operation, reason, steering, explanation, outcome, truncated }: ChainAttempt): ChainAttempt {
  const { category, tool, input, outerOnly } = operation
  return compactAttempt({ operation: { category, tool, input, ...(outerOnly && { outerOnly }) },
    reason, steering, explanation, outcome, truncated }, chainLimits.entryBytes)
}

/** Keep the original and most recent rejection before filling in other attempts. */
function fitIssue(issue: OfferedIssue, bytes: number): OfferedIssue {
  const { ref, original, recent, omittedAttempts = 0 } = issue
  const latest = recent.findLastIndex(item => item.outcome === "rejected")
  const rejection = recent[latest]
  const kept = new Map<number, ChainAttempt>()
  const projected = (first: ChainAttempt): OfferedIssue => {
    const omitted = omittedAttempts + recent.length - kept.size
    return { ref, original: first, recent: [...kept].sort(([a], [b]) => a - b).map(([, value]) => value),
      ...(omitted > 0 && { omittedAttempts: omitted }) }
  }
  if (rejection) kept.set(latest, rejection)
  const latestBytes = rejection ? serializedBytes(rejection) : 0
  const overhead = serializedBytes(projected(original)) - serializedBytes(original) - latestBytes
  const available = bytes - overhead
  const first = compactAttempt(original, Math.max(available - latestBytes, Math.floor(available / 2)))
  if (rejection) kept.set(latest, compactAttempt(rejection, available - serializedBytes(first)))
  for (let i = recent.length - 1; i >= 0; i--) {
    if (i === latest) continue
    const entry = recent[i]!
    kept.set(i, entry)
    const remaining = bytes - serializedBytes(projected(first)) + serializedBytes(entry)
    if (remaining < 384 && serializedBytes(entry) > remaining) { kept.delete(i); break }
    kept.set(i, compactAttempt(entry, remaining))
  }
  return projected(first)
}

function projectClaim({ issues, claim }: ChainSnapshot): SteeringContext["claim"] {
  const { status, refs, explanation, explanationOmitted } = claim
  const liveRefs = refs?.filter(ref => issues.some(issue => issue.ref === ref))
  const base = { status, ...(refs && { refs, liveRefs }) }
  if (!explanation) return { ...base, ...(explanationOmitted && { explanationOmitted }) }
  const overhead = serializedBytes({ ...base, explanation: "", explanationOmitted: true }) - 2
  const clipped = clipText(explanation, chainLimits.claimBytes - overhead)
  return { ...base, explanation: clipped, ...((explanationOmitted || explanation !== clipped) && { explanationOmitted: true }) }
}

/** One verdict-only projection. Native transcript boundaries and private
 * session state never enter the reviewer conversation. */
export async function steeringContext(reader: MessageReader, snapshot: ChainSnapshot, request: HostRequest,
  signal: AbortSignal, invocation?: HostInvocation): Promise<SteeringContext> {
  signal.throwIfAborted()
  const excerpt = await readExcerpt(reader, snapshot, request, signal, invocation)
  signal.throwIfAborted()
  const claim = projectClaim(snapshot)
  const retained = snapshot.issues.map(({ ref, original, recent, omittedAttempts }) =>
    ({ ref, original: attempt(original), recent: recent.map(attempt), omittedAttempts }))
  const issues = retained.map(issue => fitIssue(issue, issueBytes))
  const context = { issues, claim, ...excerpt }
  const cited = new Set(claim.liveRefs)
  const order = issues.map((_, i) => i).sort((a, b) => Number(cited.has(issues[b]!.ref)) - Number(cited.has(issues[a]!.ref)))
  for (const i of order) {
    const budget = chainLimits.contextBytes - serializedBytes(context) + serializedBytes(issues[i])
    const expanded = fitIssue(retained[i]!, budget)
    if (serializedBytes(expanded) <= budget) issues[i] = expanded
  }
  return detached(context)
}
