import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { setTimeout as wait } from "node:timers/promises"
import path from "node:path"
import type { Audio, AudioStream, AudioStreamBody, AudioStreamBodyOptions } from "@opentui/core"
import { bundledSoundKind, type NotificationKind } from "./notification-types.js"
import { withDeadline } from "./deadline.js"
import { MAX_SOUND_BYTES, normalizedSound, type NotificationPCM } from "./notification-codec.js"
import { actionable, NotificationQueue, notificationWait } from "./notification-queue.js"

export interface BundledSound { format: "mp3" | "wav"; data: string }
type ErrorEvents = { on(event: "error", listener: (error: Error) => void): unknown }
export type NotificationMixer = Pick<Audio, "start" | "dispose"> & ErrorEvents & {
  playStream(source: AudioStreamBody, options: AudioStreamBodyOptions): Promise<Pick<AudioStream, "closed" | "dispose"> & ErrorEvents>
}
export type NotificationMixerFactory = () => NotificationMixer | Promise<NotificationMixer>
const nativeMixer: NotificationMixerFactory = async () => (await import("@opentui/core")).Audio.create({ autoStart: false })
async function releaseNative(action: () => void) {
  // A cleanup failure is not proof that native work stopped. Keep its owner and
  // capacity until cleanup succeeds, even if a permanent failure keeps them forever.
  for (;;) { try { action(); return } catch { await wait(1000) } }
}
function nativeCancellation(failed: () => void) {
  const controller = new AbortController(), signal = controller.signal
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal)
  const listeners = new Map<EventListenerOrEventListenerObject, EventListener>()
  // Only this owned signal is adapted. EventTarget otherwise rethrows listener
  // failures outside abort(), where the opening promise cannot catch them.
  signal.addEventListener = (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
    if (!listener) return
    if (type !== "abort") return add(type, listener, options)
    let guarded = listeners.get(listener)
    if (!guarded) {
      guarded = event => {
        try {
          if (typeof listener === "function") listener.call(signal, event)
          else listener.handleEvent(event)
        } catch { failed() }
      }
      listeners.set(listener, guarded)
    }
    add(type, guarded, options)
  }
  signal.removeEventListener = (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
    if (listener) remove(type, type === "abort" ? listeners.get(listener) ?? listener : listener, options)
  }
  return controller
}
/** One configured sound of one format from the server, or null when that format is absent. */
export type ViewerSound = (kind: NotificationKind, signal: AbortSignal, format: "wav" | "mp3") => Promise<BundledSound | null>
declare const __REVIEW_SOUNDS__: Partial<Record<NotificationKind, BundledSound>>
const bundled = typeof __REVIEW_SOUNDS__ === "undefined" ? {} : __REVIEW_SOUNDS__

/** Bounded capture, bundled decoding, normalization and playback outside review budgets. */
export class NotificationAudio {
  private stopped = false
  private active = 0
  private playingRoots = new Set<string>()
  private preparing = 0
  private mixer?: NotificationMixer
  private unavailable = false
  private initialization?: Promise<NotificationMixer | undefined>
  private prepared = new Map<NotificationKind, Promise<NotificationPCM | undefined>>()
  private transactions = new Set<Promise<unknown>>()
  private abort = new AbortController()
  private preparations: (() => void)[] = []
  private plays = new NotificationQueue<{ root: string; attention: boolean; kind: NotificationKind; run(): void; cancel(): void }>(64, 64)
  private lastApproval = -Infinity
  private approvalStarting?: symbol
  private wake?: ReturnType<typeof setTimeout>
  constructor(private createMixer: NotificationMixerFactory = nativeMixer, private custom?: string | ViewerSound,
    private sounds: Partial<Record<NotificationKind, BundledSound>> = bundled,
    private io = { open }) {}
  private async capture(file: string, signal: AbortSignal) {
    const handle = await this.io.open(file, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      signal.throwIfAborted()
      const stat = await handle.stat()
      if (!stat.isFile() || !stat.size || stat.size > MAX_SOUND_BYTES) throw new Error("Invalid notification sound file")
      const bytes = Buffer.alloc(stat.size + 1)
      let size = 0
      while (size < bytes.length) {
        signal.throwIfAborted()
        const read = await handle.read(bytes, size, Math.min(65536, bytes.length - size), size)
        signal.throwIfAborted()
        if (!read.bytesRead) break
        size += read.bytesRead
      }
      if (size > stat.size) throw new Error("Notification sound changed during capture")
      return bytes.subarray(0, size)
    } finally { await handle.close() }
  }
  private async prepare(kind: NotificationKind, signal: AbortSignal) {
    let pcm: NotificationPCM | undefined
    // WAV first, then MP3, like the local directory. A sound that fails to decode never hides the next format.
    if (typeof this.custom === "function") for (const format of ["wav", "mp3"] as const) {
      signal.throwIfAborted()
      try {
        const sound = await this.custom(kind, signal, format)
        signal.throwIfAborted()
        if (!sound || sound.format !== format || typeof sound.data !== "string" || sound.data.length > 4 * Math.ceil(MAX_SOUND_BYTES / 3)) continue
        pcm = await normalizedSound(Buffer.from(sound.data, "base64"), format, signal)
        break
      } catch { signal.throwIfAborted() }
    }
    if (typeof this.custom === "string") for (const format of ["wav", "mp3"] as const) {
      signal.throwIfAborted()
      try {
        pcm = await normalizedSound(await this.capture(path.join(this.custom, `${kind}.${format}`), signal), format, signal)
        break
      }
      catch { signal.throwIfAborted() }
    }
    if (!pcm) {
      const sound = this.sounds[bundledSoundKind(kind)]
      if (!sound) return
      pcm = await normalizedSound(Buffer.from(sound.data, "base64"), sound.format, signal)
    }
    signal.throwIfAborted()
    return pcm
  }
  private async pcm(kind: NotificationKind, signal: AbortSignal) {
    // Bound the caller's entire wait, including time queued behind two physically
    // unsettled preparations. The shared preparation keeps its own I/O lease.
    const wait = (pending: Promise<NotificationPCM | undefined>) => withDeadline(signal, 2000,
      bounded => notificationWait(pending, bounded))
    const existing = this.prepared.get(kind)
    if (existing) return wait(existing)
    let yes!: (pcm: NotificationPCM | undefined) => void, no!: (error: unknown) => void
    const preparation = new Promise<NotificationPCM | undefined>((resolve, reject) => { yes = resolve; no = reject })
    this.prepared.set(kind, preparation)
    void preparation.catch(() => {})
    this.preparations.push(() => {
      this.preparing++ // Reserve synchronously, before withDeadline's callback.
      let worker: Promise<NotificationPCM | undefined> | undefined
      const wait = withDeadline(this.abort.signal, 2000, bounded => worker = this.prepare(kind, bounded))
      const transaction = (async () => {
        let failed = false
        try { yes(await wait) } catch (error) { failed = true; no(error) }
        finally {
          await worker?.catch(() => {})
          if (failed && this.prepared.get(kind) === preparation) this.prepared.delete(kind)
          this.preparing--; this.prepareNext()
        }
      })()
      this.transactions.add(transaction)
      void transaction.then(() => this.transactions.delete(transaction), () => this.transactions.delete(transaction))
    })
    this.prepareNext()
    // A resolved/canceled banner stops its playback wait, not a shared bounded
    // preparation that a following notification of the same kind still needs.
    return wait(preparation)
  }
  private prepareNext() { while (this.preparing < 2 && this.preparations.length) this.preparations.shift()!() }
  /** Decode/cache before desktop delivery, so a visible banner does not wait on WASM or file I/O. */
  async ready(kind: NotificationKind, parent: AbortSignal): Promise<boolean> {
    if (this.stopped || parent.aborted) return false
    try { return !!await this.pcm(kind, AbortSignal.any([parent, this.abort.signal])) }
    catch { return false }
  }
  play(kind: NotificationKind, parent: AbortSignal, root = kind as string, dispatched: () => void = () => {}): Promise<void> {
    if (this.stopped || parent.aborted) return Promise.resolve()
    const signal = AbortSignal.any([parent, this.abort.signal])
    return new Promise(resolve => {
      const finish = () => { signal.removeEventListener("abort", cancel); resolve() }
      const cancel = () => { if (this.plays.items.includes(job)) { this.plays.remove(job); finish() } }
      const job = { root, kind, attention: actionable(kind), cancel, run: () => {
        this.active++
        this.playingRoots.add(root)
        const reservation = kind === "approved" ? this.approvalStarting = Symbol() : undefined
        const worker = this.playNow(kind, signal, () => {
          if (reservation && this.approvalStarting === reservation) {
            this.lastApproval = performance.now(); this.approvalStarting = undefined; this.playNext()
          }
          dispatched()
        }).finally(() => {
          if (reservation && this.approvalStarting === reservation) this.approvalStarting = undefined
          this.active--; this.playingRoots.delete(root); finish(); this.playNext()
        })
        this.transactions.add(worker)
        void worker.then(() => this.transactions.delete(worker), () => this.transactions.delete(worker))
      } }
      signal.addEventListener("abort", cancel, { once: true })
      if (this.plays.items.length >= 64 || !this.plays.add(job)) { finish(); return }
      this.playNext()
    })
  }
  private playNext() {
    if (this.stopped) return
    while (this.active < 2) {
      const job = this.plays.take(value => !this.playingRoots.has(value.root)
        && (value.kind !== "approved" || (!this.approvalStarting && performance.now() - this.lastApproval >= 2000)))
      if (!job) {
        // Root ownership is released by actual stream settlement, not a timer.
        if (this.plays.items.some(value => !this.playingRoots.has(value.root)) && !this.approvalStarting && !this.wake) this.wake = setTimeout(() => { this.wake = undefined; this.playNext() },
          Math.max(1, 2000 - (performance.now() - this.lastApproval)))
        return
      }
      job.run()
    }
  }
  private async playNow(kind: NotificationKind, signal: AbortSignal, dispatched: () => void) {
    try {
      const pcm = await this.pcm(kind, signal)
      signal.throwIfAborted()
      if (!pcm) return
      const mixer = await (this.initialization ??= Promise.resolve().then(async () => {
        const mixer = this.mixer = await this.createMixer()
        mixer.on("error", () => {})
        return !this.stopped && mixer.start() ? mixer : undefined
      }).catch(() => undefined))
      signal.throwIfAborted()
      if (!mixer || this.unavailable) return
      signal = AbortSignal.any([signal, AbortSignal.timeout(12000)])
      let abortFailed = false
      const native = nativeCancellation(() => { abortFailed = true })
      let stream: Awaited<ReturnType<NotificationMixer["playStream"]>> | undefined
      let cancelling: Promise<void> | undefined
      const cancel = () => {
        if (stream) cancelling ??= releaseNative(() => stream!.dispose()).then(() => native.abort(signal.reason))
        else native.abort(signal.reason)
      }
      signal.addEventListener("abort", cancel, { once: true })
      try {
        if (signal.aborted) cancel()
        const source = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(pcm.data); controller.close() } })
        stream = await Promise.resolve().then(() => {
          native.signal.throwIfAborted()
          return mixer.playStream(source, {
            format: "pcm", sampleFormat: "f32le", sampleRate: pcm.sampleRate, channels: pcm.channels,
            volume: 0.8, signal: native.signal,
          })
        }).catch(async error => {
          const cancelled = native.signal.aborted && !abortFailed
            && (error === native.signal.reason || error instanceof Error && error.name === "AbortError")
          if (!cancelled) {
            this.unavailable = true
            await releaseNative(() => mixer.dispose())
          }
          throw error
        })
        stream.on("error", () => {})
        if (signal.aborted || this.unavailable) cancel()
        else dispatched()
      } finally {
        if (stream) {
          await stream.closed
          await cancelling
          await releaseNative(() => stream!.dispose())
        }
        signal.removeEventListener("abort", cancel)
      }
    } catch { /* Audio failures do not affect banners, review or approval. */ }
  }
  async dispose() {
    this.stopped = true; this.abort.abort()
    clearTimeout(this.wake)
    const cleanup = async () => {
      await this.initialization
      await releaseNative(() => this.mixer?.dispose())
      await Promise.allSettled([...this.prepared.values(), ...this.transactions])
    }
    // Retain the native owner until cleanup succeeds, even after the caller's budget.
    const worker = cleanup().catch(() => {})
    await withDeadline(new AbortController().signal, 2500, () => worker).catch(() => {})
  }
}
