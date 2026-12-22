import { test } from "node:test"
import assert from "node:assert/strict"
import { add, empty, validate, lifetimeCost, lifetimeReport } from "../src/lifetime.js"

test("pure aggregate helpers retain weighted means and exact compact presentation", () => {
  let totals = empty()
  for (const [safe, full, rating] of [[true, 1000, 200], [false, 3000, 600], [true, 2000, 400], [false, 10000, 1000]] as const) {
    totals = add(totals, { ...empty(), safe: safe ? 1 : 0, unsafe: safe ? 0 : 1, ratingsSince: 1,
      activity: { ...empty().activity, reviews: 1, timedReviews: 1, meanFullReportMs: full, meanRatingMs: rating, since: 1 } })
  }
  totals = add(totals, { ...empty(), requests: 2, tokenRequests: 1, input: 100, output: 20, priced: 2, cost: 0.15, since: 2,
    activity: { ...empty().activity, usageRequests: 2, retries: 2, autoApproved: 1, manuallyApproved: 2, rejected: 1, since: 2 } })
  assert.equal(totals.activity.timedReviews, 4)
  assert.equal(lifetimeReport(totals), [
    "Reviews: 4", "Retries: 2", "Tokens: 100 in 20 out (partial coverage)", "Tool calls: 0", "Cost: $0.1500", "",
    "Safe: 2 (50.0%)", "Unsafe: 2 (50.0%)", "Auto-approved: 1 (25.0%)", "YOLO-approved: 0", "Manually approved: 2 (50.0%)", "Auto-rejected: 0 (0.0%)", "Rejected: 1 (25.0%)", "",
    "Average time to full report: 4.00s", "Average time to rating: 0.55s",
  ].join("\n"))
  assert.equal(totals.since, 2); assert.equal(totals.ratingsSince, 1)
})

test("missing costs count as zero without pricing labels while token coverage stays independent", () => {
  assert.equal(lifetimeCost(empty()), "lifetime: no recorded usage")
  assert.equal(lifetimeReport(empty()), ["Reviews: 0", "Retries: 0", "Tokens: unavailable", "Tool calls: 0", "Cost: $0.0000", "",
    "Safe: 0 (n/a)", "Unsafe: 0 (n/a)", "Auto-approved: 0 (n/a)", "YOLO-approved: 0", "Manually approved: 0 (n/a)", "Auto-rejected: 0 (n/a)", "Rejected: 0 (n/a)", "",
    "Average time to full report: unavailable", "Average time to rating: unavailable"].join("\n"))
  const unpriced = { ...empty(), requests: 1, tokenRequests: 1, input: 10, output: 2, since: 1 }
  assert.equal(lifetimeCost(unpriced), "lifetime: $0.0000")
  const zero = { ...empty(), requests: 1, priced: 1, since: 1 }
  assert.equal(lifetimeCost(zero), "lifetime: $0.0000")
  assert.match(lifetimeReport(zero), /Tokens: unavailable/)
  const mixed = add(unpriced, zero)
  assert.equal(lifetimeCost(mixed), "lifetime: $0.0000")
  assert.match(lifetimeReport(mixed), /Tokens: 10 in 2 out \(partial coverage\)/)
  const paid = add(mixed, { ...empty(), requests: 1, priced: 1, cost: 0.25, since: 1 })
  assert.equal(lifetimeCost(paid), "lifetime: $0.2500")
  assert.ok(lifetimeReport(paid).split("\n").includes("Cost: $0.2500"))
})

test("invalid aggregate components and overflow fail explicitly", () => {
  const original = { ...empty(), safe: 1, ratingsSince: 1,
    activity: { ...empty().activity, reviews: 1, timedReviews: 1, meanFullReportMs: 1000, meanRatingMs: 100, since: 1 } }
  for (const change of [{ safe: -1 }, { unsafe: 0.5 }, { ratingsSince: null }, { ratingsSince: 9e15 },
    { safe: Number.MAX_SAFE_INTEGER, unsafe: 1 }, { requests: 1 }, { cost: Infinity }, { input: 1 }]) {
    assert.throws(() => validate({ ...original, ...change }))
  }
  for (const change of [{ retries: -1 }, { autoApproved: 0.5 }, { manuallyApproved: -1 }, { rejected: 0.5 },
    { rejected: Infinity }, { timedReviews: 2 }, { meanRatingMs: 1001 },
    { meanFullReportMs: Infinity }, { since: null }, { timedReviews: 0 }, { usageRequests: 1 }]) {
    assert.throws(() => validate({ ...original, activity: { ...original.activity, ...change } }))
  }
  assert.throws(() => add({ ...original, safe: Number.MAX_SAFE_INTEGER }, original))
  assert.throws(() => add({ ...original, activity: { ...original.activity, manuallyApproved: Number.MAX_SAFE_INTEGER } },
    { ...original, activity: { ...original.activity, manuallyApproved: 1 } }))
  assert.throws(() => add({ ...original, activity: { ...original.activity, toolCalls: Number.MAX_SAFE_INTEGER } },
    { ...empty(), activity: { ...empty().activity, toolCalls: 1, since: 1 } }))
  assert.equal(validate(original), original)
})

test("statistics abbreviate token counts without rounding up or changing recorded totals", () => {
  for (const [input, output, expected] of [
    [544897, 111913, "544k in 111k out"],
    [2300, 999, "2.3k in 999 out"],
    [1000, 0, "1k in 0 out"],
    [999999, 1000000, "999k in 1M out"],
    [2300000, 12999, "2.3M in 12.9k out"],
    [2300000000, 2300000000000, "2.3B in 2.3T out"],
    [Number.MAX_SAFE_INTEGER, 1000000000000000, "9Q in 1Q out"],
  ] as const) {
    const totals = { ...empty(), requests: 1, tokenRequests: 1, input, output, since: 1 }
    assert.ok(lifetimeReport(totals).split("\n").includes(`Tokens: ${expected}`))
    assert.equal(totals.input, input); assert.equal(totals.output, output)
  }
})

test("automatic steering rejections are a separate row and Rejected counts only manual rejections", () => {
  const totals = { ...empty(), safe: 1, unsafe: 3, ratingsSince: 1,
    activity: { ...empty().activity, reviews: 4, rejected: 3, autoRejected: 2, since: 1 } }
  const lines = lifetimeReport(totals).split("\n")
  assert.ok(lines.includes("Auto-rejected: 2 (50.0%)"))
  assert.ok(lines.includes("Rejected: 1 (25.0%)"))
  assert.ok(lines.indexOf("Manually approved: 0 (0.0%)") < lines.indexOf("Auto-rejected: 2 (50.0%)"))
  const inconsistent = { ...totals, activity: { ...totals.activity, rejected: 1 } }
  assert.ok(lifetimeReport(inconsistent).split("\n").includes("Rejected: 0 (0.0%)"), "never negative")
})
