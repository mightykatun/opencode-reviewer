import assert from "node:assert/strict"
import { test } from "node:test"
import type { OpenCodeClient } from "@opencode/client"
import { evaluateHostReview, prepareChainReview } from "../src/host-evaluate.js"
import { collectHostOperation } from "../src/host-evidence.js"
import { FileAccess, type FileIO } from "../src/file-access.js"
import { parseConfig } from "../src/config.js"
import { readHostInvocation, snapshotRequest } from "../src/host-request.js"
import { BUILTIN_PROMPTS } from "../src/prompts.js"
import type { ReviewAttemptEvent } from "../src/types.js"
import { SteeringChains, type ChainHandle, type ChainSnapshot } from "../src/steering-chains.js"
import { directCompanionAccess } from "../src/companion-access.js"
import { companionDouble } from "./review-fixtures.js"

const scope = { epoch: "10000000-1000-4000-8000-100000000000", location: { directory: "/server/project" } }
const project = { id: "project", directory: "/server", canonical: "/server" }
const raw = { id: "permission", sessionID: "session", action: "edit", resources: ["target.txt"], source: { type: "tool", messageID: "assistant", id: "call" },
  metadata: { files: [{ file: "target.txt", status: "modified", patch: "@@ -1 +1 @@\n-old\n+new\n" }] } }
const input = { path: "target.txt", content: "new\n" }
const config = () => parseConfig({ baseURL: "http://127.0.0.1:40999/v1", model: "reviewer", stream: false, retrieval: false })

function fixture() {
  const snapshot = snapshotRequest(raw, scope)!
  const invocation = readHostInvocation({ sessionID: "session", assistantID: "assistant", callID: "call", tool: "write", input, ...scope, project })!
  const calls: string[] = [], posts: any[] = []
  const state = { missing: false, invalidEvidence: false, response: '{"safe":true,"reason":"Decisive reason.","desc":"A bounded isolated text replacement."}' }
  const io = new FileAccess({ open: async () => { throw Error("Edits must not read files") }, realpath: async () => { throw Error("Edits must not resolve files") } } as unknown as FileIO)
  const server = companionDouble(scope, project, async (ids, signal, collection) => {
    assert.deepEqual(ids, { requestID: raw.id, sessionID: raw.sessionID })
    calls.push(collection ? "evidence" : "invocation")
    if (state.missing) return null
    const result = collection && await collectHostOperation({ snapshot, invocation }, collection.options, signal, io)
    if (state.invalidEvidence && result?.status === "ready") result.evidence.kind = "shell"
    return { snapshot, invocation, result }
  })
  const client = {
    session: { get: async () => ({ id: "session", projectID: project.id, location: scope.location }),
      message: { get: async () => ({ id: "assistant", type: "assistant", content: [{ type: "text", text: "[R-012345] I narrowed the edit." },
        { id: "call", type: "tool", name: "write", state: { status: "running", input } }] }) } },
    message: { list: async () => ({ data: [{ id: "root-user", type: "user", text: "Update the isolated target.txt" },
      { id: "earlier-user", type: "user", text: "Only touch files inside /server/project." }], cursor: {} }) },
    permission: { get: async () => raw, reply: async () => { throw Error("Advisory evaluation cannot write a permission reply") } },
  }
  const fetcher: typeof fetch = async (_url, init) => {
    calls.push("POST")
    posts.push(JSON.parse(String(init?.body)))
    return Response.json({ choices: [{ message: { role: "assistant", content: state.response }, finish_reason: "stop" }] })
  }
  return { client: client as unknown as OpenCodeClient, access: directCompanionAccess(server), snapshot, calls, posts, state, fetcher }
}

test("native evaluation sends exact V2 evidence as data under the correct guidance, not a fabricated legacy request", async () => {
  const f = fixture(), events: string[] = []
  const result = await evaluateHostReview(f.client, f.snapshot, config(), BUILTIN_PROMPTS, new AbortController().signal,
    () => { events.push("identified") }, { access: f.access, fetcher: f.fetcher })
  assert.equal(result?.safe, true)
  assert.deepEqual(events, ["identified"])
  assert.deepEqual(f.calls, ["invocation", "evidence", "POST"])
  const [system, user] = f.posts[0].messages
  assert.match(system.content, /permission\.action="edit"/)
  assert.match(system.content, /conversation\.root/)
  assert.match(system.content, /userHistory is the same conversation's history, oldest first, as typed entries/)
  assert.match(system.content, /the most recent statement wins every conflict/)
  const data = JSON.parse(user.content)
  assert.deepEqual(data.userHistory, [{ type: "prompt", text: "Only touch files inside /server/project." }, { type: "latest-prompt" }])
  assert.equal(data.permission.action, "edit")
  assert.deepEqual(data.permission.resources, ["target.txt"])
  assert.deepEqual(data.permission.source, { assistantID: "assistant", id: "call" })
  assert.equal(data.permission.type, undefined)
  assert.equal(data.permission.patterns, undefined)
  assert.equal(data.userPrompt, "Update the isolated target.txt")
  assert.equal(data.operation.input.path, "target.txt")
  assert.equal(data.changes[0].patch, raw.metadata.files[0]!.patch)
  assert.equal(data.session, undefined)
  assert.equal(data.location.directory, scope.location.directory)
})

test("disabled evidence skips review while missed capture stays visibly unavailable without a model POST", async () => {
  for (const missing of [false, true]) {
    const f = fixture()
    f.state.missing = missing
    let identified = false, observed = false, prepared = false
    const evaluation = evaluateHostReview(f.client, f.snapshot, { ...config(), reviewEdits: missing, autoRejectSteering: true }, BUILTIN_PROMPTS,
      new AbortController().signal, () => { identified = true }, { access: f.access, fetcher: f.fetcher,
        prepareSteering: async () => { prepared = true; return undefined },
        observeEvidence: () => { observed = true; return { review: "must-not-exist" } } })
    if (missing) await assert.rejects(evaluation, /Exact operation evidence unavailable/)
    else assert.equal(await evaluation, null)
    assert.equal(identified, false)
    assert.equal(observed, false)
    assert.equal(prepared, false)
    assert.equal(f.posts.length, 0)
  }
})

test("native accounting observation is created after ready evidence validation and keeps exact execution identity", async () => {
  const f = fixture(), attempts: ReviewAttemptEvent[] = []
  const result = await evaluateHostReview(f.client, f.snapshot, config(), BUILTIN_PROMPTS, new AbortController().signal,
    () => { f.calls.push("identified") }, { access: f.access, fetcher: f.fetcher, observeEvidence: evidence => {
      f.calls.push("observation")
      assert.equal(evidence.kind, "edit")
      assert.deepEqual(evidence.permission.source, { assistantID: "assistant", id: "call" })
      assert.equal(evidence.userPrompt, "Update the isolated target.txt")
      return { review: "controller-execution", observe: event => { attempts.push(event) } }
    } })
  assert.deepEqual(f.calls, ["invocation", "evidence", "identified", "observation", "POST"])
  assert.equal(result?.metadata?.review, "controller-execution")
  assert.equal(result?.metadata?.kind, "edit")
  assert.deepEqual(attempts.map(event => [event.type, event.review]), [
    ["dispatched", "controller-execution"], ["finalized", "controller-execution"],
  ])
  assert.equal(f.posts[0].messages.some((message: any) => message.content.includes("controller-execution")), false)
})

test("invalid native evidence never creates an accounting observation", async () => {
  const f = fixture()
  f.state.invalidEvidence = true
  let observed = false, identified = false
  await assert.rejects(evaluateHostReview(f.client, f.snapshot, config(), BUILTIN_PROMPTS, new AbortController().signal,
    () => { identified = true }, { access: f.access, fetcher: f.fetcher, observeEvidence: () => { observed = true; return { review: "invalid" } } }),
    /Exact operation evidence unavailable/)
  assert.equal(identified, false)
  assert.equal(observed, false)
  assert.equal(f.posts.length, 0)
})

for (const behavior of ["factory-throw", "observer-throw", "observer-reject"] as const)
  test(`native accounting ${behavior} cannot change the assessment`, async () => {
    const f = fixture()
    const result = await evaluateHostReview(f.client, f.snapshot, config(), BUILTIN_PROMPTS, new AbortController().signal,
      () => {}, { access: f.access, fetcher: f.fetcher, observeEvidence: () => {
        if (behavior === "factory-throw") throw Error("observational setup failure")
        return { review: "execution", observe: () => {
          if (behavior === "observer-throw") throw Error("observational delivery failure")
          return Promise.reject(Error("observational delivery failure"))
        } }
      } })
    assert.equal(result?.safe, true)
    assert.equal(result?.desc, "A bounded isolated text replacement.")
    assert.equal(f.posts.length, 1)
  })

test("native format correction retains byte-exact initial evidence and the failed assessment", async () => {
  const f = fixture()
  let posted = 0
  const fetcher: typeof fetch = async (_url, init) => {
    f.posts.push(JSON.parse(String(init?.body)))
    return Response.json({ choices: [{ message: { content: posted++ ? '{"safe":true,"reason":"Decisive reason.","desc":"Bounded replacement."}' : "invalid assessment" }, finish_reason: "stop" }] })
  }
  assert.equal((await evaluateHostReview(f.client, f.snapshot, config(), BUILTIN_PROMPTS, new AbortController().signal, () => {}, { access: f.access, fetcher }))?.safe, true)
  assert.equal(f.posts.length, 2)
  assert.equal(f.posts[1].messages[1].content, f.posts[0].messages[1].content)
  assert.deepEqual(f.posts[1].messages[2], { role: "assistant", content: "invalid assessment" })
})

test("pre-dispatch cancellation starts no native evidence read, and late reviewer response remains physically owned", async () => {
  const f = fixture(), abort = new AbortController()
  abort.abort()
  await assert.rejects(evaluateHostReview(f.client, f.snapshot, config(), BUILTIN_PROMPTS, abort.signal, () => {}, { access: f.access, fetcher: f.fetcher }))
  assert.deepEqual(f.calls, [])
  let dispatched!: () => void, resolve!: (response: Response) => void, canceled = false
  const started = new Promise<void>(yes => { dispatched = yes }), live = new AbortController()
  const evaluation = evaluateHostReview(f.client, f.snapshot, config(), BUILTIN_PROMPTS, live.signal, () => {}, {
    access: f.access,
    fetcher: async () => { dispatched(); return new Promise(yes => { resolve = yes }) },
  })
  await started
  live.abort()
  await assert.rejects(evaluation)
  let settled = false
  const cleanup = evaluation.settled!.then(() => { settled = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  resolve(new Response(new ReadableStream({ cancel() { canceled = true } })))
  await cleanup
  assert.equal(canceled, true)
})

test("an open shell concern can reach an edit verdict without reaching retrieval", async () => {
  const issues: ChainSnapshot["issues"] = [{ ref: "R-012345", original: { reason: "Too broad.",
    operation: { category: "shell", tool: "shell", input: { command: "rm all.txt" } } }, recent: [] }]
  for (const retrieval of [false, true]) {
    const f = fixture()
    f.state.response = JSON.stringify({ safe: true, chain: "resolve:R-012345", reason: "Narrow scope.", desc: "Writes just one file." })
    let posts = 0, retrievalPosts = 0
    const fetcher: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body))
      if (body.tools) {
        retrievalPosts++
        assert.doesNotMatch(String(init?.body), /steeringContext|Too broad|R-012345/, "retrieval never sees the follow-up")
        return Response.json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: `f${posts++}`, type: "function",
          function: { name: "finish", arguments: '{"items":[]}' } }] }, finish_reason: "tool_calls" }] })
      }
      return f.fetcher(url, init)
    }
    const value = parseConfig({ baseURL: "http://127.0.0.1:40999/v1", model: "reviewer", stream: false, retrieval, retrievalKinds: { edit: true }, autoRejectSteering: true })
    await evaluateHostReview(f.client, f.snapshot, value, BUILTIN_PROMPTS, new AbortController().signal, () => {}, { access: f.access, fetcher,
      observeEvidence: () => { throw Error("accounting unavailable") },
      prepareSteering: async (evidence, invocation, claim) => {
        assert.equal(evidence.conversation.rootMessageID, "root-user")
        assert.equal(invocation.callID, "call")
        return { claim, issues, boundaries: [{ assistantID: "earlier", callID: "rejected" }] }
      } })
    assert.equal(retrievalPosts > 0, retrieval)
    const [system, user] = f.posts.at(-1).messages
    assert.match(system.content, /steeringContext describes open issues/)
    const context = JSON.parse(user.content).steeringContext
    assert.deepEqual(context.issues, issues)
    assert.deepEqual(context.claim.refs, ["R-012345"])
    assert.equal(context.claim.explanation, "I narrowed the edit.")
    assert.ok(context.limitations.length, "unavailable excerpt keeps stored summaries")
    assert.equal(f.posts.length, 1)
  }
})

test("five issues share one optional walk, no issues and failed tracking add none", async () => {
  for (const count of [0, 5, "failed", "disabled"] as const) {
    const f = fixture(), client = f.client as any, list = client.message.list
    let reads = 0, preparations = 0
    client.message.list = async (query: { type: string }) => {
      if (query.type !== "assistant") return list(query)
      reads++
      return { data: [], cursor: {} }
    }
    if (count === 5) f.state.response = JSON.stringify({ safe: true, chain: "none", reason: "Bounded.", desc: "Isolated." })
    const result = await evaluateHostReview(f.client, f.snapshot, { ...config(), autoRejectSteering: count !== "disabled" },
      BUILTIN_PROMPTS, new AbortController().signal, () => {}, { access: f.access, fetcher: f.fetcher,
        prepareSteering: async (_, __, claim) => {
          preparations++
          if (typeof count !== "number") throw Error("no tracking")
          const issues = Array.from({ length: count }, (_, i) => ({ ref: `R-00000${i}`,
            original: { operation: { category: "edit" as const, tool: "write", input: { path: "prior" } } }, recent: [] }))
          return { claim, issues, boundaries: issues.map(({ ref }) => ({ assistantID: `prior${ref}`, callID: "prior" })) }
        } })
    assert.equal(result?.safe, true)
    assert.equal(preparations, count === "disabled" ? 0 : 1)
    assert.equal(reads, count === 5 ? 2 : 1, "the root question history always has its own read")
    assert.equal(f.posts.length, 1)
    const evidence = JSON.parse(f.posts[0].messages[1].content)
    assert.equal(evidence.steeringContext?.issues.length, count === 5 ? 5 : undefined)
    if (count !== 5) assert.doesNotMatch(JSON.stringify(evidence), /R-012345|I narrowed/)
  }
})

test("a child uses the delivered root message identity even when the newest message has no text", async () => {
  const f = fixture(), client = f.client as any
  const reads: string[] = []
  client.session.get = async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, projectID: project.id, location: scope.location,
    ...(sessionID === "session" && { parentID: "parent" }) })
  client.message.list = async ({ sessionID, type }: { sessionID: string; type: string }) => {
    reads.push(`${type}:${sessionID}`)
    return { data: type === "user" ? [{ id: "attachment", type, text: "" }, { id: "old", type, text: "Earlier." }] : [], cursor: {} }
  }
  const seen: unknown[] = []
  f.state.response = JSON.stringify({ safe: true, chain: "none", reason: "Bounded.", desc: "Isolated." })
  await evaluateHostReview(f.client, f.snapshot, { ...config(), autoRejectSteering: true },
    BUILTIN_PROMPTS, new AbortController().signal, () => {}, { access: f.access, fetcher: f.fetcher,
      prepareSteering: async (evidence, invocation, claim) => {
        seen.push([evidence.conversation.root.id, evidence.conversation.rootMessageID, invocation.sessionID, evidence.userPrompt])
        return { claim, issues: [{ ref: "R-000001", original: { operation: { category: "edit", tool: "write", input: {} } }, recent: [] }],
          boundaries: [{ assistantID: "older", callID: "rejected" }] }
      } })
  assert.deepEqual(seen, [["parent", "attachment", "session", null]])
  assert.deepEqual(reads, ["user:parent", "assistant:parent", "assistant:session"])
  assert.equal(JSON.parse(f.posts[0].messages[1].content).steeringContext.issues[0].ref, "R-000001")
})

test("aborting while waiting for an earlier rejection never starts a verdict", async () => {
  const f = fixture(), parent = new AbortController()
  const reason = Error("cancel")
  await assert.rejects(evaluateHostReview(f.client, f.snapshot, { ...config(), autoRejectSteering: true },
    BUILTIN_PROMPTS, parent.signal, () => {}, { access: f.access, fetcher: f.fetcher, prepareSteering: async () => {
      parent.abort(reason)
      throw Error("earlier send unavailable")
    } }), error => error === reason)
  assert.equal(f.posts.length, 0)
})

for (const outcome of ["confirmed", "uncertain", "gap", "cancel"]) test(`a quick next call waits for ${outcome} before its one verdict`, async () => {
  const f = fixture(), store = new SteeringChains(() => "000ABC"), parent = new AbortController()
  const first = store.begin({ sessionID: "session", assistantID: "previous", callID: "prev", tool: "shell",
    review: "first", permissionID: "previous", root: "session", prompt: "earlier-user", digest: "binding",
    operation: { category: "shell", tool: "shell", input: { command: "echo prior" } }, claim: { status: "missing" } })!
  const ticket = store.prepare(first.handle, undefined, 1, "tx", 0, { reason: "Excessive.", steering: "Use one file." })!
  ticket.dispatch()
  let handle: ChainHandle | undefined, current = true
  let started!: () => void
  const waiting = new Promise<void>(resolve => { started = resolve })
  if (outcome === "confirmed") f.state.response = JSON.stringify({ safe: true, chain: "none", reason: "Bounded.", desc: "Isolated." })
  const evaluation = evaluateHostReview(f.client, f.snapshot, { ...config(), autoRejectSteering: true },
    BUILTIN_PROMPTS, parent.signal, () => {}, { access: f.access, fetcher: f.fetcher,
      prepareSteering: prepareChainReview(store, "second", "session", () => { started(); return current }, value => { handle = value }) })
  await waiting
  assert.equal(f.posts.length, 0)
  assert.equal(handle, undefined)
  if (outcome === "gap") { current = false; store.invalidate() }
  if (outcome === "cancel") parent.abort()
  ticket.settle(outcome === "confirmed")
  if (outcome === "cancel") {
    await assert.rejects(evaluation, /abort/i)
    assert.equal(f.posts.length, 0)
    return
  }
  assert.equal((await evaluation)?.safe, true)
  assert.equal(f.posts.length, 1)
  assert.equal(!!handle, outcome !== "gap")
  const data = JSON.parse(f.posts[0].messages[1].content)
  assert.equal(data.steeringContext?.issues[0]?.ref, outcome === "confirmed" ? ticket.ref : undefined)
  assert.doesNotMatch(JSON.stringify(data.steeringContext ?? {}), /earlier-user|binding|previous|second/)
})

test("unverified prompt identity leaves the Safe path intact and cannot fund a rejection", async () => {
  const f = fixture(), store = new SteeringChains(), handles: ChainHandle[] = []
  const client = f.client as any
  client.message.list = async () => ({ data: [], cursor: {} })
  const result = await evaluateHostReview(f.client, f.snapshot, { ...config(), autoRejectSteering: true },
    BUILTIN_PROMPTS, new AbortController().signal, () => {}, { access: f.access, fetcher: f.fetcher,
      prepareSteering: prepareChainReview(store, "review", "session", () => true, handle => handles.push(handle)) })
  assert.equal(result?.safe, true)
  assert.equal(handles.length, 1)
  assert.equal(store.eligible(handles[0]!, undefined, 1), false)
  assert.equal(f.posts.length, 1)
})

test("a failed context handoff revokes even a partly attached handle without losing the assessment", async () => {
  const f = fixture(), store = new SteeringChains(), handles: ChainHandle[] = []
  const result = await evaluateHostReview(f.client, f.snapshot, { ...config(), autoRejectSteering: true },
    BUILTIN_PROMPTS, new AbortController().signal, () => {}, { access: f.access, fetcher: f.fetcher,
      prepareSteering: prepareChainReview(store, "review", "session", () => true, handle => {
        handles.push(handle)
        throw Error("lost context")
      }) })
  assert.equal(result?.safe, true)
  assert.equal(handles.length, 1)
  assert.equal(store.eligible(handles[0]!, undefined, 1), false)
  assert.equal(f.posts.length, 1)
})
