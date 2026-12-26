/** Compact display only. Stored token counts retain their full precision. */
function compactTokens(count: number): string {
  const units = [[1e15, "Q"], [1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "k"]] as const
  for (const [scale, suffix] of units) if (count >= scale) {
    const precision = count < scale * 100 ? 10 : 1
    return `${Math.floor(count / (scale / precision)) / precision}${suffix}`
  }
  return String(count)
}

const counts = new Intl.NumberFormat("en-US")

/**
 * User-facing interface copy. Edit the values here, then rebuild and restart
 * OpenCode. Keep keys and formatter parameters intact so callers stay typed.
 *
 * This is source-level customization, not a tui.json option or runtime override.
 * Model instructions live in prompts/ and contracts/. Model-written reports and
 * host-owned controls are not interface copy.
 *
 * Review failure lines are copy too, but the errors behind them are not: their
 * internal messages also reach model limitations and diagnostics, so they stay
 * fixed in code. review-failure-text.ts maps each one to `review.failures` and
 * `review.stages` below. Errors raised by the OpenCode host or client have no
 * entry here and are shown verbatim (sanitized).
 *
 * Keep labels short: the review sidebar is 42 columns including padding.
 * Never use em dashes, semicolons or middle dots in text. Only the graphics
 * `review.staticIndicator` and `review.scanner` are exempt. The test in
 * test/review-failure-text.test.ts enforces this.
 */
export const uiText = {
  /** Marks shortened metadata rows and history outcome labels. */
  truncation: "..",
  review: {
    heading: "Permission analysis",
    safe: "✓ Safe",
    unsafe: "✗ Unsafe",
    unavailable: "! Analysis unavailable",
    viewerUnavailable: "Reviewer unavailable. Use native controls.",
    /** The server answers but reviews nothing, by `review.reason`. 42 columns. */
    serverReviewDisabled: {
      "no-policy": "No reviewer policy on the server.",
      "invalid-policy": "Reviewer policy invalid on the server.",
      hosting: "Reviewer needs the background service.",
    } as Record<string, string>,
    controlUnavailable: "Reviewer control unavailable.",
    retrieving: "Retrieving",
    /** The retriever is asking the conversation's own model a question. */
    asking: "Asking",
    evaluating: "Evaluating",
    /** The streamed verdict is reasoning before its report starts. */
    thinking: "Thinking",
    retrying: "Retrying",
    /** Fixed labels before the model's reason. Colored like the rating. */
    reasonForApproval: "Reason for approval:",
    reasonForRejection: "Reason for rejection:",
    /** Label before steering sent to the agent with an automatic rejection. */
    steering: "Steering:",
    /** Shown instead of the scanner when host animations are off. */
    staticIndicator: "[⋯]",
    /** Eight single-cell glyphs animate before the progress label. */
    scanner: { active: "■", inactive: "⬝" },
    /** Fallback when a review fails without an error message. */
    failed: "Review failed",
    evidenceUnavailable: "Exact operation evidence unavailable. Use native controls.",
    /** Recorded for an invalid cli.json entry. Not rendered by any current view. */
    invalidConfiguration: "Invalid configuration",
    /** Detail line under "Analysis unavailable". */
    failures: {
      // Reviewer configuration
      /** The selector name stays on the server. */
      apiKeyMissing: "API key environment variable is unset or empty on the server",
      // Reviewer HTTP transport
      http: (status: number) => `Reviewer HTTP ${status}`,
      network: "Reviewer network request failed",
      responseRead: "Reviewer response read failed",
      emptyResponse: "Reviewer returned an empty HTTP response",
      responseTooLarge: "Reviewer HTTP response exceeds 64 KiB",
      responseEncoding: "Reviewer HTTP response contains invalid UTF-8",
      // Non-streamed responses (stream: false)
      invalidJson: "Reviewer returned invalid API JSON",
      completionCount: "Reviewer API must return one completion",
      noTextAssessment: "Reviewer API did not return a text assessment",
      // Streamed responses (stream: true)
      expectedStream: "Reviewer expected an SSE response",
      noTextStream: "Reviewer API did not return a text assessment stream",
      invalidStreamJson: "Reviewer returned invalid SSE API JSON",
      streamIncomplete: "Reviewer stream ended without stop and DONE",
      streamTooLarge: "Reviewer SSE wire exceeds 4 MiB",
      streamEventTooLarge: "Reviewer SSE event exceeds 64 KiB",
      streamEventCount: "Reviewer SSE exceeds 65536 events",
      streamEndedMidEvent: "Reviewer SSE ended mid-event",
      streamEncoding: "Reviewer SSE contains invalid UTF-8",
      streamParserEnded: "Reviewer SSE parser already ended",
      outputLimit: "Reviewer output token limit reached. Increase maxOutputTokens",
      // Assessment validation
      assessmentTooLarge: "Reviewer assessment exceeds 64 KiB",
      formatInvalid: "Reviewer response format invalid after configured attempts",
      // Conversation context and evidence binding
      conversationScope: "Captured conversation scope unavailable",
      conversationSession: "Conversation session unavailable or mismatched",
      conversationLocation: "Conversation location differs from captured invocation scope",
      conversationAncestry: "Conversation ancestry incomplete: cycle or 16-edge limit",
      rootHistory: "Root-user history response unavailable or invalid",
      rootMessage: "Root-user history message invalid",
      rootHistoryCursor: "Root-user history cursor invalid",
      rootHistoryRepeat: "Root-user history repeats a message",
      project: "Registered invocation project metadata unavailable or ambiguous",
      invocationScope: "Evidence request or invocation scope mismatch",
      conversationMismatch: "Evidence conversation scope mismatch",
      operationScope: "Evidence operation or conversation scope mismatch",
      // Deadlines. `stage` is one of `review.stages`
      timedOut: (stage: string) => `${stage} timed out`,
    },
    /** Stage names used by `failures.timedOut`. */
    stages: {
      review: "Review",
      hostEvidence: "Host evidence lookup",
      companionEvidence: "Companion evidence lookup",
      conversationContext: "Conversation context lookup",
      conversationHistory: "Conversation history lookup",
      evidenceCollection: "Evidence collection",
      evidenceValidation: "Evidence validation",
      retrieval: "Retrieval",
      retrievalResponse: "Retrieval response",
      reviewerResponse: "Reviewer response",
      reviewerResponseBody: "Reviewer response body",
      assessmentValidation: "Assessment validation",
    },
  },
  autoApproval: {
    countdown: (seconds: number) => `Allowed in ${seconds}s`,
    checking: "Checking…",
    cancel: "Cancel",
    allowing: "Allowing…",
    finishing: "Auto-approved. Finishing report…",
    cancelled: "Auto-approval canceled",
    unavailable: "! Auto-approval unavailable. Use native controls.",
  },
  /** Mirrors autoApproval for automatic steering rejections. */
  autoRejection: {
    countdown: (seconds: number) => `Rejected in ${seconds}s`,
    checking: "Checking…",
    cancel: "Cancel",
    allowing: "Rejecting…",
    finishing: "Auto-rejected. Finishing report…",
    cancelled: "Auto-rejection canceled",
    unavailable: "! Auto-rejection unavailable. Use native controls.",
  },
  commands: {
    history: "Reviewer: Report history",
    category: "Reviewer",
    toggle: "Reviewer: Toggle for conversation",
    yolo: "Reviewer: Toggle YOLO mode",
    lifetime: "Reviewer: Statistics",
    instructions: "Reviewer: Session instructions",
  },
  sessionMode: {
    status: { on: "■ reviewer on", off: "■ reviewer off", yolo: "■ reviewer yolo", unavailable: "■ reviewer unavailable" },
    yolo: (enabled: boolean) => enabled ? "YOLO enabled for this conversation." : "YOLO disabled for this conversation.",
    yoloFailed: "YOLO mode could not be changed.",
    saved: (enabled: boolean) => enabled
      ? "Reviewer enabled for this conversation."
      : "Reviewer disabled for this conversation.",
    saveFailed: "Reviewer mode could not be saved.",
    unavailable: "Reviewer setting unavailable. Session ancestry or saved mode could not be read.",
  },
  sessionInstructions: {
    title: "Session instructions",
    close: "Close",
    placeholder: "Type instructions...",
    clear: "Clear",
    apply: "Apply",
    saveFailed: "Session instructions could not be saved.",
    loadFailed: "Session instructions could not be loaded.",
    tooLarge: (limit: number) => `Session instructions exceed maxEvidenceBytes (${limit} bytes).`,
  },
  history: {
    heading: "Analysis history", close: "Close",
    outcomes: { auto: "Auto approved", manual: "Manually approved", approved: "Manually approved", cancelled: "Canceled", rejected: "Rejected" },
    /** Rejected by a confirmed automatic steering rejection. */
    autoRejected: "Auto rejected",
    older: "<", newer: ">", index: (x: number, y: number) => `${x}/${y}`,
    empty: "No history entries", loading: "Loading history", unavailable: "History could not be read",
    unreadable: "! Unreadable entry", model: (model: string) => `model: ${model}`,
    provider: (providerBaseURL: string) => `provider: ${providerBaseURL}`,
    timeToRating: (seconds: string) => `Time to first rating: ${seconds}s`,
    timeToReport: (seconds: string) => `Time to full report: ${seconds}s`,
  },
  usage: {
    tokens: (input: number, output: number) => `tokens: ${input} in ${output} out`,
    toolCalls: (count: number) => `tool calls: ${count}`,
    cost: (amount: string) => `cost: $${amount}`,
  },
  lifetime: {
    title: "Reviewer statistics",
    close: "Close",
    scopeTab: (scope: "conversation" | "lifetime") => scope === "conversation" ? "Conversation" : "Lifetime",
    switchScope: "Tab: switch view",
    scroll: "↑↓: scroll",
    noConversation: "Select a conversation to see its statistics.",
    conversationUnavailable: "Conversation statistics unavailable. Recorded totals have not been reset.",
    loading: "Loading recorded usage…",
    unavailable: "Lifetime usage unavailable. Recorded totals have not been reset.",
    inlineUnavailable: "lifetime: usage unavailable",
    empty: "lifetime: no recorded usage",
    cost: (amount: string) => `lifetime: $${amount}`,
    requests: (count: number) => `${count} requests with recorded usage`,
    tokens: (input: number, output: number, partial: boolean) => `token: ${input} in ${output} out${partial ? " (partial coverage)" : ""}`,
    tokensUnavailable: "tokens unavailable",
    tokenCoverage: (available: number, total: number) => `Token counts available: ${available}/${total} requests`,
    pricingCoverage: (available: number, total: number) => `Pricing available: ${available}/${total} requests`,
    since: (date: string) => `Recorded since: ${date}`,
    ratings: (safe: number, unsafe: number) => `ratings: ${safe} ✓ ${unsafe} ✗`,
    reviews: "Reviews",
    safe: "Safe",
    unsafe: "Unsafe",
    decisions: "Permission decisions",
    autoApproved: "Auto-approved",
    manuallyApproved: "Manually approved",
    yoloApproved: "YOLO-approved",
    autoRejected: "Auto-rejected",
    manuallyRejected: "Manually rejected",
    performance: "Performance",
    averageRating: "Avg. time to rating",
    averageFullReport: "Avg. time to full report",
    usage: "Usage",
    input: "Input tokens",
    output: "Output tokens",
    toolCalls: "Retrieval tool calls",
    retries: "Model retries",
    totalCost: "Total cost",
    noValue: "unavailable",
    count: (value: number) => counts.format(value),
    dialogRating: (count: number, total: number) => `${counts.format(count)} (${total ? `${(count / total * 100).toFixed(1)}%` : "n/a"})`,
    dialogTokens: (value: number, partial: boolean) => `${compactTokens(value)}${partial ? " (partial coverage)" : ""}`,
    dialogTime: (ms: number) => `${(ms / 1000).toFixed(2)}s`,
    dialogCost: (cost: number) => `$${Number(cost).toFixed(4)}`,
    ratingsSince: (date: string) => `Ratings recorded since: ${date}`,
  },
  notifications: {
    application: "Opencode",
    heading: (session: string) => `Opencode (${session})`,
    openSession: "Open session",
    openReview: "Open review",
    fallbackSession: "OpenCode session",
    attention: "Session needs attention",
    unsafe: "Unsafe permission needs human approval",
    question: "Agent has a question",
    reminder: (event: string) => `${event} (Reminder)`,
    approved: "Reviewer approved a permission",
    steered: "Reviewer rejected a permission",
    error: "Session error",
    ended: "Session ended",
    // Arguments are escaped by the desktop adapter before formatting.
    body: (event: string) => event,
  },
} as const
