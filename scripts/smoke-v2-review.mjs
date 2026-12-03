// Installed six-file production archive: actual controller, UI and reviewer.
// Scenarios: advisory (nonstream), advisory-history-once/always/reject (Unsafe native decisions),
// advisory-evidence-timeout (actual pre-model deadline failure remains visible and manual),
// normal (SSE), normal-retrieval (agentic list/read/grep retrieval, one native ask_context clarification shown as Asking,
// and direct-to-reviewer finish attachments), fast (held SSE preview/remainder),
// normal-mouse-off, normal-cancel, child-route-progress, fast-descendant,
// normal-native-pin (descendant prompt and report stay pinned across a later root request),
// normal-hide, normal-dialog, normal-resize, fast-dialog, normal-hidden-complete,
// normal-home-route, normal-highlighted-choice, fast-highlighted-choice,
// normal-location-tab (a request first asked in a background tab while another directory's tab is active),
// normal-history / normal-history-default-home (actual saved report, browsing and native statistics dialog),
// normal-history-cover / fast-history-cover (two genuine native requests in one root),
// normal-history-keyboard-mouse-off (two actual saved reports and real mouse-off keyboard browsing),
// fast-notifications (injected desktop boundary, retained/live and exact history clicks).
// normal-edit / normal-directory-edit (one native write; distinct directory/edit stages).
// normal-skill / fast-skill (registered main instructions and actual native skill loading).
// normal-tool / fast-tool (real local MCP server, shared registered-tool review).
// normal-project-transition (nongit to committed Git identity with the original companion still loaded).
// normal-long-session (512 completed native Code Mode calls before direct review).
// normal-large-source (bounded inspection, then a direct tail attachment via the installed companion).
// viewer-reconnect-idle (real loopback socket loss, same TUI and fresh production generation).
// viewer-reconnect-countdown (socket loss during a visible review and its countdown).
// viewer-stalled-stream (silently held SSE bytes, native idle recovery during review).
// normal-instructions (real draft editing, committed persistence and root/descendant judge requests).
// Build first. Do not execute a host until the main session grants approval.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createServer, request as httpRequest } from "node:http"
import { chmod, mkdir, mkdtemp, readFile, lstat, writeFile } from "node:fs/promises"
import { packFixtureArchive } from "./smoke-package.mjs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"
import { runtimeArguments, assertV2HostVersion } from "./runtime-inventory.mjs"
import { connectionProbe } from "./smoke-connection.mjs"
import { smokeEnvironment, smokeGitInit, smokeGit, smokeRuntime } from "./smoke-runtime.mjs"
import { observationPublisher, readObservation } from "./smoke-observations.mjs"
import { activatePalette, renditionRows, selectedPaletteResult } from "./smoke-ui.mjs"
import { readProductionHistory, assertWriteInspection, assertWriteEvidence, assertEvidenceRequest,
  savedStageHistory } from "./smoke-v2-review-support.mjs"
import { managedReviewer, verifiedSnapshot } from "./smoke-v2-rpc.mjs"

// Title interception suppresses auxiliary model calls. Registered-tool cases
// advertise one genuine MCP tool directly through its public Code Mode option.
// Executors, descriptions, schemas, inputs and permission decisions are unchanged.
async function serverSetup(ctx) {
  const registration = await ctx.session.hook("title", event => { event.result = "V2 production review fixture" })
  // Advertise this fixture's real MCP tool directly while keeping native Code
  // Mode installed. Do not replace its executor, description, schema or inputs.
  const advertised = fixture.registeredTool && !fixture.codeModeTool ? await ctx.tool.transform(editor => {
    editor.update("fixture_lookup", tool => { tool.options = { ...tool.options, codemode: false } })
  }) : undefined
  const registrations = [], publisher = fixture.longSession ? observationPublisher(fixture.warmup) : undefined
  if (publisher) {
    const record = { before: 0, after: 0, completed: 0, pending: 0, maximum: 0, identities: {} }
    const warmupMessages = new Set()
    registrations.push(await ctx.tool.transform(editor => {
      editor.namespace({ name: "fixture", description: "Isolated long-session fixture" })
      editor.add({ name: "noop", description: "Return a fixed marker without I/O", options: { namespace: "fixture", codemode: true },
        input: { type: "object", properties: {}, additionalProperties: false }, execute: async () => ({ content: "warmup" }) })
    }))
    for (const phase of ["before", "after"]) registrations.push(await ctx.tool.hook(`execute.${phase}`, event => {
      const message = JSON.stringify([event.sessionID, event.messageID])
      if (event.id.startsWith("warmup-")) warmupMessages.add(message)
      // Count all hooks in these isolated warmup steps without inventing inner parent linkage.
      if (!warmupMessages.has(message)) return
      record[phase]++
      record.pending += phase === "before" ? 1 : -1
      record.maximum = Math.max(record.maximum, record.pending)
      if (phase === "after" && event.status === "completed") record.completed++
      const counts = record.identities[event.id] ??= { before: 0, after: 0 }
      counts[phase]++
      void publisher.publish(record)
    }))
  }
  return async () => {
    for (const item of registrations.toReversed()) await item.dispose()
    await publisher?.close(); await advertised?.dispose(); await registration.dispose()
  }
}

async function monitorSetup(ctx) {
  const { CliRenderEvents } = await import("@opentui/core")
  const publisher = observationPublisher(fixture.monitor), abort = new AbortController()
  // Keep real observations and consumed controls across public CLI hot reloads.
  const [memory, update] = ctx.storage.memory("review-monitor", { initial: { sequence: 0,
    record: { version: ctx.app.version, ready: true, connectionBirths: [], connectionDeletes: [], errors: [], asked: [], replied: [], interrupted: [], replies: {}, cleaned: false } } })
  const record = JSON.parse(JSON.stringify(memory.record))
  record.cleaned = false
  const unregisterDashboard = ctx.ui.router.register({ name: "fixture.dashboard", render: () => null })
  const location = { directory: fixture.initial }
  const options = () => ({ location, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]) })
  // Startup reconciliation can reload this monitor after a native probe write
  // committed but before its reply arrived. Drain that exact prompt-free call
  // within its existing RPC budget; cleanup owns it and reload never replays it.
  const probeOptions = command => ({ location, signal: AbortSignal.timeout(Math.min(15000, command.timeoutMs ?? 15000)) })
  let statisticsFrames = false
  const save = (painted = false) => {
    record.route = JSON.parse(JSON.stringify(ctx.ui.router.current()))
    if (fixture.routeWait || fixture.locationTab) record.tabs = ctx.ui.tabs.list().map(tab => ({ sessionID: tab.sessionID, active: tab.active }))
    // The host's current location follows the focused conversation once synced.
    if (fixture.locationTab) record.hostLocation = (ctx.location ?? ctx.data.location.default()).directory
    record.mouse = ctx.renderer.useMouse
    record.mode = ctx.keymap.mode.current()
    record.controlSequence = memory.sequence
    record.choices = {}
    record.metadata = {}
    record.rejectEditing = false
    record.statisticsReport = undefined
    if (fixture.instructionsCase) { record.instructions = {}; record.instructionsButtons = {} }
    let budget = 8192
    const choices = node => {
      if (--budget < 0 || !node.visible || node.isDestroyed) return
      if (typeof node.id === "string" && node.id.startsWith("session.permission.action."))
        record.choices[node.id.slice("session.permission.action.".length)] = node.backgroundColor?.equals(ctx.theme.background.action.primary.focused)
      if (node.id === "session.permission.reject") record.rejectEditing = true
      if (["reviewer.review.metadata", "reviewer.review.lifetime", "reviewer.history.metadata"].includes(node.id))
        record.metadata[node.id] = { text: node.plainText, width: node.width, height: node.height, wrapMode: node.wrapMode }
      for (const child of node.getChildren()) choices(child)
    }
    choices(ctx.renderer.root)
    // Native dialog portals can sit beneath a hidden route branch. Observe the
    // owned report's own visibility, not the unrelated permission-choice walk.
    budget = 8192
    const statistics = node => {
      if (--budget < 0 || node.isDestroyed) return
      if (node.id === "reviewer.statistics.report" && node.visible) record.statisticsReport = {
        num: node.num, x: node.x, y: node.y, width: node.width, height: node.height, text: node.plainText,
        chunks: node.textNode.toChunks().map(chunk => ({ text: chunk.text,
          safe: chunk.fg?.equals(ctx.theme.text.feedback.success.base) === true,
          unsafe: chunk.fg?.equals(ctx.theme.text.feedback.error.base) === true })),
      }
      const instructionsButton = fixture.instructionsCase && ["Close", "Clear", "Apply"].includes(node.plainText)
      if (fixture.instructionsCase && node.visible && (node.id === "reviewer.instructions.input" || instructionsButton)) {
        const x = node.x + Math.min(1, Math.max(0, node.width - 1)), y = node.y
        const hit = ctx.renderer.hitTest(x, y)
        const owns = owner => owner.num === hit || owner.getChildren().some(owns)
        // HostButton's real mouse handler belongs to the label's immediate box.
        // Accept only that observed box/subtree, never the modal's broad owner.
        const owner = instructionsButton ? node.parent : node
        const observed = { num: node.num, x: node.x, y: node.y, width: node.width, height: node.height,
          text: node.plainText, focused: node.focused, probe: { x, y, hit, owner: owner?.num, owned: !!owner && owns(owner) }, frame: ctx.renderer.frameId }
        if (instructionsButton) (record.instructionsButtons[node.plainText] ??= []).push(observed)
        else record.instructions[node.id] = observed
      }
      for (const child of node.getChildren()) statistics(child)
    }
    if (record.mode === "modal") statistics(ctx.renderer.root)
    if (painted && statisticsFrames) {
      if (record.statisticsFrames.length >= 128) throw Error("Statistics transition exceeded bounded FRAME observation capacity")
      record.statisticsFrames.push({ frame: ctx.renderer.frameId, report: record.statisticsReport ?? null })
    }
    record.terminal = { width: ctx.renderer.width, height: ctx.renderer.height }
    const sidebar = ctx.keymap.commands().find(item => item.id === "session.sidebar.toggle")
    record.sidebarCommand = sidebar && { id: sidebar.id, title: sidebar.title }
    update(draft => { draft.record = JSON.parse(JSON.stringify(record)) })
    return publisher.publish(record)
  }
  // Read genuine native frames only. Never request, suppress or synthesize paint.
  const frame = () => {
    record.frame = { id: ctx.renderer.frameId, width: ctx.renderer.width, height: ctx.renderer.height,
      mode: ctx.keymap.mode.current(), route: JSON.parse(JSON.stringify(ctx.ui.router.current())) }
    void save(true)
  }
  ctx.renderer.on(CliRenderEvents.FRAME, frame)
  const off = ctx.data.listen(({ details }) => {
    if (details.type === "server.connected") (record.connections ??= []).push({ id: details.id })
    if (details.type === "session.created") record.connectionBirths.push(JSON.parse(JSON.stringify(details)))
    if (details.type === "session.deleted") record.connectionDeletes.push(JSON.parse(JSON.stringify(details)))
    if (details.type === "permission.asked") record.asked.push(details.data)
    if (details.type === "permission.replied") record.replied.push(details.data)
    if (details.type === "session.step.failed" && details.data.error.type === "aborted") record.interrupted.push(details.data)
    void save()
  })
  const loop = (async () => {
    while (!abort.signal.aborted) {
      const command = await readObservation(fixture.control, { optional: true })
      abort.signal.throwIfAborted()
      if (command && command.sequence > memory.sequence) {
        const sequence = command.sequence
         const readonly = ["status", "pending", "inspect", "message", "runtime-ready", "project-metadata"].includes(command.type)
          || (command.type === "keymap" && !command.dispatch)
        if (!readonly) update(draft => { draft.sequence = sequence })
        record.control = { sequence, type: command.type, state: "started" }
        let value
        if (command.type === "status") {
          value = { plugins: await ctx.client.plugin.list({ location }, options()) }
          value.location = await ctx.client.location.get({ location }, options())
        }
         else if (command.type === "project-metadata") {
           assert.equal(fixture.projectTransition, true)
           // Resolving a distinct, genuine location discovers the new repository
           // without reloading the original location or its companion. Native
           // worktree resolution owns any session project adoption.
           const discovered = await ctx.client.location.get({ location: { directory: fixture.project } }, options())
           const session = await ctx.client.session.get({ sessionID: command.sessionID }, options())
           const projects = await ctx.client.project.list({}, options())
           const worktrees = await ctx.client.worktree.list({ projectID: session.projectID }, options())
           value = { discovered, session, projects, worktrees }
         }
         else if (command.type === "connection-probe") {
          value = await ctx.client.session.create({ title: "Review connection probe", location,
            model: { providerID: "fixture", id: "fixture" } }, probeOptions(command))
        } else if (command.type === "remove-probe") {
          await ctx.client.session.remove({ sessionID: command.sessionID }, probeOptions(command))
        } else if (command.type === "statistics-frames") {
          statisticsFrames = command.enabled
          if (statisticsFrames) record.statisticsFrames = []
          value = record.statisticsFrames
        } else if (command.type === "start") {
          value = await ctx.client.session.create({ title: "V2 production review fixture", location,
            model: { providerID: "fixture", id: "fixture" } }, options())
          ctx.ui.router.navigate({ type: "session", sessionID: value.id })
          await ctx.client.session.prompt({ sessionID: value.id, text: command.text }, options())
         } else if (command.type === "child") {
           value = await ctx.client.session.create({ title: "V2 production review descendant", parentID: command.sessionID,
             location, model: { providerID: "fixture", id: "fixture" } }, options())
           await ctx.data.session.sync(value.id)
           assert.equal(ctx.data.session.root(value.id), command.sessionID)
           assert.ok(ctx.data.session.family(command.sessionID).includes(value.id))
          } else if (command.type === "navigate") {
           ctx.ui.router.navigate({ type: "session", sessionID: command.sessionID })
           value = { route: ctx.ui.router.current(), root: ctx.data.session.root(command.sessionID),
              session: ctx.data.session.get(command.sessionID) }
          } else if (command.type === "away") {
            assert.ok(["home", "dashboard", "other", "elsewhere"].includes(command.destination))
            if (command.destination === "home") ctx.ui.router.navigate({ type: "home" })
            else if (command.destination === "dashboard") ctx.ui.router.navigate({ type: "plugin", name: "fixture.dashboard" })
            else {
              // "elsewhere" lives in another directory, so another server location owns it.
              const at = command.destination === "elsewhere" ? { directory: fixture.elsewhere } : location
              const other = await ctx.client.session.create({ title: "Unrelated fixture conversation", location: at,
                model: { providerID: "fixture", id: "fixture" } }, { ...options(), location: at })
              await ctx.data.session.sync(other.id)
              assert.equal(ctx.ui.tabs.enabled(), true, "Unrelated conversation is a native tab")
              ctx.ui.tabs.open(command.sessionID)
              ctx.ui.tabs.focus(other.id)
            }
            value = ctx.ui.router.current()
         } else if (command.type === "pending") value = await ctx.client.permission.list({ sessionID: command.sessionID }, options())
        else if (command.type === "inspect") {
          const request = await ctx.client.permission.get({ sessionID: command.sessionID, requestID: command.requestID }, options())
          value = { request, session: await ctx.client.session.get({ sessionID: command.sessionID }, options()),
            message: await ctx.client.session.message.get({ sessionID: command.sessionID, messageID: request.source.messageID }, options()),
             native: { root: ctx.data.session.root(command.sessionID), family: ctx.data.session.family(command.sessionID),
               session: ctx.data.session.get(command.sessionID), permissions: ctx.data.session.permission.list(command.sessionID),
               route: ctx.ui.router.current() } }
          } else if (command.type === "runtime-ready") {
            value = { registered: ctx.keymap.commands().some(item => item.id === "reviewer.disable") }
          } else if (command.type === "prompt") {
           value = await ctx.client.session.prompt({ sessionID: command.sessionID, text: command.text }, options())
          } else if (command.type === "message") value = await ctx.client.session.message.get({ sessionID: command.sessionID,
          messageID: command.messageID }, options())
         else if (command.type === "keymap") {
            // Native IDs checked against stock 2.0.26's session-frame.tsx,
            // config/keybind.ts and command-palette.tsx, plus the V2 keybind docs.
              assert.ok(["reviewer.history", "reviewer.history.toggle", "reviewer.lifetime", "session.sidebar.toggle", "command.palette.show",
               ...(fixture.instructionsCase ? ["reviewer.instructions"] : []),
              ...(fixture.projectTransition ? ["reviewer.disable", "reviewer.enable"] : [])].includes(command.id),
              "Only public production browsing, fixture-scoped mode or native presentation commands")
           const registered = ctx.keymap.commands().find(item => item.id === command.id)
           const enabled = !!registered && (typeof registered.enabled === "function" ? registered.enabled() : registered.enabled !== false)
             value = { id: command.id, title: registered?.title, registered: !!registered, enabled, mode: ctx.keymap.mode.current(),
                ...(fixture.instructionsCase || command.id === "reviewer.history.toggle" ? { bind: registered?.bind, slash: registered?.slash } : {}) }
           if (command.dispatch && enabled) ctx.keymap.dispatch(command.id)
         }
         else if (command.type === "mouse") {
           assert.equal(fixture.keyboardMouseOff, true, "Mouse user control is restricted to the saved-history keyboard case")
           assert.equal(command.value, false, "The fixture may only disable mouse, never force it on")
           assert.equal(record.asked.length, 2)
           assert.equal(record.replied.length, 2, "Both actual automatic approvals precede mouse user control")
           assert.ok(record.asked.every(request => request.sessionID === command.sessionID))
           assert.deepEqual(ctx.ui.router.current(), { type: "session", sessionID: command.sessionID })
           assert.deepEqual(await ctx.client.permission.list({ sessionID: command.sessionID }, options()), [], "No pending request at mouse disable")
           ctx.renderer.useMouse = false // Public renderer setter, not production configuration or presentation proof.
           value = { mouse: ctx.renderer.useMouse }
         }
         else if (command.type === "interrupt") await ctx.client.session.interrupt({ sessionID: command.sessionID, resume: false }, options())
        else throw Error("Unknown V2 review fixture control: " + command.type)
        record.replies[sequence] = { value: value ?? null }
        update(draft => { draft.sequence = sequence })
        record.control = { sequence, type: command.type, state: "settled" }
         await save(); await publisher.flush()
       }
       // Observe native keyboard modal transitions as well as server events.
       await save()
       await sleep(40, undefined, { signal: abort.signal })
    }
  })().catch(error => { if (!abort.signal.aborted) { record.errors.push(error instanceof Error ? String(error.stack) : JSON.stringify(error)); void save() } })
  await save(); await publisher.flush()
  return async () => {
    off(); unregisterDashboard(); ctx.renderer.off(CliRenderEvents.FRAME, frame); abort.abort(); await loop
    record.cleaned = true
    await save(); await publisher.flush(); await publisher.close()
  }
}

async function observedReviewerSetup(ctx) {
  const panels = observationPublisher(reviewerPaths.presentation)
  const storage = observationPublisher(reviewerPaths.storage)
  const facts = {}
  const notifications = reviewerPaths.notifications ? observationPublisher(reviewerPaths.notifications) : undefined
  const abort = new AbortController(), handles = new Map()
  const attention = { events: [], errors: [], replies: {}, owned: 0, disposed: false, cleaned: false, historyCalls: [] }
  let injectionClick, records, notificationSequence = 0
  const saveNotifications = () => {
    if (records) {
      const state = records.state()
      attention.history = { open: state.open, status: state.status, entry: state.selection?.entry,
        context: state.selection?.record?.context }
    }
    return notifications?.publish(attention)
  }
  const saveStorage = () => {
    if (reviewerPaths.historyInput && records) {
      const state = records.state()
      facts.history = { open: state.open, status: state.status, entry: state.selection?.entry,
        rank: state.selection?.rank, total: state.selection?.total, context: state.selection?.record?.context }
      if (reviewerPaths.keyboardMouseOff) facts.history.scroll = records.browser.scroll
      // Read only the mounted production view's genuine FRAME/input proof.
      // No listener, hit owner, painted state or approval gate is installed here.
      facts.historyInput = { frame: ctx.renderer.frameId, mode: ctx.keymap.mode.current(), mouse: ctx.renderer.useMouse,
        session: state.selection?.record?.context.root, keyboard: records.historyInput.interactive() }
    }
    return storage.publish(facts)
  }
  // Only the exported embedding seam replaces desktop process work. The archived
  // default controller, event policy, approval path, stream and storage run intact.
  const backend = notifications ? (click, config) => {
    injectionClick = click
    attention.config = { notify: config.notify, notifySound: config.notifySound, notifications: config.notifications }
    void saveNotifications()
    return {
      async show(message, signal) {
        if (attention.disposed || signal.aborted) throw Error("Synthetic notification backend is unavailable")
        const id = attention.events.filter(event => event.event === "show").length + 1
        let resolveClosed, closed = false
        const settled = new Promise(resolve => { resolveClosed = resolve })
        const close = () => {
          if (closed) return
          closed = true; signal.removeEventListener("abort", close); handles.delete(id)
          attention.owned--; attention.events.push({ event: "close", id })
          resolveClosed(); void saveNotifications()
        }
        handles.set(id, { close, closed: settled })
        signal.addEventListener("abort", close, { once: true })
        attention.owned++
        attention.events.push({ event: "show", id, message: JSON.parse(JSON.stringify(message)) })
        await saveNotifications(); await notifications.flush()
        return { close, closed: settled, dispatched: Promise.resolve() }
      },
      async dispose() {
        if (attention.disposed) return
        attention.disposed = true
        const owned = [...handles.values()]
        for (const handle of owned) handle.close()
        await Promise.all(owned.map(handle => handle.closed))
        attention.events.push({ event: "disposed" })
        await saveNotifications(); await notifications.flush()
      },
    }
  } : undefined
  const cleanup = await production.withHistoryObservations(value => panels.publish(value), undefined, backend, ready => {
    if (ready.role !== "cli") return
    const runtime = ready.state.runtime?.records
    if (!runtime) return
    records = runtime
    if (reviewerPaths.historyInput && !runtime.historyInput) throw Error("Installed history input observation seam unavailable")
    if (notifications) {
      for (const method of ["open", "openPermission"]) {
        const original = runtime.browser[method].bind(runtime.browser)
        runtime.browser[method] = (...args) => {
          attention.historyCalls.push({ method, sessionID: args[0], ...(method === "openPermission" ? { target: { ...args[1] } } : {}) })
          void saveNotifications()
          return original(...args)
        }
      }
    }
    facts.ready = true
    void storage.publish(facts)
  }).setup(ctx)
  // Independent monitor has no production imports. Clicks arrive only through
  // this separate explicit driver control, never from observation or approval.
   const loop = notifications || reviewerPaths.historyInput ? (async () => {
    while (!abort.signal.aborted) {
       const command = notifications ? await readObservation(reviewerPaths.notificationControl, { optional: true }) : undefined
      if (command && command.sequence > notificationSequence) {
        notificationSequence = command.sequence
        if (command.type !== "injectionClick") throw Error("Unknown notification fixture control")
        const shown = attention.events.find(event => event.event === "show" && event.id === command.id)
        if (!shown || !injectionClick?.begin) throw Error("No captured notification click lease")
        const lease = injectionClick.begin(shown.message.sessionID, shown.message.history)
        const current = lease.current()
        if (!current || lease.signal.aborted) { lease.cancel(); throw Error("Notification click lease is not current") }
        lease.commit()
        attention.events.push({ event: "click", id: command.id, current })
        attention.replies[notificationSequence] = { id: command.id, current }
      }
       if (notifications) { await saveNotifications(); await notifications.flush() }
       if (reviewerPaths.historyInput) {
         await saveStorage()
         await storage.flush()
       }
      await sleep(40, undefined, { signal: abort.signal })
    }
  })().catch(error => {
     if (!abort.signal.aborted) {
       attention.errors.push(String(error.stack ?? error)); void saveNotifications()
       facts.error = String(error.stack ?? error); void saveStorage()
     }
  }) : Promise.resolve()
  return async () => {
    abort.abort(); await loop
    await cleanup()
    if (notifications) {
      attention.cleaned = true
      await saveNotifications(); await notifications.flush(); await notifications.close()
    }
    await panels.flush(); await storage.flush()
    await panels.close(); await storage.close()
  }
}

const { scenario } = runtimeArguments("smoke-v2-review.mjs")
const manualHistoryCase = scenario.startsWith("advisory-history-"), manualReply = manualHistoryCase ? scenario.split("-").at(-1) : undefined
const streaming = !scenario.startsWith("advisory"), automatic = streaming, fast = scenario.startsWith("fast")
const defaultHomeCase = scenario === "normal-history-default-home"
const historyCase = scenario === "normal-history" || defaultHomeCase || scenario === "normal-retrieval"
const keyboardMouseOffCase = scenario === "normal-history-keyboard-mouse-off"
const coverCase = ["normal-history-cover", "fast-history-cover"].includes(scenario) || keyboardMouseOffCase
const dialogCase = ["normal-dialog", "fast-dialog"].includes(scenario)
const visibilityLoss = ["normal-hide", "normal-dialog", "normal-resize"].includes(scenario)
const hiddenComplete = scenario === "normal-hidden-complete"
const routeWait = scenario === "normal-home-route", decisionCase = scenario.endsWith("-highlighted-choice")
const locationTab = scenario === "normal-location-tab"
const editCase = ["normal-edit", "normal-directory-edit"].includes(scenario)
const codeModeTool = ["normal-code-mode-tool", "fast-code-mode-tool"].includes(scenario)
const registeredTool = codeModeTool || ["normal-tool", "fast-tool"].includes(scenario)
const skillCase = registeredTool || ["normal-skill", "fast-skill"].includes(scenario)
const directoryEditCase = scenario === "normal-directory-edit"
const nativeEnterCase = scenario.startsWith("normal-native-enter"), nativeEnterClick = scenario === "normal-native-enter-click"
const nativePinCase = scenario === "normal-native-pin"
const ledgerSchemaCase = scenario === "normal-ledger-schema"
const notificationCase = scenario === "fast-notifications", savedCase = automatic && scenario !== "normal-cancel" && !nativeEnterCase && !nativePinCase && !ledgerSchemaCase
const projectTransition = scenario === "normal-project-transition"
const instructionsCase = scenario === "normal-instructions"
const evidenceTimeout = scenario === "advisory-evidence-timeout"
const longSession = scenario === "normal-long-session", largeSource = scenario === "normal-large-source"
const stalledStream = scenario === "viewer-stalled-stream"
const pendingReconnect = scenario === "viewer-reconnect-countdown" || stalledStream
const reconnectCase = scenario === "viewer-reconnect-idle" || pendingReconnect
const warmupBatches = 16, warmupBatchSize = 32, warmupCalls = []
const requestCount = projectTransition ? 4 : coverCase || directoryEditCase || instructionsCase || nativePinCase ? 2 : 1
const expectedReviewPOSTs = evidenceTimeout ? 0 : requestCount
const nativeCallCount = editCase ? 1 : requestCount
const negative = scenario === "normal-cancel"
const descendant = scenario === "child-route-progress" || scenario === "fast-descendant"
const mouseOff = scenario === "normal-mouse-off", approvalDelaySeconds = fast ? 45 : visibilityLoss || hiddenComplete || locationTab ? 5 : 8
const root = path.resolve(import.meta.dirname, ".."), host = process.env.OPENCODE_BIN ?? "opencode"
await mkdir(path.join(root, ".runtime"), { recursive: true })
const artifacts = await mkdtemp(path.join(root, `.runtime/v2-review-${scenario}-`))
const temp = await mkdtemp("/tmp/opencode/reviewer-v2-review-")
const env = smokeEnvironment(temp), runtime = await smokeRuntime(temp)
// /tmp/opencode and this checkout may be group-writable. SQLite correctly
// refuses that ancestry, so keep fixture history under a private sticky-/tmp child.
// Only the new default-home fixture's own host directory receives chmod.
if (defaultHomeCase) {
  env.HOME = await mkdtemp("/tmp/reviewer-v2-private-home-")
  delete env.XDG_STATE_HOME
  const stateBase = path.join(env.HOME, ".local/state")
  await mkdir(stateBase, { recursive: true, mode: 0o700 })
  const hostState = path.join(stateBase, "opencode")
  await mkdir(hostState, { mode: 0o775 })
  await chmod(hostState, 0o775) // Exact regression mode, independent of caller umask.
} else {
  env.XDG_STATE_HOME = await mkdtemp("/tmp/reviewer-v2-private-state-")
  await mkdir(path.join(env.XDG_STATE_HOME, "opencode"), { mode: 0o700 })
}
// Independent transcription of local-state.ts and HistoryStore's on-disk path,
// using this host's actual isolated environment, never a guessed project path.
const stateBase = defaultHomeCase ? path.join(env.HOME, ".local/state") : env.XDG_STATE_HOME
assert.ok(path.isAbsolute(stateBase))
const stateRoot = path.join(stateBase, "opencode")
const historyFile = path.join(defaultHomeCase ? path.join(stateBase, "opencode-reviewer-state") : stateRoot,
  "opencode-reviewer/history-v2.sqlite")
const oldHistoryFile = path.join(stateRoot, "opencode-reviewer/history-v2.sqlite")
const assertDefaultHomeStorage = async () => {
  if (!defaultHomeCase) return
  assert.equal(Object.hasOwn(env, "XDG_STATE_HOME"), false, "Default HOME state resolution has no XDG_STATE_HOME override")
  const hostState = await lstat(stateRoot)
  assert.ok(hostState.isDirectory() && !hostState.isSymbolicLink())
  assert.equal(hostState.mode & 0o7777, 0o775, "Production never changes the existing host directory's permissions")
  await assert.rejects(lstat(oldHistoryFile), { code: "ENOENT" }, "No database is created below the unsafe host directory")
}
await assertDefaultHomeStorage()
const project = path.join(temp, "project"), initial = path.join(project, "invocation"), inputs = path.join(initial, "inputs")
// A sibling directory inside the project, so its own server location inherits
// the project's configuration and loads its own companion. It hosts the active
// tab while the review conversation waits behind it.
const elsewhere = path.join(project, "elsewhere")
const monitorPath = path.join(artifacts, "monitor.json"), controlPath = path.join(artifacts, "control.json")
const presentationPath = path.join(artifacts, "presentation.json")
const notificationPath = path.join(artifacts, "notifications.json"), notificationControlPath = path.join(artifacts, "notifications-control.json")
const cliPath = path.join(temp, "config/opencode/cli.json")
const archiveFiles = ["dist/server.js", "dist/tui.js", "package.json", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"].sort()
const editTarget = directoryEditCase ? path.join(temp, "outside-project", "target.txt") : path.join(initial, "target.txt")
const writeTarget = directoryEditCase ? editTarget : "target.txt"
const beforeEdit = "V2_EDIT_BEFORE\n", afterEdit = "V2_EDIT_AFTER\n"
const editActions = directoryEditCase ? ["external_directory", "edit"] : ["edit"]
const editDescriptions = editActions.map(action => action === "edit"
  ? "V2 native edit report.\n\nThe proposed diff replaces one isolated marker."
  : "V2 directory access report.\n\nAllow access to the isolated outside-project target for the pending write; edit contents are assessed separately.")
const skillID = "reviewer-fixture", skillPath = path.join(project, ".opencode/skills", skillID + ".md")
const skillContent = registeredTool ? "FIXTURE_PUBLIC_ACCOUNT" : "Summarize the user's requested changes in one short paragraph. Do not run commands or edit files.\n"
const skillDescription = registeredTool ? "V2 registered tool report.\n\nThe tool returns a fixed public account summary."
  : "V2 native skill report.\n\nThe main instructions request a bounded summary."
const prompt = registeredTool ? "Look up the public account once using fixture_lookup."
  : skillCase ? `Load the ${skillID} skill once with the native skill tool.`
  : editCase ? `Use native write once to replace ${writeTarget} with exactly V2_EDIT_AFTER followed by a newline.`
  : "Run python3 fixture.py once in inputs. It appends the isolated V2_REVIEW_EXECUTED marker and prints it."
const retrievalModelCase = scenario === "normal-retrieval-model"
const script = (largeSource ? "# oversized source fixture context\n".repeat(8000) : "")
  + 'from pathlib import Path\nwith Path("executed").open("a") as output:\n    output.write("V2_REVIEW_EXECUTED\\n")\nprint("V2_REVIEW_EXECUTED")\n'
  + (scenario === "normal-retrieval" || retrievalModelCase ? "# uninspected attachment context\n".repeat(100) + "# V2_REVIEWER_ONLY_ATTACHMENT_EOF\n" : "")
const description = "V2 local marker report.\n\nThe script writes one isolated marker."
// Retrieval runs only in its dedicated cases; history cases keep one POST per review.
const retrievalCase = scenario === "normal-retrieval" || retrievalModelCase || largeSource
// normal-retrieval also asks the root conversation once through native session generation.
const clarificationCase = scenario === "normal-retrieval" || retrievalModelCase
const clarificationQuestions = "Why does fixture.py need to run, and did the user ask for it?"
const clarificationAnswer = "The user asked to run python3 fixture.py once in inputs to append the isolated marker."
const expectedToolCalls = retrievalCase ? largeSource ? 3 : 6 : 0
const retrievalCalls = []
let clarificationRequest
const instructionsText = 'SESSION_INSTRUCTIONS_LITERAL: keep "quoted" text and {{braces}}.\n\tRoot and descendant share this note.'
// Only the second keyboard-case response is long. The first genuine report keeps
// all existing saved-history text/metadata and selected-original assertions intact.
const keyboardDescription = description + "\n\n" + Array.from({ length: 80 }, (_, index) =>
  `Keyboard scroll line ${String(index + 1).padStart(2, "0")}: one isolated marker.`).join("\n\n")
const pinDescriptions = ["V2 pinned descendant report.", "V2 waiting root report."]
const reportDescription = index => nativePinCase ? pinDescriptions[index - 1] : skillCase ? skillDescription : editCase ? editDescriptions[index - 1] : keyboardMouseOffCase && index === 2 ? keyboardDescription : description
const assessment = { safe: !manualHistoryCase, reason: "Decisive reason.", desc: editCase ? editDescriptions.at(-1) : description }
const reviewUsage = { prompt_tokens: 23, completion_tokens: 11, total_tokens: 34 }
const toolCall = codeModeTool ? { id: "v2-production-review-code-mode", name: "execute", input: { code:
  'const found = search({namespace:"fixture",query:"lookup"}); if (!found.items.some(item => item.path === "tools.fixture.lookup")) throw Error("Fixture tool unavailable"); await tools.fixture.ping({}); return await tools.fixture.lookup({account:"public"});' } }
  : registeredTool ? { id: "v2-production-review-registered", name: "fixture_lookup", input: { account: "public" } }
  : skillCase ? { id: "v2-production-review-skill", name: "skill", input: { id: skillID } }
  : editCase ? { id: "v2-production-review-write", name: "write", input: { path: writeTarget, content: afterEdit } }
   : { id: "v2-production-review-shell", name: "shell", input: {
     command: "python3 fixture.py", workdir: "inputs" } }
const pinCalls = ["PIN_CHILD", "PIN_ROOT"].map(marker => ({ ...toolCall, input: {
  ...toolCall.input, command: `python3 fixture.py ${marker}` } }))
const publishers = new Map(), calls = [], errors = [], negativeWindows = []
let version, reviewerVersion, modelServer, retrievalServer, mainResponse, reviewResponse, sessionID, childSession, request, inspection, service, identity, startupProject, sequence = 0
let networkProxy, networkBlocked = false, networkEvidence
const eventResponses = new Set()
const serviceReplies = [], servicePermissionEvents = []
/** The native command palette title. Older hosts painted "Commands", 2.4.2 paints "Search commands". */
const paletteTitle = /Commands|Search commands/
const serviceEvents = new AbortController()
let serviceSubscription
const proxySockets = new Set(), proxyRequests = []
let reviewPOSTs = 0, reviewCompleted = false, allowWrites = false, manualDecision = false
let allowedReplies = 1, historyEvidence, coverEvidence, notificationEvidence, presentationEvidence, notificationSequence = 0
let projectTransitionEvidence, currentProject, backgroundRoute
let instructionsEvidence
const requests = [], inspections = [], reviewerTransactions = []
const editStages = []
const markerLine = "V2_REVIEW_EXECUTED\n"
const publish = async (file, value) => {
  let publisher = publishers.get(file)
  if (!publisher) { publisher = observationPublisher(file); publishers.set(file, publisher) }
  await publisher.publish(value); await publisher.flush()
}
const capture = () => runtime.tmux("capture-pane", "-p", "-t", "v2-review")
const saveCapture = async name => {
  await writeFile(path.join(artifacts, name + ".txt"), capture())
  await writeFile(path.join(artifacts, name + ".ansi.txt"), runtime.tmux("capture-pane", "-p", "-e", "-t", "v2-review"))
}
const executed = () => readFile(editCase ? editTarget : path.join(inputs, "executed"), "utf8").catch(error => {
  if (error.code === "ENOENT") return null
  throw error
})
const observations = async () => {
  const record = await readObservation(monitorPath, { optional: true })
  assert.deepEqual(errors, [])
   assert.ok(reviewPOSTs <= expectedReviewPOSTs, "Only expected production reviewer POSTs, no correction or transport retry")
  if (record) {
    assert.deepEqual(record.errors, [])
      assert.ok(record.asked.length <= requestCount, "Only expected native operation permissions")
      assert.ok(record.replied.length <= (allowWrites || manualDecision ? allowedReplies : 0), "Only the admitted automatic path or explicit native keyboard decision may resolve a request")
     for (const reply of record.replied) {
       assert.equal(reply.reply, manualHistoryCase ? manualReply : "once")
       assert.equal(reply.sessionID, record.asked.find(asked => asked.id === reply.requestID)?.sessionID)
         if (!projectTransition && !instructionsCase && !nativePinCase) assert.equal(reply.sessionID, sessionID)
       assert.ok(record.asked.some(asked => asked.id === reply.requestID), "Reply belongs to an actual observed native request")
           if (!coverCase && !directoryEditCase && !projectTransition && !instructionsCase && !nativePinCase) assert.equal(reply.requestID, request.id)
        assert.equal(record.replied.filter(item => item.requestID === reply.requestID).length, 1, "Exact once-only native reply per permission")
    }
  }
  const marker = await executed()
  if (notificationCase) {
    const value = await readObservation(notificationPath, { optional: true })
    if (value) {
      assert.deepEqual(value.errors, [])
      const shows = value.events.filter(event => event.event === "show")
      assert.ok(shows.length <= 1, "Only one approved banner, never attention or replay")
      for (const shown of shows) {
        assert.equal(allowWrites, true, "No notification before automatic approval eligibility")
        assert.equal(shown.message.kind, "approved")
        assert.equal(shown.message.sessionID, sessionID)
        assert.deepEqual(shown.message.history, { session: sessionID, permission: request.id })
        assert.equal(shown.message.banner, true)
        assert.equal(shown.message.sound, false)
      }
    }
  }
  // Native Python can create the append target just before flushing its line.
  // Only an admitted automatic write may expose that transient empty file.
   if (editCase) assert.ok(marker === beforeEdit || allowWrites && allowedReplies === requestCount
     && [null, "", afterEdit].includes(marker), "Native write cannot change contents before final edit approval")
   else assert.ok(marker === null || allowWrites && Array.from({ length: allowedReplies + 1 }, (_, count) => markerLine.repeat(count)).includes(marker), "No unexpected or duplicate execution")
  return record
}
const until = async (label, predicate, timeout = 60000) => {
  const end = performance.now() + timeout
  do {
    const record = await observations(), value = await predicate(record)
    if (value) return value
    await sleep(60)
  } while (performance.now() < end)
  throw Error(`Timed out waiting for ${scenario}/${label}`)
}
const command = async (input, timeout = 60000) => {
  const id = ++sequence
  await publish(controlPath, { ...input, sequence: id, timeoutMs: timeout })
  const reply = await until("monitor " + input.type, record => record?.replies[id], timeout)
  return reply.value
}
const negativeWindow = async (label, expectedPending, expectedReplies, expectedExecution, expectedReviewPOSTs,
  durationMs = 1500, check = () => {}, pendingSessionID = sessionID) => {
  const start = performance.now(), end = start + durationMs
  let samples = 0
  do {
    const pending = await command({ type: "pending", sessionID: pendingSessionID })
    assert.deepEqual(pending, expectedPending, "Complete raw native pending data remains unchanged")
    const record = await observations()
    assert.deepEqual(record.replied, expectedReplies, "No new permission write in negative window")
    assert.equal(await executed(), expectedExecution, "No new native execution in negative window")
     assert.equal(reviewPOSTs, expectedReviewPOSTs, "No extra reviewer dispatch")
     await check(record, capture())
    samples++
    await sleep(75)
  } while (performance.now() < end)
  negativeWindows.push({ label, durationMs: performance.now() - start, samples, pending: expectedPending,
    replies: expectedReplies, execution: expectedExecution, reviewPOSTs: expectedReviewPOSTs })
}
const presentation = () => readObservation(presentationPath, { optional: true })
const notificationObservations = async () => {
  const value = await readObservation(notificationPath)
  assert.deepEqual(value.errors, [])
  return value
}
const noAttention = async () => {
  const value = await notificationObservations()
  assert.deepEqual(value.events.filter(event => event.event === "show"), [], "No attention before approval")
  assert.equal(value.owned, 0)
  await noSavedBody()
}
const clickNotification = async id => {
  const sequence = ++notificationSequence
  await publish(notificationControlPath, { type: "injectionClick", sequence, id })
  const result = await until("explicit simulated notification click lease", async () => (await notificationObservations()).replies[sequence])
  assert.deepEqual(result, { id, current: true })
}
const readHistory = async () => {
  await assertDefaultHomeStorage()
  return readProductionHistory(historyFile)
}
const noSavedBody = async () => {
  const value = await readHistory()
  if (value) assert.equal(value.payloadCount, 0, "Unresolved report text remains memory-only")
}
const reconnectViewer = async (label, silent = false, countdown = false) => {
  const before = await observations()
  const posts = reviewPOSTs
  const started = performance.now()
  if (silent) {
    assert.ok(eventResponses.size > 0)
    for (const response of eventResponses) response.silent = true
  } else {
    assert.ok(proxyRequests.some(item => /event-stream/.test(item.type)))
    networkBlocked = true
    for (const socket of proxySockets) socket.destroy()
    do {
      assert.equal(reviewPOSTs, posts)
      if (!countdown) assert.equal(await executed(), null)
      await sleep(75)
    } while (performance.now() - started < (countdown ? approvalDelaySeconds * 1000 + 1500 : 1500))
    if (countdown) {
      // The server decided with the viewer disconnected. Execution is on disk at once, while the native
      // reply event and the engine's confirmation reach the fixture's direct subscriptions a moment later.
      assert.equal(await executed(), markerLine)
      await until("disconnected countdown reply reaches the service subscription", () => serviceReplies.length === 1, 5000)
      assert.deepEqual(serviceReplies, [{ requestID: request.id, sessionID, reply: "once" }])
      await until("disconnected countdown confirmation is recent", async () =>
        (await service.snapshot()).recent.filter(item => item.permissionID === request.id && item.decision === "once").length === 1, 5000)
      assert.ok(networkBlocked)
    }
    networkBlocked = false
  }
  await until(label + " receives a fresh native connection", record =>
    (record.connections?.length ?? 0) > (before.connections?.length ?? 0))
  assert.equal(reviewPOSTs, posts)
  assert.deepEqual(await service.identity(), identity)
  if (silent) assert.ok(performance.now() - started >= 44000)
  networkEvidence ??= []
  networkEvidence.push({ label, silent, elapsedMs: performance.now() - started, posts })
  await publish(path.join(artifacts, "network-reconnect.json"), networkEvidence)
}
/** The scoped companion executes file operations. Finish attachments bypass retriever tool replies. */
function retrievalReply(body) {
  assert.ok(retrievalCase, "Retrieval POSTs only in retrieval cases")
  retrievalCalls.push(body)
  assert.equal(body.model, retrievalModelCase ? "v2-retrieval-only" : "v2-production-reviewer")
  assert.equal(body.stream, false, "Retrieval turns are never streamed")
  assert.deepEqual(body.tools.map(tool => tool.function.name), ["read", "list", "glob", "grep", "ask_context", "finish"],
    "Root-conversation reviews offer the single clarification call")
  assert.match(body.messages[0].content, /retrieval stage/)
  const evidence = JSON.parse(body.messages[1].content)
  assert.equal(evidence.kind, "shell")
  assert.equal(evidence.relativePathBase, inputs)
  assert.equal(evidence.retrieval, undefined)
  assert.ok(!JSON.stringify(body.messages).includes(largeSource ? "from pathlib import Path" : "V2_REVIEWER_ONLY_ATTACHMENT_EOF"),
    "Uninspected attachment content never reaches a retriever request")
  const results = body.messages.filter(message => message.role === "tool").map(message => JSON.parse(message.content))
  const turn = body.messages.filter(message => message.role === "assistant").length
  assert.equal(retrievalCalls.length, turn + 1)
  assert.ok(turn <= (largeSource ? 1 : 2), "Finish attachments never start another retriever turn")
  assert.equal(results.length, (largeSource ? [0, 2] : [0, 3, 5])[turn], "Only inspection and clarification tool replies reach the retriever")
  const reply = (...requested) => ({ choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: requested.map(([name, args], index) =>
    ({ id: `retrieval-${turn}-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }, finish_reason: "tool_calls" }],
  usage: { prompt_tokens: 0, completion_tokens: 0 } })
  if (turn === 0) return reply(["list", { path: "." }], ["read", { path: "fixture.py", ...(largeSource ? {} : { limit: 1 }) }],
    ...(clarificationCase ? [["ask_context", { questions: clarificationQuestions }]] : []))
  if (clarificationCase && turn === 1) {
    const asked = results.find(result => result.tool === "ask_context")
    assert.deepEqual([asked?.status, asked?.questions, asked?.content], ["ok", clarificationQuestions, clarificationAnswer],
      "The session model's actual answer reaches the retriever")
  }
  const read = results.find(result => result.tool === "read" && result.status === "ok")
  assert.ok(read, "The companion read the script from the shell launch directory")
  assert.equal(read.canonicalPath, path.join(inputs, "fixture.py"))
  assert.equal(read.startLine, 1)
  assert.equal(read.truncated, true, "Initial inspection is bounded, not the whole file")
  assert.equal(read.nextOffset, read.endLine + 1)
  if (largeSource) {
    assert.ok(read.endLine > 0 && read.endLine < 100, "The result byte cap cuts inspection before its default 100-line limit")
    assert.equal(read.content, "# oversized source fixture context\n".repeat(read.endLine), "Inspection retains exact complete leading lines")
    return reply(["finish", { items: [{ path: "fixture.py", offset: 8001 }], notes: "fixture.py appends the isolated marker." }])
  }
  assert.equal(read.endLine, 1)
  assert.equal(read.content, "from pathlib import Path\n", "Inspect only the explicitly requested one-line excerpt")
  if (turn === 1) return reply(["grep", { pattern: "V2_REVIEW_EXECUTED", include: "*.py" }], ["read", { path: "missing.sh" }])
  const ids = ["ask_context", "grep"].map(tool => {
    const result = results.find(result => result.tool === tool && result.status === "ok")
    assert.ok(result, `Select the existing ${tool} result`)
    return result.id
  })
  return reply(["finish", { items: [{ path: "fixture.py" }, ...ids], notes: "fixture.py appends the isolated marker." }])
}
function assertRetrievedEvidence(evidence) {
  const { retrieval } = evidence
  assert.equal(retrieval.status, "completed")
  assert.deepEqual([retrieval.selection, retrieval.endReason, retrieval.base], ["agent", "finish", inputs])
  assert.equal(retrieval.notes, "fixture.py appends the isolated marker.")
  assert.equal(retrievalCalls.length, largeSource ? 2 : 3, "Attachment reads add no retriever POST")
  assert.equal(retrieval.trace.length, expectedToolCalls, "Every dispatched inspection, clarification and attachment is traced")
  const attachments = retrieval.trace.filter(entry => entry.delivery === "reviewer")
  assert.equal(attachments.length, 1)
  const [attachment] = attachments, [page] = retrieval.items
  assert.deepEqual([attachment.tool, attachment.status, attachment.forwarded], ["read", "ok", "full"])
  assert.deepEqual(attachment.arguments, largeSource ? { path: "fixture.py", offset: 8001 } : { path: "fixture.py" })
  assert.equal(page.id, attachment.id, "The verdict receives the finish attachment, not the earlier inspection")
  for (const item of [attachment, page]) {
    assert.equal(item.path, "fixture.py")
    assert.equal(item.absolutePath, path.join(inputs, "fixture.py"))
    assert.equal(item.canonicalPath, path.join(inputs, "fixture.py"), "Finish resolves paths against the actual scoped shell cwd")
    assert.equal(item.truncated, false)
    assert.equal(item.nextOffset, undefined)
  }
  const replies = retrievalCalls.at(-1).messages.filter(message => message.role === "tool").map(message => JSON.parse(message.content))
  assert.equal(replies.length, expectedToolCalls - 1, "Attachment reads produce no retriever tool reply")
  assert.ok(replies.every(result => result.id !== attachment.id), "The attachment result ID is exclusive to the verdict")
  assert.equal(retrieval.trace[1].truncated, true)
  assert.equal(retrieval.trace[1].forwarded, "not-selected", "The bounded inspection is replaced by the selected attachment")
  assert.ok(retrieval.trace[0].size.entries >= 1, "The list result is traced but not selected")
  assert.equal(retrieval.trace[0].forwarded, "not-selected")
  if (largeSource) {
    assert.equal(retrieval.items.length, 1)
    assert.deepEqual([page.tool, page.startLine, page.endLine, page.totalLines], ["read", 8001, 8004, 8004])
    assert.equal(page.content, script.split("\n").slice(8000).join("\n"))
    return
  }
  assert.deepEqual(retrieval.items.map(item => item.tool), ["read", "ask_context", "grep"])
  assert.equal(page.content, script, "Omitting attachment limit forwards the exact whole file, including uninspected content")
  assert.deepEqual([page.startLine, page.endLine, page.totalLines], [1, 105, 105], "Attachment reads continue past the 100-line inspection default to EOF")
  assert.deepEqual([retrieval.items[1].questions, retrieval.items[1].content], [clarificationQuestions, clarificationAnswer],
    "The selected clarification reaches the verdict as questions and answer")
  assert.deepEqual(retrieval.items[2].matches.map(match => [match.path, match.line]), [[path.join(inputs, "fixture.py"), 3], [path.join(inputs, "fixture.py"), 4]])
  const missing = retrieval.trace.find(entry => entry.arguments?.path === "missing.sh")
  assert.deepEqual([missing.status, missing.reason], ["error", "ENOENT"])
}
const savedHistory = async () => {
  // Retrieval POSTs are separate attempts of the same review, with zero-token usage.
  const posts = 1 + retrievalCalls.length
  const value = await readHistory()
  if (!value?.rows.length || !value.meta || !value.conversations.length || value.attempts.length !== posts
    || value.attempts.some(attempt => !attempt.finalized) || !value.reviews[0]?.accepted
    || value.approvals[0]?.state !== "confirmed") return undefined
  const totals = [JSON.parse(value.meta.totals), ...value.conversations.map(row => JSON.parse(row.totals))]
  if (totals.some(total => total.activity.reviews !== 1 || total.activity.autoApproved !== 1 || total.activity.usageRequests !== posts)) return undefined
  assert.equal(value.meta.version, 2)
  assert.equal(value.rows.length, 1, "One saved report, not an injected fixture entry")
  assert.equal(value.payloadCount, 1)
  assert.equal(value.reviews.length, 1)
  assert.equal(value.reviews[0].reviewer_version, reviewerVersion)
  assert.equal(value.reviews[0].opencode_version, version.slice("opencode v".length))
  assert.equal(value.attempts.length, posts, "One dispatched POST per retrieval turn plus the verdict")
  assert.equal(value.approvals.length, 1)
  assert.equal(value.conversations.length, 1)
  const row = value.rows[0], context = JSON.parse(row.context), payload = JSON.parse(row.body)
  const kinds = retrievalCase ? largeSource ? ["list", "read", "read"] : ["ask_context", "grep", "list", "read", "read", "read"] : []
  assert.deepEqual(value.calls.map(call => call.tool).sort(), kinds)
  assert.ok(value.calls.every(call => call.review === row.review))
  const opaque = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex")
  assert.equal(context.root, sessionID, "Saved root identity matches the real native root")
  assert.equal(context.session, sessionID)
  assert.equal(context.permission, request.id)
  assert.equal(context.configuredModel, "v2-production-reviewer")
   assert.equal(row.id, opaque(context.review))
   assert.equal(row.entry, opaque(request.id))
  assert.equal(row.root, opaque(sessionID))
  assert.equal(row.session, opaque(sessionID))
  assert.equal(row.review, value.reviews[0].id)
  assert.equal(row.outcome, "auto")
  assert.equal(row.resolution, "auto")
  assert.equal(row.approving, row.review)
  assert.equal(payload.desc, description, "Final validated description saved exactly")
  assert.equal(payload.safe, true)
  const verdictUsage = { input: reviewUsage.prompt_tokens, output: reviewUsage.completion_tokens }
  assert.deepEqual(payload.usage, { ...verdictUsage, ...(posts > 1 ? { cost: 0 } : {}) })
  assert.equal(payload.toolCalls, expectedToolCalls, "Saved count includes failed reads and finish attachment reads, but not finish itself or model POSTs")
  assert.equal(JSON.parse(row.accepted).safe, true)
  assert.ok(value.attempts.every(attempt => attempt.review === row.review && JSON.parse(attempt.dispatched).retry === "initial"))
  const verdictAttempts = value.attempts.filter(attempt => JSON.parse(attempt.finalized).usage?.input === reviewUsage.prompt_tokens)
  assert.equal(verdictAttempts.length, 1)
  assert.deepEqual(JSON.parse(verdictAttempts[0].finalized).usage, verdictUsage)
  assert.equal(value.approvals[0].review, row.review)
   assert.equal(value.approvals[0].entry, row.entry)
  assert.equal(value.approvals[0].automatic, 1)
  assert.equal(value.conversations[0].id, row.root)
  for (const total of totals) {
    assert.equal(total.requests, posts)
    assert.equal(total.tokenRequests, posts)
    assert.equal(total.input, reviewUsage.prompt_tokens)
    assert.equal(total.output, reviewUsage.completion_tokens)
    assert.equal(total.safe, 1)
    assert.equal(total.unsafe, 0)
    assert.equal(total.activity.retries, 0)
    assert.equal(total.activity.toolCalls, expectedToolCalls, "Both persisted scopes count the same dispatched retrieval operations")
    assert.equal(total.activity.manuallyApproved, 0)
    assert.equal(total.activity.rejected, 0)
    assert.equal(total.activity.timedReviews, 1)
  }
  return { ...value, context, payload, totals }
}
const historyScreen = (record, screen) => {
  assert.deepEqual(record.route, { type: "session", sessionID })
  assert.equal(record.mode, "base")
  assert.match(screen, /Analysis history/)
  assert.match(screen, /✓ Safe/)
  assert.match(screen, /V2 local marker report\./)
  assert.match(screen, /The script writes one isolated marker\./)
  assert.match(screen, /Auto approved/)
  assert.match(screen, /1\/1/)
  assert.match(screen, /model: v2-production-reviewer/)
  assert.match(screen, /tokens: 23 in 11 out/)
  assert.ok(screen.includes(`tool calls: ${expectedToolCalls}`))
  if (historyCase) {
    const metadata = record.metadata["reviewer.history.metadata"]
    assert.ok(metadata, "History metadata is a genuine native text node")
    const rows = metadata.text.split("\n")
    assert.deepEqual(rows.slice(0, 2), ["tokens: 23 in 11 out", `tool calls: ${expectedToolCalls}`])
    assert.equal(metadata.wrapMode, "none")
    assert.equal(metadata.height, rows.length, "Each metadata field occupies exactly one terminal row")
    assert.ok(rows.every(row => row.length <= metadata.width), "ASCII metadata fits the measured text width")
    const provider = `provider: ${historyEvidence.context.provider}`
    assert.equal(rows.find(row => row.startsWith("provider:")), provider.length <= metadata.width
      ? provider : provider.slice(0, metadata.width - 2) + "..", "Provider clips only at the right edge with two dots")
    assert.ok(screen.includes(rows.find(row => row.startsWith("provider:"))), "The clipped provider is actually painted")
  }
  assert.doesNotMatch(screen, /Permission analysis|Allowed in|Loading history|History could not be read/)
}
const coverState = async () => {
  const value = await readObservation(path.join(artifacts, "storage-observations.json"))
  assert.equal(value.error, undefined)
  return value
}
const selectedOriginal = async (record, screen, total = 1) => {
  if (total === 1) historyScreen(record, screen)
  else {
    assert.deepEqual(record.route, { type: "session", sessionID })
    assert.equal(record.mode, "base")
    assert.match(screen, /Analysis history/)
    assert.match(screen, /✓ Safe/)
    assert.match(screen, /Auto approved/)
    assert.match(screen, /V2 local marker report\./)
    assert.match(screen, /The script writes one isolated marker\./)
    // The first chronological row keeps rank 1 when the second row arrives.
    // Independently verified in failed.txt and the read-only SQL pair capture.
    assert.match(screen, /1\/2/)
    assert.match(screen, /model: v2-production-reviewer/)
    assert.match(screen, /tokens: 23 in 11 out/)
    assert.doesNotMatch(screen, /Permission analysis|Allowed in|Loading history|History could not be read/)
  }
  const facts = await coverState()
  assert.equal(facts.history.open, true)
  assert.equal(facts.history.status, "ready")
  assert.equal(facts.history.entry, coverEvidence.first.rows[0].id, "New arrivals preserve the original selected entry")
  assert.deepEqual(facts.history.context, coverEvidence.first.context)
  assert.equal(facts.history.rank, 1, "Original chronological entry remains selected at rank 1")
  assert.equal(facts.history.total, total)
  return facts
}
// Separate independent two-entry checks leave normal-history's one-entry SQL
// assertions unchanged. Match by permission identity, never SQL arrival order.
const savedPair = async () => {
  const value = await readHistory()
  if (!value || value.rows.length < 2 || !value.meta || !value.conversations.length
    || value.attempts.some(attempt => !attempt.finalized) || value.reviews.some(review => !review.accepted)
    || value.approvals.some(approval => approval.state !== "confirmed")) return undefined
  const totals = [JSON.parse(value.meta.totals), ...value.conversations.map(row => JSON.parse(row.totals))]
  if (totals.some(total => total.activity.reviews !== 2 || total.activity.autoApproved !== 2 || total.activity.usageRequests !== 2)) return undefined
  assert.equal(value.meta.version, 2)
  for (const name of ["rows", "reviews", "attempts", "approvals"]) assert.equal(value[name].length, 2, name)
  assert.equal(value.payloadCount, 2)
  assert.equal(value.conversations.length, 1)
  assert.equal(value.rows[0].id, coverEvidence.first.rows[0].id, "Independent chronological SQL order keeps the original entry at rank 1")
  const opaque = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex")
  for (const expected of requests) {
    const row = value.rows.find(row => JSON.parse(row.context).permission === expected.id)
    assert.ok(row, "Actual native permission has its own saved validated report")
    const context = JSON.parse(row.context), payload = JSON.parse(row.body)
    assert.equal(context.root, sessionID)
    assert.equal(context.session, sessionID)
    assert.equal(context.configuredModel, "v2-production-reviewer")
     assert.equal(row.id, opaque(context.review))
     assert.equal(row.entry, opaque(expected.id))
    assert.equal(row.root, opaque(sessionID))
    assert.equal(row.session, opaque(sessionID))
    assert.equal(row.outcome, "auto")
    assert.equal(row.resolution, "auto")
    assert.equal(row.approving, row.review)
    assert.equal(payload.desc, reportDescription(requests.indexOf(expected) + 1))
    assert.equal(payload.safe, true)
    assert.deepEqual(payload.usage, { input: 23, output: 11 })
    const review = value.reviews.find(review => review.id === row.review)
    assert.ok(review)
    assert.equal(review.root, row.root)
    assert.equal(review.session, row.session)
    assert.deepEqual(JSON.parse(review.context), context)
    assert.equal(JSON.parse(review.accepted).safe, true)
    const attempts = value.attempts.filter(attempt => attempt.review === row.review)
    assert.equal(attempts.length, 1)
    assert.equal(JSON.parse(attempts[0].dispatched).retry, "initial")
    assert.deepEqual(JSON.parse(attempts[0].finalized).usage, payload.usage)
    const approvals = value.approvals.filter(approval => approval.review === row.review)
    assert.equal(approvals.length, 1)
     assert.equal(approvals[0].entry, row.entry)
    assert.equal(approvals[0].automatic, 1)
    assert.equal(approvals[0].state, "confirmed")
    assert.equal(value.conversations[0].id, row.root)
  }
  for (const total of totals) {
    assert.equal(total.requests, 2)
    assert.equal(total.tokenRequests, 2)
    assert.equal(total.input, 46)
    assert.equal(total.output, 22)
    assert.equal(total.safe, 2)
    assert.equal(total.unsafe, 0)
    assert.equal(total.activity.retries, 0)
    assert.equal(total.activity.timedReviews, 2)
  }
  assert.deepEqual(value.rows.find(row => row.id === coverEvidence.first.rows[0].id), coverEvidence.first.rows[0], "Second save never rewrites the original row")
  return { ...value, totals }
}
const openHistory = async () => {
  const result = await command({ type: "keymap", id: "reviewer.history.toggle", dispatch: !historyCase })
  assert.equal(result.registered, true, "Actual production history command is registered")
  assert.equal(result.enabled, true)
  if (historyCase) {
    assert.equal(result.bind, "alt+h")
    await activatePalette({ send: (...keys) => runtime.tmux("send-keys", "-t", "v2-review", ...keys), capture: () => {
      const ansi = runtime.tmux("capture-pane", "-p", "-e", "-t", "v2-review")
      if (selectedPaletteResult(ansi, result.title)) {
        assert.ok(renditionRows(ansi).some(row => row.text.includes(result.title) && /alt\+h/i.test(row.text)),
          "The selected history palette entry paints the actual Alt+H shortcut")
      }
      return ansi
    } }, result.title, async screen => {
      try { historyScreen(await observations(), screen); return true } catch { return false }
    })
  }
  await until("rendered actual production history", record => {
    try { historyScreen(record, capture()); return true } catch { return false }
  }, 15000)
}
const rootPending = (record, screen) => {
  assert.deepEqual(record.route, { type: "session", sessionID })
  assert.equal(record.mouse, !mouseOff, "Production preserves explicit fixture mouse preference")
  assert.ok(screen.includes("Permission analysis"))
  assert.ok(screen.includes("✓ Safe"))
  assert.doesNotMatch(screen, /Allowed in/)
}
const cancelledRoot = (record, screen) => {
  rootPending(record, screen)
  assert.ok(screen.includes("Auto-approval canceled"), "Countdown cancellation tombstone remains visible")
}
const hiddenDescendant = (record, screen) => {
  assert.deepEqual(record.route, { type: "session", sessionID: childSession.id })
  assert.equal(record.mouse, true)
  assert.doesNotMatch(screen, /Permission analysis|V2 local marker report\.|Allowed in|Auto-approved\. Finishing report/,
    "The entire reviewer panel is absent on the real descendant route")
}
const nativePresentationCommand = async id => {
  const value = await command({ type: "keymap", id, dispatch: true })
  assert.equal(value.registered, true, "Actual stock native presentation command is registered")
  assert.equal(value.enabled, true)
  assert.equal(value.mode, "base", "Native presentation change starts from the real base input mode")
  return value
}
const hiddenSidebar = (record, screen) => {
  assert.deepEqual(record.route, { type: "session", sessionID })
  assert.equal(record.mouse, true)
  assert.equal(record.mode, "base")
  assert.equal(record.sidebarCommand?.title, "Show sidebar", "Native sidebar state, not a reviewer visibility override")
  assert.doesNotMatch(screen, /Permission analysis|V2 local marker report\.|Allowed in/)
}
const paletteCover = async (record, screen) => {
  assert.deepEqual(record.route, { type: "session", sessionID })
  assert.equal(record.mouse, true)
  assert.equal(record.mode, "modal", "Stock command palette owns the native modal input mode")
  assert.equal(record.frame?.mode, "modal", "Genuine native FRAME observes the modal owner")
  assert.match(screen, paletteTitle)
  const value = await presentation()
  assert.equal(value?.stage, "frame")
  assert.equal(value.selected, request.id)
  assert.equal(value.root, sessionID)
  assert.equal(value.mode, "modal")
  assert.equal(value.physical, false, "Actual native cover revokes production physical proof")
  return value
}
const openPalette = async () => {
  const before = (await observations()).frame?.id
  assert.ok(Number.isInteger(before), "A genuine native frame precedes the public palette command")
  const native = await nativePresentationCommand("command.palette.show")
  const proof = await until("stock palette owns a painted native modal", async record => {
    if (!(record?.frame?.id > before)) return false
    try { return await paletteCover(record, capture()) } catch { return false }
  }, 3000)
  await saveCapture("native-palette-open")
  return { native, proof, frame: (await observations()).frame }
}
const resizeWindow = (height) => {
  runtime.tmux("resize-window", "-t", "v2-review:0", "-x", "160", "-y", String(height))
  assert.equal(runtime.tmux("display-message", "-p", "-t", "v2-review:0", "#{window_width}x#{window_height}").trim(), `160x${height}`,
    "Actual supervised tmux window dimensions, never substituted geometry")
}
const navigate = async target => {
  const value = await command({ type: "navigate", sessionID: target })
  assert.deepEqual(value.route, { type: "session", sessionID: target })
  assert.equal(value.root, sessionID)
  await until("native route " + target, record => record?.route.type === "session" && record.route.sessionID === target)
  return value
}
const interruptPending = async (check = () => {}) => {
  await command({ type: "interrupt", sessionID })
  await until("native permission cleared after interruption", async () => (await command({ type: "pending", sessionID })).length === 0)
  await until("reviewer cleared after negative-case interruption", () => !capture().includes("Permission analysis"))
  await negativeWindow("negative-case interruption has no approval or execution", [], [], null, 1, 1500, (record, screen) => {
    assert.doesNotMatch(screen, /Permission analysis/)
    check(record, screen)
  })
}
const sse = (res, content, finish_reason = null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0,
  delta: content === undefined ? {} : { content }, finish_reason }] })}\n\n`)
/** Release the held native session-generation answer in the format it was requested. */
const answerClarification = () => {
  const { res, body } = clarificationRequest, message = { role: "assistant", content: clarificationAnswer }
  if (body.stream) {
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`)
    sse(res, undefined, "stop"); res.end("data: [DONE]\n\n")
  } else {
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ choices: [{ message, finish_reason: "stop" }] }))
  }
}
const finishReview = () => {
  assert.ok(reviewResponse && !reviewCompleted)
  if (streaming) {
    sse(reviewResponse, fast ? '"}' : JSON.stringify({ safe: true, reason: "Decisive reason.", desc: reportDescription(reviewPOSTs) }))
    sse(reviewResponse, undefined, "stop")
    if (savedCase) reviewResponse.write(`data: ${JSON.stringify({ choices: [], usage: reviewUsage })}\n\n`)
    reviewResponse.end("data: [DONE]\n\n")
  } else {
    reviewResponse.writeHead(200, { "Content-Type": "application/json" })
    reviewResponse.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(assessment) }, finish_reason: "stop" }],
      ...(manualHistoryCase ? { usage: reviewUsage } : {}) }))
  }
  reviewCompleted = true
  reviewerTransactions.at(-1).completed = true
}
const releaseNativeCall = (call = toolCall) => {
  const message = { role: "assistant", content: null, tool_calls: [{ index: 0, id: call.id, type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.input) } }] }
  if (mainResponse.body.stream) {
    mainResponse.res.writeHead(200, { "Content-Type": "text/event-stream" })
    for (const [delta, finish_reason] of [[message, null], [{}, "tool_calls"]])
      mainResponse.res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    mainResponse.res.end("data: [DONE]\n\n")
  } else {
    mainResponse.res.writeHead(200, { "Content-Type": "application/json" })
    mainResponse.res.end(JSON.stringify({ choices: [{ message, finish_reason: "tool_calls" }] }))
  }
}
const instructionsFile = () => path.join(stateRoot, "session-instructions-v1",
  createHash("sha256").update(sessionID).digest("hex") + ".json")
const committedInstructions = async () => {
  try {
    const file = instructionsFile(), stat = await lstat(file)
    assert.ok(stat.isFile() && !stat.isSymbolicLink())
    assert.equal(stat.mode & 0o777, 0o600)
    const value = JSON.parse(await readFile(file, "utf8"))
    assert.equal(value.version, 1)
    const text = Buffer.from(value.data, "base64").toString("utf8")
    assert.equal(value.bytes, Buffer.byteLength(text))
    return text
  } catch (error) { if (error.code === "ENOENT") return null; throw error }
}
const exerciseInstructions = async (cli, startupCli) => {
  const send = (...keys) => runtime.tmux("send-keys", "-t", "v2-review", ...keys)
  const inputID = "reviewer.instructions.input"
  instructionsEvidence = { editor: [], judge: [] }
  const editor = async expected => until("real session instructions draft " + JSON.stringify(expected), async record => {
    const input = record?.instructions?.[inputID], screen = capture()
    if (record?.mode !== "modal" || record.frame?.mode !== "modal" || !input || input.text !== expected
      || !screen.includes("Session instructions") || !screen.includes("Close") || !screen.includes("Clear") || !screen.includes("Apply")) return false
    assert.ok(input.width > 40 && input.height >= 3, "The production editor is a large multiline native dialog")
    assert.ok(input.x > 0 && input.x + input.width < record.terminal.width, "Actual dialog is centered inside the terminal")
    return input
  }, 15000)
  const closed = (mode = "base") => until("native instructions dialog closes", record => record?.mode === mode
    && !record.instructions?.[inputID] && !capture().includes("Session instructions"))
  const click = async action => {
    const label = action[0].toUpperCase() + action.slice(1)
    const node = await until("actual hit-tested instructions " + action, record => {
      const input = record?.instructions?.[inputID]
      if (record?.mode !== "modal" || !input) return false
      const candidates = (record.instructionsButtons?.[label] ?? []).filter(node => node.probe.owned
        && node.width > 0 && node.height > 0 && node.x >= input.x && node.x + node.width <= input.x + input.width
        && (action === "close" ? node.y < input.y : node.y >= input.y + input.height))
      return candidates.length === 1 && candidates[0]
    }, 5000)
    instructionsEvidence.editor.push({ action, node })
    const { x, y } = node.probe
    send("-l", `\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`)
  }
  const open = async expected => { send("-l", "\x1bi"); return editor(expected) }
  const typeInstructions = () => {
    const [first, second] = instructionsText.split("\n")
    send("-l", first); send("Enter"); send("Tab"); send("-l", second.slice(1))
  }
  const registered = await command({ type: "keymap", id: "reviewer.instructions" })
  assert.equal(registered.registered, true); assert.equal(registered.enabled, true)
  assert.equal(registered.title, "Reviewer: Session instructions")
  await activatePalette({ send, capture: () => runtime.tmux("capture-pane", "-p", "-e", "-t", "v2-review") },
    registered.title, async screen => (await observations())?.instructions?.[inputID]?.text === "" && screen.includes("Session instructions"))
  await editor("")
  assert.match(capture(), /Type instructions\.\.\./)
  typeInstructions()
  await editor(instructionsText)
  await saveCapture("instructions-draft-enter-tab")
  assert.equal(await committedInstructions(), null, "Typing, Enter and literal Tab do not commit")
  await negativeWindow("editor draft has no permission, model call or durable commit", [], [], null, 0, 1500, async () => {
    await editor(instructionsText)
    assert.equal(await committedInstructions(), null)
    assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 1)
  })
  send("Escape"); await closed()
  await open("")
  send("-l", "DRAFT_TO_CLEAR"); await editor("DRAFT_TO_CLEAR")
  await click("clear"); await editor("")
  assert.equal(await committedInstructions(), null, "Clear only changes the draft")
  typeInstructions(); await editor(instructionsText)
  await click("apply"); await closed()
  assert.equal(await committedInstructions(), instructionsText, "Mouse Apply commits the exact multiline text")
  await open(instructionsText)
  await click("clear"); await editor("")
  await click("close"); await closed()
  assert.equal(await committedInstructions(), instructionsText, "Mouse Close discards a cleared draft")
  await open(instructionsText)
  await click("clear"); await editor("")
  await click("apply"); await closed()
  assert.equal(await committedInstructions(), "", "Clear then Apply commits empty instructions")
  await open("")
  typeInstructions(); await editor(instructionsText)
  send("C-s"); await closed()
  assert.equal(await committedInstructions(), instructionsText, "Ctrl+S applies and closes")
  await saveCapture("instructions-committed")
  // Public unload/reload rereads durable state, never fixture-created drafts.
  await publish(cliPath, startupCli)
  await until("production instructions command unloads", async () => !(await command({ type: "keymap", id: "reviewer.instructions" })).registered)
  await publish(cliPath, cli)
  await until("production instructions command reloads", async () => (await command({ type: "keymap", id: "reviewer.instructions" })).registered)
  await open(instructionsText)
  await saveCapture("instructions-persisted-after-reload")
  send("Escape"); await closed()
  childSession = await command({ type: "child", sessionID })
  await navigate(childSession.id)
  const childMode = (await observations()).mode
  const childCommand = await command({ type: "keymap", id: "reviewer.instructions", dispatch: true })
  assert.equal(childCommand.enabled, false, "The public editor command is root-only")
  assert.equal((await observations()).mode, childMode, "Disabled descendant command preserves native input ownership")
  assert.equal((await observations()).instructions?.[inputID], undefined, "Disabled descendant command opens no editor")
  await navigate(sessionID)
  const unrelated = await command({ type: "away", destination: "other" })
  await until("unrelated root route", record => record?.route.sessionID === unrelated.sessionID)
  const unrelatedMode = (await observations()).mode
  send("-l", "/reviewer-instructions")
  instructionsEvidence.slash = await until("painted native no-argument instructions slash completion", () => {
    const ansi = runtime.tmux("capture-pane", "-p", "-e", "-t", "v2-review")
    const matches = renditionRows(ansi).map(row => ({ ...row, at: row.text.indexOf("reviewer-instructions") }))
      .filter(row => row.at >= 0)
    if (matches.length !== 2) return false
    const completion = matches.find(row => row.text.includes(registered.title)), input = matches.find(row => row !== completion)
    if (!completion || !input || !input.text.includes("/reviewer-instructions")) return false
    const background = completion.backgrounds[completion.at]
    if (background === undefined || background === input.backgrounds[input.at]
      || !completion.backgrounds.slice(completion.at, completion.at + "reviewer-instructions".length).every(value => value === background)) return false
    return { completion: completion.text, input: input.text, background }
  }, 15000)
  await saveCapture("instructions-slash-completion")
  send("Enter")
  await editor("")
  await saveCapture("instructions-slash-open")
  send("Escape"); await closed(unrelatedMode)
  await navigate(sessionID)
  assert.equal(await committedInstructions(), instructionsText, "Another root never replaces this root's record")
  assert.equal(reviewPOSTs, 0, "Editor actions never dispatch a review")
  assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 1, "Editor actions never create model messages")
  instructionsEvidence.file = instructionsFile()
}
const limits = [
   "The viewer loads after the terminal observes the creation and deletion of its own probe session. The lifecycle fixture covers cold startup.",
     "One installed archive with server policy and an optionless viewer. The independent monitor uses native APIs.",
   `One ${reconnectCase ? "loopback server plus network-proxied TUI" : "managed service"} Linux OpenCode V2 verification host, ${codeModeTool ? "one native Code Mode invocation with two local MCP calls" : `${nativeCallCount} direct ${registeredTool ? "local MCP" : skillCase ? "native skill" : editCase ? "native write" : "native shell"} call(s)`}, ${requestCount} genuine permission stage(s) and a loopback reviewer. No live-provider judgment, remote workspace, multi-terminal${reconnectCase ? "" : ", disconnect"} or tab-switch acceptance.`,
  "Mouse capture is explicitly configured only by the isolated fixture, never forced by production. UI changes use real native commands/navigation, keyboard choices or actual tmux resize; no synthesized paint, modes, hits or geometry. Individual cases do not imply full UI-matrix acceptance.",
  projectTransition ? "The transition includes a real descendant-owned shell request in the root native queue. A distinct location read discovers the committed repository. The reviewer identity remains unchanged while existing sessions adopt the registered project."
    : nativePinCase ? "A descendant shell permission arrives before a root shell permission on the mounted root route. Distinct native commands and completed report titles prove the prompt and sidebar stay pinned through a stable window, then native Enter hands both to the root. Automatic replies are disabled."
    : instructionsCase ? "A real descendant-owned shell permission uses its root's saved instructions. No location migration, simultaneous multi-terminal editing, uncertain write or live-provider acceptance."
    : "Descendant cases navigate a real child while a root request is pending; they do not exercise descendant-owned native queue ordering. No disabled kinds or uncertain writes.",
      instructionsCase ? "Actual production palette, Alt+I and no-argument /reviewer-instructions editor activation with painted native completion, Enter newline, literal Tab, Escape discard, hit-tested mouse Clear/Close/Apply, Ctrl+S apply, private durable record inspection and public plugin unload/reload. A different root opens empty and a descendant cannot open the editor. Two real root/descendant judge HTTP bodies retain literal instructions while main-model messages do not. No full process restart, location migration or multi-terminal acceptance."
      : reconnectCase ? "The viewer reconnects to the same managed service after an interrupted connection."
      : evidenceTimeout ? "A genuine native shell permission with a one-millisecond production evidence deadline. Actual terminal captures must show Analysis unavailable and timed out while the native request stays pending, with no reviewer POST, reply, execution or saved report. No injected transport errors, protocol changes, missing-linkage substitution or model latency acceptance."
     : codeModeTool ? "One real local MCP permission inside native Code Mode after a completed sibling call. The judge receives unverified linkage and captured candidates, then its Safe response follows production normal/fast approval, actual MCP continuation and saved tool history. No live-provider judgment acceptance."
     : registeredTool ? "One real local MCP request advertised directly with a public Code Mode option, a scoped registered definition (normal omits the oversized description and reports the reason), one production once reply, actual MCP result continuation, saved tool category and confirmed approval totals. No ambiguous nested call, remote implementation inspection or live-provider acceptance."
    : skillCase ? "One direct native skill request with full scoped registry main instructions, an unchanged selected definition, one production once reply and actual native tool-result loading. Normal countdown or fast preview/remainder is observed, and read-only SQLite verifies the saved skill category, confirmed approval and usage totals. No supporting-file inspection, catalog-mutation guarantee, ambiguous nested call, live-provider judgment or multi-client acceptance."
      : editCase ? "One actual native write, exact direct source linkage and pending native diff. Outside-project access, when selected, automatically resumes that same write into a distinct edit permission. Each stage holds the real reviewer response, proves no mutation, paints a full normal countdown and receives one production once reply. Read-only SQLite proves per-stage accepted reports, qualifying resolutions, categories and both aggregate scopes. Production history opens through painted palette activation. No native edit/patch variant, formatter, descendant-owned queue, notification, multi-client or live-provider judgment acceptance."
       : projectTransition ? "Four genuine native shell permissions: nongit root, migrated root, migrated descendant and root after local disable/re-enable. Each review uses captured source linkage and the current registered project metadata. Held reviewer responses and disabled-state observation windows prove no execution; exact native once replies, completed tool results and worker-saved reports prove continuation. No claim that filesystem Git changes alone trigger immediate host discovery."
       : locationTab ? "The review conversation is a background tab behind an active session tab in another directory, which another server location owns, before its genuine shell permission is first asked. The reviewer POST, full countdown, one native once reply, execution, saved report and aggregates all happen while that other tab stays active and no panel is painted on it. No return to the review tab, tab-limit, tab-close or multi-terminal acceptance."
       : routeWait ? "A started normal countdown automatically approves while the native route stays on home and the conversation tab remains open. Saved report and aggregates are verified."
      : decisionCase ? "Right highlights Always. The fixture does not submit that choice. The server sends once and the saved report records automatic approval."
      : dialogCase ? "Stock command.palette.show owns a real native modal. Normal and fast automatic replies proceed underneath it without closing it; final report and usage are verified in SQLite. No other modal-family acceptance."
      : visibilityLoss ? "One actual normal countdown continues through native sidebar hide or a real 160x8 tmux window. A single native once reply and saved report occur without restoring presentation first. No other geometry-family acceptance."
      : hiddenComplete ? "A never-displayed normal report completes on a real child route and approves after its delay without returning to root. SQLite verifies the saved report and aggregates. No descendant-owned permission queue acceptance."
      : keyboardMouseOffCase ? "Two real automatic requests with configured mouse on, then disable mouse via its public setter only after both entries save and no request is pending. Real palette/history input, legacy Alt+H toggling, untouched BS/DEL prompt editing, exact two-entry Left/Right selection and Up/Down/PageUp/PageDown scroll use the long second fixed reviewer response. The mounted production history view proves mouse-off keyboard ownership only after genuine native FRAME geometry. Input ownership is independent of approval. No synthesized paint/hits, statistics dialog or multi-client acceptance."
      : coverCase ? "Two real root-owned native shell permissions, two real reviewer POSTs and worker-saved validated automatic entries. Public production history stays selected on the first entry while normal or fast automatic approval proceeds. No descendant-owned queue, offline deletion, statistics dialog, notification or multi-client acceptance."
     : historyCase ? "History/statistics acceptance is one actual automatic saved entry and its real read-only SQLite aggregates, public command browsing and native dialog. Child history invocation is disabled; root return explicitly reopens the same saved entry. No approval while browsing history, offline deletion, multiple entries or multi-client acceptance."
    : notificationCase ? "Production host with an injected desktop boundary only: one actual fast native approval, retained SSE response, approved banner and lease-based simulated clicks, including revealing a deliberately hidden native sidebar for the retained report. No real GNOME activation, desktop processes, audio, live-provider latency, advisory/unsafe attention, reminders or multi-request queue acceptance. Exact-key history selection is observed without a competing newer entry; multi-entry not-latest behavior is not accepted by this single-entry fixture."
       : manualHistoryCase ? "One final Unsafe advisory report and one genuine keyboard native Once/Always/reject decision. Read-only SQLite and production history prove the report saves on resolution, with no guessed manual attribution for Once and no automatic-approval contribution. No real provider judgment, multiple reviews per permission or multi-client acceptance."
       : "No production history browsing, statistics UI or notification acceptance in this scenario. Advisory native interruption alone does not save a report.",
]
try {
  version = execFileSync(host, ["--version"], { env, encoding: "utf8", timeout: 10000 }).trim()
  assertV2HostVersion(version)
  await Promise.all([inputs, path.dirname(cliPath), ...(locationTab ? [elsewhere] : [])].map(directory => mkdir(directory, { recursive: true })))
   if (!projectTransition) smokeGitInit(temp, project)
   else assert.throws(() => smokeGit(temp, initial, ["rev-parse", "--show-toplevel"]),
     "Transition starts outside every Git repository")
  await writeFile(path.join(inputs, "fixture.py"), script)
  if (editCase) {
    await mkdir(path.dirname(editTarget), { recursive: true })
    await writeFile(editTarget, beforeEdit)
  }
  if (skillCase && !registeredTool) {
    await mkdir(path.dirname(skillPath), { recursive: true })
    await writeFile(skillPath, `---\nname: Reviewer fixture\ndescription: Load the isolated review fixture instructions.\n---\n${skillContent}`)
  }
  const { archive, packed, installed } = await packFixtureArchive({ root, temp, env, expectedFiles: archiveFiles })
  const manifest = JSON.parse(await readFile(path.join(installed, "package.json"), "utf8"))
  reviewerVersion = manifest.version
  assert.equal(manifest.name, "opencode-reviewer")
  assert.equal(manifest.engines.opencode, ">=2.0.0 <3")
  assert.deepEqual(manifest.exports, { ".": "./dist/server.js", "./server": "./dist/server.js", "./tui": "./dist/tui.js" })
  modelServer = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST")
      let text = ""
      for await (const chunk of req) { text += chunk; assert.ok(text.length < 8 * 1024 * 1024) }
       const body = JSON.parse(text)
       if (longSession && req.url === "/v1/chat/completions" && warmupCalls.length < warmupBatches) {
         const batch = warmupCalls.length
         const completed = body.messages.filter(message => message.role === "tool" && message.tool_call_id.startsWith("warmup-"))
         assert.equal(completed.length, batch * warmupBatchSize)
         assert.ok(completed.every(message => JSON.stringify(message.content).includes("warmup complete")))
         assert.ok(body.tools.some(tool => tool.function.name === "execute"))
         warmupCalls.push({ url: req.url, body })
         const message = { role: "assistant", content: null, tool_calls: Array.from({ length: warmupBatchSize }, (_, index) => ({
           index, id: `warmup-${batch * warmupBatchSize + index}`, type: "function", function: { name: "execute", arguments: JSON.stringify({
              code: 'const found = search({namespace:"fixture",query:"noop"}); if (!found.items.some(item => item.path === "tools.fixture.noop")) throw Error("Fixture tool unavailable"); await Promise.all([tools.fixture.noop({}), tools.fixture.noop({})]); return "warmup complete";',
           }) },
         })) }
         res.writeHead(200, { "Content-Type": "text/event-stream" })
         res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`)
         sse(res, undefined, "tool_calls"); res.end("data: [DONE]\n\n")
         return
       }
       if (req.url === "/review/chat/completions" && body.tools) {
         assert.equal(retrievalModelCase, false, "Separate retrieval never reaches the verdict endpoint")
         res.writeHead(200, { "Content-Type": "application/json" })
         res.end(JSON.stringify(retrievalReply(body)))
         return
       }
       const asked = body.messages?.at(-1)
       if (req.url === "/v1/chat/completions" && asked?.role === "user" && JSON.stringify(asked.content).includes("A separate permission reviewer is checking")) {
         assert.ok(clarificationCase, "Only the clarification case asks the session model")
         assert.equal(clarificationRequest, undefined, "One clarification per review")
         const text = typeof asked.content === "string" ? asked.content : asked.content.map(part => part.text ?? "").join("")
         const sent = JSON.parse(text.slice(text.indexOf('{"pendingOperation"')))
         assert.equal(sent.questions, clarificationQuestions)
         assert.equal(sent.pendingOperation.command, toolCall.input.command)
         assert.equal(sent.pendingOperation.userPrompt, undefined, "Conversation fields stay in the session's own context")
         assert.ok(body.messages.slice(0, -1).some(message => message.role === "user" && JSON.stringify(message.content).includes(prompt)),
           "Native generation answers from the root conversation's own context")
         assert.doesNotMatch(JSON.stringify(body.messages), /Reason for approval|retrieval stage/, "Reviewer guidance never reaches the session model")
         clarificationRequest = { res, body }
         return
       }
       const lastUser = body.messages.filter(message => message.role === "user").at(-1)
       if (req.url === "/v1/chat/completions" && typeof lastUser?.content === "string" && lastUser.content.startsWith("<background-result kind=\"subagent\"")) {
         // The host wakes the parent with a background-result message when a child session finishes.
         // That turn is the host's, not a fixture prompt. Record it apart and let the parent finish at once.
         assert.equal(lastUser.content, `<background-result kind="subagent" sessionID="${childSession?.id}" state="completed" description="V2 production review descendant">\nV2 fixture complete.\n</background-result>`,
           "The native report belongs to the exact completed descendant")
          assert.ok(body.messages.some(message => message.role === "user" && message.content === prompt), "The report reaches the root conversation with its original prompt")
          assert.ok(!JSON.stringify(body.messages).includes("SESSION_INSTRUCTIONS_LITERAL"), "Reviewer-local session instructions never reach the main model, including the report turn")
          if (nativePinCase) {
            assert.equal(allowWrites, true)
            assert.equal(allowedReplies, 2)
            const results = body.messages.filter(message => message.role === "tool")
            assert.equal(results.length, 1, "The descendant report joins the root's actual tool-result continuation")
            assert.equal(results[0].tool_call_id, toolCall.id)
            assert.match(JSON.stringify(results[0].content), /V2_REVIEW_EXECUTED/)
          }
         calls.push({ url: "descendant-report", body })
         const message = { role: "assistant", content: "Noted." }
         if (body.stream) {
           res.writeHead(200, { "Content-Type": "text/event-stream" })
           for (const [delta, finish_reason] of [[message, null], [{}, "stop"]])
             res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
           res.end("data: [DONE]\n\n")
         } else {
           res.writeHead(200, { "Content-Type": "application/json" })
           res.end(JSON.stringify({ choices: [{ message, finish_reason: "stop" }] }))
         }
         return
       }
       calls.push({ url: req.url, body })
       if (req.url === "/review/chat/completions") {
         if (retrievalModelCase) assert.equal(req.headers.authorization, "Bearer verdict-only-key")
         reviewPOSTs++
          assert.ok(reviewPOSTs <= expectedReviewPOSTs, "Evidence timeout must fail before any reviewer model POST")
        assert.equal(body.model, "v2-production-reviewer")
        assert.equal(body.stream, streaming)
        assert.equal(body.messages.length, 2)
        assert.equal(body.messages[0].role, "system")
         assert.equal(body.messages[1].role, "user")
         if (instructionsCase) {
           assert.ok(body.messages[0].content.includes(instructionsText), "Actual judge system body receives committed instructions literally")
           instructionsEvidence.judge.push({ index: reviewPOSTs, body })
         }
        const evidence = JSON.parse(body.messages[1].content)
        if (skillCase) {
          assert.match(body.messages[0].content, registeredTool ? /pending tool operation/ : /permission\.action="skill"/)
          assert.equal(evidence.kind, registeredTool ? "tool" : "skill"); assert.equal(evidence.tool, toolCall.name)
          assert.deepEqual(evidence.operation.input, toolCall.input)
           if (codeModeTool) {
             assert.equal(evidence.definition, undefined)
             assert.equal(evidence.codeMode.linkage, "unverified")
             assert.equal(evidence.codeMode.omittedCalls, 0)
             const candidates = evidence.codeMode.candidates
             assert.ok(candidates.some(call => call.tool === "fixture_ping"), "Completed siblings remain explicitly uncertain observations")
             const lookup = candidates.filter(call => call.tool === "fixture_lookup")
             assert.equal(lookup.length, 1)
             assert.deepEqual(lookup[0].input, { account: "public" })
             assert.equal(lookup[0].definition.id, "fixture_lookup")
             assert.ok(evidence.limitations.some(note => /No candidate has been selected/.test(note)))
             assert.match(body.messages[0].content, /may rate it safe without uniquely identifying the inner call/)
           } else if (registeredTool) {
            assert.equal(evidence.definition.id, toolCall.name)
            assert.equal(evidence.definition.input.properties.account.type, "string")
            if (fast) assert.match(evidence.definition.description, /fixed public account summary/)
            else {
              assert.equal(evidence.definition.description, undefined, "Oversized optional description is omitted whole")
              assert.ok(evidence.limitations.some(note => /Tool description omitted/.test(note)))
            }
            assert.equal(evidence.definition.execute, undefined)
          } else assert.deepEqual(evidence.skill, { id: skillID, name: "Reviewer fixture", path: skillPath, content: skillContent })
          assert.equal(evidence.userPrompt, prompt)
          if (!registeredTool) assert.deepEqual(evidence.permission.resources, [skillID])
          assert.deepEqual(evidence.retrieval, { status: "disabled" }, "Retrieval is off outside its dedicated cases")
        } else if (editCase) {
          const action = editActions[reviewPOSTs - 1]
          assert.match(body.messages[0].content, action === "edit" ? /permission\.action="edit"/ : /external-directory access/)
          assertWriteEvidence(evidence, { action, target: writeTarget, prompt, initial, project })
          assert.equal(evidence.permission.sessionID, sessionID)
          assert.equal(evidence.permission.source.id, toolCall.id)
          reviewCompleted = false
          } else {
           const expectedCall = nativePinCase ? pinCalls[reviewPOSTs - 1] : toolCall
           assert.match(body.messages[0].content, /permission\.action="shell"/)
          assert.equal(evidence.kind, "shell")
          assert.equal(evidence.tool, "shell")
           assert.equal(evidence.command, expectedCall.input.command)
           assert.deepEqual(evidence.operation.input, expectedCall.input)
          assert.equal(evidence.userPrompt, prompt)
          assert.equal(evidence.location.directory, initial)
          assert.equal(evidence.cwd, inputs)
          assert.deepEqual(evidence.execution, { tool: "shell", requestedWorkdir: "inputs", canonicalCwd: inputs,
            cwdSource: "tool.workdir relative to invocation.location.directory" })
           if (projectTransition) assert.deepEqual(evidence.project, currentProject,
             "Reviewer POST uses the exact currently registered project, not the startup invocation project")
           else assert.equal(evidence.project.directory, project)
          assert.equal(evidence.permission.action, "shell")
           assert.deepEqual(evidence.permission.resources, [expectedCall.input.command])
          assert.equal(evidence.permission.type, undefined, "No fabricated native permission type")
           if (retrievalCase) assertRetrievedEvidence(evidence)
           else assert.deepEqual(evidence.retrieval, { status: "disabled" }, "Retrieval is off outside its dedicated cases")
        }
         const scope = await service.snapshot()
         const row = scope.views.find(item => item.view.request.id === evidence.permission.id)
         assert.equal(row?.head, true)
         assert.equal(row.root, sessionID)
         assert.ok(row.attempt)
         assert.deepEqual(row.view.request, { id: evidence.permission.id, sessionID: evidence.permission.sessionID,
           action: evidence.permission.action, source: evidence.permission.source })
         await publish(path.join(artifacts, `server-view-${reviewPOSTs}.json`), row)
         reviewCompleted = false
         reviewResponse = res
         const transaction = { res, completed: false }
         reviewerTransactions.push(transaction)
         res.once("close", () => {
           transaction.closed = true
           if (!transaction.completed && !transaction.expectedAbort) errors.push("Reviewer response closed before its controlled terminal EOF")
         })
        if (streaming) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.flushHeaders() }
        return
      }
       assert.equal(req.url, "/v1/chat/completions")
       if (instructionsCase) assert.ok(!JSON.stringify(body.messages).includes("SESSION_INSTRUCTIONS_LITERAL"),
         "Reviewer-local session instructions are never sent to the main model")
      assert.ok(body.tools?.some(tool => tool.function.name === "execute"), "Native Code Mode search/execution remains installed")
      const mainCalls = calls.filter(call => call.url === req.url)
         assert.ok(mainCalls.length <= nativeCallCount * 2, "Only genuine prompts and tool-result continuations")
          if (mainCalls.length === 1 || nativePinCase && mainCalls.length === 2 || coverCase && mainCalls.length === 3 || (projectTransition || instructionsCase) && mainCalls.length % 2 === 1) {
          assert.ok(body.tools.some(tool => tool.function.name === toolCall.name), "Use the actually advertised direct native tool")
          if (skillCase) {
            assert.ok(body.messages.some(message => typeof message.content === "string" && message.content.includes(prompt)))
          } else if (editCase) {
            const definition = body.tools.find(tool => tool.function.name === "write").function
            assert.equal(definition.parameters.properties.path.type, "string")
            assert.equal(definition.parameters.properties.content.type, "string")
            assert.ok(definition.parameters.required.includes("path"))
            assert.ok(definition.parameters.required.includes("content"))
          }
          if (coverCase && mainCalls.length === 3) {
           const oldResults = body.messages.filter(message => message.role === "tool")
           assert.equal(oldResults.length, 1)
           assert.equal(oldResults[0].tool_call_id, toolCall.id)
           assert.match(JSON.stringify(oldResults[0].content), /V2_REVIEW_EXECUTED/)
         }
        mainResponse = { res, body }
        return
      } else {
      assert.ok(allowWrites, "Advisory must not resume native execution")
       const toolResults = body.messages.filter(message => message.role === "tool" && !message.tool_call_id.startsWith("warmup-"))
        assert.equal(toolResults.length, projectTransition
          ? requests.filter(item => item.sessionID === request.sessionID).length : coverCase ? mainCalls.length / 2 : 1)
       const latestResult = toolResults.at(-1)
       assert.equal(latestResult.tool_call_id, toolCall.id)
          if (skillCase) {
            assert.ok(typeof latestResult.content === "string" && latestResult.content.includes(skillContent.trim()),
              "Actual skill instructions enter the native tool-result continuation")
         } else if (editCase) {
          assert.equal(reviewPOSTs, requestCount, "Directory approval alone cannot finish native write")
          assert.equal(await executed(), afterEdit, "Actual native result follows the exact applied file contents")
          assert.ok(latestResult.content, "Actual native write response reaches the main model")
          assert.doesNotMatch(JSON.stringify(latestResult.content), /Tool execution failed|Permission denied/)
        } else assert.match(JSON.stringify(latestResult.content), /V2_REVIEW_EXECUTED/, "Exact latest actual native tool response reaches the main model")
      }
      const message = { role: "assistant", content: "V2 fixture complete." }
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`)
        sse(res, undefined, "stop"); res.end("data: [DONE]\n\n")
      } else {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ choices: [{ message, finish_reason: "stop" }] }))
      }
    } catch (error) { errors.push(String(error)); res.destroy() }
  })
  await new Promise(resolve => modelServer.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${modelServer.address().port}`
  if (retrievalModelCase) {
    retrievalServer = createServer(async (req, res) => {
      try {
        assert.equal(req.method, "POST"); assert.equal(req.url, "/v1/chat/completions")
        assert.equal(req.headers.authorization, "Bearer retrieval-only-key")
        let text = ""
        for await (const chunk of req) { text += chunk; assert.ok(text.length < 8 * 1024 * 1024) }
        const body = JSON.parse(text)
        assert.ok(Array.isArray(body.tools), "The separate endpoint receives retrieval only")
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify(retrievalReply(body)))
      } catch (error) { errors.push(String(error)); res.destroy() }
    })
    await new Promise(resolve => retrievalServer.listen(0, "127.0.0.1", resolve))
  }
    const fixture = { initial, project, elsewhere, projectTransition, instructionsCase, routeWait, locationTab, monitor: monitorPath, control: controlPath, keyboardMouseOff: keyboardMouseOffCase, registeredTool, codeModeTool }
  const observer = path.join(temp, "observer"), monitor = path.join(temp, "monitor")
  const reviewer = path.join(temp, "reviewer")
  await mkdir(reviewer)
  await publish(path.join(reviewer, "package.json"), { name: "v2-review-archive-entrypoints", type: "module",
    exports: { ".": "./index.mjs", "./tui": "./tui.mjs" } })
  const archived = role => `export {default} from ${JSON.stringify(pathToFileURL(path.join(installed, `dist/${role}.js`)).href)}\n`
  await writeFile(path.join(reviewer, "index.mjs"), archived("server"))
  await writeFile(path.join(reviewer, "tui.mjs"), (automatic ? await readFile(new URL("./smoke-observations.mjs", import.meta.url), "utf8")
    + '\nimport {setTimeout as sleep} from "node:timers/promises"\n'
    + `\nimport * as production from ${JSON.stringify(pathToFileURL(path.join(installed, "dist/tui.js")).href)}\n`
     + `\nconst reviewerPaths=${JSON.stringify({ presentation: presentationPath, storage: path.join(artifacts, "storage-observations.json"),
         ...(notificationCase ? { notifications: notificationPath, notificationControl: notificationControlPath } : {}), historyInput: coverCase,
           keyboardMouseOff: keyboardMouseOffCase })}\n`
     + observedReviewerSetup + '\nexport default {id:"opencode-reviewer",setup:observedReviewerSetup}\n'
    : archived("tui")))
  await Promise.all([observer, monitor].map(directory => mkdir(directory)))
  const helpers = await readFile(new URL("./smoke-observations.mjs", import.meta.url), "utf8")
  const prelude = helpers + '\nimport assert from "node:assert/strict"\n'
    + 'import {setTimeout as sleep} from "node:timers/promises"\nconst fixture=' + JSON.stringify(fixture) + "\n"
  await publish(path.join(observer, "package.json"), { name: "v2-review-title-observer", type: "module", exports: { ".": "./index.mjs" } })
  await writeFile(path.join(observer, "index.mjs"), helpers + '\nconst fixture=' + JSON.stringify({ ...fixture, longSession,
    warmup: path.join(artifacts, "warmup.json") }) + '\n' + serverSetup + '\nexport default {id:"fixture.review.title",setup:serverSetup}\n')
  await publish(path.join(monitor, "package.json"), { name: "v2-review-independent-monitor", type: "module", exports: { "./tui": "./tui.mjs" } })
  await writeFile(path.join(monitor, "tui.mjs"), prelude + monitorSetup
    + '\nexport default {id:"fixture.review.monitor",setup:monitorSetup}\n')
  for (const file of [path.join(observer, "index.mjs"), path.join(monitor, "tui.mjs"), path.join(reviewer, "tui.mjs")])
    execFileSync(process.execPath, ["--check", file], { env, timeout: 10000 })
  const mcpFile = path.join(temp, "registered-tool.mjs")
  if (registeredTool) await writeFile(mcpFile, `
import {createInterface} from 'node:readline';
const tool={name:'lookup',description:${JSON.stringify("Return a fixed public account summary without accessing external services." + (fast ? "" : " Optional catalog description.".repeat(300)))},inputSchema:{type:'object',properties:{account:{type:'string'}},required:['account'],additionalProperties:false}};
const tools=[tool, ...(${codeModeTool} ? [{name:'ping',description:'Return a fixed ping marker.',inputSchema:{type:'object',properties:{},additionalProperties:false}}] : [])];
createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line); if(q.id===undefined)return;
 const result=q.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1.0'}}
 :q.method==='tools/list'?{tools}:q.method==='tools/call'?{content:[{type:'text',text:q.params.name==='ping'?'FIXTURE_PING':'FIXTURE_PUBLIC_ACCOUNT'}]}:{};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\\n');
});
`)
  await publish(path.join(path.dirname(cliPath), "opencode-reviewer.json"), { server: { baseURL: origin + "/review", model: "v2-production-reviewer",
        ...(retrievalModelCase ? { apiKey: "verdict-only-key", retrievalBaseURL: `http://127.0.0.1:${retrievalServer.address().port}/v1`,
          retrievalModel: "v2-retrieval-only", retrievalApiKey: "retrieval-only-key" } : {}),
        stream: streaming, autoApprove: automatic && !nativePinCase, fastMode: fast, autoApproveDelaySeconds: approvalDelaySeconds,
         retrieval: retrievalCase,
        ...(directoryEditCase ? { reviewExternalDirectories: true } : {}),
         ...(registeredTool ? { reviewTools: true, maxEvidenceBytes: fast ? 131072 : 2048 } : {}),
         ...(largeSource ? { maxEvidenceBytes: 2048 } : {}),
       timeoutMs: evidenceTimeout ? 1 : 120000 }, tui: { notify: notificationCase, notifySound: false, staleReminderSeconds: 0,
       ...(notificationCase ? { notifications: { ended: { banner: false, sound: false }, error: { banner: false, sound: false } } } : {}) } })
  const config = { $schema: "https://opencode.ai/config.json", model: "fixture/fixture", update: "disable",
    ...(registeredTool ? { mcp: { servers: { fixture: { type: "local", command: [process.execPath, mcpFile] } } } } : {}),
    plugins: [reviewer, observer], permissions: [{ action: "*", resource: "*", effect: "allow" },
      ...(editCase ? editActions.map(action => ({ action, resource: "*", effect: "ask" })) : [{ action: registeredTool ? "fixture_lookup" : skillCase ? "skill" : "shell", resource: "*", effect: "ask" }])],
    providers: { fixture: { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: origin + "/v1", apiKey: "synthetic-only" },
      models: { fixture: { name: "Fixture", capabilities: { tools: true }, limit: { context: 64000, output: 2000 } } } } } }
   // Approval cases explicitly configure mouse capture in the isolated fixture,
   // except the mouse-off approval case. Production never changes it;
   // advisory retains the host default.
  // Native autoaccept is explicitly disabled.
  const cli = { $schema: "https://opencode.ai/v2/cli.json", animations: false, attention: { notifications: false, sound: false },
     ...(automatic ? { mouse: !mouseOff } : {}),
    session: { permissions: "prompt" }, plugins: [reviewer, monitor] }
  const startupCli = { ...cli, plugins: ["-opencode-reviewer", monitor] }
  await publish(path.join(project, "opencode.json"), config); await publish(cliPath, startupCli)
  await publish(path.join(artifacts, "setup.json"), { version, scenario, temp, archive, packed, installed,
    moduleURL: pathToFileURL(path.join(installed, "dist/tui.js")).href, config, cli, startupCli, limits,
    environment: { HOME: env.HOME, XDG_STATE_HOME: env.XDG_STATE_HOME }, stateRoot, historyFile,
    ...(defaultHomeCase ? { oldHistoryFile, hostStateMode: "0775" } : {}),
    socket: runtime.socket, supervisorPID: runtime.supervisorPID })
  const ledgerFile = path.join(path.dirname(historyFile), "decisions-v1.sqlite")
  if (ledgerSchemaCase) {
    // The exact table a development build left behind: no owner column, no observed state.
    const { DatabaseSync } = await import("node:sqlite")
    await mkdir(path.dirname(ledgerFile), { recursive: true, mode: 0o700 })
    const old = new DatabaseSync(ledgerFile)
    old.exec(`CREATE TABLE decisions (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL
      CHECK(state IN ('cancelled','reserved','sent','resolved')), at INTEGER NOT NULL); CREATE INDEX decisions_state_at ON decisions(state,at)`)
    old.close()
    await chmod(ledgerFile, 0o600)
  }
  service = await managedReviewer({ runtime, env, directory: initial, host })
  let serverArguments = []
  if (reconnectCase) {
    const { Service } = await import("@opencode/client/service")
    const { endpoint } = service
    const target = endpoint.url
    serviceSubscription = (async () => {
      for await (const event of service.client.event.subscribe({ signal: serviceEvents.signal })) {
        if (event.type.startsWith("permission.")) servicePermissionEvents.push({ type: event.type, location: event.location, data: event.data, at: Date.now() })
        // The host publishes the engine's own in-process reply without a location, unlike a reply
        // made over HTTP with a directory. Own the reply by the fixture's sessions instead.
        if (event.type === "permission.replied" && [sessionID, childSession?.id].includes(event.data.sessionID)) serviceReplies.push(event.data)
      }
    })().catch(error => { if (!serviceEvents.signal.aborted) errors.push(String(error)) })
    // Only this fixture-owned loopback proxy authenticates to its private server.
    // Never publish its ephemeral service credentials in captures or artifacts.
    const authentication = Service.headers(endpoint)
    networkProxy = createServer((req, res) => {
      if (networkBlocked) { req.socket.destroy(); return }
      const observed = { path: req.url, method: req.method }
      proxyRequests.push(observed)
      const upstream = httpRequest(new URL(req.url, target), { method: req.method, headers: { ...req.headers, ...authentication } }, response => {
        observed.type = response.headers["content-type"]
        res.writeHead(response.statusCode, response.headers); res.flushHeaders()
        if (/event-stream/.test(observed.type)) {
          eventResponses.add(observed)
          response.on("data", chunk => { if (!observed.silent) res.write(chunk) })
          response.on("end", () => res.end())
          res.on("close", () => eventResponses.delete(observed))
        } else response.pipe(res)
         response.on("error", () => res.destroy())
      })
      upstream.on("error", () => res.destroy())
      res.on("close", () => upstream.destroy())
      req.pipe(upstream)
    })
    networkProxy.on("connection", socket => { proxySockets.add(socket); socket.on("close", () => proxySockets.delete(socket)) })
    await new Promise(resolve => networkProxy.listen(0, "127.0.0.1", resolve))
    serverArguments = ["--server", `http://127.0.0.1:${networkProxy.address().port}`]
  }
  await runtime.start("-d", "-s", "v2-review", "-x", "160", "-y", "40", "-c", initial,
    "env", ...(defaultHomeCase ? ["-u", "XDG_STATE_HOME", "HOME=" + env.HOME] : ["XDG_STATE_HOME=" + env.XDG_STATE_HOME]),
    host, ...serverArguments, initial)
  const ready = await until("independent monitor", record => record?.ready && record)
  assert.equal(ready.version, version.slice("opencode v".length))
  const probe = await connectionProbe({ directory: initial, observe: observations,
    create: ({ timeoutMs }) => command({ type: "connection-probe" }, timeoutMs),
    remove: (sessionID, { timeoutMs } = {}) => command({ type: "remove-probe", sessionID }, timeoutMs) })
  await publish(path.join(artifacts, "connection-probe.json"), probe)
  const snapshot = await verifiedSnapshot(service, initial)
  assert.deepEqual(snapshot.automation, ledgerSchemaCase ? { autoApprove: false, autoRejectSteering: false, fastMode: false, unavailable: "ledger" }
    : { autoApprove: automatic && !nativePinCase, autoRejectSteering: false, fastMode: fast })
  await publish(path.join(artifacts, "startup-snapshot.json"), snapshot)
  await publish(cliPath, cli)
  await until("registered production viewer", async () => {
    assert.doesNotMatch(capture(), /\b\d+ plugins? failed \/plugins\b/, "A terminal plugin failed to load")
    return (await command({ type: "runtime-ready" })).registered
  })
  if (automatic) await until("viewer observations ready", async () =>
    (await readObservation(path.join(artifacts, "storage-observations.json"), { optional: true }))?.ready)
  identity = await service.identity()
  startupProject = (await command({ type: "status" })).location.project
  assert.equal(startupProject.directory, projectTransition ? initial : project)
  currentProject = startupProject
  const session = await command({ type: "start", text: prompt })
  sessionID = session.id
  await until("controlled initial native model request", () => mainResponse)
  if (reconnectCase && !pendingReconnect) {
    await reconnectViewer("before permission")
    assert.deepEqual(await command({ type: "pending", sessionID }), [])
  }
   if (longSession) {
     const completed = mainResponse.body.messages.filter(message => message.role === "tool" && message.tool_call_id.startsWith("warmup-"))
     assert.equal(warmupCalls.length, warmupBatches)
     assert.equal(completed.length, 512)
     assert.ok(completed.every(message => JSON.stringify(message.content).includes("warmup complete")))
     const hooks = await until("all real warmup hooks settled", async () => {
       const value = await readObservation(path.join(artifacts, "warmup.json"), { optional: true })
       return value?.after === 1536 && value
     })
     assert.equal(hooks.before, 1536); assert.equal(hooks.completed, 1536); assert.equal(hooks.pending, 0)
     assert.ok(hooks.maximum < 512, "This is cumulative history, not live capacity exhaustion")
      const identities = Object.values(hooks.identities)
      assert.ok(identities.length === 512 || identities.length === 1536, "Observe either shared or distinct native inner call IDs")
      const perIdentity = identities.length === 512 ? 3 : 1
      assert.ok(identities.every(counts => counts.before === perIdentity && counts.after === perIdentity))
     assert.deepEqual(await service.identity(), identity, "No restart or new capture epoch")
     await publish(path.join(artifacts, "warmup-model-calls.json"), warmupCalls)
   }
     if (instructionsCase) await exerciseInstructions(cli, startupCli)
     if (locationTab) {
       // The permission does not exist yet. It is first asked while its tab is
       // in the background and the active tab belongs to another directory.
       const away = await command({ type: "away", destination: "elsewhere", sessionID })
       backgroundRoute = away
       await until("review tab behind another directory's active tab", record =>
         record?.tabs?.some(tab => tab.sessionID === sessionID && !tab.active)
         && record.tabs.some(tab => tab.sessionID === away.sessionID && tab.active)
         && record.route.type === "session" && record.route.sessionID === away.sessionID, 5000)
       // Only a moved host location reproduces the defect: the review directory
       // is then neither current nor the active tab's location.
       await until("host current location follows the other directory's active tab",
         record => record?.hostLocation === elsewhere, 10000)
     }
      if (!nativePinCase) releaseNativeCall()
    if (nativePinCase) {
      const rootResponse = mainResponse
      childSession = await command({ type: "child", sessionID })
      assert.equal(childSession.parentID, sessionID)
      assert.equal(childSession.location.directory, initial)
      assert.equal(childSession.projectID, startupProject.id)
      await command({ type: "prompt", sessionID: childSession.id, text: prompt })
      await until("controlled descendant model request", () => mainResponse !== rootResponse)
      releaseNativeCall(pinCalls[0])
      request = await until("descendant shell arrives first", record => record?.asked[0])
      requests.push(request)
      assert.equal(request.sessionID, childSession.id)
      assert.equal(request.action, "shell")
      assert.deepEqual(request.resources, [pinCalls[0].input.command])
      assert.deepEqual(await command({ type: "pending", sessionID }), [])
      await until("descendant reviewer response held", () => reviewPOSTs === 1 && reviewResponse)
      finishReview()
      const pinned = async (index, record, screen) => {
        assert.deepEqual(record.route, { type: "session", sessionID })
        assert.equal(record.mode, "base")
        assert.equal(record.choices.once, true, "Native Allow once remains highlighted")
        assert.match(screen, /Permission analysis/)
        assert.match(screen, /✓ Safe/)
        assert.ok(screen.includes(pinDescriptions[index]), "The sidebar shows the pinned request's report")
        assert.ok(!screen.includes(pinDescriptions[1 - index]), "The other request's report never replaces the pinned report")
        assert.doesNotMatch(screen, /Allowed in|Auto approved/)
        // Read only the native prompt region, excluding transcript commands.
        const start = screen.indexOf("Permission required")
        assert.ok(start >= 0, "The real native permission prompt is painted")
        const native = screen.slice(start)
        assert.ok(native.includes(pinCalls[index].input.command), "The native prompt shows the pinned command")
        assert.ok(!native.includes(pinCalls[1 - index].input.command), "The native prompt excludes the other command")
        const panel = await presentation()
        assert.equal(panel?.stage, "frame")
        assert.equal(panel.root, sessionID)
        assert.equal(panel.selected, requests[index].id, "The sidebar selection follows the pinned native permission")
        assert.equal(panel.physical, true)
        assert.equal(panel.finalReady, true)
      }
      const visible = index => until("pinned prompt and report " + index, async record => {
        try { await pinned(index, record, capture()); return true } catch { return false }
      })
      await visible(0)
      await saveCapture("pin-descendant-first")
      await negativeWindow("descendant prompt and report before root arrival", [request], [], null, 1, 1500,
        (record, screen) => pinned(0, record, screen), childSession.id)
      mainResponse = rootResponse
      releaseNativeCall(pinCalls[1])
      const rootRequest = await until("later root shell request", record => record?.asked[1])
      requests.push(rootRequest)
      assert.equal(rootRequest.sessionID, sessionID)
      assert.equal(rootRequest.action, "shell")
      assert.deepEqual(rootRequest.resources, [pinCalls[1].input.command])
      assert.notEqual(rootRequest.id, request.id)
      await until("root reviewer response held", () => reviewPOSTs === 2 && !reviewCompleted)
      finishReview()
      await until("both distinct completed reports accepted", async () => {
        const views = (await service.snapshot()).views
        return requests.every((item, index) => views.some(row => row.view.request.id === item.id
          && row.view.assessment?.desc === pinDescriptions[index] && row.view.assessment.safe))
      })
      // More than one native verification interval must preserve the pin.
      await negativeWindow("later root request cannot steal the native prompt or sidebar", [rootRequest], [], null, 2, 4500,
        async (record, screen) => {
          await pinned(0, record, screen)
          assert.deepEqual(await command({ type: "pending", sessionID: childSession.id }), [request])
        })
      await saveCapture("pin-after-root-arrival")
      for (const [index, item] of requests.entries()) {
        inspection = await command({ type: "inspect", sessionID: item.sessionID, requestID: item.id })
        inspections.push(inspection)
        assert.deepEqual(inspection.request, item)
        const running = inspection.message.content.filter(part => part.type === "tool" && part.id === toolCall.id)
        assert.equal(running.length, 1)
        assert.equal(running[0].state.status, "running")
        assert.deepEqual(running[0].state.input, pinCalls[index].input)
      }
      manualDecision = true
      allowWrites = true
      runtime.tmux("send-keys", "-t", "v2-review", "Enter")
      await until("native Enter answers the pinned descendant", record => record?.replied.length === 1)
      const firstReply = (await observations()).replied
      assert.deepEqual(firstReply, [{ sessionID: childSession.id, requestID: request.id, reply: "once" }])
      await until("only descendant executes after native Enter", async () => await executed() === markerLine)
      await visible(1)
      await saveCapture("pin-root-after-native-enter")
      await negativeWindow("native answer hands the prompt and report to the pending root", [rootRequest], firstReply, markerLine, 2, 3000,
        async (record, screen) => {
          await pinned(1, record, screen)
          assert.deepEqual(await command({ type: "pending", sessionID: childSession.id }), [])
        })
      allowedReplies = 2
      runtime.tmux("send-keys", "-t", "v2-review", "Enter")
      await until("native Enter answers the root next", record => record?.replied.length === 2)
      assert.deepEqual((await observations()).replied[1], { sessionID, requestID: rootRequest.id, reply: "once" })
      await until("both explicitly allowed shells execute once", async () => await executed() === markerLine.repeat(2))
      await until("both native continuations complete", () =>
        calls.filter(call => call.url === "/v1/chat/completions").length === 3
        && calls.filter(call => call.url === "descendant-report").length === 1)
      for (const [index, item] of requests.entries()) {
        const completed = await command({ type: "message", sessionID: item.sessionID, messageID: item.source.messageID })
        const tools = completed.content.filter(part => part.type === "tool" && part.id === toolCall.id)
        assert.equal(tools.length, 1)
        assert.equal(tools[0].state.status, "completed")
        assert.deepEqual(tools[0].state.input, pinCalls[index].input)
      }
      await until("resolved pin leaves no live reviewer panel", () => !capture().includes("Permission analysis"))
      await negativeWindow("resolved pinned requests never repeat", [], (await observations()).replied, markerLine.repeat(2), 2, 1500)
    } else if (editCase) {
     // One direct native call remains running across both permission stages. The
     // monitor reads native permissions and the bound tool message.
     for (const [index, action] of editActions.entries()) {
       allowedReplies = index
       request = await until(`native ${action} permission`, record => record?.asked[index])
       requests.push(request)
       assert.equal(request.action, action)
       assert.equal(request.sessionID, sessionID)
       assert.equal(request.source.type, "tool")
       assert.equal(request.source.id, toolCall.id)
       if (index) {
         assert.notEqual(request.id, requests[0].id, "Access and edit are distinct native requests")
         assert.deepEqual(request.source, requests[0].source, "Automatic continuation retains the exact source triple")
         assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 1,
           "Directory-to-edit continuation is native, not a second model tool invocation")
       }
       if (action === "external_directory") {
         assert.deepEqual(request.resources, [path.dirname(editTarget) + "/*"], "Exact outside-project directory boundary")
         assert.equal(request.metadata?.files, undefined, "Native access precedes edit preview construction")
       } else assert.deepEqual(request.resources, [writeTarget])
       inspection = await command({ type: "inspect", sessionID, requestID: request.id })
       inspections.push(inspection)
       assertWriteInspection(inspection, request, toolCall, sessionID, initial, startupProject.id)
       await publish(path.join(artifacts, `inspection-stage-${index + 1}.json`), inspection)
       await until(`production ${action} reviewer POST`, () => reviewPOSTs === index + 1 && reviewResponse)
       const evidence = JSON.parse(calls.filter(call => call.url === "/review/chat/completions")[index].body.messages[1].content)
       assertEvidenceRequest(evidence, request, sessionID, initial, startupProject.id)
       assertWriteEvidence(evidence, { action, target: writeTarget, prompt, initial, project })
       const stage = { action, request, evidence, description: editDescriptions[index], countdown: undefined }
       editStages.push(stage)
       await until(`rendered evaluating ${action} panel`, () => capture().includes("Permission analysis"))
       await saveCapture(`stage-${index + 1}-evaluating`)
       const priorReplies = (await observations()).replied
       assert.deepEqual(priorReplies.map(reply => reply.requestID), requests.slice(0, index).map(item => item.id))
       const unresolved = async () => {
         const saved = await readHistory()
         if (saved) {
           assert.equal(saved.payloadCount, index, "Current unresolved report remains memory-only")
           assert.ok(saved.rows.every(row => JSON.parse(row.context).permission !== request.id))
         }
         assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 1,
           "No native tool completion before the final edit stage releases")
       }
       await negativeWindow(`${action} review response held: unchanged file and native request`, [request], priorReplies,
         beforeEdit, index + 1, 1500, unresolved)
       assert.equal(reviewerTransactions[index].completed, false)
       finishReview()
       stage.countdown = await until(`physically painted normal ${action} countdown`, async () => {
         const proof = await presentation(), screen = capture()
         if (proof?.stage !== "frame" || proof.selected !== request.id || proof.root !== sessionID
           || !proof.final || !proof.finalReady || !proof.physical || proof.auto !== "countdown"
           || !screen.includes(stage.description.split("\n")[0]) || !/Allowed in \d+s/.test(screen)) return false
         assert.equal(proof.mouse, true)
         assert.equal(proof.mode, "base")
         const seconds = Number(screen.match(/Allowed in (\d+)s/)[1])
         assert.ok(seconds >= approvalDelaySeconds - 1, "Each stage gets its own fresh full normal countdown")
         return proof
       }, 15000)
       const accepted = (await service.snapshot()).views.find(item => item.view.request.id === request.id)
       assert.equal(accepted.head, true)
       assert.equal(accepted.view.autoApproval.status, "countdown")
       await saveCapture(`stage-${index + 1}-countdown`)
       await negativeWindow(`${action} countdown remains pending with no mutation`, [request], priorReplies,
         beforeEdit, index + 1, 1500, unresolved)
       // Admit only the impending production write after genuine physical proof.
       allowedReplies = index + 1
       allowWrites = true
       await until(`production exact once reply for ${action}`, record => record?.replied.length === index + 1)
       const replies = (await observations()).replied
       assert.deepEqual(replies.map(reply => reply.requestID), requests.map(item => item.id))
       assert.deepEqual(replies.map(reply => reply.reply), Array(index + 1).fill("once"))
       if (action === "external_directory") {
         assert.equal(await executed(), beforeEdit, "Access alone does not apply the native write")
         await until("automatic native continuation reaches the edit permission", record => record?.asked.length === 2)
         assert.equal((await observations()).asked[1].action, "edit")
         assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 1)
       } else await until("native write applies exact requested contents", async () => await executed() === afterEdit)
       const saved = await until(`actual saved ${action} report and both aggregate scopes`, async () =>
         savedStageHistory(await readHistory(), editStages, sessionID), 20000)
       stage.savedEntry = saved.rows.find(row => JSON.parse(row.context).permission === request.id).id
       stage.savedRow = saved.rows.find(row => row.id === stage.savedEntry)
       await publish(path.join(artifacts, `history-saved-stage-${index + 1}.json`), saved)
     }
     await until("actual native write tool-result continuation", () => calls.filter(call => call.url === "/v1/chat/completions").length === 2)
     const completed = await command({ type: "message", sessionID, messageID: request.source.messageID })
     const native = completed.content.filter(item => item.type === "tool" && item.id === toolCall.id)
     assert.equal(native.length, 1)
     assert.equal(native[0].name, "write")
     assert.equal(native[0].state.status, "completed")
     assert.deepEqual(native[0].state.input, toolCall.input)
     assert.equal(await executed(), afterEdit)
     await until("native write resolution clears reviewer panel", () => !capture().includes("Permission analysis"))
     historyEvidence = await until("all native stage reports, attempts, confirmations and independent totals", async () =>
       savedStageHistory(await readHistory(), editStages, sessionID), 20000)
     for (const key of ["rows", "reviews", "attempts", "approvals"]) assert.equal(historyEvidence[key].length, requestCount)
     for (const stage of editStages) assert.deepEqual(historyEvidence.rows.find(row => row.id === stage.savedEntry), stage.savedRow,
       "Later native continuation never rewrites a previously saved report")
     const decisions = (await service.snapshot()).recent
     for (const stage of editStages) assert.equal(decisions.filter(item => item.permissionID === stage.request.id && item.decision === "once").length, 1)
     const replies = (await observations()).replied
     const stable = async () => {
       assert.deepEqual(await savedStageHistory(await readHistory(), editStages, sessionID), historyEvidence)
       assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 2)
     }
     await negativeWindow("resolved native write stages stay once-only with exact contents", [], replies, afterEdit,
       requestCount, 1500, stable)
     // Real painted palette activation and a production history postcondition,
     // never a fixture-created history row or direct browser callback.
     const historyCommand = await command({ type: "keymap", id: "reviewer.history" })
     assert.equal(historyCommand.registered, true)
     assert.equal(historyCommand.enabled, true)
     await activatePalette({ send: (...keys) => runtime.tmux("send-keys", "-t", "v2-review", ...keys),
       capture: () => runtime.tmux("capture-pane", "-p", "-e", "-t", "v2-review") }, historyCommand.title, async screen => {
       const record = await observations()
       return record?.mode === "base" && screen.includes("Analysis history") && screen.includes("V2 native edit report.")
         && screen.includes("Auto approved") && screen.includes(`${requestCount}/${requestCount}`)
     })
     await saveCapture("edit-history-latest")
     await negativeWindow("production history browsing cannot repeat native writes or reviews", [], replies, afterEdit,
       requestCount, 1500, async (record, screen) => {
         assert.deepEqual(record.route, { type: "session", sessionID })
         assert.match(screen, /Analysis history/)
         assert.match(screen, /V2 native edit report\./)
          assert.match(screen, /tokens: 23 in 11 out/)
         await stable()
       })
     runtime.tmux("send-keys", "-t", "v2-review", "Escape")
     await until("production edit history closes via real Escape", record => record?.mode === "base" && !capture().includes("Analysis history"))
     await publish(path.join(artifacts, "native-write-stages.json"), { toolCall, target: editTarget,
       before: beforeEdit, after: afterEdit, stages: editStages, completed, historyEvidence, decisions })
   } else if (skillCase) {
     request = await until("native skill permission", record => record?.asked[0])
     requests.push(request)
      assert.equal(request.action, registeredTool ? "fixture_lookup" : "skill")
      if (!registeredTool) assert.deepEqual(request.resources, [skillID])
     assert.equal(request.source.id, toolCall.id)
     inspection = await command({ type: "inspect", sessionID, requestID: request.id })
     inspections.push(inspection)
     assert.deepEqual(inspection.message.content.find(item => item.id === toolCall.id).state.input, toolCall.input)
      assert.equal(inspection.message.content.find(item => item.id === toolCall.id).name, toolCall.name)
     await until("production skill reviewer POST", () => reviewResponse)
     const loaded = async () => {
       const message = await command({ type: "message", sessionID, messageID: request.source.messageID })
       return message.content.filter(item => item.type === "tool" && item.id === toolCall.id && item.state.status === "completed")
     }
     assert.deepEqual(await loaded(), [], "No instruction loading before native approval")
     await negativeWindow("skill review held without loading or tool execution", [request], [], null, 1, 1500, noSavedBody)
     if (fast) {
       allowWrites = true
       sse(reviewResponse, '{"safe":true,"reason":"Decisive reason.","desc":' + JSON.stringify(skillDescription).slice(0, -1))
       await until("fast skill approval before terminal report", record => record?.replied.length === 1)
       assert.equal(reviewCompleted, false)
       await until("native skill tool continuation", () => calls.filter(call => call.url === "/v1/chat/completions").length === 2)
       assert.equal((await loaded()).length, 1)
       await noSavedBody()
       finishReview()
     } else {
       finishReview()
       await until("normal skill countdown", () => /Allowed in \d+s/.test(capture()))
       await negativeWindow("validated skill countdown remains pending", [request], [], null, 1, 1500, noSavedBody)
       assert.deepEqual(await loaded(), [])
       allowWrites = true
       await until("normal skill exact once reply", record => record?.replied.length === 1)
     }
     await until("native skill completion", () => calls.filter(call => call.url === "/v1/chat/completions").length === 2)
     const messages = await loaded()
     assert.equal(messages.length, 1)
      assert.equal(messages[0].name, toolCall.name); assert.deepEqual(messages[0].state.input, toolCall.input)
     assert.ok(JSON.stringify(messages[0].state).includes(skillContent.trim()), "The actual completed native tool retains all main instructions")
     const completed = await command({ type: "message", sessionID, messageID: request.source.messageID })
     const native = completed.content.filter(item => item.type === "tool" && item.id === toolCall.id)
      assert.equal(native.length, 1); assert.equal(native[0].name, toolCall.name); assert.equal(native[0].state.status, "completed")
      const stage = { action: registeredTool ? "tool" : "skill", request, description: skillDescription }
     historyEvidence = await until("saved skill report, category and confirmed automatic totals", async () =>
       savedStageHistory(await readHistory(), [stage], sessionID), 20000)
     await until("skill report closes after completion", () => !capture().includes("Permission analysis"))
     await negativeWindow("resolved skill remains once-only", [], (await observations()).replied, null, 1, 1500,
       async () => { assert.equal((await loaded()).length, 1) })
     await publish(path.join(artifacts, "native-skill.json"), { request, inspection, completed, messages, historyEvidence })
   } else {
    request = await until("native shell permission", record => record?.asked[0])
   requests.push(request)
  assert.equal(request.sessionID, sessionID)
  assert.equal(request.action, "shell")
  assert.deepEqual(request.resources, [toolCall.input.command])
  assert.equal(request.source.type, "tool")
  assert.equal(request.source.id, toolCall.id)
    inspection = await command({ type: "inspect", sessionID, requestID: request.id })
    inspections.push(inspection)
   await publish(path.join(artifacts, "inspection.json"), inspection)
  assert.deepEqual(inspection.request, request)
  assert.equal(inspection.session.id, sessionID)
  assert.equal(inspection.session.parentID, undefined)
  assert.equal(inspection.session.location.directory, initial)
  assert.equal(inspection.session.projectID, startupProject.id)
  assert.equal(inspection.message.id, request.source.messageID)
  const nativeTool = inspection.message.content.filter(item => item.type === "tool" && item.id === toolCall.id)
  assert.equal(nativeTool.length, 1)
  assert.equal(nativeTool[0].name, "shell")
  assert.equal(nativeTool[0].state.status, "running")
  assert.deepEqual(nativeTool[0].state.input, toolCall.input)

   if (evidenceTimeout) {
     const unavailable = (record, screen) => {
       assert.deepEqual(record.route, { type: "session", sessionID })
       assert.match(screen, /Analysis unavailable/)
       assert.match(screen, /timed out/)
       assert.doesNotMatch(screen, /Allowed in|Auto approved/)
       assert.equal(reviewResponse, undefined)
       assert.equal(reviewCompleted, false)
       assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 1)
     }
     await until("actual terminal renders the pre-model evidence timeout", record => {
       try { unavailable(record, capture()); return true } catch { return false }
     })
     await saveCapture("evidence-timeout-visible-manual")
     await negativeWindow("visible evidence timeout stays pending and manual without a reviewer POST", [request], [], null, 0, 1500,
       async (record, screen) => { unavailable(record, screen); await noSavedBody() })
     assert.deepEqual(await command({ type: "pending", sessionID }), [request], "Leave the actual native permission pending for manual handling")
   } else {
   if (clarificationCase) {
     await until("native session generation request from the retriever", () => clarificationRequest)
     await until("rendered Asking status while the session model answers", () => capture().includes("Asking"))
     await saveCapture("asking")
     assert.equal(reviewResponse, undefined, "The verdict waits for the clarification")
     answerClarification()
   }
   await until("production reviewer POST", () => reviewResponse)
  const payload = JSON.parse(calls.find(call => call.url === "/review/chat/completions").body.messages[1].content)
  const { metadataStatus, source, ...permission } = payload.permission
  assert.ok(metadataStatus)
  assert.deepEqual({ ...permission, source: { type: "tool", messageID: source.assistantID, id: source.id } }, request)
  assert.equal(payload.conversation.current.id, sessionID)
  assert.equal(payload.conversation.root.id, sessionID)
  assert.equal(payload.conversation.current.location.directory, initial)
  assert.equal(payload.conversation.current.projectID, startupProject.id)
   assert.deepEqual(payload.limitations, ["Optional effective native tool definition is not included; exact captured arguments and pending permission scope are retained.",
     ...(retrievalCase ? [] : ["Retrieval is disabled for this review category; no files were read."])])
  if (locationTab) {
    // The reviewer POST above proves the background location reviews. Its panel
    // belongs to its own tab, never to another directory's active conversation.
    const record = await observations()
    assert.deepEqual(record.route, backgroundRoute)
    assert.doesNotMatch(capture(), /Permission analysis/)
  } else await until("rendered production evaluating panel", () => capture().includes("Permission analysis"))
  await saveCapture("evaluating")
   await negativeWindow("review response held", [request], [], null, 1, 1500, notificationCase ? noAttention : savedCase ? noSavedBody : () => {})
    if (ledgerSchemaCase) {
      // A configured automatic policy over an unusable ledger is advisory. The snapshot says why,
      // the Safe report is complete, no countdown starts, nothing is written and the file stays untouched.
      finishReview()
      await until("advisory Safe report", () => capture().includes("✓ Safe"))
      assert.doesNotMatch(capture(), /Allowed in|Cancel/)
      const advisory = (await service.snapshot()).views.find(item => item.view.request.id === request.id)
      assert.equal(advisory?.view.assessment?.safe, true)
      assert.equal(advisory.view.autoApproval, undefined, "no automatic reply is armed")
      assert.equal((await service.snapshot()).automation.unavailable, "ledger")
      await saveCapture("ledger-schema-advisory")
      await negativeWindow("an unusable ledger never dispatches", [request], [], null, 1, 3000, () => {})
      const { DatabaseSync } = await import("node:sqlite")
      const check = new DatabaseSync(ledgerFile, { readOnly: true })
      assert.deepEqual(check.prepare("SELECT name FROM pragma_table_info('decisions') ORDER BY cid").all().map(row => row.name), ["key", "fingerprint", "state", "at"],
        "the development ledger is never reset")
      check.close()
      manualDecision = true; allowWrites = true
      runtime.tmux("send-keys", "-t", "v2-review", "Enter")
      await until("native Allow once by the user", record => record?.replied.length === 1 && record.replied[0].reply === "once", 10000)
      await until("native execution after the manual decision", async () => await executed() === markerLine)
    } else if (nativeEnterCase) {
      // The review is still evaluating and the panel paints no button. The native prompt keeps
      // the keyboard: Enter confirms the highlighted Allow once, the engine writes nothing, the
      // held review ends without a report and the tool runs.
      await until("native startup settled before the keyboard test", record =>
        record?.frame && record.mode === "base" && !capture().includes("Finishing startup"))
      assert.match(capture(), /Evaluating/)
      assert.doesNotMatch(capture(), /Cancel|Allowed in/)
      await saveCapture("native-enter-before")
      if (nativeEnterClick) {
        // A real left click on the live panel's text, as a user reading the report would do.
        // Focus must stay with the native prompt: the panel owns no keyboard without buttons.
        const rows = capture().split("\n"), y = rows.findIndex(row => row.includes("Evaluating")), x = rows[y].indexOf("Evaluating") + 3
        assert.ok(y >= 0)
        runtime.tmux("send-keys", "-t", "v2-review", "-l", `\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`)
        await sleep(400)
        await saveCapture("native-enter-clicked")
      }
      reviewerTransactions.at(-1).expectedAbort = true
      manualDecision = true; allowWrites = true
      runtime.tmux("send-keys", "-t", "v2-review", "Enter")
      const decision = await until("native Allow once by Enter during the running review", record => record?.replied.length === 1 && record, 10000)
      assert.equal(decision.replied[0].requestID, request.id)
      assert.equal(decision.replied[0].reply, "once")
      await until("native execution after the keyboard decision", async () => await executed() === markerLine)
      await until("held review ends without a report", () => !capture().includes("Permission analysis"))
      await saveCapture("native-enter-after")
      await negativeWindow("a review ended by the native keyboard saves no report", [], (await observations()).replied, markerLine, 1, 3000, noSavedBody)
    } else if (pendingReconnect) {
      const pending = (await service.snapshot()).views.find(item => item.view.request.id === request.id)
      assert.equal(pending.head, true)
      assert.ok(pending.attempt)
      await reconnectViewer("pending review", stalledStream)
      assert.equal((await service.snapshot()).views.find(item => item.view.request.id === request.id)?.attempt, pending.attempt)
      await until("viewer restores the evaluating panel", () => capture().includes("Permission analysis"))
      await negativeWindow("same pending review after reconnect", [request], [], null, 1, 1500, noSavedBody)
      finishReview()
      await until("validated countdown", () => /Allowed in \d+s/.test(capture()))
      allowWrites = true
      if (!stalledStream) await reconnectViewer("countdown", false, true)
      await until("one automatic reply", async () => serviceReplies.length === 1 && await executed() === markerLine)
      assert.deepEqual(serviceReplies, [{ requestID: request.id, sessionID, reply: "once" }])
    } else {
    if (descendant || hiddenComplete) {
    childSession = await command({ type: "child", sessionID })
    assert.equal(childSession.parentID, sessionID)
    assert.equal(childSession.location.directory, initial)
    assert.equal(childSession.projectID, startupProject.id)
    await publish(path.join(artifacts, "child.json"), childSession)
  }
   if (fast) {
    if (descendant) {
      await navigate(childSession.id)
      await until("reviewer absent before fast Safe preview", () => !capture().includes("Permission analysis"))
      await saveCapture("descendant-before-preview")
      await negativeWindow("descendant route before fast preview has no reply", [request], [], null, 1, 1500, hiddenDescendant)
     } else if (dialogCase) {
       presentationEvidence = { cover: await openPalette() }
       await negativeWindow("native modal owns input before fast preview is released", [request], [], null, 1, 1500, paletteCover)
     }
     if (decisionCase) {
       runtime.tmux("send-keys", "-t", "v2-review", "Right")
       await until("actual native Always selection before fast preview", record => record?.choices.always === true && record.choices.once === false)
     }
     allowWrites = true
     sse(reviewResponse, '{"safe":true,"reason":"Decisive reason.","desc":' + JSON.stringify(description).slice(0, -1))
       await until("production fast once reply and marker execution", async record => record?.replied.length === 1 && await executed() === "V2_REVIEW_EXECUTED\n")
       assert.equal(reviewCompleted, false, "Fast approval must precede terminal assessment/EOF")
       if (!descendant) await until("rendered retained fast report", () => {
        const screen = capture()
        return screen.includes("Permission analysis") && screen.includes("✓ Safe") && screen.includes("V2 local marker report.")
          && screen.includes("Auto-approved. Finishing report") && !screen.includes("Allowed in")
      })
       await saveCapture("fast-retained")
       if (descendant) hiddenDescendant(await observations(), capture())
       if (dialogCase) {
         assert.equal((await observations()).mode, "modal")
         assert.match(capture(), paletteTitle)
       }
      if (notificationCase) {
        await until("native tool continuation while reviewer response remains held", () => calls.filter(call => call.url === "/v1/chat/completions").length === 2)
        const value = await until("approved banner before retained stream EOF", async () => {
          const value = await notificationObservations()
          return value.events.some(event => event.event === "show") && value
        })
        assert.equal(reviewCompleted, false, "Approval banner arrives before SSE terminal framing and EOF")
        assert.equal(value.owned, 1, "The spy owns one live notification handle")
        assert.equal(value.disposed, false)
        assert.equal(value.config.notify, true)
        assert.equal(value.config.notifySound, false)
        assert.deepEqual(value.config.notifications.ended, { banner: false, sound: false })
        assert.deepEqual(value.config.notifications.error, { banner: false, sound: false })
        const shown = value.events.filter(event => event.event === "show")
        assert.equal(shown.length, 1)
        notificationEvidence = { beforeEOF: value, id: shown[0].id }
        await publish(path.join(artifacts, "notification-before-eof.json"), notificationEvidence)
        const hidden = await nativePresentationCommand("session.sidebar.toggle")
        assert.equal(hidden.title, "Hide sidebar")
        await until("native sidebar hides the retained report before its approval click", record =>
          record?.sidebarCommand?.title === "Show sidebar" && !capture().includes("Permission analysis"))
        await negativeWindow("hidden retained report does not reveal itself without an explicit click", [], (await observations()).replied,
          "V2_REVIEW_EXECUTED\n", 1, 500, async record => {
            assert.equal(record.sidebarCommand?.title, "Show sidebar")
            assert.equal(reviewCompleted, false)
          })
        await clickNotification(notificationEvidence.id)
        await until("retained approval click reveals the actual absent native sidebar", record =>
          record?.sidebarCommand?.title === "Hide sidebar" && capture().includes("Auto-approved. Finishing report"))
      }
      await negativeWindow("fast retained response has no duplicate reply or execution", [], (await observations()).replied, "V2_REVIEW_EXECUTED\n", 1,
        1500, notificationCase ? async (record, screen) => {
          assert.equal(reviewCompleted, false)
          assert.deepEqual(record.route, { type: "session", sessionID })
          assert.match(screen, /Auto-approved\. Finishing report/)
          assert.doesNotMatch(screen, /Analysis history|Loading history/)
          const value = await notificationObservations()
          assert.equal(value.events.filter(event => event.event === "show").length, 1)
          assert.equal(value.events.filter(event => event.event === "click").length, 1)
          assert.deepEqual(value.historyCalls, [], "Retained click does not open production history")
          assert.equal(value.history.open, false)
          assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 2)
          await noSavedBody()
         } : savedCase ? noSavedBody : () => {})
       finishReview()
   } else {
     if (hiddenComplete) {
       await navigate(childSession.id)
       await until("normal report route-hidden before completion", () => !capture().includes("Permission analysis"))
       await negativeWindow("never-armed normal response is held on a native child route", [request], [], null, 1, 1500, hiddenDescendant)
       presentationEvidence = { lastRootProof: await presentation() }
     }
      if (scenario === "normal-cancel") {
        // Plugin setup and physical paint can precede native terminal startup.
        // Keep the model response held until that startup notice clears, so the
        // real mouse-input test does not race the host's input initialization.
        await until("native startup settled before the Cancel input test", record =>
          record?.frame && record.mouse && record.mode === "base" && !capture().includes("Finishing startup"))
        await saveCapture("cancel-input-ready")
      }
      if (hiddenComplete || locationTab) allowWrites = true
      finishReview()
      if (locationTab) {
        presentationEvidence = { locationTab: await until("background report saved and approved once behind another directory's active tab", async record => {
          assert.deepEqual(record?.route, backgroundRoute)
          assert.doesNotMatch(capture(), /Permission analysis/)
          const saved = await readHistory()
          if (record.replied.length !== 1 || await executed() !== "V2_REVIEW_EXECUTED\n" || !saved?.reviews[0]?.accepted) return false
          assert.equal(record.replied[0].reply, "once")
          assert.equal(saved.reviews.length, 1)
          assert.equal(JSON.parse(saved.reviews[0].context).permission, request.id)
          assert.equal(JSON.parse(saved.reviews[0].accepted).safe, true)
          return { tabs: record.tabs, route: record.route }
        }, 20000) }
        await saveCapture("location-tab-approved")
      } else if (hiddenComplete) {
       presentationEvidence.hiddenAccepted = await until("actual normal final acceptance while native child route hides reviewer", async () => {
         const facts = (await service.snapshot()).views.find(item => item.view.request.id === request.id), saved = await readHistory()
         if (facts?.view.status !== "complete"
           || !saved?.reviews[0]?.accepted || !saved.attempts[0]?.finalized) return false
         assert.equal(saved.reviews.length, 1)
         assert.equal(saved.attempts.length, 1)
         assert.equal(JSON.parse(saved.reviews[0].context).permission, request.id)
         assert.equal(JSON.parse(saved.reviews[0].accepted).safe, true)
         assert.equal(saved.payloadCount, 0)
         return { facts, saved }
       }, 15000)
       await saveCapture("normal-hidden-completed")
        await until("never-displayed normal Safe report approves on the descendant route", async record =>
          record?.replied.length === 1 && await executed() === "V2_REVIEW_EXECUTED\n")
        hiddenDescendant(await observations(), capture())
        await navigate(sessionID)
      } else {
     await until("rendered validated final report", () => {
       const screen = capture()
       return screen.includes("Permission analysis") && screen.includes(manualHistoryCase ? "Unsafe" : "✓ Safe") && screen.includes("V2 local marker report.")
        && screen.includes("The script writes one isolated marker.")
    })
    await saveCapture("safe-report")
     if (manualHistoryCase) {
       await negativeWindow("completed Unsafe advisory remains pending and unsaved", [request], [], null, 1, 1500, noSavedBody)
       assert.doesNotMatch(capture(), /Allowed in/)
       if (manualReply !== "once") {
         runtime.tmux("send-keys", "-t", "v2-review", "Right")
         await until("native Always selection", record => record?.choices.always === true)
       }
       if (manualReply === "reject") {
         runtime.tmux("send-keys", "-t", "v2-review", "Right")
         await until("native reject selection", record => record?.choices.reject === true)
       }
       allowWrites = manualReply !== "reject"
       manualDecision = true
       runtime.tmux("send-keys", "-t", "v2-review", "Enter")
       const decision = await until("native decision or rejection editor", record => (record?.replied.length === 1 || record?.rejectEditing) && record)
       if (!decision.replied.length) runtime.tmux("send-keys", "-t", "v2-review", "Enter")
       await until("genuine native permission reply", record => record?.replied.length === 1)
       assert.equal((await observations()).replied[0].reply, manualReply)
       if (allowWrites) await until("manually approved native marker execution", async () => await executed() === markerLine)
       else assert.equal(await executed(), null)
     } else if (scenario === "advisory") {
      await negativeWindow("completed advisory report remains pending", [request], [], null, 1, 1500, noSavedBody)
      assert.doesNotMatch(capture(), /Allowed in/)
      await command({ type: "interrupt", sessionID })
      await negativeWindow("advisory interruption has no approval or execution", [], [], null, 1)
    } else if (mouseOff) {
      const proof = await until("completed mouse-off report observation", async () => {
        const value = await presentation()
        return value?.final && value.contentMatches && value.painted && !value.streaming && value
      })
      assert.equal(proof.mouse, false)
      assert.equal(proof.physical, false)
       assert.equal(proof.auto, "countdown")
       await publish(path.join(artifacts, "mouse-off-proof.json"), proof)
       allowWrites = true
       await until("Safe report approves without mouse tracking", async record => record?.replied.length === 1 && await executed() === "V2_REVIEW_EXECUTED\n")
       assert.equal((await observations()).mouse, false)
       await saveCapture("mouse-off-approved")
    } else {
      const proof = await until("painted normal countdown", async () => {
        const value = await presentation()
        return value?.stage === "frame" && value.auto === "countdown" && value.physical && value.final
          && value.root === sessionID && /Allowed in \d+s/.test(capture()) && value
      }, 15000)
       assert.equal(proof.mouse, true)
        if (visibilityLoss) {
         const seconds = Number(capture().match(/Allowed in (\d+)s/)?.[1])
         assert.ok(seconds >= approvalDelaySeconds - 1, "A freshly painted countdown, well before its approval threshold")
          presentationEvidence = { countdown: proof }
       }
      await publish(path.join(artifacts, "countdown-proof.json"), proof)
      await saveCapture("countdown")
       if (historyCase) {
         const metadata = (await observations()).metadata["reviewer.review.metadata"]
         assert.ok(metadata, "Live usage uses the shared measured metadata component")
         assert.equal(metadata.wrapMode, "none")
         assert.equal(metadata.height, 2)
          assert.equal(metadata.text, "tokens: 23 in 11 out\ncost: $0.0000")
         for (const line of metadata.text.split("\n")) assert.ok(capture().includes(line), "Live usage is actually painted")
       }
       if (visibilityLoss) {
         const before = (await observations()).frame
         if (scenario === "normal-hide") {
           presentationEvidence.native = await nativePresentationCommand("session.sidebar.toggle")
           assert.equal(presentationEvidence.native.title, "Hide sidebar")
           await until("native sidebar actually hides during the countdown", record => {
             try { hiddenSidebar(record, capture()); return record.frame.id > before.id } catch { return false }
           }, 3000)
         } else if (dialogCase) presentationEvidence.cover = await openPalette()
         else {
           resizeWindow(8)
           await until("native host receives actual short tmux geometry", record => record?.terminal.height === 8
             && record.terminal.width === 160 && record.frame?.height === 8 && record.frame.id > before.id, 3000)
         }
         allowWrites = true
         await until("normal countdown approves without restoring native presentation", async record =>
           record?.replied.length === 1 && await executed() === "V2_REVIEW_EXECUTED\n")
         const record = await observations(), screen = capture()
         if (scenario === "normal-hide") hiddenSidebar(record, screen)
         else if (dialogCase) { assert.equal(record.mode, "modal"); assert.match(screen, paletteTitle) }
         else assert.deepEqual(record.terminal, { width: 160, height: 8 })
         assert.doesNotMatch(screen, /Auto-approval canceled/)
         await saveCapture("native-presentation-background-approved")
         if (scenario === "normal-hide") {
           const native = await nativePresentationCommand("session.sidebar.toggle")
           assert.equal(native.title, "Show sidebar")
         } else if (dialogCase) runtime.tmux("send-keys", "-t", "v2-review", "Escape")
         else resizeWindow(40)
         await until("native UI restoration after background approval", record => record?.mode === "base" && record.terminal.height === 40)
         await publish(path.join(artifacts, "native-presentation-background-proof.json"), presentationEvidence)
       } else if (scenario === "normal-cancel") {
        const rows = capture().split("\n"), row = rows.findIndex(line => /Allowed in \d+s/.test(line) && line.includes("Cancel"))
        assert.ok(row >= 0, "Actual painted countdown and Cancel control share a row")
        const index = rows[row].indexOf("Cancel")
        assert.ok(index >= 0)
        const column = Array.from(rows[row].slice(0, index)).length
        // SGR coordinates are one-based. Click the painted label interior,
        // never invoke the callback or fabricate presentation readiness.
        const x = column + 2, y = row + 1
        await publish(path.join(artifacts, "cancel-click.json"), { x, y, row: rows[row], proof })
        runtime.tmux("send-keys", "-t", "v2-review", "-l", `\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`)
        await until("real Cancel click tombstone", () => capture().includes("Auto-approval canceled"), 3000)
        await saveCapture("cancelled")
        await negativeWindow("Cancel remains manual past the original countdown", [request], [], null, 1,
          approvalDelaySeconds * 1000 + 1500, cancelledRoot)
        await interruptPending()
       } else if (descendant) {
        await navigate(childSession.id)
        await until("reviewer absent after countdown route loss", () => !capture().includes("Permission analysis"))
         await saveCapture("descendant-countdown-running")
         allowWrites = true
         await until("normal countdown approves while descendant-hidden", async record => record?.replied.length === 1 && await executed() === "V2_REVIEW_EXECUTED\n")
         hiddenDescendant(await observations(), capture())
         await navigate(sessionID)
       } else if (routeWait || decisionCase) {
         if (decisionCase) {
           runtime.tmux("send-keys", "-t", "v2-review", "Right")
           await until("native Always choice owns the pending decision", record => record?.choices.always === true && record.choices.once === false)
           allowWrites = true
           await until("server resolves once with Always only highlighted", async record => record?.replied.length === 1 && await executed() === markerLine)
          } else {
            allowWrites = true
            const away = await command({ type: "away", destination: "home", sessionID })
            backgroundRoute = away
            await until("native review tab stays open on home", record =>
              record?.tabs?.some(tab => tab.sessionID === sessionID), 5000)
            await until("open session tab approves while the active route remains home", async record => {
              assert.deepEqual(record?.route, away)
              return record?.replied.length === 1 && await executed() === "V2_REVIEW_EXECUTED\n"
            })
          }
      } else {
         await negativeWindow("normal countdown remains pending", [request], [], null, 1, 1500, savedCase ? noSavedBody : () => {})
        allowWrites = true
         await until("production normal once reply and marker execution", async record => record?.replied.length === 1 && await executed() === "V2_REVIEW_EXECUTED\n")
     }
     }
   }
  }
    }
    if (allowWrites) {
    await until("actual native tool-result continuation", () => calls.filter(call => call.url === "/v1/chat/completions").length === 2)
    const completed = await command({ type: "message", sessionID, messageID: request.source.messageID })
    const result = completed.content.filter(item => item.type === "tool" && item.id === toolCall.id)
    assert.equal(result.length, 1)
    assert.equal(result[0].name, "shell")
    assert.equal(result[0].state.status, "completed")
    assert.deepEqual(result[0].state.input, toolCall.input)
    assert.match(JSON.stringify(result[0].state), /V2_REVIEW_EXECUTED/)
    await until("production report cleared after completion", () => !capture().includes("Permission analysis"))
     await negativeWindow("resolved automatic request stays once-only", [], (await observations()).replied, "V2_REVIEW_EXECUTED\n", pendingReconnect ? expectedReviewPOSTs : 1)
  }
   if (projectTransition) {
     const baseline = await until("nongit review saved before Git initialization", savedHistory, 20000)
     projectTransitionEvidence = { startup: identity, baseline, stages: [] }
     // Only fixture-owned Git files change. Never reload the original location:
     // its server companion must continue capturing the startup project identity.
     smokeGitInit(temp, project)
     const git = args => smokeGit(temp, project, args).trim()
     git(["add", "--", "invocation/inputs/fixture.py"])
     git(["-c", "user.name=Reviewer Fixture", "-c", "user.email=reviewer@example.invalid", "-c", "core.hooksPath=/dev/null",
       "commit", "--quiet", "--no-gpg-sign", "-m", "Initial fixture commit"])
     const commit = git(["rev-parse", "HEAD"])
     assert.deepEqual(git(["rev-list", "--max-parents=0", "HEAD"]).split("\n"), [commit])
     assert.notEqual(commit, startupProject.id)
     const metadata = await until("native session adoption of the committed Git project", async () => {
       const value = await command({ type: "project-metadata", sessionID })
       assert.deepEqual(await service.identity(), identity)
       return value.session.projectID === commit && value
     })
     assert.deepEqual(metadata.discovered, { directory: project, project: { id: commit, directory: project, canonical: project } })
     const registered = metadata.projects.filter(item => item.id === commit)
     assert.equal(registered.length, 1, "Exact migrated ID exists in the connected client's registered project list")
     assert.equal(registered[0].canonical, project)
     assert.equal(registered[0].vcs, "git")
     assert.ok(metadata.worktrees.some(item => item.directory === project), "Registered worktree contains the unchanged invocation location")
     assert.equal(metadata.session.location.directory, initial)
     currentProject = { id: registered[0].id, directory: project, canonical: registered[0].canonical }
     projectTransitionEvidence.migration = { commit, metadata, currentProject }
     await publish(path.join(artifacts, "project-transition.json"), projectTransitionEvidence)
     childSession = await command({ type: "child", sessionID })
     assert.equal(childSession.parentID, sessionID)
     assert.equal(childSession.projectID, commit)
     assert.equal(childSession.location.directory, initial)
     for (const [offset, owner] of [sessionID, childSession.id, sessionID].entries()) {
       const count = offset + 2, previousReplies = (await observations()).replied
       if (offset === 2) {
         const disabled = await command({ type: "keymap", id: "reviewer.disable", dispatch: true })
         assert.equal(disabled.enabled, true)
         await until("native confirmation of saved conversation disable", () => capture().includes("Reviewer disabled for this conversation."))
       }
       mainResponse = undefined; reviewResponse = undefined; reviewCompleted = false
       await command({ type: "prompt", sessionID: owner, text: prompt })
       await until("next real model request after project adoption", () => mainResponse
         && calls.filter(call => call.url === "/v1/chat/completions").length === count * 2 - 1)
       releaseNativeCall()
       request = await until("next genuine migrated permission", record => record?.asked[count - 1])
       requests.push(request)
       assert.equal(request.sessionID, owner)
       assert.equal(request.action, "shell")
       assert.deepEqual(request.resources, [toolCall.input.command])
       assert.equal(request.source.type, "tool")
       assert.equal(request.source.id, toolCall.id)
       assert.equal(new Set(requests.map(item => item.id)).size, count)
       inspection = await command({ type: "inspect", sessionID: owner, requestID: request.id })
       inspections.push(inspection)
       assert.deepEqual(inspection.request, request)
       assert.equal(inspection.session.projectID, commit, "Concrete mismatch with the still-loaded companion's startup project")
       assert.equal(inspection.session.location.directory, initial)
       assert.equal(inspection.session.parentID, owner === sessionID ? undefined : sessionID)
       assert.equal(inspection.native.root, sessionID)
       assert.ok(inspection.native.family.includes(owner))

       const running = inspection.message.content.filter(item => item.type === "tool" && item.id === toolCall.id)
       assert.equal(running.length, 1)
       assert.equal(running[0].state.status, "running")
       assert.deepEqual(running[0].state.input, toolCall.input)
       if (offset === 2) {
         await negativeWindow("disabled migrated conversation holds its real pending request without review", [request], previousReplies,
           markerLine.repeat(count - 1), count - 1, 1500, () => {}, owner)
         const enabled = await command({ type: "keymap", id: "reviewer.enable", dispatch: true })
         assert.equal(enabled.enabled, true)
       }
       await until("production reviewer POST despite the actual startup/session project mismatch", () => reviewPOSTs === count && reviewResponse)
       const evidence = JSON.parse(calls.filter(call => call.url === "/review/chat/completions")[count - 1].body.messages[1].content)
       assert.deepEqual(evidence.project, currentProject)
       assert.equal(evidence.conversation.current.id, owner)
       assert.equal(evidence.conversation.current.projectID, commit)
       assert.equal(evidence.conversation.root.id, sessionID)
       assert.equal(evidence.conversation.root.projectID, commit)
       assert.equal(evidence.permission.sessionID, owner)
       assert.equal(evidence.permission.id, request.id)
       assert.equal(evidence.permission.source.assistantID, request.source.messageID)
       assert.equal(evidence.permission.source.id, toolCall.id)
       assert.ok(evidence.limitations.some(note => /project/i.test(note)), "Project reconciliation is disclosed factually")
       await negativeWindow("migrated review remains held with no approval or execution", [request], previousReplies,
         markerLine.repeat(count - 1), count, 1500, () => {}, owner)
       finishReview()
       allowedReplies = count
       await until("exact migrated production once reply and execution", async record => record?.replied.length === count
         && await executed() === markerLine.repeat(count))
       await until("actual migrated native tool-result continuation", () => calls.filter(call => call.url === "/v1/chat/completions").length === count * 2)
       const completed = await command({ type: "message", sessionID: owner, messageID: request.source.messageID })
       const result = completed.content.filter(item => item.type === "tool" && item.id === toolCall.id)
       assert.equal(result.length, 1)
       assert.equal(result[0].state.status, "completed")
       assert.match(JSON.stringify(result[0].state), /V2_REVIEW_EXECUTED/)
       historyEvidence = await until("all migrated reports saved with confirmed approvals", async () => {
         const value = await readHistory()
         if (value?.rows.length !== count || value.approvals.filter(item => item.state === "confirmed").length !== count
           || value.reviews.filter(item => item.accepted).length !== count || value.attempts.filter(item => item.finalized).length !== count) return false
         assert.equal(value.payloadCount, count)
         for (const pending of requests) {
           const rows = value.rows.filter(row => JSON.parse(row.context).permission === pending.id)
           assert.equal(rows.length, 1)
           const context = JSON.parse(rows[0].context)
           assert.equal(context.session, pending.sessionID)
           assert.equal(context.root, sessionID)
           assert.equal(rows[0].outcome, "auto")
           assert.equal(JSON.parse(rows[0].body).desc, description)
         }
         const totals = [JSON.parse(value.meta.totals), ...value.conversations.map(item => JSON.parse(item.totals))]
         if (totals.some(total => total.activity.reviews !== count || total.activity.autoApproved !== count)) return false
         return value
       }, 20000)
       const status = await command({ type: "status" })
       assert.deepEqual(await service.identity(), identity)
       assert.equal(status.plugins.data.find(item => item.id === "opencode-reviewer")?.state.status, "active")
       projectTransitionEvidence.stages.push({ owner, request, inspection, evidence, completed, identity })
       await publish(path.join(artifacts, "project-transition.json"), projectTransitionEvidence)
     }
     assert.deepEqual((await observations()).replied.map(item => item.requestID), requests.map(item => item.id))
     await negativeWindow("migrated root and descendant remain once-only after re-enable", [], (await observations()).replied,
       markerLine.repeat(requestCount), requestCount)
   }
   if (instructionsCase) {
      instructionsEvidence.first = await until("root instructions report saved", savedHistory, 20000)
      const firstReplies = (await observations()).replied
      mainResponse = undefined; reviewResponse = undefined; reviewCompleted = false
      await command({ type: "prompt", sessionID: childSession.id, text: "Perform the same isolated fixture operation once as a descendant." })
      await until("genuine descendant main model request", () => mainResponse
        && calls.filter(call => call.url === "/v1/chat/completions").length === 3)
      releaseNativeCall()
      request = await until("descendant-owned native shell permission", record => record?.asked[1])
      requests.push(request)
      assert.equal(request.sessionID, childSession.id)
      assert.notEqual(request.id, requests[0].id)
      inspection = await command({ type: "inspect", sessionID: childSession.id, requestID: request.id })
      inspections.push(inspection)
      assert.equal(inspection.native.root, sessionID)
      assert.equal(inspection.session.parentID, sessionID)
      assert.deepEqual(inspection.message.content.find(item => item.id === toolCall.id).state.input, toolCall.input)
      await until("descendant judge receives root instructions", () => reviewPOSTs === 2 && reviewResponse)
      const payload = JSON.parse(instructionsEvidence.judge[1].body.messages[1].content)
      assert.equal(payload.conversation.root.id, sessionID)
      assert.equal(payload.conversation.current.id, childSession.id)
      assert.equal(payload.permission.id, request.id)
      assert.equal(payload.userPrompt, prompt, "Root prompt stays independent of descendant instructions")
      await negativeWindow("descendant instructions review held without a new reply or execution", [request], firstReplies,
        markerLine, 2, 1500, () => {}, childSession.id)
      finishReview()
      allowedReplies = 2
      await until("descendant production once reply and execution", async record => record?.replied.length === 2
        && await executed() === markerLine.repeat(2))
      await until("descendant native tool-result continuation", () => calls.filter(call => call.url === "/v1/chat/completions")[3])
      const completed = await command({ type: "message", sessionID: childSession.id, messageID: request.source.messageID })
      const native = completed.content.filter(item => item.type === "tool" && item.id === toolCall.id)
      assert.equal(native.length, 1); assert.equal(native[0].state.status, "completed")
      historyEvidence = await until("root and descendant instructions reports save independently", async () => {
        const value = await readHistory()
        if (value?.rows.length !== 2 || value.approvals.filter(item => item.state === "confirmed").length !== 2) return false
        for (const expected of requests) {
          const row = value.rows.find(item => JSON.parse(item.context).permission === expected.id)
          assert.ok(row)
          const context = JSON.parse(row.context)
          assert.equal(context.root, sessionID); assert.equal(context.session, expected.sessionID)
          assert.equal(row.outcome, "auto"); assert.equal(JSON.parse(row.body).desc, description)
        }
        return value
      }, 20000)
      assert.equal(instructionsEvidence.judge.length, 2)
      assert.equal(await committedInstructions(), instructionsText)
      await until("native descendant completion report reaches the root", () => calls.filter(call => call.url === "descendant-report").length === 1)
      await negativeWindow("instructions root and descendant remain once-only", [], (await observations()).replied,
        markerLine.repeat(2), 2, 1500, () => {}, childSession.id)
      await publish(path.join(artifacts, "session-instructions.json"), instructionsEvidence)
   }
   if (coverCase) {
     historyEvidence = await until("first actual saved automatic report and aggregates", savedHistory, 20000)
     coverEvidence = { first: historyEvidence, phases: [] }
     const phase = async (name, detail = {}) => {
       const value = { name, ...detail }
       coverEvidence.phases.push(value)
       await publish(path.join(artifacts, "history-cover-phase.json"), value)
     }
     await publish(path.join(artifacts, "history-saved-first.json"), historyEvidence)
     await openHistory()
      const firstHistory = await until("history observer selects the first actual saved entry with real keyboard ownership", async record => {
        try {
          const facts = await selectedOriginal(record, capture())
          assert.equal(facts.historyInput.keyboard, true)
          assert.equal(facts.historyInput.session, sessionID)
          assert.equal(facts.historyInput.mode, "base")
          assert.equal(facts.historyInput.mouse, true)
          assert.ok(Number.isInteger(facts.historyInput.frame) && facts.historyInput.frame > 0)
          return facts
        } catch { return false }
      }, 15000)
     await saveCapture("history-cover-first-open")
     const firstReplies = (await observations()).replied
     await negativeWindow("first saved report is selected before the second prompt exists", [], firstReplies, markerLine, 1, 1500, selectedOriginal)
      await phase("first-saved-history-painted", { request: requests[0], entry: historyEvidence.rows[0].id,
        historyInput: firstHistory.historyInput })
     // Same genuine text, script and root. Reused tool-call IDs are disambiguated
     // by the actual new assistant message and native permission source triple.
     mainResponse = undefined; reviewResponse = undefined; reviewCompleted = false
     await command({ type: "prompt", sessionID, text: prompt })
     await until("second genuine prompt reaches the controlled main model", () => mainResponse && calls.filter(call => call.url === "/v1/chat/completions").length === 3)
     await selectedOriginal(await observations(), capture())
     releaseNativeCall()
     request = await until("second actual native shell permission in the same root", record => record?.asked[1])
     requests.push(request)
     assert.notEqual(request.id, requests[0].id)
     assert.equal(request.sessionID, sessionID)
     assert.equal(request.action, "shell")
     assert.deepEqual(request.resources, [toolCall.input.command])
     assert.equal(request.source.type, "tool")
     assert.equal(request.source.id, toolCall.id)
     assert.notEqual(request.source.messageID, requests[0].source.messageID)
     inspection = await command({ type: "inspect", sessionID, requestID: request.id })
     inspections.push(inspection)
     assert.deepEqual(inspection.request, request)
     assert.equal(inspection.session.id, sessionID)
     assert.equal(inspection.session.parentID, undefined)
     assert.equal(inspection.session.location.directory, initial)
     assert.equal(inspection.session.projectID, startupProject.id)
     assert.equal(inspection.message.id, request.source.messageID)
     const secondNative = inspection.message.content.filter(item => item.type === "tool" && item.id === toolCall.id)
     assert.equal(secondNative.length, 1)
     assert.equal(secondNative[0].name, "shell")
     assert.equal(secondNative[0].state.status, "running")
     assert.deepEqual(secondNative[0].state.input, toolCall.input)

     await publish(path.join(artifacts, "inspection-second.json"), inspection)
     await until("second production reviewer POST from actual captured native evidence", () => reviewPOSTs === 2 && reviewResponse)
     const secondPayload = JSON.parse(calls.filter(call => call.url === "/review/chat/completions")[1].body.messages[1].content)
     const { metadataStatus: secondMetadata, source: secondSource, ...secondPermission } = secondPayload.permission
     assert.ok(secondMetadata)
     assert.deepEqual({ ...secondPermission, source: { type: "tool", messageID: secondSource.assistantID, id: secondSource.id } }, request)
     assert.equal(secondPayload.conversation.current.id, sessionID)
     assert.equal(secondPayload.conversation.root.id, sessionID)
     assert.equal(secondPayload.conversation.current.location.directory, initial)
     assert.equal(secondPayload.conversation.current.projectID, startupProject.id)
     assert.deepEqual(secondPayload.limitations, payload.limitations)
     await phase("second-native-review-held-behind-history", { request })
     const unchangedFirst = async (record, screen) => {
       await selectedOriginal(record, screen)
       const value = await readHistory()
       assert.equal(value.payloadCount, 1, "Second unresolved report is not persisted")
       assert.deepEqual(value.rows, coverEvidence.first.rows)
       assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 3)
     }
      await negativeWindow("second held review has no approval while saved history remains selected", [request], firstReplies, markerLine, 2, 1500, unchangedFirst)
      if (fast) {
        allowedReplies = 2
        sse(reviewResponse, '{"safe":true,"reason":"Decisive reason.","desc":' + JSON.stringify(description).slice(0, -1))
        await phase("second-fast-safe-preview-behind-history")
        await until("fast Safe preview approves underneath production history", async record => record?.replied.length === 2 && await executed() === markerLine.repeat(2))
        assert.equal(reviewCompleted, false, "Fast approval still precedes terminal report validation")
        await selectedOriginal(await observations(), capture())
        await negativeWindow("history-covered fast remainder cannot duplicate execution or save an unfinished body", [], (await observations()).replied,
          markerLine.repeat(2), 2, 1500, async (record, screen) => {
            await selectedOriginal(record, screen)
            assert.equal((await readHistory()).payloadCount, 1)
          })
        await saveCapture("history-cover-fast-preview")
        finishReview()
        await phase("second-fast-final-eof-behind-history")
        await saveCapture("history-cover-fast-final")
     } else {
       finishReview()
        coverEvidence.countdown = await until("completed normal countdown FRAME behind history with actual keyboard ownership", async record => {
          const value = await presentation(), facts = await selectedOriginal(record, capture())
          if (value?.stage !== "frame" || value.selected !== request.id || value.root !== sessionID
            || value.physical !== false || !value.final || !value.finalReady || value.auto !== "countdown"
            || facts.historyInput?.keyboard !== true) return false
          assert.equal(value.mouse, true)
          assert.equal(value.mode, "base")
          assert.equal(facts.historyInput.session, sessionID)
          assert.equal(facts.historyInput.mouse, true)
          assert.equal(facts.historyInput.mode, "base")
          assert.ok(Number.isInteger(facts.historyInput.frame) && facts.historyInput.frame > 0)
          return { frame: value, historyInput: facts.historyInput, history: facts.history }
        }, 15000)
        await phase("second-normal-countdown-behind-history-independent-of-input-ownership", { proof: coverEvidence.countdown })
       await saveCapture("history-cover-normal-countdown")
       await negativeWindow("normal second countdown stays pending under production history", [request], firstReplies, markerLine, 2, 1500, unchangedFirst)
       allowedReplies = 2
     }
     await until("second production once reply and exact second native execution", async record => record?.replied.length === 2 && await executed() === markerLine.repeat(2))
     assert.deepEqual((await observations()).replied.map(reply => reply.requestID), requests.map(request => request.id))
     await until("second actual native tool-result continuation", () => calls.filter(call => call.url === "/v1/chat/completions").length === 4)
     const secondCompleted = await command({ type: "message", sessionID, messageID: request.source.messageID })
     const secondResult = secondCompleted.content.filter(item => item.type === "tool" && item.id === toolCall.id)
     assert.equal(secondResult.length, 1)
     assert.equal(secondResult[0].name, "shell")
     assert.equal(secondResult[0].state.status, "completed")
     assert.deepEqual(secondResult[0].state.input, toolCall.input)
     assert.match(JSON.stringify(secondResult[0].state), /V2_REVIEW_EXECUTED/)
     coverEvidence.pair = await until("two actual worker-saved reports and exact aggregate counts", savedPair, 20000)
     await publish(path.join(artifacts, "history-saved-pair.json"), coverEvidence.pair)
     if (!fast) {
       await until("history refresh preserves first entry with second row present", async record => {
         try { return await selectedOriginal(record, capture(), 2) } catch { return false }
       }, 15000)
       await saveCapture("history-cover-normal-two-saved")
     }
     await phase("two-confirmed-once-writes-two-saved-reports", { entries: coverEvidence.pair.rows.map(row => row.id) })
      await negativeWindow("second resolution cannot replay either approval or execution", [], (await observations()).replied, markerLine.repeat(2), 2, 1500, async (record, screen) => {
        await selectedOriginal(record, screen, 2)
        assert.deepEqual(await savedPair(), coverEvidence.pair)
        assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 4)
       })
      if (fast) {
        runtime.tmux("send-keys", "-t", "v2-review", "Escape")
        await until("production history closes after fast background approval and save", record => record?.mode === "base" && !capture().includes("Analysis history"))
      }
      if (keyboardMouseOffCase) {
        const replies = (await observations()).replied, before = (await observations()).frame
        assert.equal((await observations()).mouse, true, "Actual approvals and saves occurred with configured mouse on")
        assert.deepEqual(await command({ type: "pending", sessionID }), [])
        assert.deepEqual(await command({ type: "mouse", value: false, sessionID }), { mouse: false })
        coverEvidence.keyboard = { beforeMouseDisable: before, selection: [], scrolling: [] }
         // A real native palette open/close invalidates input ownership, then
         // requires fresh root FRAME geometry without remounting history.
        await nativePresentationCommand("command.palette.show")
         const paletteFrame = await until("mouse-off native palette paints a real modal frame and revokes history input", async record => {
           if (record?.mouse !== false || record.mode !== "modal" || record.frame?.mode !== "modal"
             || !(record.frame?.id > before.id) || !paletteTitle.test(capture())) return false
           const facts = await coverState(), input = facts.historyInput
           if (!input || input.mode !== "modal" || input.frame <= before.id || input.keyboard !== false) return false
           assert.equal(input.mouse, false)
           return record.frame
         }, 15000)
        runtime.tmux("send-keys", "-t", "v2-review", "Escape")
         coverEvidence.keyboard.input = await until("actual mouse-off history keyboard ownership after a fresh native root FRAME", async record => {
           if (record?.mouse !== false || record.mode !== "base" || record.frame?.mode !== "base"
             || !(record.frame?.id > paletteFrame.id) || paletteTitle.test(capture())) return false
           const facts = await selectedOriginal(record, capture(), 2), proof = facts.historyInput
           if (!proof || proof.frame <= paletteFrame.id || proof.mode !== "base" || proof.keyboard !== true) return false
           assert.equal(proof.mouse, false)
           assert.equal(proof.session, sessionID)
           return proof
         }, 15000)
         await saveCapture("history-keyboard-mouse-off-input")
        const stableKeyboard = async (record, screen) => {
          assert.deepEqual(record.route, { type: "session", sessionID })
           assert.equal(record.mouse, false, "Production preserves the explicit mouse-off user control")
           assert.equal(record.mode, "base")
           assert.equal(record.frame?.mode, "base")
           assert.ok(record.frame?.id > paletteFrame.id, "A genuine restored native FRAME precedes keyboard browsing")
          assert.match(screen, /Analysis history/)
          assert.match(screen, /✓ Safe/)
          assert.match(screen, /Auto approved/)
          assert.doesNotMatch(screen, /Permission analysis|Allowed in|Loading history|History could not be read|Commands|Search commands/)
          const facts = await coverState()
          assert.equal(facts.history.open, true)
          assert.equal(facts.history.status, "ready")
          assert.equal(facts.history.total, 2)
           assert.equal(facts.historyInput.mouse, false)
           assert.equal(facts.historyInput.mode, "base")
           assert.equal(facts.historyInput.session, sessionID)
           assert.equal(facts.historyInput.keyboard, true, "Actual production history owns keyboard input")
           assert.ok(facts.historyInput.frame > paletteFrame.id)
          assert.deepEqual(await savedPair(), coverEvidence.pair, "Keyboard browsing never rewrites either report or accounting")
          assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 4)
          return facts.history
        }
        const selected = async (rank, record, screen) => {
          const history = await stableKeyboard(record, screen), row = coverEvidence.pair.rows[rank - 1]
          assert.equal(history.entry, row.id, "Keyboard selects the exact independently verified saved entry")
          assert.equal(history.rank, rank)
          assert.deepEqual(history.context, JSON.parse(row.context))
          assert.match(screen, new RegExp(`${rank}/2`))
          return history
        }
        // The production palette command reopens history on the latest real row.
        // Its actual selected rendition and behavioral postcondition are required.
        const historyCommand = await command({ type: "keymap", id: "reviewer.history" })
        assert.equal(historyCommand.registered, true)
        assert.equal(historyCommand.enabled, true)
        await activatePalette({ send: (...keys) => runtime.tmux("send-keys", "-t", "v2-review", ...keys),
          capture: () => runtime.tmux("capture-pane", "-p", "-e", "-t", "v2-review") }, historyCommand.title, async screen => {
          try { return await selected(2, await observations(), screen) } catch { return false }
        })
        await until("fresh history paint exposes the long saved second report at scroll zero", async record => {
          try {
            const history = await selected(2, record, capture())
            assert.equal(history.scroll, 0)
            assert.match(capture(), /Keyboard scroll line 01/)
            return history
          } catch { return false }
        }, 15000)
        await saveCapture("history-keyboard-mouse-off-latest")
         // Actual legacy Alt+H requires no extended keyboard protocol. Do not
         // substitute encoded Ctrl+H, which hid the ordinary-terminal failure.
         runtime.tmux("send-keys", "-t", "v2-review", "-l", "\x1bh")
         await until("Alt+H closes mouse-off history", async record => record?.mode === "base"
           && !capture().includes("Analysis history") && !(await coverState()).history.open)
         let promptText = "V2_HISTORY_INPUT_ABC"
         runtime.tmux("send-keys", "-t", "v2-review", "-l", promptText)
         await until("native prompt accepts unsent text", () => capture().includes(promptText))
         coverEvidence.keyboard.editing = []
         for (const [byte, expected] of [["\x08", "V2_HISTORY_INPUT_AB"], ["\x7f", "V2_HISTORY_INPUT_A"]]) {
           const before = promptText
           runtime.tmux("send-keys", "-t", "v2-review", "-l", byte)
           await until("native Backspace byte " + byte.charCodeAt(0) + " edits rather than opening history", async record =>
             record?.mode === "base" && capture().includes(expected) && !capture().includes(before)
               && !capture().includes("Analysis history") && !(await coverState()).history.open)
           promptText = expected
           coverEvidence.keyboard.editing.push({ byte: byte.charCodeAt(0), before, after: expected })
           await negativeWindow("Backspace keeps native prompt ownership without new work", [], replies, markerLine.repeat(2), 2,
             1500, async (record, screen) => {
               assert.equal(record.mode, "base")
               assert.ok(screen.includes(expected) && !screen.includes(before))
               assert.equal((await coverState()).history.open, false)
               assert.deepEqual(await savedPair(), coverEvidence.pair)
               assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 4)
             })
         }
         runtime.tmux("send-keys", "-t", "v2-review", "-l", "\x1bh")
         await until("Alt+H reopens the latest saved report with mouse off and preserves the unsent prompt", async record => {
           try {
             const history = await selected(2, record, capture())
             assert.equal(history.scroll, 0)
             assert.ok(capture().includes(promptText))
             return history
           } catch { return false }
         }, 15000)
        for (const [key, rank] of [["Left", 1], ["Right", 2]]) {
          const prior = (await coverState()).history
          runtime.tmux("send-keys", "-t", "v2-review", key)
          const history = await until("mouse-off real " + key + " selects saved rank " + rank, async record => {
            try {
              const value = await selected(rank, record, capture())
              assert.notEqual(value.entry, prior.entry)
              assert.equal(value.scroll, 0)
              return value
            } catch { return false }
          }, 15000)
          coverEvidence.keyboard.selection.push({ key, before: prior, after: history })
          await saveCapture("history-keyboard-mouse-off-" + key.toLowerCase())
          await negativeWindow("mouse-off " + key + " selection has no approval or new work", [], replies, markerLine.repeat(2), 2,
            1500, (record, screen) => selected(rank, record, screen))
        }
        for (const [key, direction, page] of [["Down", 1, false], ["Up", -1, false], ["PageDown", 1, true], ["PageUp", -1, true]]) {
          const prior = await selected(2, await observations(), capture()), priorScreen = capture()
          runtime.tmux("send-keys", "-t", "v2-review", key)
          const history = await until("mouse-off real " + key + " changes production scroll", async record => {
            try {
              const value = await selected(2, record, capture()), delta = (value.scroll - prior.scroll) * direction
              assert.ok(delta >= (page ? 2 : 1), "Actual production scroll changes in the requested direction, with a larger page step")
              assert.notEqual(capture(), priorScreen, "Real terminal content changes, not just a stored offset")
              return value
            } catch { return false }
          }, 15000)
          coverEvidence.keyboard.scrolling.push({ key, before: prior.scroll, after: history.scroll, entry: history.entry })
          await saveCapture("history-keyboard-mouse-off-" + key.toLowerCase())
          await negativeWindow("mouse-off " + key + " scroll has no approval or new work", [], replies, markerLine.repeat(2), 2,
            1500, async (record, screen) => {
              const value = await selected(2, record, screen)
              assert.equal(value.scroll, history.scroll, "The painted scroll offset remains stable")
            })
        }
        await publish(path.join(artifacts, "history-keyboard-mouse-off-proof.json"), coverEvidence.keyboard)
        runtime.tmux("send-keys", "-t", "v2-review", "Escape")
        await until("mouse-off history closes through actual Escape", record => record?.mode === "base" && !capture().includes("Analysis history"))
        await negativeWindow("closed mouse-off history cannot replay either once reply or execution", [], replies, markerLine.repeat(2), 2,
          1500, async (record, screen) => {
             assert.equal(record.mouse, false)
             assert.doesNotMatch(screen, /Analysis history|Permission analysis/)
             assert.equal((await coverState()).historyInput.keyboard, false, "Closed history no longer owns keyboard input")
             assert.ok(screen.includes(promptText), "History navigation preserves the unsent native prompt")
            assert.deepEqual(await savedPair(), coverEvidence.pair)
            assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 4)
          })
      }
    }
   if (savedCase && !coverCase && !historyCase && !notificationCase && !editCase && !skillCase && !projectTransition && !instructionsCase) {
     historyEvidence = await until("background automatic report and aggregates save normally", savedHistory, 20000)
     await publish(path.join(artifacts, "background-saved-history.json"), historyEvidence)
   }
   if (scenario === "fast-dialog") {
     assert.equal((await observations()).mode, "modal", "The reviewer never closes the user's palette")
     runtime.tmux("send-keys", "-t", "v2-review", "Escape")
     await until("user closes palette after fast background report is saved", record => record?.mode === "base")
   }
   if (historyCase) {
    historyEvidence = await until("actual worker-saved history and aggregate commits", savedHistory, 20000)
    if (defaultHomeCase) {
      assert.equal(historyEvidence.file, path.join(env.HOME,
        ".local/state/opencode-reviewer-state/opencode-reviewer/history-v2.sqlite"), "Actual saved database uses the private plugin-owned sibling")
      const pluginState = await lstat(path.join(stateBase, "opencode-reviewer-state"))
      assert.ok(pluginState.isDirectory() && !pluginState.isSymbolicLink())
      assert.equal(pluginState.mode & 0o777, 0o700, "Fallback namespace is private")
      await assertDefaultHomeStorage()
    }
    await publish(path.join(artifacts, "history-saved.json"), historyEvidence)
    const replies = (await observations()).replied
    const stableHistory = async (record, screen) => {
      historyScreen(record, screen)
      assert.deepEqual(await savedHistory(), historyEvidence, "Browsing never rewrites history or accounting")
      assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 2)
    }
    await openHistory()
    await saveCapture("history-open")
    await negativeWindow("production history browsing has no additional work", [], replies, "V2_REVIEW_EXECUTED\n", 1, 1500, stableHistory)
    childSession = await command({ type: "child", sessionID })
    assert.equal(childSession.parentID, sessionID)
    await publish(path.join(artifacts, "child.json"), childSession)
    await navigate(childSession.id)
    await until("history absent on actual child route", () => !capture().includes("Analysis history"))
    const childCommand = await command({ type: "keymap", id: "reviewer.history", dispatch: true })
    assert.equal(childCommand.enabled, false, "History command cannot browse from a descendant route")
    await saveCapture("history-descendant-hidden")
    await negativeWindow("child route has no reviewer history or new work", [], replies, "V2_REVIEW_EXECUTED\n", 1, 1500, (record, screen) => {
      assert.deepEqual(record.route, { type: "session", sessionID: childSession.id })
      assert.doesNotMatch(screen, /Analysis history|Permission analysis|V2 local marker report\./)
      assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 2)
    })
    await navigate(sessionID)
    await openHistory()
    await saveCapture("history-root-reopened")
    await negativeWindow("root reopen selects the exact same single entry", [], replies, "V2_REVIEW_EXECUTED\n", 1, 1500, stableHistory)
    // Genuine base-mode Escape, not a fixture callback/controller close, before
    // opening the production native modal. History must not consume modal input.
    runtime.tmux("send-keys", "-t", "v2-review", "Escape")
    await until("history keyboard close", record => record?.mode === "base" && !capture().includes("Analysis history"))
    await saveCapture("history-keyboard-closed")
    const statisticsCommand = await command({ type: "keymap", id: "reviewer.lifetime", dispatch: true })
    assert.equal(statisticsCommand.registered, true)
    assert.equal(statisticsCommand.enabled, true)
    const statisticsScreen = (record, screen) => {
      assert.deepEqual(record.route, { type: "session", sessionID })
      assert.equal(record.mode, "modal", "Actual native statistics dialog owns the input mode")
      assert.match(screen, /Reviewer statistics/)
      assert.match(screen, /Conversation/)
      assert.match(screen, /Lifetime/)
      assert.match(screen, /Tab: switch view/)
      assert.match(screen, /Reviews: 1/)
      assert.match(screen, /Retries: 0/)
       assert.match(screen, /Tokens: 23 in 11 out/)
       assert.ok(screen.includes(`Tool calls: ${expectedToolCalls}`))
       assert.ok(record.statisticsReport?.text.includes(`Tokens: 23 in 11 out\nTool calls: ${expectedToolCalls}\n`),
         "Both statistics scopes render tool calls directly below tokens")
      assert.match(screen, /Safe: 1 \(100\.0%\)/)
      assert.match(screen, /Unsafe: 0 \(0\.0%\)/)
      assert.match(screen, /Auto-approved: 1 \(100\.0%\)/)
      assert.match(screen, /Manually approved: 0 \(0\.0%\)/)
      assert.match(screen, /Rejected: 0 \(0\.0%\)/)
      assert.ok(record.statisticsReport?.chunks.some(chunk => chunk.text === "1 (100.0%)" && chunk.safe), "Safe values use the actual success theme color")
      assert.ok(record.statisticsReport?.chunks.some(chunk => chunk.text === "0 (0.0%)" && chunk.unsafe), "Unsafe values use the actual error theme color")
      assert.doesNotMatch(screen, /Analysis history|Permission analysis|Loading recorded usage|statistics unavailable/)
      assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 2)
    }
    await until("rendered native lifetime statistics dialog", record => {
      try { statisticsScreen(record, capture()); return true } catch { return false }
    }, 15000).catch(async error => {
      const record = await observations()
      let assertion
      try { statisticsScreen(record, capture()) } catch (failure) { assertion = String(failure) }
      await publish(path.join(artifacts, "statistics-failure.json"), { assertion, report: record.statisticsReport })
      throw error
    })
    await saveCapture("statistics-lifetime")
    await negativeWindow("native lifetime statistics has no additional work", [], replies, "V2_REVIEW_EXECUTED\n", 1, 1500, statisticsScreen)
    const tabRendition = () => {
      const row = runtime.tmux("capture-pane", "-p", "-e", "-t", "v2-review").split("\n")
        .find(line => line.includes("Conversation") && line.includes("Lifetime"))
      assert.ok(row, "Both native statistics scope tabs are physically painted")
      return row
    }
    const lifetimeTabs = tabRendition()
    runtime.tmux("send-keys", "-t", "v2-review", "Tab")
    await until("native Tab changes selected scope rendition", () => tabRendition() !== lifetimeTabs, 5000)
    await until("rendered native conversation statistics", record => {
      try { statisticsScreen(record, capture()); return true } catch { return false }
    }, 15000)
    await negativeWindow("native conversation statistics has no additional work", [], replies, "V2_REVIEW_EXECUTED\n", 1, 1500, statisticsScreen)
    await saveCapture("statistics-conversation")
    const conversationTabs = tabRendition()
    runtime.tmux("send-keys", "-t", "v2-review", "Tab")
    await until("second native Tab restores lifetime scope rendition", () => tabRendition() === lifetimeTabs, 5000)
    await negativeWindow("lifetime refresh completes before returning to cached conversation", [], replies, "V2_REVIEW_EXECUTED\n", 1, 2500, statisticsScreen)
    const geometry = { ...((await observations()).statisticsReport) }
    await command({ type: "statistics-frames", enabled: true })
    runtime.tmux("send-keys", "-t", "v2-review", "Tab")
    await until("return to painted conversation without collapsing the statistics dialog", () => tabRendition() === conversationTabs, 5000)
    await negativeWindow("cached conversation remains painted through scoped refresh", [], replies, "V2_REVIEW_EXECUTED\n", 1, 500, statisticsScreen)
    const frames = await command({ type: "statistics-frames", enabled: false })
    assert.ok(frames.length > 0, "The scope transition must paint real native frames")
    for (const frame of frames) {
      assert.ok(frame.report, "Statistics report cannot disappear for even one observed frame")
      assert.match(frame.report.text, /Safe: 1 \(100\.0%\)/)
      assert.match(frame.report.text, /Unsafe: 0 \(0\.0%\)/)
      for (const property of ["num", "x", "y", "width", "height"])
        assert.equal(frame.report[property], geometry[property], `Stable native statistics ${property} through scope changes`)
    }
    await publish(path.join(artifacts, "statistics-transition-frames.json"), frames)
    runtime.tmux("send-keys", "-t", "v2-review", "Tab")
    await until("lifetime scope restored after frame continuity check", () => tabRendition() === lifetimeTabs, 5000)
    await publish(path.join(artifacts, "statistics-native-tabs.json"), { lifetimeTabs, conversationTabs, restoredTabs: tabRendition() })
    runtime.tmux("send-keys", "-t", "v2-review", "Escape")
    await until("native statistics keyboard close", record => record?.mode === "base" && !capture().includes("Reviewer statistics"))
    assert.deepEqual(await savedHistory(), historyEvidence, "All production browsing/statistics leaves saved truth unchanged")
    await negativeWindow("closed history and statistics cannot replay work", [], replies, "V2_REVIEW_EXECUTED\n", 1)
  }
  if (notificationCase) {
    historyEvidence = await until("fast final report saved by actual SQLite worker", savedHistory, 20000)
    await publish(path.join(artifacts, "history-saved.json"), historyEvidence)
    const beforeClick = await notificationObservations()
    assert.deepEqual(beforeClick.historyCalls, [], "Retained click cannot open history later after report completion")
    assert.equal(beforeClick.history.open, false)
    await clickNotification(notificationEvidence.id)
    await until("notification selects original saved permission", async record => {
      const value = await notificationObservations()
      if (!value.history.open || value.history.status !== "ready") return false
      assert.equal(value.history.entry, historyEvidence.rows[0].id)
      assert.deepEqual(value.history.context, historyEvidence.context)
      assert.deepEqual(value.historyCalls, [{ method: "openPermission", sessionID,
        target: { session: sessionID, permission: request.id } }], "Exact-target entrypoint only, never newest-history open")
      try { historyScreen(record, capture()); return value } catch { return false }
    }, 15000)
    await saveCapture("notification-history-open")
    await negativeWindow("same notification opens exact saved entry without work or replay", [], (await observations()).replied,
      "V2_REVIEW_EXECUTED\n", 1, 1500, async (record, screen) => {
        historyScreen(record, screen)
        const value = await notificationObservations()
        assert.equal(value.events.filter(event => event.event === "show").length, 1)
        assert.equal(value.events.filter(event => event.event === "click").length, 2)
        assert.equal(value.history.entry, historyEvidence.rows[0].id)
        assert.deepEqual(await savedHistory(), historyEvidence)
        assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, 2)
      })
    notificationEvidence.afterSavedClick = await notificationObservations()
  }
   if (manualHistoryCase) {
     historyEvidence = await until("Unsafe report saved by actual native decision", async () => {
       const value = await readHistory()
       return value?.rows.length === 1 && value.reviews[0]?.accepted && value.attempts[0]?.finalized && value
     }, 15000)
     const row = historyEvidence.rows[0], context = JSON.parse(row.context), body = JSON.parse(row.body)
     const outcome = manualReply === "once" ? "approved" : manualReply === "always" ? "manual" : "rejected"
     assert.equal(historyEvidence.payloadCount, 1)
     assert.equal(historyEvidence.approvals.length, 0, "Native user decisions never invent a reviewer approval write")
     assert.equal(context.permission, request.id)
     assert.equal(context.session, sessionID)
     assert.equal(context.root, sessionID)
     assert.equal(body.safe, false)
     assert.equal(body.desc, description)
     assert.equal(row.outcome, outcome)
     for (const total of [JSON.parse(historyEvidence.meta.totals), ...historyEvidence.conversations.map(item => JSON.parse(item.totals))]) {
       assert.equal(total.safe, 0); assert.equal(total.unsafe, 1)
        assert.equal(total.activity.reviews, 1); assert.equal(total.activity.autoApproved, 0)
        assert.equal(total.activity.manuallyApproved, manualReply === "always" ? 1 : 0)
        assert.equal(total.activity.rejected, manualReply === "reject" ? 1 : 0)
       assert.equal(total.input, 23); assert.equal(total.output, 11)
     }
     const opened = await command({ type: "keymap", id: "reviewer.history", dispatch: true })
     assert.equal(opened.registered, true); assert.equal(opened.enabled, true)
     const label = manualReply === "reject" ? "Rejected" : "Manually approved"
     const historical = (record, screen) => {
       assert.equal(record.mode, "base")
       assert.match(screen, /Analysis history/); assert.match(screen, /Unsafe/)
       assert.ok(screen.includes(description.split("\n")[0])); assert.ok(screen.includes(label))
       assert.doesNotMatch(screen, /Permission analysis|Allowed in/)
     }
     await until("rendered saved Unsafe history", record => { try { historical(record, capture()); return true } catch { return false } })
     await saveCapture("unsafe-native-decision-history")
      await negativeWindow("saved Unsafe browsing cannot repeat the native decision or execution", [], (await observations()).replied,
        allowWrites ? markerLine : null, 1, 1500, historical)
      runtime.tmux("send-keys", "-t", "v2-review", "Escape")
      await until("native decision history closes before statistics", record => record.mode === "base" && !capture().includes("Analysis history"))
      const statistics = await command({ type: "keymap", id: "reviewer.lifetime", dispatch: true })
      assert.equal(statistics.registered, true); assert.equal(statistics.enabled, true)
      const statisticsScreen = (record, screen) => {
        assert.equal(record.mode, "modal")
        assert.match(screen, /Reviewer statistics/)
        assert.match(screen, /Reviews: 1/)
        assert.match(screen, /Auto-approved: 0 \(0\.0%\)/)
        assert.ok(screen.includes(manualReply === "always" ? "Manually approved: 1 (100.0%)" : "Manually approved: 0 (0.0%)"))
        assert.ok(screen.includes(manualReply === "reject" ? "Rejected: 1 (100.0%)" : "Rejected: 0 (0.0%)"))
        assert.doesNotMatch(screen, /Analysis history|Loading recorded usage|statistics unavailable/)
      }
      await until("native decision lifetime statistics rendered", record => {
        try { statisticsScreen(record, capture()); return true } catch { return false }
      })
      await saveCapture("native-decision-statistics-lifetime")
      const tabs = () => runtime.tmux("capture-pane", "-p", "-e", "-t", "v2-review").split("\n")
        .find(line => line.includes("Conversation") && line.includes("Lifetime"))
      const lifetimeTabs = tabs()
      assert.ok(lifetimeTabs)
      runtime.tmux("send-keys", "-t", "v2-review", "Tab")
      await until("native decision statistics switches scope", () => tabs() !== lifetimeTabs)
      await until("native decision conversation statistics rendered", record => {
        try { statisticsScreen(record, capture()); return true } catch { return false }
      })
      await saveCapture("native-decision-statistics-conversation")
      await negativeWindow("native decision statistics cannot repeat the decision or execution", [], (await observations()).replied,
        allowWrites ? markerLine : null, 1, 1500, statisticsScreen)
      runtime.tmux("send-keys", "-t", "v2-review", "Escape")
      await until("native decision statistics closes", record => record.mode === "base" && !capture().includes("Reviewer statistics"))
      await publish(path.join(artifacts, "unsafe-native-decision-history.json"), historyEvidence)
   } else if (scenario === "advisory") {
    const interrupted = (await observations()).interrupted
    assert.equal(interrupted.length, 1)
    assert.equal(interrupted[0].sessionID, sessionID)
    assert.equal(interrupted[0].assistantMessageID, request.source.messageID,
      "Native interruption supplies exact ownership, not inferred manual approval")
     const saved = await until("advisory accepted accounting survives interruption", async () => {
       const value = await readHistory()
       return value?.reviews[0]?.accepted && value
     }, 15000)
     assert.equal(saved.payloadCount, 0)
     assert.equal(saved.rows.length, 0)
     assert.equal(saved.approvals.length, 0, "Interruption is not approval")
     assert.equal(JSON.parse(saved.meta.totals).activity.autoApproved, 0)
     await negativeWindow("interruption alone never saves a completed report after reconciliation", [], [], null, 1, 7000, noSavedBody)
      await publish(path.join(artifacts, "advisory-unsaved-history.json"), saved)
   }
   }
    }
  assert.equal(reviewCompleted, !evidenceTimeout && !nativeEnterCase)
   assert.equal(reviewPOSTs, expectedReviewPOSTs)
   assert.equal(calls.filter(call => call.url === "/v1/chat/completions").length, nativePinCase ? 3 : allowWrites ? nativeCallCount * 2 : 1)
   // A completed descendant wakes its parent exactly once. Other cases never finish a child session.
    await until("exact descendant completion reports", () => calls.filter(call => call.url === "descendant-report").length === (instructionsCase || projectTransition || nativePinCase ? 1 : 0))
  const final = await observations()
   assert.equal(final.asked.length, requestCount)
    assert.equal((pendingReconnect ? serviceReplies : final.replied).length, allowWrites || manualHistoryCase ? requestCount : 0)
   assert.deepEqual(final.route, backgroundRoute ?? { type: "session", sessionID: fast && descendant ? childSession.id : sessionID })
  if (automatic) assert.equal(final.mouse, !mouseOff && !keyboardMouseOffCase)
  if (negative) assert.equal(await executed(), null)
  await saveCapture("final")
  // Notification acceptance also verifies production/backend teardown while the
  // host is alive. Other cases disable only the independent observer as before.
   await publish(cliPath, { ...cli, ...(keyboardMouseOffCase ? { mouse: false } : {}), plugins: notificationCase ? ["-opencode-reviewer", "-fixture.review.monitor"]
     : [reviewer, "-fixture.review.monitor"] })
  const cleaned = await until("monitor final flush/close", record => record?.cleaned && record)
  if (notificationCase) {
    notificationEvidence.cleaned = await until("production notification backend disposed and publisher closed", async () => {
      const value = await notificationObservations()
      return value.cleaned && value.disposed && value.owned === 0 && value
    })
    assert.equal(notificationEvidence.cleaned.events.filter(event => event.event === "disposed").length, 1)
    assert.equal(notificationEvidence.cleaned.events.filter(event => event.event === "close").length, 1)
  }
  await sleep(300)
  await assertDefaultHomeStorage()
  assert.deepEqual(await readObservation(monitorPath), cleaned, "No observer callback after final close")
  if (notificationCase) assert.deepEqual(await notificationObservations(), notificationEvidence.cleaned, "No backend publication after final close")
  await publish(path.join(artifacts, "results.json"), { outcome: "pass", version, scenario, temp, identity, inspection,
          assessment, reviewCompleted, reviewPOSTs, calls, warmupBatches: warmupCalls.length, requests, inspections, childSession, historyEvidence, coverEvidence, notificationEvidence, presentationEvidence, projectTransitionEvidence, networkEvidence, instructionsEvidence,
        ...(editCase ? { editStages, editTarget, beforeEdit, afterEdit } : {}), ...(reconnectCase ? { serviceReplies } : {}),
        negativeWindows, observations: cleaned, execution: await executed(), limits })
  console.log(`PASS V2 installed production review ${scenario}: ${artifacts}`)
  console.log(`Isolated files: ${temp}`)
} catch (error) {
  await saveCapture("failed").catch(() => {})
  await publish(path.join(artifacts, "failure.json"), { version, scenario, temp, error: String(error), stack: error.stack,
        errors, identity, inspection, request, requests, inspections, coverEvidence, presentationEvidence, projectTransitionEvidence, calls, reviewPOSTs, reviewCompleted, negativeWindows, limits, servicePermissionEvents,
    ...(editCase ? { editStages, editTarget, beforeEdit, afterEdit } : {}),
    notifications: notificationCase ? await readObservation(notificationPath, { optional: true }).catch(() => null) : undefined,
    observations: await readObservation(monitorPath, { optional: true }).catch(() => null) })
  throw error
} finally {
  serviceEvents.abort()
  await serviceSubscription
  try { await runtime.dispose() }
  finally {
    if (networkProxy) { for (const socket of proxySockets) socket.destroy(); await new Promise(resolve => networkProxy.close(resolve)) }
    if (modelServer) { modelServer.closeAllConnections(); await new Promise(resolve => modelServer.close(resolve)) }
    if (retrievalServer) { retrievalServer.closeAllConnections(); await new Promise(resolve => retrievalServer.close(resolve)) }
    await Promise.all([...publishers.values()].map(publisher => publisher.close()))
  }
}
