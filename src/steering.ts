import { STEERING_REJECTION_CONTRACT } from "./prompts.js"
import type { AssessmentPreview, ReviewKind } from "./types.js"

/** Prefix of the native reject message the requesting agent reads. The prefix
 * avoids native muted-denial phrases. Model text is preserved, so the host may
 * still render a message muted when that text contains a denial phrase. */
const STEERING_PREFIX = "Rejected by opencode-reviewer:"

const calls: Record<ReviewKind, string> = { shell: "shell tool call", edit: "edit tool call",
  "external-directory": "external directory tool call", skill: "skill tool call", tool: "registered tool call" }

/** Fixed closing sentences from STEERING-REJECTION-CONTRACT.md, sent only to the requesting agent, never shown in the UI. */
export function steeringFollowUpSentence(category?: ReviewKind): string {
  const call = category ? calls[category] : "tool call of the same type"
  return STEERING_REJECTION_CONTRACT.replace(/\s+/g, " ").replaceAll("{{call}}", () => call)
}

/** Normalize the exact components retained for a dispatched correction. */
export function normalizeSteering(reason: string, steering: string) {
  const sentence = (value: string) => {
    const text = value.replace(/\s+/g, " ").trim()
    return /[.!?]$/.test(text) ? text : `${text}.`
  }
  return Object.freeze({ reason: sentence(reason), steering: sentence(steering) })
}

export function steeringMessage(reason: string, steering: string, category?: ReviewKind): string {
  const text = normalizeSteering(reason, steering)
  return `${STEERING_PREFIX} ${text.reason} ${text.steering} ${steeringFollowUpSentence(category)}`
}

/** A Unsafe rating whose reason and steering are complete and nonempty. */
export function steeringReady(value: AssessmentPreview | undefined, complete: boolean): { reason: string; steering: string } | undefined {
  if (value?.safe !== false || !value.reason?.trim() || !value.steering?.trim()) return
  if (!complete && (!value.reasonComplete || !value.steeringComplete)) return
  return { reason: value.reason.trim(), steering: value.steering.trim() }
}
