import { HistoryRefresh, type HistoryReader } from "./history-refresh.js"
import type { HistorySelection } from "./history-schema.js"
import type { HistoryQuery, HistoryTarget } from "./history-records.js"

export interface HistoryViewState {
  open: boolean; status: "loading" | "ready" | "error"; selection?: HistorySelection; reset: number
}

/** Owns only one indexed selection. No review-mode load or permission writer. */
export class HistoryController {
  state: HistoryViewState = { open: false, status: "loading", reset: 0 }
  scroll = 0
  private generation = 0
  private session?: string
  private refresh?: HistoryRefresh
  private stopped = false
  private target?: HistoryTarget & { until: number; ready: () => void }
  private targetTimeout?: ReturnType<typeof setTimeout>
  constructor(private store: HistoryReader, private publish: (state: HistoryViewState) => void) {}
  private update(value: Partial<HistoryViewState>) { this.state = { ...this.state, ...value }; this.publish(this.state) }
  recordScroll(offset: number) { if (this.state.status === "ready") this.scroll = offset }
  isCurrent(session: string) { return !this.stopped && this.state.open && this.session === session }
  open(session: string) { this.start(session) }
  openPermission(session: string, target: HistoryTarget, ready: () => void) {
    this.start(session, { ...target, until: performance.now() + 5000, ready })
  }
  cancelPendingPermission() { if (this.target) this.close() }
  private start(session: string, target?: HistoryController["target"]) {
    if (this.stopped) return
    this.close()
    this.session = session
    this.target = target
    this.scroll = 0
    // Notification clicks wait silently for a qualifying saved report. A missing
    // entry must never fall back to the newest report or open an empty panel.
    this.update({ open: !target, status: "loading", selection: undefined, reset: this.state.reset + 1 })
    const generation = this.generation
    if (target) this.targetTimeout = setTimeout(() => { if (generation === this.generation) this.close() }, 5000)
    this.refresh = new HistoryRefresh(this.store, this.query(), result => {
      if (generation !== this.generation || (!this.state.open && !this.target)) return
      if (!result || !("rank" in result)) { if (!this.target) this.update({ status: "error" }); return }
      if (result.deleted) { this.close(); return }
      const target = this.target
      if (target) {
        if (performance.now() >= target.until) { this.close(); return }
        const context = result.record?.context
        // Notification targets are presented only on their conversation's root route.
        if (!result.entry || !context || context.root !== session
          || context.session !== target.session || context.permission !== target.permission) return
        clearTimeout(this.targetTimeout); this.target = undefined
      }
      const previous = this.state.selection
      const replaced = previous?.entry !== result.entry || previous?.order?.tie !== result.order?.tie
        || JSON.stringify(previous?.record?.payload) !== JSON.stringify(result.record?.payload)
      if (replaced) this.scroll = 0
      // Loading/error messages replace Markdown and collapse its scroll extent.
      // Recovery of the same payload must restore layout without losing its offset.
      const restore = replaced || this.state.status !== "ready"
      this.update({ open: true, status: "ready", selection: result, reset: this.state.reset + Number(restore) })
      // Poll by stable identity, never repeat a direction or jump to a new arrival.
      this.refresh?.retain(this.query())
      if (target && generation === this.generation) { try { target.ready() } catch {} }
    })
  }
  private query(): HistoryQuery {
    const selected = this.state.selection
    return { type: "history", root: this.session!, ...(this.target
      ? { permission: { session: this.target.session, permission: this.target.permission } }
      : { entry: selected?.entry, order: selected?.order }) }
  }
  navigate(direction: "older" | "newer") {
    if (!this.state.open || this.state.status !== "ready" || !this.state.selection?.[direction]) return
    this.refresh?.select({ ...this.query(), direction } as HistoryQuery)
  }
  route(session?: string) { if ((this.state.open || this.target) && session !== this.session) this.close() }
  close() {
    this.generation++; this.refresh?.dispose(); this.refresh = undefined
    this.session = undefined
    clearTimeout(this.targetTimeout); this.target = undefined
    this.scroll = 0
    this.update({ open: false, status: "loading", selection: undefined })
  }
  dispose() { this.stopped = true; this.close() }
}
