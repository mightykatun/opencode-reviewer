export const pluginID = "opencode-reviewer"
export const companionProtocol = 2
/** Model-chosen read-only operations the companion executes for retrieval. */
export const retrievalToolNames = ["read", "list", "glob", "grep"] as const

/** Transport identity only. An epoch is never durable history/deletion authority. */
export interface CompanionHandshake {
  protocol: 2
  hostVersion: string
  epoch: string
  location: { directory: string; workspaceID?: string }
  project: { id: string; directory: string; canonical: string }
}

export function sameLocation(value: unknown, expected: CompanionHandshake["location"]): boolean {
  if (!value || typeof value !== "object") return false
  const location = value as Record<string, unknown>
  return location.directory === expected.directory && location.workspaceID === expected.workspaceID
}
