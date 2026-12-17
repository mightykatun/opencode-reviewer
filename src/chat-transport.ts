import { randomUUID } from "node:crypto"
import { reviewStage } from "./deadline.js"
import { networkFailure } from "./transport-retry.js"
import type { TransportOwnership } from "./transport-ownership.js"
import type { ModelConnection } from "./config.js"
import type { ReviewAttemptEvent } from "./types.js"
import { sumUsage, usageAttempt, type PricingLookup, type Usage } from "./usage.js"

export function modelApiKey(config: ModelConnection, environment: NodeJS.ProcessEnv): string | undefined {
  const key = config.apiKey ?? (config.apiKeyEnv ? environment[config.apiKeyEnv]?.trim() : undefined)
  if (config.apiKeyEnv && !key) throw new Error(`API key environment variable ${config.apiKeyEnv} is unset or empty`)
  return key
}

export interface ChatDependencies {
  fetcher: typeof fetch
  pricing?: PricingLookup
  onUsage?: (usage: Usage) => void
  onRetry?: () => unknown
  observe: (event: ReviewAttemptEvent) => void
  review: string
}

interface ChatRequest {
  signal: AbortSignal
  ownership: TransportOwnership
  body: string
  key?: string
  retry: "initial" | "transport" | "format"
}

/** One stage owns its connection. Each dispatched POST owns its accounting
 * through response parsing, even if cancellation or validation ends the attempt. */
export function chatTransport(stage: "Reviewer" | "Retrieval", connection: ModelConnection, deps: ChatDependencies,
  prior?: { posts: number; usage?: Usage }) {
  const { fetcher, observe, review } = deps
  const totals = { posts: prior?.posts ?? 0, usage: prior?.usage }
  async function post<T>({ signal, ownership, body, key, retry }: ChatRequest,
    parse: (response: Response, accounting: ReturnType<typeof usageAttempt>) => Promise<T>): Promise<T> {
    const accounting = usageAttempt(connection.baseURL, connection.model, deps.pricing, deps.onUsage)
    const attempt = randomUUID(), requestAbort = new AbortController()
    signal.throwIfAborted()
    try {
      let response: Response
      try {
        let pending: Promise<Response>
        try {
          pending = fetcher(`${connection.baseURL}/chat/completions`, {
            method: "POST", redirect: "error", signal: AbortSignal.any([signal, requestAbort.signal]),
            headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) }, body,
          })
        } finally {
          // A synchronous fetch failure counts. A canceled backoff never reaches here.
          observe({ type: "dispatched", review, attempt, retry })
          if (retry !== "initial") { try { void Promise.resolve(deps.onRetry?.()).catch(() => {}) } catch {} }
        }
        response = await abortable(pending, signal, ownership, cancelBody)
      } catch (error) {
        signal.throwIfAborted()
        throw networkFailure(error, stage === "Reviewer" ? "Reviewer network request failed" : "Retrieval network request failed")
      }
      return await parse(response, accounting)
    } catch (error) {
      requestAbort.abort()
      throw error
    } finally {
      const usage = accounting.finalize(), reportedModel = accounting.model()
      observe({ type: "finalized", review, attempt, ...(usage ? { usage: { ...usage } } : {}), ...(reportedModel ? { reportedModel } : {}) })
      totals.usage = totals.posts++ ? sumUsage(totals.usage, usage) : usage
    }
  }
  return { post, totals }
}

/** Each wait removes its listener on settlement; no growing Promise.race listener chain.
 * A fetcher may ignore abort. Own any late response without allowing it back into review.
 */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal, ownership?: TransportOwnership, late?: (value: T) => Promise<void>): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false
    const abort = () => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", abort)
      reject(signal.reason)
    }
    signal.addEventListener("abort", abort, { once: true })
    const physical = promise.then((value) => {
      if (settled) return late?.(value)
      settled = true
      signal.removeEventListener("abort", abort)
      resolve(value)
    }, (error) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", abort)
      reject(error)
    })
    // Track the continuation too: late response cancellation is part of the
    // fetch transaction, with no capacity gap between headers and disposal.
    ownership?.track(physical)
    if (signal.aborted) abort()
  })
}

export async function cancelBody(response: Response): Promise<void> {
  try { await response.body?.cancel() } catch { /* Cleanup cannot change the outcome. */ }
}

export async function readBody(response: Response, signal: AbortSignal, ownership: TransportOwnership, consume: (bytes: Uint8Array) => void): Promise<void> {
  if (!response.body) throw new Error("Reviewer returned an empty HTTP response")
  const reader = response.body.getReader()
  try {
    while (true) {
      reviewStage(signal, "Reviewer response body")
      let part: ReadableStreamReadResult<Uint8Array>
      try { part = await abortable(reader.read(), signal, ownership) }
      catch (error) {
        signal.throwIfAborted()
        throw networkFailure(error, "Reviewer response read failed")
      }
      signal.throwIfAborted()
      if (part.done) break
      consume(part.value)
    }
  } finally {
    // Cancellation can close reads before its underlying cleanup settles. Keep
    // physical ownership without making the caller wait beyond its deadline.
    try { ownership.track(reader.cancel()) } catch { /* Cleanup cannot change the outcome. */ }
    finally { reader.releaseLock() }
  }
}

const MAX_RESPONSE_BYTES = 65536
export async function responseText(response: Response, signal: AbortSignal, ownership: TransportOwnership): Promise<string> {
  let bytes = 0
  const chunks: Uint8Array[] = []
  await readBody(response, signal, ownership, (value) => {
    bytes += value.length
    if (bytes > MAX_RESPONSE_BYTES) throw new Error("Reviewer HTTP response exceeds 64 KiB")
    chunks.push(value)
  })
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)) }
  catch { throw new Error("Reviewer HTTP response contains invalid UTF-8") }
}
