import { preparePendingInvocation, finalizePendingInvocation, type HostInvocationRead, type HostReaderClient } from "./host-reader.js"
import { attachHostConversation, readHostOperationResult, type HostEvidenceOptions, type HostEvidenceResult } from "./host-evidence.js"
import { sameHostJSON, sameRequest } from "./host-request.js"
import { withDeadline, remainingTime } from "./deadline.js"
import type { CompanionAccess } from "./companion-access.js"
import type { HostRequestSnapshot } from "./host-types.js"

export interface HostEvidenceRead extends HostInvocationRead { result: HostEvidenceResult }

/** Filesystem evidence is collected by the scoped companion at its location. The
 * caller supplies request identity and bounded collection options, never a target
 * path, tool input or fabricated operation. One budget covers both reads and context.
 */
export async function readHostEvidence(client: HostReaderClient, snapshot: HostRequestSnapshot,
  options: HostEvidenceOptions, parent: AbortSignal, access: CompanionAccess, withClaim = false): Promise<HostEvidenceRead | undefined> {
  const { reviewBash, reviewEdits, reviewExternalDirectories, reviewSkills, reviewTools, maxFiles, maxEvidenceBytes } = options
  const collection = Object.freeze({ reviewBash, reviewEdits, reviewExternalDirectories, reviewSkills, reviewTools, maxFiles, maxEvidenceBytes })
  return withDeadline(parent, 5000, async signal => {
    const current = await preparePendingInvocation(client, snapshot, signal, access, withClaim)
    if (!current) return
    const { request } = snapshot
    const collected = await access.read({ sessionID: request.sessionID, requestID: request.id }, signal,
      { options: collection, timeoutMs: remainingTime(signal) })
    signal.throwIfAborted()
    if (!collected?.result || !sameRequest(snapshot, collected.snapshot) || !sameHostJSON(collected.invocation, current.invocation)) return
    const result = readHostOperationResult(collected.result, current, collection, signal)
    if (!result) return
    const reviewed: HostEvidenceResult = result.status === "ready"
      ? { status: "ready", evidence: attachHostConversation(current, result.evidence) } : result
    if (!await finalizePendingInvocation(client, current, signal, access)) return
    return { ...current, result: reviewed }
  }, "Host evidence lookup")
}
