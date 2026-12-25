import { createHash } from "node:crypto"
import type { OpenCodeClient } from "@opencode/client"
import { canonicalJSON } from "./decision-ledger.js"
import { uniqueTool } from "./host-invocation.js"
import { boundedHostJSON } from "./host-request.js"
import type { HostLocation, JSONValue } from "./host-types.js"
import type { CallIdentity } from "./steering-chains.js"

export function inputDigest(input: JSONValue): string {
  return createHash("sha256").update(canonicalJSON(input)).digest("hex")
}

/** Locationless events require a fresh scoped terminal item and session
 * attribution from the same verified client. Never read the result body. */
export async function verifyTerminal(client: Pick<OpenCodeClient, "session">, location: HostLocation, call: CallIdentity,
  tool: string, digest: string, success: boolean, signal: AbortSignal) {
  const { sessionID, assistantID, callID } = call
  const options = { location, signal }
  signal.throwIfAborted()
  const message = await client.session.message.get({ sessionID, messageID: assistantID }, options)
  signal.throwIfAborted()
  const item = uniqueTool(message, assistantID, callID)
  if (!item || item.name !== tool || item.status !== (success ? "completed" : "error")) return false
  const input = boundedHostJSON(item.input)
  if (input === undefined || inputDigest(input) !== digest) return false
  const session = await client.session.get({ sessionID }, options)
  signal.throwIfAborted()
  return session.id === sessionID && session.location?.directory === location.directory
    && (session.location.workspaceID ?? undefined) === location.workspaceID
}
