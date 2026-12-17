import { reviewStage } from "./deadline.js"
import type { CodeModeCandidates, HostLocation } from "./host-types.js"
import { indexDefinitions } from "./host-catalog.js"
import { readRegisteredTool, validRegisteredTool, type RegisteredTool, type ToolCatalogRead } from "./host-tool.js"
import { boundedCopy, boundedField } from "./tool-evidence.js"
import { transportOwnership } from "./transport-ownership.js"

export interface CodeModeEvidence {
  linkage: "unverified"
  observedCalls: number
  omittedCalls: number
  candidates: (CodeModeCandidates["calls"][number] & { definition?: RegisteredTool })[]
}

/** A bounded observation set, never a guessed mapping or parsed JavaScript plan. */
export async function collectCodeModeCandidates(captured: CodeModeCandidates, location: HostLocation,
  bytes: number, values: number, signal: AbortSignal, tools?: ToolCatalogRead) {
  const codeMode: CodeModeEvidence = { linkage: "unverified", observedCalls: captured.calls.length + captured.omitted,
    omittedCalls: captured.calls.length + captured.omitted, candidates: [] }
  const initial = boundedField("codeMode", codeMode, bytes, values)
  let remainingBytes = bytes - initial.bytes, remainingValues = values - initial.values
  const limitations = [
    "The permission is linked exactly to the outer Code Mode invocation, but its individual inner tool call is unverified. No candidate has been selected as the operation being approved.",
    "Candidates are possible inner calls captured before evidence collection: calls sharing the outer call ID, and calls with their own ID observed in the same session and assistant message while the outer call was running. A candidate may be completed, a direct sibling call or a call of another concurrent Code Mode program, and later calls are not included. Shared messages, timing and order do not establish which program or call owns the permission.",
  ]
  for (const candidate of captured.calls) {
    reviewStage(signal, "Evidence collection")
    try {
      const separator = codeMode.candidates.length ? 1 : 0
      const saved = String(codeMode.omittedCalls).length - String(codeMode.omittedCalls - 1).length
      const { tool, input, codemode } = candidate
      const copy = boundedCopy({ tool, input, ...(codemode !== undefined && { codemode }) }, remainingBytes - separator + saved, remainingValues)
      codeMode.candidates.push(copy.value)
      codeMode.omittedCalls--
      remainingBytes -= copy.bytes + separator - saved
      remainingValues -= copy.values
    } catch { /* Omit the entire candidate without truncating its arguments. */ }
  }
  if (codeMode.omittedCalls) limitations.push(`${codeMode.omittedCalls} captured candidate call(s) omitted whole because their complete arguments were unavailable or exceeded capture/evidence limits.`)
  let registry: ReturnType<typeof indexDefinitions> | undefined
  if (!tools) limitations.push("Candidate tool definitions unavailable: scoped registry reader unavailable.")
  else if (codeMode.candidates.length) try {
    const pending = tools(signal)
    const raw = await (transportOwnership(signal)?.track(pending) ?? pending)
    reviewStage(signal, "Evidence collection")
    registry = indexDefinitions(raw, location, new Set(codeMode.candidates.map(call => call.tool)))
  } catch {
    reviewStage(signal, "Evidence collection")
    limitations.push("Candidate tool definitions unavailable: scoped registry read failed.")
  }
  for (const [index, candidate] of codeMode.candidates.entries()) {
    reviewStage(signal, "Evidence collection")
    if (registry === undefined) continue
    const result = readRegisteredTool(registry(candidate.tool), candidate.tool, candidate.codemode, remainingBytes, remainingValues)
    limitations.push(...result.limitations.map(reason => `Candidate ${index + 1}: ${reason}`))
    if (result.definition) {
      candidate.definition = result.definition
      remainingBytes -= result.bytes
      remainingValues -= result.values
    }
  }
  return { codeMode, limitations, remainingBytes, remainingValues }
}

/** Validate optional candidate observations independently of the exact outer input. */
export function validCodeModeEvidence(value: unknown): value is CodeModeEvidence {
  const shape = (value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value) && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
  if (!shape(value, ["linkage", "observedCalls", "omittedCalls", "candidates"]) || value.linkage !== "unverified"
    || typeof value.observedCalls !== "number" || !Number.isSafeInteger(value.observedCalls)
    || typeof value.omittedCalls !== "number" || !Number.isSafeInteger(value.omittedCalls) || value.omittedCalls < 0
    || !Array.isArray(value.candidates) || value.candidates.length > 64
    || value.observedCalls !== value.candidates.length + value.omittedCalls) return false
  return value.candidates.every((candidate: unknown) => {
    if (!shape(candidate, ["tool", "input"], ["codemode", "definition"]) || typeof candidate.tool !== "string" || !candidate.tool
      || (candidate.codemode !== undefined && typeof candidate.codemode !== "boolean")
      || !candidate.input || typeof candidate.input !== "object" || Array.isArray(candidate.input)) return false
    return candidate.definition === undefined || validRegisteredTool(candidate.definition, candidate.tool)
  })
}
