import type { OpenCodeClient, SessionMessageInfo } from "@opencode/client"
import { transportOwnership } from "./transport-ownership.js"

export type MessageReader = { message: Pick<OpenCodeClient["message"], "list"> }
export class InvalidHistory extends Error {}

const limit = 100
const maxPages = 4
export const maxHistoryMessages = limit * maxPages

/** One session and message type in durable delivery order. Callers supply the
 * signal for each page and decide whether a failed read is optional. */
export function messagePages<T extends { id: string }>(reader: MessageReader, sessionID: string,
  type: "user" | "assistant", parse: (message: SessionMessageInfo) => T) {
  const ids = new Set<string>(), cursors = new Set<string>()
  let cursor: string | undefined, pages = 0
  return async (signal: AbortSignal) => {
    signal.throwIfAborted()
    if (pages >= maxPages || (pages > 0 && !cursor)) throw new InvalidHistory("Root-user history cursor invalid")
    pages++
    const pending = reader.message.list(cursor === undefined
      ? { sessionID, type, order: "desc", limit }
      : { sessionID, type, cursor, limit }, { signal })
    transportOwnership(signal)?.track(pending)
    const result = await pending
    signal.throwIfAborted()
    if (!result || !Array.isArray(result.data) || result.data.length > limit || !result.cursor
      || typeof result.cursor !== "object" || Array.isArray(result.cursor)) throw new InvalidHistory("Root-user history response unavailable or invalid")
    const { next, previous } = result.cursor
    if (previous != null && (typeof previous !== "string" || !previous)) throw new InvalidHistory("Root-user history cursor invalid")
    if (next != null) {
      if (typeof next !== "string" || !next || !result.data.length || cursors.has(next)) throw new InvalidHistory("Root-user history cursor invalid")
      cursors.add(next)
    }
    const messages: T[] = []
    for (const raw of result.data) {
      const message = parse(raw)
      if (ids.has(message.id)) throw new InvalidHistory("Root-user history repeats a message")
      ids.add(message.id)
      messages.push(message)
    }
    cursor = next ?? undefined
    const truncated = !!cursor && pages === maxPages
    return { messages, more: !!cursor && !truncated, truncated }
  }
}
