export type SessionLocation = { id: string; parentID?: string }

/** Fresh public metadata only. Match the conversation mode's 16-edge bound. */
export function conversationRoot(id: string | undefined, session: (id: string) => SessionLocation | undefined): string | undefined {
  const visited = new Set<string>()
  for (let depth = 0; id && depth <= 16; depth++) {
    if (visited.has(id)) return
    visited.add(id)
    const value = session(id)
    if (value?.id !== id) return
    if (value.parentID === undefined) return id
    if (typeof value.parentID !== "string" || !value.parentID) return
    id = value.parentID
  }
}
