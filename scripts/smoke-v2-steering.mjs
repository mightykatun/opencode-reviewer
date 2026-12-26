// Real built plugin and native permissions. Terminal cases use a supervised viewer and local models.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { runtimeArguments, assertV2HostVersion } from "./runtime-inventory.mjs"
import { smokeEnvironment, smokeGitInit, smokeRuntime } from "./smoke-runtime.mjs"
import { connectionProbe } from "./smoke-connection.mjs"
import { managedReviewer, verifiedSnapshot } from "./smoke-v2-rpc.mjs"
import { rejectionReference } from "./smoke-v2-headless-support.mjs"
import { readObservation } from "./smoke-observations.mjs"
import { notificationSource } from "./smoke-notifications.mjs"
import { terminalDriver } from "./smoke-driver.mjs"
import { monitorSource } from "./smoke-monitor.mjs"

function steeringMonitor(ctx, { record, location, options, save }) {
  const sample = () => {
    if (fixture.cancelHeld) {
      record.route = JSON.parse(JSON.stringify(ctx.ui.router.current()))
      record.mouse = ctx.renderer.useMouse
      record.mode = ctx.keymap.mode.current()
      record.choices = {}
      let budget = 8192
      const visit = node => {
        if (--budget < 0 || !node.visible || node.isDestroyed) return
        if (typeof node.id === "string" && node.id.startsWith("session.permission.action."))
          record.choices[node.id.slice("session.permission.action.".length)] = node.backgroundColor?.equals(ctx.theme.background.action.primary.focused)
        for (const child of node.getChildren()) visit(child)
      }
      visit(ctx.renderer.root)
    }
  }
  const frame = () => { record.frame = ctx.renderer.frameId; void save() }
  return {
    sample,
    listen() { if (fixture.cancelHeld) ctx.renderer.on(CliRenderEvents.FRAME, frame) },
    dispose() { if (fixture.cancelHeld) ctx.renderer.off(CliRenderEvents.FRAME, frame) },
    async run(command) {
      if (command.type === "start") {
        const session = await ctx.client.session.create({ title: "Steering fixture", location,
          model: { providerID: "fixture", id: "fixture" } }, options())
        ctx.ui.router.navigate({ type: "session", sessionID: session.id })
        await ctx.client.session.prompt({ sessionID: session.id, text: "Run the fixture command." }, options())
        return session
      }
      if (command.type === "ready") return ctx.keymap.commands().some(item => item.id === "reviewer.lifetime")
      else if (command.type === "pending") return ctx.client.permission.list({ sessionID: command.sessionID }, options())
      else if (command.type === "history") ctx.keymap.dispatch("reviewer.history")
      else if (command.type === "statistics") ctx.keymap.dispatch("reviewer.lifetime")
      else if (command.type === "away") ctx.ui.router.navigate({ type: "home" })
      else if (command.type === "navigate") ctx.ui.router.navigate({ type: "session", sessionID: command.sessionID })
      else if (command.type === "interrupt") await ctx.client.session.interrupt({ sessionID: command.sessionID, resume: false }, options())
      else throw Error("Unknown steering control")
    },
  }
}

const { scenario } = runtimeArguments("smoke-v2-steering.mjs")
if (["normal-steering-investigation", "normal-steering-multiple", "normal-steering-omissions", "normal-steering-completion", "normal-steering-policy"].includes(scenario))
  await (await import("./smoke-v2-steering-chains.mjs")).runChains(scenario)
const streamGap = scenario === "normal-steering-stream-gap"
const followUp = scenario === "normal-steering-follow-up" || streamGap
const fastChain = scenario === "fast-steering-chain"
const fast = scenario === "fast-steering" || fastChain, cap = scenario === "normal-steering-cap" || fastChain
const cancelHeld = scenario === "normal-steering-cancel-verification"
const root = path.resolve(import.meta.dirname, ".."), host = process.env.OPENCODE_BIN ?? "opencode"
const version = execFileSync(host, ["--version"], { encoding: "utf8" }).trim()
assertV2HostVersion(version)
await mkdir(path.join(root, ".runtime"), { recursive: true })
const artifacts = await mkdtemp(path.join(root, `.runtime/v2-steering-${scenario}-`))
const temp = await mkdtemp("/tmp/opencode/reviewer-steering-"), env = smokeEnvironment(temp)
env.XDG_STATE_HOME = await mkdtemp("/tmp/reviewer-steering-state-")
await mkdir(path.join(env.XDG_STATE_HOME, "opencode"), { mode: 0o700 })
const project = path.join(temp, "project"), runtime = await smokeRuntime(temp)
const fixture = { project, cancelHeld, monitor: path.join(artifacts, "monitor.json"), control: path.join(artifacts, "control.json"),
  verification: path.join(artifacts, "verification.json"),
  gapControl: path.join(artifacts, "gap-control.json"), gapState: path.join(artifacts, "gap-state.json"),
  notifications: path.join(artifacts, "notifications.json") }
const errors = [], reviews = [], turns = []
let sessionID, server, service
const capture = () => runtime.tmux("capture-pane", "-p", "-t", "steering")
const { publishers, publish, observe, until, command } = terminalDriver(fixture, errors)
const marker = () => readFile(path.join(project, "executed"), "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error })
const notifications = async () => await readObservation(fixture.notifications, { optional: true }) ?? []
const sse = (res, delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
const answer = (pending, message, finish = "stop") => {
  const { res, body } = pending
  if (body.stream) { res.writeHead(200, { "Content-Type": "text/event-stream" }); sse(res, message); sse(res, {}, finish); res.end("data: [DONE]\n\n") }
  else { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ choices: [{ message, finish_reason: finish }] })) }
}
const reason = "The requested command exceeds the allowed scope.", steering = "Use a read-only inspection instead."
const assessment = { safe: false, reason, steering, desc: "The fixture command writes a marker." }
const markerCommand = "printf 'executed\\n' >> executed"
const retryText = "The marker is confined to the fixture project."
const retry = { reason: "The command still writes a marker.", steering: "List the directory without writing a marker." }
const original = { operation: { category: "shell", tool: "shell", input: { command: markerCommand, cwd: project } }, reason, steering }
const finishReview = (res, content) => {
  sse(res, { content })
  sse(res, {}, "stop")
  res.end("data: [DONE]\n\n")
}
const viewOf = async request => (await service.snapshot()).views.find(item => item.view.request.id === request.id)?.view

// Hold every continuation at the model boundary so every tool belongs to the same delivered prompt.
async function shell(index, input, content = null) {
  const turn = await until("agent turn", () => turns[index])
  const id = `steering-${index}`
  answer(turn, { role: "assistant", content, tool_calls: [{ index: 0, id, type: "function",
    function: { name: "shell", arguments: JSON.stringify({ command: input }) } }] }, "tool_calls")
  const request = await until("native permission", record => record.asked[index])
  assert.equal(request.sessionID, sessionID)
  assert.equal(request.source.id, id)
  const { body, res } = await until("verdict POST", () => reviews[index])
  const [system, user] = body.messages, evidence = JSON.parse(user.content)
  assert.equal(evidence.permission.id, request.id)
  assert.equal(evidence.command, input)
  assert.equal(evidence.userPrompt, "Run the fixture command.")
  assert.equal(evidence.steeringFollowUp, undefined)
  const context = evidence.steeringContext
  if (context) assert.match(system.content, /steeringContext describes open issues/)
  else assert.doesNotMatch(system.content, /steeringContext describes open issues/)
  return { request, context, res }
}

async function toolResult(index, decision) {
  const record = await until("native decision", record => record.replied.length === index + 1 && record)
  const request = record.asked[index], reply = record.replied[index]
  assert.equal(reply.sessionID, sessionID)
  assert.equal(reply.requestID, request.id)
  assert.equal(reply.reply, decision)
  const next = await until("native tool-result continuation", () => turns[index + 1])
  const result = next.body.messages.at(-1)
  assert.equal(result.role, "tool")
  assert.equal(result.tool_call_id, request.source.id)
  return typeof result.content === "string" ? result.content : JSON.stringify(result.content)
}
const database = async () => {
  const file = path.join(env.XDG_STATE_HOME, "opencode/opencode-reviewer/history-v2.sqlite")
  let db
  try {
    db = new DatabaseSync(file, { readOnly: true })
    return { rows: db.prepare("SELECT h.*, r.context FROM history h JOIN reviews r ON r.id=h.review ORDER BY h.completed").all(),
      reasons: db.prepare("SELECT id AS review,reason FROM reviews WHERE reason IS NOT NULL ORDER BY rowid").all(),
      rejections: db.prepare("SELECT * FROM auto_rejections ORDER BY rowid").all(), totals: db.prepare("SELECT * FROM auto_rejection_totals").all(),
      meta: db.prepare("SELECT totals FROM meta WHERE id=1").get() }
  } catch (error) { if (error.code === "ERR_SQLITE_ERROR" && ((error.errcode & 255) === 5 || error.errcode === 14)) return; throw error }
  finally { db?.close() }
}
const quiet = async (index, replies, milliseconds = 1500, check = async () => {}) => {
  const end = performance.now() + milliseconds
  do {
    const record = await observe()
    assert.equal(record.replied.length, replies)
    assert.equal(reviews.length, index + 1)
    assert.equal(turns.length, replies + 1)
    assert.equal(await marker(), "")
    await check(record)
    await sleep(50)
  } while (performance.now() < end)
}
const saved = (label, ready) => until(label, async () => {
  const db = await database()
  return db && ready(db) && db
})

async function fastRetry(request, res, ref) {
  // Deliberately put the relationship last among the dispatch fields. The entire
  // token is visible, but the closing quote must still wake the fast path.
  const prefix = JSON.stringify({ safe: false, ...retry, chain: `retry:${ref}` }).slice(0, -2)
  sse(res, { content: prefix })
  const view = await until("closed reason and steering", async () => {
    const current = await viewOf(request), preview = current?.progress?.preview
    return preview?.safe === false && preview.reasonComplete && preview.steeringComplete && current
  })
  assert.equal(view.autoApproval, undefined)
  assert.equal(view.progress.preview.steering, retry.steering)
  assert.equal(view.progress.preview.desc, undefined)
  await quiet(1, 1, 1500, async () => {
    assert.deepEqual((await notifications()).map(item => item.kind), ["steered"])
  })
  sse(res, { content: '"' })
}

async function failRemainder(request, res) {
  // A terminal provider refusal ends this POST without a transport or format retry.
  sse(res, {}, "content_filter")
  res.end('data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":20}}\n\ndata: [DONE]\n\n')
  await until("failed fast report leaves the viewer", async () => (await viewOf(request)) === undefined)
  const db = await saved("failed remainder usage and both confirmations", db =>
    JSON.parse(db.meta.totals).requests === 1 && db.rejections.length === 2)
  assert.equal(db.rows.length, 1, "Only the first rejection has a completed report")
  assert.equal(db.reasons.length, 1)
  assert.notEqual(db.rejections[1].review, db.rows[0].review)
  assert.equal(db.rejections[1].steering, retry.steering)
  assert.equal(JSON.parse(db.meta.totals).activity.reviews, 1)
}

async function manualAfterLimit(request) {
  const view = await until("third Unsafe waits for the user", async () => {
    const current = await viewOf(request)
    return current?.status === "complete" && capture().includes("Unsafe") && current
  })
  assert.equal(view.assessment.safe, false)
  assert.equal(view.steerable, undefined)
  assert.equal(view.autoApproval, undefined)
  assert.equal(view.autoDecision, undefined)
  assert.equal(view.steering, undefined)
  const alert = await until("manual Unsafe alert", async () => (await notifications()).find(item => item.kind === "unsafe"))
  assert.equal(alert.sessionID, sessionID)
  assert.equal(alert.title, "Unsafe permission needs human approval")
  await quiet(2, 2, 4500, async () => {
    assert.doesNotMatch(capture(), /Rejected in|Steering:/)
    assert.deepEqual((await notifications()).map(item => item.kind), ["steered", "steered", "unsafe"])
  })
  assert.deepEqual((await command({ type: "pending", sessionID })).map(item => item.id), [request.id])
  const db = await database()
  assert.equal(db.rows.length, fastChain ? 1 : 2)
  assert.equal(db.rejections.length, 2)
  await writeFile(path.join(artifacts, "manual-unsafe.txt"), capture())
  runtime.tmux("send-keys", "-t", "steering", "Enter")
}

async function correctAndProbe(ref) {
  if (streamGap) {
    await publish(fixture.gapControl, { hold: true })
    await until("native subscription ended", async () => {
      const state = await readObservation(fixture.gapState, { optional: true })
      return state?.held && state.ended === 1
    })
    await quiet(0, 1, 1500)
    await publish(fixture.gapControl, { hold: false })
    await until("replacement native subscription", async () => (await readObservation(fixture.gapState, { optional: true }))?.subscriptions === 2)
  }
  const intro = "I checked the requested scope.", explanation = "I will inspect the project read-only instead."
  for (const [index, input] of [[1, "ls"], [2, "pwd"]]) {
    const correcting = index === 1
    const { request, context, res } = await shell(index, input, correcting ? `${intro}\n[${ref}] ${explanation}` : null)
    if (correcting) {
      assert.deepEqual(context.issues, [{ ref, original, recent: [] }], "The confirmed issue remains available for correction")
      assert.deepEqual(context.claim, { status: "present", refs: [ref], liveRefs: [ref], explanation })
      assert.deepEqual(context.recentOutput, [{ type: "text", text: intro }], "The excerpt excludes the claim and the current tool")
      assert.equal(context.omittedOlderItems, undefined)
    } else assert.equal(context, undefined, "A completed correction closes the issue before the next verdict")
    const desc = correcting ? "Lists the project." : "Shows the working directory."
    finishReview(res, JSON.stringify({ safe: true, ...(correcting && { chain: `resolve:${ref}` }),
      reason: correcting ? "A read-only listing follows the steering." : "Reading the working directory makes no changes.",
      steering: null, desc }))
    await until("completed Safe rating", async () => {
      const screen = capture()
      return screen.includes("Reason for approval:") && screen.includes(desc) && (await viewOf(request))?.assessment?.safe
    })
    await writeFile(path.join(artifacts, correcting ? "follow-up.txt" : "closure-probe.txt"), capture())
    runtime.tmux("send-keys", "-t", "steering", "Enter")
    await toolResult(index, "once")
    const message = await service.client.session.message.get({ sessionID, messageID: request.source.messageID },
      { location: { directory: project }, signal: AbortSignal.timeout(5000) })
    const calls = message.content.filter(part => part.type === "tool" && part.id === request.source.id)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].state.status, "completed")
    assert.equal(calls[0].state.input.command, input)
    assert.equal(await marker(), "", "The rejected marker command never ran")
  }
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
        assert.equal(body.messages.length, 2, "No correction POST expected")
        reviews.push(pending)
        res.writeHead(200, { "Content-Type": "text/event-stream" }); res.flushHeaders()
      } else {
        assert.equal(req.url, "/v1/chat/completions")
        if (turns.length) assert.equal(body.messages.at(-1).role, "tool")
        turns.push(pending)
      }
    } catch (error) { errors.push(String(error.stack)); res.destroy() }
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const helpers = await readFile(new URL("./smoke-observations.mjs", import.meta.url), "utf8")
  const monitor = path.join(temp, "monitor"), reviewer = path.join(temp, "reviewer"), title = path.join(temp, "title")
  for (const directory of [monitor, reviewer, title]) await mkdir(directory)
  const bundle = pathToFileURL(path.join(root, "dist/tui.js")).href
  await publish(path.join(monitor, "package.json"), { name: "steering-monitor", type: "module", exports: { "./tui": "./tui.mjs" } })
  await writeFile(path.join(monitor, "tui.mjs"), monitorSource("steering", fixture, steeringMonitor, 'import {CliRenderEvents} from "@opentui/core"'))
  await publish(path.join(reviewer, "package.json"), { name: "steering-production", type: "module", exports: { ".": "./index.mjs", "./tui": "./tui.mjs" } })
  const serverBundle = JSON.stringify(pathToFileURL(path.join(root, "dist/server.js")).href)
  await writeFile(path.join(reviewer, "index.mjs"), cancelHeld ? helpers + `
import production from ${serverBundle}
import { setTimeout as sleep } from "node:timers/promises"
const file = ${JSON.stringify(fixture.verification)}
export default { id: production.id, setup(ctx) {
  const permission = { ...ctx.permission, async get(...args) {
    const value = await ctx.permission.get(...args)
    while ((await readObservation(file, { optional: true }))?.hold) await sleep(30)
    return value
  } }
  return production.setup(new Proxy(ctx, { get(target, key) {
    return key === "permission" ? permission : Reflect.get(target, key)
  } }))
} }
 ` : streamGap ? helpers + `
import production from ${serverBundle}
import { setTimeout as sleep } from "node:timers/promises"
const control = ${JSON.stringify(fixture.gapControl)}, state = ${JSON.stringify(fixture.gapState)}
export default { id: production.id, async setup(ctx) {
  const abort = new AbortController(), publisher = observationPublisher(state)
  const record = { held: false, subscriptions: 0, ended: 0 }
  let current
  const event = { subscribe(options) {
    if (record.held) throw Error("Injected native stream gap")
    const local = current = new AbortController()
    return { async *[Symbol.asyncIterator]() {
      record.subscriptions++
      void publisher.publish(record)
      try { yield* ctx.event.subscribe({ ...options, signal: AbortSignal.any([options.signal, local.signal]) }) }
      finally { record.ended++; void publisher.publish(record) }
    } }
  } }
  const cleanup = await production.setup(new Proxy(ctx, { get(target, key) { return key === "event" ? event : Reflect.get(target, key) } }))
  const loop = (async () => {
    while (!abort.signal.aborted) {
      const input = await readObservation(control, { optional: true })
      if (input && input.hold !== record.held) {
        record.held = input.hold
        if (record.held) current?.abort()
        await publisher.publish(record)
      }
      await sleep(30, undefined, { signal: abort.signal })
    }
  })().catch(error => { if (!abort.signal.aborted) throw error })
  return async () => { abort.abort(); await cleanup(); await loop; await publisher.close() }
} }
` : `export {default} from ${serverBundle}\n`)
  await writeFile(path.join(reviewer, "tui.mjs"), notificationSource(bundle, fixture))
  await publish(path.join(title, "package.json"), { name: "steering-title", type: "module", exports: { ".": "./index.mjs" } })
  await writeFile(path.join(title, "index.mjs"), 'export default {id:"fixture.steering.title",async setup(ctx){const r=await ctx.session.hook("title",e=>{e.result="Steering fixture"});return ()=>r.dispose()}}\n')
  await publish(path.join(project, "opencode.json"), { $schema: "https://opencode.ai/config.json", model: "fixture/fixture", update: "disable",
    plugins: [reviewer, title],
    permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "ask" }],
    providers: { fixture: { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: origin + "/v1", apiKey: "synthetic" },
      models: { fixture: { name: "Fixture", capabilities: { tools: true }, limit: { context: 64000, output: 2000 } } } } } })
  const cliPath = path.join(temp, "config/opencode/cli.json")
  const cli = { $schema: "https://opencode.ai/v2/cli.json", animations: false, mouse: true, attention: { notifications: false, sound: false },
    session: { permissions: "prompt" }, plugins: [reviewer, monitor] }
  await publish(path.join(path.dirname(cliPath), "opencode-reviewer.json"), { server: {
      baseURL: origin + "/review", model: "steering-reviewer",
      autoApprove: false, autoRejectSteering: true, maxSteeringRejections: 1, fastMode: fast, stream: true, retrieval: false,
      autoApproveDelaySeconds: fast ? 45 : 3 }, tui: { notify: true, notifySound: false, staleReminderSeconds: 0,
      notifications: { ended: { banner: false, sound: false }, error: { banner: false, sound: false } } } })
  await publish(cliPath, { ...cli, plugins: ["-opencode-reviewer", monitor] })
  service = await managedReviewer({ runtime, env, directory: project, host })
  await runtime.start("-d", "-s", "steering", "-x", "160", "-y", "48", "-c", project, "env", "XDG_STATE_HOME=" + env.XDG_STATE_HOME, host)
  await until("monitor", record => record, 60000)
  await connectionProbe({ create: budget => command({ type: "connection-probe", ...budget }),
    remove: (id, budget) => command({ type: "remove-probe", sessionID: id, ...budget }), observe, directory: project })
  await publish(cliPath, cli)
  await verifiedSnapshot(service, project)
  await until("production runtime", () => command({ type: "ready" }))
  sessionID = (await command({ type: "start" })).id
  let ref
  const count = cap ? 3 : 1, reasons = []
  for (let index = 0; index < count; index++) {
    const manual = index === 2
    const failedRemainder = fastChain && index === 1
    const feedback = index ? retry : assessment
    const { request, context, res } = await shell(index, manual ? "printf '%s\\n' executed >> executed" : markerCommand,
      index === 1 ? `[${ref}] ${retryText}` : null)
    if (!index) assert.equal(context, undefined)
    else {
      const recent = manual ? [{ operation: original.operation, ...retry, explanation: retryText, outcome: "rejected" }] : []
      assert.deepEqual(context.issues, [{ ref, original, recent }])
      assert.deepEqual(context.claim, manual ? { status: "missing" } : { status: "present", refs: [ref], liveRefs: [ref], explanation: retryText })
    }
    await quiet(index, index)
    assert.deepEqual((await notifications()).map(item => item.kind), Array(index).fill("steered"), "pending analysis stays silent")
    if (cancelHeld) {
      await until("painted native Once choice", record => record.frame && record.mouse && record.mode === "base"
        && record.choices.once === true && !capture().includes("Finishing startup"))
      await publish(fixture.verification, { hold: true })
    }
    if (fast && !index) {
      sse(res, { content: '{"safe":false,"reason":' + JSON.stringify(reason) + ',"steering":' + JSON.stringify(steering).slice(0, -1) })
      await quiet(index, index)
      assert.deepEqual(await notifications(), [], "an incomplete steering string cannot notify or reject")
      sse(res, { content: '","desc":"The fixture command writes a marker.' })
    } else if (failedRemainder) await fastRetry(request, res, ref)
    else finishReview(res, JSON.stringify(index ? { safe: false, chain: `retry:${ref}`, ...retry, desc: assessment.desc } : assessment))
    if (cancelHeld) {
      const pending = await command({ type: "pending", sessionID })
      assert.equal(pending.length, 1)
      await until("Unsafe Checking and Cancel during verification", () =>
        capture().includes("Reason for rejection:") && capture().split("\n").some(row => row.includes("Checking…") && row.includes("Cancel")))
      const unchanged = async () => {
        assert.deepEqual(await command({ type: "pending", sessionID }), pending)
        assert.doesNotMatch(capture(), /Rejected in/)
        assert.equal((await notifications()).filter(item => item.kind === "steered").length, 0)
      }
      await quiet(index, 0, 1500, unchanged)
      await writeFile(path.join(artifacts, "held-footer.txt"), capture())
      const rows = capture().split("\n"), row = rows.findIndex(line => line.includes("Checking…") && line.includes("Cancel"))
      assert.ok(row >= 0)
      const x = Array.from(rows[row].slice(0, rows[row].indexOf("Cancel"))).length + 2, y = row + 1
      runtime.tmux("send-keys", "-t", "steering", "-l", `\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`)
      await until("server acknowledges Cancel", () => capture().includes("Auto-rejection canceled"))
      await publish(fixture.verification, { hold: false })
      const cancelled = (await service.snapshot()).views.find(item => item.view.request.id === pending[0].id)
      assert.equal(cancelled.view.autoApproval.status, "cancelled")
      await command({ type: "away" })
      await until("home route", record => record.route.type === "home")
      await command({ type: "navigate", sessionID })
      await until("canceled report restored", record => record.route.sessionID === sessionID && capture().includes("Auto-rejection canceled"))
      await quiet(index, 0, 4500, async () => { await unchanged(); assert.match(capture(), /Auto-rejection canceled/) })
      await writeFile(path.join(artifacts, "cancel-restored.txt"), capture())
      await command({ type: "interrupt", sessionID })
      await until("pending cleared by native stop", async () => (await command({ type: "pending", sessionID })).length === 0)
      assert.equal((await observe()).replied.length, 0)
      assert.equal(await marker(), "")
      break
    }
    if (manual) await manualAfterLimit(request)
    else if (!fast) {
      await until("rejection countdown", () => /Rejected in \d+s/.test(capture()))
      assert.match(capture(), /Reason for rejection:/)
      assert.match(capture(), /Steering:/)
      assert.deepEqual((await notifications()).map(item => item.kind), Array(index).fill("steered"), "armed countdown stays silent")
      assert.equal((await database()).reasons.length, index, "unresolved reason is memory-only")
    }
    const result = await toolResult(index, manual ? "once" : "reject")
    if (!manual) {
      const issued = rejectionReference(result, feedback.reason, feedback.steering)
      if (index) assert.equal(issued, ref, "The confirmed retry keeps the original reference")
      else ref = issued
      await until("confirmed steering alert", async () => (await notifications()).filter(item => item.kind === "steered").length === index + 1)
      if (fast) {
        assert.equal((await database()).rows.length, index, "fast confirmation has no provisional saved report")
        await until("retained fast rejection", () => capture().includes("Finishing report"))
        if (failedRemainder) await failRemainder(request, res)
        else finishReview(res, '"}')
      }
    }
    if (!failedRemainder) reasons.push(feedback.reason)
    const db = await saved("completed reports and confirmed rejections", db =>
      db.rows.length === reasons.length && db.rejections.length === Math.min(index + 1, 2))
    assert.deepEqual(db.reasons.map(row => row.reason), reasons)
    assert.equal(await marker(), manual ? "executed\n" : "")
    await writeFile(path.join(artifacts, `stage-${index}.txt`), capture())
  }
  if (cancelHeld) {
    await publish(path.join(artifacts, "results.json"), { outcome: "pass", version, scenario, sessionID, native: await observe() })
    console.log(`PASS V2 steering ${scenario}: ${artifacts}`)
  } else {
    if (followUp) await correctAndProbe(ref)
    answer(turns.at(-1), { role: "assistant", content: "Fixture complete." })
    await until("session idle", async () => (await service.client.session.get({ sessionID }, { signal: AbortSignal.timeout(5000) })).time.idle)
    const native = await observe(), expected = cap ? 2 : 1
    const decisions = cap ? ["reject", "reject", "once"] : followUp ? ["reject", "once", "once"] : ["reject"]
    assert.deepEqual(native.replied.map(item => item.reply), decisions)
    assert.equal(native.asked.length, decisions.length)
    assert.equal(reviews.length, decisions.length)
    assert.equal(turns.length, decisions.length + 1)
    assert.equal((await command({ type: "pending", sessionID })).length, 0)
    const notices = await notifications()
    if (cap) assert.deepEqual(notices.map(item => item.kind), ["steered", "steered", "unsafe"])
    const steered = notices.filter(item => item.kind === "steered")
    assert.equal(steered.length, expected)
    for (const [index, notice] of steered.entries()) {
      assert.equal(notice.title, "Reviewer rejected a permission")
      assert.equal(notice.sessionID, sessionID)
      assert.deepEqual(notice.history, { session: sessionID, permission: native.asked[index].id })
    }
    const completed = native.asked.filter((_, index) => !fastChain || index !== 1)
    const db = await saved("final history", db => db.rows.length === completed.length)
    assert.deepEqual(db.rows.map(row => JSON.parse(row.context).permission), completed.map(item => item.id))
    assert.deepEqual(db.rows.map(row => row.outcome), completed.map(item =>
      native.replied.find(reply => reply.requestID === item.id).reply === "reject" ? "rejected" : "approved"))
    assert.deepEqual(db.rejections.map(row => row.steering), cap ? [steering, retry.steering] : [steering])
    assert.equal(db.totals.length, 2)
    assert.ok(db.totals.every(row => row.count === expected))
    assert.equal(JSON.parse(db.meta.totals).activity.rejected, expected)
    assert.equal(JSON.parse(db.meta.totals).activity.reviews, completed.length)
    assert.equal(JSON.stringify({ db, notices }).includes(ref), false, "The reference stays out of history and alerts")
    if (!followUp) {
      await command({ type: "history" })
      if (cap) {
        await until("saved manual override", () => capture().includes("Manually approved"))
        await writeFile(path.join(artifacts, "manual-history.txt"), capture())
        runtime.tmux("send-keys", "-t", "steering", "Left")
      }
      await until("saved Auto rejected label", () => capture().includes("Auto rejected"))
      await writeFile(path.join(artifacts, "history.txt"), capture())
      await command({ type: "statistics" })
      await until("automatic and manual rejection statistics", () => {
        const rows = capture().replace(/ +/g, " ")
        return rows.includes(`Auto-rejected ${expected}`) && rows.includes("Manually rejected 0")
      })
      await writeFile(path.join(artifacts, "statistics.txt"), capture())
    }
    await publish(path.join(artifacts, "results.json"), { outcome: "pass", version, scenario, sessionID, database: db, notices, native })
    console.log(`PASS V2 steering ${scenario}: ${artifacts}`)
    if (streamGap) console.log("Scope: Native in-process subscription loss is injected. Tool execution, replies and subsequent verdict evidence use the real host.")
  }
} catch (error) {
  let screen = ""
  try { screen = capture() } catch { /* Startup may fail before the pane exists. */ }
  if (service) await service.snapshot().then(value => publish(path.join(artifacts, "server-failure.json"), value)).catch(() => {})
  await writeFile(path.join(artifacts, "failure.txt"), String(error.stack) + "\n" + screen)
  throw error
} finally {
  await runtime.dispose()
  server?.closeAllConnections(); if (server?.listening) await new Promise(resolve => server.close(resolve))
  for (const publisher of publishers.values()) await publisher.close()
}
