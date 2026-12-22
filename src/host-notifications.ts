import type { LocationRef, OpenCodeEvent } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import type { NotificationConfig } from "./notification-config.js"
import type { PluginDependencies } from "./plugin-dependencies.js"
import type { ViewerSound } from "./notification-audio.js"
import type { RequestIdentity, View } from "./controller.js"
import { hostPermissionIdentities, type HostQueueSnapshot } from "./host-queue.js"
import type { HistoryTarget } from "./history-records.js"
import type { AncestryRead, AncestryReader } from "./session-ancestry.js"
import { conversationRoot } from "./route-approval.js"
import { withDeadline } from "./deadline.js"
import { LinuxNotifications } from "./notification-linux.js"
import { NotificationPolicy, type NotificationAnnouncement } from "./notification-policy.js"
import type { AutomationProjection } from "./reviewer-protocol.js"
import { notificationClock, type NotificationClock, type NotificationClick, type NotificationClickLease,
  type NotificationInteraction } from "./notification-types.js"
import { uiText } from "./ui-text.js"
import { hostBackgroundIdle, notificationEvent, notificationSession } from "./host-background-work.js"
import { atLocation, locationKey, MAX_REVIEW_LOCATIONS, reviewLocation } from "./host-locations.js"

type Target = { root: string; sessionID: string; title: string }
type Birth = { sessionID: string; received: number; root?: string; target?: Target; announced?: readonly NotificationAnnouncement[] }
type Execution = { id: string; seq: number; terminal?: "ended" | "error"; done?: boolean }
type ClickOwner = { sessionID: string; history?: HistoryTarget; route?: string; lease: NotificationClickLease }

/** Volatile facts from actually delivered events, not startup snapshot eligibility,
 * assessment evidence, timers, backend handles or approval confirmation leases. */
export interface HostNotificationCheckpoint {
  client: Plugin.Context["client"]
  location: LocationRef
  sequence: number
  roots: ReadonlyMap<string, number>
  visits: ReadonlyMap<string, number>
  permissions: ReadonlyMap<string, Birth>
  forms: ReadonlyMap<string, Birth>
  closed: ReadonlySet<string>
  deleted: ReadonlySet<string>
}

export interface HostNotificationOptions {
  client: Plugin.Context["client"]
  location: LocationRef
  resolveRoot: AncestryReader
  /** The mounted root's pinned prompt, or the first request on opening another root. */
  nativeQueue(root: string): HostQueueSnapshot
  formsEmpty?(sessionID: string): boolean
  signal: AbortSignal
  openHistory?(sessionID: string, target: HistoryTarget, lease: NotificationClickLease): void | Promise<void>
  clock?: NotificationClock
  checkpoint?: HostNotificationCheckpoint
}

export interface ViewerNotifications {
  notificationConfig: NotificationConfig
  dependencies: PluginDependencies
  sound?: ViewerSound
  /** Effective automation at the location reviewing the named session. */
  automation?: (sessionID: string) => AutomationProjection | undefined
}

/** Scope filtering, native cache synchronization and route observation belong to
 * the runtime. This bridge subscribes to nothing and never starts a host/read poll.
 * `visit`, `event`, `snapshot` and `routeChanged` are its publication seams. */
export class HostNotifications {
  readonly policy: NotificationPolicy<RequestIdentity>
  private clock: NotificationClock
  private location: LocationRef
  private abort = new AbortController()
  private stopped = false
  private disposal?: Promise<void>
  private sequence = 0
  private roots = new Map<string, number>()
  private visits = new Map<string, number>()
  private ancestry = new Map<string, string>()
  private reads = new Map<string, { value: Promise<string>; settled: Promise<void> }>()
  private retryAt = new Map<string, number>()
  private permissions = new Map<string, Birth>()
  private forms = new Map<string, Birth>()
  private closed = new Set<string>()
  private deletedSessions = new Set<string>()
  private births = new Map<string, Birth>()
  private executions = new Map<string, Execution>()
  private completionReads = new Map<string, Promise<void>>()
  private activityRevision = 0
  private rootRevisions = new Map<string, number>()
  private views: readonly View<RequestIdentity>[] = []
  private healthy: boolean | ReadonlySet<string> = false
  private healthyUntil: number | ReadonlyMap<string, number> = Infinity
  private idleCursor = 0
  private cancelHealth?: () => void
  private formHealth = new Map<string, number>()
  private cancelFormHealth?: () => void
  private clickOwner?: ClickOwner
  private clickWait?: () => void
  private onAbort = () => { void this.dispose() }

  constructor(private context: Plugin.Context, state: ViewerNotifications, private options: HostNotificationOptions) {
    const config = state.notificationConfig
    this.clock = options.clock ?? notificationClock
    this.location = options.location
    const click: NotificationClick = (sessionID, target) => this.beginClick(sessionID, target).commit()
    click.begin = (sessionID, target) => this.beginClick(sessionID, target)
    const backend = state.dependencies.notifications?.(click, config)
      ?? new LinuxNotifications(config, click, state.dependencies.notificationProcesses?.(), undefined, undefined, state.sound, state.dependencies.notificationMixer)
    this.policy = new NotificationPolicy<RequestIdentity>(config, state.automation, backend, this.clock)
    const previous = options.checkpoint
    if (previous?.client === options.client && atLocation(previous.location, this.location)) {
      const copy = (values: ReadonlyMap<string, Birth>) => new Map([...values].map(([id, birth]) => [id, {
        sessionID: birth.sessionID, received: birth.received, root: birth.root, announced: [...(birth.announced ?? [])],
      }]))
      this.sequence = previous.sequence
      this.roots = new Map(previous.roots); this.visits = new Map(previous.visits)
      this.permissions = copy(previous.permissions); this.forms = copy(previous.forms)
      this.births = new Map(this.permissions)
      this.closed = new Set(previous.closed); this.deletedSessions = new Set(previous.deleted)
    }
    options.signal.addEventListener("abort", this.onAbort, { once: true })
    if (options.signal.aborted) this.onAbort()
  }

  private guard(work: () => void) {
    if (this.stopped || this.options.signal.aborted) return
    try { work() } catch { /* Observers must not change review or approval. */ }
  }
  private rootOf(id: string) {
    return conversationRoot(id, value => this.context.data.session.get(value)) ?? this.ancestry.get(id)
  }
  private target(root: string): Target {
    let title: string = uiText.notifications.fallbackSession
    try { title = this.context.data.session.get(root)?.title ?? title } catch {}
    return { root, sessionID: root, title }
  }
  private remember(set: Set<string>, key: string) {
    if (set.size >= 4096) set.delete(set.values().next().value!)
    set.add(key)
  }
  private lookup(id: string) {
    const pending = this.reads.get(id)
    if (pending) return pending.value
    if (this.stopped || this.reads.size >= 2 || (this.retryAt.get(id) ?? 0) > this.clock.now()) return
    let read: AncestryRead | undefined
    let worker: Promise<string> | undefined
    const value = withDeadline(AbortSignal.any([this.abort.signal, this.options.signal]), 5000, signal => {
      worker = Promise.resolve().then(() => {
        signal.throwIfAborted()
        read = this.options.resolveRoot(id, signal)
        return read
      })
      return worker
    }).then(root => {
      if (!root || this.stopped || this.deletedSessions.has(id) || this.deletedSessions.has(root)) throw new Error("Session ancestry unavailable")
      if (this.ancestry.size < 4096) this.ancestry.set(id, root)
      return root
    })
    // A deadline only ends the caller's wait. Retain both actual transaction and
    // the reader's cleanup lease before freeing either of the two lookup slots.
    const settled = value.then(() => {}, () => {
      if (this.retryAt.size >= 4096) this.retryAt.delete(this.retryAt.keys().next().value!)
      this.retryAt.set(id, this.clock.now() + 2000)
    }).then(async () => {
      await worker?.catch(() => {})
      await read?.settled?.catch(() => {})
      if (this.reads.get(id)?.value === value) this.reads.delete(id)
      this.guard(() => this.publish())
    })
    this.reads.set(id, { value, settled })
    return value
  }

  visit(sessionID?: string) {
    this.guard(() => {
      if (!sessionID || this.deletedSessions.has(sessionID)) return
      if (!this.visits.has(sessionID) && this.visits.size >= 256) return
      // Reserve the actual first visit before attempting a read. Failure or
      // saturated physical slots must not replace it with a later retry boundary.
      const since = this.visits.get(sessionID) ?? ++this.sequence
      this.visits.set(sessionID, since)
      this.registerVisit(sessionID, since, true)
      this.publish()
    })
  }
  private registerVisit(sessionID: string, since: number, read: boolean) {
    const root = this.rootOf(sessionID)
    if (root) {
      if (this.deletedSessions.has(root) || this.track(root, since)) this.visits.delete(sessionID)
      return
    }
    // lookup owns both physical slots and failure backoff. An existing read's
    // settlement republishes, so never attach repeated callbacks while it waits.
    if (!read || this.reads.has(sessionID)) return
    const lookup = this.lookup(sessionID)
    if (lookup) void lookup.then(root => this.guard(() => {
      if (this.visits.get(sessionID) !== since) return
      if (this.track(root, since)) this.visits.delete(sessionID)
      this.publish()
    })).catch(() => {})
  }
  private track(root: string, since: number) {
    const existing = this.roots.get(root)
    if (this.deletedSessions.has(root)) return false
    if (existing === undefined && this.roots.size >= 256) {
      const inactive = [...this.roots.keys()].find(id => !this.live(id))
      if (inactive === undefined) return false
      this.roots.delete(inactive)
      this.executions.delete(inactive)
      this.rootRevisions.delete(inactive)
    }
    // A repeated route observation can see native metadata before an earlier
    // asynchronous visit settles. Preserve the earliest actual visit boundary.
    this.roots.set(root, Math.min(existing ?? since, since))
    return true
  }
  live(root: string): boolean {
    if (this.executions.has(root) && !this.executions.get(root)!.done) return true
    if (this.views.some(view => this.rootOf(view.request.sessionID) === root)) return true
    return [...this.permissions.values(), ...this.forms.values()].some(birth => (birth.target?.root ?? birth.root) === root
      || (birth.received >= this.roots.get(root)! && this.rootOf(birth.sessionID) === root))
  }
  private admit(kind: "permission" | "question", id: string, birth: Birth) {
    if (birth.target || this.deletedSessions.has(birth.sessionID)) return
    const root = this.rootOf(birth.sessionID)
    if (!root) {
      const lookup = this.lookup(birth.sessionID)
      if (lookup) void lookup.then(() => this.guard(() => this.publish())).catch(() => {})
      return
    }
    const since = this.roots.get(root)
    if (since === undefined || birth.received < since || this.deletedSessions.has(root) || (birth.root && birth.root !== root)) return
    const request = kind === "permission" ? this.views.find(view => view.request.id === id && view.request.sessionID === birth.sessionID)?.request : undefined
    if (kind === "permission" && !request) return
    birth.target = this.target(root)
    birth.root = root
    if (request) this.policy.permission(request, birth.target, true, birth.announced)
    else this.policy.question(id, birth.target, true, birth.announced)
  }

  private blocker(root: string): NotificationInteraction | undefined {
    if (!this.isHealthy(root)) return
    const queue = this.options.nativeQueue(root)
    if (queue.state === "unknown") return
    if (queue.state === "front") return { kind: "permission", id: queue.request.id }
    if (!this.formsHealthy(root)) return
    return this.formFront(queue.family)
  }
  private formFront(family: readonly string[]): NotificationInteraction | undefined {
    // Pinned stock V2: family forms in public root-first order, then global forms.
    // Global forms block delivery but have no proven conversation notification target.
    for (const sessionID of [...family, "global"]) {
      const forms = this.context.data.session.form.list(sessionID, sessionID === "global" ? this.location : undefined)
      const values = hostPermissionIdentities(sessionID, forms === undefined && this.options.formsEmpty?.(sessionID) ? [] : forms)
      if (!values) throw Error("Native forms unavailable")
      if (values.length) return { kind: "question", id: values[0]!.id }
    }
  }
  private blockers() {
    const blockers = new Map<string, NotificationInteraction>()
    for (const root of this.roots.keys()) {
      try { const value = this.blocker(root); if (value) blockers.set(root, value) } catch {}
    }
    return blockers
  }
  private clearQueue(root: string) {
    if (!this.isHealthy(root) || !this.formsHealthy(root)) return false
    const queue = this.options.nativeQueue(root)
    return queue.state === "empty" && !this.formFront(queue.family)
  }
  /** Native family metadata has been refreshed before notification health is granted. */
  private familyLocations(family: readonly string[]) {
    const locations = new Map([[locationKey(this.location), this.location]])
    for (const id of family) {
      const session = this.context.data.session.get(id)
      const location = reviewLocation(session?.location)
      if (session?.id !== id || !location) return
      locations.set(locationKey(location), location)
      if (locations.size > MAX_REVIEW_LOCATIONS) return
    }
    return [...locations.values()]
  }
  activityRoot(event: OpenCodeEvent) {
    const id = notificationSession(event)
    return id && id !== "global" ? this.rootOf(id) : undefined
  }
  private changed(root?: string) {
    if (!root) this.activityRevision++
    else if (this.roots.has(root)) this.rootRevisions.set(root, (this.rootRevisions.get(root) ?? 0) + 1)
  }
  private finish(root: string, execution: Execution) {
    if (execution.terminal === "error") {
      execution.done = true
      this.policy.turn("error", execution.id, this.target(root))
      return
    }
    if (this.completionReads.has(root) || this.completionReads.size >= 2) return
    const queue = this.options.nativeQueue(root)
    if (queue.state !== "empty" || queue.family.some(id => this.context.data.session.status(id) !== "idle")) return
    const family = [...queue.family], revision = this.activityRevision, rootRevision = this.rootRevisions.get(root)
    const locations = this.familyLocations(family)
    if (!locations) return
    const current = () => revision === this.activityRevision && rootRevision === this.rootRevisions.get(root)
      && JSON.stringify(this.familyLocations(family)) === JSON.stringify(locations)
    let worker: Promise<boolean> | undefined
    const read = withDeadline(AbortSignal.any([this.abort.signal, this.options.signal]), 5000, signal => {
      worker = hostBackgroundIdle(this.options.client, locations, family, signal)
      return worker
    }).then(idle => this.guard(() => {
      if (!idle || !current() || this.executions.get(root) !== execution || execution.done
        || !this.clearQueue(root)) return
      const queue = this.options.nativeQueue(root)
      if (queue.state !== "empty" || queue.family.length !== family.length
        || queue.family.some((id, index) => id !== family[index] || this.context.data.session.status(id) !== "idle")) return
      execution.done = true
      this.policy.turn("ended", execution.id, this.target(root), () => {
        try {
          const queue = this.options.nativeQueue(root)
          if (!this.stopped && current() && this.executions.get(root) === execution
            && this.clearQueue(root) && queue.state === "empty" && queue.family.length === family.length
            && queue.family.every((id, index) => id === family[index] && this.context.data.session.status(id) === "idle")) return true
        } catch {}
        execution.done = false
        return false
      })
    })).catch(() => {}).then(async () => {
      // A timeout bounds the caller, not the underlying public client transaction.
      await worker?.catch(() => {})
      if (this.completionReads.get(root) === read) this.completionReads.delete(root)
    })
    this.completionReads.set(root, read)
  }
  private publish() {
    // Registration changes only maps, never publishes recursively. Healthy
    // publications retry unresolved visits using their original event boundary.
    for (const [sessionID, since] of this.visits) {
      try { this.registerVisit(sessionID, since, this.healthy !== false) } catch {}
    }
    const blockers = this.blockers()
    for (const birth of [...this.permissions.values(), ...this.forms.values()]) {
      if (birth.target) birth.target.title = this.target(birth.target.root).title
    }
    // This bridge resolves absent permissions only for a freshly healthy family.
    // The generic policy must not retire another family's temporarily missing view.
    this.policy.snapshot(this.views, blockers, false)
    for (const [id, birth] of this.permissions) { try { this.admit("permission", id, birth) } catch {} }
    for (const [id, birth] of this.forms) { try { this.admit("question", id, birth) } catch {} }
    this.policy.pending(blockers)
    for (const [root, execution] of this.executions) {
      try {
        if (!execution.done && execution.terminal && this.clearQueue(root)) {
          this.finish(root, execution)
        }
      } catch {}
    }
  }
  private isHealthy(root: string) {
    const until = typeof this.healthyUntil === "number" ? this.healthyUntil : this.healthyUntil.get(root) ?? 0
    return this.clock.now() < until && (this.healthy === true || (this.healthy !== false && this.healthy.has(root)))
  }
  private formsHealthy(root: string) {
    return this.clock.now() < (this.formHealth.get(root) ?? -Infinity)
  }
  /** Live interaction seeds and active executions precede a rotating set of idle visits. */
  trackedSessions(idleLimit = Infinity, current?: string): ReadonlySet<string> {
    const seeds = new Set<string>()
    for (const births of [this.permissions, this.forms]) for (const birth of births.values()) {
      seeds.add(birth.sessionID)
      const root = birth.target?.root ?? birth.root
      if (root) seeds.add(root)
    }
    for (const [root, execution] of this.executions) if (!execution.done) seeds.add(root)
    if (current) seeds.add(current)
    for (const id of this.visits.keys()) seeds.add(id)
    for (const view of this.views) {
      const root = this.rootOf(view.request.sessionID)
      if (root && this.roots.has(root)) seeds.add(root)
    }
    const idle = [...this.roots.keys()].filter(root => !seeds.has(root))
    const count = Math.min(idleLimit, idle.length)
    for (let i = 0; i < count; i++) seeds.add(idle[(this.idleCursor + i) % idle.length]!)
    if (idle.length > count) this.idleCursor = (this.idleCursor + count) % idle.length
    return seeds
  }
  snapshot(views: readonly View<RequestIdentity>[], healthy?: boolean | ReadonlySet<string>, validUntil: number | ReadonlyMap<string, number> = Infinity,
    formHealth?: ReadonlyMap<string, number>) {
    this.guard(() => {
      this.routeChanged()
      if (formHealth !== undefined || healthy !== undefined) {
        const next = formHealth ?? new Map([...this.roots.keys()]
          .filter(root => healthy === true || (healthy && healthy.has(root)))
          .map(root => [root, typeof validUntil === "number" ? validUntil : validUntil.get(root) ?? 0]))
        for (const root of this.formHealth.keys()) if (!next.has(root)) this.changed(root)
        this.formHealth = new Map(next)
        this.cancelFormHealth?.()
        this.cancelFormHealth = undefined
        const expires = Math.min(...[...next.values()].filter(until => until > this.clock.now()))
        if (Number.isFinite(expires)) this.cancelFormHealth = this.clock.after(expires - this.clock.now(), () => {
          this.snapshot(this.views, undefined, Infinity, new Map([...this.formHealth].filter(([, until]) => until > this.clock.now())))
        })
      }
      if (healthy !== undefined) {
        if (healthy === false) this.changed()
        else if (healthy !== true) for (const root of this.roots.keys()) {
          if (this.isHealthy(root) && !healthy.has(root)) this.changed(root)
        }
        this.healthy = typeof healthy === "boolean" ? healthy : new Set(healthy)
        this.cancelHealth?.()
        this.cancelHealth = undefined
        this.healthyUntil = validUntil
        const expires = typeof validUntil === "number" ? validUntil : Math.min(...validUntil.values())
        if (healthy !== false && Number.isFinite(expires)) this.cancelHealth = this.clock.after(Math.max(0, expires - this.clock.now()), () => {
          this.guard(() => {
            if (typeof validUntil !== "number") {
              const live = new Map([...validUntil].filter(([, until]) => until > this.clock.now()))
              for (const id of validUntil.keys()) if (!live.has(id)) this.changed(id)
              this.snapshot(this.views, new Set(live.keys()), live, this.formHealth)
              return
            }
            if (this.clock.now() < validUntil) return
            this.healthy = false
            this.changed()
            this.publish()
          })
        })
      }
      this.views = views.filter(view => !view.resolved && !view.retained)
      if (this.healthy) {
        const pending = new Set(this.views.map(view => view.request.id))
        for (const [id, birth] of this.permissions) {
          const root = birth.target?.root ?? birth.root ?? this.rootOf(birth.sessionID)
          if (root && this.isHealthy(root) && !pending.has(id)) this.resolve("permission", id, birth.sessionID)
        }
        for (const [id, birth] of this.forms) {
          const root = birth.target?.root ?? birth.root ?? this.rootOf(birth.sessionID)
          if (!root || !this.isHealthy(root) || !this.formsHealthy(root)) continue
          const list = this.context.data.session.form.list(birth.sessionID)
          const forms = hostPermissionIdentities(birth.sessionID, list === undefined && this.options.formsEmpty?.(birth.sessionID) ? [] : list)
          if (forms && !forms.some(form => form.id === id)) this.resolve("question", id, birth.sessionID)
        }
      }
      this.publish()
    })
  }
  confirmed(view: View<RequestIdentity>) {
    this.guard(() => {
      if (!view.resolved || view.autoApproval?.status !== "approved") return
      const { id, sessionID } = view.request
      const birth = this.births.get(id)
      const root = this.rootOf(sessionID)
      const since = root && this.roots.get(root)
      if (!birth || birth.sessionID !== sessionID || !root || typeof since !== "number" || birth.received < since
        || this.deletedSessions.has(sessionID) || this.deletedSessions.has(root)) return
      this.births.delete(id)
      if (view.autoDecision === "reject") this.policy.steered(view.request, this.target(root))
      else if (view.autoDecision === "once") this.policy.approved(view.request, this.target(root))
    })
  }
  private resolve(kind: "permission" | "question", id: string, sessionID: string) {
    const entries = kind === "permission" ? this.permissions : this.forms
    const birth = entries.get(id)
    if (birth && birth.sessionID !== sessionID) return
    entries.delete(id)
    this.remember(this.closed, `${kind}:${id}`)
    this.policy.resolved(kind, id)
  }
  event(event: OpenCodeEvent) {
    if (!notificationEvent(event)) return
    this.guard(() => {
      const affected = this.activityRoot(event)
      if (!event.type.startsWith("session.execution.")) this.changed(affected)
      if (event.type === "permission.asked" || event.type === "form.created") {
        const kind = event.type === "permission.asked" ? "permission" : "question"
        const value = event.type === "permission.asked" ? event.data : event.data.form
        const entries = kind === "permission" ? this.permissions : this.forms
        if (value.sessionID === "global" || this.deletedSessions.has(value.sessionID)
          || entries.has(value.id) || this.closed.has(`${kind}:${value.id}`) || entries.size >= 1024) return
        const birth = { sessionID: value.sessionID, received: ++this.sequence }
        entries.set(value.id, birth)
        if (kind === "permission") {
          if (this.births.size >= 4096) this.births.delete(this.births.keys().next().value!)
          this.births.set(value.id, birth)
        }
      } else if (event.type === "permission.replied") this.resolve("permission", event.data.requestID, event.data.sessionID)
      else if (event.type === "form.replied" || event.type === "form.cancelled") this.resolve("question", event.data.id, event.data.sessionID)
      else if (event.type === "session.deleted") { this.deleted(event.data.sessionID); return }
      else if (event.type === "session.execution.started" || event.type === "session.execution.succeeded"
        || event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
        const root = event.data.sessionID
        // Child failures may be recovered by the root. Never promote them.
        if (!this.roots.has(root) || conversationRoot(root, id => this.context.data.session.get(id)) !== root
          || event.durable.aggregateID !== root) { this.changed(affected); this.publish(); return }
        const previous = this.executions.get(root)
        if (previous && event.durable.seq <= previous.seq) return
        if (event.type === "session.execution.started") {
          this.changed(affected)
          this.executions.set(root, { id: event.id, seq: event.durable.seq })
        }
        else if (previous && !previous.done && !previous.terminal) {
          this.changed(affected)
          previous.seq = event.durable.seq
          if (event.type === "session.execution.interrupted" || (event.type === "session.execution.failed" && event.data.error.type === "aborted")) previous.done = true
          else previous.terminal = event.type === "session.execution.failed" ? "error" : "ended"
        }
      }
      this.publish()
    })
  }

  click(sessionID: string, history?: HistoryTarget) { this.beginClick(sessionID, history).commit() }
  beginClick(sessionID: string, history?: HistoryTarget): NotificationClickLease {
    this.clearClick()
    const abort = new AbortController()
    const owner: ClickOwner = { sessionID, history: history ? { ...history } : undefined, route: this.route(), lease: undefined! }
    let committed = false
    const lease: NotificationClickLease = {
      signal: abort.signal,
      current: () => {
        try { return !abort.signal.aborted && !this.stopped && !this.options.signal.aborted && this.clickOwner === owner
          && owner.route !== undefined && this.route() === owner.route && !this.deletedSessions.has(sessionID) && !!this.context.data.session.get(sessionID)
          && (!owner.history || !this.deletedSessions.has(owner.history.session)) } catch { return false }
      },
      cancel: () => { abort.abort(); if (this.clickOwner === owner) { this.clickWait?.(); this.clickWait = undefined; this.clickOwner = undefined } },
      commit: () => { if (!committed && lease.current()) { committed = true; this.activateClick(owner) } },
    }
    owner.lease = lease; this.clickOwner = owner
    return lease
  }
  private route() {
    try { return JSON.stringify(this.context.ui.router.current()) } catch { return }
  }
  routeChanged() { if (this.clickOwner && this.route() !== this.clickOwner.route) this.clearClick() }
  private clearClick() { this.clickOwner?.lease.cancel(); this.clickWait?.(); this.clickWait = undefined }
  private activateClick(owner: ClickOwner) {
    this.guard(() => {
      if (!owner.lease.current()) { if (this.clickOwner === owner) this.clearClick(); return }
      // Public keymap mode, not a fabricated dialog depth/open property. Never
      // close native UI; only the latest click waits for base input ownership.
      if (this.context.keymap.mode.current() !== "base") {
        this.clickWait = this.clock.after(100, () => {
          if (this.clickOwner !== owner) return
          this.clickWait = undefined; this.activateClick(owner)
        })
        return
      }
      owner.route = JSON.stringify({ type: "session", sessionID: owner.sessionID })
      this.context.ui.router.navigate({ type: "session", sessionID: owner.sessionID })
      // Stock exposes session.sidebar.toggle, not an idempotent reveal or public
      // visibility state. Do not toggle blindly, even on an explicit click.
      if (owner.history && owner.lease.current()) {
        try { void Promise.resolve(this.options.openHistory?.(owner.sessionID, owner.history, owner.lease)).catch(() => {}) } catch {}
      }
    })
  }
  deleted(sessionID: string) {
    this.guard(() => {
      this.remember(this.deletedSessions, sessionID)
      if (this.clickOwner?.sessionID === sessionID || this.clickOwner?.history?.session === sessionID) this.clearClick()
      this.roots.delete(sessionID); this.executions.delete(sessionID)
      this.rootRevisions.delete(sessionID)
      this.visits.delete(sessionID)
      for (const [id, root] of this.ancestry) if (id === sessionID || root === sessionID) this.ancestry.delete(id)
      for (const [id, birth] of this.permissions) if (birth.sessionID === sessionID || (birth.target?.root ?? birth.root) === sessionID) this.resolve("permission", id, birth.sessionID)
      for (const [id, birth] of this.forms) if (birth.sessionID === sessionID || (birth.target?.root ?? birth.root) === sessionID) this.resolve("question", id, birth.sessionID)
      for (const [id, birth] of this.births) if (birth.sessionID === sessionID || birth.root === sessionID) this.births.delete(id)
      this.policy.deleted(sessionID)
      this.publish()
    })
  }
  checkpoint(): HostNotificationCheckpoint {
    const births = (kind: "permission" | "question", values: ReadonlyMap<string, Birth>) => new Map([...values].map(([id, birth]) => [id, {
      sessionID: birth.sessionID, received: birth.received, root: birth.target?.root ?? birth.root,
      announced: birth.target ? this.policy.announced(kind, id) : birth.announced,
    }]))
    return { client: this.options.client, location: { ...this.location }, sequence: this.sequence,
      roots: new Map(this.roots), visits: new Map(this.visits), permissions: births("permission", this.permissions),
      forms: births("question", this.forms), closed: new Set(this.closed), deleted: new Set(this.deletedSessions) }
  }
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.stopped = true
    this.clearClick(); this.abort.abort()
    this.options.signal.removeEventListener("abort", this.onAbort)
    this.cancelHealth?.()
    this.cancelFormHealth?.()
    this.formHealth.clear()
    this.roots.clear(); this.permissions.clear(); this.forms.clear(); this.births.clear(); this.executions.clear()
    this.rootRevisions.clear()
    this.visits.clear(); this.ancestry.clear(); this.retryAt.clear(); this.closed.clear(); this.deletedSessions.clear(); this.views = []
    this.disposal = Promise.allSettled([this.policy.dispose(), ...this.completionReads.values(),
      ...[...this.reads.values()].map(read => read.settled)]).then(() => {})
    return this.disposal
  }
}

/** Optional observers/backend failures cannot prevent runtime setup. */
export function setupHostNotifications(context: Plugin.Context, state: ViewerNotifications, options: HostNotificationOptions) {
  if (!state.notificationConfig.notify || options.signal.aborted) return
  try { return new HostNotifications(context, state, options) } catch { return }
}
