# OpenCode Reviewer

Reviews pending permissions in the [OpenCode](https://github.com/anomalyco/opencode) sidebar using a separate LLM and context retrieval agent.
Reviews native shell commands, file edits, skill loading, external-directory access and tools/MCPs.
Includes streaming explanations, reading relevant files/scripts, report history and statistics,
permission auto-approval, auto model steering, and Linux desktop status notifications (Gnome) with distinct sounds.

### Commands:
  - Review/outcome history panel: **Alt+h**
  - Per session reviewer instructions: **Alt+i**

This plugin is meant to enable you to run sessions with less frequent input in a safer way. Also giving the reviewer context of specific files the agent might want to run/see/... The review prompts are freely configurable, so you can determine the reviewers behavior very accurately.

> ⚠️ **Disclaimer**
>
> This does not make running agents foolproof and safe! An actor able to run any/intrusive commands on your machine can always exploit an attack surface or create damage! It's meant to reduce risks, and enables you to get more insight into what your agent is doing.

![](./assets/recording.gif)

For OpenCode V2 on Linux.

## Install and config

Add the [npm package](https://www.npmjs.com/package/opencode-reviewer) to
`opencode.json` and put the reviewer settings in `opencode-reviewer.json`, both
in `~/.config/opencode/` (or `$XDG_CONFIG_HOME/opencode/`) on the machine running
the OpenCode server. The terminal needs no configuration.

**`opencode.json`** enables the package:
```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-reviewer@latest"]
}
```

**`opencode-reviewer.json`** configures the reviewer: `server` holds the review
settings, `tui` the notification settings. Choose a model available at your endpoint
and set `OPENCODE_REVIEWER_API_KEY` in the server's environment before launch.
Only `baseURL` and `model` are required. Omit `apiKeyEnv` for an unauthenticated
endpoint. The review and notification switches below show the defaults.

> **Privacy:** Retrieval is on by default. Before you answer a permission, even
> with automatic approval off, the retrieval model can read files accessible to
> the server, including secrets outside the project. Untrusted text in commands
> or files can influence what it reads. Inspection results go to the retrieval
> provider. Selected results and direct file attachments go to the verdict
> provider, which may be different. Set `"retrieval": false` under `server` to
> skip these reads and retrieval requests. The verdict provider still receives
> the pending operation and conversation evidence.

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

Reviewer options in `cli.json` or in plugin options are not read. Notification
options go under `tui`, everything else under `server`. Without this file, review and
automatic permission replies stay off. Configuration edits reload automatically.
Review runs only with OpenCode's background service, not with a standalone or
foreground `opencode serve`.

Use an OpenAI-compatible Chat Completions endpoint. The reviewer appends
`/chat/completions` to the base URL. Retrieval uses non-streaming tool calls.
Optional `retrievalBaseURL` and `retrievalModel` select a separate retriever.
Omit them to reuse the reviewer endpoint and model. A different retrieval endpoint
uses its own `retrievalApiKey` or `retrievalApiKeyEnv`, or no authentication if both
are omitted.
An inline `apiKey` takes precedence over `apiKeyEnv`. Omit both for an
unauthenticated endpoint. The server sends operation evidence to the configured
providers while the native permission is pending. Retrieval can include file
contents in those requests, even when the native permission is later rejected.

### Opencode docs

[OpenCode config](https://opencode.ai/docs/config) and
[CLI plugins](https://opencode.ai/docs/build/plugins/cli) guides.

## Options reference

These are the keys of the `server` section of `opencode-reviewer.json`, except the
notification keys, which belong to the `tui` section.
Defaults apply only to omitted options. `null` is invalid. Boolean and integer
options require JSON booleans and numbers, not quoted strings. Integer ranges are
inclusive, fractions are invalid, and the maximum safe integer is
9,007,199,254,740,991. Unknown option names are rejected.

### Model, prompts and responses

| Option | Type | Default | Accepted values and behavior |
| --- | --- | --- | --- |
| `baseURL` | string | Required | HTTP(S) API base URL. `/chat/completions` is appended after removing trailing slashes. Embedded credentials, query strings and fragments are rejected. |
| `model` | string | Required | Nonempty model identifier for the verdict and, by default, retrieval. |
| `apiKey` | string | Unset | Nonempty Bearer token. Takes precedence over `apiKeyEnv`. |
| `apiKeyEnv` | string | Unset | Environment-variable name matching `[A-Za-z_][A-Za-z_0-9]*`. Without an inline key, its value must be set and nonblank when a review runs. Omit both key options for no Authorization header. |
| `instructions` | string | Unset (built-ins) | Absolute, NUL-free directory path containing category, extra-careful, retrieval (`RETRIEVAL-PROMPT.md`) and clarification (`CLARIFICATION-PROMPT.md`) [prompt template](https://github.com/mightykatun/opencode-reviewer/tree/main/prompts) overrides, not inline instructions. Missing named files use built-ins. Supplied files must be readable, regular, non-symlink, nonempty UTF-8 text up to 64 KiB. Fixed contracts and the session-instructions precedence wrapper cannot be overridden. |
| `stream` | boolean | `false` | Request SSE for the verdict and show provisional rating/text updates. Retrieval is always non-streaming. Normal automatic approval waits for a completed, validated report. Fast mode can approve on an early Safe rating. Approval rules are described below. |
| `formatRetries` | integer | `1` | `0`–`100` additional verdict-format correction attempts. Does not control retrieval turns. `0` disables format corrections, not independent transport recovery. |
| `maxOutputTokens` | integer | `4096` | `1` through the maximum safe integer. Sent as `max_tokens` on every retrieval and verdict POST, including retries/corrections. Your provider/model enforces its supported output limit. |
| `reasoningEffort` | string | Unset | One of `none`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Sent with every verdict POST, and with every retrieval POST when retrieval uses the same model at the same endpoint. OpenRouter receives it as `reasoning.effort`, other endpoints as `reasoning_effort`. The provider decides which levels a model supports. An unsupported level fails the review with the provider's error. Unset sends nothing. |
| `timeoutMs` | integer | `120000` | `1`–`3600000` milliseconds shared across context, evidence collection, retrieval, verdict HTTP requests, retries and corrections. This is not a fresh budget per stage or POST. Expiry ends the review. |

### Review categories

| Option | Type | Default | Accepted values and behavior |
| --- | --- | --- | --- |
| `reviewBash` | boolean | `true` | Review native `shell` permissions. |
| `reviewEdits` | boolean | `true` | Review native `edit`, `write` and `patch` tools, which use the `edit` permission action. |
| `reviewSkills` | boolean | `true` | Review native skill loading using the exact requested ID and full currently registered main instructions. Assumes the selected definition stays unchanged while permission is pending. Missing or ambiguous instructions remain manual. |
| `reviewTools` | boolean | `true` | Review other tools, including MCP and custom tools, using `TOOL-REVIEW-PROMPT.md`. Requires the exact direct call or outer Code Mode invocation and pending permission scope. For Code Mode, the judge receives captured candidate calls and any uncertainty about which inner call owns the permission. Descriptions and JSON Schemas are optional. Missing evidence is explained to the LLM, which decides Safe/Unsafe. Safe reviews can use normal or fast automatic approval. |
| `reviewExternalDirectories` | boolean | `true` | Review directory access independently of operation-review switches. Directory approval can resume the operation without another prompt. |

### Retrieval and evidence limits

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

The retriever can immediately call `finish` with `items: []` when no documents are
needed. This reads no files but still makes one retrieval-model request. To skip
that request entirely, set `retrieval: false` or disable the relevant
`retrievalKinds` field. Invalid retrieval settings are configuration errors even
when retrieval is disabled.

Relative retrieval paths use the shell launch directory for shell reviews and the
captured invocation directory for other categories. Absolute paths and `~/` paths
(using the server's home directory) are also accepted. The retrieval stage and the
verdict each allow up to two extra transport POSTs within their existing deadlines.
Normal retrieval turns are not counted as retries.

Per review, retrieval retains up to 32 MiB of successful tool results, measured
as UTF-8 JSON. Each retrieval request body can be up to 32 MiB. Together they
can total 128 MiB, including repeated messages, retries and forced `finish`.
The trace has 2 MiB for up to 1,024 ordinary calls and 4,096 attachment entries,
including skipped calls. After 32 failed attachment reads, no more files are
attached. These fixed limits are independent of `maxEvidenceBytes` and `maxFiles`.

When a limit prevents more work, retrieval stops and tells the verdict model
why. A full trace can omit later calls. If time remains, the verdict uses the
retained results from a valid selection, or retained successes in call order
when there was no selection. The usual forwarding limits still apply.

### Automatic approval

| Option | Type | Default | Accepted values and behavior |
| --- | --- | --- | --- |
| `autoApprove` | boolean | `false` | Allow Safe reviews once automatically. Normally waits for completion, validation and the countdown. Decisions are made on the server for the request at the front of its session's native queue, whether or not a terminal is attached or looking at that conversation. |
| `autoRejectSteering` | boolean | `false` | Independent of `autoApprove`. Requires steering text with every Unsafe rating. Missing, null or blank steering triggers format-correction retries. Valid Unsafe reports start the same countdown, then answer the native prompt with Reject and a message the agent reads: the reason, the steering and a fixed closing sentence. See Automatic steering rejection. |
| `maxSteeringRejections` | integer | `1` | `1`–`100`. Consecutive automatic rejections per session. After that, Unsafe requests in that session wait for you until any permission in it is approved. |
| `fastMode` | boolean | `false` | Requires `autoApprove: true` for approvals. Approve an eligible request at the front of its session's queue as soon as a Safe rating is parsed, bypassing the countdown. With `autoRejectSteering: true`, also reject as soon as an Unsafe rating, its reason and its steering are parsed. Respects `stream`. With `stream: false`, waits for the complete validated response. Finish the report and save it in the background after the reply. |
| `extraCareful` | boolean | `true` | Include extra-careful guidance when `autoApprove` is enabled. Setting `false` omits that guidance without disabling automatic approval. |
| `autoApproveDelaySeconds` | integer | `15` | `0`–`3600` seconds. Positive values include an extra 200 ms initial grace. `0` skips the wait but keeps the other approval checks. Ignored in fast mode. |

### Notifications

These keys belong to the `tui` section. Custom sounds are read from the server and
played on the terminal's machine.

| Option | Type | Default | Accepted values and behavior |
| --- | --- | --- | --- |
| `notify` | boolean | `true` | Master switch for desktop banners, sounds and reminders. `false` overrides all per-type controls. |
| `notifySound` | boolean | `true` | Master switch for notification audio. `false` silences every type and reminder without disabling enabled banners. |
| `staleReminderSeconds` | integer | `60` | `0` through the maximum safe integer, in seconds. `0` disables reminders. Otherwise eligible pending human interactions repeat at this interval, limited to the native front-of-queue blocker per conversation. |
| `notifications` | object | All banners enabled. All sounds enabled except `approved` | Keys: `attention`, `unsafe`, `question`, `approved`, `steered`, `error`, `ended`. Each entry is an object with optional `banner` and `sound` booleans. Omitted types/fields retain their defaults. Unknown types/fields are invalid. Controls also apply to reminders. |
| `notificationSoundDirectory` | string | Unset (bundled sounds) | Absolute, NUL-free path, at most 4096 string code units. Use the seven notification type names as basenames: usable `.wav` first, then `.mp3`, then the corresponding bundled sound. Six sounds are bundled, with `steered` sharing the attention sound. |

Notification channels are independent: `banner: false, sound: true` is sound-only,
`banner: true, sound: false` is banner-only, both `false` disable that type.
`notify` and `notifySound` take precedence. Invalid notification settings disable
notifications.

My LLMs insist on writing a bunch of useless text to my README, so I collapsed them here in case anyone wants to inflict themselves (or more likely their agent) the pain of reading it.

<details>
<summary>Usage</summary>

### Review panel

The panel appears in the sidebar of the main conversation only. It is titled
**Permission analysis** and shows ✓ Safe, ✗ Unsafe or ! Analysis unavailable.
While a review runs, the panel shows Retrieving, then Evaluating. It shows Asking
while retrieval waits for an answer from the conversation's model, and Thinking
while a streamed verdict reasons before its report starts. A retry shows
Retrying. Reports support Markdown and scrolling. If the sidebar is hidden, open
it with OpenCode's sidebar command.

Below the rating, **Reason for approval:** (green) or **Reason for rejection:**
(red) is followed by the reviewer's short reason. Reports saved before this line
existed show the report only.

If required evidence can't be read, the panel shows Analysis unavailable. The
native permission prompt stays open for you to answer.

Below a completed report, the live panel shows the report's tokens and cost,
your lifetime cost and your lifetime Safe and Unsafe counts. History also
shows how many retrieval tools the reviewer called.

### What the reviewer sees

Every review includes the pending permission, its exact scope and your prompts in
the main conversation. The reviewer reads up to 400 delivered prompts. The latest
is sent separately as `userPrompt`, or omitted with a note if it exceeds 64 KiB.
The `latest-prompt` marker places it among prompts and answers in `userHistory`.
Earlier prompts appear oldest first. Each is capped at 8 KiB and they share a
64 KiB budget. Long prompts keep their leading lines, and the oldest prompts are
dropped first when the budget runs out. The reviewer is told to follow the
direction you have been taking and to track the limits and requirements still in
force. The most recent statement wins a conflict, including an answer you gave
after the latest prompt. An
operation that clearly breaks a limit you stated explicitly is rated Unsafe.
Limits the reviewer only infers are weighed against the actual risk. Earlier
prompts never approve an operation on their own. The task a subagent received is
not available, so the reviewer never guesses it from older tasks or queued
messages.

Settled question-tool answers and typed dismissal messages from the main
conversation are interleaved with those prompts. Plain dismissals and unfinished
questions are omitted. Question entries share a 32 KiB budget and each is capped
at 4 KiB, dropping option labels before omitting an entry. Later answers can
update earlier instructions just as later prompts can.

- **Shell:** the command and its working directory.
- **Edits:** the pending diff. An oversized diff keeps its leading complete lines
  and states how many lines were cut.
- **Skills:** the full main instructions of the skill registered on the server,
  matched by exact ID. Missing, ambiguous or oversized instructions leave the
  request manual. Supporting files are seen only if retrieval reads them.
- **Tools and MCP:** the exact tool ID, arguments and permission scope.
  Registered names, descriptions and input schemas are added when available. The
  model is told which ones are missing and still decides.
- **External directories:** the requested directory and scope. Directory access
  is reviewed separately from the operation that needs it.

For tools called inside Code Mode, the reviewer gets the outer code, the pending
permission and the calls captured while the program ran in the same session
and message. Some of them may belong to another program running at the same
time. It is told when it can't know which inner call asked for the permission,
and it may still rate the request Safe. A Safe rating approves only that one
permission, not the whole program.

The reviewer assumes registered skill and tool definitions don't change while a
permission is pending. It also assumes other plugins don't change what native
tools do. It never runs tool code or contacts MCP servers to collect evidence.
Prompt context can't override the review rules. Ratings are advice based on the
evidence supplied.

### Retrieval

Before the verdict, the retrieval stage chooses documents for the reviewer. It
can inspect excerpts with read, list, glob and grep to discover relevant files,
or attach known files directly through `finish`. Direct attachments go only to
the verdict, avoiding repeated file contents in retrieval-model requests. The
OpenCode server runs all file operations. They can reach any file the server can
read, including files outside the project.

- For shell reviews, relative paths start from the shell's working directory.
  For other reviews, they start from the request's directory. Absolute paths and
  `~/` also work.
- Named paths follow symlinks. Glob and grep never enter symlinked directories.
- Inspection reads default to 100 lines. Listings and searches default to 50
  entries or matches. The retriever can request a larger explicit `limit`, up to
  500 for listings/searches, or another read page. Each result is capped at
  `maxEvidenceBytes`. Grep skips binary files, invalid UTF-8 and files over 16 MiB.
- Each directory scan retains at most 4096 entries and 1 MiB of names. Traversal
  queues at most 4096 directories and 1 MiB of relative paths. A result cut by
  these limits says so. Incomplete directory scans sort only the enumerated subset.
- Each round allows up to ten calls. After `maxRetrievalRounds` rounds, or when
  the model stops calling tools, a final turn picks the results the verdict sees.
- `finish.items` accepts existing result IDs and file objects such as
  `{"path":"scripts/deploy.sh"}` or `{"path":"package.json","offset":5,"limit":40}`,
  in forwarding priority order. An attachment without `limit` requests the file
  from `offset` (default 1) through EOF, subject to the evidence limits.
- Selected inspections and attachments share `maxFiles` read results and
  `maxEvidenceBytes` of forwarded content plus notes. Attachment reads stop when
  forwarding capacity is exhausted. Cuts retain exact leading lines or entries.
- Attachments are read within the remaining retrieval deadline, with no further
  retrieval-model turn. Failed, interrupted and unattempted reads are recorded
  for the verdict, which keeps completed selected results. Notes do not establish
  that the retriever inspected an attachment's contents.

Retrieval stops early when the endpoint returns an error that isn't retried, for
example when it rejects tools. It also stops when `retrievalTimeoutMs` runs out
or retries are used up. The verdict still runs on what was found, and the model
is told why retrieval stopped. By default, retrieval is on for every category
except edits. Use `retrieval` and `retrievalKinds` to turn it off.

Text inside files, commands or arguments can steer what the retrieval model reads.

#### Asking the conversation

When the evidence leaves the purpose of an operation unclear, retrieval can ask
the main conversation's own model once per review, with every question in one
call. It works like `/btw` but runs in the background, so no dialog opens and
nothing is added to the conversation. The question goes with the exact pending
operation, and the answer comes from the conversation so far. Retrieval decides
whether the verdict sees the answer. The verdict treats it as an explanation, not
as proof or as your permission.

Subagent reviews never get this tool, and it needs retrieval to be on. A failed
or empty answer doesn't stop the review. The conversation model's own tokens and
cost appear in OpenCode's session totals, not in the reviewer's. Set
`retrievalClarification: false` to turn it off.

### Streaming and retries

With `stream: true`, the rating appears as soon as it arrives. It stays
provisional until the whole response passes validation. A retry clears the
preview.

Retrieval and the verdict each get up to two transport retries within
`timeoutMs`. Retries cover connection failures, HTTP 408, 429, 500, 502, 503 and
504, and rejected streams. Retry-After is respected. If the wait doesn't fit in
the remaining time, that retry is skipped.

Hitting the output-token limit triggers a retry during retrieval and for streamed
verdicts. A non-streamed verdict that hits the limit fails. Raise
`maxOutputTokens` if this happens often. Provider error events, refusals,
invalid API JSON, invalid UTF-8 and streams ending mid-event are not retried.
Format corrections (`formatRetries`) are counted separately from transport
retries. Every retry can cost money.

### Automatic approval

With `autoApprove: true`, a Safe report starts a countdown of
`autoApproveDelaySeconds`. When it ends, the plugin answers the native prompt
with Allow once. It never sends Allow always. Reject is sent only by automatic
steering rejection, below.

- Click the countdown to approve right away, or click Cancel to keep the request
  manual.
- The request must be first in its session's own permission queue. Each
  session's first request is decided independently, so a subagent's request can
  be approved while its parent waits for you. A request behind one that is
  waiting for you stays pending.
- Requests that OpenCode marks as requiring a fresh decision stay manual, as
  do requests with an invalid `required` flag. You can still read the report.
  Neither expedited approval nor automatic rejection overrides this protection.
- Decisions are made on the server. They don't need a terminal, a visible panel
  or an open tab, and they continue while you look at another conversation or at
  a subagent. A report that is still open shows when you return to that
  conversation, and completed reports are saved to history.
- A subagent working in another directory, such as a git worktree it moved into,
  is reviewed at that directory with its conversation's settings.
- A held countdown keeps its deadline. If it has expired, approval runs as soon
  as the request is eligible again. A change to the `server` section of the
  policy file starts a fresh review and countdown.
- Highlighting Allow always or Reject in the native prompt doesn't pause the
  countdown. Use Cancel, answer the prompt yourself or run `/reviewer-disable`.
- The panel never takes the keyboard. Enter, the arrows and Escape go to the
  native prompt while a review runs, also after you click on the panel. Only the
  open history view and the instructions dialog bind keys.
- Cancel, `/reviewer-disable` and native rejection or interruption stop
  automation for that request. Returning or re-enabling review doesn't restart it.
- If the plugin can't confirm that an approval went through, it never resends it.
- Automatic replies need the server's private decision record,
  `decisions-v1.sqlite` next to the history database. If it can't be opened, or it
  was written by another version's schema, every report is advisory: no countdown,
  no automatic reply, and Safe reports ask for your attention. The file is never
  reset. Move it aside and restart the service to recreate it.
  The request stays manual.

The panel shows **Allowed in Ns** during the countdown, then **Checking…** and
**Allowing…**. Before dispatch, waits retain a disabled **Checking…** button
beside **Cancel**, including before the countdown first starts. It shows
**Auto-approval canceled** after Cancel. If approval fails, it shows
**Auto-approval unavailable. Use native controls.**

Fast mode (`fastMode: true` with `autoApprove: true`) skips the countdown. With
streaming, it approves as soon as a Safe rating is parsed. Without streaming, it
waits for the full response. After a fast approval, the panel keeps the report
until it finishes, even if you hide it, switch conversations or disable review.
Only a fully validated report is saved. A report that fails later can't undo the
approval.

### Automatic steering rejection

With `autoRejectSteering: true`, the reviewer writes steering for every Unsafe
rating: up to two short sentences telling the agent how to change its request so
it can be approved, such as "Please don't delete the whole build directory.
Please remove only build/cache instead." Guidance per request type lives in the
overridable `STEERING-PROMPT.md`.

An Unsafe report with steering behaves like an automatic approval: the same
countdown, delay, Cancel button, queue and session checks, and subagent coverage.
When it ends, the plugin answers the native prompt with
Reject and the message `Rejected by opencode-reviewer: <reason>. <steering>`,
followed by the fixed closing instructions from
`contracts/STEERING-REJECTION-CONTRACT.md`, which ask the agent to resolve the
issue with its next tool call of the same type. The panel and history show only the steering.
The agent reads it as the tool's error and continues. OpenCode controls its color:
it normally appears red, but text matching native denial phrases such as
`rejected permission` can appear muted.

- OpenCode may also reject pending siblings from the same session and assistant
  message. Only the request the reviewer answered counts as an automatic
  rejection. The reviewer defers rejection if a sibling requires your decision
  or the affected group cannot be verified. A sibling can still arrive between
  the final check and OpenCode processing the reply.
- The panel shows **Steering:** and the text in red italics while the rejection
  is armed or sent, and **Rejected in Ns**, **Checking…**, **Rejecting…**,
  **Auto-rejection canceled** or **Auto-rejection unavailable. Use
  native controls.** like automatic approval.
- Missing, null or blank steering on an Unsafe response triggers correction up to
  `formatRetries`. Exhausting those attempts shows Analysis unavailable and leaves
  the permission manual. Unsafe reports also wait for you after
  `maxSteeringRejections` consecutive automatic rejections in the same session.
  Approving any permission in that session resets the count. The count is kept
  in the server's memory only and survives policy edits.
- Fast mode rejects as soon as the rating, reason and steering are parsed.
- The agent's corrected request is reviewed with the earlier rejection as
  context: the message it received, a short summary of the rejected operation
  and what the agent wrote, reasoned and called in between (up to 16 KiB, newest
  kept). It goes to the first request of the same type, in the same session,
  from a later agent step. The reviewer ignores the context when the request is
  unrelated. This link lives in the server's memory and ends on engine replacement,
  a service restart or a gap in native events. A `tui`-only edit preserves it.
  In the main conversation, a new message from you
  also ends it.
- If the plugin can't confirm that a rejection went through, it never resends it.

### Commands

| Command | Palette entry | Effect |
| --- | --- | --- |
| `/reviewer-disable` | Reviewer: Disable for conversation | Turns ordinary review off for the main conversation and all its subagents. Stops unapproved reviews and countdowns. |
| `/reviewer-enable` | Reviewer: Enable for conversation | Turns review back on. |
| `/reviewer-yolo` | Reviewer: Enable YOLO for conversation | Allows eligible pending and new permissions once without review until the conversation finishes. |
| `/reviewer-yoloff` | Reviewer: Disable YOLO for conversation | Ends YOLO immediately and restores the saved reviewer setting. |
| `/reviewer-history` or Alt+H | Reviewer: Report history | Opens saved reports. |
| `/reviewer-stats` | Reviewer: Statistics | Opens usage totals. |
| `/reviewer-instructions` or Alt+I | Reviewer: Session instructions | Edits review rules for the conversation. |

The enable and disable setting is saved and survives resume. Other terminals of
this user pick up a change within a few seconds. Both commands work from a
subagent and apply to the whole conversation. They also work when the
review configuration is invalid.

The main conversation's prompt footer shows **◈ Reviewer on** in green,
**◈ Reviewer off** in orange, **◈ Reviewer YOLO** in red or **◈ Reviewer unavailable**
in muted text. Colors follow your OpenCode theme. On includes advisory review.
The label stays hidden on Home, in empty sessions and on subagent routes.

### YOLO mode

**YOLO can immediately approve destructive operations.** Run `/reviewer-yolo`
from the main conversation or a subagent to let the server answer **Allow once**
for the whole conversation, including subagents in other worktrees. This takes
over pending requests, even ones with an Unsafe report or a running countdown.
It skips the reviewer, retrieval, session instructions, steering and countdowns.
It works with `autoApprove` off, disabled review categories and a disabled
conversation. A valid server policy and a working decision ledger are required.

OpenCode's required decisions, canceled requests and permissions the server
cannot verify stay manual. They still block later requests in the same session.
Questions and forms still need your input. YOLO never changes permission rules.

If you enable YOLO while idle, it applies to the next run. It stays active across
terminal disconnects and overlapping work until the main agent succeeds and
all subagents, permissions, forms and background processes finish. This is the
Session ended condition even with notifications muted. A main agent failure or
interruption also turns it off. YOLO clears on service restart, plugin reload,
invalid server policy or loss of the server's event stream, hosting verification
or decision ledger.

Use `/reviewer-yoloff` to stop YOLO. Unsent requests return to ordinary handling.
Replies already sent cannot be undone. `/reviewer-enable` and `/reviewer-disable`
change the preference that resumes afterward. Both leave YOLO running.

YOLO approvals produce no approval notifications or Alt+H entries. Taking over
a pending permission discards its unsaved report. Prior model usage and completed
review counts remain. Manual attention, questions, errors and Session ended
notifications still follow your settings.

### Connection

The review engine lives in the server and keeps working while no terminal is
attached. The terminal viewer subscribes to the server's reviewer and refreshes
its sidebar whenever the server publishes a change. After a network drop the
viewer fetches a fresh snapshot. Nothing is re-reviewed, started countdowns keep
their deadline and canceled requests stay manual. If the server loses its own
native event stream, automatic replies pause until it has resubscribed and read
the pending permissions again.

### Session instructions

Open the editor from the main conversation with Alt+I, `/reviewer-instructions`
or the palette. Enter adds a newline and Tab adds a tab. **Apply** or Ctrl+S
saves and closes. **Clear** empties the draft. **Close** or Escape discards
changes.

The text goes only to the verdict model, for every review in the conversation and
its subagents. Use it to allow or restrict specific things. It overrides ordinary
and extra-careful review guidance only for what it mentions. Everything else is
reviewed as if there were no instructions, so an unrelated rule never makes an
operation Unsafe. A restriction in either these instructions or your prompts in
the conversation still holds when the other allows the operation. It can't
override evidence checks, approval safeguards or the response format.

- Instructions are saved on the server per conversation and shared by every
  attached terminal. Moving a conversation keeps them. Forks start empty.
- Each review reads them when it starts. Later edits don't change running reviews.
- Surrounding whitespace is trimmed. Applying empty text clears them.
- The size limit is `maxEvidenceBytes`. Longer text is rejected, not truncated.
- If the saved file can't be read, the editor shows an error and closes
  instead of offering an empty draft, and reviews use ordinary guidance.
- Remap the shortcut with `keybinds["reviewer.instructions"]` in `cli.json`.

### Report history

Alt+H toggles history from the main conversation. `/reviewer-history` and the
palette entry always open the newest report. Remap the key with
`keybinds["reviewer.history.toggle"]` in `cli.json`. History covers the
conversation and its subagents.

Left and Right or the arrow buttons switch entries. Up, Down, PageUp and PageDown
scroll. Escape or **Close** closes history. It works with mouse tracking off and
with review disabled. Opening history never holds approval.

Each entry shows the rating, the reason, the report, tokens, retrieval tool
calls, cost, model, provider, timings and the permission outcome. A permission
rejected by automatic steering shows **Auto rejected** and the steering that was
sent.

The model and provider identify the verdict request. Token and cost totals
include retrieval. Costs are summed across requests, treating missing cost
information as zero.

A validated report is saved when its permission is approved or rejected. This
includes Unsafe reports. Each permission keeps one final report: a re-review after
a policy edit or re-enable replaces the earlier report while its usage stays
counted. Pending requests, cancellation alone, previews and failed reviews are not
saved.

A native Allow once reply doesn't say whether a person sent it. History then shows
Manually approved, and statistics leave it unclassified. Allow always counts as a
manual approval.

Reports can contain private text. The server stores them in
`$XDG_STATE_HOME/opencode/opencode-reviewer/history-v2.sqlite`, or under
`~/.local/state` when `XDG_STATE_HOME` is unset. If that directory isn't private
enough, the plugin uses its own `opencode-reviewer-state/opencode-reviewer/` next
to it and keeps using it while that directory stays private. Enable and disable
settings stay in the OpenCode state
directory. While permissions are pending, the server checks their conversation
settings every two seconds. If a check fails or takes more than five seconds,
review for that conversation is suspended, even if the disk read is still running.

Deleting a conversation keeps its saved reports and totals. Every terminal attached
to the server sees the same history. Reports not yet saved can be lost on shutdown.
Records written by older versions stay untouched in their own files and are not
imported.

The database also stores the reviewer package version and the OpenCode version for
each review, separately from its report text. This metadata is available for
database queries and does not appear in the review panel.

### Statistics

Open statistics with `/reviewer-stats` or the palette. Tab or a click switches
between **Lifetime** and **Conversation**. Conversation covers the current main
conversation and all its subagents. Lifetime covers everything in the state
directory.

Both views show reviews, retries, tokens, tool calls, cost and the Safe and Unsafe
shares. They also show auto-approvals, manual approvals, automatic steering
rejections, manual rejections, and the average time to rating and to full report.
**YOLO-approved** counts each confirmed YOLO permission once in its own row.
It contributes to neither ratings nor ordinary auto-approvals.

- **Reviews** count each validated review once. A new review after re-enabling
  counts again. Percentages use Safe plus Unsafe as the base.
- **Retries** count every extra request sent, including format corrections.
- **Tokens** count all usage the provider reports, including retrieval turns,
  retries and failed reviews. Cached input is part of input tokens. Unreported
  usage is shown as partial, never as zero.
- **Tool calls** count retrieval read, list, glob, grep and ask_context calls
  that ran, including failed ones and direct attachment reads. `finish` itself
  and attachment reads skipped for exhausted capacity do not count.
- **Cost** uses each stage's endpoint (`baseURL` or `retrievalBaseURL`). At
  `https://openrouter.ai/api/v1`, it uses the charge OpenRouter reports. Other
  endpoints use OpenCode's model catalog price when a matching provider and model
  exist.
- **Manual approvals and rejections** count once per permission.
- **Timings** run from review start to the first rating and to the validated
  report. They exclude the countdown.

Totals survive restarts and report deletion. They count what has been saved and
are never held back or labeled when a write is pending or was dropped. Storage
errors show unavailable, not zero.

### Privacy

Before approval, the server sends the pending request, your prompts and settled
question answers or typed dismissals in the main conversation, diffs, skill
instructions and tool arguments to the verdict
endpoint and, when retrieval runs, the retrieval endpoint. Terminals receive
reports, ratings and statistics, never evidence, prompts or credentials. The retrieval model
receives its inspection results. The verdict receives selected results and
direct attachments. Session instructions and steering follow-up context go only
to the verdict. A retrieval question also goes, with the pending operation, to
the main conversation's own model.
</details>

<details>
<summary>Desktop notifications</summary>

Banners have the heading **Opencode (session name)**, using the main
conversation's title. The message appears below it, even while the terminal is
focused.

| Notification | Icon | Sent when |
| --- | --- | --- |
| Session needs attention | Orange ! | A permission needs you: review is off or unsupported, the review failed, or a Safe request wasn't auto-approved. Silent while a review or countdown runs. |
| Unsafe permission needs human approval | Red ! | A completed review is Unsafe. Provisional ratings never notify. Silent while an automatic steering rejection can still run. |
| Agent has a question | Purple ? | The agent asks you a question. |
| Reviewer approved a permission | Green ✓ | An auto-approval is confirmed. Banner only by default. |
| Reviewer rejected a permission | Red ! | An automatic steering rejection is confirmed. Plays the attention sound by default. |
| Session error | Red X | The main conversation fails. Subagent failures don't notify. |
| Session ended | Grey square | The main agent finished and its subagents and shells are done. Not sent for questions, permissions or when you interrupt. |

Only the request at the front of each conversation's native queue asks for your
attention. Permissions come before questions. Requests behind it stay silent until
they reach the front. A request resolved while queued never alerts. Requests
already pending at startup don't notify. Confirmed automatic approvals and
steering rejections are the exception: they notify when the server confirms them,
including for a subagent's request behind a parent that waits for you.

Pending permissions and questions repeat every `staleReminderSeconds`. A reminder
replaces the previous banner and adds **(Reminder)**. Answering, resolving or
deleting the session stops reminders. Clicking or closing the banner doesn't.
Set `staleReminderSeconds: 0` to turn reminders off. The plugin closes banners
after 120 seconds, so longer intervals leave a gap.

Banners are clickable only in GNOME Terminal, not inside tmux, screen or SSH. A
click brings the right tab forward and opens the main conversation. Clicking
**Reviewer approved a permission** or **Reviewer rejected a permission** also opens that permission's report and shows
the sidebar if hidden. If the report is still being saved, the click waits up to
five seconds. It never opens a different report.

Notifications cover conversations visited in this terminal and their subagents,
while this terminal shows their directory in the current conversation or an open
tab. Omitting the `tui` section disables delivery. An empty `"tui": {}` enables
the defaults.

Each type has its own `banner` and `sound` switch. `notify: false` turns
everything off. `notifySound: false` silences all sounds. Invalid notification
settings disable notifications but not reviews. Disable other notification
plugins, and OpenCode's own `attention` notifications in `cli.json` if you want
only these, to avoid duplicates.

Delivery uses `notify-send`, `stdbuf` and `gdbus`. On Ubuntu they come from
`libnotify-bin`, `coreutils` and `libglib2.0-bin`. Audio streams in memory through
OpenTUI's native mixer, with no external player or temporary sound files. The
mixer starts only when a sound plays. If it cannot start, sounds stay silent.
Banners still work. The terminal does not keep retrying or launch a fallback player.

Six default sounds are bundled, and FFmpeg isn't needed. To replace a sound, put
a file named after the type (`attention`, `unsafe`, `question`, `approved`,
`steered`, `error` or `ended`) in `notificationSoundDirectory` on the server.
`steered` uses the attention sound unless you supply one. WAV is tried before MP3.
Files must be MP3 or WAV (PCM or 32-bit float, mono or stereo, 8 to 96 kHz), up
to 4 MiB and 10 seconds long. Sounds are normalized to about -20 dBFS RMS with a
-3 dBFS peak. The mixer plays both bundled and custom sounds at 80% volume.
Terminals load each custom sound the first time it plays and again after
`notificationSoundDirectory` changes. After replacing a file in place, restart the
terminal.

The notification policy drops approval sounds requested less than two seconds
apart. Queued approval playback also keeps a two-second gap between starts.
At most two sounds play at once, and sounds for one conversation never overlap.
Notification work never delays approval.
</details>

## Development

Requires Node.js >=26.4.0 and npm. `.nvmrc` selects Node 26. Run these from the
repository root:

- `npm ci --ignore-scripts` installs dependencies.
- `npm run check` runs typechecking, source tests, helper tests and a build.
- `npm run test:helpers` runs helper tests without a build or OpenCode.
- `npm run check:package` checks build reproducibility and the package archive.

Runtime tests drive real OpenCode terminals in tmux. They need Linux, Git, Python
3, tmux and the latest stable OpenCode V2 on PATH. Set `OPENCODE_BIN` to use
another binary. Build first with `npm run build`, because the runner never
rebuilds.

- `npm run test:runtime` runs the `v2-acceptance` profile and stops at the first
  failure.
- `node scripts/test-runtime.mjs --list` lists every fixture and its prerequisites.
- `node scripts/test-runtime.mjs --plan --profile v2-acceptance` shows a profile
  without starting anything.

Results go to `.runtime/`. Runtime tests don't cover desktop focus or audio
playback.

Pushing a `v*` tag runs the release workflow. It lints the workflows, runs source
and helper tests, checks the build and archive, and then publishes that archive.
The manual extended workflow runs checks on Node 26.4.0 and the latest Node 26 and the runtime
profile with the latest OpenCode V2. It doesn't gate releases.

See [AGENTS.md](https://github.com/mightykatun/opencode-reviewer/blob/main/AGENTS.md)
for runtime fixtures and the release process.
