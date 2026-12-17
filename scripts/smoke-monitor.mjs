import { setTimeout as sleep } from "node:timers/promises"
import { observationPublisher, readObservation } from "./smoke-observations.mjs"

// Only these controls can be retried after a reload interrupts a native read.
const replayable = {
  review: command => ["status", "pending", "inspect", "message", "runtime-ready", "project-metadata"].includes(command.type)
    || (command.type === "keymap" && !command.dispatch),
  notifications: command => ["plugins", "snapshot", "message", "form"].includes(command.type),
}
const titles = { review: "Review connection probe", notifications: "Notification connection probe",
  steering: "Steering fixture", worktree: "Worktree fixture" }

/** The generated observer imports only fixture helpers and public host modules. */
export function monitorSource(kind, fixture, configure, extra = "") {
  return `import assert from "node:assert/strict"
import { startMonitor } from ${JSON.stringify(import.meta.url)}
const fixture = ${JSON.stringify(fixture)}
${extra}
${configure}
export default { id: "fixture.${kind}.monitor", setup: ctx => startMonitor(ctx, "${kind}", fixture, ${configure.name}) }
`
}

export async function startMonitor(ctx, kind, fixture, configure, { read = readObservation, publisher = observationPublisher(fixture.monitor),
  timeout = ms => AbortSignal.timeout(ms) } = {}) {
  const retry = replayable[kind], abort = new AbortController()
  const location = { directory: kind === "review" ? fixture.initial : fixture.project }
  const options = (at = location) => ({ location: at, signal: retry ? AbortSignal.any([abort.signal, timeout(15000)]) : timeout(15000) })
  const key = kind === "notifications" ? "notification" : kind
  const [memory, update] = ctx.storage.memory(`${key}-monitor`, { initial: { sequence: 0, record: {
    connectionBirths: [], connectionDeletes: [], replies: {}, errors: [],
    ...(retry && { ready: true, version: ctx.app.version, cleaned: false }),
    ...(kind === "notifications" ? { connections: [], events: [], manual: [] } : { asked: [], replied: [] }),
    ...(kind === "review" && { interrupted: [] }), ...(kind === "worktree" && { moves: [] }),
  } } })
  const copy = value => JSON.parse(JSON.stringify(value))
  const record = copy(memory.record)
  if (retry) record.cleaned = false
  const save = (painted = false) => {
    if (retry) record.controlSequence = memory.sequence
    hooks.sample?.(painted)
    update(draft => { draft.record = copy(record) })
    return publisher.publish(record)
  }
  const hooks = await configure(ctx, { record, location, options, save })
  hooks.listen?.()
  const off = ctx.data.listen(({ details }) => {
    if (details.type === "session.created") record.connectionBirths.push(retry ? copy(details) : details)
    if (details.type === "session.deleted") record.connectionDeletes.push(retry ? copy(details) : details)
    if (record.asked && details.type === "permission.asked")
      record.asked.push(kind === "worktree" ? { ...details.data, location: details.location } : details.data)
    if (record.replied && details.type === "permission.replied") record.replied.push(details.data)
    hooks.event?.(details)
    void save()
  })
  // A probe may already have committed during reload. Drain its exact RPC
  // within the remaining barrier budget and never dispatch it twice.
  const dispatch = async command => {
    if (command.type === "connection-probe" || command.type === "remove-probe") {
      const budget = retry ? Math.min(15000, command.timeoutMs ?? 15000) : 15000
      const call = { location, signal: timeout(budget) }
      if (command.type === "remove-probe") { await ctx.client.session.remove({ sessionID: command.sessionID }, call); return }
      return ctx.client.session.create({ title: titles[kind], location, model: { providerID: "fixture", id: "fixture" } }, call)
    }
    if (kind === "notifications" && command.type === "plugins") return ctx.client.plugin.list({ location }, options())
    return hooks.run(command)
  }
  const loop = (async () => {
    while (!abort.signal.aborted) {
      const command = await read(fixture.control, { optional: true })
      abort.signal.throwIfAborted()
      if (command && command.sequence > memory.sequence) {
        const { sequence, type } = command
        if (!retry?.(command)) update(draft => { draft.sequence = sequence })
        if (retry) record.control = { sequence, type, state: "started" }
        const value = await dispatch(command)
        record.replies[sequence] = { value: value ?? null }
        if (retry) {
          update(draft => { draft.sequence = sequence })
          record.control = { sequence, type, state: "settled" }
          await save()
          await publisher.flush()
        }
      }
      // Keep sampling for native modal transitions even without a control.
      await save()
      if (!retry) await publisher.flush()
      await sleep(40, undefined, { signal: abort.signal })
    }
  })().catch(error => {
    if (abort.signal.aborted) return
    record.errors.push(kind === "review" && !(error instanceof Error) ? JSON.stringify(error)
      : kind === "notifications" ? String(error.stack ?? error) : String(error.stack))
    void save()
  })
  if (retry) { await save(); await publisher.flush() }
  return async () => {
    if (!retry) abort.abort()
    off()
    hooks.dispose?.()
    if (retry) abort.abort()
    await loop
    if (retry) record.cleaned = true
    await save()
    await publisher.flush()
    await publisher.close()
  }
}
