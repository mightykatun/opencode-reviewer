import assert from "node:assert/strict"
import { observationPublisher, readObservation } from "./smoke-observations.mjs"

/** Public cache observations shared by the monitor and the notification backend. */
export function nativeSnapshot(ctx, root, project) {
  const family = [root, ...ctx.data.session.family(root).filter(id => id !== root)]
  const members = family.map(sessionID => ({ sessionID,
    permissions: ctx.data.session.permission.list(sessionID),
    forms: ctx.data.session.form.list(sessionID),
    status: ctx.data.session.status(sessionID) }))
  return JSON.parse(JSON.stringify({ root, family, members,
    globalForms: ctx.data.session.form.list("global", { directory: project }) }))
}

function own(handles, signal, onClose) {
  const { promise: closed, resolve } = Promise.withResolvers()
  const close = () => {
    if (!handles.delete(handle)) return
    signal.removeEventListener("abort", close)
    resolve()
    onClose?.()
  }
  const handle = { close, closed, dispatched: Promise.resolve() }
  handles.add(handle)
  signal.addEventListener("abort", close, { once: true })
  if (signal.aborted) close()
  return handle
}

/** The notification timing fixture acknowledges before observation I/O. The review
 * click fixture needs the published handle before it can simulate a click. */
export function recordedBackend(record, publisher, save, native, handles = new Set()) {
  const event = type => native ? { type, at: performance.now() } : { event: type }
  let next = 0
  return {
    async show(message, signal) {
      if (native) { assert.equal(record.disposed, false); signal.throwIfAborted() }
      else if (record.disposed || signal.aborted) throw Error("Synthetic notification backend is unavailable")
      const id = ++next
      const handle = own(handles, signal, () => {
        record.owned--
        record.events.push({ ...event("close"), id })
        void save()
      })
      record.owned++
      record.events.push({ ...event("show"), id, message: JSON.parse(JSON.stringify(message)),
        ...(native && { native: native(message.sessionID) }) })
      if (native) void save()
      else { await save(); await publisher.flush() }
      return handle
    },
    async dispose() {
      if (record.disposed) return
      record.disposed = true
      const pending = [...handles]
      for (const handle of pending) handle.close()
      await Promise.all(pending.map(handle => handle.closed))
      record.events.push(event("disposed"))
      await save()
      await publisher.flush()
    },
  }
}

export function notificationSource(bundle, { project, setupControl, notifications }) {
  return `import * as production from ${JSON.stringify(bundle)}
import { setupNotifications } from ${JSON.stringify(import.meta.url)}
export default {id:"opencode-reviewer", setup: ctx => setupNotifications(ctx, production, ${JSON.stringify({ project, setupControl, notifications })})}
`
}

export async function setupNotifications(ctx, production, fixture, { read = readObservation, publish = observationPublisher } = {}) {
  // Worktree and steering collect messages only. Their handles are created
  // after the observation flush, including when aborted during publication.
  if (!fixture.setupControl) {
    const publisher = publish(fixture.notifications), events = [], handles = new Set()
    const cleanup = await production.withNotifications(() => ({
      async show(message, signal) {
        events.push(JSON.parse(JSON.stringify(message)))
        await publisher.publish(events)
        await publisher.flush()
        return own(handles, signal)
      },
      async dispose() { for (const handle of handles) handle.close() },
    })).setup(ctx)
    return async () => { await cleanup(); await publisher.close() }
  }
  const phase = (await read(fixture.setupControl)).phase
  const publisher = publish(fixture.notifications[phase])
  const record = { phase, events: [], owned: 0, disposed: false, cleaned: false, errors: [] }
  const save = () => publisher.publish(record)
  const handles = new Set()
  const backend = recordedBackend(record, publisher, save, id => nativeSnapshot(ctx, id, fixture.project), handles)
  const cleanup = await production.withHistoryObservations(() => {}, undefined, (_click, config) => {
    record.config = { notify: config.notify, notifySound: config.notifySound,
      staleReminderSeconds: config.staleReminderSeconds, notifications: config.notifications }
    void save()
    return backend
  }, ready => {
    if (ready.role !== "cli") return
    record.ready = true
    record.state = { runtime: !!ready.state.runtime }
    void save()
  }).setup(ctx)
  await save()
  await publisher.flush()
  return async () => {
    await cleanup()
    assert.equal(handles.size, 0, "Production disposal settles all injected desktop handles")
    assert.equal(record.owned, 0)
    record.cleaned = true
    await save()
    await publisher.flush()
    await publisher.close()
  }
}
