import assert from "node:assert/strict"
import { test } from "node:test"
import { clipText, parseSteeringClaim, serializedBytes, type SteeringClaim } from "../src/steering-claim.js"

const text = (text: string) => ({ type: "text", text })
const tool = (id: string) => ({ type: "tool", id, name: "shell" })
const claim = (...chunks: string[]) => parseSteeringClaim([...chunks.map(text), tool("call")], chunks.length)
const first = "[R-7BF014] I narrowed the command."
const second = "[R-39AC02] I used the environment."
const a: SteeringClaim = { status: "present", refs: ["R-7BF014"], explanation: "I narrowed the command." }
const b: SteeringClaim = { status: "present", refs: ["R-39AC02"], explanation: "I used the environment." }
const missing = { status: "missing" }
const unavailable = { status: "unavailable" }

test("serialized bytes include JSON punctuation, escapes, surrogate handling and UTF-8", () => {
  for (const value of [null, true, 1, "", "\n\"\\\0", "字é😀", "\ud800", { nested: ["\udc00", "🙂", false] }]) {
    assert.equal(serializedBytes(value), Buffer.from(JSON.stringify(value)).length)
  }
})

test("clipText returns the longest code-point prefix for every budget including the quotes", () => {
  for (const value of ["", "a", "aé字😊z", "\"\\/\b\f\n\r\t\0\u000b\u001f", "\ud800x\udc00😀\u2028\ufeff"]) {
    const prefixes = [""]
    for (const point of value) prefixes.push(prefixes.at(-1)! + point)
    for (let bytes = 0; bytes <= Buffer.byteLength(JSON.stringify(value)) + 2; bytes++) {
      const longest = prefixes.findLast(prefix => Buffer.byteLength(JSON.stringify(prefix)) <= bytes)
      assert.equal(clipText(value, bytes), longest ?? "", `budget ${bytes} for ${JSON.stringify(value)}`)
    }
  }
  assert.equal(clipText("🌏" + "\0".repeat(2 ** 22), 11), "🌏")
})

test("a complete claim needs the last nonblank line, at column zero, with no reference lookup", () => {
  assert.deepEqual(claim("Earlier discussion\r\n", first, "\r\n \t\r\n"), a)
  assert.deepEqual(claim("[R-000000]   Héllo 🌏  "), { status: "present", refs: ["R-000000"], explanation: "Héllo 🌏" })
  assert.deepEqual(claim(first, "\nA later thought."), { status: "missing", explanation: "A later thought." })
  assert.deepEqual(claim("A correction without a label."), { status: "missing", explanation: "A correction without a label." })
  assert.deepEqual(claim(), missing)
  assert.deepEqual(claim("", " \r\n\t"), missing)
})

test("visible text parts join verbatim even when split inside the marker, CRLF or a surrogate pair", () => {
  const value = "Earlier\r\n[R-7BF014,R-39AC02] Checked 😊\r\n \t"
  for (let split = 0; split <= value.length; split++) {
    assert.deepEqual(claim(value.slice(0, split), "", value.slice(split)),
      { status: "present", refs: ["R-7BF014", "R-39AC02"], explanation: "Checked 😊" })
  }
  assert.deepEqual(claim("Earlier", first), missing, "a part break cannot turn an inline marker into a new line")
})

test("a call consumes adjacency regardless of permission order, repeated reads or later appends", () => {
  const content = [text(first), tool("x"), tool("unprompted"), text(second), tool("y")]
  assert.deepEqual(parseSteeringClaim(content, 4), b)
  assert.deepEqual(parseSteeringClaim(content, 2), missing)
  assert.deepEqual(parseSteeringClaim(content, 1), a)
  content.push(tool("z"), text("later output"))
  assert.deepEqual(parseSteeringClaim(content, 5), missing)
  assert.deepEqual(parseSteeringClaim(content, 1), a)
  assert.deepEqual(parseSteeringClaim(content, 4), b)
})

test("reasoning, unknown parts and tool calls interrupt adjacency even if they contain references", () => {
  for (const type of ["reasoning", "unknown", "tool"]) {
    const barrier = { type, text: second, state: { input: { command: first }, output: second } }
    assert.deepEqual(parseSteeringClaim([text(first), barrier, tool("current")], 2), missing)
    assert.deepEqual(parseSteeringClaim([text(first), barrier, text(second), tool("current")], 3), b)
  }
  const outer = { type: "tool", name: "execute", state: { input: { code: second } } }
  assert.deepEqual(parseSteeringClaim([outer], 0), missing)
  assert.deepEqual(parseSteeringClaim([text(first), outer], 1), a)
})

test("only visible text in the bound run is read, without executing accessors or proxies", () => {
  const fail = () => { throw Error("Unexpected property access") }
  const hidden = Object.defineProperty({ type: "reasoning" }, "text", { get: fail })
  const current = Object.defineProperty(tool("x"), "state", { get: fail })
  const hint = Object.defineProperty(text(first), "native", { get: fail })
  const proxy = new Proxy(text(second), { get: fail, getOwnPropertyDescriptor: fail })
  assert.deepEqual(parseSteeringClaim([proxy, hidden, hint, current, proxy], 3), a)
  const accessor = Object.defineProperty({ type: "text" }, "text", { get: fail })
  for (const part of [accessor, proxy, { type: "text", text: 1 }, null]) {
    assert.deepEqual(parseSteeringClaim([part, current], 1), unavailable)
  }
  const parts = Object.defineProperty([hint, current], "0", { get: fail })
  assert.deepEqual(parseSteeringClaim(parts, 1), unavailable)
  assert.deepEqual(parseSteeringClaim(new Proxy(parts, { get: fail }), 1), unavailable)
  for (const index of [-1, 0, 0.5, 2, NaN]) assert.deepEqual(parseSteeringClaim([hint, current], index), unavailable)
})

test("up to five distinct uppercase ASCII references retain their order and cannot be mutated", () => {
  const refs = ["R-FFFFFF", "R-123456", "R-A1B2C3", "R-000000", "R-012345"]
  const result = claim(`[${refs.join(",")}] Fixed both.`)
  assert.deepEqual(result, { status: "present", refs, explanation: "Fixed both." })
  assert.equal(Reflect.set(result, "status", "missing"), false)
  assert.equal(Reflect.set(result.refs!, "0", "R-ABCDEF"), false)
  assert.deepEqual(claim(`[${refs.join(",")},R-ABCDEF] Too many.`), unavailable)
})

test("only a syntactically complete list without an explanation is incomplete", () => {
  for (const suffix of ["", " ", "\t", "   \r\n  \n"]) {
    assert.deepEqual(claim(`[R-7BF014]${suffix}`), { status: "incomplete", refs: ["R-7BF014"] })
  }
  assert.deepEqual(claim("[R-7BF014,R-39AC02]"), { status: "incomplete", refs: ["R-7BF014", "R-39AC02"] })
  assert.deepEqual(claim("[R-7BF014]\nOn another line."), { status: "missing", explanation: "On another line." })
})

test("malformed markers, separators, duplicates and nested or competing hints invalidate the block", () => {
  for (const value of [
    "[r-7BF014] lowercase", "[R-7bf014] lowercase", "[R-7BF01] short", "[R-7BF0140] long",
    "[R-7BF01G] outside hex", "[R-７BF014] fullwidth", "[R-7BF014]no space", "[R-7BF014]\ttab",
    "[R-7BF014]\u00a0nonbreaking space", "[R-7BF014", "[R-7BF014,] empty", "[R-7BF014, R-39AC02] space",
    "[R-7BF014/R-39AC02] slash", "[R-7BF014,R-7BF014] twice", "[R-7BF014,R-39AC02,R-7BF014] again",
    "[[R-7BF014]] nested", "[R-7BF014,[R-39AC02]] nested", "[R-7BF014][R-39AC02] adjacent",
    `${first} ${second}`, `${first}\n\n${second}`, `${first}\n${first}`, `[R-7BF014]\n${second}`,
    `[R-123]\n${second}`, `Earlier\r${first}`, `${first}\u2028${second}`,
  ]) assert.deepEqual(claim(value), unavailable, value)
})

test("quoted, indented, inline and fenced references supply no hint", () => {
  for (const value of [`> ${first}`, ` ${first}`, `\t${first}`, `"${first}"`, `\`${first}\``, `See ${first}`,
    `\`\`\`text\n${first}\n\`\`\``, `   ~~~\n${first}\n~~~~  `]) assert.deepEqual(claim(value), missing, value)
  assert.deepEqual(claim(`> ${first}\n\`\`\`text\n${first}\n\`\`\`\n${second}`), b)
  assert.deepEqual(claim(`~~~~\n~~~\n${first}\n~~~~\n${second}`), b)
})

test("uncertain fence context cannot promote an apparent last marker", () => {
  for (const start of ["```", "~~~js", "````\n```", "~~~\n```", "```js\n``` trailing",
    "   ```\n`", "    ```", "> ```", "- ~~~", "```bad`label\n```", "comment ```"]) {
    assert.deepEqual(claim(start, "\r\n", first), unavailable, start)
  }
})

test("the entire adjacent block has an 8 KiB serialized limit including escaped text before the marker", () => {
  const tail = `é"\\\0\r\n${first}`
  const prefix = "x".repeat(8192 - serializedBytes(tail))
  assert.equal(serializedBytes(prefix + tail), 8192)
  assert.deepEqual(claim(prefix, tail), a)
  assert.deepEqual(claim("x", prefix, tail), unavailable)
  assert.deepEqual(claim("```" + "x".repeat(2 ** 22), "\n", first), unavailable)
  assert.deepEqual(claim(first, " ".repeat(8192)), unavailable)
  assert.deepEqual(parseSteeringClaim([text(prefix + tail), tool("x"), text(first), tool("y")], 3), a)
})

test("explanations fit 768 serialized bytes without splitting Unicode, with an explicit cut indicator", () => {
  const end = "é😀\"\\\0"
  const exact = "x".repeat(768 - serializedBytes(end)) + end
  assert.equal(serializedBytes(exact), 768)
  const refs = ["R-FFFFFF", "R-123456", "R-A1B2C3", "R-000000", "R-012345"]
  const start = `[${refs.join(",")}] `
  assert.deepEqual(claim(start, exact), { status: "present", refs, explanation: exact })
  const clipped = claim(start, exact, "more")
  assert.deepEqual(clipped, { status: "present", refs, explanation: exact, explanationOmitted: true })
  assert.ok(serializedBytes(clipped) <= 1024)
  const plain = "x".repeat(765)
  assert.deepEqual(claim(plain, "😊"), { status: "missing", explanation: plain, explanationOmitted: true })
})
