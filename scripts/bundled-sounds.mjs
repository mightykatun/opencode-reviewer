import assert from "node:assert/strict"
import { createRequire } from "node:module"
import path from "node:path"

const kinds = ["attention", "unsafe", "question", "approved", "error", "ended"]
const prefix = "const __REVIEWER_BUNDLED_SOUNDS__ = "

// This is the production value referenced by esbuild's __REVIEW_SOUNDS__ definition,
// not a second informational copy. A JSON-only banner survives bundling verbatim.
export const soundBanner = sounds => `${prefix}${JSON.stringify(sounds)};`

export const assertNoBundledSounds = bundle => assert.doesNotMatch(bundle, /__REVIEWER_BUNDLED_SOUNDS__/)

// Resolve Babel from the validation checkout, including for a separate policy checkout.
// Inspect bindings so a shadowed name or a decoy declaration cannot prove use.
function verifyConsumer(bundle) {
  const { parseSync, traverse, types: t } = createRequire(path.resolve("package.json"))("@babel/core")
  const ast = parseSync(bundle, { sourceType: "module", babelrc: false, configFile: false })
  traverse(ast, { Program(program) {
    const name = "__REVIEWER_BUNDLED_SOUNDS__"
    const banner = program.scope.getBinding(name)
    assert.ok(banner?.constant && banner.path.node.init.type === "ObjectExpression")
    assert.equal(banner.referencePaths.length, 2)
    const fallback = banner.referencePaths.find(ref => ref.key === "alternate")?.parentPath
    assert.ok(fallback?.isConditionalExpression() && fallback.parentPath.isVariableDeclarator())
    const { test, consequent } = fallback.node
    assert.ok(t.isBinaryExpression(test, { operator: "===" }) && t.isUnaryExpression(test.left, { operator: "typeof" })
      && t.isIdentifier(test.left.argument, { name }) && t.isStringLiteral(test.right, { value: "undefined" })
      && t.isObjectExpression(consequent) && !consequent.properties.length)
    const mapping = program.scope.getBinding(fallback.parentPath.node.id.name)
    assert.ok(mapping?.constant && mapping.path === fallback.parentPath)
    const audio = program.scope.getBinding("NotificationAudio")
    assert.ok(audio?.constant && t.isClassExpression(audio.path.node.init))
    const methods = audio.path.get("init.body.body")
    const constructor = methods.find(p => p.node.kind === "constructor")
    const param = constructor.get("params.2")
    assert.ok(param.isAssignmentPattern() && param.get("left").isIdentifier({ name: "sounds" }))
    assert.equal(mapping.referencePaths.length, 1)
    assert.equal(mapping.referencePaths[0].node, param.node.right, "The constructor must default to the inspected banner")
    assert.equal(audio.referencePaths.length, 1)
    const instance = audio.referencePaths[0].parentPath
    assert.ok(instance.isNewExpression() && instance.node.callee === audio.referencePaths[0].node
      && instance.node.arguments.length === 2 && instance.node.arguments.every(arg => !t.isSpreadElement(arg)))
    const fields = []
    audio.path.traverse({ MemberExpression(p) { if (p.matchesPattern("this.sounds")) fields.push(p) } })
    assert.equal(fields.length, 2)
    const assignment = fields[0].parentPath
    assert.ok(assignment.isAssignmentExpression({ operator: "=" }) && assignment.node.left === fields[0].node
      && assignment.get("right").isIdentifier({ name: "sounds" }) && assignment.parentPath.parentPath.node === constructor.node.body)
    const lookup = fields[1].parentPath
    assert.ok(lookup.isMemberExpression({ computed: true }) && lookup.node.object === fields[1].node
      && lookup.get("property.callee").isIdentifier({ name: "bundledSoundKind" })
      && lookup.get("property.arguments.0").isIdentifier({ name: "kind" }))
    assert.equal(lookup.getFunctionParent().node.key.name, "prepare")
    const sound = lookup.scope.getBinding("sound")
    assert.ok(sound?.constant && sound.path.node.init === lookup.node)
    const data = sound.referencePaths.find(ref => ref.parentPath.matchesPattern("sound.data"))?.parentPath
    const decode = data?.parentPath.parentPath
    assert.ok(data?.parentPath.get("callee").matchesPattern("Buffer.from") && data.key === 0
      && data.parentPath.get("arguments.1").isStringLiteral({ value: "base64" })
      && decode.get("callee").isIdentifier({ name: "normalizedSound" }) && decode.node.arguments[0] === data.parentPath.node
      && decode.get("arguments.1").matchesPattern("sound.format"), "Bundled bytes and format must reach the decoder")
    program.stop()
  } })
}

/** Inspect package bytes as data. Never import/evaluate the bundle to inspect its assets. */
export function verifyBundledSounds(bundle, expected) {
  assert.ok(bundle.startsWith(prefix), "Missing production sound mapping")
  const lines = bundle.split("\n").filter(line => line.startsWith(prefix))
  assert.equal(lines.length, 1, "Expected exactly one production sound mapping")
  assert.ok(lines[0].endsWith(";"), "Invalid production sound declaration")
  const text = lines[0].slice(prefix.length, -1)
  const sounds = JSON.parse(text)
  assert.equal(JSON.stringify(sounds), text, "Sound mapping must be canonical JSON without duplicate fields")
  assert.deepEqual(Object.keys(sounds).sort(), [...kinds].sort(), "Expected all six sound categories")
  assert.deepEqual(Object.keys(expected).sort(), [...kinds].sort(), "Expected all six original assets")
  for (const kind of kinds) {
    const sound = sounds[kind]
    assert.deepEqual(Object.keys(sound).sort(), ["data", "format"], `Invalid ${kind} sound fields`)
    assert.equal(sound.format, "mp3", `Invalid ${kind} sound format`)
    assert.equal(typeof sound.data, "string", `Missing ${kind} sound bytes`)
    const bytes = Buffer.from(sound.data, "base64")
    assert.equal(bytes.toString("base64"), sound.data, `Invalid ${kind} base64`)
    assert.ok(bytes.length > 0 && bytes.equals(expected[kind]), `Bundled ${kind} mapping differs from the supplied asset`)
  }
  verifyConsumer(bundle)
  return sounds
}
