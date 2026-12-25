import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as tick } from "node:timers/promises"
import type { FormInfo, OpenCodeEvent, PermissionRequest, SessionInfo, ShellInfo, PersistentPtyInfo } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import type { ViewerNotifications } from "../src/host-notifications.js"
import type { HostRequest } from "../src/host-types.js"
import type { NotificationMessage } from "../src/notification-types.js"
import type { AncestryReader } from "../src/session-ancestry.js"
import { setupHostNotificationOnly } from "../src/host-notification-runtime.js"
import { NativePrompt } from "../src/host-queue.js"
import { PluginLifecycle } from "../src/plugin-lifecycle.js"
import { PendingRefresh } from "../src/pending-refresh.js"
import { parseNotificationConfig } from "../src/notification-config.js"
import { viewerCache } from "../src/viewer-cache.js"
import { monotonicTimers } from "./reviewer-clock.js"

const location = { directory: "/server/project", workspaceID: "workspace" }
const permission = (id: string, sessionID = "root"): PermissionRequest => ({ id, sessionID,
  action: "shell", resources: ["pwd"], source: { type: "tool", messageID: "assistant", id: "call" } })
type WireForm = Extract<OpenCodeEvent, { type: "form.created" }>["data"]["form"]
const form = (id: string, sessionID = "root"): WireForm => ({ id, sessionID, title: "Question",
  fields: [{ type: "string", key: "answer" }] })
type EventOf<T extends OpenCodeEvent["type"]> = Extract<OpenCodeEvent, { type: T }>

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

// A completed key suppresses loads. Invalidating active work queues one fresh
// load behind it, and callers joining that queued load share its promise.
function cachedLoads(load: (id: string) => Promise<void>) {
  const done = new Set<string>(), pending = new Map<string, Promise<void>>(), dirty = new Set<string>()
  const running = new Set<string>()
  return {
    invalidate(id: string) {
      done.delete(id)
      if (running.has(id)) dirty.add(id)
    },
    sync(id: string): Promise<void> {
      if (done.has(id)) return Promise.resolve()
      const previous = pending.get(id)
      if (previous && !dirty.delete(id)) return previous
      running.delete(id)
      const start = () => { running.add(id); return load(id) }
      const work = (previous ? previous.then(start, start) : start()).then(() => {
        if (pending.get(id) === work && !dirty.has(id)) done.add(id)
      }).finally(() => {
        if (pending.get(id) === work) { running.delete(id); pending.delete(id); dirty.delete(id) }
      })
      pending.set(id, work)
      return work
    },
  }
}

function contextFixture(unavailable: "configuration" | "companion" = "configuration", initial: PermissionRequest[] = [],
  notificationOptions: Record<string, unknown> = {}) {
  const life = new PluginLifecycle(), banners: NotificationMessage[] = [], signals: AbortSignal[] = []
  const sessions = new Map<string, Pick<SessionInfo, "id" | "parentID" | "title" | "location">>([
    ["root", { id: "root", title: "Root title", location }],
    ["child", { id: "child", parentID: "root", title: "Child", location }],
    ["deep", { id: "deep", parentID: "child", title: "Deep", location }],
    ["unvisited", { id: "unvisited", title: "Unvisited", location }],
    ["foreign", { id: "foreign", title: "Foreign", location: { ...location, workspaceID: "foreign" } }],
  ])
  const permissions = new Map<string, PermissionRequest[] | undefined>([["root", initial]])
  const forms = new Map<string, FormInfo[] | undefined>()
  const background = { active: new Set<string>(), shells: [] as ShellInfo[], terminals: [] as PersistentPtyInfo[] }
  const syncs: string[] = [], unexpected: string[] = []
  /** Further members of root's native family, such as a subagent in a worktree. */
  const family: string[] = []
  let listener: ((event: { details: OpenCodeEvent }) => void) | undefined
  let native: ((event: OpenCodeEvent) => void) | undefined
  let current = "root", serial = 0, backendDisposed = 0
  const hooks = { sync: async (_id: string) => {}, form: async (_id: string) => {}, permission: async (_id: string) => {}, ancestry: (async (id: string) => {
    const value = sessions.get(id)
    if (!value) throw Error("Ancestry unavailable")
    return value.parentID ? "root" : id
  }) as AncestryReader }
  const cachedPermissions = new Map<string, PermissionRequest[] | undefined>(), cachedForms = new Map<string, FormInfo[] | undefined>()
  const metadata = cachedLoads(async id => { syncs.push(`session:${id}`); await hooks.sync(id) })
  const queues = cachedLoads(async id => {
    syncs.push(`permission:${id}`)
    const values = permissions.has(id) ? permissions.get(id) : []
    await hooks.permission(id)
    cachedPermissions.set(id, values)
  })
  const questions = cachedLoads(async id => {
    syncs.push(`form:${id}`)
    const values = forms.has(id) ? forms.get(id) : []
    await hooks.form(id)
    cachedForms.set(id, values)
  })
  const scopeFor = (id: string) => id === "global" ? location : undefined
  const ctx = {
    location,
    client: { event: { async *subscribe({ signal }: { signal: AbortSignal }) {
      // Native-only unit fixture: no independent fresh marker can admit a replacement.
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
    } }, session: { active: async () => Object.fromEntries([...background.active].map(id => [id, { type: "running" }])) },
      shell: { list: async () => ({ location, data: background.shells }) },
      experimental: { persistentPty: { list: async ({ sessionID }: { sessionID: string }) => background.terminals.filter(value => value.sessionID === sessionID) },
        job: { list: async () => [] } } },
    data: {
      on: (_type: string, callback: typeof native) => { native = callback; return () => { native = undefined } },
      location: { default: () => location },
      listen: (callback: NonNullable<typeof listener>) => { listener = callback; return () => { listener = undefined } },
      session: {
        list: () => [...sessions.values()], get: (id: string) => sessions.get(id),
        family: (root: string) => root === "root" ? ["deep", "child", ...family] : [],
        status: (id: string) => background.active.has(id) ? "running" : "idle",
        ...metadata,
        permission: {
          ...queues,
          list: (id: string) => cachedPermissions.get(id),
        },
        form: {
          list: (id: string, scope?: typeof location) => { assert.deepEqual(scope, scopeFor(id)); return cachedForms.get(id) },
          invalidate: (id: string, scope?: typeof location) => { assert.deepEqual(scope, scopeFor(id)); questions.invalidate(id) },
          sync: (id: string, scope?: typeof location) => { assert.deepEqual(scope, scopeFor(id)); return questions.sync(id) },
        },
      },
    },
    ui: { router: { current: () => ({ type: "session", sessionID: current }), navigate: () => {} },
      slot: () => { unexpected.push("slot"); throw Error("Caller owns UI") } },
    keymap: { mode: { current: () => "base" } },
  } as unknown as Plugin.Context
  const options = { notifySound: false, staleReminderSeconds: 0, ...notificationOptions }
  const state: ViewerNotifications = {
    notificationConfig: parseNotificationConfig(options), dependencies: { notifications: () => ({
      async show(message, signal) { banners.push(message); signals.push(signal); return { close() {} } },
      dispose() { backendDisposed++ },
    }) } }
  const prompt = new NativePrompt({ session: id => ctx.data.session.get(id), family: id => ctx.data.session.family(id),
    permissions: id => ctx.data.session.permission.list(id) }, () => current)
  const records = { location, cache: viewerCache(ctx), nativeQueue: (root: string) => prompt.front(root), root: (id: string, signal: AbortSignal) => hooks.ancestry(id, signal),
    project: (request: HostRequest) => ({ request, status: unavailable === "configuration" ? "unavailable" as const : "suspended" as const }) }
  let runtime: NonNullable<ReturnType<typeof setupHostNotificationOnly>>
  const compose = (pluginState: ViewerNotifications) => {
    runtime = setupHostNotificationOnly(ctx, pluginState, life, records)!
    assert.ok(runtime)
    return runtime
  }
  const emit = <T extends OpenCodeEvent["type"]>(type: T, data: EventOf<T>["data"], scope: typeof location | undefined = location, eventID?: string) => {
    serial++
    const details = { type, data, id: eventID ?? `event-${serial}`, created: serial, ...(scope ? { location: scope } : {}),
      durable: { aggregateID: (data as { sessionID?: string }).sessionID, seq: serial, version: 1 } } as unknown as EventOf<T>
    if (type === "server.connected") native?.(details)
    listener?.({ details })
  }
  const ask = (value: PermissionRequest, scope = location) => emit("permission.asked", value, scope)
  const reply = (value: PermissionRequest) => {
    permissions.set(value.sessionID, (permissions.get(value.sessionID) ?? []).filter(item => item.id !== value.id))
    emit("permission.replied", { sessionID: value.sessionID, requestID: value.id, reply: "once" })
  }
  const formReply = (value: WireForm) => {
    forms.set(value.sessionID, (forms.get(value.sessionID) ?? []).filter(item => item.id !== value.id))
    emit("form.replied", { id: value.id, sessionID: value.sessionID, answer: {} })
  }
  const flush = async () => { await tick(); await runtime.refresh.refresh(); await tick() }
  return { life, compose, state, ctx, cache: records.cache, sessions, family, permissions, forms, background, banners, signals, syncs, unexpected, hooks,
    emit, ask, reply, formReply, flush, listening: () => !!listener, backendDisposed: () => backendDisposed,
    route: (id: string) => { current = id; runtime.visit(id) } }
}

function fixture(unavailable: "configuration" | "companion" = "configuration", initial: PermissionRequest[] = [],
  notificationOptions: Record<string, unknown> = {}) {
  const f = contextFixture(unavailable, initial, notificationOptions)
  return { ...f, runtime: f.compose(f.state) }
}

test("a missed form settlement stops reminders and unblocks an observed execution end", async t => {
  const clock = monotonicTimers(t, true)
  const f = fixture("configuration", [], { staleReminderSeconds: 3 })
  t.after(() => f.life.stop())
  await f.flush()
  f.emit("session.execution.started", { sessionID: "root" })
  const question = form("lost-reply", "deep")
  f.forms.set("deep", [question])
  f.emit("form.created", { form: question })
  await f.flush()
  f.emit("session.execution.succeeded", { sessionID: "root" })
  await f.flush()
  assert.deepEqual(f.banners.map(m => m.title), ["Agent has a question"])
  f.forms.set("deep", [])
  f.syncs.length = 0
  await f.ctx.data.session.form.sync("deep")
  assert.deepEqual(f.syncs, [], "sync alone leaves the completed key untouched")
  assert.deepEqual(f.ctx.data.session.form.list("deep"), [question])
  clock.tick(2000)
  await tick()
  assert.deepEqual(f.ctx.data.session.form.list("deep"), [])
  assert.equal(f.syncs.filter(value => value === "form:deep").length, 1)
  assert.equal(f.signals[0]!.aborted, true)
  clock.tick(4000)
  await tick()
  assert.deepEqual(f.banners.map(m => m.title), ["Agent has a question", "Session ended"])
})

test("an omitted empty permission cache needs direct confirmation and loses it on an event", async t => {
  const f = contextFixture()
  t.after(() => f.life.stop())
  f.permissions.set("root", undefined)
  let fresh: PermissionRequest[] = []
  Object.defineProperty(f.ctx.client, "permission", { value: { list: async () => fresh } })
  assert.deepEqual(await f.cache.permissions("root"), [])
  assert.deepEqual(f.cache.permissionList("root"), [])
  const request = permission("pending")
  f.cache.invalidate({ type: "permission.asked", data: request, id: "asked", created: 1, location })
  assert.equal(f.cache.permissionList("root"), undefined)
  fresh = [request]
  await assert.rejects(f.cache.permissions("root"), /Native queues unavailable/)
  assert.equal(f.cache.permissionList("root"), undefined)
})

test("omitted session form caches require a fresh empty server response for completion", async t => {
  const f = contextFixture()
  t.after(() => f.life.stop())
  f.forms.set("root", undefined)
  let fresh = [form("unobserved", "root")]
  Object.defineProperty(f.ctx.client.session, "form", { value: { list: async () => fresh } })
  f.compose(f.state)
  await f.flush()
  f.emit("session.execution.started", { sessionID: "root" })
  f.emit("session.execution.succeeded", { sessionID: "root" })
  await f.flush()
  assert.equal(f.banners.length, 0)
  fresh = []
  await f.flush()
  assert.deepEqual(f.banners.map(m => m.title), ["Session ended"])
})

test("matching permission observers share one load and native changes fence its result", async t => {
  const f = contextFixture(), held = deferred<void>()
  t.after(async () => { held.resolve(); await f.life.stop() })
  const a = permission("A"), b = permission("B")
  f.permissions.set("root", [a])
  f.hooks.permission = () => held.promise
  const old = f.cache.permissions("root")
  assert.equal(f.cache.permissions("root"), old)
  f.permissions.set("root", [b, a])
  f.cache.invalidate({ type: "permission.asked", data: b, id: "event", created: 1, location })
  const fresh = f.cache.permissions("root")
  assert.notEqual(fresh, old)
  assert.equal(f.cache.permissions("root"), fresh)
  assert.deepEqual(f.syncs, ["permission:root"], "the invalidated native load still owns its physical slot")
  held.resolve()
  await assert.rejects(old, /Native queues unavailable/)
  assert.deepEqual(await fresh, [b, a], "retain public cache order")
  assert.deepEqual(f.syncs, ["permission:root", "permission:root"])
})

test("a client swap cannot join an old permission read or transfer its notification checkpoint", async t => {
  const f = fixture(), held = deferred<void>()
  t.after(async () => { held.resolve(); await f.life.stop() })
  await f.flush()
  const previous = f.ctx.client
  f.permissions.set("root", [permission("old")])
  f.hooks.permission = () => held.promise
  const old = f.cache.permissions("root")
  Object.defineProperty(f.ctx, "client", { value: { ...previous } })
  const cache = viewerCache(f.ctx)
  assert.equal(f.runtime.notifications.checkpoint().client, previous)
  f.permissions.set("root", [permission("replacement")])
  const next = cache.permissions("root")
  held.resolve()
  await assert.rejects(old, /Native queues unavailable/)
  assert.deepEqual(await next, [permission("replacement")])
})

test("retiring a notification observer leaves a shared permission load usable until settlement", async t => {
  const f = fixture(), started = deferred<void>(), held = deferred<void>()
  t.after(async () => { held.resolve(); await f.life.stop() })
  await f.flush()
  f.syncs.length = 0
  const value = permission("shared")
  f.permissions.set("root", [value])
  f.hooks.permission = async () => { started.resolve(); await held.promise }
  f.ask(value)
  await started.promise
  const shared = f.cache.permissions("root")
  let settled = false
  const disposal = f.runtime.dispose().then(() => { settled = true })
  await tick()
  assert.equal(settled, false)
  held.resolve()
  assert.deepEqual(await shared, [value])
  await disposal
  assert.deepEqual(f.syncs, ["permission:root"])
  assert.deepEqual(f.banners, [])
})

test("a moved member and a replacement connection refresh completed metadata keys", async t => {
  const f = fixture()
  t.after(() => f.life.stop())
  await f.flush()
  f.syncs.length = 0
  const moved = { ...location, directory: "/server/other" }
  f.hooks.sync = async id => { if (id === "child") f.sessions.get(id)!.location = moved }
  f.emit("session.moved", { sessionID: "child", location: moved, projectID: "project" })
  await f.flush()
  assert.deepEqual(f.sessions.get("child")?.location, moved)
  assert.deepEqual(f.syncs.filter(value => value.startsWith("session:")), ["session:child"])
  const replacement = viewerCache(f.ctx)
  await replacement.sync("child")
  assert.equal(f.syncs.filter(value => value === "session:child").length, 2)
})

test("rotating idle visits share metadata across forms and prioritize a fresh blocker", async t => {
  const f = fixture()
  t.after(() => f.life.stop())
  for (let index = 0; index < 40; index++) {
    const id = `idle-${index}`
    f.sessions.set(id, { id, title: id, location })
    f.route(id)
  }
  await f.flush()
  f.syncs.length = 0
  const perRound: number[] = []
  for (let index = 0; index < 5; index++) {
    const before = f.syncs.length
    await f.runtime.refresh.refresh()
    await tick()
    perRound.push(f.syncs.slice(before).filter(value => value.startsWith("permission:")).length)
  }
  const metadata = f.syncs.filter(value => value.startsWith("session:"))
  const permissions = f.syncs.filter(value => value.startsWith("permission:"))
  const forms = f.syncs.filter(value => value.startsWith("form:") && value !== "form:global")
  t.diagnostic(JSON.stringify({ families: 41, perRound, metadata: metadata.length, forms: forms.length }))
  assert.equal(new Set(permissions).size, 43, "all 41 roots and both descendants are refreshed")
  assert.equal(permissions.length, 47, "eight idle families plus the current route per round")
  assert.deepEqual(forms.map(value => value.slice(5)).sort(), permissions.map(value => value.slice(11)).sort())
  assert.equal(new Set(metadata).size, metadata.length, "forms and repeated visits reuse completed metadata loads")
  const fresh = permission("fresh-after-idle", "idle-38")
  f.permissions.set("idle-38", [fresh])
  f.syncs.length = 0
  f.ask(fresh)
  await f.flush()
  assert.equal(f.syncs.find(value => value.startsWith("permission:")), "permission:idle-38")
  assert.deepEqual(f.banners.map(value => [value.kind, value.sessionID]), [["attention", "idle-38"]])
})

for (const stage of ["sync", "permission"] as const) test(`a stalled first ${stage} cannot starve another family's new blocker`, async t => {
  const clock = monotonicTimers(t, true), f = fixture()
  const entered = deferred<void>(), held = deferred<void>()
  t.after(async () => { held.resolve(); await f.life.stop() })
  await f.flush()
  let loads = 0
  f.hooks[stage] = async id => {
    if (id !== "root") return
    loads++
    entered.resolve()
    await held.promise
  }
  f.ctx.data.session.invalidate("root")
  void f.runtime.refresh.refresh()
  await entered.promise
  f.route("unvisited")
  const fresh = permission("other", "unvisited")
  f.permissions.set("unvisited", [fresh])
  f.ask(fresh)
  await f.flush()
  assert.deepEqual(f.banners.map(m => [m.kind, m.sessionID]), [["attention", "unvisited"]])
  clock.tick(5001)
  await f.flush()
  assert.equal(loads, 1, "timeout does not free the original physical lane")
  assert.equal(f.banners.length, 1)
  let done = false
  const disposal = f.runtime.dispose().then(() => { done = true })
  await tick()
  assert.equal(done, false)
  held.resolve()
  await disposal
  assert.equal(loads, 1)
})

test("stalled idle visits leave capacity for live permissions and execution completion", async t => {
  const f = fixture(), held = deferred<void>(), pending = new Set<string>()
  t.after(async () => { held.resolve(); await f.life.stop() })
  await f.flush()
  for (let index = 0; index < 7; index++) {
    const id = `idle-${index}`
    f.sessions.set(id, { id, title: id, location })
    f.route(id)
  }
  f.hooks.permission = async id => {
    if (!id.startsWith("idle-")) return
    pending.add(id)
    await held.promise
  }
  await f.flush()
  assert.equal(pending.size, 3)
  const fresh = permission("fresh")
  f.permissions.set("root", [fresh])
  f.ask(fresh)
  await f.flush()
  assert.deepEqual(f.banners.map(m => m.kind), ["attention"])
  f.reply(fresh)
  f.emit("session.execution.started", { sessionID: "root" })
  f.emit("session.execution.succeeded", { sessionID: "root" })
  await f.flush()
  assert.deepEqual(f.banners.map(m => m.kind), ["attention", "ended"])
  assert.equal(pending.size, 3, "idle work never consumes the reserved slot")
})

test("a changed accepted family invalidates a held form result before granting question health", async t => {
  const f = fixture(), old = deferred<void>(), added = deferred<void>(), entered = deferred<void>(), later = deferred<void>()
  t.after(async () => { old.resolve(); added.resolve(); await f.life.stop() })
  await f.flush()
  f.hooks.form = async id => {
    if (id === "root") { entered.resolve(); await old.promise }
    if (id === "added") { later.resolve(); await added.promise }
  }
  const question = form("question")
  f.forms.set("root", [question])
  f.emit("form.created", { form: question })
  await entered.promise
  f.sessions.set("added", { id: "added", parentID: "root", title: "Added child", location })
  f.family.push("added")
  // Fresh inventory can discover a roster change even when its event was missed.
  await f.runtime.refresh.refresh()
  await tick()
  old.resolve()
  await later.promise
  await tick()
  assert.equal(f.banners.length, 0, "the old roster cannot grant form health while the added member is unread")
  added.resolve()
  await tick()
  assert.deepEqual(f.banners.map(value => value.kind), ["question"])
})

for (const scope of ["global", "child"]) {
  for (const failure of ["failed", "stalled", "malformed"]) {
    test(`${failure} ${scope} forms preserve permission attention without fabricating question or ended alerts`, async t => {
      const f = fixture()
      const late = deferred<void>()
      t.after(async () => { late.resolve(); await f.life.stop() })
      await f.flush()
      t.mock.timers.enable({ apis: ["setTimeout"] })
      let now = performance.now()
      t.mock.method(performance, "now", () => now)
      let reads = 0
      f.hooks.form = async id => {
        if (id !== scope) return
        reads++
        if (failure === "failed") throw Error("Forms unavailable")
        if (failure === "stalled") await late.promise
      }
      if (failure === "malformed") f.forms.set(scope, [form("wrong-scope", "foreign")])
      const fresh = permission("fresh", "deep")
      f.permissions.set("deep", [fresh])
      f.ask(fresh)
      await tick()
      assert.ok(reads > 0, "the optional form transaction started")
      if (failure === "stalled") {
        now += 5001
        t.mock.timers.tick(5001)
        await tick()
      }
      await f.flush()
      assert.deepEqual(f.banners.map(value => value.kind), ["attention"])
      assert.equal(f.runtime.views().length, 1)
      const question = form("question")
      f.forms.set("root", [question])
      f.emit("form.created", { form: question })
      f.reply(fresh)
      await f.flush()
      assert.deepEqual(f.banners.map(value => value.kind), ["attention"], "stale forms cannot admit a question")
      f.formReply(question)
      f.emit("session.execution.started", { sessionID: "root" })
      f.emit("session.execution.succeeded", { sessionID: "root" })
      await f.flush()
      now += 5001
      t.mock.timers.tick(5001)
      await tick()
      assert.deepEqual(f.banners.map(value => value.kind), ["attention"], "unavailable forms cannot prove an empty queue")
      if (failure === "stalled") {
        assert.equal(reads, 1, "deadline expiry cannot release the physical form read")
        let disposed = false
        const disposal = f.runtime.dispose().then(() => { disposed = true })
        await tick()
        assert.equal(disposed, false)
        late.resolve()
        await disposal
      }
    })
  }
}

for (const failure of ["failed", "stalled", "malformed"]) {
  test(`${failure} family forms leave another conversation's question and completion healthy`, async t => {
    const f = fixture(), late = deferred<void>()
    t.after(async () => { late.resolve(); await f.life.stop() })
    await f.flush()
    f.route("unvisited")
    await f.flush()
    let reads = 0
    f.hooks.form = async id => {
      if (id !== "child") return
      reads++
      if (failure === "failed") throw Error("Forms unavailable")
      if (failure === "stalled") await late.promise
    }
    if (failure === "malformed") f.forms.set("child", [form("wrong-session", "foreign")])
    const blocked = form("blocked")
    f.forms.set("root", [blocked])
    f.emit("form.created", { form: blocked })
    const question = form("independent", "unvisited")
    f.forms.set("unvisited", [question])
    f.emit("form.created", { form: question })
    await f.flush()
    assert.deepEqual(f.banners.map(value => [value.kind, value.sessionID]), [["question", "unvisited"]])
    f.formReply(question)
    f.emit("session.execution.started", { sessionID: "unvisited" })
    f.emit("session.execution.succeeded", { sessionID: "unvisited" })
    await f.flush()
    assert.deepEqual(f.banners.map(value => [value.kind, value.sessionID]), [["question", "unvisited"], ["ended", "unvisited"]])
    if (failure === "stalled") {
      f.permissions.set("child", undefined)
      await f.flush()
      f.permissions.set("child", [])
      await f.flush()
      assert.equal(reads, 1, "temporarily unhealthy permissions cannot replace an owned form transaction")
    }
  })
}

test("retired stalled form owners cannot exhaust question delivery for newly tracked roots", async t => {
  const f = fixture()
  let late = deferred<void>()
  t.after(async () => { late.resolve(); await f.life.stop() })
  await f.flush()
  const entered = new Set<string>()
  f.hooks.form = async id => {
    if (!id.startsWith("retired-")) return
    entered.add(id)
    await late.promise
  }
  for (let index = 0; index < 16800; index++) {
    const id = `retired-${index}`
    f.sessions.set(id, { id, title: "Retiring", location })
    f.route(id)
    await f.flush()
    f.emit("session.deleted", { sessionID: id })
    await f.flush()
    if (index % 300 === 299 && index < 16500) {
      late.resolve()
      await tick()
      late = deferred<void>()
    }
  }
  assert.equal(entered.size, 16800, "lifetime churn past the physical capacity never skips a tracked root")
  f.route("unvisited")
  await f.flush()
  const question = form("latest-question", "unvisited")
  f.forms.set("unvisited", [question])
  f.emit("form.created", { form: question })
  await f.flush()
  assert.deepEqual(f.banners.map(value => [value.kind, value.sessionID]), [["question", "unvisited"]])
})

test("a busy retired form refresher is disposed at physical settlement without restarting its queued refresh", async t => {
  const f = fixture(), late = deferred<void>()
  t.after(async () => { late.resolve(); await f.life.stop() })
  await f.flush()
  const dispose = PendingRefresh.prototype.dispose
  let disposed = 0
  t.mock.method(PendingRefresh.prototype, "dispose", function(this: PendingRefresh) {
    disposed++
    return dispose.call(this)
  })
  f.hooks.form = async id => { if (id === "child") await late.promise }
  await f.flush()
  await f.flush()
  f.route("unvisited")
  f.emit("session.deleted", { sessionID: "root" })
  await f.flush()
  assert.equal(disposed, 0, "physical ownership survives pruning")
  const syncs = f.syncs.filter(value => value === "session:root").length
  late.resolve()
  await tick()
  assert.equal(disposed, 1, "settlement retires the owner without another permission refresh")
  assert.equal(f.syncs.filter(value => value === "session:root").length, syncs, "a queued refresh cannot restart the retired root")
})

test("fallback completion reads shells at fresh family locations without companion membership", async t => {
  const f = fixture(); t.after(() => f.life.stop())
  const remote = { directory: "/server/worktree", workspaceID: "workspace" }
  f.sessions.get("child")!.location = remote
  const reads: string[] = []
  let running = true
  f.ctx.client.shell.list = async input => {
    const scope = input!.location!
    reads.push(scope.directory!)
    return { location: scope, data: scope.directory === remote.directory && running
      ? [{ id: "remote-shell", status: "running", metadata: { sessionID: "child" },
        command: "fixture", cwd: "/unrelated", shell: "bash", file: "/unused", time: { started: 1 } }] : [] } as any
  }
  await f.flush()
  f.emit("session.execution.started", { sessionID: "root" })
  f.emit("session.execution.succeeded", { sessionID: "root" })
  await f.flush()
  assert.ok(reads.includes(remote.directory))
  assert.equal(f.banners.length, 0, "remote shell blocks completion even with idle sessions and no jobs")
  running = false
  await f.flush()
  assert.deepEqual(f.banners.map(value => value.kind), ["ended"])
})

test("fallback ignores unrelated text without extra reads and scopes current job activity to its owner", async t => {
  for (const jobSession of ["unvisited", "child"]) {
    const f = fixture(); t.after(() => f.life.stop())
    await f.flush()
    const pending = deferred<never[]>()
    let reads = 0
    const job = { kind: "image" as const, id: "job", sessionID: jobSession,
      status: "running" as const, time: { started: 1 }, path: "/image", model: "model" }
    f.ctx.client.experimental.job.list = async () => ++reads === 1 ? pending.promise : [job]
    f.emit("session.execution.started", { sessionID: "root" })
    f.emit("session.execution.succeeded", { sessionID: "root" })
    await f.flush()
    assert.equal(reads, 1)
    const syncs = f.syncs.length
    for (let ordinal = 0; ordinal < 100; ordinal++) f.emit("session.text.delta", {
      sessionID: "unvisited", assistantMessageID: "message", ordinal, delta: "text",
    })
    assert.equal(f.syncs.length, syncs)
    assert.equal(reads, 1, "unrelated deltas do not start another completion read")
    f.emit("experimental.job.updated", { info: job }, undefined)
    pending.resolve([])
    await tick()
    assert.deepEqual(f.banners.map(value => value.kind), jobSession === "unvisited" ? ["ended"] : [])
    if (jobSession === "unvisited") assert.equal(reads, 1, "another conversation's job leaves this completion intact")
  }
})

for (const failure of ["root-read", "member-sync", "queue-sync", "move-during-read"]) {
  test(`scheduled family failure leaves only the independent root healthy: ${failure}`, async t => {
    const f = contextFixture()
    t.after(() => f.life.stop())
    if (failure === "root-read") {
      f.sessions.delete("root")
      f.hooks.ancestry = async () => { throw Error("Unreadable ancestry") }
    }
    f.hooks.sync = async id => {
      if (failure === "member-sync" && id === "child") throw Error("Unreadable child")
    }
    f.hooks.permission = async id => {
      if (id !== "child") return
      if (failure === "queue-sync") throw Error("Unreadable native queue")
      if (failure === "move-during-read") f.sessions.get("deep")!.parentID = "unvisited"
    }
    for (const id of ["root", "unvisited"]) f.permissions.set(id, [permission(id, id)])
    const runtime = f.compose(f.state)
    t.mock.method(runtime.notifications, "trackedSessions", () => new Set(["root", "unvisited"]))
    await f.flush()
    assert.ok(f.syncs.includes("permission:unvisited"))
    assert.deepEqual(runtime.views().map(v => v.request.id), ["unvisited"])
    assert.equal(f.syncs.includes("form:root"), false)
  })
}

test("a root change between scheduling and metadata refresh prevents all permission reads", async t => {
  const f = contextFixture()
  t.after(() => f.life.stop())
  f.sessions.delete("deep")
  let calls = 0
  f.hooks.ancestry = async () => ++calls === 1 ? "unvisited" : "root"
  f.hooks.sync = async id => {
    if (id === "deep") f.sessions.set(id, { id, location, parentID: "child" })
  }
  const runtime = f.compose(f.state)
  t.mock.method(runtime.notifications, "trackedSessions", () => new Set(["deep"]))
  await tick()
  assert.equal(calls, 2)
  assert.ok(f.syncs.includes("session:deep"))
  assert.ok(!f.syncs.some(call => call.startsWith("permission:")))
  assert.deepEqual(runtime.views(), [])
})

test("aborting a scheduled permission read stops later members and queued roots", async t => {
  const f = contextFixture()
  t.after(() => f.life.stop())
  const roots = ["root", "a", "b", "c", "queued"]
  for (const id of roots.slice(1)) f.sessions.set(id, { id, location })
  f.hooks.permission = async id => { if (id === "root") void f.life.stop() }
  const runtime = f.compose(f.state)
  t.mock.method(runtime.notifications, "trackedSessions", () => new Set(roots))
  t.mock.method(runtime.notifications, "live", () => true)
  const hold = deferred<void>()
  f.hooks.sync = async id => { if (["a", "b", "c"].includes(id)) await hold.promise }
  await tick()
  hold.resolve()
  await f.life.settled()
  assert.ok(f.syncs.includes("permission:root"))
  assert.ok(!f.syncs.includes("permission:deep"))
  assert.ok(!f.syncs.includes("session:queued"))
})

test("notification-only fallback isolates an unreadable independent conversation instead of silencing the current root", async t => {
  const f = fixture(); t.after(() => f.life.stop())
  await f.flush()
  f.hooks.sync = async id => { if (id === "unvisited") throw Error("Independent metadata unavailable") }
  const other = permission("other", "unvisited")
  f.permissions.set("unvisited", [other]); f.ask(other)
  const question = form("healthy-question")
  f.forms.set("root", [question]); f.emit("form.created", { form: question })
  await f.flush(); await f.flush()
  assert.deepEqual(f.banners.map(value => value.kind), ["question"])
})

test("notification-only fallback retires inactive visits without losing a live root or inventing baseline births", async t => {
  const f = fixture(); t.after(() => f.life.stop()); await f.flush()
  const first = permission("still-pending")
  f.permissions.set("root", [first]); f.ask(first); await f.flush()
  for (let index = 0; index < 300; index++) {
    const id = "visited-" + index
    f.sessions.set(id, { id, title: "Visited", location })
    f.permissions.set(id, []); f.forms.set(id, [])
    f.route(id)
  }
  await f.flush()
  const latest = permission("latest", "visited-299")
  f.permissions.set(latest.sessionID, [latest]); f.ask(latest); await f.flush()
  assert.deepEqual(f.banners.map(value => value.sessionID), ["root", "visited-299"])
  assert.ok(f.runtime.views().some(view => view.request.id === first.id))
  assert.equal(f.runtime.notifications.trackedSessions().size, 256)
})


for (const soundOnly of [false, true]) {
  test(`delivered ${soundOnly ? "sound-only" : "banner"} question stays silent after unrelated shell activity with reminders disabled`, async t => {
    const f = fixture("configuration", [], { notifySound: soundOnly,
      notifications: { question: { banner: !soundOnly, sound: soundOnly } } })
    t.after(() => f.life.stop())
    await f.flush()
    const question = form("question")
    f.forms.set("root", [question]); f.emit("form.created", { form: question }); await f.flush()
    assert.deepEqual(f.banners.map(value => value.title), ["Agent has a question"])
    assert.deepEqual([f.banners[0]?.banner, f.banners[0]?.sound], [!soundOnly, soundOnly])
    f.emit("shell.deleted", { id: "unrelated-shell" })
    assert.equal(f.signals[0]?.aborted, true, "health withdrawal must still cancel the old channel")
    await f.flush(); await f.flush()
    assert.equal(f.banners.length, 1, "healthy reconciliation cannot replay a dispatched initial")
    f.forms.set("root", undefined); await f.flush()
    f.forms.set("root", [question]); await f.flush()
    assert.equal(f.banners.length, 1, "failed form observations also preserve the announcement")
  })
}

test("notification-only fallback waits for background family work and handles location-scoped shell events", async t => {
  const f = fixture(); t.after(() => f.life.stop())
  await f.flush()
  f.background.active.add("deep")
  f.background.shells.push({ id: "background", status: "running", metadata: { sessionID: "deep" },
    command: "fixture", cwd: location.directory, shell: "bash", file: "/unused", time: { started: 1 } })
  f.background.terminals.push({ id: "terminal", sessionID: "child", status: "running" } as PersistentPtyInfo)
  f.emit("session.execution.started", { sessionID: "root" })
  f.emit("session.execution.succeeded", { sessionID: "root" })
  await f.flush(); assert.equal(f.banners.length, 0)
  f.background.active.clear()
  f.emit("session.execution.succeeded", { sessionID: "deep" })
  await f.flush(); assert.equal(f.banners.length, 0)
  f.background.shells.length = 0
  f.emit("shell.deleted", { id: "background" })
  await f.flush(); assert.equal(f.banners.length, 0)
  f.background.terminals.length = 0
  f.emit("persistent-pty.removed", { sessionID: "child", ptyID: "terminal" })
  await f.flush(); assert.deepEqual(f.banners.map(value => value.kind), ["ended"])
  await f.flush(); assert.equal(f.banners.length, 1)
})

for (const unavailable of ["configuration", "companion"] as const) {
  test(`notification-only event births notify without review ${unavailable}; baselines stay silent`, async t => {
    const baseline = permission("baseline"), f = fixture(unavailable, [baseline])
    t.after(() => f.life.stop())
    await f.flush()
    assert.equal(f.banners.length, 0)
    assert.equal(f.runtime.views()[0]?.status, unavailable === "configuration" ? "unavailable" : "suspended")
    assert.deepEqual(f.runtime.views()[0]?.request, { id: "baseline", sessionID: "root", action: "shell", resources: ["pwd"],
      source: { assistantID: "assistant", id: "call" } })
    assert.ok(f.syncs.includes("permission:deep")); assert.ok(f.syncs.includes("form:global"))
    assert.ok(!f.syncs.some(value => value.endsWith(":unvisited") || value.endsWith(":foreign")))
    const fresh = permission("fresh", "deep")
    f.permissions.set("deep", [fresh]); f.ask(fresh); await f.flush()
    assert.equal(f.banners.length, 0, "the root baseline remains pinned")
    f.reply(baseline); await f.flush()
    assert.deepEqual(f.banners.map(value => [value.kind, value.sessionID]), [["attention", "root"]])
    f.ask(fresh); await f.flush(); assert.equal(f.banners.length, 1)
    assert.deepEqual(f.unexpected, [], "no companion, client transport, controller or second app surface")
  })
}

for (const destination of ["child", "foreign"]) {
  test(`a pinned descendant keeps attention until leaving the root route for ${destination}`, async t => {
    const f = fixture()
    t.after(() => f.life.stop())
    await f.flush()
    const child = permission("shown", "deep"), root = permission("opening")
    f.permissions.set("deep", [child])
    f.ask(child)
    await f.flush()
    const announced = (id: string) => f.runtime.notifications.policy.announced("permission", id)
    assert.deepEqual(announced(child.id), ["attention"])
    f.permissions.set("root", [root])
    f.ask(root)
    await f.flush()
    assert.deepEqual(announced(root.id), [])
    assert.equal(f.banners.length, 1)
    f.route(destination)
    await tick()
    assert.deepEqual(announced(root.id), ["attention"], "route change hands off without waiting for a permission event or poll")
    assert.equal(f.banners.length, 2)
  })
}

test("native permissions precede root-first full-family forms; terminal notification waits for clear queues", async t => {
  const baseline = permission("baseline"), f = fixture("configuration", [baseline])
  t.after(() => f.life.stop())
  await f.flush()
  const root = form("root-form"), child = form("child-form", "child"), deep = form("deep-form", "deep")
  f.forms.set("root", [root]); f.forms.set("child", [child]); f.forms.set("deep", [deep])
  // The root baseline must block both descendants without notifying itself.
  f.emit("form.created", { form: child }); f.emit("form.created", { form: deep })
  f.emit("session.execution.started", { sessionID: "root" })
  f.emit("session.execution.succeeded", { sessionID: "root" })
  await f.flush(); assert.equal(f.banners.length, 0)
  f.reply(baseline); await f.flush()
  assert.equal(f.banners.length, 0)
  f.formReply(root); await f.flush()
  assert.deepEqual(f.banners.map(value => value.kind), ["question"])
  f.formReply(deep); await f.flush()
  assert.deepEqual(f.banners.map(value => value.kind), ["question", "question"], "public deep-before-child order, not event order")
  f.forms.set("global", [form("global-form", "global")])
  f.formReply(child); await f.flush()
  assert.deepEqual(f.banners.map(value => value.kind), ["question", "question"])
  f.forms.set("global", []); await f.flush()
  assert.deepEqual(f.banners.map(value => value.kind), ["question", "question", "ended"])
  f.emit("session.execution.succeeded", { sessionID: "root" }); await f.flush()
  assert.equal(f.banners.length, 3)
})

test("unknown native queues suspend delivery and cannot be mistaken for empty queues", async t => {
  const f = fixture(); t.after(() => f.life.stop()); await f.flush()
  const fresh = permission("fresh", "deep")
  f.permissions.set("deep", [fresh]); f.permissions.set("root", undefined)
  f.ask(fresh); await f.flush(); assert.equal(f.banners.length, 0)
  f.permissions.set("root", []); await f.flush(); assert.equal(f.banners.length, 1)
  f.permissions.set("child", undefined); await f.flush()
  assert.equal(f.signals[0]?.aborted, true)
  f.permissions.set("child", []); await f.flush()
  assert.equal(f.banners.length, 1, "refresh does not replay an initial permission alert")
})

test("a periodic refresh reconciles visited-family native caches silently", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const f = fixture(); t.after(() => f.life.stop()); await f.flush()
  const baseline = permission("periodic", "deep")
  f.permissions.set("deep", [baseline])
  t.mock.timers.tick(2000); await tick(); await tick()
  assert.equal(f.runtime.views().find(value => value.request.id === baseline.id)?.status, "unavailable")
  assert.equal(f.banners.length, 0, "native cache reconciliation cannot manufacture a birth")
})

test("full-family metadata synchronization handles a deep member listed before its missing parent", async t => {
  const f = fixture(); t.after(() => f.life.stop()); await f.flush()
  const child = f.sessions.get("child")!
  f.sessions.delete("child")
  f.ctx.data.session.invalidate("child")
  f.hooks.sync = async id => { if (id === "child") f.sessions.set("child", child) }
  const fresh = permission("fresh", "deep")
  f.permissions.set("deep", [fresh]); f.ask(fresh); await f.flush()
  assert.deepEqual(f.banners.map(value => value.kind), ["attention"])
})

test("another home's events are ignored wherever they occur, and later visits cannot replay earlier births", async t => {
  const f = fixture(); t.after(() => f.life.stop()); await f.flush()
  const foreign = permission("foreign", "foreign")
  f.permissions.set("foreign", [foreign])
  for (const scope of [location, { ...location, workspaceID: "foreign" }]) {
    f.ask(foreign, scope)
    await f.flush(); assert.equal(f.banners.length, 0, "The root's location decides, not the event's")
  }
  const unknown = permission("unknown", "uncached")
  f.permissions.set("uncached", [unknown]); f.ask(unknown, { ...location, workspaceID: "other" })
  await f.flush(); assert.equal(f.banners.length, 0, "An uncached session at another location is not this home's")
  const early = permission("early", "unvisited")
  f.permissions.set("unvisited", [early]); f.ask(early); await f.flush()
  f.route("unvisited"); await f.flush(); assert.equal(f.banners.length, 0)
  f.reply(early); await f.flush()
  const fresh = permission("fresh", "unvisited")
  f.permissions.set("unvisited", [fresh]); f.ask(fresh); await f.flush()
  assert.deepEqual(f.banners.map(value => [value.kind, value.sessionID]), [["attention", "unvisited"]])
})


test("server.connected permanently shuts down the old notification generation", async () => {
  const f = fixture(); await f.flush()
  f.emit("server.connected", { url: "http://replacement.invalid" } as EventOf<"server.connected">["data"])
  await f.runtime.dispose()
  assert.equal(f.listening(), false); assert.equal(f.backendDisposed(), 1)
  const before = f.syncs.length
  f.permissions.set("root", [permission("late")]); f.ask(permission("late")); f.runtime.visit("root")
  await f.flush()
  assert.equal(f.syncs.length, before); assert.equal(f.banners.length, 0)
  await f.life.stop(); await f.life.settled()
})

test("shutdown owns non-cooperative native synchronization through actual settlement", async () => {
  const f = fixture(); await f.flush()
  const late = deferred<void>(), entered = deferred<void>()
  f.ctx.data.session.invalidate("root")
  f.hooks.sync = async () => { entered.resolve(); await late.promise }
  const refresh = f.runtime.refresh.refresh(); await entered.promise
  let disposed = false
  const disposal = f.life.stop().then(() => { disposed = true })
  await tick(); assert.equal(disposed, false)
  assert.equal(f.listening(), false)
  const calls = f.syncs.length
  late.resolve(); await disposal; await refresh
  assert.equal(f.syncs.length, calls, "abort cannot start another cache read after the physical read settles")
  await f.life.stop(); await f.life.settled()
})

test("root fallback cleanup remains owned after its ancestry caller rejects", async () => {
  const f = fixture(); await f.flush()
  const physical = deferred<void>(), entered = deferred<void>()
  f.hooks.ancestry = () => {
    entered.resolve()
    return Object.assign(Promise.reject(Error("Caller ended")), { settled: physical.promise })
  }
  f.route("unknown"); await entered.promise
  let disposed = false
  const disposal = f.runtime.dispose().then(() => { disposed = true })
  await tick(); assert.equal(disposed, false)
  physical.resolve(); await disposal
  await f.life.stop(); await f.life.settled()
})

test("descendant failures and interrupted/aborted executions do not produce terminal alerts", async t => {
  const f = fixture("companion"); t.after(() => f.life.stop()); await f.flush()
  f.emit("session.execution.succeeded", { sessionID: "root" }); await f.flush()
  assert.equal(f.banners.length, 0, "snapshot completion has no observed execution birth")
  f.emit("session.execution.started", { sessionID: "root" })
  f.emit("session.execution.failed", { sessionID: "deep", error: { type: "api", message: "Child failed" } })
  f.emit("session.execution.interrupted", { sessionID: "root", reason: "user" })
  await f.flush(); assert.equal(f.banners.length, 0)
  f.emit("session.execution.started", { sessionID: "root" })
  f.emit("session.execution.failed", { sessionID: "root", error: { type: "aborted", message: "Stopped" } })
  await f.flush(); assert.equal(f.banners.length, 0)
  f.emit("session.execution.started", { sessionID: "root" })
  f.emit("session.execution.failed", { sessionID: "root", error: { type: "api", message: "Failed" } })
  await f.flush(); assert.deepEqual(f.banners.map(value => value.kind), ["error"])
})

test("notification backend setup failure does not acquire listeners, polling or UI", async t => {
  const f = fixture(); t.after(() => f.life.stop()); await f.runtime.dispose()
  f.state.dependencies.notifications = () => { throw Error("Desktop unavailable") }
  const records = { location, cache: f.cache, nativeQueue: () => ({ state: "unknown" as const }), root: async (id: string) => id,
    project: (request: HostRequest) => ({ request, status: "unavailable" as const }) }
  assert.equal(setupHostNotificationOnly(f.ctx, f.state, f.life, records), undefined)
  assert.equal(f.listening(), false)
  assert.deepEqual(f.unexpected, [])
})

test("a subagent's permission at another location belongs to its conversation's home", async t => {
  const f = fixture(); t.after(() => f.life.stop()); await f.flush()
  const worktree = { ...location, directory: "/server/project-worktree" }
  f.sessions.set("tree", { id: "tree", parentID: "root", title: "Tree", location: worktree })
  f.family.push("tree")
  const moved = permission("moved", "tree")
  f.permissions.set("tree", [moved]); f.ask(moved, worktree); await f.flush()
  assert.deepEqual(f.banners.map(value => [value.kind, value.sessionID]), [["attention", "root"]],
    "A family spanning locations stays healthy and notifies its root")
})
