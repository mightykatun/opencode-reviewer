import assert from "node:assert/strict"

/** One native stream, whose error event and actual closure both determine success. */
export function desktopPlaybackCase(kind) {
  const state = { kind, closed: false, ended: false, measured: false }
  let pending
  let finished
  const terminal = new Promise(resolve => { finished = resolve })
  const report = () => ({ ...state, success: state.closed && state.ended && state.measured && !state.error && !state.measurementError })
  const complete = async () => {
    await pending
    const result = report()
    assert.ok(result.success, `Desktop playback failed: ${JSON.stringify(result)}`)
    return result
  }
  return {
    report,
    observe(stream, measurement) {
      assert.equal(pending, undefined, "A logical sound must own exactly one stream")
      stream.on("error", error => { state.error = String(error) })
      stream.on("ended", () => { state.ended = true })
      pending = Promise.all([
        stream.closed.then(() => { state.closed = true }, error => { state.error = String(error) }),
        Promise.resolve(measurement).then(() => { state.measured = true }, error => { state.measurementError = String(error) }),
      ]).then(finished)
    },
    complete,
    async wait(timeoutMs = 30000) {
      let timer
      try {
        return await Promise.race([terminal.then(complete), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Desktop playback timed out: ${JSON.stringify(report())}`)), timeoutMs)
        })])
      } finally { clearTimeout(timer) }
    },
  }
}
