import type { Plugin } from "@opencode/plugin/tui"
import type { KeyEvent } from "@opentui/core"
import type { RegisterLayer } from "./host-locations.js"
import { conversationRoot } from "./route-approval.js"
import { uiText } from "./ui-text.js"

export function setupHostModeCommands(context: Plugin.Context, layer: RegisterLayer, active: () => boolean,
  toggle: (sessionID: string, yolo: boolean) => Promise<unknown>) {
  const pending = new Set<string>()
  const run = (yolo: boolean, event?: KeyEvent) => {
    if (event?.sequence && context.keymap.mode.current() !== "base") return false
    if (event?.repeated || event?.eventType === "repeat" || event?.eventType === "release") return
    const route = context.ui.router.current()
    if (!active() || route.type !== "session") return false
    const root = conversationRoot(route.sessionID, id => context.data.session.get(id)) ?? route.sessionID
    const key = `${yolo}:${root}`
    if (pending.has(key)) return
    return switchMode(route.sessionID, yolo, key)
  }
  const switchMode = async (sessionID: string, yolo: boolean, key: string) => {
    pending.add(key)
    try {
      const result = await toggle(sessionID, yolo) as { enabled?: boolean; yolo?: boolean; ignored?: boolean }
      if (yolo && result.ignored === true) return
      const enabled = yolo ? result.yolo : result.enabled
      if (typeof enabled !== "boolean") throw Error("Mode unavailable")
      const message = yolo ? uiText.sessionMode.yolo(enabled) : uiText.sessionMode.saved(enabled)
      if (active()) context.ui.toast.show({ message, variant: "success" })
    } catch {
      if (active()) context.ui.toast.show({ message: yolo ? uiText.sessionMode.yoloFailed : uiText.sessionMode.saveFailed, variant: "error" })
    } finally { pending.delete(key) }
  }
  layer(() => ({ mode: "global", priority: 100, enabled: () => active() && context.ui.router.current().type === "session", commands: [
    { id: "reviewer.toggle", title: uiText.commands.toggle, group: uiText.commands.category, palette: true,
      slash: { name: "reviewer" }, bind: "alt+r", run: (_input, event) => run(false, event) },
    { id: "reviewer.yolo", title: uiText.commands.yolo, group: uiText.commands.category, palette: true,
      slash: { name: "reviewer-yolo" }, bind: "alt+y", run: (_input, event) => run(true, event) },
  ] }))
}
