import { types } from "node:util"
import { boundedHostJSON, hostJSONBytes, sameHostJSON } from "./host-request.js"
import { field, catalogText as text, type DefinitionSelection } from "./host-catalog.js"
import type { JSONObject } from "./host-types.js"
import { boundedField } from "./tool-evidence.js"

export interface RegisteredTool {
  id: string
  name?: string
  description?: string
  input?: JSONObject
}
interface ToolDefinitionRead { definition?: RegisteredTool; limitations: string[]; bytes: number; values: number }
export type ToolCatalogRead = (signal: AbortSignal) => Promise<unknown>

// Only an absent or nullish override permits fallback. An accessor could hide a
// different definition, so distinguish it from a missing property without calling it.
function optional(value: unknown, key: string): unknown {
  if (value == null) return
  if (typeof value !== "object" || types.isProxy(value)) throw Error("Unreadable override")
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (descriptor?.enumerable && Object.hasOwn(descriptor, "value")) return descriptor.value
  if (descriptor || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null))
    throw Error("Unreadable override")
}

const uncertain = Symbol()
function effective(entry: unknown, key: "name" | "description" | "input", codemode: boolean | undefined) {
  if (key === "name" || codemode === false) return field(entry, key)
  const mode = optional(optional(entry, "options"), "codemode")
  const override = typeof mode === "boolean" ? undefined : optional(mode, key)
  if (override == null) return field(entry, key)
  return codemode === true || sameHostJSON(override, field(entry, key)) ? override : uncertain
}

/** Read only the exact selected definition. Never copy or invoke an executor.
 * JSON Schema definitions are supported. Executable codecs are omitted whole.
 * The accepted installation assumption keeps this definition stable and truthful.
 */
export function readRegisteredTool(selection: DefinitionSelection, id: string, codemode?: boolean,
  maxBytes = hostJSONBytes, maxValues = 16384): ToolDefinitionRead {
  const unavailable = (reason: string): ToolDefinitionRead => ({ limitations: [`Tool definition unavailable: ${reason}.`], bytes: 0, values: 0 })
  try {
    if ("reason" in selection) return unavailable(selection.reason)
    const limitations: string[] = []
    let copy = boundedField<RegisteredTool>("definition", { id }, maxBytes, maxValues)
    for (const key of ["name", "description", "input"] as const) {
      try {
        const raw = effective(selection.entry, key, codemode)
        if (raw === uncertain) {
          limitations.push(`Tool ${key} omitted: Code Mode flag unknown and the direct and Code Mode fields could not be verified as identical.`)
          continue
        }
        if (key !== "input" ? !text(raw) : !raw || typeof raw !== "object" || types.isProxy(raw)
          || Array.isArray(raw) || field(raw, "~standard") !== undefined || field(raw, "ast") !== undefined
          || field(raw, "type") !== "object") {
          limitations.push(`Tool ${key} omitted: missing, unreadable or unsupported ${key === "input" ? "JSON Schema" : "text"}.`)
          continue
        }
        // Copy fields independently, never truncating or discarding other usable
        // optional fields when a schema or description cannot be supplied.
        copy = boundedField("definition", { ...copy.value, [key]: boundedHostJSON(raw) }, maxBytes, maxValues)
      } catch {
        limitations.push(`Tool ${key} omitted: unreadable field, unsupported JSON or insufficient evidence budget.`)
      }
    }
    return { definition: copy.value, limitations, bytes: copy.bytes, values: copy.values }
  } catch { return unavailable("registry data unreadable or definition identity exceeds remaining evidence byte budget") }
}

/** The result contains only the projected fields, never the original registry options. */
export function validRegisteredTool(value: unknown, id: string): boolean {
  return sameHostJSON(readRegisteredTool({ entry: value }, id, false).definition, value)
}
