import assert from "node:assert/strict"

const host = (scenarios, flags = [], extra = {}) => ({ classification: "production-host", scenarios, default: scenarios[0], flags,
  hostMajor: 2, requires: ["linux", "git", "tmux", "bundle"], hosts: 1, timeoutMs: 240000, rules: [], ...extra })

/** All accepted CLI dimensions. Rules describe supported combinations, not an exhaustive run matrix. */
export const runtimeInventory = {
  "smoke-v2-root-presentation.mjs": host(["mouse-on", "mouse-off"], [], { classification: "synthetic-host", requires: ["linux", "git", "python3", "tmux", "babel"] }),
  "smoke-v2-native-queue.mjs": host(["default"], [], { classification: "synthetic-host", requires: ["linux", "git", "python3", "tmux"] }),
  "smoke-v2-lifecycle.mjs": host(["cold-startup", "viewer-attach-detach", "viewer-settings-sounds"], [], { requires: ["linux", "git", "tmux", "npm-pack", "tar", "bundle"] }),
  "smoke-v2-review.mjs": host(["advisory", "advisory-evidence-timeout", "advisory-history-once", "advisory-history-always", "advisory-history-reject", "normal", "normal-retrieval", "normal-retrieval-model", "fast", "normal-mouse-off", "normal-cancel", "normal-native-enter", "normal-native-enter-click", "normal-native-pin", "normal-ledger-schema", "child-route-progress", "fast-descendant", "normal-history", "normal-history-default-home", "normal-history-cover", "normal-history-keyboard-mouse-off", "fast-history-cover", "fast-notifications",
      "normal-ledger-extra-state", "normal-hide", "normal-dialog", "normal-resize", "fast-dialog", "normal-hidden-complete", "normal-home-route", "normal-location-tab", "normal-highlighted-choice", "fast-highlighted-choice", "normal-edit", "normal-directory-edit", "normal-skill", "fast-skill", "normal-tool", "fast-tool", "normal-code-mode-tool", "fast-code-mode-tool", "normal-project-transition", "normal-long-session", "normal-large-source", "viewer-reconnect-idle", "viewer-reconnect-countdown", "viewer-stalled-stream", "normal-instructions"], [], { scenarioHosts: { "viewer-reconnect-idle": 2, "viewer-reconnect-countdown": 2, "viewer-stalled-stream": 2 }, requires: ["linux", "git", "python3", "tmux", "npm-pack", "tar", "bundle", "node-sqlite"] }),
  "smoke-v2-notifications.mjs": host(["manual-handoff", "forms", "execution", "unavailable-review", "yolo"], [], {
    requires: ["linux", "git", "python3", "tmux", "npm-pack", "tar", "bundle"], timeoutMs: 360000 }),
  "smoke-v2-steering.mjs": host(["normal-steering", "fast-steering", "normal-steering-cap", "normal-steering-follow-up", "normal-steering-stream-gap", "normal-steering-cancel-verification",
    "normal-steering-investigation", "normal-steering-multiple", "normal-steering-omissions", "normal-steering-completion", "fast-steering-chain", "normal-steering-policy"], [], {
    requires: ["linux", "git", "tmux", "bundle", "node-sqlite", "npm-pack", "tar"] }),
  "smoke-v2-worktree.mjs": host(["normal-worktree-descendant", "normal-removed-worktree", "disable-during-verification"], [], { requires: ["linux", "git", "tmux", "bundle", "node-sqlite"] }),
  "smoke-v2-headless.mjs": host(["advisory", "once", "steering", "unconfigured", "yolo"], [], { requires: ["linux", "git", "tmux", "npm-pack", "tar", "bundle"] }),
  "smoke-v2-headless-lifecycle.mjs": host(["human-reply-race", "managed-required", "same-step-steering", "root-blocker-child-progress", "policy-edit-pending", "overlapping-edit", "policy-directory-replaced", "restart-shared-stats", "server-state-upgrade"], [],
    { requires: ["linux", "git", "tmux", "npm-pack", "tar", "bundle", "node-sqlite"], timeoutMs: 480000 }),
  "smoke-notification-desktop.ts": { classification: "interactive", scenarios: ["default"], default: "default", flags: ["all", "sounds", "click", "critical"],
    rules: [], exactlyOne: ["all", "sounds", "click"], requires: ["linux", "desktop-bus", "audio-player", "source", "tsx"], hosts: 0, timeoutMs: 180000 },
  ...Object.fromEntries(["smoke-runtime.mjs", "smoke-package.mjs", "smoke-desktop-playback.mjs", "smoke-observations.mjs", "smoke-driver.mjs", "smoke-monitor.mjs", "smoke-notifications.mjs", "smoke-permission-read.mjs", "smoke-connection.mjs", "smoke-ui.mjs", "smoke-v2-review-support.mjs", "smoke-v2-headless-support.mjs", "smoke-v2-steering-chains.mjs", "smoke-v2-rpc.mjs", "runtime-inventory.mjs", "runtime-runner.mjs", "runtime-summary.mjs", "test-runtime.mjs"]
    .map(name => [name, { classification: "helper", internal: name === "smoke-runtime.mjs" ? ["--guard <absolute-socket>"]
      : name === "test-runtime.mjs" ? ["--list", "--plan [--profile <name> | <entrypoint> <scenario> <flags>]", "--profile <name>"] : [] }])),
}

export function runtimePlan(entrypoint, args = []) {
  const entry = runtimeInventory[entrypoint]
  assert.ok(entry && entry.classification !== "helper", `Unknown runnable fixture: ${entrypoint}`)
  const positional = args.filter(arg => !arg.startsWith("--")), flags = args.filter(arg => arg.startsWith("--")).map(arg => arg.slice(2))
  const scenario = positional[0] ?? entry.default
  assert.ok(entry.scenarios.includes(scenario), `Unknown scenario for ${entrypoint}: ${scenario}`)
  assert.ok(positional.length <= (entry.scenarios.length === 1 && entry.scenarios[0] === "default" ? 0 : 1), `Unexpected arguments for ${entrypoint}`)
  assert.equal(new Set(flags).size, flags.length, "Duplicate fixture flag")
  for (const flag of flags) assert.ok(entry.flags.includes(flag), `Unknown ${entrypoint} flag: --${flag}`)
  if (entry.exactlyOne) assert.equal(flags.filter(f => entry.exactlyOne.includes(f)).length, 1, `Choose one of ${entry.exactlyOne.join(", ")}`)
  return { id: [entrypoint.replace(/\.(mjs|ts)$/, ""), scenario, ...[...flags].sort()].join("/"), entrypoint: `scripts/${entrypoint}`,
    args: [...(scenario === "default" ? [] : [scenario]), ...[...flags].sort().map(f => `--${f}`)], scenario,
    flags: [...flags].sort(), classification: entry.classification, requires: entry.requires, hostMajor: entry.hostMajor,
    hosts: entry.scenarioHosts?.[scenario] ?? entry.hosts, timeoutMs: entry.timeoutMs }
}

/** Direct fixture execution shares validation; no host, files, or imports with side effects. */
export function runtimeArguments(entrypoint, args = process.argv.slice(2)) { return runtimePlan(entrypoint, args) }

/** One actual binary version must satisfy every selected host fixture. */
export function assertRuntimeHostVersion(selected, actual) {
  for (const item of selected.filter(item => item.hosts)) {
    assert.equal(item.hostMajor, 2)
    assertV2HostVersion(actual)
  }
}

export function assertV2HostVersion(actual) {
  assert.match(actual, /^opencode v2\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, "A stable OpenCode V2 verification host is required")
  if (process.env.OPENCODE_HOST_VERSION) assert.equal(actual, `opencode v${process.env.OPENCODE_HOST_VERSION}`,
    "Fixture host must match the version resolved once for this CI run")
}

export const runtimeProfiles = {
  ci: [
    ["smoke-v2-lifecycle.mjs", "cold-startup"],
    ["smoke-v2-lifecycle.mjs", "viewer-attach-detach"],
    ["smoke-v2-lifecycle.mjs", "viewer-settings-sounds"],
    ["smoke-v2-review.mjs", "advisory"],
    ["smoke-v2-review.mjs", "advisory-evidence-timeout"],
    ...["advisory-history-once", "advisory-history-always", "advisory-history-reject"].map(scenario => ["smoke-v2-review.mjs", scenario]),
    ["smoke-v2-review.mjs", "normal"],
    ["smoke-v2-review.mjs", "normal-retrieval"],
    ["smoke-v2-review.mjs", "normal-retrieval-model"],
    ["smoke-v2-review.mjs", "normal-instructions"],
    ["smoke-v2-review.mjs", "fast"],
    ["smoke-v2-review.mjs", "child-route-progress"],
     ["smoke-v2-review.mjs", "normal-project-transition"],
     ["smoke-v2-review.mjs", "normal-long-session"],
     ["smoke-v2-review.mjs", "normal-large-source"],
      ["smoke-v2-review.mjs", "viewer-reconnect-idle"],
      ["smoke-v2-review.mjs", "viewer-reconnect-countdown"],
      ["smoke-v2-review.mjs", "viewer-stalled-stream"],
    ["smoke-v2-root-presentation.mjs", "mouse-on"],
    ["smoke-v2-root-presentation.mjs", "mouse-off"],
    ["smoke-v2-native-queue.mjs"],
    ...["normal-skill", "fast-skill", "normal-tool", "fast-tool", "normal-code-mode-tool", "fast-code-mode-tool", "normal-mouse-off", "normal-cancel", "normal-native-enter", "normal-native-enter-click", "normal-native-pin", "normal-ledger-schema", "fast-descendant", "normal-history", "normal-history-default-home", "normal-history-cover", "normal-history-keyboard-mouse-off",
      "normal-ledger-extra-state", "fast-history-cover", "fast-notifications", "normal-hide", "normal-dialog", "normal-resize", "fast-dialog",
      "normal-hidden-complete", "normal-home-route", "normal-location-tab", "normal-highlighted-choice", "fast-highlighted-choice", "normal-edit", "normal-directory-edit"].map(scenario => ["smoke-v2-review.mjs", scenario]),
    ...["manual-handoff", "forms", "execution", "unavailable-review", "yolo"].map(scenario => ["smoke-v2-notifications.mjs", scenario]),
    ...["normal-steering", "fast-steering", "normal-steering-cap", "normal-steering-follow-up", "normal-steering-stream-gap", "normal-steering-cancel-verification",
      "normal-steering-investigation", "normal-steering-multiple", "normal-steering-omissions", "normal-steering-completion", "fast-steering-chain", "normal-steering-policy"].map(scenario => ["smoke-v2-steering.mjs", scenario]),
    ["smoke-v2-worktree.mjs", "normal-worktree-descendant"],
    ["smoke-v2-worktree.mjs", "normal-removed-worktree"],
    ["smoke-v2-worktree.mjs", "disable-during-verification"],
    ...["advisory", "once", "steering", "unconfigured", "yolo"].map(scenario => ["smoke-v2-headless.mjs", scenario]),
    ...["human-reply-race", "managed-required", "same-step-steering", "root-blocker-child-progress", "policy-edit-pending", "overlapping-edit", "policy-directory-replaced", "restart-shared-stats", "server-state-upgrade"].map(scenario => ["smoke-v2-headless-lifecycle.mjs", scenario]),
  ],
  "v2-permissions": [
    ["smoke-v2-review.mjs", "normal-edit"], ["smoke-v2-review.mjs", "normal-directory-edit"],
    ["smoke-v2-review.mjs", "normal-project-transition"],
  ],
}

// The ci profile already lists every production review scenario. Acceptance is
// the same selection under its documented name. Neither is a release gate.
runtimeProfiles["v2-acceptance"] = runtimeProfiles.ci

export function profilePlan(name) {
  assert.ok(Object.hasOwn(runtimeProfiles, name), `Unknown runtime profile: ${name}`)
  return runtimeProfiles[name].map(([file, ...args]) => runtimePlan(file, args))
}
