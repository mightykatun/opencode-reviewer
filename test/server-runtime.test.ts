import assert from "node:assert/strict"
import { test } from "node:test"
import { chmodSync, mkdirSync } from "node:fs"
import { mkdtemp, open, rm, writeFile, type FileHandle } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises"
import timers from "node:timers/promises"
import { DatabaseSync } from "node:sqlite"
import type { Plugin } from "@opencode/plugin"
import { PluginLifecycle } from "../src/plugin-lifecycle.js"
import type { SteeringContext } from "../src/steering-chains.js"
import { NotificationPolicy } from "../src/notification-policy.js"
import { parseNotificationConfig } from "../src/notification-config.js"
import { createServer } from "node:http"
import { EventEmitter, on } from "node:events"
import { JsonSchema, Schema, SchemaRepresentation } from "effect"
import { reviewerRpc } from "../src/reviewer-protocol.js"
import type { Plugin as TuiPlugin } from "@opencode/plugin/tui"
import { HistorySQL } from "../src/history-schema.js"
import { HistoryStore } from "../src/history-store.js"
import type { HistoryQuery } from "../src/history-records.js"
import { setupCli } from "../src/cli-plugin.js"
import { viewerFixture } from "./viewer-fixture.js"
import { DECISION_LEDGER_CAPACITY, DecisionLedger, DecisionLedgerBusy, decisionKey } from "../src/decision-ledger.js"
import type { View } from "../src/controller.js"
import { setupServerRuntime, type ServerRuntime, type ServerRuntimeDependencies } from "../src/server-runtime.js"

const location = { directory: "/server/project" }
const project = { id: "project", directory: "/server/project", canonical: "/server/project" }
const serverPolicy = { baseURL: "http://127.0.0.1:1/v1", model: "judge", autoApprove: true, autoApproveDelaySeconds: 0 }

function assertWireOutput(method: "identity" | "snapshot" | "history" | "statistics", output: unknown) {
  const document = JsonSchema.fromSchemaDraft2020_12(reviewerRpc.methods[method].output)
  const codec = Schema.make<Schema.Codec<unknown>>(SchemaRepresentation.fromJsonSchemaDocument(document).ast)
  assert.deepEqual(Schema.decodeUnknownSync(codec)(output), output)
}

/** A fake hosting server and plugin context around one location. */
function fakeHost(echoReplies = false, home = location) {
  const location = home
  const handlers: Record<string, any> = {}
  const pending: any[] = []
  const hooks = new Map<string, (event: any) => void>()
  const events = new EventEmitter()
  const push = (event: unknown) => events.emit("native", event)
  const replies: any[] = []
  const ack = { wait: undefined as Promise<void> | undefined }
  const sessions = new Map<string, any>([["ses_root", { id: "ses_root", location, projectID: project.id }]])
  const verification = { read: async (sessionID: string) => pending.filter(item => item.sessionID === sessionID) }
  /** Assistant messages by ID, in the public message.get shape with running tool parts. */
  const messages = new Map<string, any>()
  const messageSessions = new Map<string, string>()
  const users = new Map<string, { id: string; text: string }>()
  const ctx = {
    app: { version: "2.4.1", channel: "latest" },
    location: { ...location, project },
    tool: { hook: async (name: string, callback: (event: any) => void) => { hooks.set(name, callback); return { dispose() {} } }, list: async () => [] },
    skill: { list: async () => ({ location, data: [] }) },
    model: { list: async () => ({ location, data: [] }) },
    provider: { list: async () => ({ location, data: [] }) },
    rpc: { register: async (definition: { id: string }, value: Record<string, unknown>) => { handlers[definition.id] = value; return { dispose() {}, events: { emit: async () => {} } } } },
    permission: {
      get: async ({ requestID }: { requestID: string }) => { const found = pending.find(item => item.id === requestID); if (!found) throw new Error("Permission request not found"); return found },
      list: async ({ sessionID }: { sessionID: string }) => verification.read(sessionID),
      reply: async (input: any) => {
        replies.push(input)
        const index = pending.findIndex(item => item.id === input.requestID)
        if (index < 0) throw new Error("Permission request not found")
        if (echoReplies) {
          pending.splice(index, 1)
          push({ type: "permission.replied", location, data: { ...input, reply: input.decision } })
        }
        if (ack.wait) await ack.wait
      },
    },
    session: { get: async ({ sessionID }: { sessionID: string }) => { const found = sessions.get(sessionID); if (!found) throw new Error("Session not found"); return found } },
    event: { subscribe: (options: { signal: AbortSignal }) => ({ async *[Symbol.asyncIterator]() {
      for await (const [event] of on(events, "native", options)) {
        if (event === null) return
        yield event
      }
    } }) },
  } as unknown as Plugin.Context
  const call = { signal: new AbortController().signal, error: (type: string, message: string, data: unknown) => { throw Object.assign(new Error(message), { type, data }) } }
  const inventory = { read: async () => ({ location, data: pending.map(item => ({ ...item })) }) }
  const client = {
    server: { info: async () => ({ version: "2.4.1", pid: process.pid, urls: ["http://fake"], paths: { tmp: "/tmp" } }) },
    rpc: (definition: { id: string }) => ({ identity: async () => handlers[definition.id].identity({}, call) }),
    permission: { request: { list: () => inventory.read() } },
    session: { get: ctx.session.get, message: {
      get: async ({ sessionID, messageID }: { sessionID: string; messageID: string }, options: { location: typeof home }) => {
        const found = messages.get(messageID)
        if (!found || options.location.directory !== home.directory || (messageSessions.has(messageID) && messageSessions.get(messageID) !== sessionID))
          throw new Error("No message in scope")
        return found
      },
    } },
    message: { list: async ({ sessionID, type }: { sessionID: string; type: string }) => {
      const user = users.get(sessionID)
      return { data: type === "user" && user ? [{ ...user, type, time: { created: 1 } }] : [], cursor: {} }
    } },
    project: { list: async () => [{ id: "registered", canonical: project.canonical }] },
    worktree: { list: async () => [{ directory: project.directory }] },
  }
  const service = { url: "http://fake", client }
  return { ctx, handlers, pending, hooks, push, replies, ack, client, call, sessions, messages, messageSessions, users, inventory, verification, service }
}

async function runtimeFixture(t: { after(fn: () => unknown): void }, options: { stateRoot?: string; policy?: object; hosting?: boolean; echoReplies?: boolean; history?: ServerRuntimeDependencies["history"]; ledger?: (dir: string) => ServerRuntimeDependencies["ledger"] } = {}, host = fakeHost(options.echoReplies)) {
  const dir = await mkdtemp(path.join(tmpdir(), "reviewer-server-runtime-"))
  chmodSync(dir, 0o700)
  t.after(() => rm(dir, { recursive: true, force: true }))
  const policy = path.join(dir, "opencode-reviewer.json")
  if (options.policy) await writeFile(policy, JSON.stringify(options.policy), { mode: 0o600 })
  const life = new PluginLifecycle()
  t.after(() => life.stop())
  let runtime!: ServerRuntime
  await life.start(async () => {
    runtime = await setupServerRuntime(host.ctx, life, { policyFile: policy, registrationFile: path.join(dir, "service.json"), stateRoot: options.stateRoot ?? dir, ledger: options.ledger ? options.ledger(dir) : null, accounting: options.history ? undefined : null, history: options.history,
      hosting: { discover: async () => options.hosting === false ? undefined : { url: host.service.url, auth: undefined }, makeClient: () => host.service.client as never, pid: process.pid } })
  })
  return { ...host, runtime, life, policy, dir }
}

const until = async (what: string, check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!check()) { if (Date.now() > end) throw new Error("Timeout: " + what); await sleep(20) }
}

function holdRead<Args extends unknown[], T>(owner: { read(...args: Args): Promise<T> }) {
  let start!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const released = new Promise<void>(resolve => { release = resolve })
  const read = owner.read
  owner.read = async (...args) => {
    owner.read = read
    const value = await read(...args)
    start()
    await released
    return value
  }
  return { started, release }
}

const holdNextInventory = (fixture: ReturnType<typeof fakeHost>) => holdRead(fixture.inventory)
const holdVerification = (fixture: ReturnType<typeof fakeHost>) => holdRead(fixture.verification)

const manualRequest = (id: string) => ({ id, sessionID: "ses_root", action: "shell", resources: ["echo hi"] })
const birth = (id: string) => ({ type: "permission.asked", location, data: manualRequest(id) })
const answer = (id: string, reply = "once") => ({ type: "permission.replied", location, data: { sessionID: "ses_root", requestID: id, reply } })
const key = (id: string) => decisionKey(location, "ses_root", id)

/** Hold only reconnect delays. Hosting's separate 30-second wait remains native. */
function reconnectSleeps(t: { mock: { method: (...args: any[]) => any } }) {
  const native = timers.setTimeout
  const waits: { ms: number; signal: AbortSignal; release(): void }[] = []
  t.mock.method(timers, "setTimeout", (ms: number, value: unknown, options: { signal: AbortSignal }) => {
    if (ms > 5000) return native(ms, value, options)
    return new Promise<void>((resolve, reject) => {
      const abort = () => { options.signal.removeEventListener("abort", abort); reject(options.signal.reason) }
      waits.push({ ms, signal: options.signal, release: () => { options.signal.removeEventListener("abort", abort); resolve() } })
      options.signal.addEventListener("abort", abort, { once: true })
      if (options.signal.aborted) abort()
    })
  })
  return waits
}

for (const failure of ["throw", "eof"]) test(`native ${failure} subscriptions back off until a reconciled stable stream and abort their sleep`, async t => {
  const host = fakeHost(), events = new EventEmitter()
  let subscriptions = 0, now = performance.now()
  t.mock.method(performance, "now", () => now)
  const waits = reconnectSleeps(t)
  t.mock.method(host.ctx.event, "subscribe", ({ signal }: { signal: AbortSignal }) => ({
    async *[Symbol.asyncIterator]() {
      if (++subscriptions <= 6) {
        if (failure === "throw") throw Error("Synthetic subscription failure")
        return
      }
      for await (const [event] of on(events, "event", { signal })) {
        if (!event) return
        yield event
      }
    },
  }))
  const f = await runtimeFixture(t, { policy: { server: { ...serverPolicy, autoApprove: false } } }, host)
  for (const [index, ms] of [250, 500, 1000, 2000, 4000, 5000].entries()) {
    await nextTurn()
    assert.equal(waits[index]?.ms, ms)
    assert.equal(subscriptions, index + 1)
    waits[index]!.release()
  }
  await nextTurn()
  assert.equal(subscriptions, 7)
  await f.runtime.engine()!.refresh.refresh()
  now += 5001
  events.emit("event", null)
  await nextTurn()
  assert.equal(waits[6]?.ms, 250, "accepted inventory and a stable idle stream reset backoff")
  await f.life.stop()
  await f.life.settled()
  assert.equal(waits[6]!.signal.aborted, true)
  assert.equal(subscriptions, 7, "disposal cancels the reconnect sleep without another subscription")
})

test("native stream loss fences an armed decision and stale inventories until the replacement reconciles", async t => {
  const host = fakeHost(true), events = new EventEmitter(), waits = reconnectSleeps(t)
  t.mock.method(host.ctx.event, "subscribe", ({ signal }: { signal: AbortSignal }) => ({
    async *[Symbol.asyncIterator]() {
      for await (const [event] of on(events, "event", { signal })) {
        if (!event) return
        yield event
      }
    },
  }))
  const baseURL = await safeJudge(t)
  const f = await runtimeFixture(t, { ledger: () => new DecisionLedger(new DatabaseSync(":memory:")),
    policy: { server: { ...serverPolicy, baseURL, retrieval: false, autoApproveDelaySeconds: 60 } } }, host)
  const request = shellRequest("gap")
  captureShell(f, request)
  f.pending.push(request)
  events.emit("event", { type: "permission.asked", location, data: request })
  const engine = f.runtime.engine()!
  await until("armed before gap", () => engine.controller.expeditable(request.id))
  const attempt = engine.controller.views[0]!.review
  const old = holdNextInventory(f)
  void engine.refresh.refresh()
  await old.started
  events.emit("event", null)
  await nextTurn()
  assert.equal(engine.controller.expeditable(request.id), false)
  old.release()
  await nextTurn()
  assert.equal(engine.controller.expeditable(request.id), false, "a pre-gap inventory cannot restore write health")
  const replacement = holdNextInventory(f)
  waits[0]!.release()
  await replacement.started
  assert.equal(engine.controller.expeditable(request.id), false, "subscription creation alone grants nothing")
  await engine.controller.approveNow(request.id)
  assert.deepEqual(f.replies, [])
  replacement.release()
  await nextTurn()
  assert.equal(engine.controller.expeditable(request.id), true)
  assert.equal(f.runtime.engine(), engine)
  assert.equal(engine.controller.views[0]!.review, attempt, "recovery does not re-review or replace the countdown owner")
})

test("only scoped terminal events reclaim unmatched direct tool hooks, even without policy", async t => {
  const f = await runtimeFixture(t)
  const captures = f.runtime.companion.captures
  const data = { sessionID: "ses_root", assistantMessageID: "message", id: "call" }
  const before = (id: string) => f.hooks.get("execute.before")!({ sessionID: data.sessionID, messageID: data.assistantMessageID, id, tool: "missing", input: {} })
  const read = (id: string) => captures.read(data.sessionID, data.assistantMessageID, id)
  before(data.id)
  f.push({ type: "session.tool.failed", data })
  f.push({ type: "session.tool.success", location: { directory: "/other" }, data })
  f.push({ type: "session.tool.failed", location, data: { ...data, assistantMessageID: "other" } })
  await nextTurn()
  assert.ok(read(data.id))
  f.push({ type: "session.tool.success", location, data })
  await nextTurn()
  assert.equal(read(data.id), undefined)
  for (let i = 0; i < 520; i++) {
    const id = `call-${i}`
    before(id)
    f.push({ type: "session.tool.failed", location, data: { ...data, id } })
    if (i % 32 === 0) await nextTurn()
  }
  await nextTurn()
  before("fresh")
  assert.ok(read("fresh"))
})

test("a permission born between live subscriptions stays manual after recovery", async t => {
  const waits = reconnectSleeps(t), ledger = new DecisionLedger(new DatabaseSync(":memory:"))
  const baseURL = await safeJudge(t)
  const f = await runtimeFixture(t, { ledger: () => ledger, policy: { server: { ...serverPolicy, baseURL, retrieval: false } } })
  f.push(null)
  await until("subscription gap", () => waits.length === 1)
  const request = shellRequest("missed")
  captureShell(f, request)
  f.pending.push(request)
  assert.equal(f.push(birth(request.id)), false)
  waits[0]!.release()
  const engine = f.runtime.engine()!
  await until("reconciled missed request", () => engine.controller.views[0]?.status === "complete")
  await engine.refresh.refresh()
  assert.equal(ledger.read(key(request.id)), undefined)
  assert.equal(engine.controller.views[0]?.autoApproval?.status, "failed")
  assert.equal(engine.controller.views[0]?.approvalPendingConfirmed, true)
  assert.deepEqual(f.replies, [])
})

test("a new verified host and changed ledger health replace the draining engine together", async t => {
  const native = timers.setTimeout
  let reverify!: () => void
  t.mock.method(timers, "setTimeout", (ms: number, value: unknown, options: { signal: AbortSignal }) => {
    if (ms !== 30000) return native(ms, value, options)
    return new Promise<void>(resolve => {
      reverify = resolve
      options.signal.addEventListener("abort", () => resolve(), { once: true })
    })
  })
  const db = new DatabaseSync(":memory:")
  const f = await runtimeFixture(t, { ledger: () => new DecisionLedger(db), policy: { server: serverPolicy } })
  const old = f.runtime.engine()!, hold = holdNextInventory(f)
  void old.refresh.refresh()
  await hold.started
  const stale = t.mock.method(f.inventory, "read")
  const fresh = t.mock.fn(async () => ({ location, data: [] }))
  try {
    await writeFile(f.policy, JSON.stringify({ server: { ...serverPolicy, model: "pending" } }))
    await until("disposal", () => !f.runtime.engine())
    f.service.client = { ...f.client, permission: { request: { list: fresh } } }
    f.service.url = "http://replacement"
    reverify()
    await until("hosting replaced", () => {
      const hosting = f.runtime.hosting()
      return hosting.status === "verified" && hosting.url === f.service.url
    })
    db.exec("PRAGMA query_only=ON")
    f.push(birth("refused"))
    await until("ledger unhealthy", () => f.runtime.snapshot().automation?.unavailable === "ledger")
  } finally { hold.release() }
  await until("replacement inventory", () => fresh.mock.callCount() > 0)
  assert.equal(f.runtime.engine()?.client, f.service.client)
  assert.equal(stale.mock.callCount(), 0)
  assert.equal(fresh.mock.callCount(), 1)
  assert.equal(f.runtime.snapshot().automation?.autoApprove, false)
  assert.deepEqual(f.replies, [])
})

for (const phase of ["an active engine", "no engine", "an engine being replaced"]) {
  test(`exact manual replies resolve ledger rows with ${phase}`, async t => {
    const ledger = new DecisionLedger(new DatabaseSync(":memory:"))
    const fixture = await runtimeFixture(t, { policy: phase === "no engine" ? undefined : { server: serverPolicy }, ledger: () => ledger })
    const requests = ["once", "always", "reject", "cancelled"].map(manualRequest)
    fixture.pending.push(...requests)
    for (const request of requests) fixture.push(birth(request.id))
    await nextTurn()
    assert.ok(requests.every(request => ledger.read(key(request.id))?.state === "observed"))
    ledger.cancel(key("cancelled"), fixture.runtime.nonce, "")
    const first = fixture.runtime.engine()
    if (first) await until("published pending requests", () => first.snapshots.size === requests.length)
    const hold = first ? holdNextInventory(fixture) : undefined
    if (hold && first) {
      void first.refresh.refresh()
      await hold.started
    }
    try {
      if (phase === "an engine being replaced") {
        await writeFile(fixture.policy, JSON.stringify({ server: { ...serverPolicy, model: "second" } }))
        await until("old engine draining", () => !fixture.runtime.engine())
      }
      fixture.push({ ...answer("once"), location: { directory: "/other" } })
      fixture.push({ ...answer("once"), data: { ...answer("once").data, sessionID: "other" } })
      fixture.push(answer("absent"))
      await nextTurn()
      assert.equal(ledger.read(key("once"))?.state, "observed")
      assert.equal(ledger.read(key("absent")), undefined)
      for (const request of requests) fixture.push(answer(request.id, request.id === "cancelled" ? "once" : request.id))
      await nextTurn()
      const rows = requests.map(request => ledger.read(key(request.id)))
      assert.deepEqual(rows.map(row => row?.state), requests.map(() => "resolved"))
      fixture.pending.length = 0
      hold?.release()
      if (first) {
        await until("accepted empty inventory", () => fixture.runtime.engine()?.snapshots.size === 0)
        await fixture.runtime.engine()!.refresh.refresh()
      }
      assert.deepEqual(requests.map(request => ledger.read(key(request.id))), rows, "inventory and replay leave the original resolution intact")
      assert.deepEqual(fixture.runtime.snapshot().recent, [])
      assert.deepEqual(fixture.replies, [])
    } finally { hold?.release() }
  })
}

test("only a fresh accepted inventory resolves a runtime birth that outlives its controller entry", async t => {
  const ledger = new DecisionLedger(new DatabaseSync(":memory:"))
  const fixture = await runtimeFixture(t, { policy: { server: serverPolicy }, ledger: () => ledger })
  const engine = fixture.runtime.engine()!
  const hold = holdNextInventory(fixture)
  void engine.refresh.refresh()
  await hold.started
  try {
    fixture.pending.push(manualRequest("later"))
    fixture.push(birth("later"))
    await nextTurn()
    assert.equal(ledger.read(key("later"))?.state, "observed")
  } finally { hold.release() }
  await until("newer inventory", () => engine.snapshots.has("later"))
  assert.equal(ledger.read(key("later"))?.state, "observed", "an older empty inventory cannot resolve the later birth")
  engine.controller.deleted("ses_root")
  assert.equal(engine.controller.views.length, 0)
  assert.equal(ledger.read(key("later"))?.state, "observed")
  fixture.pending.length = 0
  await engine.refresh.refresh()
  assert.equal(ledger.read(key("later"))?.state, "resolved")
})

test("more manual replies than ledger capacity leave room for a fresh birth without an engine", async t => {
  const db = new DatabaseSync(":memory:")
  const ledger = new DecisionLedger(db)
  const fixture = await runtimeFixture(t, { ledger: () => ledger })
  for (let i = 0; i <= DECISION_LEDGER_CAPACITY; i++) {
    fixture.push(birth(`per_${i}`))
    fixture.push(answer(`per_${i}`))
  }
  fixture.push(birth("fresh"))
  await nextTurn()
  assert.equal(ledger.read(key("fresh"))?.state, "observed")
  assert.equal(db.prepare("SELECT count(*) AS n FROM decisions").get()!.n, DECISION_LEDGER_CAPACITY)
})

test("resolutions missed while offline retain foreign ledger rows and fail closed at capacity", async t => {
  let file!: string, previous!: DecisionLedger, reopened!: DecisionLedger
  const first = await runtimeFixture(t, { ledger: dir => {
    file = path.join(dir, "offline-decisions.sqlite")
    return previous = new DecisionLedger(new DatabaseSync(file))
  } })
  for (let i = 0; i < DECISION_LEDGER_CAPACITY; i++) first.push(birth(`offline-${i}`))
  await nextTurn()
  assert.equal(previous.unresolvedKeys().length, DECISION_LEDGER_CAPACITY)
  const owner = first.runtime.nonce
  await first.life.stop()
  await first.life.settled()
  // The host resolved these requests while no reviewer was subscribed.
  // A later empty inventory cannot identify the scopes hidden inside old hashes.
  const next = await runtimeFixture(t, { policy: { server: serverPolicy }, ledger: () =>
    reopened = new DecisionLedger(new DatabaseSync(file)) })
  await next.runtime.engine()!.refresh.refresh()
  assert.notEqual(next.runtime.nonce, owner)
  assert.equal(reopened.unresolvedKeys().length, DECISION_LEDGER_CAPACITY)
  assert.equal(reopened.read(key("offline-0"))?.owner, owner)
  assert.equal(reopened.read(key("offline-0"))?.state, "observed")
  next.push(birth("after-offline"))
  await nextTurn()
  assert.equal(reopened.read(key("after-offline")), undefined)
  assert.deepEqual(next.runtime.snapshot().automation,
    { autoApprove: false, autoRejectSteering: false, fastMode: false, unavailable: "ledger" })
  assert.deepEqual(next.replies, [])
  await next.life.stop()
  await next.life.settled()
})

test("an extra ledger state leaves configured automation advisory", async t => {
  const fixture = await runtimeFixture(t, { policy: { server: serverPolicy }, ledger: dir => {
    mkdirSync(path.join(dir, "opencode-reviewer"), { mode: 0o700 })
    const file = path.join(dir, "opencode-reviewer", "decisions-v1.sqlite")
    const db = new DatabaseSync(file)
    db.exec(`CREATE TABLE decisions (key TEXT PRIMARY KEY, owner TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL
      CHECK(state IN ('observed','cancelled','reserved','sent','resolved','future')), at INTEGER NOT NULL)`)
    db.close()
    chmodSync(file, 0o600)
    return undefined
  } })
  assert.deepEqual(fixture.runtime.snapshot().automation,
    { autoApprove: false, autoRejectSteering: false, fastMode: false, unavailable: "ledger" })
  assert.deepEqual(fixture.replies, [])
})

for (const failure of ["capacity", "write"]) {
  test(`a ledger ${failure} failure makes configured automation unavailable`, async t => {
    const db = new DatabaseSync(":memory:")
    const ledger = new DecisionLedger(db)
    if (failure === "capacity") {
      for (let i = 0; i < DECISION_LEDGER_CAPACITY; i++) ledger.cancel(`unknown-${i}`, "previous", "")
    } else db.exec("PRAGMA query_only=ON")
    const fixture = await runtimeFixture(t, { policy: { server: serverPolicy }, ledger: () => ledger })
    fixture.push(birth("blocked"))
    await nextTurn()
    assert.equal(ledger.read(key("blocked")), undefined)
    assert.deepEqual(fixture.runtime.snapshot().automation, { autoApprove: false, autoRejectSteering: false, fastMode: false, unavailable: "ledger" })
    if (failure === "capacity") ledger.resolve("unknown-0")
    else db.exec("PRAGMA query_only=OFF")
    await until("ledger writable without a new birth", () => fixture.runtime.snapshot().automation?.autoApprove === true)
    fixture.pending.push(manualRequest("fresh"))
    fixture.push(birth("fresh"))
    await nextTurn()
    assert.equal(ledger.read(key("fresh"))?.state, "observed")
    assert.equal(ledger.read(key("blocked")), undefined, "a failed birth is never retried")
    assert.deepEqual(fixture.runtime.snapshot().automation, { autoApprove: true, autoRejectSteering: false, fastMode: false })
  })
}

test("inventory disappearance and locationless replies cannot resolve another owner's unproven rows", async t => {
  const ledger = new DecisionLedger(new DatabaseSync(":memory:"))
  const f = await runtimeFixture(t, { policy: { server: serverPolicy }, ledger: () => ledger })
  for (const id of ["baseline", "refused", "unknown"]) ledger.observe(key(id), "other")
  f.pending.push(...["baseline", "refused", "reused"].map(manualRequest))
  f.push(birth("refused"))
  f.push(birth("reused"))
  await until("local inventory", () => f.runtime.engine()?.snapshots.size === 3)
  ledger.resolve(key("reused"))
  ledger.observe(key("reused"), "other")
  f.pending.length = 0
  await f.runtime.engine()!.refresh.refresh()
  f.push({ ...answer("unknown"), location: undefined })
  await nextTurn()
  for (const id of ["baseline", "refused", "reused", "unknown"]) assert.equal(ledger.read(key(id))?.state, "observed", id)
  f.push(answer("unknown"))
  await nextTurn()
  assert.equal(ledger.read(key("unknown"))?.state, "resolved")
})

test("a live snapshot cannot bind a locationless reply to a replacement ledger row", async t => {
  const ledger = new DecisionLedger(new DatabaseSync(":memory:"))
  const f = await runtimeFixture(t, { policy: { server: serverPolicy }, ledger: () => ledger })
  for (const id of ["reused", "original"]) {
    f.pending.push(manualRequest(id))
    f.push(birth(id))
  }
  await until("both requests in the live snapshot", () => f.runtime.engine()?.snapshots.size === 2)
  ledger.resolve(key("reused"))
  ledger.observe(key("reused"), "foreign")
  ledger.cancel(key("reused"), "foreign", "")
  const foreign = ledger.read(key("reused"))
  for (const id of ["reused", "original"]) f.push({ ...answer(id), location: undefined })
  await nextTurn()
  assert.deepEqual(ledger.read(key("reused")), foreign)
  assert.equal(ledger.read(key("original"))?.state, "resolved")
})

test("a competing writer refuses the birth without replacing the engine or replaying the birth", async t => {
  const baseURL = await safeJudge(t)
  let db!: DatabaseSync, lock!: DatabaseSync, ledger!: DecisionLedger
  const f = await runtimeFixture(t, { policy: { server: { ...serverPolicy, baseURL, retrieval: false } }, ledger: dir => {
    const file = path.join(dir, "decisions.sqlite")
    db = new DatabaseSync(file)
    ledger = new DecisionLedger(db)
    lock = new DatabaseSync(file)
    return ledger
  } })
  t.after(() => lock.close())
  assert.equal(db.prepare("PRAGMA busy_timeout").get()!.timeout, 0)
  assert.equal(db.prepare("PRAGMA synchronous").get()!.synchronous, 2)
  const first = f.runtime.engine()!
  const request = shellRequest("busy")
  captureShell(f, request)
  f.pending.push(request)
  const probe = t.mock.method(ledger, "checkWritableCapacity")
  const admit = t.mock.method(ledger, "admitBirth")
  const fingerprint = t.mock.method(ledger, "fingerprint")
  lock.exec("BEGIN IMMEDIATE")
  const start = performance.now()
  assert.throws(() => ledger.observe(key("contended"), f.runtime.nonce), DecisionLedgerBusy)
  t.diagnostic(`Contended ledger write returned in ${(performance.now() - start).toFixed(2)} ms`)
  const hold = holdNextInventory(f)
  f.push(birth(request.id))
  try { await hold.started } finally { lock.exec("ROLLBACK"); hold.release() }
  assert.equal(f.runtime.engine(), first)
  assert.equal(ledger.read(key("busy")), undefined)
  assert.equal(ledger.read(key("contended")), undefined)
  await until("Safe verdict and recovery probe", () => first.controller.views[0]?.assessment?.safe === true && probe.mock.callCount() > 0)
  await first.refresh.refresh()
  assert.ok(admit.mock.calls.find(call => call.arguments[0] === key("busy"))?.error instanceof DecisionLedgerBusy)
  assert.equal(admit.mock.calls.filter(call => call.arguments[0] === key("busy")).length, 1)
  assert.equal(fingerprint.mock.callCount(), 1)
  assert.equal(fingerprint.mock.calls[0]!.error, undefined, "the lock was released before fingerprinting")
  assert.equal(probe.mock.calls[0]!.error, undefined)
  assert.equal(f.runtime.snapshot().automation?.autoApprove, true)
  const { view, head } = f.runtime.snapshot().views[0]!
  assert.equal(head, true)
  assert.equal(view.autoApproval?.status, "failed")
  assert.equal(view.approvalPendingConfirmed, true)
  assert.deepEqual(f.replies, [])
  lock.exec("BEGIN IMMEDIATE")
  try {
    const result = await f.handlers["opencode-reviewer"].control({ sessionID: request.sessionID, permissionID: request.id,
      attempt: view.review, action: "cancel" })
    assert.deepEqual(result, { result: "unavailable" }, "Cancel still requires a committed write")
    assert.equal(first.controller.views[0]?.autoApproval?.status, "failed")
  } finally { lock.exec("ROLLBACK") }
  f.push(birth("next"))
  await nextTurn()
  assert.equal(ledger.read(key("busy")), undefined)
  assert.equal(f.runtime.engine(), first)
})

test("without an engine failed native resolutions recover only for the original row incarnation", async t => {
  const db = new DatabaseSync(":memory:"), ledger = new DecisionLedger(db)
  const f = await runtimeFixture(t, { ledger: () => ledger })
  for (const id of ["reused", "live"]) f.push(birth(id))
  await nextTurn()
  db.exec("PRAGMA query_only=ON")
  for (const id of ["reused", "live"]) f.push(answer(id))
  await nextTurn()
  assert.equal(ledger.read(key("live"))?.state, "observed")
  db.exec("PRAGMA query_only=OFF")
  ledger.resolve(key("reused"))
  ledger.observe(key("reused"), f.runtime.nonce)
  ledger.fingerprint(key("live"), f.runtime.nonce, "validated")
  await until("deferred reply committed", () => ledger.read(key("live"))?.state === "resolved")
  assert.equal(ledger.read(key("reused"))?.state, "observed")
})

test("unknown policy keys stay local even when they contain no path separators", async t => {
  const secret = "synthetic_private_selector"
  const f = await runtimeFixture(t, { policy: { server: { ...serverPolicy, [secret]: true }, tui: { [secret]: true } } })
  const snapshot = f.runtime.snapshot()
  assert.equal(snapshot.reviewError, "Reviewer policy invalid")
  assert.equal(snapshot.tuiError, "Reviewer policy invalid")
  assert.ok(!JSON.stringify(snapshot).includes(secret))
  assertWireOutput("snapshot", snapshot)
})

test("without a policy file the server identifies itself but reviews nothing", async t => {
  const fixture = await runtimeFixture(t)
  const snapshot = fixture.runtime.snapshot()
  assert.deepEqual(snapshot.review, { enabled: false, reason: "no-policy" })
  assert.equal(snapshot.hosting.status, "verified")
  assert.equal(fixture.runtime.engine(), undefined)
  const identity = await fixture.handlers["opencode-reviewer"].identity({}, fixture.call)
  assert.equal(identity.nonce, fixture.runtime.nonce)
  assert.equal(identity.pid, process.pid)
  const empty = await fixture.handlers["opencode-reviewer"].snapshot({}, fixture.call)
  assert.deepEqual(empty.views, [])
  assert.equal(empty.nonce, identity.nonce)
  assertWireOutput("identity", identity)
  assertWireOutput("snapshot", empty)
  assert.deepEqual(Object.keys(fixture.handlers), ["opencode-reviewer"], "the reviewer RPC is the only public surface")
})

test("pricing refreshes on catalog changes and resubscription and owns both reads until settlement", async t => {
  const host = fakeHost()
  const events = new EventEmitter()
  let subscriptions = 0
  t.mock.method(host.ctx.event, "subscribe", ({ types, signal }: { types: string[]; signal: AbortSignal }) => ({
    async *[Symbol.asyncIterator]() {
      assert.ok(types.includes("model.updated") && types.includes("provider.updated"))
      subscriptions++
      for await (const [event] of on(events, "event", { signal })) {
        if (!event) return
        yield event
      }
    },
  }))
  const pending: { signal: AbortSignal; release(): void }[] = []
  const model = t.mock.method(host.ctx.model, "list", async () => {
    assert.ok(subscriptions > 0)
    if (subscriptions === 1 && pending.length === 1) throw Error("Optional model catalog unavailable")
    return { location, data: [] }
  })
  t.mock.method(host.ctx.provider, "list", async (_input: unknown, { signal }: { signal: AbortSignal }) => {
    await new Promise<void>(release => pending.push({ signal, release }))
    return { location, data: [] }
  })
  const fixture = await runtimeFixture(t, {}, host)
  assert.equal(pending.length, 1)
  const event = (type: string, location?: object) => events.emit("event", { type, location, data: {} })
  event("model.updated", { directory: "/other" })
  pending[0]!.release()
  await nextTurn()
  assert.equal(pending.length, 1)
  event("model.updated")
  await nextTurn()
  assert.equal(pending.length, 2)
  for (let i = 0; i < 12; i++) event("provider.updated", location)
  await nextTurn()
  assert.equal(pending.length, 2, "one rejected catalog cannot release its stalled sibling")
  pending[1]!.release()
  await nextTurn()
  assert.equal(pending.length, 3, "one follow-up for the burst")
  pending[2]!.release()
  await nextTurn()
  events.emit("event", null)
  await until("refresh after subscription gap", () => subscriptions === 2 && pending.length === 4)
  event("provider.updated")
  await nextTurn()
  const stopping = fixture.life.stop()
  let settled = false
  const physical = fixture.life.settled().then(() => { settled = true })
  await nextTurn()
  assert.equal(pending[3]!.signal.aborted, true)
  assert.equal(settled, false)
  pending[3]!.release()
  await Promise.all([stopping, physical])
  assert.equal(model.mock.callCount(), 4, "disposal discards the queued follow-up")
})

test("a transient catalog failure retains estimated costs and recovers without another catalog event", async t => {
  const baseURL = await safeJudge(t)
  const host = fakeHost()
  let release!: () => void
  const retry = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  t.mock.method(host.ctx.model, "list", async () => {
    reads++
    if (reads === 2) throw Error("Temporary catalog failure")
    if (reads >= 3) await retry
    const rate = reads === 1 ? 1_000_000 : 2_000_000
    return { location, data: [{ modelID: "judge", providerID: "local",
      cost: [{ input: rate, output: rate, cache: { read: 0, write: 0 } }] }] }
  })
  t.mock.method(host.ctx.provider, "list", async () => ({ location, data: [{ id: "local", settings: { baseURL } }] }))
  const f = await runtimeFixture(t, { policy: { server: { ...serverPolicy, baseURL, retrieval: false } } }, host)
  const cost = async (id: string) => {
    const request = shellRequest(id)
    captureShell(f, request)
    f.pending.push(request)
    f.push(birth(id))
    const view = () => f.runtime.snapshot().views.find(row => row.view.request.id === id)?.view
    await until("completed priced review", () => view()?.status === "complete")
    return view()!.assessment!.usage?.cost
  }
  try {
    f.push({ type: "model.updated", data: {} })
    await until("transient catalog failure", () => reads >= 2)
    assert.equal(await cost("cached-price"), 2)
    await until("retry without an event", () => reads === 3)
    assert.equal(await cost("pending-price"), 2)
    release()
    await nextTurn()
    assert.equal(await cost("new-price"), 4)
  } finally { release() }
})

test("an unverified hosting service keeps a valid policy manual with the hosting reason", async t => {
  const fixture = await runtimeFixture(t, { policy: { server: serverPolicy }, hosting: false })
  assert.deepEqual(fixture.runtime.snapshot().review, { enabled: false, reason: "hosting" })
  assert.equal(fixture.runtime.engine(), undefined)
  assert.equal(fixture.runtime.snapshot().hosting.status, "unavailable")
})

test("live previews leave history and statistics reads idle and one committed report refreshes both", async t => {
  const sql = new HistorySQL(new DatabaseSync(":memory:"))
  const queries: string[] = []
  const commit = t.mock.method(HistoryStore.prototype, "onCommit")
  const server = await runtimeFixture(t, { history: { transport: () => ({
    async terminate() { sql.close() },
    async call(message) {
      if (message.type === "apply") return sql.apply(String(message.writer), Number(message.sequence), String(message.event))
      if (message.type === "query") {
        const query = message.query as HistoryQuery
        queries.push(query.type)
        return sql.query(query)
      }
    },
  }) } })
  const rpc = server.handlers["opencode-reviewer"]
  const store = commit.mock.calls.at(-1)!.this as HistoryStore
  server.sessions.set("root", { id: "root", location })
  const viewer = viewerFixture()
  t.after(() => viewer.life.stop())
  const events = new EventEmitter()
  let preview = 0, fetched = 0
  const ctx = Object.create(viewer.ctx) as TuiPlugin.Context
  Object.defineProperties(ctx, {
    client: { value: { ...viewer.ctx.client, rpc: () => ({
      ...rpc, snapshot: async () => {
        const snapshot = await rpc.snapshot({}, server.call)
        fetched++
        return { ...snapshot, revision: snapshot.revision + preview, views: [{ head: true, root: "root", attempt: "live",
          view: { request: { id: "pending", sessionID: "root" }, review: "live", status: "analyzing",
            progress: { attempt: 0, phase: "streaming", preview: { desc: "x".repeat(preview) } } } }] }
      },
      events: { async *subscribe(_name: string, { signal }: { signal: AbortSignal }) {
        for await (const [event] of on(events, "changed", { signal })) yield event
      } },
    }) } },
    data: { value: { ...viewer.ctx.data, on: () => () => {} } },
  })
  const cli = setupCli(ctx, viewer.life, {})
  await nextTurn()
  cli.runtime!.records.browser.open("root")
  await nextTurn()
  assert.deepEqual(queries, ["totals", "history"])
  const notify = () => events.emit("changed", { location })
  for (let i = 0; i < 32; i++) {
    preview++
    notify()
    await nextTurn()
  }
  assert.equal(fetched, 33)
  assert.deepEqual(queries, ["totals", "history"])
  const committed = new Promise<void>(resolve => store.onCommit(resolve))
  assert.equal(store.admit({ type: "permissionResolved", at: 1, outcome: "manual",
    context: { root: "root", session: "root", permission: "saved", review: "r", configuredModel: "judge", category: "bash", provider: "https://example.test" },
    payload: { safe: true, completedAt: 1, desc: "Saved" } }), true)
  await committed
  assert.equal(server.runtime.snapshot().historyRevision, 1)
  notify()
  await nextTurn()
  assert.deepEqual(queries.slice(2).sort(), ["history", "totals"])
  assert.equal(cli.runtime!.records.state().selection?.record?.payload.desc, "Saved")
})

test("without a decision ledger the engine is advisory and the snapshot says why", async t => {
  const fixture = await runtimeFixture(t, { policy: { server: { ...serverPolicy, autoApprove: true, autoRejectSteering: true, fastMode: true } } })
  assert.ok(fixture.runtime.engine())
  assert.deepEqual(fixture.runtime.snapshot().automation, { autoApprove: false, autoRejectSteering: false, fastMode: false, unavailable: "ledger" })
  await writeFile(fixture.policy, JSON.stringify({ server: { ...serverPolicy, autoApprove: false, autoRejectSteering: false } }), { mode: 0o600 })
  await until("advisory policy", () => fixture.runtime.snapshot().automation?.autoApprove === false && fixture.runtime.snapshot().automation?.unavailable === undefined)
  assert.deepEqual(fixture.runtime.snapshot().automation, { autoApprove: false, autoRejectSteering: false, fastMode: false }, "an advisory policy loses nothing")
})

test("a valid policy starts one engine per server generation and tui edits leave it alone", async t => {
  const fixture = await runtimeFixture(t, { policy: { server: serverPolicy, tui: { notify: false } } })
  const first = fixture.runtime.engine()
  assert.ok(first, "engine created for a valid policy on a verified service")
  assert.deepEqual(fixture.runtime.snapshot().review, { enabled: true })
  assert.equal((fixture.runtime.snapshot().tui as { notify: boolean }).notify, false)
  assert.equal("notificationSoundDirectory" in fixture.runtime.snapshot().tui!, false)
  await writeFile(fixture.policy, JSON.stringify({ server: serverPolicy, tui: { notify: true } }), { mode: 0o600 })
  await until("tui change", () => (fixture.runtime.snapshot().tui as { notify: boolean })?.notify === true)
  assert.equal(fixture.runtime.engine(), first, "a tui-only edit does not replace the engine")
  await writeFile(fixture.policy, JSON.stringify({ server: { ...serverPolicy, autoApprove: false }, tui: { notify: true } }), { mode: 0o600 })
  await until("server change", () => fixture.runtime.engine() !== undefined && fixture.runtime.engine() !== first)
  assert.notEqual(fixture.runtime.engine()!.generation, first.generation)
  await rm(fixture.policy)
  await until("policy removed", () => fixture.runtime.engine() === undefined)
  assert.deepEqual(fixture.runtime.snapshot().review, { enabled: false, reason: "no-policy" })
})

test("sound RPC joins partial reads, refuses early EOF and honors abort on the last byte", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "reviewer-sound-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const f = await runtimeFixture(t, { policy: { tui: { notificationSoundDirectory: dir } } })
  const file = path.join(dir, "attention.wav")
  await writeFile(file, "abcd")
  const probe = await open(file, "r")
  const prototype = Object.getPrototypeOf(probe), read = prototype.read
  await probe.close()
  const abort = new AbortController()
  let mode = "partial", handle: FileHandle | undefined
  t.mock.method(prototype, "read", async function(this: FileHandle, bytes: Buffer, offset: number, length: number, position: number) {
    if (bytes.length !== 4) return read.call(this, bytes, offset, length, position)
    handle = this
    if (mode === "short" && position === 2) return { bytesRead: 0, buffer: bytes }
    const result = await read.call(this, bytes, offset, 2, position)
    if (mode === "abort" && position === 2) abort.abort(Error("cancel sound"))
    return result
  })
  const sound = () => f.handlers["opencode-reviewer"].sound({ kind: "attention", format: "wav" }, { signal: abort.signal })
  assert.deepEqual(await sound(), { format: "wav", data: Buffer.from("abcd").toString("base64") })
  mode = "short"
  assert.equal(await sound(), null)
  mode = "abort"
  await assert.rejects(sound(), /cancel sound/)
  assert.equal(handle?.fd, -1)
})

test("pending permissions reach the controller with per-session heads, and controls name the attempt", async t => {
  const fixture = await runtimeFixture(t, { policy: { server: { ...serverPolicy, autoApprove: false } } })
  const request = (id: string, call: string) => ({ id, sessionID: "ses_root", action: "shell", resources: ["echo " + id], save: ["echo *"],
    source: { type: "tool", messageID: "msg_1", id: call } })
  fixture.pending.push(request("per_1", "call_1"), request("per_2", "call_2"))
  fixture.push({ type: "permission.asked", location, data: fixture.pending[0] })
  await until("views", () => fixture.runtime.snapshot().views.length === 2)
  const views = fixture.runtime.snapshot().views
  assert.deepEqual(views[0]!.view.request, { id: "per_1", sessionID: "ses_root", action: "shell",
    source: { assistantID: "msg_1", id: "call_1" } })
  assert.deepEqual(views.map(item => item.head), [true, false], "only the first request of the session is its head")
  await until("unidentified without a capture", () => fixture.runtime.snapshot().views.every(item => (item.view as { status: string }).status === "unidentified"))
  const control = fixture.handlers["opencode-reviewer"].control
  assert.deepEqual(await control({ sessionID: "ses_root", permissionID: "per_1", attempt: "stale", action: "cancel" }), { result: "late" })
  assert.deepEqual(await control({ sessionID: "ses_root", permissionID: "per_9", attempt: "x", action: "cancel" }), { result: "unavailable" })
  assert.equal(fixture.replies.length, 0, "advisory policy never writes")
  // A native resolution of a foreign location is ignored, one at this location removes the view.
  fixture.push({ type: "permission.replied", location: { directory: "/elsewhere" }, data: { sessionID: "ses_root", requestID: "per_1", reply: "once" } })
  await sleep(100)
  assert.equal(fixture.runtime.snapshot().views.length, 2)
  fixture.pending.shift()
  fixture.push({ type: "permission.replied", location, data: { sessionID: "ses_root", requestID: "per_1", reply: "once" } })
  await until("removed", () => fixture.runtime.snapshot().views.length === 1)
  assert.equal(fixture.runtime.snapshot().views[0]!.head, true, "the remaining request became its session's head")
})

type ScriptedVerdict = { safe: boolean; chain?: string }
async function safeJudge(t: { after(fn: () => unknown): void }, posts: string[] = [],
  verdict: boolean | ((permission: string) => ScriptedVerdict) = true, preview?: { finish?: () => void }) {
  const judge = createServer((req, res) => {
    let text = ""
    req.on("data", chunk => { text += chunk })
    req.on("end", () => {
      const body = JSON.parse(text), evidence = body.messages[1].content
      posts.push(evidence)
      const rating = typeof verdict === "boolean" ? { safe: verdict } : verdict(JSON.parse(evidence).permission.id)
      const content = JSON.stringify({ ...rating, reason: "Review.", ...(!rating.safe && { steering: "Ask first." }), desc: "Prints text." })
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        const frame = (content: string, finish_reason: string | null) =>
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason }] })}\n\n`
        if (preview) {
          res.write(frame(content.slice(0, -2), null))
          preview.finish = () => res.end(`${frame(content.slice(-2), "stop")}data: [DONE]\n\n`)
        } else res.end(`${frame(content, "stop")}data: [DONE]\n\n`)
        return
      }
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    })
  })
  await new Promise<void>(resolve => judge.listen(0, "127.0.0.1", () => resolve()))
  t.after(() => judge.close())
  return `http://127.0.0.1:${(judge.address() as { port: number }).port}/v1`
}

const shellRequest = (id: string) => ({ ...manualRequest(id), source: { type: "tool", messageID: `msg_${id}`, id: `call_${id}` } })
function captureShell(f: ReturnType<typeof fakeHost>, request: ReturnType<typeof shellRequest>) {
  const { messageID, id } = request.source, input = { command: request.resources[0]! }
  f.messageSessions.set(messageID, request.sessionID)
  f.messages.set(messageID, { id: messageID, type: "assistant", content: [{ type: "tool", id, name: "shell", state: { status: "running", input } }] })
  f.hooks.get("execute.before")!({ sessionID: request.sessionID, messageID, id, tool: "shell", input })
}

async function yoloFixture(t: Parameters<typeof runtimeFixture>[0], options = {}, history?: ServerRuntimeDependencies["history"]) {
  const posts: string[] = []
  const baseURL = await safeJudge(t, posts)
  const ledger = new DecisionLedger(new DatabaseSync(":memory:"))
  const f = await runtimeFixture(t, { ledger: () => ledger, echoReplies: true, history,
    policy: { server: { ...serverPolicy, baseURL, retrieval: false, autoApprove: false, ...options } } })
  await f.runtime.engine()!.refresh.refresh()
  const ask = (id: string, required = false) => {
    const request = { ...shellRequest(id), metadata: { required } }
    captureShell(f, request)
    f.pending.push(request)
    f.push({ type: "permission.asked", location, data: request })
  }
  const set = (on: boolean) => f.handlers["opencode-reviewer"].yolo({ sessionID: "ses_root", set: on }, f.call)
  return { ...f, posts, ask, set, ledger }
}

test("YOLO takes over a countdown and ignores disabled categories until Reviewer is disabled", async t => {
  const f = await yoloFixture(t, { autoApprove: true, autoApproveDelaySeconds: 60 })
  f.ask("first")
  await until("countdown", () => f.runtime.snapshot().views[0]?.view.autoApproval?.status === "countdown")
  await f.set(true)
  await until("takeover", () => f.replies.length === 1)
  const engine = f.runtime.engine()
  await writeFile(f.policy, JSON.stringify({ server: { ...serverPolicy, autoApprove: false, reviewBash: false, reviewTools: false } }))
  await until("valid policy replacement", () => !!f.runtime.engine() && f.runtime.engine() !== engine)
  f.ask("second")
  await until("category override", () => f.replies.length === 2)
  await f.runtime.modes.set("ses_root", false)
  assert.deepEqual(await f.set(true), { root: "ses_root", yolo: false, ignored: true })
  f.ask("third")
  await until("normal policy", () => f.runtime.snapshot().views.some(row => row.view.request.id === "third" && row.view.status === "unrelated"))
  await f.runtime.modes.load("ses_root", f.life.signal)
  assert.equal(f.runtime.modes.status("ses_root"), "disabled")
  assert.deepEqual(f.replies.map(item => [item.requestID, item.decision]), [["first", "once"], ["second", "once"]])
  assert.equal(f.posts.length, 1)
  assert.deepEqual(f.runtime.snapshot().recent, [])
})

test("server toggles use the saved master switch, never restore YOLO and serialize concurrent terminals", async t => {
  const f = await yoloFixture(t)
  const rpc = f.handlers["opencode-reviewer"]
  const sessionID = "ses_root"
  const toggle = () => rpc.mode({ sessionID, set: "toggle" }, f.call)
  const yolo = () => rpc.yolo({ sessionID, set: "toggle" }, f.call)
  const on = { root: sessionID, enabled: true }, off = { root: sessionID, enabled: false }
  assert.deepEqual(await toggle(), off)
  assert.deepEqual(await yolo(), { root: sessionID, yolo: false, ignored: true })
  assert.deepEqual(await rpc.mode({ sessionID }, f.call), off)
  assert.deepEqual(await toggle(), on)
  assert.deepEqual(await yolo(), { root: sessionID, yolo: true })
  assert.deepEqual(await yolo(), { root: sessionID, yolo: false })
  assert.deepEqual(await rpc.mode({ sessionID }, f.call), on)
  await yolo()
  assert.deepEqual(await toggle(), off)
  assert.deepEqual(await toggle(), on)
  assert.deepEqual(await rpc.mode({ sessionID }, f.call), on)
  assert.deepEqual(await Promise.all([toggle(), toggle()]), [off, on])
  assert.deepEqual(await rpc.mode({ sessionID }, f.call), on)
  assert.deepEqual(f.posts, [])
})

for (const race of ["interrupted", "failed", "disable", "reconnect", "unrelated"]) {
  test(`YOLO activation during cold ancestry lookup: ${race}`, async t => {
    const f = await yoloFixture(t)
    const root = "ses_root", rpc = f.handlers["opencode-reviewer"]
    const sessionID = race === "interrupted" ? root : "ses_child"
    f.sessions.set("ses_child", { id: "ses_child", parentID: root, location, projectID: project.id })
    const read = { read: f.ctx.session.get }
    const held = holdRead(read)
    t.mock.method(f.ctx.session, "get", (...args: Parameters<typeof read.read>) => read.read(...args))
    const activation = rpc.yolo({ sessionID, set: "toggle" }, f.call)
    await held.started
    try {
      if (race === "disable") {
        for (const set of [false, true]) assert.equal((await rpc.mode({ sessionID: root, set }, f.call)).enabled, set)
      } else if (race === "reconnect") {
        const waits = reconnectSleeps(t)
        f.push(null)
        await until("stream ended", () => !!waits.length)
        const inventory = holdNextInventory(f)
        waits[0]!.release()
        await inventory.started
        inventory.release()
        await nextTurn()
      } else {
        const id = race === "unrelated" ? "ses_other" : root
        const outcome = race === "failed" ? "failed" : "interrupted"
        if (id === root) f.sessions.get(root).outcome = outcome
        f.push({ type: `session.execution.${outcome}`, durable: { aggregateID: id, seq: 1 }, data: { sessionID: id } })
        f.push(birth("barrier"))
        await until("terminal event consumed", () => !!f.ledger.read(key("barrier")))
      }
    } finally { held.release() }
    if (race === "unrelated") assert.deepEqual(await activation, { root, yolo: true })
    else {
      await assert.rejects(activation, /YOLO unavailable/)
      assert.deepEqual(await rpc.mode({ sessionID: root }, f.call), { root, enabled: true })
      assert.deepEqual(await f.set(true), { root, yolo: true })
    }
    assert.deepEqual(f.replies, [])
    assert.deepEqual(f.posts, [])
  })
}

test("a disable followed by re-enable invalidates an in-flight YOLO activation", async t => {
  const f = await yoloFixture(t)
  const rpc = f.handlers["opencode-reviewer"]
  const sessionID = "ses_root"
  const get = { read: f.client.session.get }
  const held = holdRead(get)
  f.client.session.get = get.read
  const activation = f.set(true)
  await held.started
  try {
    await rpc.mode({ sessionID, set: "toggle" }, f.call)
    await rpc.mode({ sessionID, set: "toggle" }, f.call)
  } finally { held.release() }
  await assert.rejects(activation, /YOLO unavailable/)
  assert.deepEqual(await rpc.mode({ sessionID }, f.call), { root: sessionID, enabled: true })
})

test("YOLO preserves required queue heads, suppresses all model calls and exits on root interruption", async t => {
  const f = await yoloFixture(t)
  await f.set(true)
  f.ask("required", true)
  f.ask("next")
  await until("verified follower", () => !!f.ledger.read(key("next"))?.fingerprint)
  assert.deepEqual(f.replies, [])
  f.pending.shift()
  f.push(answer("required"))
  await until("next permission", () => f.replies.length === 1)
  assert.deepEqual(f.posts, [])
  f.push({ type: "session.execution.interrupted", location, durable: { aggregateID: "ses_root", seq: 7 }, data: { sessionID: "ses_root" } })
  f.ask("normal")
  await until("restored reviewer", () => f.runtime.snapshot().views.some(row => row.view.status === "complete"))
  assert.equal(f.posts.length, 1)
  assert.equal(f.replies.length, 1)
})

test("YOLO off during verification revokes the write and restores advisory review", async t => {
  const f = await yoloFixture(t)
  await f.set(true)
  const held = holdVerification(f)
  f.ask("race")
  await held.started
  await f.set(false)
  held.release()
  await until("fresh advisory review", () => f.runtime.snapshot().views[0]?.view.status === "complete")
  assert.deepEqual(f.replies, [])
  assert.equal(f.posts.length, 1)
  assert.equal(f.ledger.read(key("race"))?.state, "observed")
})

test("YOLO returns a changed invocation to manual attention without a second dispatch", async t => {
  const f = await yoloFixture(t)
  await f.set(true)
  const hold = holdVerification(f)
  f.ask("changed")
  await hold.started
  f.messages.get("msg_changed").content[0].state.input.command = "different"
  hold.release()
  await until("manual attention", () => f.runtime.snapshot().views[0]?.view.approvalPendingConfirmed === true)
  assert.equal(f.runtime.snapshot().views[0]?.view.status, "unrelated")
  assert.deepEqual(f.replies, [])
  assert.deepEqual(f.posts, [])
})

test("a subagent control shares YOLO across locations, with no effect on unrelated roots", async t => {
  const parent = await yoloFixture(t)
  const other = { directory: "/server/project/child" }, sessionID = "ses_child"
  const host = fakeHost(true, other)
  host.sessions.get("ses_root").location = location
  const child = { id: sessionID, parentID: "ses_root", projectID: project.id, location: other }
  for (const f of [parent, host]) f.sessions.set(sessionID, child)
  const posts: string[] = []
  const f = await runtimeFixture(t, { stateRoot: parent.dir, ledger: () => new DecisionLedger(new DatabaseSync(":memory:")),
    policy: { server: { ...serverPolicy, baseURL: await safeJudge(t, posts), retrieval: false, autoApprove: false } } }, host)
  const rpc = parent.handlers["opencode-reviewer"]
  await rpc.mode({ sessionID, set: false }, parent.call)
  assert.deepEqual(await rpc.yolo({ sessionID, set: true }, parent.call), { root: "ses_root", yolo: false, ignored: true })
  await rpc.mode({ sessionID, set: true }, parent.call)
  assert.deepEqual(await rpc.yolo({ sessionID, set: "toggle" }, parent.call), { root: "ses_root", yolo: true })
  assert.deepEqual(await rpc.mode({ sessionID }, parent.call), { root: "ses_root", enabled: true, yolo: true })
  host.sessions.set("independent", { id: "independent", projectID: project.id, location: other })
  for (const id of [sessionID, "independent"]) {
    const request = { ...shellRequest(`remote-${id}`), sessionID: id }
    captureShell(f, request)
    f.pending.push(request)
    f.push({ type: "permission.asked", location: other, data: request })
  }
  await until("independent advisory report and child reply", () => f.replies.length === 1
    && f.runtime.snapshot().views.some(row => row.root === "independent" && row.view.status === "complete"))
  assert.equal(posts.length, 1)
  assert.equal(f.replies[0].sessionID, sessionID)
  const held = holdVerification(f)
  const request = { ...shellRequest("held-child"), sessionID }
  captureShell(f, request)
  f.pending.push(request)
  f.push({ type: "permission.asked", location: other, data: request })
  await held.started
  try {
    assert.deepEqual(await rpc.mode({ sessionID, set: "toggle" }, parent.call), { root: "ses_root", enabled: false })
  } finally { held.release() }
  await f.runtime.engine()!.refresh.refresh()
  assert.equal(f.replies.length, 1)
  assert.deepEqual(await rpc.mode({ sessionID }, parent.call), { root: "ses_root", enabled: false })
})

test("a native subscription gap clears YOLO and cannot release a stale verified write", async t => {
  const f = await yoloFixture(t)
  await f.set(true)
  const hold = holdVerification(f)
  f.ask("held")
  await hold.started
  f.push(null)
  await nextTurn()
  hold.release()
  const rpc = f.handlers["opencode-reviewer"]
  assert.deepEqual(await rpc.mode({ sessionID: "ses_root" }, f.call), { root: "ses_root", enabled: true })
  await until("normal review after gap", () => f.runtime.snapshot().views[0]?.view.status === "complete")
  assert.equal(f.posts.length, 1)
  assert.deepEqual(f.replies, [])
})

test("an explicit cancellation remains manual across YOLO takeover", async t => {
  const f = await yoloFixture(t, { autoApprove: true, autoApproveDelaySeconds: 60 })
  f.ask("cancel")
  await until("countdown", () => f.runtime.snapshot().views[0]?.view.autoApproval?.status === "countdown")
  const row = f.runtime.snapshot().views[0]!
  assert.deepEqual(await f.handlers["opencode-reviewer"].control({ sessionID: "ses_root", permissionID: "cancel",
    attempt: row.attempt, action: "cancel" }), { result: "accepted" })
  await f.set(true)
  await until("manual exception", () => f.runtime.snapshot().views[0]?.view.status === "unrelated")
  assert.equal(f.ledger.read(key("cancel"))?.state, "cancelled")
  assert.deepEqual(f.replies, [])
  assert.equal(f.posts.length, 1)
})

function memoryHistory(sql: HistorySQL): ServerRuntimeDependencies["history"] {
  return { transport: () => ({
    async terminate() { sql.close() },
    async call(message) {
      if (message.type === "apply") return sql.apply(String(message.writer), Number(message.sequence), String(message.event))
      if (message.type === "query") return sql.query(message.query as HistoryQuery)
    },
  }) }
}

test("YOLO discards pending history and counts only confirmed replies including a takeover", async t => {
  const sql = new HistorySQL(new DatabaseSync(":memory:"))
  const f = await yoloFixture(t, {}, memoryHistory(sql))
  f.ask("pending")
  await until("report", () => f.runtime.snapshot().views[0]?.view.status === "complete")
  await f.set(true)
  await until("takeover", () => f.replies.length === 1)
  f.ask("new")
  const totals = () => sql.query({ type: "totals", conversation: { root: "ses_root" } }) as import("../src/history-schema.js").HistoryTotals
  await until("persisted count", () => totals().totals.activity.yoloApproved === 2)
  assert.equal(totals().conversation?.totals.activity.yoloApproved, 2)
  assert.equal(totals().totals.activity.reviews, 1)
  assert.equal(totals().totals.activity.autoApproved, 0)
  assert.equal(f.posts.length, 1)
  assert.deepEqual(f.runtime.snapshot().recent, [])
  assert.equal((await f.handlers["opencode-reviewer"].history({ sessionID: "ses_root" }, f.call)).total, 0)
})

const delivered = { id: "prompt-A", text: "Inspect the fixture." }

for (const mode of ["normal", "immediate", "fast", "steering", "expedite", "sibling", "unknown sibling"]) {
  test(`managed decisions stay manual: ${mode}`, async t => {
    const steering = mode === "steering" || mode.includes("sibling")
    const baseURL = await safeJudge(t, [], !steering)
    const ledger = new DecisionLedger(new DatabaseSync(":memory:"))
    const reserve = t.mock.method(ledger, "reserve")
    const f = await runtimeFixture(t, { ledger: () => ledger, policy: { server: { ...serverPolicy, baseURL, retrieval: false,
      autoApproveDelaySeconds: ["normal", "expedite"].includes(mode) ? 60 : 0, autoRejectSteering: steering,
      stream: mode === "fast", fastMode: mode === "fast" } } })
    if (steering) f.users.set("ses_root", delivered)
    const request = { ...shellRequest("managed"), metadata: { required: mode === "normal" ? "unexpected" : !mode.includes("sibling") } }
    captureShell(f, request)
    f.pending.push(request)
    if (mode.includes("sibling")) f.pending.push({ ...request, id: "sibling", metadata: { required: true },
      ...(mode === "unknown sibling" && { resources: null }) })
    f.push(birth(request.id))
    const engine = f.runtime.engine()!
    await until("advisory assessment", () => engine.controller.views[0]?.status === "complete")
    await engine.refresh.refresh()
    const view = engine.controller.views[0]!
    assert.equal(view.assessment?.safe, !steering)
    assert.equal(engine.controller.expeditable(request.id), false)
    if (mode === "expedite") assert.deepEqual(await f.handlers["opencode-reviewer"].control({ sessionID: request.sessionID,
      permissionID: request.id, attempt: view.review, action: "expedite" }), { result: "unavailable" })
    assert.equal(reserve.mock.callCount(), 0)
    assert.equal(ledger.read(key(request.id))?.state, "observed")
    assert.deepEqual(f.replies, [])
    assert.deepEqual(f.runtime.snapshot().recent, [])
    assert.equal(view.autoApproval?.status, "failed")
    assert.equal(view.approvalPendingConfirmed, true)
  })
}

type ShellRequest = ReturnType<typeof shellRequest>
type ChainRequest = { sessionID?: string; claim?: string; command?: string; directory?: boolean; sameCall?: ShellRequest; safe?: boolean }
const completedShell = { status: "completed", exit: 0 }
const toolEvent = (request: ShellRequest, metadata: unknown = completedShell) => ({
  type: "session.tool.success", location,
  data: { sessionID: request.sessionID, assistantMessageID: request.source.messageID, id: request.source.id, metadata },
})

/** Script the judge by permission. Read references only from native feedback and
 * observe subsequent state through the next verdict POST at the active endpoint. */
async function steeringFixture(t: Parameters<typeof runtimeFixture>[0], options: {
  home?: typeof location; stateRoot?: string; history?: ServerRuntimeDependencies["history"]
} = {}) {
  const home = options.home ?? location, host = fakeHost(true, home)
  host.users.set("ses_root", delivered)
  const scripts = new Map<string, ScriptedVerdict>()
  const endpoint = async (preview?: { finish?: () => void }) => {
    const posts: string[] = []
    const baseURL = await safeJudge(t, posts, id => scripts.get(id) ?? { safe: true }, preview)
    return { baseURL, posts }
  }
  const first = await endpoint()
  let active = first
  const server = { ...serverPolicy, baseURL: first.baseURL, retrieval: false, autoRejectSteering: true, autoApproveDelaySeconds: 60 }
  const db = new DatabaseSync(":memory:"), ledger = new DecisionLedger(db)
  const f = await runtimeFixture(t, { ledger: () => ledger, policy: { server }, stateRoot: options.stateRoot, history: options.history }, host)
  await f.runtime.engine()!.refresh.refresh()
  const view = (id: string) => f.runtime.snapshot().views.find(row => row.view.request.id === id)?.view
  const enqueue = (id: string, chain?: string, input: ChainRequest = {}) => {
    const shell = { ...shellRequest(id), sessionID: input.sessionID ?? "ses_root", resources: [input.command ?? `echo ${id}`] }
    if (input.sameCall) shell.source = input.sameCall.source
    else {
      captureShell(f, shell)
      if (input.claim) f.messages.get(shell.source.messageID).content.unshift({ type: "text", text: input.claim })
    }
    const request = input.directory ? { ...shell, action: "external_directory", resources: ["/outside/*"] } : shell
    scripts.set(id, { safe: input.safe ?? (chain === "none" || !!chain?.startsWith("resolve:")), chain })
    f.pending.push(request)
    f.push({ type: "permission.asked", location: home, data: request })
    return request
  }
  const context = (id: string): SteeringContext | undefined => {
    const matches = active.posts.map(text => JSON.parse(text)).filter(data => data.permission.id === id)
    assert.equal(matches.length, 1, `one verdict for ${id}`)
    assert.equal(matches[0].userPrompt, host.users.get(matches[0].conversation.root.id)?.text || null)
    return matches[0].steeringContext
  }
  const ask = async (id: string, chain?: string, input?: ChainRequest) => {
    const request = enqueue(id, chain, input)
    await until(`verdict for ${id}`, () => ["complete", "unavailable", "unidentified", "unrelated"].includes(view(id)?.status ?? ""))
    assert.equal(view(id)?.status, "complete", `expected a validated verdict for ${id}`)
    return { request, view: view(id)!, context: context(id) }
  }
  const dispatch = async (id: string, decision: "once" | "reject", automatic = true) => {
    const controller = f.runtime.engine()!.controller
    await until(`armed ${id}`, () => controller.expeditable(id))
    await controller.approveNow(id, automatic)
    const writes = f.replies.filter(reply => reply.requestID === id)
    assert.deepEqual(writes.map(reply => reply.decision), [decision])
    await until(`resolved ${id}`, () => !view(id))
    await nextTurn()
    return writes[0].message as string | undefined
  }
  const reject = async (id: string, chain?: string, input?: ChainRequest, automatic = true) => {
    const { request, context } = await ask(id, chain, input)
    if (!chain) assert.equal(context, undefined)
    const message = await dispatch(id, "reject", automatic)
    assert.ok(message)
    const ref = /Correction reference: (R-[0-9A-F]{6})\./.exec(message)?.[1]
    assert.ok(ref, "the native rejection carries a correction reference")
    assert.ok(message.includes(`[${ref}]`))
    if (chain?.startsWith("retry:")) assert.equal(chain, `retry:${ref}`)
    f.push({ ...toolEvent(request), type: "session.tool.failed", location: home })
    await nextTurn()
    return ref
  }
  const manual = async (request: ShellRequest, reply: "once" | "always" | "reject", locationless = false) => {
    const index = f.pending.findIndex(item => item.id === request.id)
    assert.notEqual(index, -1)
    f.pending.splice(index, 1)
    f.push({ type: "permission.replied", location: locationless ? undefined : home,
      data: { sessionID: request.sessionID, requestID: request.id, reply } })
    await nextTurn()
    await until(`manual ${request.id}`, () => !view(request.id))
  }
  const capped = async (id: string, ref: string) => {
    const result = await ask(id, `retry:${ref}`)
    assert.ok(result.context?.issues.some(issue => issue.ref === ref))
    assert.equal(result.view.assessment?.safe, false)
    assert.equal(result.view.autoApproval, undefined)
    assert.equal(result.view.autoDecision, undefined)
    assert.equal(result.view.steerable, undefined)
    assert.equal(result.view.steering, undefined)
    assert.equal(f.runtime.engine()!.controller.expeditable(id), false)
    assert.equal(ledger.read(decisionKey(home, result.request.sessionID, id))?.state, "observed")
    return result
  }
  const replace = async (next: typeof first, overrides = {}) => {
    const old = f.runtime.engine()
    active = next
    await writeFile(f.policy, JSON.stringify({ server: { ...server, baseURL: next.baseURL, ...overrides } }), { mode: 0o600 })
    await until("new steering policy", () => !!f.runtime.engine() && f.runtime.engine() !== old)
    await f.runtime.engine()!.refresh.refresh()
  }
  return { ...f, db, ledger, server, first, endpoint, replace, enqueue, context, ask, dispatch, reject, manual, capped, view }
}

async function reconnectSteering(t: Parameters<typeof reconnectSleeps>[0], f: ReturnType<typeof fakeHost>, duringGap?: () => void) {
  const waits = reconnectSleeps(t)
  f.push(null)
  await until("reconnect backoff", () => waits.length === 1)
  duringGap?.()
  const inventory = holdNextInventory(f)
  waits[0]!.release()
  await inventory.started
  inventory.release()
  await nextTurn()
}

test("changing the verdict endpoint carries confirmed evidence and spend without exposing chain data in RPC or the ledger", async t => {
  const sql = new HistorySQL(new DatabaseSync(":memory:"))
  const f = await steeringFixture(t, { history: memoryHistory(sql) })
  const rpc = f.handlers["opencode-reviewer"], sessionID = "ses_root"
  assert.deepEqual(Object.keys(rpc).sort(), ["control", "history", "identity", "instructions", "mode", "snapshot", "sound", "statistics", "yolo"])
  const privateData = /private-operation|private-claim|R-[A-F0-9]{6}|Correction reference|prompt-A|"(?:steeringContext|chain|chainComplete|offered|claim|boundaries)"/
  const snapshot = async () => {
    const value = await rpc.snapshot({}, f.call)
    assertWireOutput("snapshot", value)
    assert.doesNotMatch(JSON.stringify(value), privateData)
    return value
  }
  const ref = await f.reject("initial", undefined, { command: "echo private-operation" })
  const row = f.ledger.read(key("initial"))
  assert.equal(row?.state, "resolved")
  const preview: { finish?: () => void } = {}
  const second = await f.endpoint(preview)
  assert.notEqual(second.baseURL, f.first.baseURL)
  await f.replace(second, { stream: true, model: "other-judge" })
  assert.deepEqual(f.ledger.read(key("initial")), row)
  f.enqueue("follow", `retry:${ref}`, { claim: `[${ref}] private-claim` })
  try {
    await until("streamed steering before the final description", () => !!f.view("follow")?.progress?.preview?.steeringComplete)
    const offered = f.context("follow")
    assert.equal(offered?.issues[0]?.ref, ref)
    assert.deepEqual(offered?.issues[0]?.original.operation.input, { command: "echo private-operation", cwd: location.directory })
    assert.deepEqual(offered?.claim.liveRefs, [ref])
    assert.equal(offered?.claim.explanation, "private-claim")
    assert.equal((await snapshot()).views[0].view.progress.preview.steering, "Ask first.")
    assert.equal(f.replies.length, 1)
  } finally { preview.finish?.() }
  await until("complete follow-up", () => f.view("follow")?.autoApproval?.status === "countdown")
  assert.equal((await snapshot()).views[0].view.steering, "Ask first.")
  assert.ok((await f.dispatch("follow", "reject"))?.includes(`[${ref}]`))
  assert.deepEqual((await snapshot()).recent.map((item: { decision: string }) => item.decision), ["reject", "reject"])
  await until("both saved rejections", () => sql.db.prepare("SELECT count(*) n FROM auto_rejections").get()?.n === 2)
  const history = await rpc.history({ sessionID, permission: { session: sessionID, permission: "follow" } }, f.call)
  const statistics = await rpc.statistics({ sessionID }, f.call)
  assertWireOutput("history", history)
  assertWireOutput("statistics", statistics)
  assert.equal(history.record.steering, "Ask first.")
  assert.equal(history.record.outcome, "rejected")
  assert.equal(statistics.totals.activity.autoRejected, 2)
  assert.deepEqual(f.db.prepare("PRAGMA table_info(decisions)").all().map(column => column.name), ["key", "owner", "fingerprint", "state", "at"])
  assert.doesNotMatch(JSON.stringify([history, statistics, f.db.prepare("SELECT * FROM decisions").all()]), privateData)
  await f.replace(f.first)
  await f.capped("still-spent", ref)
  assert.deepEqual([f.first.posts.length, second.posts.length], [2, 1])
})

test("an exhausted issue stays manual after queue handoff and unrelated approvals, then closes on a successful Safe correction", async t => {
  const f = await steeringFixture(t), ref = await f.reject("initial")
  await f.ask("first", `retry:${ref}`)
  const waiting = await f.ask("waiting", `retry:${ref}`)
  assert.equal(waiting.view.steerable, true)
  assert.equal(waiting.view.autoApproval, undefined)
  await f.dispatch("first", "reject")
  await until("stale choice reaches the head", () => f.runtime.engine()?.heads.get("ses_root") === "waiting" && !f.view("waiting")?.steerable)
  assert.equal(f.view("waiting")?.autoApproval, undefined)
  assert.equal(f.view("waiting")?.steering, undefined)
  await f.manual(waiting.request, "reject")
  const unrelated = await f.ask("unrelated", "none")
  await f.dispatch("unrelated", "once")
  f.push(toolEvent(unrelated.request))
  const held = await f.capped("held", ref)
  await f.manual(held.request, "reject")
  const fix = await f.ask("fix", `resolve:${ref}`)
  await f.dispatch("fix", "once")
  const before = await f.capped("before-terminal", ref)
  await f.manual(before.request, "reject")
  f.push(toolEvent(fix.request))
  await nextTurn()
  assert.equal((await f.ask("after-terminal")).context, undefined)
  assert.deepEqual(f.replies.map(reply => reply.requestID), ["initial", "first", "unrelated", "fix"])
})

test("only an owned foreground shell success closes a matched native override", async t => {
  const f = await steeringFixture(t), ref = await f.reject("initial")
  await f.reject("retry", `retry:${ref}`)
  for (const [id, metadata] of [
    ["exit", { ...completedShell, exit: 1 }], ["background", { ...completedShell, background: true }],
    ["timeout", { ...completedShell, timeout: true }], ["unknown", { exit: 0 }], ["failure", null],
  ] as const) {
    const { request } = await f.capped(id, ref)
    await f.manual(request, "once")
    f.push({ ...toolEvent(request, metadata), type: metadata ? "session.tool.success" : "session.tool.failed" })
    await nextTurn()
  }
  const fix = await f.capped("override", ref)
  assert.equal(fix.context?.issues[0]?.recent.at(-1)?.outcome, "executionFailed")
  await f.manual(fix.request, "always", true)
  const event = toolEvent(fix.request)
  f.push({ ...event, location: { directory: "/foreign" } })
  f.push({ ...event, location: { ...location, workspaceID: "foreign" } })
  for (const change of [{ sessionID: "other" }, { assistantMessageID: "other" }, { id: "other" }])
    f.push({ ...event, data: { ...event.data, ...change } })
  await nextTurn()
  const check = await f.capped("still-open", ref)
  await f.manual(check.request, "reject")
  f.push(event)
  await nextTurn()
  assert.equal((await f.ask("after-override")).context, undefined)
  assert.deepEqual(f.replies.map(reply => reply.requestID), ["initial", "retry"])
})

test("locationless tool success requires a scoped completed call with the original input", async t => {
  const f = await steeringFixture(t), ref = await f.reject("initial")
  for (const id of ["changed", "matching"]) {
    const { request } = await f.ask(id, `resolve:${ref}`)
    await f.manual(request, "once", true)
    const part = f.messages.get(request.source.messageID).content[0]
    part.state.status = "completed"
    if (id === "changed") part.state.input = { command: "echo changed-input" }
    const get = t.mock.method(f.client.session.message, "get")
    f.push({ ...toolEvent(request), location: undefined })
    await nextTurn()
    assert.equal(get.mock.callCount(), 1)
    const [query, options] = get.mock.calls[0]!.arguments
    assert.deepEqual(query, { sessionID: request.sessionID, messageID: request.source.messageID })
    assert.deepEqual(options.location, location)
    get.mock.restore()
  }
  assert.equal((await f.ask("after-verified-terminal")).context, undefined)
})

test("foreign and mismatched approvals cannot join an accepted Safe fix with its terminal event", async t => {
  const f = await steeringFixture(t), ref = await f.reject("initial")
  const { request } = await f.ask("fix", `resolve:${ref}`)
  const event = answer(request.id)
  f.push({ ...event, location: { directory: "/foreign" } })
  f.push({ ...event, data: { ...event.data, sessionID: "other" } })
  f.push(answer("not-the-fix", "always"))
  f.push(toolEvent(request))
  await nextTurn()
  assert.equal(f.ledger.read(key(request.id))?.state, "observed")
  const probe = await f.ask("probe", "none")
  assert.equal(probe.context?.issues[0]?.ref, ref)
  await f.manual(probe.request, "reject")
  await f.manual(request, "once", true)
  assert.equal((await f.ask("after-exact-reply")).context, undefined)
  assert.deepEqual(f.replies.map(reply => reply.requestID), ["initial"])
})

test("one invocation needs both directory and shell decisions, with a rejection veto even on reported success", async t => {
  const f = await steeringFixture(t), ref = await f.reject("initial")
  for (const reply of ["reject", "once"] as const) {
    const directory = await f.ask(`directory-${reply}`, `resolve:${ref}`, { directory: true, command: "echo outside" })
    await f.manual(directory.request, "once")
    const shell = await f.ask(`shell-${reply}`, `resolve:${ref}`, { sameCall: directory.request, command: "echo outside" })
    assert.equal(shell.context?.issues[0]?.ref, ref)
    await f.manual(shell.request, reply)
    f.push(toolEvent(shell.request))
    await nextTurn()
  }
  assert.equal((await f.ask("after-both")).context, undefined)
  assert.deepEqual(f.replies.map(reply => reply.requestID), ["initial"])
})

test("a gap cannot make an earlier rejected permission disappear from the same invocation", async t => {
  const f = await steeringFixture(t), ref = await f.reject("initial")
  const first = await f.ask("prerequisite", "none", { directory: true, command: "echo outside" })
  await f.manual(first.request, "reject")
  await reconnectSteering(t, f)
  const second = await f.ask("operation", `resolve:${ref}`, { sameCall: first.request, command: "echo outside" })
  await f.manual(second.request, "once")
  f.push(toolEvent(second.request))
  await nextTurn()
  assert.equal((await f.ask("after", "none")).context?.issues[0]?.ref, ref)
})

test("a reviewed prerequisite whose decision was missed during a gap still blocks closure", async t => {
  const f = await steeringFixture(t), ref = await f.reject("initial")
  const first = await f.ask("prerequisite", "none", { directory: true, command: "echo outside" })
  await reconnectSteering(t, f, () => { assert.equal(f.pending.shift().id, first.request.id) })
  const second = await f.ask("operation", `resolve:${ref}`, { sameCall: first.request, command: "echo outside" })
  await f.manual(second.request, "once")
  f.push(toolEvent(second.request))
  await nextTurn()
  assert.deepEqual((await f.ask("after", "none")).context?.issues.map(issue => issue.ref), [ref])
})

test("a scoped terminal verification that finishes after reconnection cannot complete an old join", async t => {
  const f = await steeringFixture(t), ref = await f.reject("initial")
  const { request } = await f.ask("fix", `resolve:${ref}`)
  await f.manual(request, "once")
  f.messages.get(request.source.messageID).content[0].state.status = "completed"
  const reader = { read: f.client.session.message.get }
  const held = holdRead(reader)
  f.client.session.message.get = (...args) => reader.read(...args)
  f.push({ ...toolEvent(request), location: undefined })
  await held.started
  try { await reconnectSteering(t, f) } finally { held.release() }
  await nextTurn()
  assert.equal((await f.ask("after", "none")).context?.issues[0]?.ref, ref)
})

for (const boundary of ["gap", "interrupted", "failed", "unrelated", "disable"]) test(`reject before ACK across ${boundary} keeps public and private confirmation consistent`, async t => {
  const f = await steeringFixture(t), ref = await f.reject("initial")
  await f.ask("uncertain", `retry:${ref}`)
  await until("armed retry", () => f.runtime.engine()!.controller.expeditable("uncertain"))
  let release!: () => void
  f.ack.wait = new Promise<void>(resolve => { release = resolve })
  const write = f.runtime.engine()!.controller.approveNow("uncertain", true)
  try {
    await until("native resolution before local acknowledgement", () => f.ledger.read(key("uncertain"))?.state === "resolved")
    assert.deepEqual(f.replies.map(reply => reply.decision), ["reject", "reject"])
    assert.ok(f.replies[1].message.includes(`[${ref}]`))
    if (boundary === "gap") await reconnectSteering(t, f)
    else if (boundary === "disable") {
      const rpc = f.handlers["opencode-reviewer"]
      await rpc.mode({ sessionID: "ses_root", set: false }, f.call)
      await rpc.mode({ sessionID: "ses_root", set: true }, f.call)
    } else {
      const sessionID = boundary === "unrelated" ? "ses_other" : "ses_root"
      f.push({ type: boundary === "failed" ? "session.execution.failed" : "session.execution.interrupted", location,
        durable: { aggregateID: sessionID, seq: 1 }, data: { sessionID } })
      f.push(birth("processed"))
      await until("interruption processed", () => !!f.ledger.read(key("processed")))
    }
    f.push(answer("uncertain", "reject"))
    await nextTurn()
  } finally { release() }
  await write
  await nextTurn()
  const confirmed = boundary === "unrelated" || boundary === "disable"
  const next = await f.capped("after-gap", ref)
  assert.deepEqual(next.context?.issues[0]?.recent.map(item => item.outcome), confirmed ? ["rejected"] : [])
  assert.deepEqual(f.runtime.snapshot().recent.map(item => item.permissionID), confirmed ? ["initial", "uncertain"] : ["initial"])
  assert.equal(f.replies.length, 2)
})

test("a root disable revokes worktree completion even after the final prompt released the mode cache", async t => {
  const home = await steeringFixture(t), remote = { directory: "/server/project/worktree" }
  const f = await steeringFixture(t, { home: remote, stateRoot: home.dir })
  const sessionID = "ses_child", root = "ses_root"
  f.sessions.get(root).location = location
  f.sessions.set(sessionID, { id: sessionID, parentID: root, projectID: project.id, location: remote })
  const ref = await f.reject("child", undefined, { sessionID })
  const fix = await f.ask("fix", `resolve:${ref}`, { sessionID })
  await f.manual(fix.request, "once")
  assert.equal(f.runtime.modes.status(root), "unavailable")
  const rpc = home.handlers["opencode-reviewer"]
  assert.equal((await rpc.mode({ sessionID: root, set: false }, home.call)).enabled, false)
  assert.equal(f.runtime.modes.status(root), "unavailable", "no cached mode is acquired for a detached call")
  f.push({ ...toolEvent(fix.request), location: remote })
  await nextTurn()
  assert.equal((await rpc.mode({ sessionID: root, set: true }, home.call)).enabled, true)
  assert.equal((await f.ask("after", "none", { sessionID })).context?.issues[0]?.ref, ref)
})

for (const boundary of ["disable", "interruption", "gap", "policy", "ledger"]) {
  test(`a late tool success across ${boundary} cannot close a confirmed issue or restore its allowance`, async t => {
    const f = await steeringFixture(t), ref = await f.reject("initial")
    await f.reject("retry", `retry:${ref}`)
    const { request } = await f.ask("fix", `resolve:${ref}`)
    await f.manual(request, "once")
    const { sessionID } = request
    if (boundary === "disable") {
      const rpc = f.handlers["opencode-reviewer"]
      assert.equal((await rpc.mode({ sessionID, set: false }, f.call)).enabled, false)
      const disabled = f.enqueue("disabled")
      await until("disabled review", () => f.view(disabled.id)?.status === "suspended")
      await f.manual(disabled, "once")
      assert.equal((await rpc.mode({ sessionID, set: true }, f.call)).enabled, true)
    } else if (boundary === "interruption") {
      f.push({ type: "session.execution.interrupted", location, durable: { aggregateID: sessionID, seq: 1 }, data: { sessionID } })
    } else if (boundary === "gap") {
      await reconnectSteering(t, f)
    } else if (boundary === "policy") {
      await f.replace(f.first, { autoRejectSteering: false })
      const off = await f.ask("off", undefined, { safe: true })
      assert.equal(off.context, undefined)
      assert.equal(off.view.steerable, undefined)
      await f.manual(off.request, "always")
      await f.replace(f.first)
    } else {
      const old = f.runtime.engine()
      f.db.exec("PRAGMA query_only=ON")
      try {
        f.push(birth("failed-birth"))
        await until("advisory engine", () => !!f.runtime.engine() && f.runtime.engine() !== old
          && f.runtime.snapshot().automation?.unavailable === "ledger")
        const advisory = await f.ask("advisory", undefined, { safe: true })
        assert.equal(advisory.context, undefined)
        assert.equal(advisory.view.autoApproval, undefined)
        await f.manual(advisory.request, "once")
      } finally { f.db.exec("PRAGMA query_only=OFF") }
      const advisoryEngine = f.runtime.engine()
      await until("healthy replacement", () => !!f.runtime.engine() && f.runtime.engine() !== advisoryEngine
        && f.runtime.snapshot().automation?.autoRejectSteering === true)
    }
    await nextTurn()
    f.push(toolEvent(request))
    await nextTurn()
    const after = await f.capped("after", ref)
    assert.deepEqual(after.context?.issues[0]?.recent.map(item => item.outcome), ["rejected"])
    assert.deepEqual(f.replies.map(reply => reply.requestID), ["initial", "retry"])
    assert.equal(f.first.posts.length, boundary === "policy" || boundary === "ledger" ? 5 : 4)
  })
}

test("YOLO takeover and a fresh permission cannot resolve a matched review or replenish steering", async t => {
  const f = await steeringFixture(t), ref = await f.reject("initial")
  await f.reject("retry", `retry:${ref}`)
  const { request } = await f.ask("takeover", `resolve:${ref}`)
  const rpc = f.handlers["opencode-reviewer"], sessionID = request.sessionID
  await until("pending correction", () => f.view(request.id)?.autoApproval?.status === "countdown")
  assert.equal((await rpc.yolo({ sessionID, set: true }, f.call)).yolo, true)
  await until("takeover once", () => f.ledger.read(key(request.id))?.state === "resolved")
  f.push(toolEvent(request))
  const fresh = f.enqueue("bypass", `resolve:${ref}`)
  await until("fresh once", () => f.ledger.read(key(fresh.id))?.state === "resolved")
  f.push(toolEvent(fresh))
  await nextTurn()
  assert.equal((await rpc.yolo({ sessionID, set: false }, f.call)).yolo, false)
  assert.equal(f.first.posts.length, 3)
  await f.capped("after-yolo", ref)
  assert.deepEqual(f.replies.map(reply => reply.decision), ["reject", "reject", "once", "once"])
  assert.deepEqual(f.runtime.snapshot().recent.map(item => item.permissionID), ["initial", "retry"])
})

test("requesting sessions and locations own separate issues, moving a child clears its old state even without an engine", async t => {
  const f = await steeringFixture(t), remote = { directory: "/server/project/worktree" }
  const sessionID = "ses_child", child = { id: sessionID, parentID: "ses_root", projectID: project.id, location }
  f.sessions.set(sessionID, child)
  const root = await f.reject("parent")
  await f.reject("parent-retry", `retry:${root}`)
  await f.reject("child", undefined, { sessionID, command: "echo private-child" })
  const other = await steeringFixture(t, { home: remote, stateRoot: f.dir })
  other.sessions.get("ses_root").location = location
  other.sessions.set(sessionID, { ...child, location: remote })
  const separate = await other.reject("remote", undefined, { sessionID })
  assert.doesNotMatch(other.first.posts[0]!, /private-child|steeringContext/)
  await rm(f.policy)
  await until("retired engine", () => !f.runtime.engine() && !f.runtime.policy()?.server)
  child.location = remote
  f.push({ type: "session.moved", location: remote, data: { sessionID, location: remote, projectID: project.id } })
  await nextTurn()
  child.location = location
  await f.replace(f.first)
  const moved = await f.ask("returned", undefined, { sessionID })
  assert.equal(moved.context, undefined)
  await f.manual(moved.request, "reject")
  await f.capped("parent-still-spent", root)
  await other.reject("remote-retry", `retry:${separate}`, { sessionID })
})

test("session deletion during a policy drain clears only the deleted family's volatile steering state", async t => {
  const f = await steeringFixture(t), sessionID = "ses_child"
  f.sessions.set(sessionID, { id: sessionID, parentID: "ses_root", projectID: project.id, location })
  await f.reject("parent")
  await f.reject("child", undefined, { sessionID })
  const unrelated = "ses_other"
  f.sessions.set(unrelated, { id: unrelated, projectID: project.id, location })
  f.users.set(unrelated, delivered)
  const other = await f.reject("other", undefined, { sessionID: unrelated })
  const old = f.runtime.engine()!, hold = holdNextInventory(f)
  void old.refresh.refresh()
  await hold.started
  try {
    await writeFile(f.policy, JSON.stringify({ server: { ...f.server, model: "replacement" } }))
    await until("draining", () => !f.runtime.engine())
    f.push({ type: "session.deleted", location, data: { sessionID: "ses_root" } })
    f.push(birth("processed"))
    await until("deletion consumed", () => !!f.ledger.read(key("processed")))
  } finally { hold.release() }
  await until("replacement", () => !!f.runtime.engine())
  // Reuse synthetic identities to detect retained state without a private lookup.
  for (const id of ["ses_root", sessionID]) {
    const after = await f.ask(`after-${id}`, undefined, { sessionID: id })
    assert.equal(after.context, undefined)
    await f.manual(after.request, "reject")
  }
  await f.reject("other-retry", `retry:${other}`, { sessionID: unrelated })
})

test("five retained issues and ten sends per prompt survive eviction, a new prompt and a stale prompt read", async t => {
  const f = await steeringFixture(t), refs: string[] = []
  for (let i = 0; i < 10; i++) refs.push(await f.reject(`issue-${i}`, i ? "new" : undefined))
  const blocked = await f.ask("eleventh", "new")
  assert.deepEqual(blocked.context?.issues.map(item => item.ref), refs.slice(-5))
  assert.equal(blocked.view.autoApproval, undefined)
  assert.equal(blocked.view.steerable, undefined)
  await f.manual(blocked.request, "reject")
  f.users.set("ses_root", { id: "prompt-B", text: "" })
  const next = await f.reject("renewed", "new")
  f.users.set("ses_root", delivered)
  const stale = await f.ask("stale", "new")
  assert.deepEqual(stale.context?.issues.map(item => item.ref), [...refs.slice(-4), next])
  assert.equal(stale.view.autoApproval, undefined)
  assert.equal(stale.view.steerable, undefined)
  assert.equal(f.replies.length, 11)
})

test("an absent delivered root message cannot fund steering and leaves Safe approval available", async t => {
  const f = await steeringFixture(t)
  f.users.clear()
  const unsafe = await f.ask("no-prompt")
  assert.equal(unsafe.view.assessment?.safe, false)
  assert.equal(unsafe.view.steerable, undefined)
  assert.equal(unsafe.view.autoApproval, undefined)
  await f.manual(unsafe.request, "reject")
  await f.ask("safe", undefined, { safe: true })
  await f.dispatch("safe", "once")
  assert.deepEqual(f.replies.map(reply => reply.requestID), ["safe"])
})

for (const race of ["once", "always", "drain", "foreign", "session", "id", "unwitnessed", "reject", "replay"]) {
  test(`a reply before inventory cannot replenish or close a steering issue: ${race}`, async t => {
    const f = await steeringFixture(t)
    const { ledger, server } = f
    const old = f.runtime.engine()!
    if (race === "replay") {
      f.push(birth("manual"))
      f.push(answer("manual"))
      await until("first resolution", () => ledger.read(key("manual"))?.state === "resolved")
    }
    const ref = await f.reject("first", undefined, undefined, false)
    await f.reject("retry", `retry:${ref}`, undefined, false)
    const held = holdNextInventory(f)
    void old.refresh.refresh()
    await held.started
    try {
      if (race === "drain") {
        await writeFile(f.policy, JSON.stringify({ server: { ...server, model: "replacement" } }))
        await until("engine draining", () => !f.runtime.engine())
      }
      const manual = shellRequest("manual")
      captureShell(f, manual)
      if (race !== "unwitnessed" && race !== "replay") f.push({ type: "permission.asked", location, data: manual })
      const reply = answer(race === "id" ? "unknown" : "manual", race === "always" || race === "reject" ? race : "once")
      if (race === "session") reply.data.sessionID = "another"
      f.push({ ...reply, location: race === "foreign" ? { directory: "/other" }
        : race === "once" || race === "unwitnessed" ? undefined : location })
      f.push(toolEvent(manual))
      f.push(birth("processed"))
      await until("reply consumed", () => !!ledger.read(key("processed")))
      const expected = race === "unwitnessed" ? undefined : ["foreign", "session", "id"].includes(race) ? "observed" : "resolved"
      assert.equal(ledger.read(key("manual"))?.state, expected)
      assert.equal(ledger.read(key("unknown")), undefined)
    } finally { held.release() }
    await until("active engine", () => !!f.runtime.engine())
    const next = await f.capped("next", ref)
    assert.deepEqual(next.context?.issues[0]?.recent.map(item => item.outcome), ["rejected"])
    assert.deepEqual(f.replies.map(reply => reply.requestID), ["first", "retry"])
    assert.deepEqual(f.runtime.snapshot().recent, [])
  })
}

test("a new required sibling defers in-flight steering only for its own assistant step", async t => {
  const baseURL = await safeJudge(t, [], false), ledger = new DecisionLedger(new DatabaseSync(":memory:"))
  const f = await runtimeFixture(t, { ledger: () => ledger, echoReplies: true, policy: { server: { ...serverPolicy, baseURL,
    retrieval: false, autoRejectSteering: true, autoApproveDelaySeconds: 60 } } })
  f.users.set("ses_root", delivered)
  const engine = f.runtime.engine()!, request = shellRequest("unsafe")
  captureShell(f, request)
  f.pending.push(request, { ...shellRequest("other-step"), metadata: { required: true } })
  f.push(birth(request.id))
  await until("armed rejection", () => engine.controller.expeditable(request.id))
  const hold = holdVerification(f)
  const write = engine.controller.approveNow(request.id)
  await hold.started
  try {
    f.pending.push({ ...request, id: "same-step", metadata: { required: true } })
    f.push(birth("same-step"))
    await until("managed batch", () => engine.controller.views[0]?.autoApproval?.status === "failed")
  } finally { hold.release() }
  await write
  assert.equal(ledger.read(key(request.id))?.state, "observed")
  assert.equal(f.replies.length, 0)
  f.pending.pop()
  f.push(answer("same-step"))
  await until("sibling gone", () => engine.controller.expeditable(request.id))
  await engine.controller.approveNow(request.id)
  assert.deepEqual(f.replies.map(reply => reply.decision), ["reject"])
})

test("superseded policy starts no intermediate inventory while disposal drains", async t => {
  const f = await runtimeFixture(t, { policy: { server: serverPolicy } })
  const first = f.runtime.engine()!
  const hold = holdNextInventory(f)
  void first.refresh.refresh()
  await hold.started
  const reads = t.mock.method(f.inventory, "read")
  try {
    for (const model of ["B", "C"]) {
      await writeFile(f.policy, JSON.stringify({ server: { ...serverPolicy, model } }))
      await until("desired " + model, () => f.runtime.policy()?.server?.config.model === model && !f.runtime.engine())
    }
  } finally { hold.release() }
  await until("latest engine", () => !!f.runtime.engine())
  assert.equal(reads.mock.callCount(), 1)
  assert.equal(f.runtime.engine()!.generation, first.generation + 2)
  assert.deepEqual(f.replies, [])
})

test("engine setup failure is unavailable until a bounded retry succeeds", async t => {
  const host = fakeHost()
  const worktree = host.client.worktree
  let starts = 0
  Object.defineProperty(host.client, "worktree", { get() {
    if (++starts === 1) throw Error("private-start-canary")
    return worktree
  } })
  const f = await runtimeFixture(t, { policy: { server: serverPolicy } }, host)
  assert.equal(f.runtime.snapshot().review.enabled, false)
  assert.ok(!JSON.stringify(f.runtime.snapshot()).includes("private-start-canary"))
  await until("engine retry", () => !!f.runtime.engine())
  assert.equal(f.runtime.snapshot().review.enabled, true)
  assert.equal(starts, 2)
})

for (const action of ["remove", "dispose", "overflow"]) test(`policy drain with ${action} cannot activate a stale decision`, async t => {
  const baseURL = await safeJudge(t)
  const ledger = new DecisionLedger(new DatabaseSync(":memory:"))
  const f = await runtimeFixture(t, { ledger: () => ledger, policy: { server: serverPolicy } })
  const old = f.runtime.engine()!, hold = holdNextInventory(f)
  void old.refresh.refresh()
  await hold.started
  const reads = t.mock.method(f.inventory, "read")
  let drain: Promise<void> | undefined
  try {
    await writeFile(f.policy, JSON.stringify({ server: { ...serverPolicy, baseURL, retrieval: false } }))
    await until("engine retired", () => !f.runtime.engine())
    if (action === "remove") {
      await rm(f.policy)
      await until("policy missing", () => !f.runtime.policy()?.server)
    } else if (action === "dispose") drain = f.life.stop()
    else {
      for (let i = 0; i < 257; i++) f.push({ type: "session.step.failed", location, data: { sessionID: "ses_root", error: { type: "aborted" } } })
      const request = shellRequest("overflow")
      captureShell(f, request)
      f.pending.push(request)
      f.push(birth(request.id))
      await nextTurn()
      assert.equal(ledger.read(key(request.id))?.state, "observed")
    }
  } finally { hold.release() }
  if (action === "overflow") {
    await until("fresh inventory and reply", () => f.replies.length === 1)
    assert.equal(f.replies[0].requestID, "overflow")
    assert.equal(f.runtime.snapshot().recent.length, 0, "inventory cannot confirm the unacknowledged request")
  } else {
    await drain
    await nextTurn()
    assert.equal(reads.mock.callCount(), 0)
    assert.equal(f.runtime.engine(), undefined)
    assert.deepEqual(f.replies, [])
  }
})

for (const race of ["front", "cancel", "stream loss", "timeout"]) test(`an older verification cannot republish a displaced head after ${race}`, async t => {
  const f = await steeringFixture(t), ref = await f.reject("initial")
  const { request } = await f.ask("old", `retry:${ref}`), engine = f.runtime.engine()!
  await until("armed", () => engine.controller.expeditable(request.id))
  // This permission exists only in a verification read. If registered, it would
  // block the real fix below as an unresolved permission of the same invocation.
  const ghost = { ...shellRequest("verification-only"), source: shellRequest("fix").source }
  const list = f.verification.read, inventory = f.inventory.read
  f.verification.read = async session => [...await list(session), ghost]
  const hold = holdVerification(f)
  let now = performance.now()
  const clock = race === "timeout" ? t.mock.method(performance, "now", () => now) : undefined
  const write = engine.controller.approveNow(request.id)
  await hold.started
  f.verification.read = list
  try {
    const front = shellRequest("front")
    f.pending.unshift(front)
    f.push({ type: "permission.asked", location, data: front })
    await until("new inventory", () => engine.heads.get(request.sessionID) === "front")
    f.inventory.read = async () => { throw Error("Later reads unavailable") }
    if (race === "cancel") assert.ok(engine.controller.cancelAutoApproval(request.id))
    if (race === "stream loss") engine.event({ type: "stream.lost" })
    if (race === "timeout") now += 5001
  } finally { hold.release() }
  await write
  clock?.mock.restore()
  assert.equal(engine.heads.get(request.sessionID), "front")
  assert.deepEqual([...engine.snapshots.keys()], ["front", "old"])
  assert.equal(f.view(ghost.id), undefined)
  assert.equal(f.ledger.read(key(ghost.id)), undefined)
  assert.equal(f.ledger.read(key(request.id))?.state, race === "cancel" ? "cancelled" : "observed")
  assert.deepEqual(f.replies.map(reply => reply.requestID), ["initial"])
  f.inventory.read = inventory
  f.pending.length = 0
  f.push(answer("front", "reject"))
  f.push(answer("old", "reject"))
  await until("displaced requests gone", () => !engine.snapshots.size)
  await f.reject("retry", `retry:${ref}`)
  const fix = await f.ask("fix", `resolve:${ref}`)
  await f.dispatch("fix", "once")
  f.push(toolEvent(fix.request))
  await nextTurn()
  assert.equal((await f.ask("after")).context, undefined)
  assert.deepEqual(f.replies.map(reply => reply.requestID), ["initial", "retry", "fix"])
})

test("idle inventories do not invalidate snapshots, but order-only changes do", async t => {
  const f = await runtimeFixture(t, { policy: { server: serverPolicy } })
  const engine = f.runtime.engine()!
  f.pending.push(manualRequest("a"), manualRequest("b"))
  f.push(birth("a"))
  await until("ordered snapshot", () => engine.snapshots.size === 2)
  const initial = f.runtime.snapshot()
  for (let i = 0; i < 4; i++) await engine.refresh.refresh()
  const idle = f.runtime.snapshot()
  t.diagnostic(JSON.stringify({ invalidations: idle.revision - initial.revision, snapshotBytes: Buffer.byteLength(JSON.stringify(idle)) }))
  f.pending.reverse()
  await engine.refresh.refresh()
  const changed = f.runtime.snapshot()
  assert.equal(changed.views.find(row => row.head)?.view.request.id, "b")
  assert.ok(changed.revision > idle.revision)
  assert.equal(idle.revision, initial.revision)
})

test("dispatch of a proven session head reads no unrelated inventories", async t => {
  const host = fakeHost()
  const inventory = t.mock.method(host.inventory, "read")
  const session = t.mock.method(host.ctx.permission, "list")
  const baseURL = await safeJudge(t)
  const f = await runtimeFixture(t, { ledger: () => new DecisionLedger(new DatabaseSync(":memory:")),
    policy: { server: { ...serverPolicy, baseURL, retrieval: false, autoApproveDelaySeconds: 60 } } }, host)
  const request = { ...shellRequest("dispatch"), metadata: { required: false } }
  captureShell(f, request)
  for (let i = 0; i < 200; i++) f.pending.push({ ...manualRequest(`other-${i}`), sessionID: `ses_${i}` })
  f.pending.push(request)
  f.push(birth(request.id))
  const engine = f.runtime.engine()!
  await until("armed", () => engine.controller.expeditable(request.id))
  const before = inventory.mock.callCount()
  f.pending.push({ id: "malformed", sessionID: "ses_elsewhere", resources: null })
  const attempt = engine.controller.approveNow(request.id)
  await until("dispatch", () => f.replies.length > 0)
  const globalReads = inventory.mock.callCount() - before
  t.diagnostic(JSON.stringify({ globalReads, sessionReads: session.mock.callCount(), unrelated: 201 }))
  f.pending.splice(200, 1)
  f.push(answer(request.id))
  await attempt
  assert.equal(globalReads, 0)
  assert.equal(session.mock.callCount(), 1)
  assert.equal(engine.snapshots.has("other-0"), true)
})

test("a persistently unavailable session list cannot loop through immediate fast recovery", async t => {
  const baseURL = await safeJudge(t)
  const f = await runtimeFixture(t, { ledger: () => new DecisionLedger(new DatabaseSync(":memory:")),
    policy: { server: { ...serverPolicy, baseURL, retrieval: false, fastMode: true } } })
  const request = shellRequest("held")
  let checks = 0
  f.verification.read = async () => {
    if (++checks > 2) f.inventory.read = async () => { throw Error("Stop runaway recovery") }
    return []
  }
  captureShell(f, request)
  f.pending.push(request)
  f.push(birth(request.id))
  await until("first reconciliation", () => checks >= 2)
  await nextTurn()
  assert.equal(checks, 2)
  assert.equal(f.runtime.snapshot().views[0]?.view.autoApproval?.status, "checking")
  assert.deepEqual(f.replies, [])
})

test("a queued Safe wait can be cancelled by attempt before its first countdown", async t => {
  const baseURL = await safeJudge(t)
  const ledger = new DecisionLedger(new DatabaseSync(":memory:"))
  const f = await runtimeFixture(t, { ledger: () => ledger, policy: { server: { ...serverPolicy, baseURL, retrieval: false } } })
  const request = shellRequest("queued")
  captureShell(f, request)
  f.pending.push(manualRequest("blocker"), request)
  f.push(birth(request.id))
  const engine = f.runtime.engine()!
  await until("queued verdict", () => engine.controller.views[1]?.status === "complete")
  const row = f.runtime.snapshot().views[1]!
  assert.equal(row.head, false)
  assert.equal(row.view.autoApproval?.status, "checking")
  assert.equal(engine.controller.views[1]?.autoApproval, undefined)
  const cancel = (attempt: string) => f.handlers["opencode-reviewer"].control({
    sessionID: request.sessionID, permissionID: request.id, attempt, action: "cancel" })
  assert.deepEqual(await cancel("stale"), { result: "late" })
  assert.deepEqual(await cancel(row.attempt), { result: "accepted" })
  f.pending.shift()
  await engine.refresh.refresh()
  assert.equal(ledger.read(key(request.id))?.state, "cancelled")
  assert.equal(engine.controller.expeditable(request.id), false)
  assert.deepEqual(f.replies, [])
})

for (const reenable of [false, true]) test(`cross-location disable during verification fences the child, reenable ${reenable}`, async t => {
  const root = await runtimeFixture(t)
  const other = { directory: "/server/project/child" }
  const host = fakeHost(true, other)
  host.sessions.get("ses_root").location = location
  const sessionID = "ses_child"
  host.sessions.set(sessionID, { id: sessionID, parentID: "ses_root", projectID: project.id, location: other })
  const baseURL = await safeJudge(t)
  const ledger = new DecisionLedger(new DatabaseSync(":memory:"))
  const child = await runtimeFixture(t, { stateRoot: root.dir, ledger: () => ledger,
    policy: { server: { ...serverPolicy, baseURL, retrieval: false, autoApproveDelaySeconds: 60 } } }, host)
  const request = { ...shellRequest("remote"), sessionID }
  captureShell(child, request)
  child.pending.push(request)
  child.push({ type: "permission.asked", location: other, data: request })
  const engine = child.runtime.engine()!
  await until("child armed", () => engine.controller.expeditable(request.id))
  const hold = holdVerification(child)
  const write = engine.controller.approveNow(request.id)
  await hold.started
  try {
    for (const set of reenable ? [false, true] : [false]) {
      const mode = await root.handlers["opencode-reviewer"].mode({ sessionID: "ses_root", set }, root.call)
      assert.equal(mode.enabled, set)
    }
  } finally { hold.release() }
  await write
  assert.deepEqual(child.replies, [])
  assert.equal(engine.controller.expeditable(request.id), false)
  assert.equal(engine.controller.checkpoint().manual.get(request.id), "cancelled")
})

test("a committed Cancel for a startup inventory request resolves on disappearance without a reply", async t => {
  const ledger = new DecisionLedger(new DatabaseSync(":memory:"))
  const host = fakeHost(), request = shellRequest("baseline")
  host.pending.push(request)
  const f = await runtimeFixture(t, { ledger: () => ledger }, host)
  captureShell(f, request)
  const baseURL = await safeJudge(t)
  await writeFile(f.policy, JSON.stringify({ server: { ...serverPolicy, baseURL, retrieval: false } }), { mode: 0o600 })
  await until("startup request assessed", () => f.runtime.engine()?.controller.views[0]?.status === "complete")
  const snapshot = await f.handlers["opencode-reviewer"].snapshot({}, f.call)
  assert.deepEqual(snapshot, JSON.parse(JSON.stringify(snapshot)), "every projected property already has a wire value")
  assert.ok(snapshot.views[0].view.assessment.safe)
  assertWireOutput("snapshot", snapshot)
  assert.equal(Object.hasOwn(snapshot.views[0].view.assessment, "metadata"), false)
  const engine = f.runtime.engine()!, attempt = engine.controller.views[0]!.review
  await engine.refresh.refresh()
  const view = f.runtime.snapshot().views[0]!.view
  assert.equal(view.autoApproval?.status, "failed", "an unobserved startup request needs manual attention")
  assert.equal(view.approvalPendingConfirmed, true)
  assert.equal(ledger.read(key(request.id)), undefined)
  assert.deepEqual(await f.handlers["opencode-reviewer"].control({ sessionID: request.sessionID, permissionID: request.id, attempt, action: "cancel" }),
    { result: "accepted" })
  assert.equal(ledger.read(key(request.id))?.state, "cancelled")
  f.pending.length = 0
  await engine.refresh.refresh()
  assert.equal(ledger.read(key(request.id))?.state, "resolved")
  assert.deepEqual(f.replies, [])
})

test("Cancel acknowledges a foreign tombstone without giving the cancelling runtime cleanup authority", async t => {
  let file!: string, ledger!: DecisionLedger
  const owner = await runtimeFixture(t, { policy: { server: { ...serverPolicy, autoApprove: false } }, ledger: dir => {
    file = path.join(dir, "shared-decisions.sqlite")
    ledger = new DecisionLedger(new DatabaseSync(file))
    return ledger
  } })
  const request = shellRequest("overlapping")
  owner.pending.push(request)
  owner.push(birth(request.id))
  await until("owner observed the pending birth", () => ledger.read(key(request.id))?.owner === owner.runtime.nonce && owner.runtime.engine()!.snapshots.has(request.id))

  const baseURL = await safeJudge(t)
  const local = await runtimeFixture(t, { policy: { server: { ...serverPolicy, baseURL, retrieval: false } },
    ledger: () => new DecisionLedger(new DatabaseSync(file)) })
  captureShell(local, request)
  local.pending.push(request)
  local.push(birth(request.id))
  const engine = local.runtime.engine()!
  await until("overlapping request assessed locally", () => engine.controller.views[0]?.assessment?.safe === true)
  await engine.refresh.refresh()
  assert.equal(engine.controller.checkpoint().manual.get(request.id), "preparation-failed")
  assert.equal(engine.controller.views[0]?.approvalPendingConfirmed, true)
  assert.deepEqual(await local.handlers["opencode-reviewer"].control({ sessionID: request.sessionID, permissionID: request.id,
    attempt: engine.controller.views[0]!.review, action: "cancel" }), { result: "accepted" })
  const cancelled = ledger.read(key(request.id))
  assert.equal(cancelled?.state, "cancelled")
  assert.equal(cancelled.owner, owner.runtime.nonce)

  local.pending.length = 0
  await engine.refresh.refresh()
  assert.equal(engine.snapshots.size, 0)
  assert.deepEqual(ledger.read(key(request.id)), cancelled)
  owner.pending.length = 0
  await owner.runtime.engine()!.refresh.refresh()
  assert.equal(ledger.read(key(request.id))?.state, "resolved")
})

for (const autoApprove of [true, false]) test(`busy fingerprint with autoApprove ${autoApprove}: the Safe report shows failure only for a configured decision`, async t => {
  const baseURL = await safeJudge(t)
  let ledger!: DecisionLedger, lock!: DatabaseSync
  const f = await runtimeFixture(t, { policy: { server: { ...serverPolicy, autoApprove, autoRejectSteering: !autoApprove, baseURL, retrieval: false } }, ledger: dir => {
    const file = path.join(dir, "decisions.sqlite")
    ledger = new DecisionLedger(new DatabaseSync(file))
    lock = new DatabaseSync(file)
    return ledger
  } })
  t.after(() => lock.close())
  const write = ledger.fingerprint.bind(ledger)
  const fingerprint = t.mock.method(ledger, "fingerprint", (...args: Parameters<typeof write>) => {
    lock.exec("BEGIN IMMEDIATE")
    try { return write(...args) } finally { lock.exec("ROLLBACK") }
  })
  const probe = t.mock.method(ledger, "checkWritableCapacity")
  const request = shellRequest("busy-fingerprint")
  captureShell(f, request)
  f.pending.push(request)
  f.push(birth(request.id))
  const engine = f.runtime.engine()!
  await until("Safe verdict and successful recovery probe", () => engine.controller.views[0]?.assessment?.safe === true && probe.mock.callCount() > 0)
  await engine.refresh.refresh()
  const view = f.runtime.snapshot().views[0]!.view as Pick<View, "autoApproval" | "approvalPendingConfirmed" | "steerable">
  assert.equal(fingerprint.mock.callCount(), 1)
  assert.equal(probe.mock.calls[0]!.error, undefined)
  assert.equal(ledger.read(key(request.id))?.fingerprint, "")
  assert.equal(f.runtime.snapshot().automation?.autoApprove, autoApprove)
  assert.equal(engine.controller.checkpoint().manual.has(request.id), true)
  assert.equal(view.autoApproval?.status, autoApprove ? "failed" : undefined)
  assert.equal(view.approvalPendingConfirmed, autoApprove ? true : undefined)
  assert.equal(view.steerable, undefined)
  assert.deepEqual(f.replies, [])
})

for (const change of ["history", "unreadable parent", "different root", "changed session project", "unregistered project",
  "checkout", "session location", "request", "input", "head", "reserved before cancel"]) {
  test(`server decision after a validated verdict: ${change}`, async t => {
    const baseURL = await safeJudge(t)
    const ledger = new DecisionLedger(new DatabaseSync(":memory:"))
    const f = await runtimeFixture(t, { echoReplies: true, policy: { server: { ...serverPolicy, baseURL, retrieval: false,
      autoApproveDelaySeconds: 60 } }, ledger: () => ledger })
    const id = "child-request", sessionID = "ses_child", messageID = "msg", callID = "call", input = { command: "echo hi" }
    const request = { ...manualRequest(id), sessionID, source: { type: "tool", messageID, id: callID } }
    f.sessions.set(sessionID, { id: sessionID, parentID: "ses_root", projectID: "registered", location })
    f.messages.set(messageID, { id: messageID, type: "assistant", content: [{ type: "tool", id: callID, name: "shell", state: { status: "running", input } }] })
    f.hooks.get("execute.before")!({ sessionID, messageID, id: callID, tool: "shell", input })
    f.pending.push(request)
    f.push({ type: "permission.asked", location, data: request })
    const controller = f.runtime.engine()!.controller
    await until("validated verdict armed", () => controller.expeditable(id))
    let historyReads = 0
    f.client.message.list = async () => { historyReads++; throw Error("History unavailable") }
    if (change === "unreadable parent") f.sessions.delete("ses_root")
    if (change === "different root") f.sessions.get(sessionID).parentID = undefined
    if (change === "changed session project") f.sessions.get(sessionID).projectID = project.id
    if (change === "unregistered project") f.client.project.list = async () => []
    if (change === "checkout") f.client.worktree.list = async () => [{ directory: "/elsewhere" }]
    if (change === "session location") f.sessions.get(sessionID).location = { directory: "/other" }
    if (change === "request") request.resources = ["changed request"]
    if (change === "input") f.messages.get(messageID).content[0].state.input = { command: "echo different" }
    if (change === "head") f.pending.unshift({ ...manualRequest("other"), sessionID })
    if (change === "reserved before cancel") {
      const row = ledger.read(decisionKey(location, sessionID, id))!
      ledger.reserve(row.key, f.runtime.nonce, row.fingerprint)
      const attempt = f.runtime.snapshot().views[0]!.attempt
      const result = await f.handlers["opencode-reviewer"].control({ sessionID, permissionID: id, attempt, action: "cancel" })
      assert.deepEqual(result, { result: "unavailable" })
      assert.equal(ledger.read(row.key)?.state, "reserved")
    } else await controller.approveNow(id, true)
    assert.equal(historyReads, 0)
    assert.deepEqual(f.replies.map(value => [value.requestID, value.decision]), change === "history" ? [[id, "once"]] : [])
  })
}

test("ledger rows from an earlier generation keep their requests manual while fresh requests still dispatch once", async t => {
  const posts: string[] = []
  const baseURL = await safeJudge(t, posts)
  let ledger!: DecisionLedger
  const fixture = await runtimeFixture(t, {
    policy: { server: { ...serverPolicy, baseURL, stream: false, retrieval: false } },
    ledger: dir => {
      ledger = DecisionLedger.open(dir)
      // A spent reservation and a durable cancel from a previous owner.
      ledger.observe(decisionKey(location, "ses_spent", "per_spent"), "previous-owner")
      ledger.fingerprint(decisionKey(location, "ses_spent", "per_spent"), "previous-owner", "fingerprint-spent")
      ledger.reserve(decisionKey(location, "ses_spent", "per_spent"), "previous-owner", "fingerprint-spent")
      ledger.sent(decisionKey(location, "ses_spent", "per_spent"))
      ledger.cancel(decisionKey(location, "ses_cancelled", "per_cancelled"), "previous-owner", "fingerprint-cancelled")
      return ledger
    },
  })
  const request = (session: string, id: string) => ({ id, sessionID: session, action: "shell", resources: [`echo ${id}`], save: ["echo *"],
    source: { type: "tool", messageID: `msg_${session}`, id: `call_${id}` } })
  for (const [session, id] of [["ses_spent", "per_spent"], ["ses_cancelled", "per_cancelled"], ["ses_fresh", "per_fresh"]] as const) {
    fixture.sessions.set(session, { id: session, location, projectID: project.id })
    fixture.messages.set(`msg_${session}`, { id: `msg_${session}`, type: "assistant", content: [{ type: "tool", id: `call_${id}`, name: "shell", state: { status: "running", input: { command: `echo ${id}` } } }] })
    fixture.hooks.get("execute.before")!({ sessionID: session, messageID: `msg_${session}`, id: `call_${id}`, tool: "shell", input: { command: `echo ${id}` } })
    fixture.pending.push(request(session, id))
  }
  // Every birth is observed through the native event stream. Only this runtime may dispatch them.
  for (const request of fixture.pending) fixture.push({ type: "permission.asked", location, data: request })
  await until("fresh dispatch", () => fixture.replies.length === 1, 15000)
  assert.deepEqual(fixture.replies.map(reply => [reply.requestID, reply.decision]), [["per_fresh", "once"]])
  await until("every review complete", () => fixture.runtime.snapshot().views.filter(item => (item.view as { status: string }).status === "complete").length >= 2, 15000)
  await sleep(500)
  assert.equal(fixture.replies.length, 1, "spent and cancelled requests never dispatch again")
  await fixture.runtime.engine()!.refresh.refresh()
  const status = (id: string) => fixture.runtime.snapshot().views.find(item => item.view.request.id === id)?.view
  for (const id of ["per_spent", "per_cancelled"]) {
    assert.equal(status(id)?.status, "complete", id)
    assert.equal(status(id)?.assessment?.safe, true, id)
    assert.equal(status(id)?.autoApproval?.status, "failed", id)
    assert.equal(status(id)?.approvalPendingConfirmed, true, id)
  }
  const messages: string[] = []
  const notifications = new NotificationPolicy<{ id: string; sessionID: string }>(parseNotificationConfig({ staleReminderSeconds: 0 }), true, {
    async show(message) { messages.push(message.kind); return { close() {} } }, dispose() {},
  })
  t.after(() => notifications.dispose())
  const spent = status("per_spent")!
  const target = { root: "ses_spent", sessionID: "ses_spent", title: "Test" }
  notifications.permission(spent.request, target, true)
  notifications.snapshot([spent], new Map())
  assert.deepEqual(messages, [])
  for (let i = 0; i < 2; i++) notifications.snapshot([spent], new Map([[target.root, { kind: "permission", id: spent.request.id }]]))
  await nextTurn()
  assert.deepEqual(messages, ["attention"])
  assert.equal(ledger.read(decisionKey(location, "ses_spent", "per_spent"))!.state, "sent")
  assert.equal(ledger.read(decisionKey(location, "ses_cancelled", "per_cancelled"))!.state, "cancelled")
  const fresh = ledger.read(decisionKey(location, "ses_fresh", "per_fresh"))!
  assert.equal(fresh.state, "sent", "dispatched and awaiting the native resolution event")
  assert.equal(fresh.owner, fixture.runtime.nonce, "the dispatching owner is this runtime")
  assert.ok(fresh.fingerprint.length === 64, "the fingerprint of the bound invocation was recorded before dispatch")
  fixture.pending.splice(fixture.pending.findIndex(request => request.id === "per_fresh"), 1)
  fixture.push({ type: "permission.replied", location, data: { sessionID: "ses_fresh", requestID: "per_fresh", reply: "once" } })
  await until("resolved", () => ledger.read(decisionKey(location, "ses_fresh", "per_fresh"))!.state === "resolved")
  assert.equal(posts.length, 3, "one verdict per pending request")
  // A request born before this runtime watched has no observed row and stays manual.
  fixture.sessions.set("ses_baseline", { id: "ses_baseline", location, projectID: project.id })
  fixture.messages.set("msg_ses_baseline", { id: "msg_ses_baseline", type: "assistant", content: [{ type: "tool", id: "call_per_baseline", name: "shell", state: { status: "running", input: { command: "echo per_baseline" } } }] })
  fixture.hooks.get("execute.before")!({ sessionID: "ses_baseline", messageID: "msg_ses_baseline", id: "call_per_baseline", tool: "shell", input: { command: "echo per_baseline" } })
  fixture.pending.push(request("ses_baseline", "per_baseline"))
  fixture.push({ type: "session.step.failed", location, data: { sessionID: "ses_other", error: { type: "aborted" } } })
  await until("baseline reviewed", () => status("per_baseline")?.status === "complete", 15000)
  await sleep(500)
  assert.equal(fixture.replies.length, 1, "an unobserved birth never dispatches")
  assert.equal(ledger.read(decisionKey(location, "ses_baseline", "per_baseline")), undefined)
})
