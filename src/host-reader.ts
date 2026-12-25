import type { OpenCodeClient } from "@opencode/client"
import { sameHostJSON, sameRequest, snapshotRequest } from "./host-request.js"
import { bindHostInvocation } from "./host-invocation.js"
import { parseSteeringClaim, type SteeringClaim } from "./steering-claim.js"
import { loadHostConversationContext, type HostContextReader, type HostConversationContext } from "./host-context.js"
import { transportOwnership } from "./transport-ownership.js"
import type { CompanionAccess } from "./companion-access.js"
import type { HostInvocation, HostRequestSnapshot } from "./host-types.js"
import { registeredInvocationProject, type ProjectReader } from "./host-project.js"
import type { PermissionClient } from "./host-permissions.js"
import { SessionAncestry } from "./session-ancestry.js"

export interface HostInvocationRead {
  snapshot: HostRequestSnapshot
  invocation: HostInvocation
  conversation: HostConversationContext
  claim?: SteeringClaim
  /** Current registered attribution, never a replacement captured identity. */
  registeredProject?: HostInvocation["project"]
}

type InvocationReader = { session: { message: Pick<OpenCodeClient["session"]["message"], "get"> } }
type AttributionReader = ProjectReader & Pick<HostContextReader, "session">
type PreparationReader = InvocationReader & HostContextReader & ProjectReader
type FinalizationReader = AttributionReader & { permission: Pick<PermissionClient["permission"], "get"> }
export type HostReaderClient = PreparationReader & FinalizationReader

/** Bind the exact pending request to its captured direct or outer Code Mode invocation.
 * No conversation history is read.
 */
export async function bindPendingInvocation(client: InvocationReader, snapshot: HostRequestSnapshot,
  signal: AbortSignal, access: CompanionAccess, bound?: (content: readonly unknown[], index: number) => void):
  Promise<{ snapshot: HostRequestSnapshot; invocation: HostInvocation } | undefined> {
  if (!snapshot?.request.source) return
  const { scope, request } = snapshot
  signal.throwIfAborted()
  const owned = <T>(work: Promise<T>) => transportOwnership(signal)?.track(work) ?? work
  const capture = await access.read({ sessionID: request.sessionID, requestID: request.id }, signal)
  signal.throwIfAborted()
  if (!capture || !sameRequest(snapshot, capture.snapshot)) return
  const options = { location: scope.location, signal }
  const message = await owned(client.session.message.get({ sessionID: request.sessionID, messageID: request.source!.assistantID }, options))
  signal.throwIfAborted()
  const invocation = bindHostInvocation(snapshot, request.sessionID, message, capture.invocation, bound)
  return invocation && { snapshot, invocation }
}

export interface ReviewedAttribution {
  root: HostConversationContext["root"]
  project: HostInvocation["project"]
}

/** Dispatch needs fresh session metadata up to the reviewed root. A review-mode
 * ancestry cache or the transcript cannot prove the current parent chain. */
export async function verifyInvocationAttribution(client: AttributionReader, invocation: HostInvocation,
  reviewed: ReviewedAttribution, signal: AbortSignal): Promise<boolean> {
  const ancestry = new SessionAncestry(async (id, bounded) => {
    const read = client.session.get({ sessionID: id }, { signal: bounded })
    transportOwnership(signal)?.track(read)
    const session = await read
    bounded.throwIfAborted()
    if (session.id !== id || typeof session.projectID !== "string" || !session.projectID
      || typeof session.location?.directory !== "string" || !session.location.directory) return
    if (id === invocation.sessionID && (session.location.directory !== invocation.location.directory || session.projectID !== reviewed.project.id)) return
    if (id === reviewed.root.id && (session.location.directory !== reviewed.root.location.directory || session.projectID !== reviewed.root.projectID)) return
    return session
  })
  const chain = ancestry.root(invocation.sessionID, signal)
  try {
    if (await chain !== reviewed.root.id) return false
  } finally { await chain.settled }
  signal.throwIfAborted()
  const project = invocation.project.id === reviewed.project.id ? invocation.project
    : await registeredInvocationProject(client, invocation, reviewed.project.id, signal)
  signal.throwIfAborted()
  return sameHostJSON(project, reviewed.project)
}

/** Bind the invocation, then load the conversation evidence the verdict needs, before
 * any server filesystem collection. The caller owns the enclosing transaction deadline.
 */
export async function preparePendingInvocation(client: PreparationReader, snapshot: HostRequestSnapshot,
  signal: AbortSignal, access: CompanionAccess, withClaim = false): Promise<HostInvocationRead | undefined> {
  let claim: SteeringClaim | undefined
  const bound = await bindPendingInvocation(client, snapshot, signal, access, withClaim ? (content, index) => {
    try { claim = parseSteeringClaim(content, index) } catch { claim = { status: "unavailable" } }
  } : undefined)
  if (!bound) return
  const { invocation } = bound, { scope, request } = snapshot
  const conversation = await loadHostConversationContext({ sessionID: request.sessionID, location: scope.location }, client, signal)
  signal.throwIfAborted()
  const registeredProject = conversation.current.projectID === invocation.project.id ? undefined
    : await registeredInvocationProject(client, invocation, conversation.current.projectID, signal)
  signal.throwIfAborted()
  return { snapshot, invocation, conversation, ...(claim && { claim }), ...(registeredProject ? { registeredProject } : {}) }
}

/** Recheck native identity and the connected companion epoch once all reads and
 * evidence validation have finished, without extending the caller's deadline.
 */
export async function finalizePendingInvocation(client: FinalizationReader, current: HostInvocationRead,
  signal: AbortSignal, access: CompanionAccess): Promise<HostInvocationRead | undefined> {
  signal.throwIfAborted()
  const { snapshot } = current, { scope, request } = snapshot
  const owned = <T>(work: Promise<T>) => transportOwnership(signal)?.track(work) ?? work
  const options = { location: scope.location, signal }
  const final = snapshotRequest(await owned(client.permission.get({ sessionID: request.sessionID, requestID: request.id }, options)), scope)
  signal.throwIfAborted()
  if (!final || !sameRequest(snapshot, final)) return
  if (current.registeredProject) {
    const session = await owned(client.session.get({ sessionID: request.sessionID }, options))
    signal.throwIfAborted()
    if (session.id !== request.sessionID || session.location.directory !== scope.location.directory
      || session.projectID !== current.registeredProject.id) return
    const registered = await registeredInvocationProject(client, current.invocation, current.registeredProject.id, signal)
    signal.throwIfAborted()
    if (!sameHostJSON(registered, current.registeredProject)) return
  }
  return access.epoch === scope.epoch ? current : undefined
}
