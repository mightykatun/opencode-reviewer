import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import { observationPublisher, readObservation } from "./smoke-observations.mjs"

/** Each driver owns the publishers it closes at fixture teardown. */
function monitorDriver(control, until, commandTimeout) {
  const publishers = new Map()
  const publish = async (file, value) => {
    let publisher = publishers.get(file)
    if (!publisher) { publisher = observationPublisher(file); publishers.set(file, publisher) }
    await publisher.publish(value)
    await publisher.flush()
  }
  let sequence = 0
  const command = async (input, timeout = commandTimeout) => {
    const id = ++sequence
    await publish(control, { ...input, sequence: id, ...(commandTimeout && { timeoutMs: timeout }) })
    const label = commandTimeout ? "monitor " + input.type : input.type
    return (await until(label, record => record?.replies[id], timeout)).value
  }
  return { publishers, publish, until, command }
}

/** Review and notification checks also inspect execution and desktop observations on every poll. */
export function installedDriver(control, scenario, observe) {
  return monitorDriver(control, async (label, predicate, timeout = 60000) => {
    const end = performance.now() + timeout
    do {
      const value = await predicate(await observe())
      if (value) return value
      await sleep(60)
    } while (performance.now() < end)
    throw Error(`Timed out waiting for ${scenario}/${label}`)
  }, 60000)
}

export function terminalDriver({ control, monitor }, errors) {
  const observe = () => readObservation(monitor, { optional: true })
  const driver = monitorDriver(control, async (label, predicate, timeout = 20000) => {
    const start = performance.now()
    while (performance.now() - start < timeout) {
      assert.deepEqual(errors, [])
      const record = await observe()
      assert.deepEqual(record?.errors ?? [], [])
      const value = await predicate(record)
      if (value) return value
      await sleep(40)
    }
    throw Error("Timed out: " + label)
  })
  return { ...driver, observe }
}

/** The two stock-host probes return the matching record and store replies in a command log. */
export function nativeDriver(publisher, observe, { interval, scenario, capture }) {
  const until = async (label, predicate, timeout = 45000) => {
    const end = Date.now() + timeout
    do {
      const record = await observe()
      if (record && await predicate(record, capture?.())) return record
      await sleep(interval)
    } while (Date.now() < end)
    throw Error(scenario ? `Timed out waiting for ${scenario}/${label}` : `Timed out: ${label}`)
  }
  let sequence = 0
  const command = async input => {
    const id = ++sequence
    await publisher.publish({ ...input, sequence: id })
    await publisher.flush()
    const label = scenario ? `control ${input.type}/${id}` : input.type
    const reply = record => record.commands.find(item => item.sequence === id)
    return reply(await until(label, reply))
  }
  return { until, command }
}
