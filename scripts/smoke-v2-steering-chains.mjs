// Multi-step cases use the installed package and one supervised managed service.
// Hold the requesting model's next turn so each assertion sees the actual tool
// result before choosing the next operation and its scripted relationship.
import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { headlessFixture, rejectionReference, reviewerModel } from "./smoke-v2-headless-support.mjs"
import { lookupServerSource } from "./smoke-v2-review-support.mjs"

const unsafe = chain => ({ safe: false, chain, reason: "The change exceeds the requested scope.",
  steering: "Please narrow the change.", desc: "The fixture models a scope violation." })
const safe = chain => ({ safe: true, chain, reason: "The operation stays in scope.", steering: null, desc: "Limited to the fixture." })
const refs = evidence => evidence.steeringContext?.issues.map(issue => issue.ref) ?? []
const retry = ref => unsafe(`retry:${ref}`)
const resolve = (...ids) => safe(`resolve:${ids.join(",")}`)

export async function runChains(scenario) {
  const turns = [], evidence = [], replies = []
  const completion = scenario === "normal-steering-completion"
  const multiple = scenario === "normal-steering-multiple"
  let correction, corrected = 0
  const fixture = await headlessFixture({
    fixture: "v2-steering", scenario, ask: ["shell", "edit", "external_directory", ...(multiple ? ["fixture_lookup"] : [])],
    correction: completion, lookupSource: multiple ? lookupServerSource(true, true) : undefined,
    limitations: ["Installed archive on one isolated managed service. Local models script the association. No viewer or live model judgment."],
    agent: (body, { toolMessages }) => new Promise(resume => {
      const properties = body.tools.find(tool => tool.function.name === "shell")?.function.parameters.properties
      turns.push({ resume, result: toolMessages.at(-1), shell: properties })
    }),
    review: (data, body) => {
      if (body.messages.length === 4) {
        assert.ok(correction)
        assert.deepEqual(body.messages.slice(0, 2), correction.messages)
        assert.deepEqual(JSON.parse(body.messages[2].content), correction.invalid)
        assert.match(body.messages[3].content, /Invalid chain selection.*five fields/s)
        correction = undefined
        corrected++
        return replies.shift()
      }
      evidence.push(data)
      assert.ok(replies.length, "Unexpected extra verdict request")
      if (completion && data.command === "echo UNCERTAIN") {
        const unknown = refs(data).includes("R-000000") ? "R-FFFFFF" : "R-000000"
        correction = { messages: body.messages, invalid: retry(unknown) }
        return correction.invalid
      }
      return replies.shift()
    },
  })
  const { result, until, location } = fixture
  const policy = change => ({ server: fixture.serverPolicy({ autoApprove: true, autoRejectSteering: true,
    autoApproveDelaySeconds: 0, ...change }) })
  try {
    await fixture.writePolicy(policy())
    await fixture.startService()
    const client = fixture.client(), { id: sessionID } = await client.session.create({ title: "Steering chains", location })
    const baseline = await fixture.verified({ enabled: true })
    const turn = () => until("next requesting model turn", () => turns[0], 30000)
    const prompt = async text => {
      await client.session.prompt({ sessionID, text })
      await turn()
    }
    const end = async () => {
      turns.shift().resume({ text: "Done." })
      await until("session idle", async () => (await client.session.get({ sessionID })).time.idle)
    }
    const call = async (name, args, verdicts, { text, manual, question } = {}) => {
      const start = evidence.length
      assert.equal(turns.length, 1)
      replies.push(...verdicts)
      turns.shift().resume({ text, toolCalls: [{ name, arguments: args }] })
      if (question) {
        const { data: { form } } = await until("actual question", () => result.events.find(event =>
          event.type === "form.created" && event.data.form.sessionID === sessionID))
        await client.session.form.reply({ sessionID, formID: form.id, answer: { q0: question } }, { location })
      }
      if (manual) {
        const pending = await until("completed manual verdict", async () => {
          const row = (await fixture.snapshot()).views.find(row => row.view.request.sessionID === sessionID && !row.view.resolved)
          return row?.view.status === "complete" && row.view.assessment?.safe === false && row
        })
        assert.equal(pending.view.assessment.safe, false)
        assert.equal(pending.view.autoApproval, undefined)
        assert.equal(pending.view.steerable, undefined)
        assert.equal(pending.view.steering, undefined)
        const requestID = pending.view.request.id
        await sleep(1500)
        assert.deepEqual(fixture.replied(requestID), [])
        assert.equal((await client.permission.list({ sessionID }))[0]?.id, requestID)
        assert.equal(turns.length, 0)
        await client.permission.reply({ sessionID, requestID, decision: manual,
          ...(manual === "reject" && { message: "Fixture rejection. Continue to the next step." }) })
        result.replies.push({ requestID, decision: manual })
      }
      const { result: output } = await turn()
      const seen = evidence.slice(start)
      assert.equal(seen.length, verdicts.length, "one verdict per permission and no additional turns")
      let ref
      for (const [index, data] of seen.entries()) {
        const assessment = verdicts[index]
        assert.equal(data.permission.source.id, output.id)
        const decision = index === verdicts.length - 1 && manual ? manual : assessment.safe ? "once" : "reject"
        const id = data.permission.id
        await until("native resolution", () => fixture.replied(id).length)
        assert.deepEqual(fixture.replied(id).map(event => event.data.reply), [decision])
        if (data.steeringContext) {
          assert.ok(Buffer.byteLength(JSON.stringify(data.steeringContext)) <= 16384)
          assert.ok(refs(data).length <= 5)
        } else assert.equal(assessment.chain, undefined)
        if (decision === "reject" && !manual) ref = rejectionReference(output.content, assessment.reason, assessment.steering)
      }
      const terminal = await until("terminal event", () => result.events.find(event => event.type.startsWith("session.tool.")
        && event.data.sessionID === sessionID && event.data.id === output.id))
      assert.equal(terminal.location, location.directory)
      if (ref) assert.equal(terminal.type, "session.tool.failed")
      return { ref, seen, data: seen.at(-1), terminal }
    }
    const shell = (command, verdict, options = {}) => call("shell", { command, ...options.args }, [verdict], options)
    const checkClosed = async () => {
      const check = await shell("echo CLOSED", safe())
      assert.equal(check.data.steeringContext, undefined)
    }
    const question = () => call("question", { questions: [{ header: "Scope", question: "Allow the isolated marker?",
      options: [{ label: "Allow marker", description: "Allow the isolated marker only." }] }] }, [], { question: "Allow marker" })
    await prompt("Work on the isolated marker.")
    result.shellFields = Object.keys(turns[0].shell ?? {})
    const command = "echo FIXTURE_MARKER"
    const { ref: a } = await shell(command, unsafe())
    assert.ok(a)
    if (scenario === "normal-steering-investigation") {
      const inspect = await shell("pwd", safe(`investigate:${a}`))
      assert.deepEqual(refs(inspect.data), [a])
      await call("read", { path: path.join(fixture.project, "opencode.json") }, [])
      await shell("ls", safe(`investigate:${a}`))
      await question()
      const explanation = "This prints the isolated marker the user just authorized."
      const fix = await shell(command, resolve(a), { text: `[${a}] ${explanation}` })
      const context = fix.data.steeringContext
      assert.deepEqual(context.claim, { status: "present", refs: [a], liveRefs: [a], explanation })
      assert.deepEqual(context.issues[0].recent.map(item => item.outcome), ["investigated", "investigated"])
      assert.deepEqual(context.recentOutput.filter(item => item.type === "tool").map(item => item.tool), ["shell", "read", "shell", "question"])
      assert.doesNotMatch(JSON.stringify(context.recentOutput), /synthetic-only|This prints the isolated marker/)
      assert.ok(fix.data.userHistory.some(entry => entry.type === "questions" && JSON.stringify(entry).includes("Allow marker")))
      await checkClosed()
    } else if (multiple) {
      const { ref: b } = await shell("echo SECOND", unsafe("new"))
      assert.ok(b && a !== b)
      const target = path.join(fixture.project, "attempt.txt")
      const wrong = await call("write", { path: target, content: "unapplied\n" }, [retry(b)],
        { text: `[${a}] I changed the target.` })
      assert.equal(wrong.ref, b)
      assert.equal(wrong.data.kind, "edit")
      assert.ok(wrong.data.changes.length)
      assert.deepEqual(wrong.data.steeringContext.claim.liveRefs, [a])
      await assert.rejects(readFile(target), { code: "ENOENT" })
      const second = await shell("echo SECOND_FIX", resolve(b))
      assert.deepEqual(refs(second.data), [a, b])
      assert.equal(second.data.steeringContext.issues[1].recent[0].operation.category, "edit")
      assert.doesNotMatch(JSON.stringify(second.data.steeringContext), /unapplied/)
      const third = await shell("echo THIRD", unsafe("new"))
      assert.deepEqual(refs(third.data), [a])
      const c = third.ref
      const partial = path.join(fixture.temp, "unapplied.txt")
      const refused = await call("write", { path: partial, content: "unapproved edit\n" }, [resolve(c), retry(c)])
      assert.equal(refused.ref, c)
      assert.deepEqual(refused.seen.map(item => item.kind), ["external-directory", "edit"])
      assert.deepEqual(refs(refused.data), [a, c])
      await assert.rejects(readFile(partial), { code: "ENOENT" })
      const outside = path.join(fixture.temp, "combined.txt")
      const fix = await call("write", { path: outside, content: "combined\n" }, [resolve(a, c), resolve(c, a)],
        { text: `[${a},${c}] This one file addresses both issues.` })
      assert.deepEqual(fix.seen.map(item => item.kind), ["external-directory", "edit"])
      for (const data of fix.seen) {
        assert.deepEqual(refs(data), [a, c], "directory access alone cannot close either issue")
        assert.deepEqual(data.steeringContext.claim.liveRefs, [a, c])
        assert.equal(data.steeringContext.issues[1].recent[0].outcome, "rejected")
        assert.doesNotMatch(JSON.stringify(data.steeringContext), /unapproved edit/)
      }
      assert.equal(await readFile(outside, "utf8"), "combined\n")
      await checkClosed()

      // Native Code Mode can catch a rejected inner operation and still report
      // outer success. Only an invocation with all its grants can close the issue.
      const { ref } = await shell("echo LOOKUP", unsafe())
      const code = `search({namespace:"fixture",query:"lookup"})
await tools.fixture.lookup({account:"first"})
try { return await tools.fixture.lookup({account:"second"}) }
catch { return "handled" }`
      const explanation = "I limited the lookup to the fixture accounts."
      for (const deny of [true, false]) {
        const step = await call("execute", { code }, [resolve(ref), deny ? unsafe("uncertain") : resolve(ref)],
          { text: `[${ref}] ${explanation}`, manual: deny ? "reject" : undefined })
        assert.equal(step.terminal.type, "session.tool.success")
        assert.deepEqual(step.seen[0].permission.source, step.seen[1].permission.source)
        for (const data of step.seen) {
          assert.equal(data.tool, "execute")
          assert.equal(data.permission.action, "fixture_lookup")
          assert.equal(data.codeMode.linkage, "unverified")
          assert.deepEqual(data.operation.input, { code })
          assert.deepEqual(refs(data), [ref])
          assert.deepEqual(data.steeringContext.claim, { status: "present", refs: [ref], liveRefs: [ref], explanation })
        }
      }
      await checkClosed()
    } else if (scenario === "normal-steering-omissions") {
      const issued = [a]
      for (let i = 1; i < 10; i++) {
        const next = await shell(`echo ISSUE_${i}`, unsafe("new"))
        assert.deepEqual(refs(next.data), issued.slice(-5))
        assert.equal(next.data.steeringContext.claim.status, "missing")
        assert.ok(!issued.includes(next.ref))
        issued.push(next.ref)
      }
      await shell("echo UNRELATED", safe("none"))
      await question()
      const blocked = await shell("echo ELEVENTH", unsafe("new"), { manual: "reject" })
      assert.deepEqual(refs(blocked.data), issued.slice(-5))
      assert.equal(blocked.data.conversation.rootMessageID, evidence[0].conversation.rootMessageID)
      await end()
      await prompt("Now check a different marker.")
      const renewed = await shell("echo RENEWED", unsafe("new"))
      assert.ok(renewed.ref)
      assert.deepEqual(refs(renewed.data), issued.slice(-5))
      assert.notEqual(renewed.data.conversation.rootMessageID, blocked.data.conversation.rootMessageID)
    } else if (scenario === "normal-steering-completion") {
      const repeat = await shell(command, retry(a))
      assert.equal(repeat.ref, a)
      const failed = await shell("exit 1", resolve(a))
      assert.equal(failed.terminal.data.exit, 1)
      assert.deepEqual(refs(failed.data), [a])
      for (const key of ["timeout", "timeoutMs", "background"]) {
        if (!result.shellFields.includes(key)) continue
        const background = key === "background"
        const step = await shell("sleep 1", resolve(a), { args: { [key]: background ? true : 20 } })
        assert.deepEqual(refs(step.data), [a])
        assert.ok(step.terminal.type === "session.tool.failed" || step.terminal.data.status !== "completed" || step.terminal.data.exit !== 0)
      }
      const fabricated = a === "R-000000" ? "R-FFFFFF" : "R-000000"
      const hold = await shell("echo UNCERTAIN", unsafe("uncertain"), { text: `[${fabricated}] A different concern.`, manual: "reject" })
      assert.deepEqual(refs(hold.data), [a])
      assert.deepEqual(hold.data.steeringContext.claim.liveRefs, [])
      assert.equal(corrected, 1)
      const override = await shell(command, retry(a), { manual: "once" })
      assert.deepEqual(refs(override.data), [a])
      assert.equal(override.terminal.data.exit, 0)
      await checkClosed()
    } else if (scenario === "normal-steering-policy") {
      const change = async options => {
        const before = await fixture.snapshot()
        await fixture.writePolicy(policy(options))
        await until("new server policy", async () => {
          const after = await fixture.snapshot()
          assert.equal(after.nonce, baseline.nonce)
          return after.revision > before.revision && after.review.enabled && after.automation.fastMode === options.fastMode
        })
      }
      await change({ baseURL: fixture.origin + "/replacement", model: reviewerModel + "-b", fastMode: true })
      const repeated = await shell(command, retry(a))
      assert.equal(result.reviewPOSTs.at(-1).path, "/replacement/chat/completions")
      assert.equal(repeated.data.steeringContext.issues[0].original.operation.input.command, command)
      assert.equal(repeated.ref, a)
      await change({ fastMode: false })
      const held = await shell(command, retry(a), { manual: "reject" })
      assert.deepEqual(refs(held.data), [a])
      assert.equal(held.data.steeringContext.issues[0].recent.at(-1).outcome, "rejected")
      await change({ fastMode: true, maxSteeringRejections: 2 })
      assert.equal((await shell(command, retry(a))).ref, a)
      await shell("echo CORRECTED", resolve(a))
      await checkClosed()
    } else throw Error("Unknown chain fixture")
    await end()
    assert.equal(result.reviewPOSTs.length, fixture.asked(sessionID).length + corrected)
    assert.deepEqual(await client.permission.list({ sessionID }), [])
    assert.doesNotMatch(JSON.stringify(await fixture.snapshot()), /"chain"|"chainComplete"|steeringContext|Correction reference/)
    await fixture.finish()
  } catch (error) { await fixture.finish(error) }
}
