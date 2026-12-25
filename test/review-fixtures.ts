import type { HostDirectoryEvidence, HostEditEvidence, HostShellEvidence, HostSkillEvidence } from "../src/host-evidence.js"
import type { HostInvocationRead } from "../src/host-reader.js"
import { boundedHostJSON, readHostInvocation, sameRequest, snapshotRequest } from "../src/host-request.js"
import type { HostInvocation, HostScope, JSONObject } from "../src/host-types.js"
import type { OpenCodeClient } from "@opencode/client"
import { directCompanionAccess } from "../src/companion-access.js"
import type { CompanionServer } from "../src/companion-reads.js"
import { companionProtocol } from "../src/companion-protocol.js"
import { InvocationCapture } from "../src/invocation-capture.js"
import { collectHostOperation } from "../src/host-evidence.js"
import { runRetrievalTool } from "../src/retrieval-tools.js"
import type { FileAccess } from "../src/file-access.js"
import { parseConfig, retrievalEnabled, type Config } from "../src/config.js"
import { StreamingAssessment } from "../src/streaming-assessment.js"

/** Reconstruct the original native wire form for fixture reads and preflight comparisons. */
export function hostRequestWire(snapshot: HostInvocationRead["snapshot"]): JSONObject | undefined {
  if (!sameRequest(snapshot, snapshot)) return
  const { source, ...rest } = snapshot.request
  return boundedHostJSON({ ...rest, ...(source ? { source: { type: "tool", messageID: source.assistantID, id: source.id } } : {}) }) as JSONObject | undefined
}

export function parseAssessment(content: string, steering = false) {
  const parser = new StreamingAssessment({ steering })
  parser.push(content)
  return parser.finish()
}

/** The verdict's evidence record when no retrieval executor ran: a factual
 * retrieval section and limitation are appended to the operation evidence. */
export function verdictEvidence<T extends { kind: Parameters<typeof retrievalEnabled>[1]; limitations: string[] }>(evidence: T,
  config: Pick<Config, "retrieval" | "retrievalKinds"> = parseConfig({ baseURL: "http://fixture.invalid/v1", model: "fixture" })) {
  const enabled = retrievalEnabled(config, evidence.kind)
  return { ...evidence, limitations: [...evidence.limitations, enabled ? "Retrieval executor unavailable; no files were read."
    : "Retrieval is disabled for this review category; no files were read."], retrieval: { status: enabled ? "unavailable" : "disabled" } }
}

/** Complete native evidence for transport tests that do not exercise collection. */
export function shellEvidence(overrides: Partial<HostShellEvidence> = {}): HostShellEvidence {
  const command = overrides.command ?? "pwd"
  const cwd = overrides.cwd ?? "/fixture"
  const location = { directory: cwd }
  const current = { id: "root", projectID: "project", location }
  return {
    kind: "shell", tool: "shell", command, cwd, limitations: [],
    permission: { id: "request", sessionID: "root", action: "shell", resources: [command], save: [],
      source: { assistantID: "assistant", id: "call" }, metadataStatus: "Exact native request scope" },
    operation: { input: { command }, inputStatus: "Complete captured invocation arguments" },
    location, project: { id: "project", directory: cwd, canonical: cwd },
    conversation: { current, root: current, rootMessageID: "user" }, userHistory: [], userPrompt: "Show cwd",
    execution: { tool: "shell", requestedWorkdir: null, canonicalCwd: cwd, cwdSource: "invocation.location.directory" },
    ...overrides,
  }
}

export function editEvidence(overrides: Partial<HostEditEvidence> = {}): HostEditEvidence {
  const { command: _, cwd: __, execution: ____, ...base } = shellEvidence()
  return { ...base, kind: "edit", tool: "edit", operation: { input: { path: "note", oldString: "old", newString: "new" },
    inputStatus: "Edit text omitted; exact pending native diffs supplied below" },
  permission: { ...base.permission, action: "edit", resources: ["note"] },
  changes: [{ file: "note", status: "included", patch: "@@ -1 +1 @@\n-old\n+new\n" }], partial: false, ...overrides }
}

export function directoryEvidence(overrides: Partial<HostDirectoryEvidence> = {}): HostDirectoryEvidence {
  const { command: _, cwd: __, execution: ____, ...base } = shellEvidence()
  return { ...base, kind: "external-directory", tool: "read", operation: { input: { path: "/outside" }, inputStatus: "Complete captured invocation arguments" },
    permission: { ...base.permission, action: "external_directory", resources: ["/outside/*"] }, partial: false, ...overrides }
}

export function skillEvidence(overrides: Partial<HostSkillEvidence> = {}): HostSkillEvidence {
  const { command: _, cwd: __, execution: ____, ...base } = shellEvidence()
  return { ...base, kind: "skill", tool: "skill", operation: { input: { id: "review" }, inputStatus: "Complete captured native invocation arguments" },
    permission: { ...base.permission, action: "skill", resources: ["review"] },
    skill: { id: "review", name: "Review", path: "/fixture/skills/review.md", content: "Summarize the requested changes.\n" }, ...overrides }
}

/** Native request/invocation for exercising the production operation collector. */
export function nativeInvocation(tool: string, input: JSONObject, metadata?: JSONObject,
  directory = "/fixture", resources: string[] = []): HostInvocationRead {
  const scope = { location: { directory }, epoch: "10000000-1000-4000-8000-100000000000" }
  const action = tool === "shell" ? "shell" : "edit"
  const request = { id: "request", sessionID: "root", action, resources, save: [],
    source: { type: "tool", messageID: "assistant", id: "call" }, ...(metadata ? { metadata } : {}) }
  const snapshot = snapshotRequest(request, scope)
  const invocation = readHostInvocation({ sessionID: "root", assistantID: "assistant", callID: "call", tool, input,
    ...scope, project: { id: "project", directory, canonical: directory } })
  if (!snapshot || !invocation) throw Error("Invalid native test fixture")
  const current = { id: "root", projectID: "project", location: scope.location }
  return { snapshot, invocation, conversation: { current, root: current, userPrompt: "Inspect the fixture", userHistory: [], rootMessageID: "user", limitations: [] } }
}

type SessionGenerate = (input: { sessionID: string; prompt: string }, options: { signal: AbortSignal }) => Promise<{ text: string }>

export function companionDouble(scope: HostScope, project: HostInvocation["project"], read: CompanionServer["read"],
  retrieve: CompanionServer["retrieve"] = async () => { throw Error("Unexpected retrieval") }): CompanionServer {
  const handshake: CompanionServer["handshake"] = { protocol: companionProtocol, hostVersion: "development", ...scope, project }
  return { handshake, captures: new InvocationCapture(handshake), read, retrieve }
}

/** Offline public-client seam with the real server operation collector.
 * Session generation (the /btw backend) is unavailable unless supplied. */
export function nativeReview(owned: HostInvocationRead, files: FileAccess,
  generate: SessionGenerate = async () => { throw Error("Session generation unavailable") }) {
  const { snapshot, invocation, conversation } = owned
  const request = hostRequestWire(snapshot)
  const server = companionDouble(snapshot.scope, invocation.project, async (ids, signal, collection) => {
    if (ids.sessionID !== snapshot.request.sessionID || ids.requestID !== snapshot.request.id) return null
    return { snapshot, invocation, result: collection && await collectHostOperation(owned, collection.options, signal, files) }
  }, (query, signal) => runRetrievalTool(query.call, { base: query.base, home: "/home/fixture",
    maxBytes: query.maxBytes, io: files.io, signal, softEnd: performance.now() + query.timeoutMs }))
  const client = {
    permission: { get: async () => request },
    session: {
      get: async () => conversation.current,
      generate,
      message: { get: async () => ({ id: invocation.assistantID, type: "assistant", content: [
        { id: invocation.callID, type: "tool", name: invocation.tool, state: { status: "running", input: invocation.input } },
      ] }) },
    },
    message: { list: async (input: { type?: string }) => ({ data: input.type === "assistant" ? []
      : [{ id: "user", type: "user", text: conversation.userPrompt ?? "" }], cursor: {} }) },
  } as unknown as OpenCodeClient
  return { client, access: directCompanionAccess(server) }
}
