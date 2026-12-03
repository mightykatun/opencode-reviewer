import type { Plugin } from "@opencode/plugin/tui"
import { atLocation, type ReviewLocation } from "./host-locations.js"
import { validNonce, reviewerRpc, type ReviewerSnapshot, type ReviewerViewProjection } from "./reviewer-protocol.js"
import type { PluginLifecycle } from "./plugin-lifecycle.js"
import { emitDiagnostic, type DiagnosticObserver } from "./diagnostics.js"

export type ViewerRow = ReviewerViewProjection
/** The feed owns instance and commit cursors. Panels consume only the presentation fields. */
export type ViewerSnapshot = Omit<ReviewerSnapshot, "nonce" | "historyRevision">
export type ViewerChange = "baseline" | "history" | "live"

function snapshot(value: unknown, location: ReviewLocation): ReviewerSnapshot {
  const data = value as ReviewerSnapshot | null
  if (!data || !validNonce(data.nonce) || !atLocation(data.location, location) || !Number.isSafeInteger(data.revision) || data.revision < 0
    || !Number.isSafeInteger(data.historyRevision) || data.historyRevision < 0 || data.historyRevision > data.revision
    || !data.views.every(row => row.attempt === (row.view.review ?? "")) || !data.recent.every(entry => entry.revision <= data.revision)) {
    throw Error("Invalid reviewer snapshot")
  }
  return data
}

/** One live subscription on one client. A new connection installs a new feed. */
export function viewerFeed(client: Plugin.Context["client"], location: ReviewLocation, life: PluginLifecycle,
  publish: (value: ViewerSnapshot | undefined, change: ViewerChange) => void, observe?: DiagnosticObserver) {
  const rpc = client.rpc(reviewerRpc)
  let nonce: string | undefined
  // One nonce per replaced runtime observed during this feed's lifetime, independent of snapshot traffic.
  const retired = new Set<string>()
  let revision = -1
  let historyRevision = -1
  let pending: Promise<void> | undefined
  let subscription: Promise<void> | undefined
  let again = false
  let available = false
  const unavailable = () => {
    if (!available || life.signal.aborted) return
    available = false
    publish(undefined, "baseline")
  }
  const refresh = () => {
    if (life.signal.aborted) return
    if (pending) {
      again = true
      return pending
    }
    pending = (async () => {
      do {
        again = false
        const source: Promise<void> | undefined = subscription
        if (!source) return
        const signal = AbortSignal.any([life.signal, AbortSignal.timeout(5000)])
        try {
          const start = performance.now()
          const data = snapshot(await rpc.snapshot({}, { location, signal }), location)
          signal.throwIfAborted()
          if (source !== subscription) continue
          if (observe) {
            const at = performance.now()
            emitDiagnostic(observe, { phase: "viewer-snapshot", at, duration: at - start })
          }
          if (retired.has(data.nonce) || (nonce === data.nonce && (data.revision < revision || data.historyRevision < historyRevision))) continue
          if (nonce && data.nonce !== nonce) {
            retired.add(nonce)
            available = false
          }
          const changed = !available || data.revision !== revision
          const change = !available ? "baseline" : data.historyRevision !== historyRevision ? "history" : "live"
          nonce = data.nonce
          revision = data.revision
          historyRevision = data.historyRevision
          available = true
          if (changed) publish(data, change)
        } catch {
          if (source !== subscription) continue
          unavailable()
        }
      } while (again && !life.signal.aborted)
    })().finally(() => { pending = undefined })
    return pending
  }
  const sync = () => {
    if (life.signal.aborted) return
    if (!subscription) {
      subscription = (async () => {
        for await (const event of rpc.events.subscribe("changed", { signal: life.signal })) {
          if (atLocation(event.location, location)) void refresh()
        }
      })().catch(() => {}).finally(() => {
        // Only a read started on the replacement subscription can establish its baseline.
        subscription = undefined
        unavailable()
      })
    }
    return refresh()
  }
  life.addCleanup(async () => { await Promise.allSettled([pending, subscription]) })
  void sync()
  return { rpc, location, refresh: sync, signal: life.signal }
}
export type ViewerFeed = ReturnType<typeof viewerFeed>
