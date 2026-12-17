import type { JSONObject, JSONValue } from "./host-types.js"
import { boundedCopy } from "./tool-evidence.js"

const MiB = 1024 * 1024
export const retrievalLimits = Object.freeze({
  resultBytes: 32 * MiB, bodyBytes: 32 * MiB, totalBytes: 128 * MiB,
  traceBytes: 2 * MiB, calls: 1024, attachments: 4096, failedAttachments: 32,
})
export type RetrievalLimits = Record<keyof typeof retrievalLimits, number>

export class RetrievalLimit extends Error {
  constructor(limit: string) { super(`Retrieval reached the ${limit} limit`) }
}

// Measure escaped UTF-8 before allocating a full request. Provider arguments and
// continuation data can be deeply nested even in a small response.
function measure(value: unknown, available: number, limit: string) {
  let bytes: number
  try { bytes = boundedCopy(value, Infinity, 65536).bytes }
  catch { throw new RetrievalLimit("JSON structure") }
  if (bytes > available) throw new RetrievalLimit(limit)
  return bytes
}

/** Charge each message once, then the complete envelope on every actual POST. */
export class RetrievalRequests {
  private readonly messages: Record<string, unknown>[] = []
  private bytes: number
  private readonly forcedBytes: number
  private sent = 0

  constructor(private limits: RetrievalLimits, private envelope: (messages: Record<string, unknown>[], forced: boolean) => unknown) {
    this.bytes = Buffer.byteLength(JSON.stringify(envelope([], false)))
    this.forcedBytes = Buffer.byteLength(JSON.stringify(envelope([], true))) - this.bytes
  }

  append(message: Record<string, unknown>) {
    const separator = this.messages.length ? 1 : 0
    const size = measure(message, this.limits.bodyBytes - this.bytes - separator, "request body size")
    if (this.sent + this.bytes + separator + size > this.limits.totalBytes) throw new RetrievalLimit("total request bytes")
    this.bytes += separator + size
    this.messages.push(message)
  }

  prepare(forced: boolean) {
    const bytes = this.bytes + (forced ? this.forcedBytes : 0)
    if (bytes > this.limits.bodyBytes) throw new RetrievalLimit("request body size")
    const check = () => {
      if (this.sent + bytes > this.limits.totalBytes) throw new RetrievalLimit("total request bytes")
    }
    check()
    const body = JSON.stringify(this.envelope(this.messages, forced))
    return { body, check, charge: () => { check(); this.sent += bytes } }
  }
}

type Entry = Record<string, JSONValue>
const longestMark = { forwarded: "omitted", omittedReason: "forwarded byte budget exhausted" }

/** Account for the final forwarding annotations and replacements of pending
 * attachment rows. The trace map preserves arrival order and doubles as the ID index. */
export class RetrievalResults {
  readonly trace = new Map<string, Entry>()
  readonly results = new Map<string, JSONObject>()
  retainedBytes = 0
  private traceBytes = 2
  private attachments = 0

  constructor(private limits: RetrievalLimits) {}

  beforeRead() {
    if (this.retainedBytes >= this.limits.resultBytes) throw new RetrievalLimit("retained result bytes")
  }

  private size(entry: Entry) {
    return measure(entry.status === "ok" ? { ...entry, ...longestMark } : entry, this.limits.traceBytes, "trace size")
  }

  record(round: number, tool: string, args: JSONValue, fields: Partial<JSONObject>) {
    const attachment = fields.delivery === "reviewer"
    if (attachment ? this.attachments >= this.limits.attachments : this.trace.size - this.attachments >= this.limits.calls)
      throw new RetrievalLimit(attachment ? "attachment trace count" : "call trace count")
    const id = `c${this.trace.size + 1}`
    const entry = { id, round, tool, arguments: args, ...fields } as Entry
    const size = this.size(entry) + (this.trace.size ? 1 : 0)
    if (this.traceBytes + size > this.limits.traceBytes) throw new RetrievalLimit("trace size")
    this.traceBytes += size
    if (attachment) this.attachments++
    this.trace.set(id, entry)
    return id
  }

  update(id: string, fields: Partial<JSONObject>) {
    const previous = this.trace.get(id)!
    const entry = { ...previous, ...fields } as Entry
    if (!fields.reason) delete entry.reason
    let bytes: number
    try {
      bytes = this.traceBytes - this.size(previous) + this.size(entry)
      if (bytes > this.limits.traceBytes) throw new RetrievalLimit("trace size")
    } catch (error) {
      previous.reason = "result omitted at trace limit"
      throw error
    }
    this.traceBytes = bytes
    this.trace.set(id, entry)
  }

  retain(id: string, result: JSONObject) {
    if (result.status !== "ok") return
    try {
      this.retainedBytes += measure(result, this.limits.resultBytes - this.retainedBytes, "retained result bytes")
    } catch (error) {
      Object.assign(this.trace.get(id)!, { forwarded: "omitted", omittedReason: "result retention limit" })
      throw error
    }
    this.results.set(id, result)
  }
}
