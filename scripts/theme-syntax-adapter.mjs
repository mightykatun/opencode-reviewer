import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"

// Reviewed upstream source fingerprints, not an OpenCode version allowlist.
// Review all three files when newer upstream source changes these inputs.
const fingerprints = {
  "index.js": "4f9360a53406c11a0c90ad684999ed6fb4a3c18c8ef7340c2f0d7744cad7f694",
  "schema.js": "a3e2b743887ea59092fbe80252ff6ab12eb560cb853d5e7d0949067e751f317a",
  "syntax.js": "6b96cee07d0a806ecad0446687873e4d8843e60acf2fd0b004a8c9cc1ce434b2",
}

export function verifyThemeSyntaxInputs(manifest, digests) {
  if (manifest?.name !== "@opencode/theme" || !/^2\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(manifest.version)
    || manifest.exports?.["./tui"]?.import !== "./dist/tui/index.js"
    || manifest.dependencies?.["@opentui/core"] !== "0.9.13"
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
    builder.onLoad({ filter: /node_modules\/@opencode\/theme\/dist\/tui\/(?:index|syntax)\.js$/ }, async ({ path: target }) => {
      const directory = path.dirname(target)
      const manifest = JSON.parse(await readFile(path.join(directory, "../../package.json"), "utf8"))
      const sources = Object.fromEntries(await Promise.all(Object.keys(fingerprints).map(async file => [
        file, await readFile(path.join(directory, file), "utf8"),
      ])))
      const digests = Object.fromEntries(Object.entries(sources).map(([file, source]) => [
        file, createHash("sha256").update(source).digest("hex"),
      ]))
      verifyThemeSyntaxInputs(manifest, digests)
      if (path.basename(target) === "syntax.js") {
        return { contents: sources["syntax.js"], loader: "js" }
      }
      // The public barrel eagerly initializes Effect schemas and theme parsers.
      // Replace only that barrel; reviewed syntax.js forwards the SyntaxStyle owner.
      return { contents: 'export { generateSyntax } from "./syntax.js";', loader: "js" }
    })
  },
}

export function verifyThemeSyntaxBuild(metafile) {
  const expected = new Set(["dist/tui/index.js", "dist/tui/syntax.js"])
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
