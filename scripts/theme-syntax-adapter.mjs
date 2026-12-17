import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import reviewer from "../package.json" with { type: "json" }

// Reviewed upstream source fingerprints, not an OpenCode version allowlist.
// Review all four files when newer upstream source changes these inputs.
const fingerprints = {
  "index.js": "9822e13cc4530196c6cebec33330c14e1f11e0f674d50bc4b2f518c9b6e1cf14",
  "schema.js": "dce446659d769436bfeab3d2eb1f190a41bfd7d9d3537da9445d9b5d45eaa7eb",
  "syntax.js": "894a1b4a48bed80fd6886dd3b7933e651e3bd63c12fbc1477fb6752600b1d335",
  "color.js": "2d4a30f62e62f3dc7212cd8c19094a0fec5c03e634e29880fb123dab9b859342",
}

export function verifyThemeSyntaxInputs(manifest, digests) {
  if (manifest?.name !== "@opencode/theme" || !/^2\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(manifest.version)
    || manifest.exports?.["./tui"]?.import !== "./dist/tui/index.js"
    || manifest.dependencies?.["@opentui/core"] !== reviewer.devDependencies["@opentui/core"]
    || manifest.dependencies?.effect !== "4.1.0") {
    throw new Error("Pinned theme package identity or public barrel changed")
  }
  if (!digests || Object.keys(digests).length !== Object.keys(fingerprints).length) {
    throw new Error("Pinned theme build inputs changed")
  }
  for (const [file, digest] of Object.entries(fingerprints)) {
    if (digests[file] !== digest) throw new Error(`Pinned theme build input changed: ${file}`)
  }
}

export const themeSyntaxOnlyPlugin = {
  name: "theme-syntax-only",
  setup(builder) {
    builder.onLoad({ filter: /node_modules\/@opencode\/theme\/dist\/tui\/(?:index|syntax|color)\.js$/ }, async ({ path: target }) => {
      const directory = path.dirname(target)
      const manifest = JSON.parse(await readFile(path.join(directory, "../../package.json"), "utf8"))
      const sources = Object.fromEntries(await Promise.all(Object.keys(fingerprints).map(async file => [
        file, await readFile(path.join(directory, file), "utf8"),
      ])))
      const digests = Object.fromEntries(Object.entries(sources).map(([file, source]) => [
        file, createHash("sha256").update(source).digest("hex"),
      ]))
      verifyThemeSyntaxInputs(manifest, digests)
      const file = path.basename(target)
      if (file !== "index.js") return { contents: sources[file], loader: "js" }
      // The public barrel eagerly initializes Effect schemas and theme parsers.
      // Replace only that barrel. The reviewed syntax helper forwards the SyntaxStyle owner.
      return { contents: 'export { generateSyntax } from "./syntax.js";', loader: "js" }
    })
  },
}

export function verifyThemeSyntaxBuild(metafile) {
  const expected = new Set(["dist/tui/index.js", "dist/tui/syntax.js", "dist/tui/color.js"])
  for (const input of Object.keys(metafile.inputs)) {
    if (/(?:^|\/)node_modules\/effect(?:\/|$)/.test(input)) {
      throw new Error(`Unused Effect dependency entered terminal payload: ${input}`)
    }
    const theme = input.match(/(?:^|\/)node_modules\/@opencode\/theme\/(.+)$/)
    if (!theme) continue
    if (!expected.delete(theme[1])) throw new Error(`Unexpected bundled theme input: ${input}`)
  }
  if (expected.size) throw new Error("Pinned theme syntax adapter was not used")
}
