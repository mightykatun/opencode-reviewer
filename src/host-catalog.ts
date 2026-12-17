import { types } from "node:util"
import { boundedHostJSON, hostJSONBytes } from "./host-request.js"
import { sameLocation } from "./companion-protocol.js"
import type { HostLocation } from "./host-types.js"

export function field(value: unknown, name: string): unknown {
  if (!value || typeof value !== "object" || types.isProxy(value)) return
  const descriptor = Object.getOwnPropertyDescriptor(value, name)
  return descriptor?.enumerable && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined
}
export const catalogText = (value: unknown): value is string => typeof value === "string" && !!value.trim() && !value.includes("\0")

export type DefinitionSelection = { entry: unknown } | { reason: string }

/** Validate every ID once. Retain only requested entries, without reading their bodies. */
export function indexDefinitions(value: unknown, location: HostLocation, ids: ReadonlySet<string>): (id: string) => DefinitionSelection {
  const unavailable = (reason: string) => () => ({ reason })
  if (!sameLocation(boundedHostJSON(field(value, "location")), location)) return unavailable("scoped registry location did not match")
  const entries = field(value, "data")
  if (types.isProxy(entries) || !Array.isArray(entries) || entries.length > 16384)
    return unavailable("registry inventory unreadable or exceeds its bounded allowance")
  const selected = new Map<string, DefinitionSelection>()
  let bytes = 0
  for (let i = 0; i < entries.length; i++) {
    const entry = field(entries, String(i)), key = field(entry, "id")
    if (typeof key !== "string" || (bytes += Buffer.byteLength(key)) > hostJSONBytes || !catalogText(key))
      return unavailable("registry identities unreadable or exceed their bounded allowance")
    if (ids.has(key)) selected.set(key, selected.has(key) ? { reason: "multiple definitions have the exact tool ID" } : { entry })
  }
  return id => selected.get(id) ?? { reason: "no definition has the exact tool ID" }
}

export function selectDefinition(value: unknown, location: HostLocation, id: string): DefinitionSelection {
  return indexDefinitions(value, location, new Set([id]))(id)
}
