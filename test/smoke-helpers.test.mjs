import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile, rename, mkdir, readdir, readFile, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { setImmediate as turn } from "node:timers/promises"
import { observationPublisher, readObservation } from "../scripts/smoke-observations.mjs"
import { permissionReadBarrier } from "../scripts/smoke-permission-read.mjs"
import { installedDriver, nativeDriver, terminalDriver } from "../scripts/smoke-driver.mjs"
import { selectedPaletteResult, activatePalette } from "../scripts/smoke-ui.mjs"
import { smokeGitInit, smokeGit } from "../scripts/smoke-runtime.mjs"
import { runtimeInventory } from "../scripts/runtime-inventory.mjs"

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "smoke-publisher-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return path.join(directory, "observations.json")
}

test("fixture Git initialization ignores hostile directory, config and template overrides", async t => {
  const directory = await mkdtemp("/tmp/opencode/reviewer-git-isolation-")
  t.after(() => rm(directory, { recursive: true, force: true }))
  const home = path.join(directory, "private home"), project = path.join(home, "project")
  const outside = path.join(directory, "unrelated-git"), template = path.join(directory, "hostile-template")
  await Promise.all([mkdir(project, { recursive: true }), mkdir(outside), mkdir(template)])
  await writeFile(path.join(outside, "sentinel"), "unrelated state")
  await writeFile(path.join(template, "inherited-template"), "must not be copied")
  const global = path.join(directory, "global-config")
  await writeFile(global, `[init]\n\ttemplateDir = ${JSON.stringify(template)}\n`)
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { smokeGitInit } from ${JSON.stringify(new URL("../scripts/smoke-runtime.mjs", import.meta.url).href)};
    smokeGitInit(${JSON.stringify(home)}, ${JSON.stringify(project)});
  `], { env: { ...process.env, GIT_DIR: outside, GIT_WORK_TREE: outside, GIT_COMMON_DIR: outside,
    GIT_CONFIG_GLOBAL: global, GIT_CONFIG_SYSTEM: global, GIT_TEMPLATE_DIR: template,
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "init.templateDir", GIT_CONFIG_VALUE_0: template }, timeout: 20000 })
  assert.ok((await stat(path.join(project, ".git"))).isDirectory())
  assert.match(await readFile(path.join(project, ".git/HEAD"), "utf8"), /^ref: refs\/heads\//)
  await assert.rejects(stat(path.join(project, ".git/inherited-template")), { code: "ENOENT" })
  assert.deepEqual(await readdir(outside), ["sentinel"])
  assert.equal(await readFile(path.join(outside, "sentinel"), "utf8"), "unrelated state")
})

test("fixture Git setup rejects targets outside its namespace before dispatch", () => {
  for (const [home, project] of [["relative", "/outside"], ["/private", "relative"], ["/private", "/outside"], ["/private", "/private"]])
    for (const run of [() => smokeGitInit(home, project), () => smokeGit(home, project, ["rev-parse", "HEAD"])])
      assert.throws(run, /Fixture Git/)
})

test("fixture Git commits and metadata ignore hostile inherited repository and configuration overrides", async t => {
  const directory = await mkdtemp("/tmp/opencode/reviewer-git-commands-")
  t.after(() => rm(directory, { recursive: true, force: true }))
  const home = path.join(directory, "private home"), project = path.join(home, "project"), outside = path.join(directory, "unrelated-git")
  await Promise.all([mkdir(project, { recursive: true }), mkdir(outside)])
  await writeFile(path.join(outside, "sentinel"), "unrelated state")
  await writeFile(path.join(project, "fixture.txt"), "fixture only\n")
  const global = path.join(directory, "global-config")
  await writeFile(global, "[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = /missing-fixture-gpg\n")
  const result = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { smokeGitInit, smokeGit } from ${JSON.stringify(new URL("../scripts/smoke-runtime.mjs", import.meta.url).href)};
    const home = ${JSON.stringify(home)}, project = ${JSON.stringify(project)};
    smokeGitInit(home, project);
    const git = args => smokeGit(home, project, args).trim();
    git(["add", "--", "fixture.txt"]);
    git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Fixture"]);
    console.log(JSON.stringify({ head: git(["rev-parse", "HEAD"]), roots: git(["rev-list", "--max-parents=0", "HEAD"]),
      files: git(["ls-tree", "--name-only", "HEAD"]), top: git(["rev-parse", "--show-toplevel"]) }));
  `], { env: { ...process.env, GIT_DIR: outside, GIT_WORK_TREE: outside, GIT_COMMON_DIR: outside,
    GIT_CONFIG_GLOBAL: global, GIT_CONFIG_SYSTEM: global, GIT_TEMPLATE_DIR: outside,
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "commit.gpgSign", GIT_CONFIG_VALUE_0: "true" }, encoding: "utf8", timeout: 20000 }))
  assert.match(result.head, /^[a-f0-9]{40,64}$/)
  assert.equal(result.roots, result.head)
  assert.equal(result.files, "fixture.txt")
  assert.equal(result.top, project)
  assert.deepEqual(await readdir(outside), ["sentinel"])
  assert.equal(await readFile(path.join(outside, "sentinel"), "utf8"), "unrelated state")
})

test("fixture Git command arguments are bounded before process dispatch", () => {
  for (const args of [undefined, [], "status", [null], ["bad\0argument"], ["x".repeat(16385)], Array(129).fill("status")])
    assert.throws(() => smokeGit("/private", "/private/project", args), /Fixture Git arguments/)
})

test("every inventoried Git fixture uses the bounded isolated initialization helper", async () => {
  const fixtures = Object.entries(runtimeInventory).filter(([, entry]) => entry.requires?.includes("git"))
  assert.equal(fixtures.length, 9)
  for (const [file] of fixtures) {
    let source = await readFile(new URL(`../scripts/${file}`, import.meta.url), "utf8")
    assert.doesNotMatch(source, /execFileSync\(["']git["']/, `${file} bypasses isolated Git setup`)
    // Headless fixtures boot through their shared support module, which owns the Git setup.
    if (["smoke-v2-headless.mjs", "smoke-v2-headless-lifecycle.mjs"].includes(file)) {
      const support = source.match(/from "\.\/(smoke-v2-headless-support\.mjs)"/)
      assert.ok(support)
      source = await readFile(new URL(`../scripts/${support[1]}`, import.meta.url), "utf8")
      assert.doesNotMatch(source, /execFileSync\(["']git["']/, `${support[1]} bypasses isolated Git setup`)
    }
    assert.match(source, /smokeGitInit\(temp, project\)/, file)
  }
})

test("installed controls flush before observation, preserve probe budgets and select exact replies", async t => {
  const control = await fixture(t), seen = []
  const driver = installedDriver(control, "fixture", async () => {
    seen.push(await readObservation(control))
    return { replies: { 1: { value: false }, 2: { value: null } } }
  })
  t.after(() => Promise.all([...driver.publishers.values()].map(publisher => publisher.close())))
  assert.equal(await driver.command({ type: "connection-probe" }, 8500), false)
  assert.equal(await driver.command({ type: "remove-probe" }), null)
  assert.deepEqual(seen, [{ type: "connection-probe", sequence: 1, timeoutMs: 8500 }, { type: "remove-probe", sequence: 2, timeoutMs: 60000 }])
  assert.equal(driver.publishers.size, 1)
  await assert.rejects(driver.until("missing", () => false, 0), /Timed out waiting for fixture\/missing/)
})

test("terminal driver preserves caller fields and reports both sides' failures", async t => {
  const monitor = await fixture(t), control = monitor + ".control", errors = []
  const driver = terminalDriver({ control, monitor }, errors)
  t.after(() => Promise.all([...driver.publishers.values()].map(publisher => publisher.close())))
  await writeFile(monitor, JSON.stringify({ replies: { 1: { value: "done" } } }))
  assert.equal(await driver.command({ type: "start", timeoutMs: 250 }), "done")
  assert.deepEqual(await readObservation(control), { type: "start", sequence: 1, timeoutMs: 250 })
  await writeFile(monitor, JSON.stringify({ errors: ["observer error"] }))
  await assert.rejects(driver.until("failure", () => true), /observer error/)
  errors.push("driver error")
  await assert.rejects(driver.until("failure", () => true), /driver error/)
})

test("stock host commands require a flushed control, the matching log entry and live capture", async () => {
  const calls = [], reply = { sequence: 1, type: "route", value: "ok" }
  const publisher = { publish: value => calls.push(value), flush: () => calls.push("flush") }
  const driver = nativeDriver(publisher, () => {
    calls.push("observe")
    return { commands: [{ sequence: 0 }, reply] }
  }, { scenario: "mouse-on", interval: 100, capture: () => calls.push("capture") })
  assert.equal(await driver.command({ type: "route", route: "root" }), reply)
  assert.deepEqual(calls, [{ sequence: 1, type: "route", route: "root" }, "flush", "observe", "capture"])
})

test("generated server wrapper holds one scoped read through abort and returns the actual result", async t => {
  const directory = path.dirname(await fixture(t))
  const barrier = permissionReadBarrier(directory)
  const server = path.join(directory, "server.mjs"), wrapper = path.join(directory, "wrapper.mjs")
  await writeFile(server, 'export default { id: "test", setup: ctx => ctx.permission }\n')
  await writeFile(wrapper, barrier.serverSource(server))
  const { default: plugin } = await import(wrapper)
  const location = { directory }, target = { sessionID: "child", requestID: "pending" }
  const abort = new AbortController(), options = { location, signal: abort.signal }
  const value = { id: target.requestID, sessionID: target.sessionID }
  const permission = { get: async () => value, reply: () => assert.fail("No reply") }
  const wrapped = plugin.setup({ location, permission })
  assert.equal(plugin.id, "test")
  assert.equal(wrapped.reply, permission.reply)
  assert.equal(await wrapped.get(target, options), value)
  await barrier.arm({ ...location, ...target })
  assert.equal(await wrapped.get(target, { signal: abort.signal }), value)
  assert.equal(await wrapped.get({ ...target, requestID: "other" }, options), value)
  assert.equal(await barrier.state(), undefined)
  let settled = false
  const reading = wrapped.get(target, options).finally(() => { settled = true })
  const held = async aborted => {
    const end = performance.now() + 1000
    while ((await barrier.state())?.aborted !== aborted && performance.now() < end) await turn()
    assert.deepEqual(await barrier.state(), { ...location, ...target, phase: "held", aborted })
    assert.equal(settled, false)
  }
  try {
    await held(false)
    abort.abort()
    await held(true)
    assert.equal(await wrapped.get(target, options), value, "Only one read can claim the hold")
  } finally { await barrier.release() }
  assert.equal(await reading, value)
  assert.deepEqual(await barrier.state(), { ...location, ...target, phase: "released", aborted: true })
})

test("observation publication serializes, coalesces, snapshots inputs, and flushes the newest update", async t => {
  const file = await fixture(t), releases = [], paths = []
  let active = 0, peak = 0
  const publisher = observationPublisher(file, { io: { writeFile: async (...args) => {
    paths.push(args[0]); peak = Math.max(peak, ++active)
    await new Promise(resolve => releases.push(resolve))
    await writeFile(...args); active--
  }, rename, rm } })
  publisher.publish({ revision: 1 })
  await turn()
  assert.equal(await readObservation(file, { optional: true }), undefined)
  const snapshot = { revision: 2 }
  publisher.publish(snapshot); snapshot.revision = 999
  publisher.publish({ revision: 3 })
  assert.throws(() => publisher.publish(undefined), /must be JSON/)
  const closing = publisher.close()
  releases.shift()(); await turn()
  while (!releases.length) await turn()
  assert.deepEqual(await readObservation(file), { revision: 1 })
  releases.shift()(); await closing
  assert.deepEqual(await readObservation(file), { revision: 3 })
  assert.equal(peak, 1); assert.equal(paths.length, 2)
  assert.notEqual(paths[0], paths[1]); assert.ok(paths.every(p => path.dirname(p) === path.dirname(file)))
  await publisher.close()
  assert.throws(() => publisher.publish({ revision: 4 }), /closed/)
})

test("a queued snapshot is immutable and rapid readers never see partial JSON", async t => {
  const file = await fixture(t), publisher = observationPublisher(file)
  const value = { revision: 1, text: "x".repeat(100000) }
  publisher.publish(value); value.revision = 200
  await publisher.flush()
  assert.equal((await readObservation(file)).revision, 1)
  for (let n = 2; n <= 30; n++) {
    publisher.publish({ revision: n, text: value.text })
    assert.ok((await readObservation(file)).revision <= n)
  }
  await publisher.close()
  assert.equal((await readObservation(file)).revision, 30)
})

for (const operation of ["writeFile", "rename"]) test(`${operation} failures are owned immediately and surfaced to driver and disposal`, async t => {
  const file = await fixture(t)
  const publisher = observationPublisher(file, { io: { writeFile, rename, rm,
    [operation]: async () => { throw new Error("simulated ENOSPC") } } })
  publisher.publish({ revision: 1 }) // Deliberately unawaited, as host event callbacks are.
  await assert.rejects(publisher.close(), /simulated ENOSPC/)
  await assert.rejects(readObservation(file, { optional: true }), /simulated ENOSPC/)
  await assert.rejects(publisher.flush(), /simulated ENOSPC/)
})

test("only explicit initial absence is optional; corrupt observations retain their path and cause", async t => {
  const file = await fixture(t)
  await assert.rejects(readObservation(file), /observations.json/)
  assert.equal(await readObservation(file, { optional: true }), undefined)
  await writeFile(file, "{broken")
  await assert.rejects(readObservation(file, { optional: true }), /Invalid JSON.*observations.json/)
})

const title = "Reviewer: Statistics"
const palette = (selected = "Previous command", target = true) =>
  `\x1b[48;2;20;20;20mCommands\n ${title} \n` +
  `\x1b[48;2;100;100;200m ${selected} \x1b[48;2;20;20;20m\n` +
  (target && selected !== title ? ` ${title} \n` : "")

test("palette readiness rejects input echoes and unselected results, accepts the selected exact row", () => {
  assert.equal(selectedPaletteResult(palette(), title), false)
  assert.equal(selectedPaletteResult(palette("Previous command", false), title), false)
  assert.equal(selectedPaletteResult(palette(title), title), true)
  assert.equal(selectedPaletteResult(palette(title + " extra"), title), false)
  assert.equal(selectedPaletteResult(palette(title), title, "Reviewer:"), true)
  assert.equal(selectedPaletteResult(palette("Reviewer: Other"), title, "Reviewer:"), false)
  assert.equal(selectedPaletteResult(palette(title).replace("Commands\n", ""), title), true, "current palette has no persistent title")
})

test("current palette opens on its search placeholder and still requires a painted selected result", async () => {
  let typed = false, entered = false
  await activatePalette({
    send: key => { if (key === "-l") typed = true; if (key === "Enter") entered = true },
    capture: () => entered ? "Statistics shown" : typed ? palette(title).replace("Commands\n", "") : "Search commands",
  }, title, text => text === "Statistics shown")
  assert.equal(entered, true)
})

test("delayed palette filtering cannot send Enter early; activation waits for its postcondition", async () => {
  const sent = []
  let polls = 0, activated = false, ready = false
  await activatePalette({ send: (...keys) => { sent.push(keys); if (keys[0] === "Enter") {
    assert.ok(polls >= 4); activated = true
  } }, capture: () => {
    if (activated) { ready = ++polls >= 7; return ready ? "Reviewer statistics" : "Loading" }
    return palette(++polls >= 4 ? title : "Previous command")
  }, intervalMs: 0 }, title, s => s.includes("Reviewer statistics"))
  assert.equal(ready, true)
  assert.deepEqual(sent, [["C-p"], ["C-u"], ["-l", title], ["Enter"]])
})

test("wrong selection times out with the command and capture, without Enter", async () => {
  const sent = []
  await assert.rejects(activatePalette({ send: (...keys) => sent.push(keys), capture: () => palette(), timeoutMs: 15, intervalMs: 1 },
    title, () => false), /Reviewer: Statistics[\s\S]*Previous command/)
  assert.ok(!sent.some(keys => keys[0] === "Enter"))
})

test("palette disappearance is not proof the command's required postcondition happened", async () => {
  let activated = false
  await assert.rejects(activatePalette({ send: key => { if (key === "Enter") activated = true },
    capture: () => activated ? "Wrong view" : palette(title), timeoutMs: 15, intervalMs: 1 }, title,
  s => s.includes("Reviewer statistics")), /postcondition[\s\S]*Wrong view/)
})
