import { test } from "node:test"
import assert from "node:assert/strict"
import { copyFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import path from "node:path"
import reviewer from "../package.json" with { type: "json" }
import { themeSyntaxOnlyPlugin, verifyThemeSyntaxInputs, verifyThemeSyntaxBuild } from "../scripts/theme-syntax-adapter.mjs"

const manifest = {
  name: "@opencode/theme", version: "2.6.2",
  exports: { "./tui": { import: "./dist/tui/index.js" } },
  dependencies: { "@opentui/core": reviewer.devDependencies["@opentui/core"], effect: "4.1.0" },
}
// Independent published-input expectations, not imported adapter constants.
const digests = {
  "index.js": "9822e13cc4530196c6cebec33330c14e1f11e0f674d50bc4b2f518c9b6e1cf14",
  "schema.js": "dce446659d769436bfeab3d2eb1f190a41bfd7d9d3537da9445d9b5d45eaa7eb",
  "syntax.js": "894a1b4a48bed80fd6886dd3b7933e651e3bd63c12fbc1477fb6752600b1d335",
  "color.js": "2d4a30f62e62f3dc7212cd8c19094a0fec5c03e634e29880fb123dab9b859342",
}

async function copyInputs(directory, files = Object.keys(digests)) {
  const barrel = import.meta.resolve("@opencode/theme/tui")
  for (const file of files) await copyFile(new URL(file, barrel), path.join(directory, file))
}

test("theme adapter admits only the reviewed package identity and exact public build inputs", () => {
  verifyThemeSyntaxInputs(manifest, digests)
  verifyThemeSyntaxInputs({ ...manifest, version: "2.99.99" }, digests)
  for (const mutate of [m => { m.name = "other" }, m => { m.version = "3.0.0" },
    m => { m.exports["./tui"].import = "./private.js" }, m => { delete m.exports },
    m => { m.dependencies.effect = "other" }, m => { m.dependencies["@opentui/core"] = "other" }]) {
    const changed = structuredClone(manifest); mutate(changed)
    assert.throws(() => verifyThemeSyntaxInputs(changed, digests), /Pinned theme package/)
  }
  for (const file of Object.keys(digests)) {
    assert.throws(() => verifyThemeSyntaxInputs(manifest, { ...digests, [file]: "0".repeat(64) }), /Pinned theme build input changed/)
    const missing = { ...digests }; delete missing[file]
    assert.throws(() => verifyThemeSyntaxInputs(manifest, missing), /Pinned theme build inputs changed/)
  }
  assert.throws(() => verifyThemeSyntaxInputs(manifest, { ...digests, "other.js": digests["syntax.js"] }), /Pinned theme build inputs changed/)
})

test("the build adapter hashes actual adjacent sources and rejects changed or missing installed files", async t => {
  const root = await mkdtemp("/tmp/opencode/reviewer-theme-adapter-")
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = path.join(root, "node_modules/@opencode/theme/dist/tui")
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, "../../package.json"), JSON.stringify(manifest))
  await copyInputs(directory)
  let filter, load
  themeSyntaxOnlyPlugin.setup({ onLoad(options, callback) { filter = options.filter; load = callback } })
  const barrel = path.join(directory, "index.js")
  await writeFile(barrel, "unexpected upstream source")
  for (const file of ["index.js", "syntax.js", "color.js"]) {
    const target = path.join(directory, file)
    assert.ok(filter.test(target))
    await assert.rejects(load({ path: target }), /Pinned theme build input changed: index.js/)
  }
  assert.ok(!filter.test(path.join(directory, "schema.js")))
  assert.ok(!filter.test(path.join(root, "src/review-description.tsx")))
  for (const file of ["schema.js", "color.js"]) {
    await rm(path.join(directory, file))
    await assert.rejects(load({ path: barrel }), { code: "ENOENT", path: path.join(directory, file) })
    await copyInputs(directory, [file])
  }
})

test("theme adapter checks resolve installed inputs outside the active policy checkout", async t => {
  const root = await mkdtemp("/tmp/opencode/reviewer-theme-policy-")
  t.after(() => rm(root, { recursive: true, force: true }))
  const policy = path.join(root, "release-policy")
  const installed = path.join(root, "node_modules/@opencode/theme")
  await mkdir(path.join(policy, "test"), { recursive: true })
  await mkdir(path.join(policy, "scripts"))
  await mkdir(path.join(installed, "dist/tui"), { recursive: true })
  await copyFile(new URL("../package.json", import.meta.url), path.join(policy, "package.json"))
  await copyFile(new URL(import.meta.url), path.join(policy, "test/theme-syntax-adapter.test.mjs"))
  await copyFile(new URL("../scripts/theme-syntax-adapter.mjs", import.meta.url), path.join(policy, "scripts/theme-syntax-adapter.mjs"))
  await writeFile(path.join(installed, "package.json"), JSON.stringify(manifest))
  await copyInputs(path.join(installed, "dist/tui"))
  execFileSync(process.execPath, ["--test", "--test-name-pattern=^the build adapter hashes actual adjacent sources",
    "test/theme-syntax-adapter.test.mjs"], {
    cwd: policy, encoding: "utf8", timeout: 10000, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  })
})

const themePrefix = "node_modules/@opencode/theme/"
const expected = ["dist/tui/index.js", "dist/tui/syntax.js", "dist/tui/color.js"]
const buildInputs = (...extra) => ({ inputs: Object.fromEntries([
  ...expected.map(file => themePrefix + file), "src/host-runtime.tsx", ...extra,
].map(input => [input, {}])) })

test("terminal metafile rejects unused Effect, theme parsers/schema, bypasses and duplicate installations", () => {
  verifyThemeSyntaxBuild(buildInputs())
  for (const file of ["dist/tui/schema.js", "dist/tui/resolve.js", "dist/tui/expand.js", "dist/tui/select.js", "private.js"]) {
    assert.throws(() => verifyThemeSyntaxBuild(buildInputs(themePrefix + file)), /Unexpected bundled theme input/)
  }
  for (const input of ["node_modules/effect/dist/Schema.js", "node_modules/@opencode/theme/node_modules/effect/dist/Schema.js"]) {
    assert.throws(() => verifyThemeSyntaxBuild(buildInputs(input)), /Unused Effect dependency/)
  }
  for (const file of expected) {
    assert.throws(() => verifyThemeSyntaxBuild(buildInputs(`node_modules/other/${themePrefix}${file}`)), /Unexpected bundled theme input/)
    const missing = buildInputs(); delete missing.inputs[themePrefix + file]
    assert.throws(() => verifyThemeSyntaxBuild(missing), /adapter was not used/)
  }
})
