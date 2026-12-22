import type { Plugin } from "@opencode/plugin/tui"
import type { RegisterLayer } from "./host-locations.js"
import { uiText } from "./ui-text.js"

export function setupHostModeCommands(context: Plugin.Context, layer: RegisterLayer, active: () => boolean,
  set: (sessionID: string, enabled: boolean, yolo: boolean) => Promise<unknown>) {
  const switchMode = async (enabled: boolean, yolo = false) => {
    const route = context.ui.router.current()
    if (!active() || route.type !== "session") return
    try {
      const result = await set(route.sessionID, enabled, yolo) as { yolo?: boolean }
      if (yolo && result.yolo !== enabled) throw Error("YOLO unavailable")
      const message = yolo ? uiText.sessionMode.yolo(enabled)
        : uiText.sessionMode.saved(enabled) + (result.yolo ? uiText.sessionMode.override : "")
      if (active()) context.ui.toast.show({ message, variant: "success" })
    } catch {
      if (active()) context.ui.toast.show({ message: yolo ? uiText.sessionMode.yoloFailed : uiText.sessionMode.saveFailed, variant: "error" })
    }
  }
  layer(() => ({ mode: "global", enabled: active, commands: [
    { id: "reviewer.enable", title: uiText.commands.enable, group: uiText.commands.category, palette: true,
      slash: { name: "reviewer-enable" }, run: () => switchMode(true) },
    { id: "reviewer.disable", title: uiText.commands.disable, group: uiText.commands.category, palette: true,
      slash: { name: "reviewer-disable" }, run: () => switchMode(false) },
    { id: "reviewer.yolo", title: uiText.commands.yolo, group: uiText.commands.category, palette: true,
      slash: { name: "reviewer-yolo" }, run: () => switchMode(true, true) },
    { id: "reviewer.yoloff", title: uiText.commands.yoloff, group: uiText.commands.category, palette: true,
      slash: { name: "reviewer-yoloff" }, run: () => switchMode(false, true) },
  ] }))
}
