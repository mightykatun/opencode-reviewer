import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import type { ViewerLocation } from "./host-runtime.js"
import { conversationRoot } from "./route-approval.js"
import { reviewLocation, type ReviewLocation } from "./host-locations.js"
import { uiText } from "./ui-text.js"

type Status = keyof typeof uiText.sessionMode.status
export function reviewerStatus(root: string, result: unknown): Status {
  const value = result as { root?: unknown; enabled?: unknown; yolo?: unknown } | null
  if (value?.root !== root || typeof value.enabled !== "boolean"
    || (value.yolo !== undefined && typeof value.yolo !== "boolean") || (value.yolo && !value.enabled)) return "unavailable"
  return value.yolo ? "yolo" : value.enabled ? "on" : "off"
}

export function setupReviewerStatus(ctx: Plugin.Context, lookup: (location: ReviewLocation) => ViewerLocation | undefined) {
  // The native status fills the left side. Its next sibling starts the right group.
  return ctx.ui.slot({ after: "prompt.footer.status", render: input => {
    const session = createMemo(() => {
      const route = ctx.ui.router.current()
      if (route.type === "session" && input.sessionID === route.sessionID
        && conversationRoot(route.sessionID, id => ctx.data.session.get(id)) === route.sessionID
        && ctx.data.session.message.list(route.sessionID).length > 0) return route.sessionID
    })
    const owner = createMemo(() => {
      const id = session()
      const location = id && reviewLocation(ctx.data.session.get(id)?.location)
      return location ? lookup(location) : undefined
    })
    const revision = createMemo(() => {
      const snapshot = owner()?.snapshot()
      return snapshot?.review.enabled ? snapshot.modeRevision ?? 0 : undefined
    })
    const [status, setStatus] = createSignal<Status>("unavailable")
    let displayed: string | undefined
    createEffect(() => {
      const sessionID = session(), version = revision(), home = owner()
      if (sessionID !== displayed) { displayed = sessionID; setStatus("unavailable") }
      if (!sessionID || !home || version === undefined) { setStatus("unavailable"); return }
      const abort = new AbortController()
      const signal = AbortSignal.any([home.feed.signal, abort.signal])
      let timer: ReturnType<typeof setTimeout> | undefined
      // Idle conversations have no controller consumer refreshing the saved mode.
      const refresh = async () => {
        let next: Status = "unavailable"
        try {
          const result = await home.feed.rpc.mode({ sessionID }, { location: home.feed.location,
            signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
          next = reviewerStatus(sessionID, result)
        } catch {}
        if (signal.aborted || sessionID !== session() || revision() !== version) return
        setStatus(next)
        timer = setTimeout(refresh, 2000)
      }
      void refresh()
      onCleanup(() => { abort.abort(); clearTimeout(timer) })
    })
    const color = () => {
      const text = ctx.theme.text
      switch (status()) {
        case "on": return text.feedback.success.base
        case "off": return text.feedback.warning.base
        case "yolo": return text.feedback.error.base
        default: return text.muted
      }
    }
    return <Show when={session()}><text fg={color()} wrapMode="none" truncate>{uiText.sessionMode.status[status()]}</text></Show>
  } })
}
