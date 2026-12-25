import { test } from "node:test"
import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { runtimeInventory, runtimeProfiles, runtimePlan, profilePlan, assertRuntimeHostVersion } from "../scripts/runtime-inventory.mjs"

const scripts = new URL("../scripts/", import.meta.url)

export async function checkDiscovery(files, read) {
  const discovered = files.filter(file => /^(smoke(?:-|\.)|audit-|runtime-|test-runtime\.)/.test(file)).sort()
  assert.deepEqual(discovered, Object.keys(runtimeInventory).sort(), "Every runtime entrypoint/helper needs an explicit classification")
  for (const file of discovered) {
    const entry = runtimeInventory[file], source = await read(file)
    assert.ok(["production-host", "synthetic-host", "interactive", "helper"].includes(entry.classification))
    if (entry.classification === "helper") continue
    assert.ok(source.includes(`runtimeArguments("${file}")`), `${file} must validate through its inventoried CLI`)
    const flags = [...source.matchAll(/process\.argv\.includes\(["']--([\w-]+)["']\)|\bflag\(["']([\w-]+)["']\)/g)].map(m => m[1] ?? m[2])
    assert.deepEqual([...new Set(flags)].sort(), [...entry.flags].sort(), `${file} flag declarations and consumers must agree`)
    for (const match of source.matchAll(/\bscenario\s*!?===?\s*["']([\w-]+)["']/g))
      assert.ok(entry.scenarios.includes(match[1]), `${file} has an unregistered scenario branch: ${match[1]}`)
    assert.equal(new Set(entry.scenarios).size, entry.scenarios.length)
    assert.ok(entry.requires.length)
    assert.ok(entry.hosts <= 2)
    for (const [scenario, hosts] of Object.entries(entry.scenarioHosts ?? {})) {
      assert.ok(entry.scenarios.includes(scenario)); assert.ok(hosts >= 1 && hosts <= 2)
    }
  }
}

test("runtime discovery covers every entrypoint/helper and exact declared flags", async () => {
  await checkDiscovery(await readdir(scripts), file => readFile(new URL(file, scripts), "utf8"))
})

test("an unclassified new fixture or unregistered flag fails completeness", async () => {
  const files = await readdir(scripts), read = file => readFile(new URL(file, scripts), "utf8")
  await assert.rejects(checkDiscovery([...files, "smoke-forgotten.mjs"], read), /explicit classification/)
  await assert.rejects(checkDiscovery(files, async file => (await read(file)) + (file === "smoke-v2-review.mjs" ? '\nprocess.argv.includes("--forgotten")' : "")), /flag declarations/)
  await assert.rejects(checkDiscovery(files, async file => (await read(file)) + (file === "smoke-v2-review.mjs" ? '\nif (scenario === "forgotten") {}' : "")), /unregistered scenario/)
})

test("production, synthetic and interactive fixtures retain explicit classifications", () => {
  assert.equal(runtimePlan("smoke-v2-review.mjs", ["normal-history"]).classification, "production-host")
  assert.equal(runtimePlan("smoke-v2-root-presentation.mjs", ["mouse-off"]).classification, "synthetic-host")
  assert.equal(runtimePlan("smoke-notification-desktop.ts", ["--sounds"]).classification, "interactive")
})

test("rules reject unsupported scenario/flag combinations instead of promising a Cartesian matrix", () => {
  for (const [file, ...args] of [
    ["smoke-v2-review.mjs", "normal-edit", "--auto"],
    ["smoke-v2-review.mjs", "normal", "--unknown"],
    ["smoke-v2-review.mjs", "invented"], ["smoke-v2-review.mjs", "normal", "extra"],
    ["smoke-v2-lifecycle.mjs", "cold-startup", "extra"],
    ["smoke-notification-desktop.ts"], ["smoke-notification-desktop.ts", "--sounds", "--all"],
    ["smoke-notification-desktop.ts", "--sounds", "--sounds"], ["smoke-notification-desktop.ts", "--critical"],
  ]) assert.throws(() => runtimePlan(file, args), undefined, `${file} ${args.join(" ")}`)
  assert.deepEqual(runtimePlan("smoke-notification-desktop.ts", ["--sounds", "--critical"]).flags, ["critical", "sounds"])
})

test("every declared scenario and flag has at least one valid invocation under its rules", () => {
  for (const [file, entry] of Object.entries(runtimeInventory)) {
    if (entry.classification === "helper") continue
    const valid = (scenario, wanted = []) => {
      const flags = new Set(wanted)
      if (entry.exactlyOne && !entry.exactlyOne.some(f => flags.has(f))) flags.add(entry.exactlyOne[0])
      for (let n = 0; n < 4; n++) for (const rule of entry.rules) {
        if (rule.flag ? flags.has(rule.flag) : rule.scenarios?.includes(scenario)) for (const flag of rule.requires ?? []) flags.add(flag)
      }
      try { return runtimePlan(file, [...(scenario === "default" ? [] : [scenario]), ...[...flags].map(f => "--" + f)]) } catch { return undefined }
    }
    for (const scenario of entry.scenarios) assert.ok(valid(scenario), `${file}/${scenario} is unreachable`)
    for (const flag of entry.flags) assert.ok(entry.scenarios.some(s => valid(s, [flag])), `${file}/--${flag} is unreachable`)
  }
})

test("cold startup exercises the installed viewer", () => {
  const cold = runtimePlan("smoke-v2-lifecycle.mjs", ["cold-startup"])
  assert.equal(cold.classification, "production-host")
  assert.deepEqual(cold.args, ["cold-startup"])
  assert.ok(cold.requires.includes("bundle"))
})

test("actual network recovery reserves two supervised hosts without increasing other review host counts", () => {
  for (const scenario of ["viewer-reconnect-idle", "viewer-reconnect-countdown", "viewer-stalled-stream"])
    assert.equal(runtimePlan("smoke-v2-review.mjs", [scenario]).hosts, 2)
  assert.equal(runtimePlan("smoke-v2-review.mjs", ["normal"]).hosts, 1)
})

test("session instructions selects one installed production host with the existing budget", () => {
  const selected = runtimePlan("smoke-v2-review.mjs", ["normal-instructions"])
  assert.equal(selected.classification, "production-host")
  assert.equal(selected.hosts, 1)
  assert.equal(selected.timeoutMs, runtimePlan("smoke-v2-review.mjs", ["normal"]).timeoutMs)
  assert.ok(selected.requires.includes("bundle"))
  for (const profile of ["ci", "v2-acceptance"])
    assert.equal(profilePlan(profile).filter(item => item.id === selected.id).length, 1)
})

test("V2 acceptance includes each production review case exactly once and retains explicit synthetic classifications", () => {
  const cases = profilePlan("v2-acceptance")
  assert.equal(cases.length, 88)
  assert.equal(cases.length, new Set(cases.map(value => value.id)).size)
  assert.deepEqual(cases.filter(value => value.entrypoint === "scripts/smoke-v2-lifecycle.mjs").map(value => value.scenario),
    ["cold-startup", "viewer-attach-detach", "viewer-settings-sounds"])
  const reviews = cases.filter(value => value.entrypoint === "scripts/smoke-v2-review.mjs")
  const expectedReviews = ["advisory", "advisory-evidence-timeout", "advisory-history-once", "advisory-history-always", "advisory-history-reject", "normal", "normal-retrieval", "normal-retrieval-model", "fast", "normal-mouse-off", "normal-cancel", "normal-native-enter", "normal-native-enter-click", "normal-native-pin", "normal-ledger-schema", "child-route-progress", "fast-descendant",
    "normal-ledger-extra-state", "normal-history", "normal-history-default-home", "normal-history-cover", "normal-history-keyboard-mouse-off", "fast-history-cover", "fast-notifications",
      "normal-hide", "normal-dialog", "normal-resize", "fast-dialog", "normal-hidden-complete", "normal-home-route", "normal-location-tab", "normal-highlighted-choice", "fast-highlighted-choice", "normal-edit", "normal-directory-edit", "normal-skill", "fast-skill", "normal-tool", "fast-tool", "normal-code-mode-tool", "fast-code-mode-tool", "normal-project-transition", "normal-long-session", "normal-large-source", "viewer-reconnect-idle", "viewer-reconnect-countdown", "viewer-stalled-stream", "normal-instructions"].sort()
  assert.deepEqual(reviews.map(value => value.scenario).sort(), expectedReviews)
  assert.deepEqual([...runtimeInventory["smoke-v2-review.mjs"].scenarios].sort(), expectedReviews)
  assert.ok(reviews.every(value => value.classification === "production-host"))
  const steering = cases.filter(value => value.entrypoint === "scripts/smoke-v2-steering.mjs")
  assert.deepEqual(steering.map(value => value.scenario).sort(), ["fast-steering", "fast-steering-chain", "normal-steering", "normal-steering-cancel-verification",
    "normal-steering-cap", "normal-steering-completion", "normal-steering-follow-up", "normal-steering-investigation",
    "normal-steering-multiple", "normal-steering-omissions", "normal-steering-policy", "normal-steering-stream-gap"])
  assert.deepEqual(runtimeInventory["smoke-v2-steering.mjs"].scenarios.toSorted(), steering.map(value => value.scenario).sort())
  assert.ok(steering.every(value => value.classification === "production-host" && value.hosts === 1 && value.timeoutMs === 240000))
  const headless = cases.filter(value => value.entrypoint === "scripts/smoke-v2-headless.mjs")
  assert.deepEqual(headless.map(value => value.scenario).sort(), ["advisory", "once", "steering", "unconfigured", "yolo"])
  assert.ok(headless.every(value => value.classification === "production-host" && value.hosts === 1))
  for (const scenario of ["managed-required", "overlapping-edit", "policy-directory-replaced"]) {
    const selected = cases.find(value => value.id === `smoke-v2-headless-lifecycle/${scenario}`)
    assert.equal(selected.classification, "production-host")
    assert.equal(selected.hosts, 1)
    assert.ok(selected.requires.includes("node-sqlite"))
  }
  const worktree = cases.filter(value => value.entrypoint === "scripts/smoke-v2-worktree.mjs")
  assert.deepEqual(worktree.map(value => value.scenario), ["normal-worktree-descendant", "normal-removed-worktree", "disable-during-verification"])
  assert.ok(worktree.every(value => value.classification === "production-host" && value.hosts === 1 && value.requires.includes("bundle")))
  assert.ok(cases.every(value => value.hostMajor === 2 && value.hosts <= 2))
  assert.deepEqual(profilePlan("ci").map(value => value.id).sort(), cases.map(value => value.id).sort(),
    "The retained ci profile contains the exact manual acceptance selection")
  assert.deepEqual([...runtimeInventory["smoke-v2-review.mjs"].scenarios].sort(),
    profilePlan("ci").filter(value => value.entrypoint === "scripts/smoke-v2-review.mjs").map(value => value.scenario).sort(),
    "ci lists every production review scenario, so acceptance needs no expansion")
  assert.ok(cases.some(value => value.id === "smoke-v2-lifecycle/cold-startup"), "CI prevents cold viewer startup regression")
  for (const id of ["smoke-v2-root-presentation/mouse-on", "smoke-v2-root-presentation/mouse-off", "smoke-v2-native-queue/default"])
    assert.equal(cases.find(value => value.id === id)?.classification, "synthetic-host")
  const defaultHome = cases.find(value => value.id === "smoke-v2-review/normal-history-default-home")
  assert.equal(defaultHome.classification, "production-host")
  assert.deepEqual(defaultHome.args, ["normal-history-default-home"])
  assert.ok(defaultHome.requires.includes("bundle"), "Uses the prior build rather than rebuilding implicitly")
  const keyboardMouseOff = cases.find(value => value.id === "smoke-v2-review/normal-history-keyboard-mouse-off")
  assert.equal(keyboardMouseOff.classification, "production-host")
  assert.deepEqual(keyboardMouseOff.args, ["normal-history-keyboard-mouse-off"])
  assert.ok(keyboardMouseOff.requires.includes("bundle"), "Exercises real production history and approvals from the parent's fresh build")
  const notifications = cases.filter(value => value.entrypoint === "scripts/smoke-v2-notifications.mjs")
  assert.deepEqual(notifications.map(value => value.scenario).sort(), ["execution", "forms", "manual-handoff", "unavailable-review", "yolo"])
  assert.ok(notifications.every(value => value.classification === "production-host" && value.requires.includes("bundle")))
})

test("fixtures accept stable V2 releases without a host-version allowlist", () => {
  const ci = profilePlan("ci")
  for (const version of ["opencode v2.0.28", "opencode v2.99.99"]) assert.doesNotThrow(() => assertRuntimeHostVersion(ci, version))
  for (const version of ["opencode v3.0.0", "opencode v2.0.27-beta.1", "2.0.27"])
    assert.throws(() => assertRuntimeHostVersion(ci, version), /stable OpenCode V2/)
  const synthetic = runtimePlan("smoke-v2-native-queue.mjs")
  assert.doesNotThrow(() => assertRuntimeHostVersion([...ci, synthetic], "opencode v2.99.99"))
})

test("listing and all profile planning work with no host, fixture directory, or bundle access", () => {
  const runner = new URL("../scripts/test-runtime.mjs", import.meta.url).pathname
  const env = { PATH: "", HOME: "/missing-fixture-home", OPENCODE_BIN: "/missing-opencode" }
  for (const args of [["--list"], ...Object.keys(runtimeProfiles).map(name => ["--plan", "--profile", name]),
    ["--plan", "smoke-notification-desktop.ts", "--sounds"], ["--plan", "smoke-v2-review.mjs", "normal-edit"]]) {
    assert.equal(typeof JSON.parse(execFileSync(process.execPath, [runner, ...args], { env, cwd: "/", encoding: "utf8" })), "object")
  }
  const ci = profilePlan("ci")
  for (const file of ["smoke-v2-lifecycle", "smoke-v2-root-presentation", "smoke-v2-native-queue"])
    assert.ok(ci.some(item => item.id.startsWith(file + "/")))
  assert.ok(ci.every(item => item.hostMajor === 2 && item.hosts <= 2))
})

test("the permissions profile selects native edits and project migration", () => {
  assert.deepEqual(Object.keys(runtimeProfiles).sort(), ["ci", "v2-acceptance", "v2-permissions"])
  for (const name of ["ci-v1", "f34", "w6-affected", "w6-extended"]) assert.throws(() => profilePlan(name), /Unknown runtime profile/)
  for (const name of ["smoke.mjs", "smoke-permissions.mjs", "smoke-v2-invocation.mjs", "audit-usage-history.mjs"]) assert.throws(() => runtimePlan(name), /Unknown runnable fixture/)
  for (const [file, entry] of Object.entries(runtimeInventory)) if (entry.hosts) {
    assert.ok(file.startsWith("smoke-v2-"))
    assert.equal(entry.hostMajor, 2)
  }
  assert.deepEqual(profilePlan("v2-permissions").map(item => item.id), [
    "smoke-v2-review/normal-edit", "smoke-v2-review/normal-directory-edit", "smoke-v2-review/normal-project-transition"])
})

test("project transition is one exact installed production invocation in each relevant profile without larger budgets", () => {
  const selected = runtimePlan("smoke-v2-review.mjs", ["normal-project-transition"])
  assert.equal(selected.classification, "production-host")
  assert.deepEqual(selected.args, ["normal-project-transition"])
  assert.equal(selected.hosts, 1)
  assert.equal(selected.timeoutMs, runtimePlan("smoke-v2-review.mjs", ["normal"]).timeoutMs)
  for (const prerequisite of ["git", "bundle", "node-sqlite"]) assert.ok(selected.requires.includes(prerequisite))
  for (const profile of ["ci", "v2-acceptance", "v2-permissions"])
    assert.equal(profilePlan(profile).filter(item => item.id === selected.id).length, 1, profile)
})

test("visible evidence timeout has one exact production invocation without synthetic flags or a larger host budget", () => {
  const selected = runtimePlan("smoke-v2-review.mjs", ["advisory-evidence-timeout"])
  assert.equal(selected.classification, "production-host")
  assert.deepEqual(selected.args, ["advisory-evidence-timeout"])
  assert.equal(selected.timeoutMs, runtimePlan("smoke-v2-review.mjs", ["advisory"]).timeoutMs)
  assert.ok(selected.requires.includes("bundle"))
  for (const profile of ["ci", "v2-acceptance"])
    assert.equal(profilePlan(profile).filter(item => item.id === selected.id).length, 1, profile)
})
