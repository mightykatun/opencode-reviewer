import { createMemo, createSignal, For, onCleanup } from "solid-js"
import { CliRenderEvents, type ScrollBoxRenderable } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import type { RegisterLayer } from "./host-locations.js"
import { empty, lifetimeCost, lifetimeReport, lifetimeReportParts, type LifetimeReportPart } from "./lifetime.js"
import type { StatisticsController, StatisticsScope, StatisticsState } from "./statistics-controller.js"
import { uiText } from "./ui-text.js"

export function hostStatisticsMessage(state: StatisticsState): string {
  if (state.view === "lifetime") return state.unavailable ? uiText.lifetime.unavailable
    : state.totals ? lifetimeReport(state.totals) : uiText.lifetime.loading
  if (state.ancestry === "none") return uiText.lifetime.noConversation
  if (state.ancestry === "unavailable" || state.unavailable) return uiText.lifetime.conversationUnavailable
  if (state.ancestry !== "ready" || !state.conversation) return uiText.lifetime.loading
  return lifetimeReport(state.conversation.totals)
}

export function hostStatisticsParts(state: StatisticsState, width?: number, compact?: boolean): LifetimeReportPart[] {
  if (!state.unavailable) {
    const totals = state.view === "lifetime" ? state.totals
      : state.ancestry === "ready" ? state.conversation?.totals : undefined
    if (totals) return lifetimeReportParts(totals, width, compact)
  }
  return [{ text: hostStatisticsMessage(state) }]
}

// Loading/error text must not collapse and recenter the native dialog between scopes.
const reportLines = (compact: boolean) => lifetimeReportParts(empty(), undefined, compact).map(part => part.text).join("").split("\n").length
const fullLines = reportLines(false), compactLines = reportLines(true)

export interface HostStatisticsViewProps {
  context: Plugin.Context
  layer: RegisterLayer
  controller: StatisticsController
  state(): StatisticsState
  token: number
}

/** The native dialog owns frame, input mode and disposal. Its component layer
 * follows that ownership, never an inferred dialog.open or dialog.depth value. */
function HostStatisticsView(props: HostStatisticsViewProps) {
  const { context, controller, token } = props
  const [hover, setHover] = createSignal<StatisticsScope>()
  const [height, setHeight] = createSignal(context.renderer.height)
  const [width, setWidth] = createSignal(56)
  const [contentHeight, setContentHeight] = createSignal(0)
  const resize = () => setHeight(context.renderer.height)
  context.renderer.on(CliRenderEvents.RESIZE, resize)
  onCleanup(() => context.renderer.off(CliRenderEvents.RESIZE, resize))
  // Reserve the dialog frame, title, tabs and footer before sizing the scroll area.
  const compact = () => height() < fullLines + 9
  const lines = () => compact() ? compactLines : fullLines
  const visible = () => Math.max(1, Math.min(lines(), height() - (compact() ? 6 : 9)))
  const parts = createMemo(() => hostStatisticsParts(props.state(), width(), compact()))
  const color = (tone: LifetimeReportPart["tone"]) => {
    const text = context.theme.text
    return tone === "muted" ? text.muted : tone ? text.feedback[tone].base : text.base
  }
  let scroll: ScrollBoxRenderable | undefined
  const current = () => controller.current(token)
  const select = (scope: StatisticsScope) => {
    if (!current()) return
    if (props.state().view !== scope) scroll?.scrollTo(0)
    controller.select(scope)
  }
  const close = () => { if (current()) context.ui.dialog.clear() }
  props.layer(() => ({ priority: 110, mode: "modal", enabled: current, commands: [
    { bind: "tab", title: uiText.lifetime.switchScope, run: () => select(props.state().view === "lifetime" ? "conversation" : "lifetime") },
    { bind: "up", run: () => scroll?.scrollBy(-1) },
    { bind: "down", run: () => scroll?.scrollBy(1) },
    { bind: "pageup", run: () => scroll?.scrollBy(-visible()) },
    { bind: "pagedown", run: () => scroll?.scrollBy(visible()) },
    { bind: "escape", title: uiText.lifetime.close, run: () => {
      if (context.renderer.getSelection()) { context.renderer.clearSelection(); return }
      close()
    } },
    { bind: "return", title: uiText.lifetime.close, run: close },
  ] }))
  onCleanup(() => controller.close(token))
  return <box paddingLeft={2} paddingRight={2} paddingBottom={1} gap={compact() ? 0 : 1}>
    <box flexDirection="row" justifyContent="space-between">
      <text fg={context.theme.text.base}><b>{uiText.lifetime.title}</b></text>
      <text fg={context.theme.text.muted} onMouseUp={event => {
        event.stopPropagation()
        if (event.button === 0 && !context.renderer.getSelection()?.getSelectedText()) close()
      }}>{uiText.lifetime.close}</text>
    </box>
    <box flexDirection="row" gap={1}>
      <For each={["conversation", "lifetime"] as const}>{scope => {
        const active = () => props.state().view === scope
        return <box paddingLeft={1} paddingRight={1}
          backgroundColor={active() ? context.theme.background.action.primary.selected
            : hover() === scope ? context.theme.background.raised.high : context.theme.background.raised.base}
          onMouseOver={() => setHover(scope)} onMouseOut={() => setHover(undefined)}
          onMouseUp={event => {
            event.stopPropagation()
            if (event.button === 0 && !context.renderer.getSelection()?.getSelectedText()) select(scope)
          }}>
          <text fg={active() ? context.theme.text.action.primary.selected : context.theme.text.muted}>{uiText.lifetime.scopeTab(scope)}</text>
        </box>
      }}</For>
    </box>
    <scrollbox ref={(node: ScrollBoxRenderable) => { scroll = node }} height={visible()} flexShrink={0}
      scrollbarOptions={{ trackOptions: { backgroundColor: context.theme.background.raised.base, foregroundColor: context.theme.scrollbar.base } }}>
      <box width="100%" flexShrink={0} onSizeChange={function() {
        setWidth(this.width)
        setContentHeight(this.height)
      }}>
        <text id="reviewer.statistics.report" minHeight={visible()} fg={context.theme.text.base}>
          <For each={parts()}>{part => <span style={{ fg: color(part.tone) }}>{part.bold ? <b>{part.text}</b> : part.text}</span>}</For>
        </text>
      </box>
    </scrollbox>
    <box flexDirection="row" justifyContent="space-between">
      <text fg={context.theme.text.muted}>{uiText.lifetime.switchScope}</text>
      <text fg={context.theme.text.muted}>{contentHeight() > visible() ? uiText.lifetime.scroll : ""}</text>
    </box>
  </box>
}

/** The caller owns the statistics controller and persistence lifecycle. Call from
 * plugin setup or a stable component so native keymap cleanup follows its owner. */
export function setupHostStatistics(context: Plugin.Context, layer: RegisterLayer, controller: StatisticsController,
  state: () => StatisticsState, enabled: () => boolean = () => true) {
  let activeToken: number | undefined
  const open = (session?: string) => {
    if (!enabled()) return
    const token = controller.open(session)
    if (!controller.current(token)) return
    activeToken = token
    context.ui.dialog.show(() => {
      context.ui.dialog.set({ size: "medium", centered: true })
      return <HostStatisticsView context={context} layer={layer} controller={controller} state={state} token={token} />
    }, () => { controller.close(token); if (activeToken === token) activeToken = undefined })
  }
  const register = () => layer(() => ({ mode: "global", priority: 100, commands: [{
    id: "reviewer.lifetime", title: uiText.commands.lifetime, group: uiText.commands.category,
    palette: true, slash: { name: "reviewer-stats" }, bind: "alt+s", enabled, run: (_input, event) => {
      if (event?.sequence && context.keymap.mode.current() !== "base") return false
      const route = context.ui.router.current()
      open(route.type === "session" ? route.sessionID : undefined)
    } }] }))
  return {
    register, open,
    close: () => { if (activeToken !== undefined && controller.current(activeToken)) context.ui.dialog.clear() },
    text: () => state().unavailable ? uiText.lifetime.inlineUnavailable : state().totals?.requests
      ? [lifetimeCost(state().totals!), uiText.lifetime.ratings(state().totals!.safe, state().totals!.unsafe)].join("\n") : undefined,
  }
}
