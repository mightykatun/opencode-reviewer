# OpenCode Reviewer

[Install](#install) | [Configuration](#configuration) | [Options reference](#options-reference) | [Commands](#commands-and-shortcuts) | [Additional details](#additional-details) | [Development](#development)

Reviews pending permissions in the [OpenCode](https://github.com/anomalyco/opencode) sidebar using a separate LLM and context retrieval agent.
Reviews native shell commands, file edits, skill loading, external-directory access and tools/MCPs.
Includes streaming explanations, reading relevant files/scripts, report history and statistics,
permission auto-approval, auto model steering, and Linux desktop status notifications (Gnome) with distinct sounds.

<table>
  <tr>
    <td>Toggle Reviewer for the conversation: <strong>Alt+R</strong></td>
    <td>Toggle YOLO mode (allow all): <strong>Alt+Y</strong></td>
  </tr>
  <tr>
    <td>Review/outcome history panel: <strong>Alt+H</strong></td>
    <td>Custom reviewer instructions: <strong>Alt+I</strong></td>
  </tr>
  <tr>
    <td colspan="2">Reviewer statistics: <strong>Alt+S</strong></td>
  </tr>
</table>

You can customize the review guidance, choose which permissions to review and decide
when Reviewer may answer on your behalf. The evidence checks and response formats are fixed.

![](./assets/recording.gif)

> ⚠️ **Disclaimer**
>
> This does not make running agents foolproof and safe! An actor able to run any/intrusive commands on your machine can always exploit an attack surface or create damage! It's meant to reduce risks, and enables you to get more insight into what your agent is doing.

For OpenCode V2 on Linux.

## Install

Add [opencode-reviewer](https://www.npmjs.com/package/opencode-reviewer) to `plugins` in
the server's global `opencode.json` (`~/.config/opencode/` or
`$XDG_CONFIG_HOME/opencode/`). Review requires OpenCode V2's managed background service.
The terminal loads the viewer automatically without a `cli.json` entry.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-reviewer@latest"]
}
```

## Configuration

Put `opencode-reviewer.json` next to `opencode.json`. Only `server.baseURL` and
`server.model` are required. For the OpenRouter example below, replace `your-model` and
set `OPENCODE_REVIEWER_API_KEY` in the server's environment before launch. Automatic
replies are off by default.

**File access:** Retrieval is on by default. Before you approve anything, the model can
read files outside the project, including secrets. Set `"retrieval": false` under
`server` to skip these reads. The verdict model still receives the operation and
conversation context.

```json
{
  "server": {
    "baseURL": "https://openrouter.ai/api/v1",
    "model": "your-model",
    "apiKeyEnv": "OPENCODE_REVIEWER_API_KEY",
    "stream": false,
    "formatRetries": 1,
    "maxOutputTokens": 4096,
    "timeoutMs": 120000,
    "reviewBash": true,
    "reviewEdits": true,
    "reviewSkills": true,
    "reviewTools": true,
    "reviewExternalDirectories": true,
    "retrieval": true,
    "retrievalKinds": {
      "bash": true,
      "edit": false,
      "skill": true,
      "tool": true,
      "external_directory": true
    },
    "retrievalClarification": true,
    "maxRetrievalRounds": 3,
    "retrievalTimeoutMs": 60000,
    "maxFiles": 6,
    "maxEvidenceBytes": 131072,
    "autoApprove": false,
    "autoRejectSteering": false,
    "maxSteeringRejections": 1,
    "fastMode": false,
    "extraCareful": true,
    "autoApproveDelaySeconds": 15
  },
  "tui": {
    "notify": true,
    "notifySound": true,
    "staleReminderSeconds": 60,
    "notifications": {
      "attention": { "banner": true, "sound": true },
      "unsafe": { "banner": true, "sound": true },
      "question": { "banner": true, "sound": true },
      "approved": { "banner": true, "sound": false },
      "steered": { "banner": true, "sound": true },
      "error": { "banner": true, "sound": true },
      "ended": { "banner": true, "sound": true }
    }
  }
}
```

## Options reference

Omit an option to use its default. Unknown keys and `null` are invalid. Use JSON
booleans and integers without quotes. Ranges are inclusive. The maximum safe integer is
9,007,199,254,740,991.

### Model and prompts (`server`)

| Option | Type | Default | Accepted values and behavior |
| --- | --- | --- | --- |
| `baseURL` | string | Required | HTTP(S) API base URL. `/chat/completions` is appended after removing trailing slashes. Embedded credentials, query strings and fragments are rejected. |
| `model` | string | Required | Nonempty model identifier for the verdict and, by default, retrieval. |
| `apiKey` | string | Unset | Nonempty Bearer token. Takes precedence over `apiKeyEnv`. |
| `apiKeyEnv` | string | Unset | Environment-variable name matching `[A-Za-z_][A-Za-z_0-9]*`. Without an inline key, its value must be set and nonblank when a review runs. Omit both key options for no Authorization header. |
| `instructions` | string | Unset (built-ins) | Absolute, NUL-free directory path for [prompt template](https://github.com/mightykatun/opencode-reviewer/tree/main/prompts) overrides: category, extra-careful, retrieval (`RETRIEVAL-PROMPT.md`), clarification (`CLARIFICATION-PROMPT.md`) and steering (`STEERING-PROMPT.md`). Missing named files use built-ins. Supplied files must be readable, regular, non-symlink, nonempty UTF-8 text up to 64 KiB. Fixed contracts and the session-instructions precedence wrapper cannot be overridden. |
| `stream` | boolean | `false` | Request SSE for the verdict and show provisional rating/text updates. Retrieval is always non-streaming. Normal automatic approval waits for a completed, validated report. Fast mode can approve on an early Safe rating. Approval rules are described below. |
| `formatRetries` | integer | `1` | `0`–`100` additional verdict-format correction attempts. Does not control retrieval turns. `0` disables format corrections, not independent transport recovery. |
| `maxOutputTokens` | integer | `4096` | `1` through the maximum safe integer. Sent as `max_tokens` on every retrieval and verdict POST, including retries/corrections. Your provider/model enforces its supported output limit. |
| `reasoningEffort` | string | Unset | Set `disable` to turn off reasoning on models that support it. This sends `reasoning.enabled: false` to OpenRouter and `reasoning_effort: "none"` to other endpoints. The levels `none`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max` pass through as `reasoning.effort` on OpenRouter or `reasoning_effort` elsewhere. Applies to every verdict and to retrieval with the same model and endpoint unless overridden. Unset keeps the model default. Providers may reject unsupported settings. |
| `timeoutMs` | integer | `120000` | `1`–`3600000` milliseconds shared across context, evidence collection, retrieval, verdict HTTP requests, retries and corrections. This is not a fresh budget per stage or POST. Expiry ends the review. |

### Review categories (`server`)

| Option | Type | Default | Accepted values and behavior |
| --- | --- | --- | --- |
| `reviewBash` | boolean | `true` | Review native `shell` permissions. |
| `reviewEdits` | boolean | `true` | Review native `edit`, `write` and `patch` tools, which use the `edit` permission action. |
| `reviewSkills` | boolean | `true` | Review native skill loading using the exact requested ID and full currently registered main instructions. Assumes the selected definition stays unchanged while permission is pending. Missing or ambiguous instructions remain manual. |
| `reviewTools` | boolean | `true` | Review other tools, including MCP and custom tools, using `TOOL-REVIEW-PROMPT.md`. Requires the exact direct call or outer Code Mode invocation and pending permission scope. For Code Mode, the judge receives captured candidate calls and any uncertainty about which inner call owns the permission. Descriptions and JSON Schemas are optional. Missing evidence is explained to the LLM, which decides Safe/Unsafe. Safe reviews can use normal or fast automatic approval. |
| `reviewExternalDirectories` | boolean | `true` | Review directory access independently of operation-review switches. Directory approval can resume the operation without another prompt. |

### Retrieval and evidence limits (`server`)

The retrieval model must support non-streaming tool calls. A different endpoint never
inherits the verdict provider's credentials.

| Option | Type | Default | Accepted values and behavior |
| --- | --- | --- | --- |
| `retrieval` | boolean | `true` | Master switch for the retrieval stage before enabled reviews. `false` skips retrieval-model requests and file operations, while the verdict still runs. |
| `retrievalBaseURL` | string | `baseURL` | Optional retrieval endpoint, with the same validation and `/chat/completions` suffix as `baseURL`. |
| `retrievalModel` | string | `model` | Optional nonempty retrieval model identifier. |
| `retrievalApiKey` | string | Inherited at the same endpoint | Optional retrieval Bearer token. Takes precedence over `retrievalApiKeyEnv`. |
| `retrievalApiKeyEnv` | string | Inherited at the same endpoint | Optional environment-variable name for the retrieval key. Setting either retrieval key option replaces the inherited credentials. An unset or blank variable skips retrieval with a factual limitation, then the verdict runs. |
| `retrievalReasoningEffort` | string | `reasoningEffort` for the same model at the same endpoint, otherwise unset | Same values as `reasoningEffort`, for retrieval POSTs only. |
| `retrievalKinds` | object | `bash: true`, `edit: false`, `skill: true`, `tool: true`, `external_directory: true` | Optional boolean fields with exactly these names. Omitted fields retain their defaults. Unknown fields and non-booleans are invalid. `bash` selects native shell reviews. `retrieval: false` overrides all categories. These switches control retrieval, not whether the permission is reviewed. |
| `retrievalClarification` | boolean | `true` | Lets retrieval ask the main conversation's own model once per review (`ask_context`), in the background through OpenCode's `/btw` mechanism. Applies only where retrieval is on, and never to subagent reviews. `false` removes the tool. |
| `maxRetrievalRounds` | integer | `3` | `1`–`50` retrieval-model rounds, each allowing up to ten sequential tool calls. The model may finish early. After the last round, or an early response without tool calls, one additional forced `finish` turn selects results if needed. Transport retries do not consume rounds. |
| `retrievalTimeoutMs` | integer | `60000` | `1`–`3600000` milliseconds for the retrieval stage, including model requests, tool operations, retries, the forced `finish` turn and direct attachment reads. Also bounded by the remaining `timeoutMs`. On expiry, the verdict uses completed selected results, or successful results in call order if there was no valid finish, if the review budget remains. Reserves no time for the verdict. |
| `maxFiles` | integer | `6` | `1`–`1000` retrieval `read` results forwarded to the verdict, shared by selected inspections and direct attachments. Separate pages or repeated reads count separately, listings and searches do not. Does not cap how many files retrieval may inspect. Independently limits distinct declared edit targets eligible for diff inclusion. |
| `maxEvidenceBytes` | integer | `131072` | `1`–`16777216` bytes for category-specific operation evidence or pending edit diffs. Separately caps each retrieval tool result, content plus notes forwarded to the verdict, and trimmed session instructions. Oversized diffs and forwarded content keep exact leading complete lines or entries with omitted counts. Optional items may instead be omitted. Oversized mandatory evidence fails analysis. These are separate budgets, not a cap on the full prompt or HTTP request. |

### Automatic replies (`server`)

> **Breaking change for steering users:** `maxSteeringRejections` counts follow-ups
> per issue. At `1`, Reviewer can reject the same issue twice, and independent issues
> get separate allowances. There is no setting for exactly one rejection in total.
> Set `autoRejectSteering` to `false` to prevent all automatic rejections.
>
> **Privacy:** Changing `baseURL` or `model` can send retained summaries of previous
> operations to the new verdict provider, even on an unrelated review in the same session.

| Option | Type | Default | Accepted values and behavior |
| --- | --- | --- | --- |
| `autoApprove` | boolean | `false` | Allow Safe reviews once automatically. Normally waits for completion, validation and the countdown. Decisions are made on the server for the request at the front of its session's native queue, whether or not a terminal is attached or looking at that conversation. |
| `autoRejectSteering` | boolean | `false` | Independent of `autoApprove`. Reject eligible Unsafe requests with a reason, corrective guidance and a reference for the agent. Uses the same checks, countdown and Cancel control as approval. |
| `maxSteeringRejections` | integer | `1` | `1`–`100` additional rejections per issue after the first. Each requesting session also has a limit of `5 × (1 + maxSteeringRejections)` rejections per main conversation prompt. Approvals never reset either count. |
| `fastMode` | boolean | `false` | Skip the countdown. With `stream: true`, `autoApprove` can act on a parsed Safe rating. `autoRejectSteering` needs an Unsafe rating, complete reason and steering strings and, when issues are open, a complete valid issue selection. With `stream: false`, both wait for the full validated response. |
| `extraCareful` | boolean | `true` | Include extra-careful guidance when `autoApprove` is enabled. Setting `false` omits that guidance without disabling automatic approval. |
| `autoApproveDelaySeconds` | integer | `15` | `0`–`3600` seconds. Positive values include an extra 200 ms initial grace. `0` skips the wait but keeps the other approval checks. Ignored in fast mode. |

### Desktop notifications (`tui`)

Omit `tui` from `opencode-reviewer.json` to turn off desktop notifications. Use
`"tui": {}` to enable the defaults.

| Option | Type | Default | Accepted values and behavior |
| --- | --- | --- | --- |
| `notify` | boolean | `true` | Master switch for desktop banners, sounds and reminders. `false` overrides all per-type controls. |
| `notifySound` | boolean | `true` | Master switch for notification audio. `false` silences every type and reminder without disabling enabled banners. |
| `staleReminderSeconds` | integer | `60` | `0` through the maximum safe integer, in seconds. `0` disables reminders. Otherwise eligible pending human interactions repeat at this interval, limited to the native front-of-queue blocker per conversation. |
| `notifications` | object | All banners enabled. All sounds enabled except `approved` | Keys: `attention`, `unsafe`, `question`, `approved`, `steered`, `error`, `ended`. Each entry is an object with optional `banner` and `sound` booleans. Omitted types/fields retain their defaults. Unknown types/fields are invalid. Controls also apply to reminders. |
| `notificationSoundDirectory` | string | Unset (bundled sounds) | Absolute, NUL-free path, at most 4096 string code units. Use the seven notification type names as basenames: usable `.wav` first, then `.mp3`, then the corresponding bundled sound. Six sounds are bundled, with `steered` sharing the attention sound. |

## Commands and shortcuts

Ctrl+P opens the command palette. Alt+R and Alt+Y affect the whole conversation, even
from a subagent or during a permission prompt.
**Alt+Y can approve pending destructive actions without confirmation**, including
requests rated Unsafe.

| Command | Palette entry | Effect |
| --- | --- | --- |
| `/reviewer` or Alt+R | Reviewer: Toggle for conversation | Turns review on or off for the main conversation and all its subagents. Turning it off also ends YOLO and stops pending reviews and countdowns. |
| `/reviewer-yolo` or Alt+Y | Reviewer: Toggle YOLO mode | Switches between ordinary review and temporary YOLO. Has no effect while Reviewer is off. |
| `/reviewer-history` or Alt+H | Reviewer: Report history | Opens saved reports. |
| `/reviewer-stats` or Alt+S | Reviewer: Statistics | Opens lifetime and conversation statistics. |
| `/reviewer-instructions` or Alt+I | Reviewer: Session instructions | Edits review rules for the conversation. |

## Additional details

<details>
<summary>Review panel and keyboard shortcuts</summary>

When OpenCode asks for permission, look for **Permission analysis** in the main
conversation's sidebar. The panel shows `✓ Safe` or `✗ Unsafe`. If Reviewer can't read
required evidence or finish the review, you'll see `! Analysis unavailable`. By default
you decide. Enter, the arrow keys and Escape still control OpenCode's prompt even after
you click the panel.

The panel shows `Retrieving` while the model looks for context, `Asking` if it consults
the conversation model and `Evaluating` while it assesses the request. `Thinking`
appears only during streamed reasoning before the answer starts. A retry clears the
preview and shows `Retrying`.

Scroll through the Markdown report to read the explanation. A short reason appears under
`Reason for approval:` in green or `Reason for rejection:` in red. Older reports may
lack this line. Below the report you'll find its token count and cost, plus lifetime
cost and Safe and Unsafe counts.

The main conversation's footer shows `■ reviewer on` in green (including advisory
review), `■ reviewer off` in orange, `■ reviewer yolo` in red or
`■ reviewer unavailable` in muted text. Colors follow your theme. The label appears
before the first message and stays hidden on Home and subagent screens.

| Default | Setting |
| --- | --- |
| Alt+R | `keybinds["reviewer.toggle"]` |
| Alt+Y | `keybinds["reviewer.yolo"]` |
| Alt+H | `keybinds["reviewer.history.toggle"]` |
| Alt+S | `keybinds["reviewer.lifetime"]` |
| Alt+I | `keybinds["reviewer.instructions"]` |

</details>

<details>
<summary>Session instructions</summary>

Use Alt+I or `/reviewer-instructions` in the main conversation to set rules for it and
its subagents. Only the model that rates the request (the verdict model) receives them.
Each review uses the rules saved when it starts. The server shares them across terminals
and keeps them when you move the conversation. Forks start empty.

Your rules override ordinary and extra-careful guidance only on the subjects they cover.
If either your prompts or your session instructions forbid an action, the restriction
stands even if the other allows it. The rules can't override evidence checks, approval
safeguards or the response format.

Enter inserts a newline and Tab inserts a tab. Apply or Ctrl+S saves and closes the
editor. To remove saved instructions, click Clear and then Apply. Close or Escape
discards edits. The editor trims surrounding whitespace and rejects text over
`maxEvidenceBytes`. If it can't read the saved file, it shows an error and closes.
Reviews then use ordinary guidance.

</details>

<details>
<summary>Countdowns and manual decisions</summary>

**Closing the terminal doesn't stop automatic replies.** The server keeps reviewing
requests even if you hide the sidebar, change tabs or disconnect. When you reconnect,
the viewer gets the current report. Countdowns keep their deadlines and canceled
requests stay manual.

Only the first pending permission in each session can receive an automatic reply. If it
needs your decision, later requests in that session wait. A subagent can still proceed
in its own session, even in another worktree.

Requests you canceled or the server can't verify stay manual, even in YOLO. The same
applies if OpenCode requires your decision or the `required` flag is invalid. Reviewer
never changes permission rules or sends Allow always.

Click the countdown to send the reply immediately. Cancel keeps the request manual even
after you re-enable Reviewer. You can still cancel while `Checking…` is disabled.
Highlighting a choice in the native prompt doesn't pause the countdown.

| Stage | Approval | Steering rejection |
| --- | --- | --- |
| Countdown | Allowed in Ns | Rejected in Ns |
| Waiting for checks | Checking… | Checking… |
| Sending the reply | Allowing… | Rejecting… |
| After Cancel | Auto-approval canceled | Auto-rejection canceled |
| Failed | ! Auto-approval unavailable. Use native controls. | ! Auto-rejection unavailable. Use native controls. |

With `fastMode: true` and `stream: true`, Reviewer can reply before the report finishes.
A later failure can't undo that reply.

</details>

<details>
<summary>Automatic steering rejection</summary>

**How correction works.** An automatic Reject message begins with
`Rejected by opencode-reviewer:` and gives the agent a reason, a suggestion and a
server-issued correction reference such as `R-7BF014`. The panel shows the suggestion
in red italics under `Steering:` while the rejection is armed or after it's sent.
OpenCode may mute the native message if it contains a phrase like `rejected permission`.

The agent can investigate first without a reference, switch tools or ask you for
permission. Immediately before one corrected call, it should start a line with the
reference and explain the change or new evidence in one or two sentences:

> `[R-7BF014] I checked the build directory and limited cleanup to build/cache.`

Later attempts reuse that reference. One fix can name up to five issues together,
for example `[R-7BF014,R-39AC02]`. The model checks the actual operation against your
latest instructions and all open issues. It can recognize a retry or a fix even if the
agent omits or misuses a reference. A reference never grants permission.

**Limits.** The first confirmed rejection opens an issue. Each session, including
each subagent, tracks up to five open issues. A sixth replaces the oldest. A retry
keeps the issue's original place and reference.

| `maxSteeringRejections` | First rejection + follow-ups per issue | Total per session and main conversation prompt |
| --- | --- | --- |
| `1` (default) | 1 + 1 = 2 | 10 |
| `2` | 1 + 2 = 3 | 15 |
| `100` | 1 + 100 = 101 | 505 |

By default, a third Unsafe attempt at the same issue waits for you. So does an Unsafe
request if the match is uncertain or stale. A Safe fix can still qualify for `autoApprove`.
The overall limit applies even if the model mistakenly treats every retry as a new issue.

Every sent rejection counts, including one you expedite or whose delivery is uncertain.
Cancel before sending uses no allowance. A new message from you in the main conversation
starts a fresh overall allowance on delivery, leaving existing issues and their counts
intact. Question answers, approvals (including YOLO), closing or replacing an issue and
policy edits never reset counts. Changing the limit applies it to existing counts.

OpenCode may also reject other pending requests from the same session and assistant
message. Reviewer waits if it can't verify the group or if another request in it
requires your decision. A new request can still arrive between the check and the reply.
Only the targeted permission counts as an automatic rejection.

**Closing an issue.** Reviewer needs a complete matching review, approval of every
observed permission for that call and evidence that the call succeeded. An approved
Safe fix can close several issues. If you approve a fully reviewed Unsafe retry, success
can close its one issue. Investigation, Cancel or approval alone leaves it open. Shell
commands must finish in the foreground with exit code 0. Code Mode success confirms
only the outer call.

In fast mode a Safe preview alone can't close an issue. The same review attempt must
finish successfully. A confirmed rejection still counts and keeps its feedback if the
rest of the report fails. A failed report adds no history entry.

**Custom prompts.** Use `STEERING-PROMPT.md` for actionable suggestions. Remove
hard-coded four-field response instructions from overrides. The fixed format adds a
fifth field, `chain`, when issues are open. The server supplies the reference and
directions. Missing or blank Unsafe steering and invalid selections use `formatRetries`.
If correction fails, the panel shows `Analysis unavailable`.

</details>

<details>
<summary>YOLO mode</summary>

YOLO sends Allow once for eligible pending and new permissions, including subagent
requests in other worktrees. It skips review and the countdown. It works with
`autoApprove` off or review categories disabled, but requires valid server settings and
a working decision ledger.

Press Alt+Y again to return pending requests to ordinary review, or Alt+R to turn both
off. You can't undo replies already sent. While Reviewer is off, Alt+Y has no effect and
shows no message.

If you enable YOLO while idle, it applies to the next run. It stays on through terminal
disconnects, overlapping work and valid policy edits until the main agent succeeds and
all subagents, permissions, forms and background work finish. Muting notifications
doesn't affect expiration.

YOLO also ends if the main conversation fails, is interrupted or is deleted. A service
restart, plugin reload, invalid server policy or loss of the event stream, hosting
verification or decision ledger clears it too.

YOLO discards unsaved reports for requests it takes over. Previous usage still counts.
Reviewer records the confirmation time of each YOLO approval for statistics. These
approvals have their own count and never generate an approval notification or history entry.

</details>

<details>
<summary>Privacy and conversation context</summary>

> **Privacy:** Retrieval is on by default. Before you answer a permission, even
> with automatic approval off, the retrieval model can read files accessible to
> the server, including secrets outside the project. Untrusted text in commands
> or files can influence what it reads. Inspection results go to the retrieval
> provider. Selected results and direct file attachments go to the verdict
> provider, which may be different. Set `"retrieval": false` under `server` to
> skip these reads and retrieval requests. The verdict provider still receives
> the pending operation and conversation evidence.

Both providers can receive the pending operation and your main conversation prompts and
answers, even if you later reject the request. Only the verdict model receives session
instructions and steering context. The viewer gets reports, which may contain
private text. Reviewer doesn't send it raw evidence or provider credentials.

Reviewer puts delivered prompts, answers to questions and typed dismissals in
chronological order. It skips queued prompts, unfinished questions and dismissals
without a message. OpenCode doesn't expose the subagent's assigned task to the reviewer,
so it doesn't try to infer it from older tasks.

If your instructions conflict, the latest statement wins, including an answer you gave
after your last prompt. The model is instructed to rate clear violations of your
explicit limits Unsafe and weigh inferred limits against the risk. Earlier prompts alone
don't authorize an action. Conversation context can't override review rules.

| Main conversation | What fits in a review |
| --- | --- |
| Latest of up to 400 delivered prompts | `userPrompt` holds up to 64 KiB. A longer prompt is omitted with a note. An empty or attachment-only prompt still counts as the latest. |
| Earlier prompts | `userHistory` runs oldest first, with a `latest-prompt` marker. Up to 8 KiB per earlier prompt and 64 KiB total. Long prompts keep their first lines. The oldest drop out first. |
| Answers and typed dismissals | Interleaved with prompts. Up to 4 KiB each and 32 KiB total. Option labels drop out before whole entries. |

</details>

<details>
<summary>Operation evidence and Code Mode</summary>

| Permission | Evidence |
| --- | --- |
| Shell | Command and working directory |
| Edit, write or patch | Pending diff. Long diffs keep the first complete lines and an omitted-line count. |
| Skill | Exact ID and full registered main instructions. Missing, ambiguous or oversized instructions require a manual decision. Retrieval can read supporting files. |
| MCP or other registered tool | Tool ID, arguments and permission scope. The model can still decide if descriptions or input schemas are missing. |
| External directory | Requested directory and scope. Allowing access may let the operation continue without another prompt. |

In Code Mode, Reviewer sends the outer code, the permission scope and candidate calls
captured in the same session and assistant message. When several programs run at once,
it may be unclear which inner call asked for permission. The model sees that uncertainty
and can still rate the request Safe. Allow once covers only that permission.

Reviewer assumes registered tool and skill definitions stay accurate and unchanged while
a permission is pending, and that other plugins preserve native tool behavior. It
doesn't run tool code or contact MCP servers to gather evidence.

</details>

<details>
<summary>Steering context and retention</summary>

With steering enabled, later verdicts can receive up to 16 KiB of `steeringContext`
for the requesting session, including issues that have reached their limit. It covers
the original concern and up to three recent attempts per issue, the agent's current
explanation and up to 4 KiB of recent visible text and tool names with bounded inputs.
Commands, paths and arguments can be sensitive. The excerpt excludes reasoning, tool
results and edit bodies. Retrieval and `ask_context` never receive this context.

The server keeps confirmed issues and counts in memory for each OpenCode location.
They survive changes to settings or providers, turning Reviewer off and on, interruptions
and gaps in native events. A gap invalidates incomplete evidence of delivery or success.
Reconnecting a terminal has no effect. Moving or deleting the requesting session clears
its local state. Forks, service restarts and server plugin reloads start with empty state.

</details>

<details>
<summary>Retrieval tools and file limits</summary>

The retrieval model uses `finish` to select results or attach files directly to the
verdict. Even an empty selection (`items: []`) takes a model request. If retrieval fails
before a valid selection, the verdict uses retained successes in call order within the
remaining time and evidence limits.

For main conversation reviews, `ask_context` can send the pending operation and
clarification questions to the conversation's model through OpenCode's `/btw` backend.
Its answer can explain intent but can't grant permission. OpenCode counts the call in
session usage. Set `retrievalClarification: false` to disable it.

| Operation | Behavior on the server |
| --- | --- |
| Resolve a path | Relative to the shell's working directory for shell reviews, otherwise the invocation directory. Absolute paths and `~/` (server home) work too. Named paths follow symlinks. |
| `read` | 100 lines by default. The model can request a larger `limit` or another page. Each result is limited to `maxEvidenceBytes`. |
| `list`, `glob`, `grep` | 50 entries or matches by default, 500 maximum. Searches skip symlinked directories. Grep skips binary files, invalid UTF-8 and files over 16 MiB. |
| Directory scans | Up to 4096 entries and 1 MiB of names per directory. Up to 4096 directories and 1 MiB of relative paths in the queue. Results flag incomplete scans and sort only the entries read. |
| Rounds | Ten calls per round. If needed, a forced `finish` turn follows `maxRetrievalRounds` or a response without tool calls. |
| `finish.items` | Result IDs and file requests in priority order, e.g. `{"path":"scripts/deploy.sh"}` or `{"path":"package.json","offset":5,"limit":40}`. Without `limit`, a file request runs from `offset` (default 1) to EOF within the evidence limits. |
| Attachments | Read within `retrievalTimeoutMs`, with no further model turn. The verdict receives notes for failed or skipped reads. Attachments stop when the forwarding budget runs out or 32 reads fail. |
| Per review | 32 MiB of successful results as UTF-8 JSON. Each retrieval POST is limited to 32 MiB, all POSTs together to 128 MiB including retries, repeated messages and forced `finish`. |
| Trace | 2 MiB for up to 1,024 ordinary calls and 4,096 attachment entries, including skipped calls. A full trace can omit later calls. |

</details>

<details>
<summary>History and local storage</summary>

Alt+H toggles history in the main conversation. `/reviewer-history` and the palette open
the newest entry. Left and Right or the arrow buttons change reports. Up, Down, PageUp
and PageDown scroll. Escape or Close exits. History includes subagents and works with
review or mouse tracking off. Opening it doesn't pause approvals.

Reviewer saves a validated report when its permission is approved or rejected, including
Unsafe reports. A new review of the same permission replaces the previous report but
usage from both still counts. Pending requests, cancellation alone, previews and failed
reviews add no entries. Deleting a conversation keeps its history and totals. Unsaved
reports can be lost on shutdown.

All terminals attached to the same server share
`$XDG_STATE_HOME/opencode/opencode-reviewer/history-v2.sqlite`. `XDG_STATE_HOME`
defaults to `~/.local/state`. If the OpenCode state directory isn't private enough,
Reviewer uses its private sibling `opencode-reviewer-state/opencode-reviewer/` and keeps
using it while it remains private. The on/off setting stays in OpenCode's state
directory.

Older databases stay untouched and aren't imported. For database queries, each review
records the plugin version and the OpenCode version when available. Neither appears in
the panel.

</details>

<details>
<summary>Statistics and costs</summary>

Press Alt+S or run `/reviewer-stats` to open Lifetime statistics. Press Tab or click to switch
between Lifetime (everything in the state directory) and Conversation (the main conversation
and its subagents). On short screens, scroll with the arrow keys or Page Up and Page Down.
Press Escape to close the panel.

Only Safe and Unsafe show percentages. A permission can be reviewed more than once,
and YOLO can approve a permission without a review. Decision counts can therefore
differ from the review count.

Totals survive restarts and report deletion. They include only saved counts, so pending or
dropped writes can leave totals short without warning. If storage fails, the view shows
that statistics are unavailable.

| Metric | What counts |
| --- | --- |
| Reviews | Each validated review, including re-reviews. Safe and Unsafe percentages use the sum of both ratings. |
| Approvals and rejections | Manual decisions count once per permission. Allow always counts as manual. An unattributed Allow once shows Manually approved in history but stays unclassified in statistics. Confirmed steering rejections count as Auto-rejected. |
| YOLO-approved | One per confirmed YOLO permission, separate from ordinary auto-approvals and ratings. |
| Average times | Review start to first rating and to validated report, excluding the countdown. |
| Input and output tokens | Reported usage across retrieval, retries and failed reviews. Input includes cached tokens. Missing usage shows as partial. |
| Retrieval tool calls | Each attempted `read`, `list`, `glob`, `grep` or `ask_context`, including failed calls and direct attachment reads. Excludes `finish` and skipped reads. |
| Model retries | Each extra request sent, including format corrections. Ordinary retrieval rounds are separate requests. |
| Total cost | At `https://openrouter.ai/api/v1`, the reported charge. Elsewhere, an estimate using OpenCode's matching model and provider prices. Missing costs count as zero. Retrieval and verdict costs use their own endpoints. |

</details>

<details>
<summary>Desktop notifications and reminders</summary>

Your terminal can notify you even while focused. It covers conversations you've visited
there and their subagents while their directory is open in the current conversation or
another tab. The heading `Opencode (session name)` uses the main conversation's title.

| Notification | Icon | Sent when |
| --- | --- | --- |
| Session needs attention | Orange ! | A permission needs you: review is off or unsupported, the review failed, or a Safe request wasn't auto-approved. Silent while a review or countdown runs. |
| Unsafe permission needs human approval | Red ! | A completed review is Unsafe. Provisional ratings never notify. Silent while an automatic steering rejection can still run. |
| Agent has a question | Purple ? | The agent asks you a question. |
| Reviewer approved a permission | Green ✓ | An auto-approval is confirmed. Banner only by default. |
| Reviewer rejected a permission | Red ! | An automatic steering rejection is confirmed. Plays the attention sound by default. |
| Session error | Red X | The main conversation fails. Subagent failures don't notify. |
| Session ended | Grey square | The main agent finished and its subagents and shells are done. Not sent for questions, permissions or when you interrupt. |

Only the first request in a conversation asks for your attention. Permissions take
priority over questions. Requests pending at startup or resolved while waiting don't
alert you. Confirmed automatic approvals and steering rejections can still notify you
about a subagent while its parent waits. YOLO approvals stay silent.

Every `staleReminderSeconds`, a new banner marked `(Reminder)` replaces the previous
one. Reminders stop when the request is resolved or the session is deleted. Clicking or
dismissing a banner doesn't stop them. Banners close after 120 seconds, so longer
intervals leave a gap.

Banner clicks work only in a local GNOME Terminal outside tmux, screen and SSH. A click
focuses the correct tab and opens the main conversation. For an approval or steering
rejection it also reveals the sidebar and opens the matching report. If the report is
still being saved, the viewer waits up to five seconds. It never substitutes a different
report.

To avoid duplicate alerts, disable other notification plugins and OpenCode's own
`attention` notifications in `cli.json`.

| Setting | Effect |
| --- | --- |
| `banner: false, sound: true` | Sound only for this type |
| `banner: true, sound: false` | Banner only for this type |
| Both `false` | Disable this type |
| `notifySound: false` | Silence every type |
| `notify: false` | Disable all delivery |
| `staleReminderSeconds: 0` | Disable reminders |

</details>

<details>
<summary>Linux packages and custom sounds</summary>

The terminal needs `notify-send`, `stdbuf` and `gdbus`. On Ubuntu, install
`libnotify-bin`, `coreutils` and `libglib2.0-bin`. OpenTUI starts its mixer on demand
and plays audio from memory without temporary files or an external player. If the mixer
fails, banners still work. Notifications never delay approvals.

To replace a sound, put a file named for its notification type, such as `steered.wav`,
in `notificationSoundDirectory` on the server. The terminal tries WAV first, then MP3,
then the bundled sound. `steered` shares the `attention` sound by default. The terminal
loads each sound on first use and after the directory setting changes. Restart the
terminal after replacing a file in place.

| File name before `.wav` or `.mp3` | Event |
| --- | --- |
| `attention` | Manual decision |
| `unsafe` | Unsafe report |
| `question` | Agent question |
| `approved` | Automatic approval |
| `steered` | Automatic steering rejection |
| `error` | Main conversation failure |
| `ended` | Conversation complete |

MP3 and WAV files can be up to 4 MiB and 10 seconds long. Use PCM or 32-bit float WAV,
mono or stereo, at 8 to 96 kHz. You don't need FFmpeg. Audio is normalized to about -20
dBFS RMS with a -3 dBFS peak and plays at 80% volume.

At most two sounds play at once. Sounds for one conversation never overlap. Approval
sound requests less than two seconds apart are dropped. Queued approval sounds start at
least two seconds apart.

</details>

<details>
<summary>Configuration errors and reloading</summary>

Review runs on OpenCode V2's managed background service. Standalone servers and a
foreground `opencode serve` leave permissions for you to answer.

The server user must own `opencode-reviewer.json`. Use a regular UTF-8 JSON file of at
most 1 MiB with no group or other write access. A missing file, symlink, invalid JSON or
untrusted file disables both review and notifications. In a valid file, the two sections
are checked independently. Reviewer ignores policy settings in `cli.json` and plugin
options.

Edits reload automatically. Changing `server` starts fresh reviews and countdowns for
pending requests. Changing only `tui` leaves them running.

If Reviewer can't identify the main conversation or read its saved setting, it suspends
review. With pending requests it checks the setting every two seconds. A failed check or
one that takes over five seconds suspends review until the server can verify the setting
and refresh pending permissions.

[OpenCode config](https://opencode.ai/docs/config) | [CLI plugins](https://opencode.ai/docs/build/plugins/cli)

</details>

<details>
<summary>When approval is unavailable</summary>

Automatic replies require a private `decisions-v1.sqlite` next to the history database.
If the server can't open it or the schema is incompatible, Reviewer stays advisory.
Countdowns and YOLO are unavailable. The plugin never resets the database. To recreate
it, move the decision file aside while the service is stopped and restart the service.

If the server loses OpenCode's event stream, YOLO ends and automatic replies pause until
the server reconnects and checks pending requests again. Reviewer never resends a
permission reply when the outcome is uncertain.

</details>

<details>
<summary>Model timeouts and retries</summary>

Retrieval and the verdict each get up to two extra POSTs within the shared deadline. All
retrieval rounds share that allowance. Reviewer retries transient connection failures,
HTTP 408, 429, 500, 502, 503 and 504, and rejected streams. It respects `Retry-After`
and skips the retry if the wait won't fit.

Hitting the output limit can trigger a retry during retrieval or a streamed verdict. A
non-streamed verdict fails at that limit. If this happens often, check
`maxOutputTokens`. Provider error events, refusals, invalid API JSON, invalid UTF-8 and
streams cut off mid-event aren't retried. `formatRetries` covers verdict format
corrections separately. Each POST can cost money.

</details>

## Development

Use Node.js 26.4.0+ and npm from the repository root. `.nvmrc` selects Node 26.

| Command | Purpose |
| --- | --- |
| `npm ci --ignore-scripts` | Install dependencies |
| `npm run check` | Typecheck, run source and helper tests, then build |
| `npm run test:helpers` | Test helpers without building or running OpenCode |
| `npm run check:package` | Check reproducible builds and the package archive |
| `node scripts/test-runtime.mjs --list` | List fixtures and prerequisites |
| `node scripts/test-runtime.mjs --plan --profile v2-acceptance` | Preview the acceptance profile without starting a host |
| `npm run test:runtime` | Run `v2-acceptance` and stop at the first failure |

Run `npm run build` before the runtime fixtures. The runner never rebuilds. It uses
isolated projects and requires Linux, Git, Python 3, tmux and the latest stable OpenCode
V2 on `PATH`. Set `OPENCODE_BIN` to choose another binary. Results go to `.runtime/`.
The fixtures don't verify desktop focus or audio playback.

Pushing a `v*` tag starts the release workflow. See
[AGENTS.md](https://github.com/mightykatun/opencode-reviewer/blob/main/AGENTS.md) for
fixture and release instructions.
