import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { observationPublisher, publishObservation, readObservation } from "./smoke-observations.mjs"

/** Hold one real, location-scoped permission result. The companion's unscoped
 * reads pass through. Each control is a separate one-shot publication. */
export function permissionReadBarrier(artifacts) {
  const arm = path.join(artifacts, "permission-arm.json")
  const release = path.join(artifacts, "permission-release.json")
  const state = path.join(artifacts, "permission-read.json")
  return {
    serverSource: file => `import production from ${JSON.stringify(pathToFileURL(file).href)}
import { withHeldPermissionRead } from ${JSON.stringify(import.meta.url)}
export default withHeldPermissionRead(production, ${JSON.stringify({ arm, release, state })})
`,
    arm: target => publishObservation(arm, target),
    release: () => publishObservation(release, true),
    state: () => readObservation(state, { optional: true }),
  }
}

export function withHeldPermissionRead(production, files) {
  return { id: production.id, setup(ctx) {
    let claimed = false
    const permission = { ...ctx.permission, async get(input, options) {
      const value = await ctx.permission.get(input, options)
      if (claimed || !options?.location || !value) return value
      const target = await readObservation(files.arm, { optional: true })
      if (claimed || target?.directory !== ctx.location.directory || target.directory !== options.location.directory
        || target.sessionID !== input.sessionID || target.requestID && target.requestID !== input.requestID) return value
      claimed = true
      const publisher = observationPublisher(files.state)
      const record = { directory: ctx.location.directory, sessionID: value.sessionID, requestID: value.id }
      const end = performance.now() + 5000
      const publish = phase => publisher.publish({ ...record, phase, aborted: options.signal.aborted })
      const onAbort = () => { void publish("held") }
      options.signal.addEventListener("abort", onAbort, { once: true })
      try {
        await publish("held")
        // Even after logical cancellation, keep the real read outstanding until
        // the driver has observed the transition that should fence this result.
        while (!await readObservation(files.release, { optional: true })) {
          if (performance.now() >= end) {
            await publish("expired")
            throw Error("Fixture permission hold expired")
          }
          await sleep(20)
        }
        options.signal.removeEventListener("abort", onAbort)
        await publish("released")
        return value
      } finally {
        options.signal.removeEventListener("abort", onAbort)
        await publisher.close()
      }
    } }
    return production.setup(new Proxy(ctx, { get(target, key) {
      return key === "permission" ? permission : Reflect.get(target, key)
    } }))
  } }
}
