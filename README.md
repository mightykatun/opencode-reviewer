# OpenCode Reviewer

Reviews pending permissions in the [OpenCode](https://github.com/anomalyco/opencode) sidebar using a separate LLM and context retrieval agent.
Reviews native shell commands, file edits, skill loading, external-directory access and tools/MCPs.
Includes streaming explanations, reading relevant files/scripts, report history and statistics,
permission auto-approval, auto model steering, and Linux desktop status notifications (Gnome) with distinct sounds.

### Commands:
  - Toggle Reviewer for the conversation: **Alt+R**
  - Toggle YOLO while Reviewer is on: **Alt+Y**
  - Review/outcome history panel: **Alt+H**
  - Per session reviewer instructions: **Alt+I**

This plugin is meant to enable you to run sessions with less frequent input in a safer way. Also giving the reviewer context of specific files the agent might want to run/see/... The review prompts are freely configurable, so you can determine the reviewers behavior very accurately.

> ⚠️ **Disclaimer**
>
> This does not make running agents foolproof and safe! An actor able to run any/intrusive commands on your machine can always exploit an attack surface or create damage! It's meant to reduce risks, and enables you to get more insight into what your agent is doing.

![](./assets/recording.gif)

For OpenCode V2 on Linux.

## Install and config

[Commands](#commands-and-shortcuts) | [Automatic replies](#automatic-replies) | [YOLO](#yolo-mode) | [Privacy](#privacy) | [History](#report-history) | [Notifications](#desktop-notifications) | [Settings](#options-reference) | [Troubleshooting](#troubleshooting) | [Development](#development)

### 1. Add the plugin to OpenCode

Review runs on OpenCode V2's managed background service. Standalone servers and a
foreground `opencode serve` leave permissions for you to answer.

Add [opencode-reviewer](https://www.npmjs.com/package/opencode-reviewer) to the
`plugins` array in the global `opencode.json` on the server. Look in
`~/.config/opencode/` or, if set, `$XDG_CONFIG_HOME/opencode/`. OpenCode loads the
terminal viewer automatically, so you don't need a plugin entry in `cli.json`.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-reviewer@latest"]
}
```

### 2. Choose a reviewer model

Create `opencode-reviewer.json` next to `opencode.json`. Only `baseURL` and `model`
under `server` are required. Use an OpenAI-compatible API base URL without the
`/chat/completions` suffix. Reviewer adds it for you.

Replace `your-model` with a model your provider offers. Set `OPENCODE_REVIEWER_API_KEY`
in the server's environment before launch, or omit `apiKeyEnv` if the endpoint needs no
authentication. This example turns off file retrieval and leaves out desktop
notifications.

```json
{
  "server": {
    "baseURL": "https://openrouter.ai/api/v1",
    "model": "your-model",
    "apiKeyEnv": "OPENCODE_REVIEWER_API_KEY",
    "retrieval": false
  }
}
```

> **Privacy:** Retrieval is on by default. Before you answer a permission, even
> with automatic approval off, the retrieval model can read files accessible to
> the server, including secrets outside the project. Untrusted text in commands
> or files can influence what it reads. Inspection results go to the retrieval
> provider. Selected results and direct file attachments go to the verdict
> provider, which may be different. Set `"retrieval": false` under `server` to
> skip these reads and retrieval requests. The verdict provider still receives
> the pending operation and conversation evidence.

<details>
<summary>Full opencode-reviewer.json example with retrieval and desktop notifications</summary>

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

</details>

### 3. Check your first review

When OpenCode asks for permission, look for **Permission analysis** in the main
conversation's sidebar. The panel shows `✓ Safe` or `✗ Unsafe`. If Reviewer can't read
required evidence or finish the review, you'll see `! Analysis unavailable`. By default
you decide. Enter, the arrow keys and Escape still control OpenCode's prompt even after
you click the panel.

<details>
<summary>Reading the live report</summary>

The panel shows `Retrieving` while the model looks for context, `Asking` if it consults
the conversation model and `Evaluating` while it assesses the request. `Thinking`
appears only during streamed reasoning before the answer starts. A retry clears the
preview and shows `Retrying`.

Scroll through the Markdown report to read the explanation. A short reason appears under
`Reason for approval:` in green or `Reason for rejection:` in red. Older reports may
lack this line. Below the report you'll find its token count and cost, plus lifetime
cost and Safe and Unsafe counts.

</details>

## Commands and shortcuts

Press Ctrl+P to open the command palette. Alt+R and Alt+Y take effect immediately across
the conversation, even during a permission prompt or from a subagent. Neither asks for
confirmation.

| Command | Palette entry | Effect |
| --- | --- | --- |
| `/reviewer` or Alt+R | Reviewer: Toggle for conversation | Turns review on or off for the main conversation and all its subagents. Turning it off also ends YOLO and stops pending reviews and countdowns. |
| `/reviewer-yolo` or Alt+Y | Reviewer: Toggle YOLO mode | Switches between ordinary review and temporary YOLO. Has no effect while Reviewer is off. |
| `/reviewer-history` or Alt+H | Reviewer: Report history | Opens saved reports. |
| `/reviewer-stats` | Reviewer: Statistics | Opens usage totals. |
| `/reviewer-instructions` or Alt+I | Reviewer: Session instructions | Edits review rules for the conversation. |

Turning Reviewer back on always starts ordinary review. Reviewer remembers the setting
when you resume, and other terminals pick it up within a few seconds. You can change it
even if the review configuration is invalid.

The main conversation's footer shows `■ reviewer on` in green (including advisory
review), `■ reviewer off` in orange, `■ reviewer yolo` in red or
`■ reviewer unavailable` in muted text. Colors follow your theme. The label appears
before the first message and stays hidden on Home and subagent screens.

<details>
<summary>Remap shortcuts in <code>cli.json</code></summary>

| Default | Setting |
| --- | --- |
| Alt+R | `keybinds["reviewer.toggle"]` |
| Alt+Y | `keybinds["reviewer.yolo"]` |
| Alt+H | `keybinds["reviewer.history.toggle"]` |
| Alt+I | `keybinds["reviewer.instructions"]` |

</details>

### Session instructions

Use Alt+I or `/reviewer-instructions` in the main conversation to set rules for it and
its subagents. Only the model that rates the request (the verdict model) receives them.
Each review uses the rules saved when it starts. The server shares them across terminals
and keeps them when you move the conversation. Forks start empty.

Your rules override ordinary and extra-careful guidance only on the subjects they cover.
If either your prompts or your session instructions forbid an action, the restriction
stands even if the other allows it. The rules can't override evidence checks, approval
safeguards or the response format.

<details>
<summary>Save, clear or discard instructions</summary>

Enter inserts a newline and Tab inserts a tab. Apply or Ctrl+S saves and closes the
editor. To remove saved instructions, click Clear and then Apply. Close or Escape
discards edits. The editor trims surrounding whitespace and rejects text over
`maxEvidenceBytes`. If it can't read the saved file, it shows an error and closes.
Reviews then use ordinary guidance.

</details>

## Automatic replies

**Closing the terminal doesn't stop automatic replies.** The server keeps reviewing
requests even if you hide the sidebar, change tabs or disconnect. When you reconnect,
the viewer gets the current report. Countdowns keep their deadlines and canceled
requests stay manual.

Only the first pending permission in each session can receive an automatic reply. If it
needs your decision, later requests in that session wait. A subagent can still proceed
in its own session, even in another worktree.

Even in YOLO, you decide if you canceled automation, the server can't verify the request
or OpenCode requires your decision. An invalid `required` flag also keeps a request
manual. Questions and forms still need your input. Reviewer never sends Allow always or
changes permission rules.

### Automatic approval

With `autoApprove: true`, a validated Safe report starts a countdown once the request is
eligible. After `autoApproveDelaySeconds` (15 seconds by default), Reviewer sends Allow
once. Click the countdown to approve immediately or click Cancel to keep that request
manual, even if you later turn Reviewer off and on.

You can still click Cancel while the `Checking…` button is disabled. Highlighting a
choice in OpenCode's prompt doesn't pause the countdown. To stop it, cancel, answer the
prompt yourself or turn Reviewer off with Alt+R. If a check delays the reply past the
deadline, Reviewer can act as soon as the request becomes eligible again.

### Automatic steering rejection

Set `autoRejectSteering: true` to let Reviewer reject Unsafe requests even when
`autoApprove` is off. After the same checks and countdown as an approval, Reviewer sends
Reject with a reason and a suggested correction of up to two sentences. The agent sees a
tool error and can try again. Customize the guidance in `STEERING-PROMPT.md`.

OpenCode may also reject other pending requests from the same session and assistant
message. Reviewer waits if it can't verify the group or if another request in it
requires your decision. A new request can still arrive between the check and the reply.
Only the targeted permission counts as an automatic rejection.

<details>
<summary>Rejection limits, countdown messages and what the agent receives</summary>

After `maxSteeringRejections` consecutive automatic rejections in a session (one by
default), you decide subsequent Unsafe requests until a permission in that session is
approved. The server keeps the count in memory across policy edits.

| Stage | Approval | Steering rejection |
| --- | --- | --- |
| Countdown | Allowed in Ns | Rejected in Ns |
| Waiting for checks | Checking… | Checking… |
| Sending the reply | Allowing… | Rejecting… |
| After Cancel | Auto-approval canceled | Auto-rejection canceled |
| Failed | ! Auto-approval unavailable. Use native controls. | ! Auto-rejection unavailable. Use native controls. |

When an automatic rejection is armed or sent, the panel shows `Steering:` and the
suggestion in red italics. For example:

> "Please don't delete the whole build directory. Please remove only build/cache instead."

The agent receives `Rejected by opencode-reviewer: <reason>. <steering>` followed by
instructions from `contracts/STEERING-REJECTION-CONTRACT.md` to correct its next tool
call of the same type. OpenCode usually displays the error in red, but phrases like
`rejected permission` can appear muted. If steering is missing, null or blank after
`formatRetries`, the panel shows `Analysis unavailable` and you decide.

</details>

### Fast mode

`fastMode: true` skips the countdown for automatic replies you've enabled. With
`stream: true`, Reviewer can approve on a provisional Safe rating or reject as soon as
it has an Unsafe rating, reason and steering. Without streaming, it waits for the full
validated response.

Once OpenCode confirms the reply, the report continues even if you hide the panel,
change conversations or turn Reviewer off. Only a validated report goes into history. A
later failure can't undo the reply.

### YOLO mode

**Alt+Y can immediately approve destructive operations.** With Reviewer on,
`/reviewer-yolo` or Alt+Y sends Allow once for eligible pending and new requests across
the conversation, including subagents in other worktrees. Even requests already rated
Unsafe or counting down can go through. YOLO skips review, retrieval, session
instructions, steering and countdowns. It works with `autoApprove` off or review
categories disabled, but needs valid server settings and a working
[decision ledger](#safe-requests-still-need-approval).

Press Alt+Y again to return pending requests to ordinary review, or Alt+R to turn both
off. You can't undo replies already sent. While Reviewer is off, Alt+Y has no effect and
shows no message.

If you enable YOLO while idle, it applies to the next run. It stays on through terminal
disconnects, overlapping work and valid policy edits until the main agent succeeds and
all subagents, permissions, forms and background work finish. Muting notifications
doesn't affect expiration.

YOLO discards unsaved reports for requests it takes over. Earlier usage and completed
reviews still count. YOLO approvals have a separate count in [statistics](#statistics)
and produce no history entries or approval notifications. Other alerts follow your
settings.

<details>
<summary>What else ends YOLO?</summary>

YOLO also ends if the main conversation fails, is interrupted or is deleted. A service
restart, plugin reload, invalid server policy or loss of the event stream, hosting
verification or decision ledger clears it too.

</details>

## Privacy

The verdict provider and, when retrieval runs, the retrieval provider can receive the
permission, its scope, operation details and your main conversation prompts and answers
**before you decide**, even if you later reject the request. Only the verdict model gets
session instructions and steering follow-up context. The terminal viewer receives
reports, ratings and statistics. Reviewer doesn't send it raw evidence, provider
credentials or model prompts. Reports can contain private text.

### What the reviewer sees

Reviewer puts delivered prompts, answers to questions and typed dismissals in
chronological order. It skips queued prompts, unfinished questions and dismissals
without a message. OpenCode doesn't expose the subagent's assigned task to the reviewer,
so it doesn't try to infer it from older tasks.

If your instructions conflict, the latest statement wins, including an answer you gave
after your last prompt. The model is instructed to rate clear violations of your
explicit limits Unsafe and weigh inferred limits against the risk. Earlier prompts alone
don't authorize an action. Conversation context can't override review rules.

| Permission | Evidence |
| --- | --- |
| Shell | Command and working directory |
| Edit, write or patch | Pending diff. Long diffs keep the first complete lines and an omitted-line count. |
| Skill | Exact ID and full registered main instructions. Missing, ambiguous or oversized instructions require a manual decision. Retrieval can read supporting files. |
| MCP or other registered tool | Tool ID, arguments and permission scope. The model can still decide if descriptions or input schemas are missing. |
| External directory | Requested directory and scope. Allowing access may let the operation continue without another prompt. |

<details>
<summary>How Reviewer handles ambiguous Code Mode calls</summary>

In Code Mode, Reviewer sends the outer code, the permission scope and candidate calls
captured in the same session and assistant message. When several programs run at once,
it may be unclear which inner call asked for permission. The model sees that uncertainty
and can still rate the request Safe. Allow once covers only that permission.

Reviewer assumes registered tool and skill definitions stay accurate and unchanged while
a permission is pending, and that other plugins preserve native tool behavior. It
doesn't run tool code or contact MCP servers to gather evidence.

</details>

<details>
<summary>Conversation limits and follow-up after a steering rejection</summary>

| Main conversation | What fits in a review |
| --- | --- |
| Latest of up to 400 delivered prompts | `userPrompt` holds up to 64 KiB. A longer prompt is omitted with a note. An empty or attachment-only prompt still counts as the latest. |
| Earlier prompts | `userHistory` runs oldest first, with a `latest-prompt` marker. Up to 8 KiB per earlier prompt and 64 KiB total. Long prompts keep their first lines. The oldest drop out first. |
| Answers and typed dismissals | Interleaved with prompts. Up to 4 KiB each and 32 KiB total. Option labels drop out before whole entries. |

After a confirmed steering rejection, Reviewer can link the first request of the same
type in a later step of that session to the rejection. The verdict model gets the
rejection message, a short summary of the operation and up to 16 KiB of intervening
agent text, reasoning and tool calls with inputs. The newest items take priority. Tool
results are excluded.

Reviewer skips this context if it can't establish the link. The link exists only in
memory. It ends on review engine replacement, service restart or a gap in native events.
A new user message also ends it for main-session requests. A `tui`-only edit preserves
it.

</details>

### Retrieval

By default, `retrieval` runs for every category except edits. The retrieval model can
call `read`, `list`, `glob` and `grep` on the server. Its provider sees the inspection
results. The model uses `finish` to select results and can attach files directly to the
verdict without seeing their contents. Returning `items: []` immediately skips file
reads but still takes one model request. To skip that request, set `retrieval: false` or
turn off the category in `retrievalKinds`.

Once per review in the main conversation, `ask_context` can send the pending operation
and all clarification questions to that conversation's model through OpenCode's `/btw`
backend. Nothing opens or appears in the chat. The answer can explain intent to the
verdict model but can't grant permission. A missing answer doesn't stop review. OpenCode
counts the call in session usage. Subagent reviews never use it. Set
`retrievalClarification: false` to disable it.

<details>
<summary>What gets through if retrieval fails, times out or reaches a limit</summary>

If retrieval fails or times out, the verdict still runs if time remains in `timeoutMs`.
The model gets the reason and the completed results selected by `finish`, even if some
attachments failed. Without a valid selection it gets retained successes in call order.
`maxFiles` limits the read results forwarded, not how many files the retriever can
inspect. Content and notes share `maxEvidenceBytes`. Retrieval reserves no time for the
verdict.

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

## Report history

Alt+H toggles history in the main conversation. `/reviewer-history` and the palette open
the newest entry. Left and Right or the arrow buttons change reports. Up, Down, PageUp
and PageDown scroll. Escape or Close exits. History includes subagents and works with
review or mouse tracking off. Opening it doesn't pause approvals.

Each entry shows the rating, reason, report and outcome. Auto rejected includes the
steering sent to the agent. The model and provider identify the verdict request. The
entry also shows timings and retrieval tool calls. Tokens and cost include retrieval.

Reviewer saves a validated report when its permission is approved or rejected, including
Unsafe reports. A new review of the same permission replaces the previous report but
usage from both still counts. Pending requests, cancellation alone, previews and failed
reviews add no entries. Deleting a conversation keeps its history and totals. Unsaved
reports can be lost on shutdown.

### Statistics

Open `/reviewer-stats` and press Tab or click to switch between Lifetime (everything in
the state directory) and Conversation (the main conversation and its subagents). Totals
survive restarts and report deletion. They include only saved counts, so pending or
dropped writes can leave totals short without warning. If storage fails, the view shows
that statistics are unavailable.

<details>
<summary>How to read the counts and costs</summary>

| Metric | What counts |
| --- | --- |
| Reviews | Each validated review, including re-reviews. Safe and Unsafe percentages use the sum of both ratings. |
| Retries | Each extra request sent, including format corrections. Ordinary retrieval rounds are separate requests. |
| Tokens | Reported usage across retrieval, retries and failed reviews. Input includes cached tokens. Missing usage shows as partial. |
| Tool calls | Each attempted `read`, `list`, `glob`, `grep` or `ask_context`, including failed calls and direct attachment reads. Excludes `finish` and skipped reads. |
| Cost | At `https://openrouter.ai/api/v1`, the reported charge. Elsewhere, an estimate using OpenCode's matching model and provider prices. Missing costs count as zero. Retrieval and verdict costs use their own endpoints. |
| Approvals and rejections | Manual decisions count once per permission. Allow always counts as manual. An unattributed Allow once shows Manually approved in history but stays unclassified in statistics. Confirmed steering rejections count as Auto-rejected. |
| YOLO-approved | One per confirmed YOLO permission, separate from ordinary auto-approvals and ratings. |
| Average times | Review start to first rating and to validated report, excluding the countdown. |

</details>

<details>
<summary>Where the server stores reports</summary>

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

## Desktop notifications

Omit `tui` from `opencode-reviewer.json` to turn off desktop notifications. Use
`"tui": {}` to enable the defaults. Your terminal can notify you even while focused. It
covers conversations you've visited there and their subagents while their directory is
open in the current conversation or another tab. The heading `Opencode (session name)`
uses the main conversation's title.

To avoid duplicate alerts, disable other notification plugins and OpenCode's own
`attention` notifications in `cli.json`.

<details>
<summary>Banner text, icons and when each notification appears</summary>

| Notification | Icon | Sent when |
| --- | --- | --- |
| Session needs attention | Orange ! | A permission needs you: review is off or unsupported, the review failed, or a Safe request wasn't auto-approved. Silent while a review or countdown runs. |
| Unsafe permission needs human approval | Red ! | A completed review is Unsafe. Provisional ratings never notify. Silent while an automatic steering rejection can still run. |
| Agent has a question | Purple ? | The agent asks you a question. |
| Reviewer approved a permission | Green ✓ | An auto-approval is confirmed. Banner only by default. |
| Reviewer rejected a permission | Red ! | An automatic steering rejection is confirmed. Plays the attention sound by default. |
| Session error | Red X | The main conversation fails. Subagent failures don't notify. |
| Session ended | Grey square | The main agent finished and its subagents and shells are done. Not sent for questions, permissions or when you interrupt. |

</details>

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

<details>
<summary>Linux packages, custom sounds and volume</summary>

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

## Options reference

Put notification settings under `tui` and everything else under `server`. Defaults apply
only to omitted keys. Unknown options and `null` values are invalid. Retrieval settings
must be valid even when retrieval is off. Use JSON booleans and integers without quotes.
Integer ranges include both endpoints. The maximum safe integer is
9,007,199,254,740,991.

The server user must own `opencode-reviewer.json`. Use a regular UTF-8 JSON file of at
most 1 MiB with no group or other write access. A missing file, symlink, invalid JSON or
untrusted file disables both review and notifications. In a valid file, the two sections
are checked independently. Reviewer ignores policy settings in `cli.json` and plugin
options.

Edits reload automatically. Changing `server` starts fresh reviews and countdowns for
pending requests. Changing only `tui` leaves them running.

<details>
<summary>Model, credentials, prompt files and responses</summary>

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

</details>

<details>
<summary>Review categories</summary>

| Option | Type | Default | Accepted values and behavior |
| --- | --- | --- | --- |
| `reviewBash` | boolean | `true` | Review native `shell` permissions. |
| `reviewEdits` | boolean | `true` | Review native `edit`, `write` and `patch` tools, which use the `edit` permission action. |
| `reviewSkills` | boolean | `true` | Review native skill loading using the exact requested ID and full currently registered main instructions. Assumes the selected definition stays unchanged while permission is pending. Missing or ambiguous instructions remain manual. |
| `reviewTools` | boolean | `true` | Review other tools, including MCP and custom tools, using `TOOL-REVIEW-PROMPT.md`. Requires the exact direct call or outer Code Mode invocation and pending permission scope. For Code Mode, the judge receives captured candidate calls and any uncertainty about which inner call owns the permission. Descriptions and JSON Schemas are optional. Missing evidence is explained to the LLM, which decides Safe/Unsafe. Safe reviews can use normal or fast automatic approval. |
| `reviewExternalDirectories` | boolean | `true` | Review directory access independently of operation-review switches. Directory approval can resume the operation without another prompt. |

</details>

<details>
<summary>Retrieval model, file access and evidence limits</summary>

Retrieval uses the verdict endpoint and model unless you set `retrievalModel`,
`retrievalBaseURL` or both. The retrieval model must support non-streaming tool calls.
If `retrievalBaseURL` differs from `baseURL`, the server won't send your verdict
credentials there. Set `retrievalApiKey` or `retrievalApiKeyEnv` if it needs
authentication. At the same endpoint, either setting replaces the inherited credentials.
An inline `apiKey` takes precedence over `apiKeyEnv`.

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

</details>

<details>
<summary>Automatic approval, steering and fast mode</summary>

| Option | Type | Default | Accepted values and behavior |
| --- | --- | --- | --- |
| `autoApprove` | boolean | `false` | Allow Safe reviews once automatically. Normally waits for completion, validation and the countdown. Decisions are made on the server for the request at the front of its session's native queue, whether or not a terminal is attached or looking at that conversation. |
| `autoRejectSteering` | boolean | `false` | Independent of `autoApprove`. Requires steering text with every Unsafe rating. Missing, null or blank steering triggers format-correction retries. Valid Unsafe reports start the same countdown, then answer the native prompt with Reject and a message the agent reads: the reason, the steering and a fixed closing sentence. See Automatic steering rejection. |
| `maxSteeringRejections` | integer | `1` | `1`–`100`. Consecutive automatic rejections per session. After that, Unsafe requests in that session wait for you until any permission in it is approved. |
| `fastMode` | boolean | `false` | Requires `autoApprove: true` for approvals. Approve an eligible request at the front of its session's queue as soon as a Safe rating is parsed, bypassing the countdown. With `autoRejectSteering: true`, also reject as soon as an Unsafe rating, its reason and its steering are parsed. Respects `stream`. With `stream: false`, waits for the complete validated response. Finish the report and save it in the background after the reply. |
| `extraCareful` | boolean | `true` | Include extra-careful guidance when `autoApprove` is enabled. Setting `false` omits that guidance without disabling automatic approval. |
| `autoApproveDelaySeconds` | integer | `15` | `0`–`3600` seconds. Positive values include an extra 200 ms initial grace. `0` skips the wait but keeps the other approval checks. Ignored in fast mode. |

</details>

<details>
<summary>Desktop notifications, sounds and reminders</summary>

| Option | Type | Default | Accepted values and behavior |
| --- | --- | --- | --- |
| `notify` | boolean | `true` | Master switch for desktop banners, sounds and reminders. `false` overrides all per-type controls. |
| `notifySound` | boolean | `true` | Master switch for notification audio. `false` silences every type and reminder without disabling enabled banners. |
| `staleReminderSeconds` | integer | `60` | `0` through the maximum safe integer, in seconds. `0` disables reminders. Otherwise eligible pending human interactions repeat at this interval, limited to the native front-of-queue blocker per conversation. |
| `notifications` | object | All banners enabled. All sounds enabled except `approved` | Keys: `attention`, `unsafe`, `question`, `approved`, `steered`, `error`, `ended`. Each entry is an object with optional `banner` and `sound` booleans. Omitted types/fields retain their defaults. Unknown types/fields are invalid. Controls also apply to reminders. |
| `notificationSoundDirectory` | string | Unset (bundled sounds) | Absolute, NUL-free path, at most 4096 string code units. Use the seven notification type names as basenames: usable `.wav` first, then `.mp3`, then the corresponding bundled sound. Six sounds are bundled, with `steered` sharing the attention sound. |

| Setting | Effect |
| --- | --- |
| `banner: false, sound: true` | Sound only for this type |
| `banner: true, sound: false` | Banner only for this type |
| Both `false` | Disable this type |
| `notifySound: false` | Silence every type |
| `notify: false` | Disable all delivery |
| `staleReminderSeconds: 0` | Disable reminders |

</details>

## Troubleshooting

### No review appears

Check that OpenCode asks for permission and the matching
[review category](#options-reference) is enabled. The managed background service needs a
valid `server` section. If Reviewer can't identify the main conversation or read its
saved setting, it suspends review. With pending requests it checks the setting every two
seconds. A failed check or one that takes over five seconds suspends review until the
server can verify the setting and refresh pending permissions.

### Safe requests still need approval

Check for `autoApprove: true` and an eligible request. Automatic replies require a
private `decisions-v1.sqlite` next to the history database. If the server can't open it
or the schema is incompatible, Reviewer stays advisory. Countdowns and YOLO are
unavailable. The plugin never resets the database. To recreate it, move the decision
file aside while the service is stopped and restart the service.

If the server loses OpenCode's event stream, YOLO ends and automatic replies pause until
the server reconnects and checks pending requests again. Reviewer never resends a
permission reply when the outcome is uncertain.

<details>
<summary>Streaming errors, output limits and retries</summary>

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

[OpenCode config](https://opencode.ai/docs/config) | [CLI plugins](https://opencode.ai/docs/build/plugins/cli)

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

Pushing a `v*` tag starts the release workflow. It lints workflows, runs source and
helper tests, verifies the build and archive and publishes that same archive. The
separate manual workflow checks Node 26.4.0 and the latest Node 26 and runs the
acceptance profile on the latest stable OpenCode V2. Releases don't depend on it. See
[AGENTS.md](https://github.com/mightykatun/opencode-reviewer/blob/main/AGENTS.md) for
fixture and release details.
