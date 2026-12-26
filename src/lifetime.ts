import { uiText } from "./ui-text.js"

export interface LifetimeActivity {
  reviews: number
  usageRequests: number
  retries: number
  autoApproved: number
  manuallyApproved: number
  rejected: number
  toolCalls: number
  /** Confirmed automatic steering rejections, read from a separate ledger. Absent when unknown. */
  autoRejected?: number
  yoloApproved?: number
  timedReviews: number
  meanFullReportMs: number
  meanRatingMs: number
  since: number | null
}
const emptyActivity = (): LifetimeActivity => ({ reviews: 0, usageRequests: 0, retries: 0, autoApproved: 0, manuallyApproved: 0, rejected: 0, toolCalls: 0,
  timedReviews: 0, meanFullReportMs: 0, meanRatingMs: 0, since: null })

export interface LifetimeTotals {
  requests: number
  tokenRequests: number
  input: number
  output: number
  priced: number
  cost: number
  since: number | null
  safe: number
  unsafe: number
  ratingsSince: number | null
  activity: LifetimeActivity
}
const empty = (): LifetimeTotals => ({ requests: 0, tokenRequests: 0, input: 0, output: 0, priced: 0, cost: 0, since: null,
  safe: 0, unsafe: 0, ratingsSince: null, activity: emptyActivity() })
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0

export function validate(value: LifetimeTotals): LifetimeTotals {
  if (!value || ![value.requests, value.tokenRequests, value.input, value.output, value.priced, value.safe, value.unsafe, value.safe + value.unsafe].every(count)
    || !amount(value.cost) || value.priced > value.requests || value.tokenRequests > value.requests
    || value.requests > value.tokenRequests + value.priced
    || (!value.tokenRequests && (value.input !== 0 || value.output !== 0))
    || (value.requests > 0 ? !count(value.since) || value.since > 8.64e15 : value.since !== null || value.input !== 0 || value.output !== 0)
    || (!value.priced && value.cost !== 0)
    || (value.safe + value.unsafe > 0 ? !count(value.ratingsSince) || value.ratingsSince > 8.64e15 : value.ratingsSince !== null)) {
    throw new Error("Invalid lifetime usage totals")
  }
  const activity = value.activity
  if (!activity || ![activity.reviews, activity.usageRequests, activity.retries, activity.autoApproved,
    activity.manuallyApproved, activity.rejected, activity.toolCalls, activity.timedReviews].every(count)
    || activity.reviews > value.safe + value.unsafe || activity.usageRequests > value.requests || activity.timedReviews > activity.reviews
    || ![activity.meanFullReportMs, activity.meanRatingMs].every(amount) || activity.meanRatingMs > activity.meanFullReportMs
    || (!activity.timedReviews && (activity.meanFullReportMs !== 0 || activity.meanRatingMs !== 0))
    || (activity.reviews || activity.usageRequests || activity.retries || activity.autoApproved || activity.manuallyApproved || activity.rejected || activity.toolCalls
      ? !count(activity.since) || activity.since > 8.64e15 : activity.since !== null)) throw new Error("Invalid lifetime activity totals")
  return value
}

/** Merge online means using their weights, never a history of individual timings. */
function mean(left: number, leftCount: number, right: number, rightCount: number): number {
  if (!leftCount) return right
  if (!rightCount) return left
  return left + (right - left) * (rightCount / (leftCount + rightCount))
}

export function add(left: LifetimeTotals, right: LifetimeTotals): LifetimeTotals {
  return validate({
    requests: left.requests + right.requests, input: left.input + right.input, output: left.output + right.output,
    tokenRequests: left.tokenRequests + right.tokenRequests,
    priced: left.priced + right.priced, cost: left.cost + right.cost,
    since: left.since === null ? right.since : right.since === null ? left.since : Math.min(left.since, right.since),
    safe: left.safe + right.safe, unsafe: left.unsafe + right.unsafe,
    ratingsSince: left.ratingsSince === null ? right.ratingsSince : right.ratingsSince === null ? left.ratingsSince : Math.min(left.ratingsSince, right.ratingsSince),
    activity: {
      reviews: left.activity.reviews + right.activity.reviews,
      usageRequests: left.activity.usageRequests + right.activity.usageRequests,
      retries: left.activity.retries + right.activity.retries,
      autoApproved: left.activity.autoApproved + right.activity.autoApproved,
      manuallyApproved: left.activity.manuallyApproved + right.activity.manuallyApproved,
      rejected: left.activity.rejected + right.activity.rejected,
      toolCalls: left.activity.toolCalls + right.activity.toolCalls,
      timedReviews: left.activity.timedReviews + right.activity.timedReviews,
      meanFullReportMs: mean(left.activity.meanFullReportMs, left.activity.timedReviews, right.activity.meanFullReportMs, right.activity.timedReviews),
      meanRatingMs: mean(left.activity.meanRatingMs, left.activity.timedReviews, right.activity.meanRatingMs, right.activity.timedReviews),
      since: left.activity.since === null ? right.activity.since : right.activity.since === null ? left.activity.since : Math.min(left.activity.since, right.activity.since),
    },
  })
}

export { empty }

export function lifetimeCost(totals: LifetimeTotals): string {
  if (!totals.requests) return uiText.lifetime.empty
  return uiText.lifetime.cost(totals.cost.toFixed(4))
}

export interface LifetimeReportPart {
  text: string
  tone?: "info" | "success" | "error" | "warning" | "muted"
  bold?: boolean
}

/** Both scopes use the same rows. Only ratings share a denominator. */
export function lifetimeReportParts(totals: LifetimeTotals, width = 56, compact = false): LifetimeReportPart[] {
  const copy = uiText.lifetime
  const reviews = totals.safe + totals.unsafe, activity = totals.activity
  const autoRejected = activity.autoRejected ?? 0, manuallyRejected = Math.max(0, activity.rejected - autoRejected)
  const parts: LifetimeReportPart[] = []
  const heading = (text: string) => {
    if (parts.length) parts.push({ text: compact ? "\n" : "\n\n" })
    parts.push({ text, tone: "info", bold: true })
  }
  const value = (label: string, text: string, tone?: LifetimeReportPart["tone"], bold = false) => {
    const gap = width - label.length - text.length
    parts.push({ text: gap > 0 ? " ".repeat(gap) : "\n" + " ".repeat(Math.max(0, width - text.length)) })
    parts.push({ text, tone, bold })
  }
  const row = (label: string, text?: string, tone?: LifetimeReportPart["tone"], bold = false) => {
    const indent = `  ${label}`
    parts.push({ text: `\n${indent}` })
    value(indent, text ?? copy.noValue, text === undefined ? "muted" : tone, bold)
  }
  heading(copy.reviews)
  value(copy.reviews, copy.count(reviews), "info", true)
  row(copy.safe, copy.dialogRating(totals.safe, reviews), "success")
  row(copy.unsafe, copy.dialogRating(totals.unsafe, reviews), "error")

  heading(copy.decisions)
  row(copy.autoApproved, copy.count(activity.autoApproved), "success")
  row(copy.manuallyApproved, copy.count(activity.manuallyApproved), "success")
  row(copy.yoloApproved, copy.count(activity.yoloApproved ?? 0), "warning")
  row(copy.autoRejected, copy.count(autoRejected), "error")
  row(copy.manuallyRejected, copy.count(manuallyRejected), "error")

  heading(copy.performance)
  row(copy.averageRating, activity.timedReviews ? copy.dialogTime(activity.meanRatingMs) : undefined)
  row(copy.averageFullReport, activity.timedReviews ? copy.dialogTime(activity.meanFullReportMs) : undefined)

  heading(copy.usage)
  const tokens = (count: number) => totals.tokenRequests ? copy.dialogTokens(count, totals.tokenRequests < totals.requests) : undefined
  row(copy.input, tokens(totals.input))
  row(copy.output, tokens(totals.output))
  row(copy.toolCalls, copy.count(activity.toolCalls))
  row(copy.retries, copy.count(activity.retries))
  row(copy.totalCost, copy.dialogCost(totals.cost), "info", true)
  return parts
}

export function lifetimeReport(totals: LifetimeTotals): string {
  return lifetimeReportParts(totals).map(part => part.text).join("")
}
