# Maintenance workflow

**“Do maintenance”** requests a repository-wide audit and one Markdown implementation plan.

Find the largest safe reductions in code and maintenance work. Check what current public APIs can replace, then review the code for defects and maintenance risks. Use the repository's current behavior and support commitments to judge each change. Explain why a safeguard should stay when removing it would lose a guarantee.

## Scope and permissions

Read the applicable repository and directory instructions for project priorities, constraints and required checks. The plan is the only file you may write.

- Use read-only source inspection, Git history, published package metadata and upstream references. Preserve all working-tree changes.
- Skip installs, builds, tests, fixtures, service changes, commits and releases. Reserve verification commands for the implementation plan.
- Leave ignored user files, credentials, live databases and application state alone. Never send repository contents or private data to upstream services.
- Work independently by default. Only delegate read-only mechanical tasks such as counting lines, locating references or checking one API signature. Keep architectural judgment, prioritization and writing with the lead agent. Verify delegated results.
- For delegation, use only Claude Opus 5.5 at medium effort or GPT-6 Astra at high effort. Exclude GPT-6.2 and OpenRouter endpoints. If the exact model, effort and provider cannot be verified, work alone.

## 1. Discover the current project

1. Record the date, Git revision and initial `git status --short`. Identify any local edits that affect findings.
2. Inventory tracked files with `git ls-files`. Locate project documentation, manifests, dependency records, public interfaces, build definitions, tests and automation wherever they live. Check for multiple independently built or shipped components.
3. Identify what users can do, how each capability starts, where state and side effects are owned, and which external systems it depends on. Confirm the map against actual callers and registrations. Flag stale documentation or assumptions from previous reviews.
4. Group files by the responsibilities you discover. Measure lines of code (LOC) for each, separating production code from tests, tooling and documentation. State the counting method. Exclude generated output, vendored dependencies, lockfile churn and binary assets.

Build this map fresh on every run. A responsibility may span directories or share a file with others. Use the map to guide coverage without prescribing a future directory layout.

## 2. Check upstream changes

Start with the platforms and dependencies named in the project instructions, then follow usage discovered in the code. Compare declared constraints, locked versions, locally installed versions where available and current stable releases. Check runtime support, peer requirements, deliberate pins and overrides. Separate upgrades within the supported range from proposals that change support policy.

For each major integration, resolve the latest supported stable release and publication date. Read official release notes and current API docs. Look for deprecations, changed guarantees and public features that could replace custom code, including older features the project has yet to adopt. Cross-check against published exports, declarations, schemas or tagged source for the target release.

Record the research date and link to evidence. Flag experimental features, unpublished changes, conflicting sources and gaps in access. If you cannot verify the current release, continue the local audit and mark affected recommendations as requiring validation.

## 3. Trace the behavior

Trace each major behavior from its entry point to its observable result. Start with paths that authorize actions, handle sensitive data or make irreversible changes. Follow failure and recovery paths as well as successful ones.

Use these questions where relevant:

- **Simplification:** Which responsibilities are obsolete? Where do multiple layers translate the same data, reconstruct upstream state or implement the same policy? What would disappear if a dependency or workaround were removed?
- **Correctness and security:** Where does trust change? What can change between validation and action? What happens on partial failure, concurrent updates, cancellation, retry or restart?
- **Performance:** What grows with input size, concurrency or uptime? Which work repeats, remains unbounded or outlives its caller?
- **Maintenance:** Where do callers disagree about ownership or behavior? Which tests catch meaningful regressions? Where do documentation, configuration and shipped behavior diverge?

Review build, distribution, release and development tooling alongside the behaviors they support. Check public consumers, dynamic loading, configuration, test hooks and build-time references before declaring code unused. Use history to understand why a workaround exists. Reconcile coverage with the initial inventory and list anything left unreviewed.

## 4. Evaluate each proposed change

Prefer deleting an obsolete responsibility, then using a supported public API or standard library, then consolidating genuine duplication. Explain which responsibilities remain. Moving code or weakening tests earns no savings.

For each API replacement, cite the package, symbol, signature and verified stable version. Compare ordering, scope, failure behavior, cancellation and durability with the current implementation. Specify the test that would establish equivalent behavior.

For example, two checks of the same condition may guard different moments. Before deleting the second check, establish whether the condition can change while an asynchronous operation runs.

| Status | Use when |
| --- | --- |
| Verified | Published evidence covers the required behavior. Include regression checks in the plan. |
| Partial | Only a named subset can be replaced. Identify what stays and why. |
| Requires validation | A guarantee is uncertain. Define a focused experiment, pass criteria and when to stop. |
| Rejected | The change loses a guarantee or adds unjustified complexity. Record what would justify revisiting it. |

Derive the guarantees to preserve from project instructions, documented contracts, callers and tests. Flag conflicts explicitly. Keep changes to user behavior, support policy or safety guarantees out of executable tasks pending explicit approval.

Estimate **net production LOC saved = removable lines minus replacement lines**. Give ranges, confidence, files and dependencies removed, and separate test and tooling impacts. Count shared deletions once. Total low-risk verified changes, larger verified changes and validation-dependent opportunities separately. Exclude rejected options and count only the supported portion of partial replacements.

## 5. Write the implementation plan

Use the session's designated planning directory, defaulting to `~/.opencode/plan/`. Name the file `<project>-maintenance-YYYY-MM-DD-<short-sha>.md`. Add a numeric suffix for repeat runs to preserve earlier plans. If file writes are unavailable, return the plan in chat and explain the limitation.

Use this order:

1. **Summary and baseline.** Flag urgent risks first. Include versions, dates, coverage, limitations, size measurements, top opportunities and net savings.
2. **Modernization and code reduction.** Rank by maintenance benefit, confidence, effort and risk. Compare the current approach, replacement, status and savings in a table.
3. **Critical issues.** Cover correctness, unintended actions, security, data loss and severe performance problems.
4. **Maintainability and architecture.** Group findings with a common cause. Include dependencies, tests and documentation.
5. **Cleanup and quick wins.** List small independent changes.
6. **What to keep.** Explain effective designs, essential safeguards and rejected replacements.
7. **Implementation sequence and verification.** Put urgent fixes first. Separate dependency prerequisites, validation experiments and adoption where useful.
8. **Decisions and follow-up.** Isolate questions requiring maintainer approval and upstream changes worth revisiting.

Give every finding an ID such as `MOD-01` or `BUG-01`. Cite `file:line` and symbol, evidence, impact, confidence, proposed fix, deletions, effort, dependencies and regression risk. For defects, give the trigger, expected behavior and actual behavior. Distinguish suspected risks from confirmed defects and estimated performance gains from measurements. Include before and after snippets when helpful.

For each implementation task, specify:

- Task ID, finding IDs, prerequisites and exact files or symbols to change.
- Steps, removals, behavior to preserve and conditions that should halt the task.
- Tests to add or retain, exact commands, expected results and acceptance criteria.

Derive verification commands from current project instructions, task definitions, test registrations and CI. Confirm that each named check exists and covers the behavior claimed. Specify prerequisites, isolation requirements and expected outcomes. If coverage is missing, describe the regression test to add and what should fail before the fix. Preserve existing time budgets and meaningful assertions.

Finish the implementation sequence by comparing actual LOC, dependencies, behavior and documentation against the baseline.

## 6. Hand off

Compare the final working-tree status with the baseline. Report the plan path, highest-priority findings, expected savings and unresolved evidence gaps. Distinguish inspection performed from checks proposed for implementation. Stop after delivering the plan.
