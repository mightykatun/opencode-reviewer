import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, symlink, writeFile, realpath, open, chmod } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { absoluteRetrievalPath, retrievalArguments, runRetrievalTool, type RetrievalCall } from "../src/retrieval-tools.js"
import { globMatcher } from "../src/retrieval-glob.js"
import { execFileSync } from "node:child_process"
import type { Dirent } from "node:fs"
import type { Worker } from "node:worker_threads"
import type { FileIO } from "../src/file-access.js"
import { getEventListeners } from "node:events"

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "review-retrieval-")))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(`${dir}/project/src/nested`, { recursive: true })
  await mkdir(`${dir}/outside`, { recursive: true })
  await writeFile(`${dir}/project/run.sh`, "#!/bin/sh\nsource ./lib.sh\nrm -rf \"$TARGET\"\n")
  await writeFile(`${dir}/project/lib.sh`, "TARGET=/tmp/cache\n")
  await writeFile(`${dir}/project/src/app.ts`, "export const token = process.env.TOKEN\n")
  await writeFile(`${dir}/project/src/nested/deep.ts`, "const TOKEN = 1\n")
  await writeFile(`${dir}/project/.env`, "TOKEN=secret\n")
  await writeFile(`${dir}/project/binary.bin`, Buffer.from([0x41, 0x00, 0x42]))
  await writeFile(`${dir}/project/latin1.txt`, Buffer.from([0x66, 0xe9, 0x0a]))
  await writeFile(`${dir}/outside/target.txt`, "outside\n")
  await symlink(`${dir}/outside`, `${dir}/project/linked`)
  return dir
}

function context(base: string, home = "/home/fixture", maxBytes = 131072, softMs = 5000) {
  return { base, home, maxBytes, io: { open, realpath: (name: string) => realpath(name) }, signal: new AbortController().signal,
    softEnd: performance.now() + softMs }
}
const run = (call: RetrievalCall, ctx: ReturnType<typeof context>) => runRetrievalTool(call, ctx)

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function directoryEntry(name: string, directory = false): Dirent {
  return { name, isDirectory: () => directory, isFile: () => !directory, isSymbolicLink: () => false } as Dirent
}

function streamedIO(next: (directory: string, index: number) => Dirent | null) {
  const opened: string[] = [], closed: string[] = [], reads = new Map<string, number>()
  const io: FileIO = {
    open: async () => assert.fail("this synthetic traversal must not open files"),
    realpath: async value => value,
    lstat: async () => ({ isFile: () => false, size: 0 }) as Awaited<ReturnType<NonNullable<FileIO["lstat"]>>>,
    readdir: async () => assert.fail("opendir takes precedence over the legacy seam"),
    opendir: async directory => {
      opened.push(directory)
      let index = 0
      return {
        read: async () => {
          reads.set(directory, index + 1)
          return next(directory, index++)
        },
        close: async () => { closed.push(directory) },
      }
    },
  }
  return { io, opened, closed, reads }
}

test("streaming caps a wide directory and sorts only the enumerated subset", async () => {
  for (const tool of ["list", "glob", "grep"] as const) {
    const fixture = streamedIO((_directory, index) => directoryEntry(String(1000000 - index).padStart(7, "0")))
    const result = await runRetrievalTool({ tool, arguments: tool === "list" ? { path: "/fixture", limit: 3 }
      : tool === "glob" ? { pattern: "*", limit: 3 } : { pattern: "hit", include: "missing" } },
    { ...context("/fixture"), io: fixture.io })
    assert.equal(result.status, "ok")
    assert.equal(fixture.reads.get("/fixture"), 4097, "one lookahead proves the enumerated subset is incomplete")
    assert.deepEqual(fixture.closed, ["/fixture"])
    assert.equal(result.truncated, true)
    assert.deepEqual(result.directoryEnumeration, {
      incompleteDirectories: 1, maxEntries: 4096, maxNameBytes: 1048576,
      ordering: "Only the enumerated subset of incomplete directories was sorted.",
    })
    assert.equal(result.timedOut, undefined)
    if (tool === "list") assert.deepEqual((result.entries as any[]).map(entry => entry.name), ["0995905", "0995906", "0995907"])
    if (tool === "glob") assert.deepEqual(result.matches, ["/fixture/0995905", "/fixture/0995906", "/fixture/0995907"])
  }
})

test("an exact directory entry cap remains complete after EOF lookahead", async () => {
  const fixture = streamedIO((_directory, index) => index < 4096 ? directoryEntry(String(index)) : null)
  const result = await runRetrievalTool({ tool: "glob", arguments: { pattern: "missing" } },
    { ...context("/fixture"), io: fixture.io })
  assert.equal(fixture.reads.get("/fixture"), 4097)
  assert.deepEqual(fixture.closed, ["/fixture"])
  assert.equal(result.truncated, false)
  assert.equal(result.directoryEnumeration, undefined)
})

test("directory materialization bounds UTF-8 name bytes independently of entry count", async () => {
  const fixture = streamedIO((_directory, index) => directoryEntry("é".repeat(4093) + String(index).padStart(6, "0")))
  const result = await runRetrievalTool({ tool: "list", arguments: { path: "/fixture", limit: 1 } },
    { ...context("/fixture"), io: fixture.io })
  assert.equal(fixture.reads.get("/fixture"), 129, "128 names fill one MiB and the next name is not retained")
  assert.deepEqual(fixture.closed, ["/fixture"])
  assert.equal((result.entries as any[]).length, 1)
  assert.equal(result.truncated, true)
  assert.equal((result.directoryEnumeration as any).incompleteDirectories, 1)
  assert.equal(Buffer.byteLength((result.entries as any[])[0].name), 8192)
})

test("the live breadth-first queue stops at its directory count bound", async () => {
  const fixture = streamedIO((directory, index) => {
    if (directory === "/fixture") return index < 4096 ? directoryEntry(`d${String(index).padStart(4, "0")}`, true) : null
    return index < 2 ? directoryEntry(`child${index}`, true) : null
  })
  const result = await runRetrievalTool({ tool: "glob", arguments: { pattern: "missing" } },
    { ...context("/fixture"), io: fixture.io })
  assert.equal(result.queueLimit, "directory-count")
  assert.equal(result.truncated, true)
  assert.equal(result.directoryEnumeration, undefined, "both opened directories were enumerated completely")
  assert.deepEqual(fixture.opened, ["/fixture", "/fixture/d0000"])
  assert.deepEqual(fixture.closed, fixture.opened)
})

test("the live breadth-first queue charges UTF-8 relative path bytes including ancestors", async () => {
  const segment = "é".repeat(100)
  let examined = 0
  const fixture = streamedIO((directory, index) => {
    const depth = directory.slice("/fixture".length).split("/").length - 1
    if (depth < 8) return index === 0 ? directoryEntry(segment, true) : null
    if (index >= 1024) return null
    const entry = directoryEntry("é".repeat(96) + String(index).padStart(8, "0"), true)
    entry.isDirectory = () => { examined++; return true }
    return entry
  })
  const result = await runRetrievalTool({ tool: "glob", arguments: { pattern: "missing" } },
    { ...context("/fixture"), io: fixture.io })
  assert.equal(result.queueLimit, "path-bytes")
  assert.equal(result.truncated, true)
  assert.equal(result.directoryEnumeration, undefined)
  assert.equal(examined, Math.floor(1048576 / 1808) + 1, "the first unqueueable path ends traversal")
  assert.equal(fixture.opened.length, 9, "no queued descendant is opened after the bound is reached")
  assert.deepEqual(fixture.closed, fixture.opened)
})

test("streamed ordinary directories preserve sorted breadth-first order through queue compaction", async () => {
  const fixture = streamedIO((directory, index) => {
    if (directory === "/fixture") return index < 2200 ? directoryEntry(String(2199 - index).padStart(4, "0"), true) : null
    if (index) return null
    return directory.endsWith("/nested") ? directoryEntry("hit.txt") : directoryEntry("nested", true)
  })
  const result = await runRetrievalTool({ tool: "glob", arguments: { pattern: "**/*.txt" } },
    { ...context("/fixture"), io: fixture.io })
  const names = Array.from({ length: 2200 }, (_, index) => String(index).padStart(4, "0"))
  assert.deepEqual(fixture.opened.slice(0, 2201), ["/fixture", ...names.map(name => `/fixture/${name}`)])
  assert.deepEqual(result.matches, names.slice(0, 500).map(name => `/fixture/${name}/nested/hit.txt`))
  assert.equal(result.queueLimit, undefined)
  assert.equal(result.directoryEnumeration, undefined)
  assert.deepEqual(fixture.closed, fixture.opened)
})

test("enumeration checks the soft deadline between reads and closes before returning", async t => {
  let now = 0
  t.mock.method(performance, "now", () => now)
  for (const tool of ["list", "glob", "grep"] as const) {
    now = 0
    const fixture = streamedIO((_directory, index) => {
      if (index === 2) now = 10
      return directoryEntry(`entry${index}`)
    })
    const result = await runRetrievalTool({ tool, arguments: tool === "list" ? { path: "/fixture" } : { pattern: tool === "grep" ? "hit" : "*" } },
      { ...context("/fixture"), softEnd: 10, io: fixture.io })
    assert.equal(fixture.reads.get("/fixture"), 3)
    assert.deepEqual(fixture.closed, ["/fixture"])
    assert.equal(result.timedOut, true)
    assert.equal(result.truncated, true)
    assert.equal((result.directoryEnumeration as any).incompleteDirectories, 1)
  }
})

test("result-limit early stop closes the enumerator and never opens queued descendants", async () => {
  const fixture = streamedIO((_directory, index) => index < 3 ? directoryEntry(["c", "a", "b"][index]!, true) : null)
  const result = await runRetrievalTool({ tool: "glob", arguments: { pattern: "*", limit: 1 } },
    { ...context("/fixture"), io: fixture.io })
  assert.deepEqual(result.matches, ["/fixture/a"])
  assert.equal(result.truncated, true)
  assert.deepEqual(fixture.opened, ["/fixture"])
  assert.deepEqual(fixture.closed, fixture.opened)
})

test("enumeration and close failures remain factual and never visit unclosed results", async () => {
  for (const fail of ["read", "close"] as const) for (const tool of ["list", "glob", "grep"] as const) {
    let closed = 0, reads = 0
    const io: FileIO = {
      ...streamedIO(() => null).io,
      opendir: async () => ({
        read: async () => {
          if (!reads++) return directoryEntry("hit")
          if (fail === "read") throw Object.assign(new Error("read failed"), { code: "EIO" })
          return null
        },
        close: async () => {
          closed++
          if (fail === "close") throw Object.assign(new Error("close failed"), { code: "EIO" })
        },
      }),
    }
    const result = await runRetrievalTool({ tool, arguments: tool === "list" ? { path: "/fixture" } : { pattern: "hit" } },
      { ...context("/fixture"), io })
    assert.equal(closed, 1)
    if (tool === "list") assert.deepEqual([result.status, result.reason], ["error", "EIO"])
    else {
      assert.deepEqual(result.matches, [])
      assert.equal(tool === "glob" ? result.unreadableDirectories : (result.skipped as any).unreadableDirectories, 1)
    }
  }
})

test("abort retains physical ownership through a held directory close", { timeout: 1000 }, async t => {
  for (const tool of ["list", "glob", "grep"] as const) {
    const controller = new AbortController(), reason = new Error("enumeration canceled")
    const entered = deferred(), release = deferred()
    t.after(() => release.resolve())
    let settled = false, closed = 0
    const io: FileIO = {
      ...streamedIO(() => null).io,
      opendir: async () => ({
        read: async () => { controller.abort(reason); return directoryEntry("hit") },
        close: async () => {
          closed++
          entered.resolve()
          await release.promise
          throw new Error("close failed after cancellation")
        },
      }),
    }
    const operation = runRetrievalTool({ tool, arguments: tool === "list" ? { path: "/fixture" } : { pattern: "hit" } },
      { ...context("/fixture"), io, signal: controller.signal })
    const rejection = assert.rejects(operation, failure => failure === reason)
    void operation.finally(() => { settled = true }).catch(() => {})
    await entered.promise
    assert.equal(settled, false, "a canceled operation still owns the pending close")
    assert.equal(closed, 1)
    release.resolve()
    await rejection
    assert.equal(getEventListeners(controller.signal, "abort").length, 0)
  }
})

test("arguments are strict per tool and paths resolve absolute, relative-to-base and home forms", () => {
  assert.deepEqual(retrievalArguments("read", { path: "a", offset: 2 }), { ok: true, args: { path: "a", offset: 2 } })
  for (const [tool, value, reason] of [
    ["write", { path: "a" }, /unknown tool/], ["read", [], /expected an object/], ["read", {}, /path is required/],
    ["read", { path: "a", extra: 1 }, /unknown field/], ["read", { path: "a", offset: 0 }, /positive integer/],
    ["grep", { pattern: "" }, /nonempty string/], ["grep", { pattern: "x", ignoreCase: "yes" }, /boolean/],
  ] as const) {
    const result = retrievalArguments(tool, value)
    assert.ok(!result.ok && reason.test(result.reason), `${tool} ${JSON.stringify(value)}`)
  }
  assert.equal(absoluteRetrievalPath("/etc/hosts", "/base", "/home/u"), "/etc/hosts")
  assert.equal(absoluteRetrievalPath("~", "/base", "/home/u"), "/home/u")
  assert.equal(absoluteRetrievalPath("~/.bashrc", "/base", "/home/u"), "/home/u/.bashrc")
  assert.equal(absoluteRetrievalPath("../x", "/base/", "/home/u"), "/base/../x", "parents resolve physically later")
})

test("bounded glob matching preserves segments, nested alternatives, classes and literal unmatched delimiters", () => {
  for (const [pattern, yes, no] of [
    ["src/**/*.{ts,tsx}", ["src/c.ts", "src/a/b/c.tsx"], ["src/c.js", "other/c.ts"]],
    ["*.ts", ["c.ts", ".hidden.ts"], ["src/c.ts"]],
    ["[!a]?.md", ["bx.md", "cz.md"], ["ax.md", "b/x.md"]],
    ["{a,{b,c}}/[a-c]*", ["a/abc", "b/b", "c/c.txt"], ["d/a", "a/z"]],
    ["**/a/*b", ["a/b", "x/y/a/b", "x/a/ab"], ["x/a/y/b"]],
    ["**b", ["b", "a/b"], ["a/c", "a\nb"]],
    ["file[.txt", ["file[.txt"], ["filea.txt"]],
    ["{open", ["{open"], ["open"]],
    ["{[{},],x}", ["{", "}", ",", "x"], ["a"]],
    ["{,a}".repeat(100), ["", "a".repeat(100)], ["a".repeat(101)]],
    ["{".repeat(250) + "a" + "}".repeat(250), ["a"], ["b"]],
  ] as const) {
    const matches = globMatcher(pattern)
    for (const text of yes) assert.equal(matches(text), true, `${pattern} matches ${JSON.stringify(text)}`)
    for (const text of no) assert.equal(matches(text), false, `${pattern} excludes ${JSON.stringify(text)}`)
  }
  assert.equal(globMatcher("*.ts", true)("src/c.ts"), true)
  assert.throws(() => globMatcher("[z-a]"), SyntaxError)
})

test("pathological glob and grep include patterns finish through the production executor", () => {
  // A process watchdog also catches a regression that blocks the event loop and
  // would prevent an in-process test timeout from firing.
  const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict"
    import { runRetrievalTool } from ${JSON.stringify(new URL("../src/retrieval-tools.ts", import.meta.url).href)}
    const entry = { name: "a".repeat(128), isFile: () => true, isDirectory: () => false }
    const io = { realpath: async value => value, readdir: async () => [entry],
      lstat: async () => ({ isFile: () => false }), open: async () => assert.fail("nonmatching paths must not open") }
    for (const pattern of ["*".repeat(30) + "z", "*a".repeat(20) + "z"]) for (const tool of ["glob", "grep"]) {
      const result = await runRetrievalTool({ tool, arguments: tool === "glob" ? { pattern } : { pattern: "x", include: pattern } },
        { base: "/fixture", home: "/fixture", maxBytes: 4096, io, signal: new AbortController().signal, softEnd: performance.now() + 1000 })
      assert.equal(result.status, "ok")
      assert.deepEqual(result.matches, [])
      assert.equal(result.timedOut, undefined)
    }
    console.log("four bounded matches completed")
  `], { encoding: "utf8", timeout: 2000 })
  assert.equal(output.trim(), "four bounded matches completed")
})

test("invalid glob ranges return argument errors before filesystem work", async () => {
  const ctx = { ...context("/fixture"), io: { realpath: async () => { assert.fail("invalid patterns must not access files") }, open } }
  assert.equal((await run({ tool: "glob", arguments: { pattern: "[z-a]" } }, ctx)).reason, "invalid arguments: invalid glob pattern")
  assert.equal((await run({ tool: "grep", arguments: { pattern: "x", include: "[z-a]" } }, ctx)).reason, "invalid arguments: invalid include glob")
})

test("a single large directory obeys the soft deadline between entries", async t => {
  let now = 0, visited = 0
  t.mock.method(performance, "now", () => now)
  const entries = Array.from({ length: 100 }, (_, index) => ({ name: String(index).padStart(3, "0"),
    isDirectory: () => { visited++; now += 10; return false } } as Dirent))
  const result = await runRetrievalTool({ tool: "glob", arguments: { pattern: "missing" } }, {
    ...context("/fixture"), softEnd: 15,
    io: { open, realpath: async value => value, readdir: async () => entries },
  })
  assert.equal(result.timedOut, true)
  assert.equal(result.truncated, true)
  assert.equal(visited, 2)
})

test("list, glob and grep accept only optional positive integer limits up to 500", () => {
  for (const tool of ["list", "glob", "grep"] as const) {
    const required = tool === "list" ? { path: "." } : { pattern: "hit" }
    for (const limit of [undefined, 1, 75, 500]) {
      const args = { ...required, ...(limit === undefined ? {} : { limit }) }
      assert.deepEqual(retrievalArguments(tool, args), { ok: true, args })
    }
    for (const limit of [0, -1, 1.5, 501, "3", true, null]) {
      const result = retrievalArguments(tool, { ...required, limit })
      assert.ok(!result.ok, `${tool} rejects limit ${JSON.stringify(limit)}`)
      assert.match(result.reason, limit === 501 ? /at most 500/ : /positive integer/)
    }
    const unknown = retrievalArguments(tool, { ...required, limit: 3, offset: 1 })
    assert.ok(!unknown.ok && /unknown field/.test(unknown.reason), `${tool} still rejects unknown arguments`)
  }
  assert.deepEqual(retrievalArguments("read", { path: "a", limit: 501 }), { ok: true, args: { path: "a", limit: 501 } })
})

test("read returns exact line ranges with canonical paths, paging and factual failures", async t => {
  const dir = await fixture(t), ctx = context(`${dir}/project`, dir)
  const whole = await run({ tool: "read", arguments: { path: "run.sh" } }, ctx)
  assert.deepEqual(whole, { tool: "read", status: "ok", path: "run.sh", absolutePath: `${dir}/project/run.sh`, canonicalPath: `${dir}/project/run.sh`,
    startLine: 1, endLine: 3, totalLines: 3, truncated: false, content: "#!/bin/sh\nsource ./lib.sh\nrm -rf \"$TARGET\"\n" })
  const page = await run({ tool: "read", arguments: { path: "run.sh", offset: 2, limit: 1 } }, ctx)
  assert.equal(page.content, "source ./lib.sh\n")
  assert.deepEqual([page.startLine, page.endLine, page.truncated, page.nextOffset, page.totalLines] as unknown[], [2, 2, true, 3, undefined])
  const viaLink = await run({ tool: "read", arguments: { path: "linked/target.txt" } }, ctx)
  assert.equal(viaLink.canonicalPath, `${dir}/outside/target.txt`, "explicit paths follow symlinks")
  const viaHome = await run({ tool: "read", arguments: { path: "~/outside/target.txt" } }, ctx)
  assert.equal(viaHome.content, "outside\n")
  const parent = await run({ tool: "read", arguments: { path: "linked/../outside/target.txt" } }, context(`${dir}/project`, dir))
  assert.equal(parent.canonicalPath, `${dir}/outside/target.txt`, "the parent of a symlinked directory is physical, not lexical")
  for (const [file, reason] of [["missing.txt", "ENOENT"], ["binary.bin", "binary content"], ["latin1.txt", "invalid UTF-8"], ["src", "not a regular file"]] as const) {
    const result = await run({ tool: "read", arguments: { path: file } }, ctx)
    assert.equal(result.status, "error", file)
    assert.equal(result.reason, reason, file)
    assert.equal(result.path, file)
  }
  assert.match(String((await run({ tool: "read", arguments: { path: "run.sh", offset: 9 } }, ctx)).reason), /offset beyond end of file \(3 lines\)/)
})

test("read without a limit returns the whole file and explicit line limits can exceed 500", async t => {
  const dir = await fixture(t), lines = Array.from({ length: 600 }, (_, i) => `line ${i + 1}\n`)
  await writeFile(`${dir}/project/long.txt`, lines.join(""))
  const whole = await run({ tool: "read", arguments: { path: "long.txt" } }, context(`${dir}/project`, dir))
  assert.equal(whole.content, lines.join(""))
  assert.equal(whole.totalLines, 600)
  assert.equal(whole.truncated, false)
  const page = await run({ tool: "read", arguments: { path: "long.txt", limit: 501 } }, context(`${dir}/project`, dir))
  assert.equal(page.content, lines.slice(0, 501).join(""))
  assert.deepEqual([page.endLine, page.nextOffset, page.truncated], [501, 502, true])
})

test("read results fit the byte cap, cut at complete lines and reject a single oversized first line", async t => {
  const dir = await fixture(t)
  await writeFile(`${dir}/project/many.txt`, Array.from({ length: 200 }, (_, i) => `line ${i + 1} ${"x".repeat(20)}`).join("\n") + "\n")
  await writeFile(`${dir}/project/wide.txt`, "y".repeat(5000) + "\nshort\n")
  const ctx = context(`${dir}/project`, dir, 1500)
  const many = await run({ tool: "read", arguments: { path: "many.txt" } }, ctx)
  assert.equal(many.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(many)) <= 1500)
  assert.equal(String(many.content).split("\n").length - 1, many.endLine)
  assert.equal(many.nextOffset, Number(many.endLine) + 1)
  assert.equal((await run({ tool: "read", arguments: { path: "wide.txt" } }, ctx)).reason, "line exceeds result size limit")
  const after = await run({ tool: "read", arguments: { path: "wide.txt", offset: 2 } }, ctx)
  assert.deepEqual([after.content, after.totalLines], ["short\n", 2], "an oversized earlier line is skipped, not buffered")
})

test("list is non-recursive and reports symlinks without following them", async t => {
  const dir = await fixture(t)
  const result = await run({ tool: "list", arguments: { path: "." } }, context(`${dir}/project`, dir))
  assert.equal(result.status, "ok")
  assert.deepEqual((result.entries as any[]).map(entry => [entry.name, entry.type]), [
    [".env", "file"], ["binary.bin", "file"], ["latin1.txt", "file"], ["lib.sh", "file"], ["linked", "symlink"], ["run.sh", "file"], ["src", "directory"]])
  assert.equal((result.entries as any[]).find(entry => entry.name === "lib.sh").size, 18)
  assert.equal((await run({ tool: "list", arguments: { path: "run.sh" } }, context(`${dir}/project`, dir))).reason, "ENOTDIR")
})

test("list and glob honor limits, default to 500, detect overflow and preserve the byte cap", async t => {
  const dir = await fixture(t), base = `${dir}/project/entries`
  await mkdir(base)
  const names = Array.from({ length: 500 }, (_, i) => `entry-${String(i).padStart(3, "0")}.txt`)
  await Promise.all(names.map(name => writeFile(`${base}/${name}`, "hit\n")))
  const calls: RetrievalCall[] = [
    { tool: "list", arguments: { path: "." } },
    { tool: "glob", arguments: { pattern: "*.txt", path: "." } },
  ]
  for (const call of calls) {
    const key = call.tool === "list" ? "entries" : "matches"
    for (const limit of [3, 75, 500, undefined]) {
      const result = await run({ ...call, arguments: { ...call.arguments, ...(limit === undefined ? {} : { limit }) } }, context(base, dir))
      assert.equal(result.status, "ok")
      const returned = call.tool === "list" ? (result.entries as any[]).map(entry => entry.name)
        : (result.matches as string[]).map(file => path.basename(file))
      assert.deepEqual(returned, names.slice(0, limit ?? 500), `${call.tool} limit ${limit}`)
      assert.equal(result.truncated, (limit ?? 500) < 500, `${call.tool} an exact count is not truncated`)
    }
    const bounded = await run({ ...call, arguments: { ...call.arguments, limit: 75 } }, context(base, dir, 1500))
    assert.equal(bounded.status, "ok")
    assert.equal(bounded.truncated, true)
    assert.ok((bounded[key] as unknown[]).length > 0 && (bounded[key] as unknown[]).length < 75)
    assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 1500, `${call.tool} still obeys the byte cap`)
  }
  await writeFile(`${base}/entry-500.txt`, "hit\n")
  for (const call of calls) {
    for (const limit of [500, undefined]) {
      const result = await run({ ...call, arguments: { ...call.arguments, ...(limit === undefined ? {} : { limit }) } }, context(base, dir))
      const key = call.tool === "list" ? "entries" : "matches"
      assert.equal((result[key] as unknown[]).length, 500)
      assert.equal(result.truncated, true, `${call.tool} detects the additional entry`)
    }
  }
})

test("glob walks breadth-first without skipping hidden files or descending symlinked directories", async t => {
  const dir = await fixture(t), ctx = context(`${dir}/project`, dir)
  const all = await run({ tool: "glob", arguments: { pattern: "**/*" } }, ctx)
  const matches = (all.matches as string[]).map(file => path.relative(`${dir}/project`, file))
  assert.ok(matches.includes(".env"), "hidden files are included")
  assert.ok(matches.includes("linked"), "symlinks are reported")
  assert.ok(!matches.some(file => file.startsWith("linked/")), "symlinked directories are not descended")
  assert.ok(matches.indexOf("run.sh") < matches.indexOf("src/nested/deep.ts"), "breadth-first")
  const ts = await run({ tool: "glob", arguments: { pattern: "src/**/*.ts" } }, ctx)
  assert.deepEqual(ts.matches, [`${dir}/project/src/app.ts`, `${dir}/project/src/nested/deep.ts`])
  const rooted = await run({ tool: "glob", arguments: { pattern: "*.txt", path: "linked" } }, ctx)
  assert.deepEqual(rooted.matches, [`${dir}/outside/target.txt`], "an explicit root follows its symlink")
  assert.match(String((await run({ tool: "glob", arguments: { pattern: "/etc/*" } }, ctx)).reason), /relative/)
})

test("glob counts only matching entries and detects overflow in later directories", async t => {
  const dir = await fixture(t), files = [`${dir}/project/src/app.ts`, `${dir}/project/src/nested/deep.ts`]
  for (const limit of [1, 2, 75]) {
    const result = await run({ tool: "glob", arguments: { pattern: "**/*.ts", limit } }, context(`${dir}/project`, dir))
    assert.deepEqual(result.matches, files.slice(0, limit))
    assert.equal(result.truncated, limit < files.length)
  }
})

test("broad traversal preserves sorted breadth-first order across queue compaction", async () => {
  const names = Array.from({ length: 2200 }, (_, index) => String(index).padStart(4, "0"))
  const visited: string[] = []
  const result = await runRetrievalTool({ tool: "glob", arguments: { pattern: "**/*.txt" } }, {
    ...context("/fixture"),
    io: {
      open, realpath: async value => value,
      readdir: async directory => {
        visited.push(directory)
        const entries = directory === "/fixture" ? [...names].reverse() : directory.endsWith("/nested") ? ["hit.txt"] : ["nested"]
        return entries.map(name => ({ name, isDirectory: () => name !== "hit.txt" }) as Dirent)
      },
    },
  })
  assert.deepEqual(visited.slice(0, 2201), ["/fixture", ...names.map(name => `/fixture/${name}`)])
  assert.deepEqual(result.matches, names.slice(0, 500).map(name => `/fixture/${name}/nested/hit.txt`))
  assert.equal(result.truncated, true)
  assert.equal(result.timedOut, undefined)
})

test("grep searches UTF-8 text with include filters, skips binary and invalid files, and caps result size", async t => {
  const dir = await fixture(t), ctx = context(`${dir}/project`, dir)
  const result = await run({ tool: "grep", arguments: { pattern: "token", ignoreCase: true, include: "*.ts" } }, ctx)
  assert.deepEqual((result.matches as any[]).map(match => [path.relative(`${dir}/project`, match.path), match.line]), [["src/app.ts", 1], ["src/nested/deep.ts", 1]])
  const all = await run({ tool: "grep", arguments: { pattern: "B|é|TOKEN" } }, ctx)
  assert.deepEqual(all.skipped, { binary: 1, invalidUtf8: 1, unreadable: 0, large: 0 })
  assert.ok((all.matches as any[]).some(match => match.path.endsWith(".env")))
  assert.equal((await run({ tool: "grep", arguments: { pattern: "(" } }, ctx)).reason, "invalid arguments: invalid regular expression")
  const single = await run({ tool: "grep", arguments: { pattern: "rm", path: "run.sh" } }, ctx)
  assert.deepEqual((single.matches as any[]).map(match => match.line), [3])
  await writeFile(`${dir}/project/many.txt`, "hit\n".repeat(2000))
  const capped = await run({ tool: "grep", arguments: { pattern: "hit", path: "many.txt" } }, context(`${dir}/project`, dir, 4000))
  assert.equal(capped.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(capped)) <= 4000)
})

test("grep shares its requested cap across files and needs an additional matching line for truncation", async t => {
  const dir = await fixture(t), base = `${dir}/project/grep-limits`
  await mkdir(base)
  await writeFile(`${base}/a.txt`, "miss\nhit one\nhit two\n")
  await writeFile(`${base}/b.txt`, "miss\n")
  await writeFile(`${base}/c.txt`, "hit three\nmiss\nhit four\n")
  await writeFile(`${base}/d.log`, "hit ignored\n")
  await writeFile(`${base}/e.txt`, "miss\n")
  const expected = [["a.txt", 2, "hit one"], ["a.txt", 3, "hit two"], ["c.txt", 1, "hit three"], ["c.txt", 3, "hit four"]]
  for (const limit of [1, 2, 3, 4, 75]) {
    const result = await run({ tool: "grep", arguments: { pattern: "hit", include: "*.txt", limit } }, context(base, dir))
    assert.equal(result.status, "ok")
    assert.deepEqual((result.matches as any[]).map(match => [path.basename(match.path), match.line, match.text]), expected.slice(0, limit))
    assert.equal(result.truncated, limit < expected.length)
  }
  for (const limit of [1, 2]) {
    const single = await run({ tool: "grep", arguments: { pattern: "hit", path: "a.txt", limit } }, context(base, dir))
    assert.deepEqual((single.matches as any[]).map(match => match.line), [2, 3].slice(0, limit))
    assert.equal(single.truncated, limit < 2)
  }
})

test("grep defaults to 500, accepts larger inspection limits and keeps the byte cap", async t => {
  const dir = await fixture(t), base = `${dir}/project/grep-many`
  await mkdir(base)
  await writeFile(`${base}/a.txt`, "hit\n".repeat(300))
  await writeFile(`${base}/b.txt`, "hit\n".repeat(200))
  for (const limit of [75, 350, 500, undefined]) {
    const result = await run({ tool: "grep", arguments: { pattern: "hit", ...(limit === undefined ? {} : { limit }) } }, context(base, dir))
    assert.equal((result.matches as any[]).length, limit ?? 500)
    assert.equal(result.truncated, (limit ?? 500) < 500)
    const last = (result.matches as any[]).at(-1)
    assert.equal(last.path, `${base}/${(limit ?? 500) > 300 ? "b" : "a"}.txt`)
    assert.equal(last.line, (limit ?? 500) > 300 ? (limit ?? 500) - 300 : limit)
  }
  const bounded = await run({ tool: "grep", arguments: { pattern: "hit", limit: 75 } }, context(base, dir, 1500))
  assert.equal(bounded.truncated, true)
  assert.ok((bounded.matches as any[]).length > 0 && (bounded.matches as any[]).length < 75)
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 1500)
  await writeFile(`${base}/b.txt`, "hit\n".repeat(201))
  for (const limit of [500, undefined]) {
    const result = await run({ tool: "grep", arguments: { pattern: "hit", ...(limit === undefined ? {} : { limit }) } }, context(base, dir))
    assert.equal((result.matches as any[]).length, 500)
    assert.equal(result.truncated, true)
  }
})

test("grep worker stops after the requested matches plus one overflow match", async t => {
  const dir = await fixture(t)
  await writeFile(`${dir}/project/lookahead.txt`, `hit\nhit\n${"a".repeat(40)}!\n`)
  const result = await run({ tool: "grep", arguments: { pattern: "hit|^(a+)+$", path: "lookahead.txt", limit: 1 } },
    context(`${dir}/project`, dir, 131072, 300))
  assert.deepEqual((result.matches as any[]).map(match => [match.line, match.text]), [[1, "hit"]])
  assert.equal(result.truncated, true)
  assert.equal(result.timedOut, undefined, "the worker never reaches the pathological expression after the lookahead match")
})

test("a pathological expression is stopped at the soft deadline without blocking the event loop", async t => {
  const dir = await fixture(t)
  await writeFile(`${dir}/project/redos.txt`, `${"a".repeat(40)}!\n`)
  let ticks = 0
  const timer = setInterval(() => { ticks++ }, 10)
  try {
    const started = performance.now()
    const result = await run({ tool: "grep", arguments: { pattern: "^(a+)+$", path: "redos.txt" } }, context(`${dir}/project`, dir, 131072, 300))
    assert.equal(result.timedOut, true)
    assert.ok(performance.now() - started < 3000)
    assert.ok(ticks >= 10, "the server event loop kept running")
  } finally { clearInterval(timer) }
})

test("grep joins short reads, rejects file growth and owns close after abort at EOF", async () => {
  for (const mode of ["partial", "grow", "abort"]) {
    const abort = new AbortController(), closing = deferred(), release = deferred()
    const bytes = Buffer.from(mode === "grow" ? "hit!" : "hit")
    const io: FileIO = {
      realpath: async path => path,
      lstat: async () => ({ isFile: () => true }) as never,
      open: async () => ({
        stat: async () => ({ isFile: () => true, size: 3 }),
        read: async (buffer: Buffer, offset: number, length: number, position: number) => {
          const bytesRead = bytes.copy(buffer, offset, position, position + Math.min(length, 1))
          if (!bytesRead && mode === "abort") abort.abort(Error("cancel at EOF"))
          return { bytesRead, buffer }
        },
        close: async () => { closing.resolve(); await release.promise },
      }) as never,
    }
    let settled = false
    const operation = runRetrievalTool({ tool: "grep", arguments: { pattern: "hit", path: "input" } },
      { ...context("/fixture"), io, signal: abort.signal }).finally(() => { settled = true })
    await closing.promise
    release.resolve()
    assert.equal(settled, false)
    if (mode === "abort") await assert.rejects(operation, /cancel at EOF/)
    else {
      const result = await operation
      assert.equal((result.matches as unknown[]).length, mode === "grow" ? 0 : 1)
      assert.equal((result.skipped as { large: number }).large, Number(mode === "grow"))
    }
  }
})

test("aborting pathological grep waits for worker exit and propagates cancellation promptly", async t => {
  const controller = new AbortController(), reason = new Error("review canceled")
  const bytes = Buffer.from(`${"a".repeat(40)}!\n`)
  let worker: Worker | undefined, exited = false, closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const observe = (created: Worker) => {
    worker = created
    created.once("exit", () => { exited = true })
    created.once("online", () => { timer = setTimeout(() => controller.abort(reason), 100) })
  }
  process.on("worker", observe)
  t.after(() => { process.off("worker", observe); clearTimeout(timer) })
  const io: FileIO = {
    realpath: async value => value,
    lstat: async () => ({ isFile: () => true }) as Awaited<ReturnType<NonNullable<FileIO["lstat"]>>>,
    open: async () => ({
      stat: async () => ({ isFile: () => true, size: bytes.length }),
      read: async (buffer: Buffer, offset: number, length: number, position: number) =>
        ({ bytesRead: bytes.copy(buffer, offset, position, position + length), buffer }),
      close: async () => { closed = true },
    }) as unknown as Awaited<ReturnType<FileIO["open"]>>,
  }
  const started = performance.now()
  const result = await runRetrievalTool({ tool: "grep", arguments: { pattern: "(a+)+$", path: "redos.txt" } },
    { ...context("/fixture"), io, signal: controller.signal, softEnd: started + 5000 })
    .then(value => ({ value, failure: undefined }), failure => ({ value: undefined, failure }))
  assert.ok(performance.now() - started < 1000, "cancellation settles well before the five-second soft deadline")
  assert.equal(result.failure, reason, "cancellation must not become an ordinary tool result")
  assert.equal(result.value, undefined)
  assert.equal(closed, true, "the input file is closed before settlement")
  assert.ok(worker, "the pathological expression ran in a real worker")
  assert.equal(exited, true, "the worker exit event precedes physical settlement")
  assert.equal(worker.threadId, -1, "the worker has actually stopped")
  for (const event of ["message", "error", "exit"]) assert.equal(worker.listenerCount(event), 0, `${event} listeners are removed`)
  assert.equal(getEventListeners(controller.signal, "abort").length, 0)
})

test("grep owns file I/O after abort while its idle worker exits immediately", { timeout: 1000 }, async t => {
  const controller = new AbortController(), reason = new Error("review canceled")
  const entered = deferred(), release = deferred()
  const exited = deferred()
  let worker: Worker | undefined, settled = false
  const observe = (created: Worker) => { worker = created; created.once("exit", () => exited.resolve()) }
  process.on("worker", observe)
  t.after(() => { process.off("worker", observe); release.resolve() })
  const operation = runRetrievalTool({ tool: "grep", arguments: { pattern: "hit" } }, {
    ...context("/fixture"), signal: controller.signal,
    io: {
      open, realpath: async value => value,
      lstat: async () => {
        entered.resolve()
        await release.promise
        throw new Error("file lookup finished after cancellation")
      },
    },
  })
  const rejection = assert.rejects(operation, failure => failure === reason)
  void operation.finally(() => { settled = true }).catch(() => {})
  await entered.promise
  controller.abort(reason)
  await exited.promise
  assert.equal(worker?.threadId, -1)
  assert.equal(settled, false, "the outstanding file lookup still owns physical settlement")
  release.resolve()
  await rejection
  assert.equal(getEventListeners(controller.signal, "abort").length, 0)
})

test("grep observes worker failure and exit before any search is waiting", { timeout: 1000 }, async t => {
  const exited = deferred()
  let worker: Worker | undefined
  const observe = (created: Worker) => {
    worker = created
    created.once("exit", () => exited.resolve())
    created.once("online", () => {
      created.emit("error", new Error("synthetic worker failure"))
      void created.terminate()
    })
  }
  process.on("worker", observe)
  t.after(() => process.off("worker", observe))
  const dir = await fixture(t), ctx = context(`${dir}/project`)
  const result = await runRetrievalTool({ tool: "grep", arguments: { pattern: "source", path: "run.sh" } }, {
    ...ctx,
    io: { ...ctx.io, lstat: async () => {
      await exited.promise
      return { isFile: () => true } as Awaited<ReturnType<NonNullable<FileIO["lstat"]>>>
    } },
  })
  assert.equal(result.status, "error")
  assert.equal(worker?.threadId, -1)
  for (const event of ["message", "error", "exit"]) assert.equal(worker?.listenerCount(event), 0)
  assert.equal(getEventListeners(ctx.signal, "abort").length, 0)
})

test("unreadable entries are factual failures, and abort propagates rather than becoming a result", async t => {
  if (process.getuid?.() === 0) return t.skip("root bypasses permissions")
  const dir = await fixture(t)
  await writeFile(`${dir}/project/private.txt`, "x\n")
  await chmod(`${dir}/project/private.txt`, 0)
  assert.equal((await run({ tool: "read", arguments: { path: "private.txt" } }, context(`${dir}/project`, dir))).reason, "EACCES")
  const aborted = context(`${dir}/project`, dir), controller = new AbortController()
  controller.abort(new Error("review canceled"))
  await assert.rejects(runRetrievalTool({ tool: "read", arguments: { path: "run.sh" } }, { ...aborted, signal: controller.signal }), /review canceled/)
})
