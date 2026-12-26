import { test } from "node:test"
import assert from "node:assert/strict"
import { add, empty, validate, lifetimeCost, lifetimeReport, lifetimeReportParts, type LifetimeTotals } from "../src/lifetime.js"

const rows = (totals: LifetimeTotals) => lifetimeReport(totals).replace(/ +/g, " ").split("\n").map(line => line.trim())

test("pure aggregate helpers retain weighted means and exact compact presentation", () => {
  let totals = empty()
  for (const [safe, full, rating] of [[true, 1000, 200], [false, 3000, 600], [true, 2000, 400], [false, 10000, 1000]] as const) {
    totals = add(totals, { ...empty(), safe: safe ? 1 : 0, unsafe: safe ? 0 : 1, ratingsSince: 1,
      activity: { ...empty().activity, reviews: 1, timedReviews: 1, meanFullReportMs: full, meanRatingMs: rating, since: 1 } })
  }
  totals = add(totals, { ...empty(), requests: 2, tokenRequests: 1, input: 100, output: 20, priced: 2, cost: 0.15, since: 2,
    activity: { ...empty().activity, usageRequests: 2, retries: 2, autoApproved: 1, manuallyApproved: 2, rejected: 1, since: 2 } })
  assert.equal(totals.activity.timedReviews, 4)
  assert.deepEqual(rows(totals), [
    "Reviews 4", "Safe 2 (50.0%)", "Unsafe 2 (50.0%)", "",
    "Permission decisions", "Auto-approved 1", "Manually approved 2", "YOLO-approved 0", "Auto-rejected 0", "Manually rejected 1", "",
    "Performance", "Avg. time to rating 0.55s", "Avg. time to full report 4.00s", "",
    "Usage", "Input tokens 100 (partial coverage)", "Output tokens 20 (partial coverage)", "Retrieval tool calls 0", "Model retries 2", "Total cost $0.1500",
  ])
  assert.equal(totals.since, 2); assert.equal(totals.ratingsSince, 1)
})

test("missing costs count as zero without pricing labels while token coverage stays independent", () => {
  assert.equal(lifetimeCost(empty()), "lifetime: no recorded usage")
  assert.deepEqual(rows(empty()), ["Reviews 0", "Safe 0 (n/a)", "Unsafe 0 (n/a)", "",
    "Permission decisions", "Auto-approved 0", "Manually approved 0", "YOLO-approved 0", "Auto-rejected 0", "Manually rejected 0", "",
    "Performance", "Avg. time to rating unavailable", "Avg. time to full report unavailable", "",
    "Usage", "Input tokens unavailable", "Output tokens unavailable", "Retrieval tool calls 0", "Model retries 0", "Total cost $0.0000"])
  const unpriced = { ...empty(), requests: 1, tokenRequests: 1, input: 10, output: 2, since: 1 }
  assert.equal(lifetimeCost(unpriced), "lifetime: $0.0000")
  const zero = { ...empty(), requests: 1, priced: 1, since: 1 }
  assert.equal(lifetimeCost(zero), "lifetime: $0.0000")
  assert.match(lifetimeReport(zero), /Input tokens +unavailable/)
  const mixed = add(unpriced, zero)
  assert.equal(lifetimeCost(mixed), "lifetime: $0.0000")
  assert.match(lifetimeReport(mixed), /Input tokens +10 \(partial coverage\)\n  Output tokens +2 \(partial coverage\)/)
  const paid = add(mixed, { ...empty(), requests: 1, priced: 1, cost: 0.25, since: 1 })
  assert.equal(lifetimeCost(paid), "lifetime: $0.2500")
  assert.ok(rows(paid).includes("Total cost $0.2500"))
})

test("statistics align grouped counts, limit percentages to ratings and preserve values on narrow screens", () => {
  const totals = { ...empty(), safe: 1125, unsafe: 125, activity: { ...empty().activity, autoApproved: 1050, yoloApproved: 42 } }
  const full = lifetimeReport(totals).split("\n")
  assert.ok(full.filter(line => /\d|unavailable/.test(line)).every(line => line.length === 56))
  assert.deepEqual(full.filter(line => line.includes("%")).map(line => line.trim().replace(/ +/g, " ")), ["Safe 1,125 (90.0%)", "Unsafe 125 (10.0%)"])
  assert.ok(rows(totals).includes("Reviews 1,250"))
  assert.ok(rows(totals).includes("Auto-approved 1,050"))
  assert.ok(rows(totals).includes("YOLO-approved 42"))
  const narrow = lifetimeReportParts(totals, 30, true).map(part => part.text).join("")
  assert.ok(narrow.split("\n").every(line => line.length <= 30 && line.length > 0))
  assert.equal(narrow.replace(/\s+/g, " "), full.join("\n").replace(/\s+/g, " "))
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
  for (const [input, output, expectedInput, expectedOutput] of [
    [544897, 111913, "544k", "111k"],
    [2300, 999, "2.3k", "999"],
    [1000, 0, "1k", "0"],
    [999999, 1000000, "999k", "1M"],
    [2300000, 12999, "2.3M", "12.9k"],
    [2300000000, 2300000000000, "2.3B", "2.3T"],
    [Number.MAX_SAFE_INTEGER, 1000000000000000, "9Q", "1Q"],
  ] as const) {
    const totals = { ...empty(), requests: 1, tokenRequests: 1, input, output, since: 1 }
    assert.ok(rows(totals).includes(`Input tokens ${expectedInput}`))
    assert.ok(rows(totals).includes(`Output tokens ${expectedOutput}`))
    assert.equal(totals.input, input); assert.equal(totals.output, output)
  }
})

test("automatic steering rejections are separate from manual rejections", () => {
  const totals = { ...empty(), safe: 1, unsafe: 3, ratingsSince: 1,
    activity: { ...empty().activity, reviews: 4, rejected: 3, autoRejected: 2, since: 1 } }
  const lines = rows(totals)
  assert.ok(lines.includes("Auto-rejected 2"))
  assert.ok(lines.includes("Manually rejected 1"))
  assert.ok(lines.indexOf("Manually approved 0") < lines.indexOf("Auto-rejected 2"))
  const inconsistent = { ...totals, activity: { ...totals.activity, rejected: 1 } }
  assert.ok(rows(inconsistent).includes("Manually rejected 0"), "never negative")
})
