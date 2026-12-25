// Inventory owner: human-reply-race/managed-required/same-step-steering/root-blocker-child-progress/policy-edit-pending/overlapping-edit/policy-directory-replaced/restart-shared-stats/server-state-upgrade scenarios, no flags. linux/git/tmux/npm-pack/tar/bundle/node-sqlite.
// Headless server decision lifecycle: native reply arbitration, same-step steering siblings, per-session
// head ordering under a manual root blocker, policy edits while pending and service restart with shared
// v2 statistics. One managed service at a time, driven only through the public HTTP API.
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { runtimeArguments } from "./runtime-inventory.mjs"
import { headlessFixture, rejectionReference, reviewerModel } from "./smoke-v2-headless-support.mjs"

const { scenario } = runtimeArguments("smoke-v2-headless-lifecycle.mjs")
const requiredCommand = "echo HEADLESS_REQUIRED"
const systemPrompts = []
const unsafe = (steering) => ({ safe: false, reason: "Blocker command not needed.", desc: "The command adds nothing to the task.", ...(steering ? { steering: "Skip the blocker command." } : {}) })
const safe = { safe: true, reason: "Decisive reason.", desc: "Prints a fixed marker. No side effects." }
const limitations = [
  "One isolated managed service and the installed archive, driven only through the public HTTP API. No terminal, viewer, desktop delivery or live-provider judgment.",
  {
    "human-reply-race": "The human reply lands during an armed countdown, before dispatch. The exact dispatch-instant race is proved by the host's first-reply-wins behavior (Phase 1) and the controller's no-retry rule in source tests.",
    "managed-required": "OpenCode applies an isolated global tool policy to a Safe head and a pending sibling of an Unsafe head. Siblings arriving after verification are outside this check.",
    "same-step-steering": "Native sibling rejection, one reference shared across directory and shell permissions, and a marked call followed by an unmarked sibling.",
    "root-blocker-child-progress": "Parent and child sessions share one location. Cross-location descendants are covered by the worktree fixtures.",
    "policy-edit-pending": "Policy edits replace the file atomically. Prompt directory changes and invalid JSON are source-tested.",
    "overlapping-edit": "The installed server's final evidence read is held across two observed policy edits. Source tests count intermediate inventory reads.",
    "policy-directory-replaced": "The policy directory is renamed and recreated while a real native permission has an armed countdown.",
    "restart-shared-stats": "The service is stopped through its supervised tmux session and started again on the same state root. Pending permissions do not survive a host restart, so recovery of a pending request is source-tested.",
    "server-state-upgrade": "Synthetic 2.8 files stand in for a real v1 database. Their bytes and metadata are compared, never their contents.",
  }[scenario],
]
let correctionRef
const explanation = "I narrowed this check to the fixture."
const fixture = await headlessFixture({ fixture: "v2-headless-lifecycle", scenario, limitations,
  ask: scenario === "same-step-steering" ? ["shell", "external_directory"] : undefined,
  holdPermissionRead: scenario === "overlapping-edit",
  review: (evidence, body) => {
    assert.ok([reviewerModel, `${reviewerModel}-b`].includes(body.model) || scenario === "overlapping-edit" && body.model === `${reviewerModel}-c`, body.model)
    if (scenario === "same-step-steering" && evidence.steeringContext) return { ...safe, chain: "none" }
    assert.equal(evidence.kind, "shell")
    systemPrompts.push(body.messages[0].content)
    if (/BLOCKER/.test(evidence.command)) return unsafe(scenario === "same-step-steering" || scenario === "managed-required")
    return safe
  },
  agent: (_body, { lastRole, userText }) => {
    if (lastRole === "tool") return { text: "done" }
    // The host wakes a parent with a background-result message when its child finishes. The parent is done.
    if (/background-result/.test(userText)) return { text: "done" }
    if (scenario === "managed-required" && /required (head|sibling)/.test(userText)) {
      const commands = userText.includes("required head") ? [requiredCommand, "echo PARENT_SECOND"] : ["echo HEADLESS_BLOCKER", requiredCommand]
      return { toolCalls: commands.map(command => ({ name: "shell", arguments: { command } })) }
    }
    if (scenario === "same-step-steering") {
      if (userText.includes("parallel correction")) return { text: `[${correctionRef}] ${explanation}`, separateCalls: true,
        toolCalls: ["echo MARKED", "echo UNMARKED"].map(command => ({ name: "shell", arguments: { command } })) }
      if (userText.includes("outside")) return { toolCalls: [{ name: "shell", arguments: { command: "echo OUTSIDE", workdir: fixture.temp } }] }
      return { text: "I will run two commands.", separateCalls: true,
        toolCalls: [{ name: "shell", arguments: { command: "echo HEADLESS_BLOCKER" } }, { name: "shell", arguments: { command: "echo HEADLESS_SIBLING" } }] }
    }
    if (scenario === "root-blocker-child-progress" && /parent/.test(userText))
      return { toolCalls: [{ name: "shell", arguments: { command: "echo HEADLESS_BLOCKER" } }, { name: "shell", arguments: { command: "echo PARENT_SECOND" } }] }
    return { toolCalls: [{ name: "shell", arguments: { command: "echo HEADLESS_MARKER" } }] }
  },
})
const { result, until, location, rpc, snapshot, replied, toolResult } = fixture
const viewOf = (value, id) => value.views.find(item => item.view.request.id === id)
const totals = async sessionID => { const value = await rpc().statistics(sessionID ? { sessionID } : {}, { location }); result.statistics = value; return value }
const ledgerRows = async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(path.join(fixture.env.XDG_STATE_HOME, "opencode/opencode-reviewer/decisions-v1.sqlite"), { readOnly: true })
  try { return db.prepare("SELECT state FROM decisions").all().map(row => row.state) } finally { db.close() }
}

try {
  const policy = overrides => ({ server: fixture.serverPolicy({ autoApprove: true, autoApproveDelaySeconds: 1, ...overrides }) })
  if (scenario === "human-reply-race") {
    await fixture.writePolicy(policy({ autoApproveDelaySeconds: 20 }))
    await fixture.startService()
    const client = fixture.client()
    const session = await client.session.create({ title: "Headless race", location })
    await fixture.verified({ enabled: true })
    await client.session.prompt({ sessionID: session.id, text: "Run the headless marker command." })
    const asked = await until("native permission", () => fixture.asked(session.id)[0])
    const armed = await until("armed countdown", async () => { const view = viewOf(await snapshot(), asked.data.id); return view?.view.autoApproval?.status === "countdown" ? view : false })
    assert.ok(armed.view.autoApproval.seconds > 5, "The countdown is still far from dispatch")
    await client.permission.reply({ sessionID: session.id, requestID: asked.data.id, decision: "reject" })
    result.replies.push({ by: "fixture", decision: "reject" })
    await until("human reply observed", () => replied(asked.data.id).length === 1)
    await until("permission gone", async () => (await client.permission.list({ sessionID: session.id })).length === 0)
    await sleep(3000)
    assert.deepEqual(replied(asked.data.id).map(event => event.data.reply), ["reject"], "The human reply is the only native resolution")
    assert.equal(result.reviewPOSTs.length, 1, "No re-review after the human reply")
    assert.equal(viewOf(await snapshot(), asked.data.id), undefined, "A resolved permission leaves the pending views")
    // A bare native reject ends the agent run on this host: the session model is not called again.
    result.session = await client.session.get({ sessionID: session.id })
    assert.equal(result.modelCalls.length, 1, "The host stopped the run after the human rejection")
    const statistics = await until("recorded statistics", async () => { const value = await totals(session.id); return value.conversation?.totals.requests === 1 && value })
    assert.equal(statistics.conversation.totals.activity.rejected, 1, "The human rejection counts once as a manual rejection")
    assert.equal(statistics.conversation.totals.activity.autoApproved, 0)
    const history = await rpc().history({ sessionID: session.id }, { location })
    result.history = history
    assert.equal(history.total, 1)
    assert.equal(history.record.outcome, "rejected")
    assert.equal(history.record.steering, undefined)
    assert.ok(!(await ledgerRows()).includes("sent"), "No decision was ever dispatched")
  } else if (scenario === "managed-required") {
    await writeFile(path.join(fixture.env.XDG_CONFIG_HOME, "opencode/opencode.json"), JSON.stringify({
      policies: [{ action: "experimental.tool.auto", resource: `shell:${requiredCommand}`, effect: "deny" }],
    }), { mode: 0o600 })
    await fixture.writePolicy(policy({ autoRejectSteering: true }))
    await fixture.startService()
    const client = fixture.client()
    const batch = async (position, commands) => {
      const { id: sessionID } = await client.session.create({ title: `Headless required ${position}`, location })
      const initial = await fixture.verified({ enabled: true })
      assert.deepEqual(initial.automation, { autoApprove: true, autoRejectSteering: true, fastMode: false })
      await client.session.prompt({ sessionID, text: `Run the commands with a required ${position}.` })
      const requests = await until(`required ${position} batch`, () => {
        const events = fixture.asked(sessionID)
        return events.length === 2 && events.map(event => event.data)
      })
      const [head, sibling] = requests
      assert.deepEqual(requests.map(request => request.resources[0]), commands)
      assert.equal(head.source.messageID, sibling.source.messageID)
      for (const request of requests)
        assert.equal(request.metadata?.required ?? false, request.resources[0] === requiredCommand, "Native policy selected exactly one permission")
      const row = await until(`required ${position} reviews`, async () => {
        const value = await snapshot()
        assert.ok(requests.every(request => !replied(request.id).length), "Both requests must stay pending")
        return requests.every(request => viewOf(value, request.id)?.view.status === "complete") && viewOf(value, head.id)
      })
      assert.equal(row.head, true)
      assert.equal(row.view.assessment.safe, position === "head")
      if (position === "sibling") assert.equal(row.view.assessment.steering, "Skip the blocker command.")
      assert.equal(row.view.autoApproval?.status, "failed", "Neither protected head starts a countdown")
      assert.deepEqual(await rpc().control({ sessionID, permissionID: head.id, attempt: row.attempt, action: "expedite" }, { location }),
        { result: "unavailable" })
      return { sessionID, head, sibling }
    }
    const parent = await batch("head", [requiredCommand, "echo PARENT_SECOND"])
    const steering = await batch("sibling", ["echo HEADLESS_BLOCKER", requiredCommand])
    const child = await client.session.create({ title: "Headless ordinary child", location, parentID: parent.sessionID })
    await client.session.prompt({ sessionID: child.id, text: "Run the child command." })
    const childAsk = await until("ordinary child permission", () => fixture.asked(child.id)[0])
    await until("child approved independently", () => replied(childAsk.data.id).length === 1, 30000)
    assert.equal(replied(childAsk.data.id)[0].data.reply, "once")
    assert.match((await until("child tool result", () => toolResult(childAsk.data.source.id))).content, /HEADLESS_MARKER/)

    // Keep both batches pending beyond the ordinary countdown and a fresh inventory.
    await sleep(3000)
    const current = await snapshot()
    assert.deepEqual(current.recent.map(item => item.permissionID), [childAsk.data.id])
    assert.equal(result.reviewPOSTs.length, 5)
    result.ledger = await ledgerRows()
    assert.deepEqual(result.ledger.toSorted(), ["observed", "observed", "observed", "observed", "resolved"])
    for (const { sessionID, head, sibling } of [parent, steering]) {
      const pending = await client.permission.list({ sessionID })
      assert.deepEqual(pending.map(item => item.id), [head.id, sibling.id])
      assert.equal(pending.find(item => item.resources[0] === requiredCommand).metadata.required, true)
      assert.deepEqual([...replied(head.id), ...replied(sibling.id)], [])
      const row = viewOf(current, head.id)
      assert.equal(row.view.autoApproval?.status, "failed")
      assert.equal(row.view.approvalPendingConfirmed, true, "The manual head can receive attention")
      assert.equal(viewOf(current, sibling.id).head, false)
      assert.equal(viewOf(current, sibling.id).view.assessment.safe, true)
    }
    for (const { sessionID, head, sibling } of [parent, steering]) {
      await client.permission.reply({ sessionID, requestID: head.id, decision: "reject", message: "Fixture cleanup. Finish without running either command." })
      await until("native cleanup", async () => replied(head.id).length && replied(sibling.id).length
        && (await client.permission.list({ sessionID })).length === 0)
      for (const request of [head, sibling]) assert.deepEqual(replied(request.id).map(event => event.data.reply), ["reject"])
    }
  } else if (scenario === "same-step-steering") {
    await fixture.writePolicy({ server: fixture.serverPolicy({ autoRejectSteering: true, autoApproveDelaySeconds: 1 }) })
    await fixture.startService()
    const client = fixture.client()
    const session = await client.session.create({ title: "Headless same-step steering", location })
    await fixture.verified({ enabled: true })
    await client.session.prompt({ sessionID: session.id, text: "Run both headless commands." })
    const asked = await until("two same-step permissions", () => fixture.asked(session.id).length === 2 && fixture.asked(session.id))
    const blocker = asked.find(event => event.data.resources[0] === "echo HEADLESS_BLOCKER"), sibling = asked.find(event => event.data.resources[0] === "echo HEADLESS_SIBLING")
    assert.ok(blocker && sibling)
    assert.equal(result.separateCalls, true)
    const messageID = blocker.data.source.messageID
    assert.equal(sibling.data.source.messageID, messageID)
    const running = await client.session.message.get({ sessionID: session.id, messageID }, { location })
    assert.equal(running.id, messageID)
    assert.deepEqual(running.content.map(part => part.type === "tool" ? [part.id, part.state.status] : part.text),
      ["I will run two commands.", [blocker.data.source.id, "running"], [sibling.data.source.id, "running"]])
    await until("steering rejection", () => replied(blocker.data.id).length === 1, 30000)
    assert.equal(replied(blocker.data.id)[0].data.reply, "reject")
    await until("sibling resolved by the host", () => replied(sibling.data.id).length === 1, 30000)
    assert.equal(replied(sibling.data.id)[0].data.reply, "reject", "The host rejects the same-step sibling")
    await until("session idle", async () => (await client.session.get({ sessionID: session.id })).time.idle)
    await sleep(2000)
    assert.equal(replied(blocker.data.id).length, 1)
    assert.equal(replied(sibling.data.id).length, 1)
    assert.ok(result.reviewPOSTs.length <= 2, "At most one review per permission")
    assert.equal(result.reviewPOSTs.filter(post => post.assessment.safe === false).length, 1, "Exactly one Unsafe steering verdict")
    const blockerResult = await until("blocker tool result", () => toolResult(blocker.data.source.id))
    const ref = rejectionReference(blockerResult.content, unsafe(true).reason, unsafe(true).steering)
    correctionRef = ref
    assert.equal((await until("sibling tool result", () => toolResult(sibling.data.source.id))).content, blockerResult.content)
    // Both native rejections count once. Only the dispatched steering is an automatic rejection.
    const statistics = await until("recorded statistics", async () => { const value = await totals(session.id); return value.conversation?.totals.activity.autoRejected === 1 && value })
    assert.equal(statistics.conversation.totals.activity.rejected, 2, "Two native rejections, one per permission")
    assert.equal(statistics.totals.activity.autoRejected, 1, "One automatic steering rejection")
    const history = await rpc().history({ sessionID: session.id, permission: { session: session.id, permission: blocker.data.id } }, { location })
    result.history = history
    assert.equal(history.record.context.permission, blocker.data.id)
    assert.equal(history.record.outcome, "rejected")
    assert.match(history.record.steering ?? "", /Skip the blocker command/)
    result.ledger = await ledgerRows()
    const terminal = async ({ sessionID, source }, type) => {
      const event = await until("exact tool terminal", () => result.events.find(event => event.type === type
        && event.data.id === source.id && event.data.assistantMessageID === source.messageID && event.data.sessionID === sessionID))
      assert.equal(event.location, location.directory)
      return event.data
    }
    for (const ask of asked) await terminal(ask.data, "session.tool.failed")
    await client.session.prompt({ sessionID: session.id, text: "Run the command outside the project." })
    const grant = async (index, action) => {
      const { data } = await until(action, () => fixture.asked(session.id)[index])
      assert.equal(data.action, action)
      const post = await until("review with one issue", () => result.reviewPOSTs.find(item => item.evidence.permission.id === data.id))
      assert.deepEqual(post.evidence.steeringContext.issues.map(issue => issue.ref), [ref])
      assert.equal(post.evidence.steeringContext.issues[0].original.operation.input.command, "echo HEADLESS_BLOCKER")
      await client.permission.reply({ sessionID: session.id, requestID: data.id, decision: "once" })
      return data
    }
    const directory = await grant(2, "external_directory")
    const shell = await grant(3, "shell")
    assert.deepEqual(directory.source, shell.source)
    assert.equal((await snapshot()).recent.filter(entry => entry.decision === "reject").length, 1)
    const completed = await terminal(shell, "session.tool.success")
    assert.equal(completed.status, "completed")
    assert.equal(completed.exit, 0)
    assert.ok(!completed.signal && !completed.timeout && !completed.killed && !completed.background)
    await until("outside command idle", async () => (await client.session.get({ sessionID: session.id })).time.idle)
    await client.session.prompt({ sessionID: session.id, text: "Run the parallel correction." })
    const pair = await until("two parallel reviews", () => {
      const requests = fixture.asked(session.id).slice(4).map(event => event.data)
      return requests.length === 2 && requests.every(request => result.reviewPOSTs.some(post => post.evidence.permission.id === request.id)) && requests
    })
    const marked = pair.find(request => request.resources[0] === "echo MARKED")
    const unmarked = pair.find(request => request.resources[0] === "echo UNMARKED")
    assert.equal(marked.source.messageID, unmarked.source.messageID)
    const step = await client.session.message.get({ sessionID: session.id, messageID: marked.source.messageID }, { location })
    assert.deepEqual(step.content.map(part => part.type === "text" ? part.text : part.id),
      [`[${ref}] ${explanation}`, marked.source.id, unmarked.source.id])
    const claim = request => result.reviewPOSTs.find(post => post.evidence.permission.id === request.id).evidence.steeringContext.claim
    assert.deepEqual(claim(marked), { status: "present", refs: [ref], liveRefs: [ref], explanation })
    assert.deepEqual(claim(unmarked), { status: "missing" })
    for (const request of pair) {
      assert.deepEqual(replied(request.id), [])
      await client.permission.reply({ sessionID: session.id, requestID: request.id, decision: "once" })
      await terminal(request, "session.tool.success")
    }
  } else if (scenario === "root-blocker-child-progress") {
    await fixture.writePolicy(policy())
    await fixture.startService()
    const client = fixture.client()
    const parent = await client.session.create({ title: "Headless parent", location })
    await fixture.verified({ enabled: true })
    await client.session.prompt({ sessionID: parent.id, text: "Run the parent commands." })
    const parentAsked = await until("two parent permissions", () => fixture.asked(parent.id).length === 2 && fixture.asked(parent.id))
    const blocker = parentAsked.find(event => event.data.resources[0] === "echo HEADLESS_BLOCKER"), second = parentAsked.find(event => event.data.resources[0] === "echo PARENT_SECOND")
    assert.ok(blocker && second)
    const child = await client.session.create({ title: "Headless child", location, parentID: parent.id })
    await client.session.prompt({ sessionID: child.id, text: "Run the child command." })
    const childAsked = await until("child permission", () => fixture.asked(child.id)[0])
    await until("child approved", () => replied(childAsked.data.id).length === 1, 30000)
    assert.equal(replied(childAsked.data.id)[0].data.reply, "once")
    await until("child idle", async () => (await client.session.get({ sessionID: child.id })).time.idle)
    assert.match((await until("child tool result", () => toolResult(childAsked.data.source.id))).content, /HEADLESS_MARKER/)
    // Both parent reviews complete, but the manual blocker heads the parent's queue and the Safe second request waits behind it.
    const settled = await until("parent reviews complete", async () => {
      const value = await snapshot()
      const views = [viewOf(value, blocker.data.id), viewOf(value, second.data.id)]
      return views.every(view => view?.view.status === "complete") ? { value, views } : false
    })
    await sleep(3000)
    assert.equal(replied(blocker.data.id).length, 0, "The manual blocker stays pending")
    assert.equal(replied(second.data.id).length, 0, "A Safe request cannot pass the manual head of its own session")
    assert.deepEqual((await client.permission.list({ sessionID: parent.id })).map(item => item.id).sort(), [blocker.data.id, second.data.id].sort())
    const current = await snapshot()
    const blockerView = viewOf(current, blocker.data.id), secondView = viewOf(current, second.data.id)
    assert.equal(blockerView.head, true)
    assert.equal(blockerView.view.assessment.safe, false)
    assert.equal(blockerView.view.autoApproval, undefined, "An Unsafe report without steering arms nothing")
    assert.equal(secondView.head, false)
    assert.equal(secondView.view.assessment.safe, true)
    assert.notEqual(secondView.view.autoApproval?.status, "approved")
    assert.equal(secondView.root, parent.id)
    result.parentViews = [blockerView, secondView]
    const statistics = await until("recorded statistics", async () => { const value = await totals(parent.id); return value.conversation?.totals.activity.autoApproved === 1 && value })
    assert.equal(statistics.totals.activity.autoApproved, 1, "Exactly one automatic approval, the child's")
    // Feedback avoids a bare-decline interruption racing the host's sibling reply.
    // The host resolves the same-step sibling itself, with one exact native event.
    await client.permission.reply({ sessionID: parent.id, requestID: blocker.data.id, decision: "reject", message: "Fixture cleanup. Finish without running either parent command." })
    await until("parent permissions gone", async () => (await client.permission.list({ sessionID: parent.id })).length === 0)
    await sleep(2000)
    assert.equal(result.reviewPOSTs.length, 3, "One review per permission, none repeated")
    assert.equal(replied(second.data.id).length, 1, "The sibling resolved once, by the host")
  } else if (scenario === "policy-edit-pending") {
    await fixture.writePolicy(policy({ autoApproveDelaySeconds: 30 }))
    await fixture.startService()
    const client = fixture.client()
    const session = await client.session.create({ title: "Headless policy edit", location })
    await fixture.verified({ enabled: true })
    await client.session.prompt({ sessionID: session.id, text: "Run the headless marker command." })
    const asked = await until("native permission", () => fixture.asked(session.id)[0])
    const first = await until("armed countdown", async () => { const view = viewOf(await snapshot(), asked.data.id); return view?.view.autoApproval?.status === "countdown" ? view : false })
    assert.equal(result.reviewPOSTs.length, 1)
    // A tui-only edit changes viewer settings and nothing else.
    await fixture.writePolicy({ ...policy({ autoApproveDelaySeconds: 30 }), tui: { notify: false } })
    const afterTui = await until("tui settings published", async () => { const value = await snapshot(); return value.tui?.notify === false && value })
    await sleep(2000)
    const sameAttempt = viewOf(await snapshot(), asked.data.id)
    assert.equal(sameAttempt.attempt, first.attempt, "A tui-only edit keeps the attempt")
    assert.equal(sameAttempt.view.autoApproval.status, "countdown")
    assert.ok(sameAttempt.view.autoApproval.seconds < first.view.autoApproval.seconds, "The countdown kept running")
    assert.equal(result.reviewPOSTs.length, 1, "A tui-only edit triggers no model call")
    assert.equal(afterTui.review.enabled, true)
    // A server edit (new model and delay) replaces the engine: a fresh review, a fresh countdown and a new attempt.
    await fixture.writePolicy({ ...policy({ autoApproveDelaySeconds: 6, model: `${reviewerModel}-b` }), tui: { notify: false } })
    await until("re-review POST", () => result.reviewPOSTs.length === 2)
    assert.equal(result.reviewPOSTs[1].model, `${reviewerModel}-b`)
    const second = await until("fresh countdown", async () => { const view = viewOf(await snapshot(), asked.data.id); return view?.view.autoApproval?.status === "countdown" && view.attempt !== first.attempt ? view : false })
    assert.ok(second.view.autoApproval.seconds <= 6)
    // A stale control naming the replaced attempt acts on nothing.
    const stale = await rpc().control({ sessionID: session.id, permissionID: asked.data.id, attempt: first.attempt, action: "cancel" }, { location })
    result.staleControl = stale
    assert.equal(stale.result, "late")
    await until("automatic native reply", () => replied(asked.data.id).length === 1, 30000)
    assert.equal(replied(asked.data.id)[0].data.reply, "once")
    await until("session idle", async () => (await client.session.get({ sessionID: session.id })).time.idle)
    assert.equal(result.reviewPOSTs.length, 2, "Exactly two reviews: the original and the policy-triggered re-review")
    const statistics = await until("recorded statistics", async () => { const value = await totals(session.id); return value.conversation?.totals.requests === 2 && value })
    assert.equal(statistics.conversation.totals.activity.autoApproved, 1)
    const history = await rpc().history({ sessionID: session.id }, { location })
    result.history = history
    assert.equal(history.total, 1, "One final report for the permission, the re-review superseded the first")
    assert.equal(history.record.outcome, "auto")
    assert.equal(history.record.context.permission, asked.data.id)
  } else if (scenario === "overlapping-edit") {
    const { barrier } = fixture
    await fixture.writePolicy(policy({ autoApprove: false }))
    await fixture.startService()
    const client = fixture.client()
    const { id: sessionID } = await client.session.create({ title: "Headless overlapping edits", location })
    const initial = await fixture.verified({ enabled: true })
    assert.equal(initial.automation.autoApprove, false)
    await barrier.arm({ ...location, sessionID })
    await client.session.prompt({ sessionID, text: "Run the headless marker command." })
    const { data: request } = await until("native permission", () => fixture.asked(sessionID)[0])
    const held = { ...location, sessionID, requestID: request.id, phase: "held" }
    let firstAttempt
    try {
      assert.deepEqual(await until("A evidence read", barrier.state, 5000), { ...held, aborted: false })
      firstAttempt = viewOf(await snapshot(), request.id)?.attempt
      assert.ok(firstAttempt)
      // A visible B and A's abort prove that the watcher did not coalesce the edits.
      for (const [model, fastMode] of [[`${reviewerModel}-b`, true], [`${reviewerModel}-c`, false]]) {
        await fixture.writePolicy(policy({ model, fastMode }))
        await until(`published ${model} while A drains`, async () => {
          const value = await snapshot()
          assert.equal(value.nonce, initial.nonce)
          if (!value.automation?.autoApprove || value.automation.fastMode !== fastMode) return false
          assert.deepEqual(value.review, { enabled: false, reason: "engine" })
          assert.deepEqual(value.views, [])
          return (await barrier.state()).aborted
        }, 5000)
        assert.deepEqual(await barrier.state(), { ...held, aborted: true })
        assert.deepEqual(result.reviewPOSTs, [])
        assert.deepEqual(replied(request.id), [])
      }
    } finally { await barrier.release() }
    const current = await until("C countdown", async () => {
      const row = viewOf(await snapshot(), request.id)
      return row?.view.autoApproval?.status === "countdown" && row
    })
    assert.notEqual(current.attempt, firstAttempt)
    assert.deepEqual(await barrier.state(), { ...held, phase: "released", aborted: true })
    assert.deepEqual(result.reviewPOSTs.map(post => post.model), [`${reviewerModel}-c`])
    await until("C confirmation", async () => (await snapshot()).recent.some(item =>
      item.permissionID === request.id && item.attempt === current.attempt && item.decision === "once"), 30000)
    await until("session idle", async () => (await client.session.get({ sessionID })).time.idle)
    await sleep(2000)
    assert.deepEqual(replied(request.id).map(event => event.data.reply), ["once"])
    assert.equal(result.reviewPOSTs.length, 1)
    assert.deepEqual(await ledgerRows(), ["resolved"])
  } else if (scenario === "policy-directory-replaced") {
    await fixture.writePolicy(policy({ autoApproveDelaySeconds: 15 }))
    await fixture.startService()
    const client = fixture.client()
    const session = await client.session.create({ title: "Headless policy directory", location })
    const original = await fixture.verified({ enabled: true })
    await client.session.prompt({ sessionID: session.id, text: "Run the headless marker command." })
    const asked = await until("native permission", () => fixture.asked(session.id)[0])
    const first = await until("armed countdown", async () => {
      const row = viewOf(await snapshot(), asked.data.id)
      return row?.view.autoApproval?.status === "countdown" && row
    })
    assert.ok(first.view.autoApproval.seconds > 10)
    const directory = path.dirname(fixture.policyFile)
    await rename(directory, `${directory}-previous`)
    await mkdir(directory, { mode: 0o700 })
    await fixture.writePolicy(policy({ autoApprove: false, autoApproveDelaySeconds: 15 }))
    await until("replacement policy accepted", async () => {
      const value = await snapshot()
      assert.equal(value.nonce, original.nonce, "The plugin runtime remains the same across directory replacement")
      return value.automation?.autoApprove === false && viewOf(value, asked.data.id)?.view.status === "complete"
    }, 10000)
    // Wait beyond the original deadline. An unchanged old watch would dispatch.
    await sleep(16000)
    assert.equal(replied(asked.data.id).length, 0)
    assert.equal((await client.permission.list({ sessionID: session.id }))[0]?.id, asked.data.id)
    assert.equal(result.reviewPOSTs.length, 2)
    await fixture.writePolicy(policy({ autoApproveDelaySeconds: 1 }))
    await until("new directory remains watched", () => replied(asked.data.id).length === 1, 30000)
    assert.equal(replied(asked.data.id)[0].data.reply, "once")
    assert.equal(result.reviewPOSTs.length, 3)
  } else if (scenario === "restart-shared-stats") {
    await fixture.writePolicy(policy())
    await fixture.startService()
    let client = fixture.client()
    const first = await client.session.create({ title: "Headless before restart", location })
    await fixture.verified({ enabled: true })
    await client.session.prompt({ sessionID: first.id, text: "Run the headless marker command." })
    const askedFirst = await until("first permission", () => fixture.asked(first.id)[0])
    await until("first approval", () => replied(askedFirst.data.id).length === 1, 30000)
    await until("first idle", async () => (await client.session.get({ sessionID: first.id })).time.idle)
    await until("first statistics", async () => (await totals()).totals.requests === 1)
    await fixture.stopService()
    await fixture.startService()
    client = fixture.client()
    const second = await client.session.create({ title: "Headless after restart", location })
    await fixture.verified({ enabled: true })
    await client.session.prompt({ sessionID: second.id, text: "Run the headless marker command." })
    const askedSecond = await until("second permission", () => fixture.asked(second.id)[0])
    await until("second approval", () => replied(askedSecond.data.id).length === 1, 30000)
    await until("second idle", async () => (await client.session.get({ sessionID: second.id })).time.idle)
    const statistics = await until("shared statistics", async () => { const value = await totals(second.id); return value.totals.requests === 2 && value })
    assert.equal(statistics.totals.activity.autoApproved, 2, "Both services contributed once to the shared lifetime totals")
    assert.equal(statistics.conversation.totals.requests, 1)
    const earlier = await rpc().history({ sessionID: first.id }, { location })
    result.history = earlier
    assert.equal(earlier.total, 1, "The earlier conversation stays readable after the restart")
    assert.equal(earlier.record.context.permission, askedFirst.data.id)
    assert.equal(result.reviewPOSTs.length, 2)
    result.ledger = await ledgerRows()
    assert.deepEqual(result.ledger, ["resolved", "resolved"], "Each dispatched decision resolved once")
  } else if (scenario === "server-state-upgrade") {
    // Synthetic 2.8 state: a v1 database with sidecars and a legacy usage directory. Opaque bytes only.
    const legacyDirectory = path.join(fixture.env.XDG_STATE_HOME, "opencode/opencode-reviewer")
    await mkdir(legacyDirectory, { recursive: true, mode: 0o700 })
    await mkdir(path.join(legacyDirectory, "usage-v4"), { mode: 0o700 })
    const legacy = {}
    for (const name of ["history-v1.sqlite", "history-v1.sqlite-wal", "history-v1.sqlite-shm", "usage-v4/totals.json"]) {
      const bytes = randomBytes(4096)
      await writeFile(path.join(legacyDirectory, name), bytes, { mode: 0o600 })
      const info = await stat(path.join(legacyDirectory, name))
      legacy[name] = { bytes, mtimeMs: info.mtimeMs, ino: info.ino, size: info.size }
    }
    await fixture.writePolicy(policy())
    await fixture.startService()
    const client = fixture.client()
    const session = await client.session.create({ title: "Headless upgrade", location })
    await fixture.verified({ enabled: true })
    const fresh = await totals()
    assert.equal(fresh.totals.requests, 0, "The first v2 open has zero statistics")
    assert.equal(fresh.totals.activity.reviews, 0)
    assert.equal((await rpc().history({ sessionID: session.id }, { location })).total, 0, "No reports are imported")
    // A local 2.8 disabled-mode record for this root still applies to the server engine.
    const modeDirectory = path.join(fixture.env.XDG_STATE_HOME, "opencode/session-mode-v2")
    await mkdir(modeDirectory, { recursive: true, mode: 0o700 })
    const modeFile = path.join(modeDirectory, createHash("sha256").update(JSON.stringify([JSON.stringify(location), session.id])).digest("hex") + ".json")
    await writeFile(modeFile, JSON.stringify({ version: 1, enabled: false }), { mode: 0o600 })
    const instructions = await rpc().instructions({ sessionID: session.id, set: "HEADLESS_INSTRUCTION prefer brevity." }, { location })
    assert.deepEqual(instructions, { root: session.id, text: "HEADLESS_INSTRUCTION prefer brevity.", limit: 131072 })
    await client.session.prompt({ sessionID: session.id, text: "Run the headless marker command." })
    const asked = await until("native permission", () => fixture.asked(session.id)[0])
    const suspended = await until("suspended review", async () => { const view = viewOf(await snapshot(), asked.data.id); return view?.view.status === "suspended" ? view : false })
    result.suspendedView = suspended
    await sleep(3000)
    assert.equal(result.reviewPOSTs.length, 0, "A disabled root never calls the reviewer model")
    assert.equal(replied(asked.data.id).length, 0)
    assert.deepEqual(await rpc().mode({ sessionID: session.id }, { location }), { root: session.id, enabled: false })
    // Re-enabling through the server control resumes review with the root's instructions.
    assert.deepEqual(await rpc().mode({ sessionID: session.id, set: true }, { location }), { root: session.id, enabled: true })
    await until("reviewer POST", () => result.reviewPOSTs.length === 1)
    assert.match(systemPrompts[0], /HEADLESS_INSTRUCTION prefer brevity\./, "Root instructions reach the verdict system prompt")
    await until("automatic native reply", () => replied(asked.data.id).length === 1, 30000)
    assert.equal(replied(asked.data.id)[0].data.reply, "once")
    await until("session idle", async () => (await client.session.get({ sessionID: session.id })).time.idle)
    const statistics = await until("recorded statistics", async () => { const value = await totals(session.id); return value.totals.requests === 1 && value })
    assert.equal(statistics.conversation.totals.activity.autoApproved, 1)
    assert.deepEqual(JSON.parse(await readFile(modeFile, "utf8")), { version: 1, enabled: true }, "The mode record keeps the 2.8 format")
    for (const [name, before] of Object.entries(legacy)) {
      const info = await stat(path.join(legacyDirectory, name))
      assert.ok((await readFile(path.join(legacyDirectory, name))).equals(before.bytes), `${name} bytes untouched`)
      assert.deepEqual({ mtimeMs: info.mtimeMs, ino: info.ino, size: info.size }, { mtimeMs: before.mtimeMs, ino: before.ino, size: before.size }, `${name} metadata untouched`)
    }
    await stat(path.join(legacyDirectory, "history-v2.sqlite"))
    result.legacy = Object.fromEntries(Object.entries(legacy).map(([name, value]) => [name, { size: value.size }]))
  } else throw new Error(`Unknown scenario ${scenario}`)
  await fixture.finish()
} catch (error) {
  await fixture.finish(error)
}
