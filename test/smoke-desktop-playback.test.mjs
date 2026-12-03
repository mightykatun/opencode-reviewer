import assert from "node:assert/strict"
import { test } from "node:test"
import { EventEmitter } from "node:events"
import { desktopPlaybackCase } from "../scripts/smoke-desktop-playback.mjs"

function stream() {
  let close
  return Object.assign(new EventEmitter(), {
    closed: new Promise(resolve => { close = resolve }),
    finish(event = "ended") { this.emit(event, new Error("Native stream failed")); close() },
  })
}

test("native ended plus closure and measurement complete one logical sound", async () => {
  const playback = desktopPlaybackCase("approved"), native = stream()
  playback.observe(native, Promise.resolve())
  const waiting = playback.wait()
  native.finish()
  assert.deepEqual(await waiting, { kind: "approved", closed: true, ended: true, measured: true, success: true })
})

test("resolved closure after error or cancellation never counts as success", async () => {
  for (const event of ["error", "disposed"]) {
    const playback = desktopPlaybackCase("attention"), native = stream()
    playback.observe(native, Promise.resolve())
    native.finish(event)
    await assert.rejects(playback.wait(), /Desktop playback failed/)
    assert.equal(playback.report().closed, true)
    assert.equal(playback.report().success, false)
  }
  const missing = desktopPlaybackCase("error")
  await assert.rejects(missing.complete(), /Desktop playback failed/)
  await assert.rejects(missing.wait(1), /Desktop playback timed out/)
})

test("ended alone cannot release a physically unsettled stream", async () => {
  const playback = desktopPlaybackCase("ended"), native = stream()
  playback.observe(native, Promise.resolve())
  native.emit("ended")
  await assert.rejects(playback.wait(1), /Desktop playback timed out/)
  native.finish()
  assert.equal((await playback.complete()).success, true)
})

test("closure owns pending measurement, including measurement failure", async () => {
  const playback = desktopPlaybackCase("question"), native = stream()
  let rejectMeasurement
  playback.observe(native, new Promise((_, reject) => { rejectMeasurement = reject }))
  native.finish()
  await assert.rejects(playback.wait(1), /Desktop playback timed out/)
  rejectMeasurement(new Error("Invalid normalized samples"))
  await assert.rejects(playback.complete(), /Desktop playback failed:.*Invalid normalized samples/)
})

test("an error event cannot be concealed by a later ended event", async () => {
  const playback = desktopPlaybackCase("unsafe"), native = stream()
  playback.observe(native, Promise.resolve())
  native.emit("error", new Error("Native stream failed"))
  native.finish()
  await assert.rejects(playback.complete(), /Desktop playback failed:.*Native stream failed/)
})
