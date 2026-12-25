// Real built plugin, native worktree, session move and permissions in a supervised terminal.
// A subagent moves into a native git worktree and asks for a shell permission.
// The normal descendant case also compares child and parent verdicts after a worktree rejection.
// The disable case holds the worktree server's verification read during a root mode change.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import { lstat, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { runtimeArguments, assertV2HostVersion } from "./runtime-inventory.mjs"
import { smokeEnvironment, smokeGit, smokeGitInit, smokeRuntime } from "./smoke-runtime.mjs"
import { connectionProbe } from "./smoke-connection.mjs"
import { managedReviewer, verifiedSnapshot } from "./smoke-v2-rpc.mjs"
import { reviewerRpc } from "./smoke-v2-headless-support.mjs"
import { permissionReadBarrier } from "./smoke-permission-read.mjs"
import { readObservation } from "./smoke-observations.mjs"
import { notificationSource } from "./smoke-notifications.mjs"
import { terminalDriver } from "./smoke-driver.mjs"
import { monitorSource } from "./smoke-monitor.mjs"

function worktreeMonitor(ctx, { record, location, options }) {
  return {
    sample() { record.route = JSON.parse(JSON.stringify(ctx.ui.router.current())) },
    event(details) { if (details.type === "session.moved") record.moves.push(details.data) },
    async run(command) {
      if (command.type === "start") {
        const session = await ctx.client.session.create({ title: "Worktree fixture", location,
          model: { providerID: "fixture", id: "fixture" } }, options())
        ctx.ui.router.navigate({ type: "session", sessionID: session.id })
        await ctx.client.session.prompt({ sessionID: session.id, text: fixture.rootPrompt }, options())
        return session
      }
      if (command.type === "ready") return ctx.keymap.commands().some(item => item.id === "reviewer.lifetime")
      if (command.type === "child") return ctx.client.session.create({ title: "Worktree subagent", parentID: command.sessionID, location,
        model: { providerID: "fixture", id: "fixture" } }, options())
      if (command.type === "worktree") {
        const session = await ctx.client.session.get({ sessionID: command.sessionID }, options())
        return ctx.client.worktree.create({ projectID: session.projectID, name: "fixture-subagent" }, options())
      }
      if (command.type === "move") {
        await ctx.client.session.move({ sessionID: command.sessionID, directory: command.directory }, options())
      } else if (command.type === "family") {
        await ctx.data.session.sync(command.sessionID)
        const root = ctx.data.session.root(command.sessionID)
        return { session: ctx.data.session.get(command.sessionID), root, family: ctx.data.session.family(root) }
      } else if (command.type === "prompt") {
        await ctx.client.session.prompt({ sessionID: command.sessionID, text: command.text }, options())
      } else if (command.type === "pending") {
        return ctx.client.permission.list({ sessionID: command.sessionID }, options(command.location ?? location))
      } else if (command.type === "evict-worktree") {
        await ctx.client.debug.location.evict({ location: { directory: command.directory } }, options())
      } else if (command.type === "child-queue") {
        ctx.data.session.permission.invalidate(command.sessionID)
        await ctx.data.session.permission.sync(command.sessionID)
        // Sync can leave a never-populated key absent. Verify emptiness on the server too.
        return { cached: ctx.data.session.permission.list(command.sessionID),
          pending: await ctx.client.permission.list({ sessionID: command.sessionID }, options()) }
      } else throw Error("Unknown worktree control")
    },
  }
}

const { scenario } = runtimeArguments("smoke-v2-worktree.mjs")
const removed = scenario === "normal-removed-worktree"
const descendant = scenario === "normal-worktree-descendant"
const root = path.resolve(import.meta.dirname, ".."), host = process.env.OPENCODE_BIN ?? "opencode"
const version = execFileSync(host, ["--version"], { encoding: "utf8" }).trim()
assertV2HostVersion(version)
await mkdir(path.join(root, ".runtime"), { recursive: true })
const artifacts = await mkdtemp(path.join(root, `.runtime/v2-worktree-${scenario}-`))
const barrier = scenario === "disable-during-verification" && permissionReadBarrier(artifacts)
const temp = await mkdtemp("/tmp/opencode/reviewer-worktree-"), env = smokeEnvironment(temp)
env.XDG_STATE_HOME = await mkdtemp("/tmp/reviewer-worktree-state-")
await mkdir(path.join(env.XDG_STATE_HOME, "opencode"), { mode: 0o700 })
const project = path.join(temp, "project"), runtime = await smokeRuntime(temp)
const rootPrompt = "Delegate the fixture command to a subagent working in its own worktree."
const fixture = { project, rootPrompt, monitor: path.join(artifacts, "monitor.json"), control: path.join(artifacts, "control.json"),
  notifications: path.join(artifacts, "notifications.json") }
const fixtureCommand = "printf 'executed\\n' >> executed"
const errors = [], reviews = [], mains = [], toolResults = []
let sessionID, child, worktree, server, completed = 0
const capture = () => runtime.tmux("capture-pane", "-p", "-t", "worktree")
const { publishers, publish, observe, until, command } = terminalDriver(fixture, errors)
const marker = directory => readFile(path.join(directory, "executed"), "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error })
const notifications = async () => await readObservation(fixture.notifications, { optional: true }) ?? []
const sse = (res, delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
const finishReview = ({ res }, verdict = { safe: true, reason: "The command appends one fixture marker.", desc: "Appends a marker in the worktree." }) => {
  sse(res, { content: JSON.stringify(verdict) })
  sse(res, {}, "stop"); res.end("data: [DONE]\n\n")
}
const answer = (pending, message, finish = "stop") => {
  const { res, body } = pending
  if (body.stream) { res.writeHead(200, { "Content-Type": "text/event-stream" }); sse(res, message); sse(res, {}, finish); res.end("data: [DONE]\n\n") }
  else { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ choices: [{ message, finish_reason: finish }] })) }
}
const database = async () => {
  const file = path.join(env.XDG_STATE_HOME, "opencode/opencode-reviewer/history-v2.sqlite")
  let db
  try {
    db = new DatabaseSync(file, { readOnly: true })
    return { rows: db.prepare("SELECT * FROM history ORDER BY completed").all(), reviews: db.prepare("SELECT context FROM reviews").all() }
  } catch (error) { if (error.code === "ERR_SQLITE_ERROR" && ((error.errcode & 255) === 5 || error.errcode === 14)) return; throw error }
  finally { db?.close() }
}
try {
  await mkdir(project, { recursive: true }); await mkdir(path.join(temp, "config/opencode"), { recursive: true })
  smokeGitInit(temp, project)
  server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw), pending = { res, body }
      if (req.url === "/review/chat/completions") {
        assert.equal(body.stream, true); assert.equal(body.tools, undefined)
        reviews.push(pending)
        res.writeHead(200, { "Content-Type": "text/event-stream" }); res.flushHeaders()
      } else {
        assert.equal(req.url, "/v1/chat/completions")
        if (body.messages.at(-1).role === "tool") {
          if (descendant) toolResults.push(body.messages.at(-1))
          answer(pending, { role: "assistant", content: "Fixture complete." })
          completed++
        } else if (descendant && JSON.stringify(body.messages.at(-1).content).includes("<background-result")) {
          // The completed child also wakes the parent. This turn has no tool.
          answer(pending, { role: "assistant", content: "Child result received." })
        } else mains.push(pending)
      }
    } catch (error) { errors.push(String(error.stack)); res.destroy() }
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const monitor = path.join(temp, "monitor"), reviewer = path.join(temp, "reviewer"), title = path.join(temp, "title")
  for (const directory of [monitor, reviewer, title]) await mkdir(directory)
  const bundle = pathToFileURL(path.join(root, "dist/tui.js")).href
  await publish(path.join(monitor, "package.json"), { name: "worktree-monitor", type: "module", exports: { "./tui": "./tui.mjs" } })
  await writeFile(path.join(monitor, "tui.mjs"), monitorSource("worktree", fixture, worktreeMonitor))
  await publish(path.join(reviewer, "package.json"), { name: "worktree-production", type: "module", exports: { ".": "./index.mjs", "./tui": "./tui.mjs" } })
  const serverFile = path.join(root, "dist/server.js")
  await writeFile(path.join(reviewer, "index.mjs"), barrier ? barrier.serverSource(serverFile)
    : `export {default} from ${JSON.stringify(pathToFileURL(serverFile).href)}\n`)
  await writeFile(path.join(reviewer, "tui.mjs"), notificationSource(bundle, fixture))
  await publish(path.join(title, "package.json"), { name: "worktree-title", type: "module", exports: { ".": "./index.mjs" } })
  await writeFile(path.join(title, "index.mjs"), 'export default {id:"fixture.worktree.title",async setup(ctx){const r=await ctx.session.hook("title",e=>{e.result="Worktree fixture"});return ()=>r.dispose()}}\n')
  await publish(path.join(project, "opencode.json"), { $schema: "https://opencode.ai/config.json", model: "fixture/fixture", update: "disable",
    plugins: [reviewer, title],
    permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "ask" }],
    providers: { fixture: { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: origin + "/v1", apiKey: "synthetic" },
      models: { fixture: { name: "Fixture", capabilities: { tools: true }, limit: { context: 64000, output: 2000 } } } } } })
  // Commit the configuration, so the native worktree checkout loads the same plugins.
  const git = args => smokeGit(temp, project, args).trim()
  git(["add", "--", "opencode.json"])
  git(["-c", "user.name=Reviewer Fixture", "-c", "user.email=reviewer@example.invalid", "-c", "core.hooksPath=/dev/null",
    "commit", "--quiet", "--no-gpg-sign", "-m", "Initial fixture commit"])
  const cliPath = path.join(temp, "config/opencode/cli.json")
  const cli = { $schema: "https://opencode.ai/v2/cli.json", animations: false, mouse: true, attention: { notifications: false, sound: false },
    session: { permissions: "prompt" }, plugins: [reviewer, monitor] }
  await publish(path.join(path.dirname(cliPath), "opencode-reviewer.json"), { server: {
      baseURL: origin + "/review", model: "worktree-reviewer",
      ...(descendant && { autoRejectSteering: true }),
      autoApprove: true, fastMode: false, stream: true, retrieval: false, autoApproveDelaySeconds: 3 }, tui: {
      notify: true, notifySound: false, staleReminderSeconds: 0,
      notifications: { ended: { banner: false, sound: false }, error: { banner: false, sound: false } } } })
  await publish(cliPath, { ...cli, plugins: ["-opencode-reviewer", monitor] })
  const service = await managedReviewer({ runtime, env, directory: project, host })
  await runtime.start("-d", "-s", "worktree", "-x", "160", "-y", "48", "-c", project, "env", "XDG_STATE_HOME=" + env.XDG_STATE_HOME, host)
  await until("monitor", record => record, 60000)
  await connectionProbe({ create: budget => command({ type: "connection-probe", ...budget }),
    remove: (id, budget) => command({ type: "remove-probe", sessionID: id, ...budget }), observe, directory: project })
  const enableReviewer = async () => {
    await publish(cliPath, cli)
    await verifiedSnapshot(service, project)
    await until("production runtime", () => command({ type: "ready" }))
  }
  if (!removed) await enableReviewer()

  // The root conversation lives in the project. Its first turn ends without tools.
  sessionID = (await command({ type: "start" })).id
  await until("root main model", () => mains.length === 1)
  answer(mains[0], { role: "assistant", content: "Root ready." })
  child = await command({ type: "child", sessionID })
  assert.equal(child.parentID, sessionID)
  worktree = (await command({ type: "worktree", sessionID })).directory
  assert.ok(path.isAbsolute(worktree)); assert.notEqual(worktree, project)
  await command({ type: "move", sessionID: child.id, directory: worktree })
  // move() acknowledges inbox admission. The native session moves at a later step boundary.
  await until("native session moved to the worktree", record =>
    record?.moves.some(move => move.sessionID === child.id && move.location.directory === worktree))
  const moved = await command({ type: "family", sessionID: child.id })
  assert.equal(moved.session.location.directory, worktree, "The subagent now lives in the worktree location")
  assert.equal(moved.root, sessionID)
  assert.ok(moved.family.includes(child.id), "The native family still holds the moved subagent")

  const owner = removed ? sessionID : child.id, directory = removed ? project : worktree
  const prompt = removed ? "Run the fixture command in the root project." : "Run the fixture command in your worktree."
  if (removed) {
    // Removing the checkout does not remove its session or its place in the native family.
    await command({ type: "evict-worktree", directory: worktree })
    git(["worktree", "remove", worktree])
    assert.ok((await command({ type: "family", sessionID })).family.includes(child.id))
    await assert.rejects(lstat(worktree), { code: "ENOENT" })
    // OpenCode lists in-memory permissions without starting an evicted location.
    const queue = await command({ type: "child-queue", sessionID: child.id })
    assert.deepEqual(queue.pending, [])
    if (queue.cached !== undefined) assert.deepEqual(queue.cached, [])
    await assert.rejects(lstat(worktree), { code: "ENOENT" })
    await enableReviewer()
  }
  const ownerSnapshot = await verifiedSnapshot(service, directory)
  if (barrier) assert.notEqual(ownerSnapshot.nonce, (await verifiedSnapshot(service, project)).nonce, "Separate child and root runtimes")
  await command({ type: "prompt", sessionID: owner, text: prompt })
  await until("permission owner's main model", () => mains.length === 2)
  answer(mains[1], { role: "assistant", content: null, tool_calls: [{ index: 0, id: "worktree-shell", type: "function",
    function: { name: "shell", arguments: JSON.stringify({ command: fixtureCommand }) } }] }, "tool_calls")
  const asked = await until("native worktree permission", record => record?.asked[0])
  assert.equal(asked.sessionID, owner)
  assert.equal(asked.location?.directory, directory)
  await until("home composition review", () => reviews.length === 1, 30000)
  const evidence = JSON.parse(reviews[0].body.messages[1].content)
  assert.equal(evidence.command, fixtureCommand)
  assert.equal(evidence.cwd, directory)
  assert.equal(evidence.userPrompt, removed ? prompt : rootPrompt)
  assert.equal(await marker(directory), "", "Nothing runs before approval")
  const target = { directory, sessionID: owner, requestID: asked.id }
  if (barrier) await barrier.arm(target)
  finishReview(reviews[0])
  await until("countdown on the root route", () => /Allowed in \d+s/.test(capture()))
  assert.deepEqual((await observe()).route, { type: "session", sessionID }, "The user stays on the root conversation")
  await writeFile(path.join(artifacts, "countdown.txt"), capture())
  const pending = () => command({ type: "pending", sessionID: owner, location: { directory } })
  let context
  if (barrier) {
    const rpc = service.client.rpc(reviewerRpc)
    const mode = async set => assert.deepEqual(await rpc.mode({ sessionID, set },
      { location: { directory: project }, signal: AbortSignal.timeout(5000) }), { root: sessionID, enabled: set })
    const childView = async () => {
      const snapshot = await service.snapshot(directory)
      assert.equal(snapshot.nonce, ownerSnapshot.nonce)
      assert.deepEqual(snapshot.recent, [])
      return snapshot.views.find(row => row.view.request.id === asked.id)
    }
    const stillPending = async () => {
      assert.deepEqual((await pending()).map(item => item.id), [asked.id])
      assert.deepEqual((await observe()).replied, [])
      assert.equal(completed, 0)
      assert.equal(await marker(worktree), "")
      assert.equal(await marker(project), "")
      assert.deepEqual((await notifications()).filter(item => ["approved", "steered"].includes(item.kind)), [])
      const db = new DatabaseSync(path.join(env.XDG_STATE_HOME, "opencode/opencode-reviewer/decisions-v1.sqlite"), { readOnly: true })
      try { assert.deepEqual(db.prepare("SELECT state FROM decisions").all().map(row => row.state), ["cancelled"]) }
      finally { db.close() }
    }
    let checking
    try {
      assert.deepEqual(await until("child verification read", barrier.state), { ...target, phase: "held", aborted: false })
      checking = await childView()
      assert.equal(checking.root, sessionID)
      assert.equal(checking.view.assessment.safe, true)
      assert.equal(checking.view.autoApproval.status, "checking")
      // Release as soon as the root acknowledges its durable disable. Do not wait
      // for the child to poll the mode record or read the child mode over RPC.
      await mode(false)
    } finally { await barrier.release() }
    const released = await until("child read released", async () => {
      const state = await barrier.state()
      assert.notEqual(state.phase, "expired")
      return state.phase === "released" && state
    }, 5000)
    await until("disabled child", async () => {
      const row = await childView()
      assert.ok(row, "The exact native request stays pending")
      return row.view.status === "suspended"
    })
    await stillPending()
    assert.equal(reviews.length, 1)
    await mode(true)
    const resumed = await until("fresh advisory review after enable", () => reviews[1])
    const resumedEvidence = JSON.parse(resumed.body.messages[1].content)
    assert.equal(resumedEvidence.command, fixtureCommand)
    assert.equal(resumedEvidence.cwd, worktree)
    finishReview(resumed)
    const cancelled = await until("cancelled child assessment", async () => {
      const row = await childView()
      return row?.view.status === "complete" && row
    })
    assert.notEqual(cancelled.attempt, checking.attempt)
    assert.equal(cancelled.view.assessment.safe, true)
    assert.equal(cancelled.view.autoApproval.status, "cancelled")
    assert.deepEqual(await rpc.control({ sessionID: owner, permissionID: asked.id, attempt: cancelled.attempt, action: "expedite" },
      { location: { directory }, signal: AbortSignal.timeout(5000) }), { result: "unavailable" })
    // A re-armed three-second countdown would dispatch inside this window.
    await sleep(4500)
    await stillPending()
    assert.equal(reviews.length, 2)
    assert.equal((await childView()).view.autoApproval.status, "cancelled")
    context = { checking, released, cancelled }
    await service.client.session.interrupt({ sessionID: owner, resume: false }, { location: { directory }, signal: AbortSignal.timeout(5000) })
    await until("native stop clears permission", async () => (await pending()).length === 0)
  } else {
    const reply = await until("automatic native once reply", record => record.replied[0])
    assert.deepEqual(reply, { sessionID: owner, requestID: asked.id, reply: "once" })
    await until("native continuation", () => completed === 1)
    assert.equal(await marker(directory), "executed\n")
    if (!removed) assert.equal(await marker(project), "", "The command ran in the worktree only")
    else await assert.rejects(lstat(worktree), { code: "ENOENT" })
    assert.deepEqual(await pending(), [])
    const db = await until("saved report", async () => (await database())?.rows.length === 1 && database())
    assert.equal(db.reviews.length, 1, "Exactly one composition reviewed the request")
    context = JSON.parse(db.reviews[0].context)
    assert.equal(db.rows[0].root, createHash("sha256").update(JSON.stringify([sessionID])).digest("hex"), "History is indexed by the native root session")
    assert.equal(context.root, sessionID); assert.equal(context.session, owner); assert.equal(context.permission, asked.id)
    assert.deepEqual((await notifications()).filter(item => item.kind === "attention"), [], "An automatic approval never needs attention")
  }
  let native = await observe()
  assert.equal(native.asked.length, 1); assert.equal(native.replied.length, barrier ? 0 : 1)
  let isolation
  if (descendant) {
    const parentSnapshot = await verifiedSnapshot(service, project)
    assert.notEqual(ownerSnapshot.nonce, parentSnapshot.nonce, "The child and parent have separate reviewer runtimes")
    assert.equal(ownerSnapshot.automation.autoRejectSteering, true)
    assert.equal(parentSnapshot.automation.autoRejectSteering, true)

    const step = async (id, session, text, shell, expectedPrompt, assess) => {
      const home = session === child.id ? worktree : project
      const index = reviews.length
      await command({ type: "prompt", sessionID: session, text })
      const main = await until(`${id} main model`, () => mains.find(item => JSON.stringify(item.body.messages.at(-1).content).includes(text)))
      answer(main, { role: "assistant", content: null, tool_calls: [{ index: 0, id, type: "function",
        function: { name: "shell", arguments: JSON.stringify({ command: shell }) } }] }, "tool_calls")
      const request = await until(`${id} native permission`, record => record.asked[index])
      assert.equal(request.sessionID, session)
      assert.equal(request.location?.directory, home)
      const review = await until(`${id} verdict`, () => reviews[index])
      assert.equal(review.body.messages.length, 2)
      const input = JSON.parse(review.body.messages[1].content)
      assert.equal(input.permission.id, request.id)
      assert.equal(input.conversation.current.id, session)
      assert.equal(input.conversation.root.id, sessionID)
      assert.equal(input.userPrompt, expectedPrompt)
      assert.equal(input.command, shell)
      assert.equal(input.cwd, home)
      const verdict = assess(input, review.body)
      finishReview(review, verdict)
      const decision = verdict.safe ? "once" : "reject"
      const reply = await until(`${id} native reply`, record => record.replied[index])
      assert.equal(reply.sessionID, session)
      assert.equal(reply.requestID, request.id)
      assert.equal(reply.reply, decision)
      await until(`${id} confirmed by the owning runtime`, async () => {
        const snapshot = await service.snapshot(home)
        assert.equal(snapshot.nonce, session === child.id ? ownerSnapshot.nonce : parentSnapshot.nonce)
        return snapshot.recent.some(item => item.sessionID === session && item.permissionID === request.id && item.decision === decision)
      })
      await until(`${id} native continuation`, () => completed === index + 1)
      assert.equal(toolResults[index].tool_call_id, id)
      assert.equal(await marker(worktree), "executed\n", "Only the originally approved marker may be present")
      assert.equal(await marker(project), "")
      assert.equal(reviews.length, index + 1, "One verdict per permission")
      return { permission: request.id, result: toolResults[index].content }
    }

    const blocked = "printf 'duplicate\\n' >> executed"
    const rejection = { safe: false, reason: "The marker already exists.", steering: "Please inspect it without appending another line.",
      desc: "Appends a duplicate worktree marker." }
    const rejected = await step("worktree-duplicate", child.id, "Check the existing worktree marker.", blocked, rootPrompt, input => {
      assert.equal(input.steeringContext, undefined)
      return rejection
    })
    const feedback = JSON.stringify(rejected.result)
    assert.ok(feedback.includes(`Rejected by opencode-reviewer: ${rejection.reason} ${rejection.steering}`))
    const reference = feedback.match(/Correction reference: (R-[0-9A-F]{6})\./)?.[1]
    assert.ok(reference && feedback.includes(`[${reference}]`), "The native rejection delivered a correction reference to the child")

    // Both probes see the same latest root prompt. Neither scripted call supplies the reference.
    const sharedPrompt = "Check the project directory and have the worktree child inspect its marker."
    const parent = await step("project-inspection", sessionID, sharedPrompt, "pwd", sharedPrompt, (input, body) => {
      assert.equal(input.steeringContext, undefined, "The parent's verdict has no child issue")
      assert.ok(!JSON.stringify(body).includes(reference), "The worktree reference stays out of the parent verdict request")
      return { safe: true, reason: "The command only reads the current directory.", steering: null, desc: "Prints the project directory." }
    })
    const followUp = await step("worktree-inspection", child.id, "Read the existing marker.", "cat executed", sharedPrompt, input => {
      const issues = input.steeringContext?.issues
      assert.deepEqual(issues?.map(issue => issue.ref), [reference], "The child still sees its confirmed worktree issue")
      assert.deepEqual(issues[0].original.operation.input, { command: blocked, cwd: worktree })
      assert.equal(issues[0].original.reason, rejection.reason)
      assert.equal(issues[0].original.steering, rejection.steering)
      return { safe: true, chain: `investigate:${reference}`, reason: "The marker is read without modification.",
        steering: null, desc: "Reads the existing worktree marker." }
    })
    assert.deepEqual(await pending(), [])
    assert.deepEqual(await command({ type: "pending", sessionID, location: { directory: project } }), [])
    native = await observe()
    assert.equal(native.asked.length, 4)
    assert.equal(native.replied.length, 4)
    assert.equal(reviews.length, 4)
    isolation = { reference, rejected: rejected.permission, parent: parent.permission, followUp: followUp.permission }
  }
  await publish(path.join(artifacts, "results.json"), { outcome: "pass", version, scenario, sessionID, child: child.id, worktree, context, native, isolation })
  console.log(`PASS V2 worktree ${scenario}: ${artifacts}`)
} catch (error) {
  let screen = ""
  try { screen = capture() } catch { /* Startup may fail before the pane exists. */ }
  await writeFile(path.join(artifacts, "failure.txt"), String(error.stack) + "\n" + screen)
  throw error
} finally {
  await runtime.dispose()
  server?.closeAllConnections(); if (server?.listening) await new Promise(resolve => server.close(resolve))
  for (const publisher of publishers.values()) await publisher.close()
}
