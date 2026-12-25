import { constants } from "node:fs"
import { open } from "node:fs/promises"
import path from "node:path"
import { MAX_SOUND_BYTES, notificationKinds, type NotificationKind } from "./notification-types.js"
import { readPrivateRecord } from "./private-record.js"

/** The directory comes from server policy. Callers select only a known kind and format. */
export function soundFiles(directory: string) {
  return async (kind: NotificationKind, signal: AbortSignal, format?: "wav" | "mp3") => {
    if (!notificationKinds.includes(kind) || (format !== undefined && format !== "wav" && format !== "mp3")) return null
    for (const candidate of format ? [format] : (["wav", "mp3"] as const)) {
      signal.throwIfAborted()
      try {
        const handle = await open(path.join(directory, `${kind}.${candidate}`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const stat = await handle.stat()
          if (!stat.isFile() || !stat.size || stat.size > MAX_SOUND_BYTES) continue
          const buffer = await readPrivateRecord(handle, stat.size, signal)
          if (buffer.length === stat.size) return { format: candidate, data: buffer.toString("base64") }
        } finally { await handle.close() }
      } catch { signal.throwIfAborted() }
    }
    return null
  }
}
