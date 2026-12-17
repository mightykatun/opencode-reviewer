import type { OpenCodeEvent, PermissionRequest } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import { hostPermissionIdentities, nativeObservationLimit } from "./host-queue.js"

/** Shared only within one terminal connection. Native sync has no abort signal.
 * Each observer owns its wait through settlement, including after it leaves. */
export function viewerCache(ctx: Plugin.Context) {
  const { client } = ctx, session = ctx.data.session
  const current = () => client === ctx.client
  const metadata = new Set<string>()
  const pending = new Map<string, Promise<readonly PermissionRequest[]>>()
  function invalidate(event: OpenCodeEvent) {
    if (event.type === "session.moved" || event.type === "session.deleted") {
      metadata.delete(event.data.sessionID)
      pending.delete(event.data.sessionID)
    } else if (event.type === "permission.asked" || event.type === "permission.replied") {
      pending.delete(event.data.sessionID)
    }
  }
  function sync(id: string) {
    if (!current()) throw Error("Native session unavailable")
    // A completed metadata key can predate this connection or a location move.
    if (!metadata.has(id)) {
      session.invalidate(id)
      if (metadata.size >= nativeObservationLimit) metadata.clear()
      metadata.add(id)
    }
    return session.sync(id)
  }
  function permissions(id: string) {
    if (!current()) throw Error("Native queues unavailable")
    const active = pending.get(id)
    if (active) return active
    session.permission.invalidate(id)
    const read = session.permission.sync(id).then(() => {
      const values = hostPermissionIdentities(id, session.permission.list(id))
      if (!values || pending.get(id) !== read || !current()) throw Error("Native queues unavailable")
      return values
    }).finally(() => { if (pending.get(id) === read) pending.delete(id) })
    pending.set(id, read)
    return read
  }
  return { client, current, invalidate, sync, permissions }
}

export type ViewerCache = ReturnType<typeof viewerCache>
