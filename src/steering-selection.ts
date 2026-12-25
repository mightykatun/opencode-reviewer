export type ChainSelection =
  | { readonly kind: "new" | "none" | "uncertain" }
  | { readonly kind: "retry" | "investigate"; readonly ref: string }
  | { readonly kind: "resolve"; readonly refs: readonly string[] }

const MAX_RESOLVED = 5

/** Validate a decoded, closed token against the references offered for this review.
 * An empty snapshot uses the ordinary steering format without a chain field. */
export function parseSelection(value: unknown, safe: boolean, offered: readonly string[]): ChainSelection | undefined {
  if (!offered.length || typeof value !== "string" || typeof safe !== "boolean") return
  if (value === "uncertain" || (safe && value === "none") || (!safe && value === "new"))
    return Object.freeze({ kind: value })

  const known = (ref: string) => /^R-[0-9A-F]{6}$/.test(ref) && offered.includes(ref)
  const kind = safe ? "investigate" : "retry"
  if (value.startsWith(`${kind}:`)) {
    const ref = value.slice(kind.length + 1)
    if (known(ref)) return Object.freeze({ kind, ref })
  }
  if (safe && value.startsWith("resolve:")) {
    // Keep one excess item so a longer list can never pass as its first five.
    const refs = value.slice("resolve:".length).split(",", MAX_RESOLVED + 1)
    if (refs.length <= MAX_RESOLVED && refs.every(known) && new Set(refs).size === refs.length)
      return Object.freeze({ kind: "resolve", refs: Object.freeze(refs) })
  }
}
