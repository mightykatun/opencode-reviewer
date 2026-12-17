/** Reviewer-owned native request, invocation and evidence data. */
export type JSONValue = null | boolean | number | string | readonly JSONValue[] | JSONObject
export interface JSONObject { readonly [key: string]: JSONValue }

export interface HostLocation {
  readonly directory: string
  readonly workspaceID?: string
}

/** A connected companion epoch, never persistent deletion authority. */
export interface HostScope {
  readonly location: HostLocation
  readonly epoch: string
}

export interface HostRequest {
  readonly id: string
  readonly sessionID: string
  readonly action: string
  readonly resources: readonly string[]
  readonly save?: readonly string[]
  readonly metadata?: JSONObject
  readonly source?: { readonly assistantID: string; readonly id: string }
  readonly message?: string
}

export interface HostInvocation {
  readonly sessionID: string
  readonly assistantID: string
  readonly callID: string
  readonly tool: string
  readonly input: JSONObject
  /** Public execute.before observation. It supplies no parent call ID. */
  readonly codemode?: boolean
  readonly location: HostLocation
  readonly project: { readonly id: string; readonly directory: string; readonly canonical: string }
  readonly epoch: string
}

/** Possible inner calls of an outer Code Mode invocation, not permission-to-call links.
 * They share its identity or ran with their own ID in the same session and message
 * while it ran. Completed, direct and concurrent-program calls may be present. Later
 * calls are not predicted. */
export interface CodeModeCandidates {
  readonly calls: readonly Pick<HostInvocation, "tool" | "input" | "codemode">[]
  readonly omitted: number
}

export interface HostRequestSnapshot {
  readonly request: HostRequest
  readonly scope: HostScope
}

/** Identity-only manual blocker. No invented action, arguments or invocation. */
export interface UnavailableHostRequest {
  readonly id: string
  readonly sessionID: string
  readonly unavailable: true
}
export type HostPendingRequest = HostRequest | UnavailableHostRequest
export type HostPendingSnapshot = HostRequestSnapshot | { readonly request: UnavailableHostRequest; readonly scope: HostScope }
