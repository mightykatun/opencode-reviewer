import type { HostRequest } from "./host-types.js"
import { conversationRoot, type SessionLocation } from "./route-approval.js"

export interface HostQueueReader {
  session(id: string): SessionLocation | undefined
  family(root: string): readonly string[] | undefined
  permissions(id: string): readonly Pick<HostRequest, "id" | "sessionID">[] | undefined
}

export type HostQueueIdentity = Pick<HostRequest, "id" | "sessionID">
export type HostQueueSnapshot =
  | { state: "unknown" }
  | { state: "empty"; family: readonly string[] }
  | { state: "front"; family: readonly string[]; request: HostQueueIdentity }

export const nativeObservationLimit = 16384

/** Public family order is not ancestry order. Only move the root to the front. */
export function hostFamilyIDs(root: string, family: readonly string[] | undefined): readonly string[] | undefined {
  if (typeof root !== "string" || !root || !Array.isArray(family) || family.length > nativeObservationLimit) return
  const seen = new Set<string>(), ids = [root]
  for (const id of family) {
    if (typeof id !== "string" || !id || seen.has(id)) return
    seen.add(id)
    if (id !== root) ids.push(id)
    if (ids.length > nativeObservationLimit) return
  }
  return ids
}

/** Native Solid caches are identity observations, not captured wire evidence.
 * Read only identity fields, never clone or inspect whole request descriptors.
 * Retain typed native entries so callers can separately map their public fields. */
export function hostPermissionIdentities<T extends HostQueueIdentity>(sessionID: string, requests: readonly T[] | undefined,
  identities = new Set<string>()): readonly T[] | undefined {
  if (!Array.isArray(requests) || requests.length > nativeObservationLimit) return
  const values: T[] = []
  for (const request of requests) {
    const id = request?.id, owner = request?.sessionID
    if (typeof id !== "string" || !id || id.length > nativeObservationLimit || owner !== sessionID || identities.has(id)
      || identities.size >= nativeObservationLimit) return
    identities.add(id); values.push(request)
  }
  return values
}

/** Read the same caches as the mounted session, even when its metadata is missing. */
export function promptList(route: string, reader: HostQueueReader) {
  const roster = reader.session(route)?.parentID ? [] : reader.family(route)
  if (!roster || roster.length > nativeObservationLimit) return
  const family = [route, ...roster.filter(id => id !== route)]
  if (family.length > nativeObservationLimit) return
  const queues = []
  let slots = 0
  for (const id of family) {
    const requests = reader.permissions(id)
    slots += requests?.length ?? 0
    if (slots > nativeObservationLimit) return
    queues.push({ id, requests })
  }
  return { roster, queues, requests: queues.flatMap(queue => queue.requests ?? []) }
}

function verifiedPrompt(route: string, reader: HostQueueReader, list: NonNullable<ReturnType<typeof promptList>>,
  request: HostQueueIdentity | undefined, rootOnly: boolean): HostQueueSnapshot {
  const root = conversationRoot(route, reader.session)
  if (!root || (rootOnly && root !== route)) return { state: "unknown" }
  const family = hostFamilyIDs(route, list.roster)
  if (!family) return { state: "unknown" }
  const identities = new Set<string>()
  for (const { id, requests } of list.queues) {
    if ((id !== route && conversationRoot(id, reader.session) !== root)
      || !hostPermissionIdentities(id, requests, identities)) return { state: "unknown" }
  }
  return request ? { state: "front", family, request: { id: request.id, sessionID: request.sessionID } } : { state: "empty", family }
}

/** Only the mounted session has a pin. Opening any other conversation starts at its first request. */
export class NativePrompt {
  private route?: string
  // null means a skipped list could have changed the native pin. Only a remount
  // or a bounded list with at most one entry proves the selection again.
  private shown?: string | null
  constructor(private reader: HostQueueReader, private routeSession: () => string | undefined) {}

  private mounted() {
    const route = this.routeSession()
    if (this.route !== route) {
      this.route = route
      this.shown = undefined
    }
    return route
  }
  private select(route: string | undefined, mounted: boolean, rootOnly: boolean): HostQueueSnapshot {
    if (!route) return { state: "unknown" }
    try {
      const list = promptList(route, this.reader)
      if (!list) {
        if (mounted) this.shown = null
        return { state: "unknown" }
      }
      const previous = mounted ? this.shown : undefined
      if (previous === null && list.requests.length > 1) return { state: "unknown" }
      const request = list.requests.find(entry => entry?.id === previous) ?? list.requests[0]
      if (mounted) this.shown = request?.id
      return verifiedPrompt(route, this.reader, list, request, rootOnly)
    } catch { return { state: "unknown" } }
  }
  observe() {
    return this.select(this.mounted(), true, false)
  }
  front(root: string): HostQueueSnapshot {
    return this.select(root, root === this.mounted(), true)
  }
}
