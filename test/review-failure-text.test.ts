import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { setImmediate as settle } from "node:timers/promises"
import { Controller } from "../src/controller.js"
import { DeadlineError } from "../src/deadline.js"
import { httpFailure, networkFailure } from "../src/transport-retry.js"
import { reviewFailureMessages, reviewFailureText, reviewStageLabels } from "../src/review-failure-text.js"
import { uiText } from "../src/ui-text.js"

const failures = uiText.review.failures, stages = uiText.review.stages
const forbiddenErrorPunctuation = /[\u2014\u003b\u00b7\u2027\u2219\u22c5\u30fb]/
const source = readdirSync(new URL("../src/", import.meta.url))
  .filter(name => /\.tsx?$/.test(name) && name !== "ui-text.ts" && name !== "review-failure-text.ts")
  .map(name => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8")).join("\n")

test("every mapped internal message and stage label is still produced by the source", () => {
  for (const message of reviewFailureMessages.keys()) assert.ok(source.includes(JSON.stringify(message)), message)
  for (const stage of reviewStageLabels.keys()) assert.ok(source.includes(JSON.stringify(stage)), stage)
  assert.ok(source.includes("`Reviewer HTTP ${response.status}`"))
  assert.ok(source.includes("`API key environment variable ${config.apiKeyEnv} is unset or empty`"))
})

test("every fixed failure and stage copy entry has an internal source", () => {
  // apiKeyMissing is sourced by pattern from the transport's selector-naming error, never by exact message.
  const fixed = Object.keys(failures).filter(key => key !== "apiKeyMissing" && typeof failures[key as keyof typeof failures] === "string")
  assert.deepEqual([...new Set(reviewFailureMessages.values())].sort(), fixed.sort())
  assert.deepEqual([...new Set(reviewStageLabels.values())].sort(), Object.keys(stages).sort())
})

test("review failures display their interface copy", () => {
  for (const [message, key] of reviewFailureMessages) assert.equal(reviewFailureText(new Error(message)), failures[key])
  assert.equal(reviewFailureText(httpFailure(new Response(null, { status: 503 }))), failures.http(503))
  assert.equal(reviewFailureText(httpFailure(new Response(null, { status: 401 }))), failures.http(401))
  assert.equal(reviewFailureText(networkFailure(new TypeError("PRIVATE"), "Reviewer network request failed")), failures.network)
  assert.equal(reviewFailureText(new Error("API key environment variable REVIEW_KEY is unset or empty")), failures.apiKeyMissing)
  assert.doesNotMatch(failures.apiKeyMissing, /REVIEW_KEY/, "the server's environment selector never reaches viewers")
  assert.equal(reviewFailureText(new Error("ENOENT: no such file, open '/home/user/secret/policy.json'")), uiText.review.failed, "path-naming host errors stay on the server")
  assert.equal(reviewFailureText(new Error(uiText.review.evidenceUnavailable)), uiText.review.evidenceUnavailable)
})

test("deadlines display only mapped stage labels", () => {
  for (const [label, key] of reviewStageLabels) assert.equal(reviewFailureText(new DeadlineError(label)), failures.timedOut(stages[key]))
  assert.equal(reviewFailureText(new DeadlineError("PRIVATE_STAGE_73")), failures.timedOut(stages.review))
})

test("interface text contains no em dashes, semicolons or middle dots, except graphics", () => {
  const graphics = new Set<unknown>([uiText.review.staticIndicator, uiText.review.scanner])
  // Every formatter runs with each sample in all parameters, covering both sides of its branches.
  const samples: unknown[] = [true, false, 0, 1, 2, "Sample", undefined, "conversation", "lifetime"]
  const texts: string[] = []
  const collect = (value: unknown): void => {
    if (graphics.has(value)) return
    if (typeof value === "string") texts.push(value)
    else if (typeof value === "function") for (const sample of samples) texts.push(String(value(...Array(value.length).fill(sample))))
    else if (value && typeof value === "object") Object.values(value).forEach(collect)
  }
  collect(uiText)
  assert.ok(texts.length > 150)
  for (const text of texts) assert.doesNotMatch(text, forbiddenErrorPunctuation, text)
  for (const message of reviewFailureMessages.keys()) assert.doesNotMatch(reviewFailureText(new Error(message)), forbiddenErrorPunctuation)
})

test("unrecognized failures and malformed HTTP statuses use fixed fallback copy", () => {
  for (const text of ["", "Host client error", "PRIVATE_HOST_73", "Reviewer HTTP 500 PRIVATE_HOST_73",
    "Reviewer HTTP 000", "Reviewer HTTP 600", "Reviewer HTTP 5030", "Reviewer network request failed\nPRIVATE_HOST_73"]) {
    assert.equal(reviewFailureText(new Error(text)), uiText.review.failed)
  }
  assert.equal(reviewFailureText("not an error"), uiText.review.failed)
  assert.equal(reviewFailureText(undefined), uiText.review.failed)
})

test("controller views never expose host text or dynamic deadline stages", async t => {
  const controller = new Controller(async (request, _signal, identify) => {
    if (request.id === "host") throw Error("PRIVATE_HOST_73")
    identify()
    throw new DeadlineError("PRIVATE_STAGE_73")
  }, () => {}, { candidate: () => true })
  t.after(() => controller.dispose())
  for (const id of ["host", "deadline"]) controller.asked({ id, sessionID: "root", action: "shell", resources: [id] })
  await settle()
  assert.deepEqual(controller.views.map(view => [view.status, view.error]), [
    ["unidentified", uiText.review.failed], ["unavailable", failures.timedOut(stages.review)],
  ])
  assert.doesNotMatch(JSON.stringify(controller.views), /PRIVATE_/)
})
