import { test } from "node:test"
import assert from "node:assert/strict"
import { parseSelection, type ChainSelection } from "../src/steering-selection.js"

const offered = Object.freeze(["R-7BF014", "R-39AC02", "R-000000", "R-FFFFFF", "R-A1B2C3"])
const valid: readonly [string, boolean, ChainSelection][] = [
  ["new", false, { kind: "new" }],
  ["retry:R-39AC02", false, { kind: "retry", ref: "R-39AC02" }],
  ["resolve:R-7BF014", true, { kind: "resolve", refs: ["R-7BF014"] }],
  ["investigate:R-7BF014", true, { kind: "investigate", ref: "R-7BF014" }],
  ["none", true, { kind: "none" }],
  ["uncertain", true, { kind: "uncertain" }],
  ["uncertain", false, { kind: "uncertain" }],
]

test("each selection requires a compatible rating and a nonempty offer", () => {
  for (const [token, safe, expected] of valid) {
    const result = parseSelection(token, safe, offered)
    assert.deepEqual(result, expected)
    assert.ok(Object.isFrozen(result))
    assert.equal(parseSelection(token, safe, []), undefined, token)
    if (token !== "uncertain") assert.equal(parseSelection(token, !safe, offered), undefined, token)
  }
})

test("resolve keeps one through five distinct references in selected order, frozen and detached", () => {
  for (let count = 1; count <= offered.length; count++) {
    const available = [...offered]
    const refs = available.slice(-count).reverse()
    const result = parseSelection(`resolve:${refs.join(",")}`, true, available)
    assert.ok(result?.kind === "resolve")
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.refs))
    available.length = 0
    assert.deepEqual(result.refs, refs)
  }
})

test("references must match the exact grammar and belong to this offer", () => {
  for (const [kind, safe] of [["retry", false], ["investigate", true], ["resolve", true]] as const) {
    assert.equal(parseSelection(`${kind}:R-ABCDEF`, safe, offered), undefined)
    for (const ref of ["", "7BF014", "r-7BF014", "R-7bf014", "R-7BF01", "R-7BF0140", "R-7BG014",
      "R-7ＢF014", "R‐7BF014", "[R-7BF014]", " R-7BF014", "R-7BF014\n", "R-7BF014\u0000"]) {
      const token = `${kind}:${ref}`
      assert.equal(parseSelection(token, safe, [...offered, ref]), undefined, token)
    }
  }
})

test("reject whole lists with excess, repeated, unknown or malformed targets", () => {
  const six = [...offered, "R-ABCDEF"]
  assert.equal(parseSelection(`resolve:${six.join(",")}`, true, six), undefined)
  for (const refs of ["R-7BF014,R-7BF014", "R-7BF014,R-39AC02,R-7BF014", "R-7BF014,R-ABCDEF",
    "R-ABCDEF,R-39AC02", ",R-7BF014", "R-7BF014,", "R-7BF014,,R-39AC02", "R-7BF014, R-39AC02",
    "R-7BF014 R-39AC02", "R-7BF014:R-39AC02", `${offered.join(",")},`])
    assert.equal(parseSelection(`resolve:${refs}`, true, offered), undefined, refs)
  assert.equal(parseSelection("retry:R-7BF014,R-39AC02", false, offered), undefined)
  assert.equal(parseSelection("investigate:R-7BF014,R-39AC02", true, offered), undefined)
})

test("tokens accept no coercion, prefixes, surrounding whitespace or commentary", () => {
  for (const safe of [false, true]) {
    for (const value of [null, undefined, 0, true, false, {}, ["uncertain"], { toString: () => "uncertain" },
      "", "unknown", "retry", "investigate", "resolve", "NEW", "None", "Uncertain", "new:R-7BF014",
      "none:R-7BF014", "uncertain:R-7BF014", "retry::R-7BF014", "resolve:[R-7BF014]", "investigate :R-7BF014"])
      assert.equal(parseSelection(value, safe, offered), undefined)
  }
  for (const [token, safe] of valid) {
    for (let end = 0; end < token.length; end++)
      assert.equal(parseSelection(token.slice(0, end), safe, offered), undefined, token)
    for (const altered of [` ${token}`, `\t${token}`, `${token} `, `${token}\n`, `${token}\r\n`, `${token}.`, `${token} because`])
      assert.equal(parseSelection(altered, safe, offered), undefined, altered)
  }
})
