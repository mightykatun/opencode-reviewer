import { HistoryRefresh, type HistoryReader } from "./history-refresh.js"
import type { ConversationTotals } from "./history-schema.js"
import type { LifetimeTotals } from "./lifetime.js"

export type StatisticsScope = "conversation" | "lifetime"
export interface StatisticsState {
  open: boolean; view: StatisticsScope; totals?: LifetimeTotals; unavailable: boolean
  /** Conversation availability from the server RPC, with no viewer ancestry lookup. */
  conversation?: ConversationTotals; ancestry: "none" | "loading" | "ready" | "unavailable"
}

/** One refresh owns both aggregates in a single read snapshot. Browsing is read-only. */
export class StatisticsController {
  state: StatisticsState = { open: false, view: "lifetime", unavailable: false, ancestry: "none" }
  private refresh: HistoryRefresh
  private session?: string
  private generation = 0
  private stopped = false
  constructor(store: HistoryReader, private publish: (state: StatisticsState) => void, private inline = true) {
    this.refresh = new HistoryRefresh(store, { type: "totals" }, value => {
      const scoped = this.state.open && this.state.view === "conversation" && !!this.session
      if (value && "totals" in value && (!scoped || value.conversation !== undefined)) this.update({ totals: value.totals,
        // Lifetime-only reads do not invalidate this dialog's scoped snapshot.
        // Keep it visible on return while the next conversation read refreshes it.
        ...(scoped ? { conversation: value.conversation, ancestry: "ready" } : {}), unavailable: false })
      else this.update({ unavailable: true, ...(scoped ? { ancestry: "unavailable" } : {}) })
    }, inline)
  }
  private update(value: Partial<StatisticsState>) { this.state = { ...this.state, ...value }; this.publish(this.state) }
  /** The root sidebar and the open dialog are the two consumers of lifetime totals. */
  follow(inline: boolean) {
    this.inline = inline
    this.refresh.poll(inline || this.state.open)
  }
  open(session?: string) {
    if (this.stopped) return this.generation
    this.generation++; this.session = session
    this.update({ open: true, view: "lifetime", conversation: undefined, ancestry: session ? "loading" : "none" })
    this.refresh.select({ type: "totals" })
    this.refresh.poll(true)
    return this.generation
  }
  current(token: number) { return !this.stopped && this.state.open && token === this.generation }
  select(view: StatisticsScope) {
    if (this.stopped || !this.state.open) return
    this.update({ view })
    this.refresh.select({ type: "totals", ...(view === "conversation" && this.session
      ? { conversation: { root: this.session } } : {}) })
  }
  close(token: number) {
    if (!this.current(token)) return
    this.generation++; this.session = undefined
    this.update({ open: false, conversation: undefined, ancestry: "none" })
    this.refresh.poll(this.inline)
    this.refresh.select({ type: "totals" })
  }
  dispose() { this.stopped = true; this.generation++; this.refresh.dispose() }
}
