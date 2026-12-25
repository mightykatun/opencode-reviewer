import { types } from "node:util"

/** An untrusted hint from the requesting agent. References here are syntax only. */
export type SteeringClaim = {
  status: "present" | "incomplete" | "missing" | "unavailable"
  refs?: readonly string[]
  explanation?: string
  explanationOmitted?: boolean
}

const adjacentBytes = 8 * 1024
const explanationBytes = 768
const maxRefs = 5
const maxParts = 16384 // Same ceiling as the running-call binding.
const reference = /^R-[0-9A-F]{6}$/
const missing: SteeringClaim = Object.freeze({ status: "missing" })
const unavailable: SteeringClaim = Object.freeze({ status: "unavailable" })

export function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value))
}

/** Longest complete code-point prefix that fits, counting both JSON quotes.
 * Below two bytes even the empty string cannot fit. Return empty in that case. */
export function clipText(value: string, bytes: number): string {
  if (!(bytes >= 2)) return ""
  let remaining = bytes - 2, end = 0
  for (const point of value) {
    const code = point.codePointAt(0)!
    // Only escapes and lone surrogates need the JSON encoder. Never encode a huge tail.
    const size = code < 32 || code === 34 || code === 92 || (code >= 0xd800 && code <= 0xdfff)
      ? serializedBytes(point) - 2 : Buffer.byteLength(point)
    if (size > remaining) break
    remaining -= size
    end += point.length
  }
  return value.slice(0, end)
}

function explained(text: string, refs?: readonly string[]): SteeringClaim {
  const explanation = clipText(text, explanationBytes)
  return Object.freeze({ status: refs ? "present" : "missing", ...(refs && { refs }), explanation,
    ...(explanation.length < text.length && { explanationOmitted: true }) })
}

function parseBlock(block: string): SteeringClaim {
  const text = block.replaceAll("\r\n", "\n")
  if (/[\r\u2028\u2029]/.test(text)) return unavailable
  let fence: string | undefined, last: string | undefined, marker: string | undefined
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      if (delimiter?.[1]?.startsWith(fence) && /^[ \t]*$/.test(line.slice(delimiter[0].length))) fence = undefined
      continue
    }
    if (delimiter) {
      fence = delimiter[1]!
      if (fence[0] === "`" && line.slice(delimiter[0].length).includes("`")) return unavailable
      last = undefined
      continue
    }
    // Containers, mixed delimiters and inline fences need Markdown context we lack.
    if (line.includes("```") || line.includes("~~~")) return unavailable
    last = line
    if (/^\[+R-/i.test(line)) {
      if (marker !== undefined) return unavailable
      marker = line
    }
  }
  if (fence) return unavailable
  if (!last) return missing
  if (last !== marker) {
    if (/^[\s>"'`]|\[R-/i.test(last)) return missing
    return explained(last.trimEnd())
  }

  const end = last.indexOf("]")
  if (end < 0) return unavailable
  const refs = last.slice(1, end).split(",", maxRefs + 1)
  if (refs.length > maxRefs || refs.some(ref => !reference.test(ref)) || new Set(refs).size !== refs.length) return unavailable
  const suffix = last.slice(end + 1)
  if (!suffix.trim()) return Object.freeze({ status: "incomplete", refs: Object.freeze(refs) })
  if (!suffix.startsWith(" ") || /\[R-/i.test(suffix)) return unavailable
  return explained(suffix.trim(), Object.freeze(refs))
}

function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || types.isProxy(value)) return
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined
}

/** The caller has already uniquely bound the running tool at toolIndex. Only
 * adjacent visible text belongs to it. Part boundaries add no whitespace. */
export function parseSteeringClaim(content: readonly unknown[], toolIndex: number): SteeringClaim {
  if (types.isProxy(content) || !Array.isArray(content) || !Number.isInteger(toolIndex)
    || toolIndex < 0 || toolIndex >= content.length || toolIndex >= maxParts
    || field(field(content, String(toolIndex)), "type") !== "tool") return unavailable
  const chunks: string[] = []
  let units = 0
  for (let index = toolIndex - 1; index >= 0; index--) {
    const part = field(content, String(index)), type = field(part, "type")
    if (typeof type !== "string") return unavailable
    if (type !== "text") break
    const text = field(part, "text")
    if (typeof text !== "string" || (units += text.length) > adjacentBytes - 2) return unavailable
    if (text) chunks.push(text)
  }
  if (!chunks.length) return missing
  const block = chunks.reverse().join("")
  return serializedBytes(block) <= adjacentBytes ? parseBlock(block) : unavailable
}
