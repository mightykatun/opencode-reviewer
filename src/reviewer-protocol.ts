import { Rpc } from "@opencode/plugin/rpc"
import type { View } from "./controller.js"
import type { HostRequest } from "./host-types.js"
import { notificationKinds } from "./notification-types.js"
import type { NotificationConfig } from "./notification-config.js"

const nonceSchema = { type: "string", minLength: 36, maxLength: 36 } as const
const nonceRegex = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
export const validNonce = (value: unknown): value is string => typeof value === "string" && nonceRegex.test(value)

/** Proof that an HTTP endpoint dispatches to this exact plugin instance. */
const identitySchema = {
  type: "object",
  properties: { nonce: nonceSchema, pid: { type: "integer", minimum: 1 } },
  required: ["nonce", "pid"], additionalProperties: false,
} as const
const empty = { type: "object", properties: {}, additionalProperties: false } as const
const text = { type: "string", minLength: 1, maxLength: 16384 } as const
const errors = { scope: empty, unavailable: empty } as const
const string = { type: "string" } as const
const nonempty = { type: "string", minLength: 1 } as const
const flag = { type: "boolean" } as const
const count = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const
const amount = { type: "number", minimum: 0, maximum: Number.MAX_VALUE } as const
const object = (required: Record<string, object>, optional: Record<string, object> = {}) => ({
  type: "object", properties: { ...required, ...optional }, required: Object.keys(required), additionalProperties: false,
} as const)
const choices = (...values: string[]) => ({ type: "string", enum: values } as const)
const either = (...schemas: object[]) => ({ anyOf: schemas })
const nullable = (schema: object) => either({ type: "null" }, schema)
const usage = either(object({ input: count, output: count }, { cost: amount }), object({ cost: amount }))
const assessment = object({ safe: flag, reason: nonempty, desc: nonempty }, { steering: nonempty, usage, toolCalls: count })
const preview = object({}, { safe: flag, desc: string, reason: string, steering: string, reasonComplete: flag, steeringComplete: flag })
const progress = either(
  object({ attempt: count, phase: choices("retrieving", "retrieval-retrying", "asking", "evaluating", "retrying", "thinking") }),
  object({ attempt: count, phase: choices("streaming") }, { preview }),
)
const decision = choices("once", "reject")
const request = object({ id: nonempty, sessionID: nonempty }, { action: string, source: object({ assistantID: nonempty, id: nonempty }) })
const view = object({
  request, status: choices("identifying", "unidentified", "analyzing", "complete", "unavailable", "unrelated", "suspended"),
}, {
  review: nonempty, assessment, progress, error: string, autoDecision: decision, steering: string, steerable: flag,
  approvalPendingConfirmed: flag, retained: flag, resolved: flag,
  autoApproval: either(object({ status: choices("countdown"), seconds: count }),
    object({ status: choices("waiting", "checking", "allowing", "cancelled", "failed", "approved") })),
})
const controls = object({ banner: flag, sound: flag })
const tui = object({ notify: flag, notifySound: flag, staleReminderSeconds: count, customSounds: flag, soundGeneration: count,
  notifications: object(Object.fromEntries(notificationKinds.map(kind => [kind, controls]))) })
const snapshot = object({
  nonce: nonceSchema, revision: count, historyRevision: count, location: object({ directory: nonempty }, { workspaceID: nonempty }),
  hosting: either(object({ status: choices("verified") }), object({ status: choices("unavailable"), reason: choices("unregistered", "foreign", "unreachable") })),
  review: either(object({ enabled: { const: true } }), object({ enabled: { const: false }, reason: choices("no-policy", "invalid-policy", "hosting", "engine") })),
  views: { type: "array", items: object({ attempt: string, head: flag, view }, { root: nonempty }) },
  recent: { type: "array", maxItems: 64, items: object({ sessionID: nonempty, permissionID: nonempty, attempt: nonempty, decision, revision: count }) },
}, { reviewError: string, tuiError: string, tui, modeRevision: count,
  automation: object({ autoApprove: flag, autoRejectSteering: flag, fastMode: flag }, { unavailable: choices("ledger") }) })

const order = object({ completed: count, tie: text, id: text })
const context = object({ root: text, session: text, permission: text, review: text, configuredModel: text, provider: text,
  category: choices("bash", "edit", "mcp", "custom", "external_directory", "skill", "registered-tool", "tool") })
const payload = object({ safe: flag, desc: nonempty, completedAt: count }, { reportedModel: text, usage, toolCalls: count,
  timing: object({ fullReportMs: amount, ratingMs: amount }) })
const record = object({ context, payload, outcome: choices("auto", "manual", "approved", "rejected", "cancelled") },
  { approvingReview: text, reason: nonempty, steering: nonempty })
const history = object({ revision: count, total: count, rank: count }, { entry: text, older: text, newer: text, order,
  session: text, record, unreadable: flag, deleted: flag })
const since = nullable(count)
const activity = object({ reviews: count, usageRequests: count, retries: count, autoApproved: count, manuallyApproved: count,
  rejected: count, toolCalls: count, timedReviews: count, meanFullReportMs: amount, meanRatingMs: amount, since }, { autoRejected: count, yoloApproved: count })
const totals = object({ requests: count, tokenRequests: count, input: count, output: count, priced: count, cost: amount,
  since, safe: count, unsafe: count, ratingsSince: since, activity })
const statistics = object({ revision: count, totals }, { conversation: object({ totals, partialHistory: flag }) })

/** Viewer controls name the exact permission and the attempt they saw. */
const controlInput = {
  type: "object",
  properties: { sessionID: text, permissionID: text, attempt: text, action: { enum: ["cancel", "expedite"] } },
  required: ["sessionID", "permissionID", "attempt", "action"], additionalProperties: false,
} as const
const controlOutput = {
  type: "object", properties: { result: { enum: ["accepted", "late", "unavailable", "resolved"] } },
  required: ["result"], additionalProperties: false,
} as const

/** The server reviewer's public RPC. The viewer and the server's own self-binding
 * share this contract. Reports may quote private content. Location identity and
 * reviewer instructions for the editor cross this boundary, but captured evidence,
 * conversation transcripts and credentials do not. Viewers name sessions, never
 * filesystem read targets or roots. The server resolves conversation ancestry. */
export const reviewerRpc = Rpc.define({
  id: "opencode-reviewer",
  methods: {
    identity: { input: empty, output: identitySchema },
    /** Current revision, hosting status, review availability, viewer settings and pending views. */
    snapshot: { input: empty, output: snapshot, errors },
    /** One indexed saved report of the named session's conversation. */
    history: {
      input: { type: "object", properties: { sessionID: text, entry: text, direction: { enum: ["older", "newer"] },
        order, permission: { type: "object", properties: { session: text, permission: text }, required: ["session", "permission"], additionalProperties: false } },
        required: ["sessionID"], additionalProperties: false },
      output: history, errors,
    },
    /** Lifetime totals, with the named session's conversation totals when given. */
    statistics: { input: { type: "object", properties: { sessionID: text }, additionalProperties: false }, output: statistics, errors },
    /** Read or set the review mode of the named session's root conversation. */
    mode: {
      input: { type: "object", properties: { sessionID: text, set: { type: "boolean" } }, required: ["sessionID"], additionalProperties: false },
      output: object({ root: text, enabled: flag }, { yolo: flag }), errors,
    },
    yolo: {
      input: object({ sessionID: text, set: flag }),
      output: object({ root: text, yolo: flag }), errors,
    },
    /** Read or replace the reviewer instructions of the named session's root conversation.
     * `limit` is the effective byte limit. A larger `set` is rejected with `invalid` before any write. */
    instructions: {
      input: { type: "object", properties: { sessionID: text, set: { type: "string", maxLength: 16 * 1024 * 1024 } }, required: ["sessionID"], additionalProperties: false },
      output: { type: "object", properties: { root: text, text: { type: "string" }, limit: { type: "integer", minimum: 0 } }, required: ["root", "text", "limit"], additionalProperties: false },
      errors: { ...errors, invalid: empty },
    },
    control: { input: controlInput, output: controlOutput, errors },
    /** Bundled or configured sound bytes selected by kind, never by path. */
    sound: {
      input: { type: "object", properties: { kind: { enum: notificationKinds }, format: { enum: ["wav", "mp3"] } },
        required: ["kind"], additionalProperties: false },
      output: { anyOf: [{ type: "null" }, { type: "object", properties: { format: { enum: ["mp3", "wav"] }, data: { type: "string" } }, required: ["format", "data"], additionalProperties: false }] },
      errors,
    },
  },
  events: {
    /** Small invalidation. Subscribers fetch a fresh snapshot by revision. */
    changed: { schema: { type: "object", properties: { revision: { type: "integer", minimum: 0 } }, required: ["revision"], additionalProperties: false } },
  },
})

export interface ReviewerIdentity { nonce: string; pid: number }

export function readIdentity(value: unknown): ReviewerIdentity | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  const { nonce, pid } = value as Record<string, unknown>
  if (!validNonce(nonce)) return
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return
  return { nonce, pid }
}

export type HostingProjection = { status: "verified" } | { status: "unavailable"; reason: "unregistered" | "foreign" | "unreachable" }
export type ReviewProjection = { enabled: true } | { enabled: false; reason: "no-policy" | "invalid-policy" | "hosting" | "engine" }

/** Nonsecret automation facts of the active server policy, so a viewer can tell an
 * advisory Safe report from one still waiting for its automatic decision. */
export interface AutomationProjection {
  autoApprove: boolean; autoRejectSteering: boolean; fastMode: boolean
  /** The policy asks for automatic replies but the decision ledger is unavailable, so the
   * flags above are off and every report is advisory. */
  unavailable?: "ledger"
}

/** A confirmed automatic decision, kept briefly so a viewer that fetches the next
 * snapshot after the request vanished can still attribute it. */
export interface ConfirmedDecisionProjection { sessionID: string; permissionID: string; attempt: string; decision: "once" | "reject"; revision: number }

/** The server's snapshot of one location for viewers. `views` are controller
 * views in JSON form plus the attempt token that controls must name. The request
 * inside each view carries identity only: id, sessionID, action and source. */
export interface ReviewerSnapshot {
  nonce: string
  revision: number
  historyRevision: number
  modeRevision?: number
  location: { directory: string; workspaceID?: string }
  hosting: HostingProjection
  review: ReviewProjection
  /** Fixed validation text without filesystem paths. */
  reviewError?: string
  automation?: AutomationProjection
  tui?: Omit<NotificationConfig, "notificationSoundDirectory"> & { customSounds: boolean; soundGeneration: number }
  tuiError?: string
  views: readonly ReviewerViewProjection[]
  recent: readonly ConfirmedDecisionProjection[]
}

export interface ReviewerViewProjection {
  attempt: string
  root?: string
  /** Whether this request is the native head of its own session's queue. */
  head: boolean
  view: Omit<View<Pick<HostRequest, "id" | "sessionID"> & Partial<Pick<HostRequest, "action" | "source">>>, "assessment"> & {
    assessment?: Omit<NonNullable<View["assessment"]>, "metadata">
  }
}
