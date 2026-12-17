import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { setImmediate as settle } from "node:timers/promises"
import { EventEmitter } from "node:events"
import { LinuxNotifications } from "../src/notification-linux.js"
import { NotificationAudio, type NotificationMixer } from "../src/notification-audio.js"
import { gnomeTerminalIdentity, activateGnomeTerminal } from "../src/notification-terminal.js"
import { OwnedNotificationProcesses, type NotificationProcesses, type ProcessResult } from "../src/notification-process.js"
import { fixtureWav } from "./notification-fixtures.js"
import type { HistoryTarget } from "../src/history-records.js"
import { NotificationPolicy } from "../src/notification-policy.js"
import { parseNotificationConfig } from "../src/notification-config.js"

const identity = { service: ":1.123", screen: "00000000-0000-0000-0000-000000000001" }
const message = { kind: "attention" as const, title: "Session needs attention", body: "<root>&\u001b", sessionID: "root", banner: true, sound: false }
function fakeProcesses() {
  const calls: { command: string; args: readonly string[]; line?: (line: string) => void; finish(result: ProcessResult): void; signal: AbortSignal }[] = []
  const processes: NotificationProcesses = {
    start(command, args, _ms, signal, line) {
      if (signal.aborted) return
      let finish!: (result: ProcessResult) => void
      const result = new Promise<ProcessResult>(resolve => { finish = resolve })
      const call = { command, args, line, finish, signal }; calls.push(call)
      signal.addEventListener("abort", () => finish({ code: null, stdout: "" }), { once: true })
      if (command === "gdbus") finish({ code: 0, stdout: args.includes("org.gnome.Shell.SearchProvider2.GetSubsearchResultSet") ? `(['${identity.screen}'],)` : "()" })
      return { result, cancel: () => finish({ code: null, stdout: "" }) }
    }, dispose() { for (const call of calls) call.finish({ code: null, stdout: "" }) },
  }
  return { processes, calls }
}

function fakeMixer(automatic = true, cooperative = true) {
  const calls: { data: Buffer; options: Parameters<NotificationMixer["playStream"]>[1]; finish(error?: Error): void }[] = []
  let created = 0, disposed = 0
  const mixer = Object.assign(new EventEmitter(), {
    start(): boolean { assert.equal(mixer.listenerCount("error"), 1); return true },
    async playStream(source: Parameters<NotificationMixer["playStream"]>[0], options: Parameters<NotificationMixer["playStream"]>[1]) {
      const chunks: Uint8Array[] = []
      for await (const chunk of source) chunks.push(chunk)
      let resolve!: () => void
      const stream = Object.assign(new EventEmitter(), {
        closed: new Promise<void>(yes => { resolve = yes }),
        dispose() { resolve() },
      })
      const finish = (error?: Error) => { if (error) stream.emit("error", error); resolve() }
      calls.push({ data: Buffer.concat(chunks), options, finish })
      if (cooperative) options.signal?.addEventListener("abort", () => finish(), { once: true })
      if (automatic) setImmediate(finish)
      return stream
    },
    dispose() { disposed++; for (const call of calls) call.finish() },
  })
  return { calls, mixer, factory: () => { created++; return mixer }, counts: () => ({ created, disposed }) }
}

for (const failure of ["create", "start"] as const) test(`native ${failure} failure is cached and leaves banners working`, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "reviewer-native-failure-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(path.join(directory, "attention.wav"), fixtureWav())
  const native = fakeMixer(), processes = fakeProcesses()
  let creates = 0
  const factory = () => {
    creates++
    if (failure === "create") throw new Error("Native library unavailable")
    native.mixer.start = () => { native.mixer.emit("error", new Error("No audio device")); return false }
    return native.factory()
  }
  const backend = new LinuxNotifications({ notify: true, notifySound: true, notificationSoundDirectory: directory },
    () => {}, processes.processes, null, undefined, undefined, factory)
  t.after(() => backend.dispose())
  for (let i = 0; i < 2; i++) {
    await backend.show({ ...message, sound: true }, new AbortController().signal)
    processes.calls[i]!.line!(String(i + 1))
    await settle()
  }
  assert.equal(creates, 1)
  assert.equal(native.calls.length, 0)
  assert.deepEqual(processes.calls.map(call => call.command), ["notify-send", "notify-send"])
})

test("stream errors remain isolated and closure owns the playback slot", async () => {
  const native = fakeMixer(false, false)
  const audio = new NotificationAudio(native.factory, undefined, {
    attention: { format: "wav", data: fixtureWav().toString("base64") },
  })
  let closed = false
  await audio.ready("attention", new AbortController().signal)
  const pending = audio.play("attention", new AbortController().signal).then(() => { closed = true })
  await settle()
  assert.equal(closed, false)
  native.calls[0]!.finish(new Error("Native decoder failed"))
  await pending
  assert.equal(closed, true)
  await audio.dispose()
})

test("native cleanup failures retain the stream slot and mixer until cleanup succeeds", async () => {
  const native = fakeMixer(false)
  const open = native.mixer.playStream.bind(native.mixer)
  let streamCleanups = 0, mixerCleanups = 0
  native.mixer.playStream = async (...args) => {
    const stream = await open(...args)
    const dispose = stream.dispose.bind(stream)
    stream.dispose = () => { if (++streamCleanups === 1) throw new Error("Stream busy"); dispose() }
    return stream
  }
  native.mixer.dispose = () => { if (++mixerCleanups === 1) throw new Error("Mixer busy") }
  const audio = new NotificationAudio(native.factory, undefined, {
    attention: { format: "wav", data: fixtureWav().toString("base64") },
  })
  await audio.ready("attention", new AbortController().signal)
  const first = audio.play("attention", new AbortController().signal, "root")
  await settle()
  native.calls[0]!.finish()
  const second = audio.play("attention", new AbortController().signal, "root")
  await settle()
  assert.equal(native.calls.length, 1, "closed alone cannot release failed native cleanup")
  await first
  await settle()
  assert.equal(native.calls.length, 2)
  native.calls[1]!.finish()
  await second
  await audio.dispose()
  assert.equal(mixerCleanups, 2)
})

test("cancellation retries failed native disposal before forwarding abort and releasing ownership", async () => {
  const native = fakeMixer(false)
  const open = native.mixer.playStream.bind(native.mixer)
  let disposals = 0
  native.mixer.playStream = async (...args) => {
    const stream = await open(...args), dispose = stream.dispose.bind(stream)
    stream.dispose = () => { if (++disposals === 1) throw new Error("Native cleanup failed"); dispose() }
    return stream
  }
  const audio = new NotificationAudio(native.factory, undefined, {
    attention: { format: "wav", data: fixtureWav().toString("base64") },
  })
  const abort = new AbortController()
  await audio.ready("attention", abort.signal)
  let settled = false
  const pending = audio.play("attention", abort.signal).then(() => { settled = true })
  await settle()
  abort.abort(); await settle()
  assert.equal(settled, false)
  assert.equal(disposals, 1)
  assert.equal(native.calls[0]!.options.signal!.aborted, false)
  await pending
  assert.equal(native.calls[0]!.options.signal!.aborted, true)
  await audio.dispose()
})

test("a rejected stream open retains its mixer until cleanup succeeds and fences later playback", async () => {
  const native = fakeMixer()
  let opens = 0, disposals = 0
  native.mixer.playStream = async () => { opens++; throw new Error("Open failed with retained native child") }
  native.mixer.dispose = () => { if (++disposals === 1) throw new Error("Child still owned") }
  const audio = new NotificationAudio(native.factory, undefined, {
    attention: { format: "wav", data: fixtureWav().toString("base64") },
  })
  const signal = new AbortController().signal
  await audio.ready("attention", signal)
  let settled = false
  const first = audio.play("attention", signal).then(() => { settled = true })
  await settle()
  assert.equal(settled, false)
  assert.equal(disposals, 1)
  const second = audio.play("attention", signal)
  await Promise.all([first, second])
  assert.equal(disposals, 2)
  assert.equal(opens, 1)
  await audio.dispose()
})

test("cancellation reaches a pending open and later sounds keep the shared mixer", async () => {
  const native = fakeMixer(), open = native.mixer.playStream.bind(native.mixer)
  let opening!: AbortSignal, finish!: () => void, opens = 0, settled = false, dispatched = 0
  native.mixer.playStream = (source, options) => {
    if (++opens > 1) return open(source, options)
    opening = options.signal!
    return new Promise((_, reject) => {
      finish = () => reject(new DOMException("Opening cancelled", "AbortError"))
      const removed = () => { throw new Error("Removed abort listener ran") }
      opening.addEventListener("abort", removed)
      opening.removeEventListener("abort", removed)
    })
  }
  const audio = new NotificationAudio(native.factory, undefined, {
    attention: { format: "wav", data: fixtureWav().toString("base64") },
  })
  const abort = new AbortController()
  await audio.ready("attention", abort.signal)
  const first = audio.play("attention", abort.signal, "root", () => { dispatched++ }).then(() => { settled = true })
  try {
    await settle()
    assert.ok(opening)
    abort.abort()
    assert.equal(opening.aborted, true)
    await settle()
    assert.equal(settled, false, "Abort cannot release an open before physical settlement")
    assert.equal(native.counts().disposed, 0)
    const next = audio.play("attention", new AbortController().signal, "root")
    await settle()
    assert.equal(opens, 1)
    finish()
    await Promise.all([first, next])
    assert.equal(opens, 2)
    assert.equal(dispatched, 0)
    assert.deepEqual(native.counts(), { created: 1, disposed: 0 })
  } finally {
    finish()
    await first
    await audio.dispose()
  }
})

test("a native abort cleanup exception during open is contained and retains failed cleanup ownership", async () => {
  const native = fakeMixer()
  let opening!: AbortSignal, disposals = 0
  native.mixer.playStream = (_source, options) => {
    opening = options.signal!
    return new Promise((_, reject) => {
      opening.addEventListener("abort", () => {
        reject(new DOMException("Opening cancelled", "AbortError"))
        throw new Error("Native stream disposal failed")
      }, { once: true })
    })
  }
  native.mixer.dispose = () => { if (++disposals === 1) throw new Error("Native child still owned") }
  const audio = new NotificationAudio(native.factory, undefined, {
    attention: { format: "wav", data: fixtureWav().toString("base64") },
  })
  const abort = new AbortController()
  await audio.ready("attention", abort.signal)
  let settled = false
  const pending = audio.play("attention", abort.signal).then(() => { settled = true })
  await settle()
  abort.abort(); await settle()
  assert.equal(opening.aborted, true)
  assert.equal(settled, false)
  assert.equal(disposals, 1)
  await pending
  assert.equal(disposals, 2)
  await audio.dispose()
})

test("a late stream handle after cancellation is disposed without a dispatch or mixer retirement", async () => {
  const native = fakeMixer(false, false)
  let provide!: (stream: Awaited<ReturnType<typeof native.mixer.playStream>>) => void
  let opening!: AbortSignal, closed!: () => void, disposals = 0, dispatched = 0
  native.mixer.playStream = (_source, options) => {
    opening = options.signal!
    return new Promise(resolve => { provide = resolve })
  }
  const stream = Object.assign(new EventEmitter(), {
    closed: new Promise<void>(resolve => { closed = resolve }),
    dispose() { disposals++ },
  })
  const audio = new NotificationAudio(native.factory, undefined, {
    attention: { format: "wav", data: fixtureWav().toString("base64") },
  })
  const abort = new AbortController()
  await audio.ready("attention", abort.signal)
  let settled = false
  const pending = audio.play("attention", abort.signal, "root", () => { dispatched++ }).then(() => { settled = true })
  await settle()
  abort.abort(); await settle()
  assert.equal(opening.aborted, true)
  assert.equal(settled, false)
  provide(stream); await settle()
  assert.equal(disposals, 1)
  assert.equal(settled, false, "The returned handle still owns physical stream closure")
  closed(); await pending
  assert.equal(dispatched, 0)
  assert.equal(native.counts().disposed, 0)
  await audio.dispose()
})

test("Linux banners are transient, normal, silent by default desktop sound, separate IDs, escaped bodies and bounded click targets", async () => {
  const f = fakeProcesses(), clicks: string[] = []
  const backend = new LinuxNotifications({ notify: true, notifySound: false }, id => clicks.push(id), f.processes, identity)
  const abort = new AbortController()
  const handle = await backend.show(message, abort.signal)
  const call = f.calls[0]!
  assert.equal(call.command, "notify-send")
  assert.ok(call.args.includes("--transient")); assert.ok(call.args.includes("--urgency=normal"))
  assert.ok(call.args.includes("--expire-time=-1")); assert.ok(call.args.includes("--hint=boolean:suppress-sound:true"))
  assert.ok(call.args.includes("--hint=string:desktop-entry:org.gnome.Terminal"))
  const icon = call.args.find(arg => arg.startsWith("--icon="))!.slice(7)
  assert.ok(call.args.includes(`--hint=string:image-path:${icon}`), "status image must survive GNOME's source-icon override")
  assert.equal(path.basename(icon), "attention.png")
  assert.equal((await readFile(icon)).subarray(0, 8).toString("hex"), "89504e470d0a1a0a")
  assert.ok(!call.args.some(arg => arg.startsWith("--replace-id")))
  assert.equal(call.args.at(-2), "Opencode (<root>&)")
  assert.equal(call.args.at(-1), "Session needs attention")
  call.line!("42"); call.line!("default")
  call.line!("(notify-send:123): libnotify-DEBUG: 12:00:00.000: Activation Token: fixture-token_TIME1234")
  call.finish({ code: 0, stdout: "42\ndefault\n" }); await settle()
  assert.deepEqual(clicks, ["root"])
  assert.ok(f.calls.some(c => c.args.includes("org.gnome.Shell.SearchProvider2.ActivateResult")))
  assert.ok(f.calls.some(c => c.args.includes("org.gtk.Application.Activate") && c.args.at(-1)?.includes("fixture-token_TIME1234")))
  handle!.close(); await settle()
  await backend.dispose()
})

test("notify-send backslash decoding cannot turn literal session titles into markup or controls", async () => {
  const f = fakeProcesses()
  const backend = new LinuxNotifications({ notify: true, notifySound: false }, () => {}, f.processes, null)
  await backend.show({ ...message, body: "literal \\074b\\076 \\033 title" }, new AbortController().signal)
  assert.equal(f.calls[0]?.args.at(-2), "Opencode (literal \\\\074b\\\\076 \\\\033 title)")
  assert.equal(f.calls[0]?.args.at(-1), "Session needs attention")
  await backend.dispose()
})

test("approval actions keep per-banner history identity through out-of-order desktop activation", async () => {
  const f = fakeProcesses(), clicks: { sessionID: string; history?: HistoryTarget }[] = []
  const backend = new LinuxNotifications({ notify: true, notifySound: false },
    (sessionID, history) => clicks.push({ sessionID, history }), f.processes, identity)
  const first = { ...message, kind: "approved" as const, history: { session: "child", permission: "first" } }
  await backend.show(first, new AbortController().signal)
  await backend.show({ ...first, history: { session: "child", permission: "second" } }, new AbortController().signal)
  first.history.permission = "changed-after-delivery"
  const banners = f.calls.filter(call => call.command === "notify-send")
  for (const i of [1, 0]) {
    assert.ok(banners[i]!.args.includes("--action=default=Open review"))
    banners[i]!.line!(String(42 + i)); banners[i]!.line!("default")
    banners[i]!.finish({ code: 0, stdout: "" }); await settle()
  }
  assert.deepEqual(clicks, ["second", "first"].map(permission => ({ sessionID: "root", history: { session: "child", permission } })))
  assert.ok(f.calls.some(call => call.args.includes("org.gnome.Shell.SearchProvider2.ActivateResult")))
  await backend.dispose()
})

test("late notification IDs are withdrawn after resolution; late clicks cannot navigate", async () => {
  const f = fakeProcesses(), clicks: string[] = []
  const backend = new LinuxNotifications({ notify: true, notifySound: false }, id => clicks.push(id), f.processes, identity)
  const abort = new AbortController()
  await backend.show(message, abort.signal); abort.abort()
  f.calls[0]!.line!("43"); f.calls[0]!.line!("default"); await settle()
  assert.equal(clicks.length, 0)
  assert.ok(f.calls.some(c => c.args.at(-1) === "43"))
  await backend.dispose()
})

test("unsupported terminals still notify without actions; non-Linux never starts desktop processes", async () => {
  const f = fakeProcesses()
  const backend = new LinuxNotifications({ notify: true, notifySound: false }, () => {}, f.processes, null)
  await backend.show(message, new AbortController().signal)
  assert.ok(!f.calls[0]!.args.some(arg => arg.startsWith("--action")))
  await backend.dispose()
  const other = new LinuxNotifications({ notify: true, notifySound: false }, () => {}, f.processes, identity, "darwin")
  const before = f.calls.length
  assert.equal(await other.show(message, new AbortController().signal), undefined)
  assert.equal(f.calls.length, before); await other.dispose()
})

test("terminal identity rejects multiplexed, remote, malformed or stale targets without guessing", async () => {
  const env = { GNOME_TERMINAL_SERVICE: identity.service, GNOME_TERMINAL_SCREEN: `/org/gnome/Terminal/screen/${identity.screen.replaceAll("-", "_")}` }
  assert.deepEqual(gnomeTerminalIdentity(env), identity)
  for (const override of [{ TMUX: "pane" }, { STY: "screen" }, { SSH_TTY: "remote" }, { GNOME_TERMINAL_SERVICE: "bad;command" }, { GNOME_TERMINAL_SCREEN: "unknown" }]) {
    assert.equal(gnomeTerminalIdentity({ ...env, ...override }), undefined)
  }
  const f = fakeProcesses()
  assert.equal(await activateGnomeTerminal(f.processes, undefined, new AbortController().signal), false)
  assert.equal(f.calls.length, 0)
  const stale: NotificationProcesses = { start: () => ({ result: Promise.resolve({ code: 0, stdout: "([], )" }), cancel() {} }), dispose() {} }
  assert.equal(await activateGnomeTerminal(stale, identity, new AbortController().signal), false)
})

test("custom WAV and per-file bundled fallback feed owned Float32 PCM without changing the source", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "reviewer-audio-test-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const wav = fixtureWav()
  await writeFile(path.join(directory, "attention.wav"), wav)
  await writeFile(path.join(directory, "error.wav"), "not audio")
  const f = fakeMixer()
  const audio = new NotificationAudio(f.factory, directory, { error: { format: "wav", data: wav.toString("base64") } })
  const signal = new AbortController().signal
  await audio.play("attention", signal)
  assert.deepEqual(await readFile(path.join(directory, "attention.wav")), wav)
  await audio.play("error", signal)
  assert.deepEqual(f.calls[0]!.data, f.calls[1]!.data)
  assert.deepEqual(f.calls.map(call => call.options.volume), [0.8, 0.8])
  assert.equal(f.calls[0]!.data.length, (wav.length - 44) * 2)
  assert.equal(f.calls[0]!.options.sampleRate, 16000)
  assert.equal(f.calls[0]!.options.channels, 1)
  assert.equal(f.calls[0]!.options.format, "pcm")
  assert.equal(f.calls[0]!.options.sampleFormat, "f32le")
  await audio.dispose()
  assert.deepEqual(f.counts(), { created: 1, disposed: 1 })
})

test("viewer sound bytes are selected by kind and null uses the bundled default", async t => {
  const f = fakeMixer()
  const requested: string[] = []
  const bundled = { format: "wav" as const, data: fixtureWav(500, 800).toString("base64") }
  const remote = { format: "wav" as const, data: fixtureWav(1200, 1600).toString("base64") }
  const audio = new NotificationAudio(f.factory, async (kind, _signal, format) => {
    requested.push(`${kind}:${format}`)
    return kind === "steered" && format === "wav" ? remote : null
  }, { ended: bundled })
  t.after(() => audio.dispose())
  const signal = new AbortController().signal
  await audio.play("steered", signal)
  await audio.play("ended", signal)
  // WAV is asked first. A WAV answer ends the search, a null answer asks for MP3 before the bundled default.
  assert.deepEqual(requested, ["steered:wav", "ended:wav", "ended:mp3"])
  const [custom, fallback] = f.calls.map(call => call.data)
  assert.ok(custom && fallback && custom.byteLength > fallback.byteLength)
})

test("a viewer sound that fails to decode never hides the next format", async t => {
  const f = fakeMixer()
  const requested: string[] = []
  const mp3 = (await readFile(new URL("../sounds/approved.mp3", import.meta.url))).toString("base64")
  const audio = new NotificationAudio(f.factory, async (kind, _signal, format) => {
    requested.push(`${kind}:${format}`)
    if (format === "wav") return { format: "wav", data: Buffer.from("RIFF not a wave file").toString("base64") }
    return { format: "mp3", data: mp3 }
  }, { approved: { format: "wav", data: fixtureWav(500, 800).toString("base64") } })
  t.after(() => audio.dispose())
  await audio.play("approved", new AbortController().signal)
  assert.deepEqual(requested, ["approved:wav", "approved:mp3"])
  assert.equal(f.calls.length, 1)
  const played = f.calls[0]!.data
  assert.ok(played.byteLength > fixtureWav(500, 800).byteLength, "the decoded custom MP3 played, not the bundled default")
})

test("invalid sounds stay isolated and mute never creates a native engine", async () => {
  const f = fakeProcesses(), native = fakeMixer()
  const audio = new NotificationAudio(native.factory, "/nonexistent", { attention: { format: "wav", data: "bad" } })
  await audio.play("attention", new AbortController().signal)
  assert.equal(f.calls.length, 0); await audio.dispose()
  const backend = new LinuxNotifications({ notify: true, notifySound: false }, () => {}, f.processes, identity, undefined, undefined, native.factory)
  await backend.show(message, new AbortController().signal); f.calls[0]!.line!("99"); await settle()
  assert.equal(native.counts().created, 0); await backend.dispose()
})

test("audio is normalized before the banner is dispatched; delivery starts cached low-latency playback", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "reviewer-sync-audio-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(path.join(directory, "attention.wav"), fixtureWav(1000, 160000))
  const f = fakeProcesses(), native = fakeMixer()
  const backend = new LinuxNotifications({ notify: true, notifySound: true, notificationSoundDirectory: directory },
    () => {}, f.processes, null, undefined, undefined, native.factory)
  t.after(() => backend.dispose())
  await backend.show({ ...message, sound: true }, new AbortController().signal)
  assert.deepEqual(f.calls.map(c => c.command), ["notify-send"], "preparation must not play early")
  // Prove the post-delivery path does not re-open or decode the custom source.
  await rm(path.join(directory, "attention.wav"))
  f.calls[0]!.line!("51")
  await settle()
  const playback = native.calls[0]
  assert.ok(playback, "cached playback must dispatch without post-banner preparation")
  assert.equal(playback.data.length, 160000 * 4)
})

test("resolution during audio preparation cannot emit a stale banner or sound", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "reviewer-canceled-audio-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(path.join(directory, "attention.wav"), fixtureWav(1000, 160000))
  const f = fakeProcesses(), abort = new AbortController()
  const backend = new LinuxNotifications({ notify: true, notifySound: true, notificationSoundDirectory: directory },
    () => {}, f.processes, null)
  const pending = backend.show({ ...message, sound: true }, abort.signal)
  abort.abort()
  assert.equal(await pending, undefined)
  assert.equal(f.calls.length, 0)
  await backend.dispose()
})

test("a canceled banner cannot poison the shared preparation needed by the next attention sound", async () => {
  const f = fakeMixer()
  const audio = new NotificationAudio(f.factory, undefined, {
    attention: { format: "wav", data: fixtureWav(1000, 160000).toString("base64") },
  })
  const first = new AbortController()
  const abandoned = audio.play("attention", first.signal)
  await settle(); first.abort()
  await Promise.all([abandoned, audio.play("attention", new AbortController().signal)])
  assert.equal(f.calls.length, 1)
  await audio.dispose()
})

test("owned processes preserve argv, consume spawn failure, cap output and force-kill aborted jobs", async () => {
  const processes = new OwnedNotificationProcesses()
  const signal = new AbortController().signal
  const literal = "space ; $(not-executed)"
  const task = processes.start(process.execPath, ["-e", "process.stdout.write(process.argv[1])", literal], 1000, signal)!
  assert.deepEqual(await task.result, { code: 0, stdout: literal })
  const missing = processes.start("/nonexistent/desktop-utility", [], 1000, signal)!
  assert.notEqual((await missing.result).code, 0)
  const large = processes.start(process.execPath, ["-e", "process.stdout.write('x'.repeat(100000))"], 1000, signal)!
  assert.ok((await large.result).stdout.length <= 16384)
  const abort = new AbortController()
  const stalled = processes.start(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)"], 1000, abort.signal,
    line => { if (line === "ready") abort.abort() })!
  assert.equal((await stalled.result).code, null)
  processes.dispose(); assert.equal(processes.start(process.execPath, [], 1000, signal), undefined)
})

test("sound-only uses normalized audio without notify-send, icons, activation or desktop acknowledgements", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "reviewer-sound-only-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(path.join(directory, "question.wav"), fixtureWav())
  const f = fakeProcesses(), native = fakeMixer(), clicks: string[] = []
  const backend = new LinuxNotifications({ notify: true, notifySound: true, notificationSoundDirectory: directory },
    id => clicks.push(id), f.processes, identity, undefined, undefined, native.factory)
  t.after(() => backend.dispose())
  const handle = await backend.show({ ...message, kind: "question", banner: false, sound: true }, new AbortController().signal)
  await handle?.closed
  assert.equal(f.calls.length, 0)
  assert.equal(native.calls.length, 1)
  assert.deepEqual(clicks, [])
  const silent = await backend.show({ ...message, banner: false, sound: false }, new AbortController().signal)
  assert.equal(silent, undefined); assert.equal(native.calls.length, 1)
})

test("sound-only preparation and active playback remain owned by resolution and disposal", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "reviewer-sound-only-abort-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(path.join(directory, "unsafe.wav"), fixtureWav(1000, 160000))
  const native = fakeMixer(false), processes = fakeProcesses()
  const backend = new LinuxNotifications({ notify: true, notifySound: true, notificationSoundDirectory: directory },
    () => {}, processes.processes, null, undefined, undefined, native.factory)
  t.after(() => backend.dispose())
  const cancelled = new AbortController()
  const first = await backend.show({ ...message, kind: "unsafe", banner: false, sound: true }, cancelled.signal)
  cancelled.abort(); await first?.closed
  assert.equal(native.calls.length, 0)
  const second = await backend.show({ ...message, kind: "unsafe", banner: false, sound: true }, new AbortController().signal)
  const firstDeadline = performance.now() + 2000
  while (!native.calls.length && performance.now() < firstDeadline) await settle()
  assert.equal(native.calls.length, 1, "normalized playback must start within its preparation budget")
  second?.close(); await second?.closed; assert.equal(native.calls[0]!.options.signal!.aborted, true)
  const third = await backend.show({ ...message, kind: "unsafe", banner: false, sound: true }, new AbortController().signal)
  const secondDeadline = performance.now() + 2000
  while (native.calls.length < 2 && performance.now() < secondDeadline) await settle()
  assert.equal(native.calls.length, 2, "cached playback must start")
  await backend.dispose(); await third?.closed; assert.equal(native.calls[1]!.options.signal!.aborted, true)
})

test("W4: actionable sound waits behind two held streams without being lost", async () => {
  const f = fakeMixer(false)
  const sound = (frames: number) => ({ format: "wav" as const, data: fixtureWav(1000, frames).toString("base64") })
  const audio = new NotificationAudio(f.factory, undefined, { approved: sound(800), ended: sound(1600), unsafe: sound(2400) })
  const signal = new AbortController().signal
  await audio.ready("approved", signal); await audio.ready("ended", signal); await audio.ready("unsafe", signal)
  const first = audio.play("approved", signal), second = audio.play("ended", signal)
  await settle()
  const third = audio.play("unsafe", signal)
  await settle(); assert.equal(f.calls.length, 2)
  f.calls[0]!.finish(); f.calls[1]!.finish(); await settle()
  assert.deepEqual(f.calls.map(call => call.data.length), [800 * 4, 1600 * 4, 2400 * 4])
  f.calls[2]!.finish(); await Promise.all([first, second, third]); await audio.dispose()
})

test("W4: action receipt, not delayed notify-send EOF, owns latest navigation", async () => {
  const f = fakeProcesses(), clicks: string[] = []
  const backend = new LinuxNotifications({ notify: true, notifySound: false }, id => clicks.push(id), f.processes, identity)
  await backend.show({ ...message, sessionID: "old" }, new AbortController().signal)
  await backend.show({ ...message, sessionID: "new" }, new AbortController().signal)
  const banners = f.calls.filter(c => c.command === "notify-send")
  banners[0]!.line!("41"); banners[0]!.line!("default")
  banners[1]!.line!("42"); banners[1]!.line!("default")
  banners[1]!.finish({ code: 0, stdout: "" }); await settle()
  banners[0]!.finish({ code: 0, stdout: "" }); await settle()
  assert.deepEqual(clicks, ["new"])
  await backend.dispose()
})

for (const outcome of ["play", "resolution", "preemption", "deletion", "disposal"] as const) test(`policy/backend sound-only contention: ${outcome}`, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "reviewer-audio-contention-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  for (const [i, kind] of ["approved", "ended", "question"].entries()) {
    await writeFile(path.join(directory, kind + ".wav"), fixtureWav(1000, 800 * (i + 1)))
  }
  const native = fakeMixer(false), processes = fakeProcesses()
  const config = parseNotificationConfig({ notificationSoundDirectory: directory, staleReminderSeconds: 0,
    notifications: { approved: { banner: false, sound: true }, ended: { banner: false }, question: { banner: false } } })
  const backend = new LinuxNotifications(config, () => {}, processes.processes, null, undefined, undefined, native.factory)
  const policy = new NotificationPolicy(config, true, backend)
  t.after(() => policy.dispose())
  const target = { root: "root", sessionID: "root", title: "Fixture" }
  policy.approved({ id: "p", sessionID: "root", action: "shell", resources: [] }, target)
  policy.turn("ended", "turn", { root: "other", sessionID: "other", title: "Other session" })
  const deadline = performance.now() + 2000
  while (native.calls.length < 2 && performance.now() < deadline) await settle()
  assert.equal(native.calls.length, 2)
  policy.pending(new Map([["root", { kind: "question", id: "q" }]])); policy.question("q", target, true)
  await settle(); assert.equal(native.calls.length, 2)
  if (outcome === "resolution") policy.resolved("question", "q")
  if (outcome === "preemption") policy.pending(new Map([["root", { kind: "permission", id: "earlier" }]]))
  if (outcome === "deletion") policy.deleted("root")
  const disposing = outcome === "disposal" ? policy.dispose() : undefined
  native.calls[0]!.finish(); native.calls[1]!.finish()
  const end = performance.now() + 2000
  if (outcome === "play") while (native.calls.length < 3 && performance.now() < end) await settle()
  else await settle()
  assert.equal(native.calls.length, outcome === "play" ? 3 : 2)
  assert.equal(native.calls.some(call => call.data.length === 2400 * 4), outcome === "play")
  native.calls[2]?.finish(); await disposing
})

test("a newer action aborts an old held activation before any old navigation", async () => {
  const f = fakeProcesses(), clicks: string[] = []
  const start = f.processes.start
  let release!: () => void, oldSignal!: AbortSignal, held = false
  f.processes.start = (command, args, ms, signal, line) => {
    if (!held && args.includes("org.gnome.Shell.SearchProvider2.GetSubsearchResultSet")) {
      held = true; oldSignal = signal
      const result = new Promise<ProcessResult>(resolve => { release = () => resolve({ code: 0, stdout: `(['${identity.screen}'],)` }) })
      return { result, cancel() {} }
    }
    return start(command, args, ms, signal, line)
  }
  const backend = new LinuxNotifications({ notify: true, notifySound: false }, id => clicks.push(id), f.processes, identity)
  for (const sessionID of ["old", "new"]) await backend.show({ ...message, sessionID }, new AbortController().signal)
  const banners = f.calls.filter(c => c.command === "notify-send")
  banners[0]!.line!("41"); banners[0]!.line!("default"); banners[0]!.finish({ code: 0, stdout: "" }); await settle()
  banners[1]!.line!("42"); banners[1]!.line!("default"); banners[1]!.finish({ code: 0, stdout: "" }); await settle()
  assert.equal(oldSignal.aborted, true); assert.deepEqual(clicks, [])
  release(); await settle(); assert.deepEqual(clicks, ["new"])
  await backend.dispose()
})
