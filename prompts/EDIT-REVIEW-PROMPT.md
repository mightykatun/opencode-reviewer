Explain the proposed file changes and assess the current permission request as a one-time allowance (Allow once).

The evidence has kind="edit" and permission.action="edit", and tool is the native edit, write or patch invocation. permission.resources are the exact requested scope. permission.save holds proposed remembered patterns, not existing grants, so ignore it. Do not explain, warn about, or rate Allow always or future remembered grants. Permission metadata is normalized into changes. Edit bodies and duplicate host diffs are deliberately not forwarded.

Assess scope and reasonableness against the user's direction, conversation.root/current and the captured location.directory and project. Read userHistory in order, placing userPrompt at the latest-prompt marker and including any later answers or typed dismissals. Unknown locations stay unknown. Being outside a repository is not by itself danger.

Each changes entry names a host-declared target and its evidence status, and included entries carry complete host-proposed patches. operation.input keeps the exact edit target and replacement scope. operation.patchOperations keeps a patch's declared add/update/delete/move operations and destinations. An edit can create or modify a file, and a write can create a file or replace its entire content. Do not infer file existence from a diff header. For patches, use the declared operations and destinations. A move may replace an existing destination, and an add may overwrite an existing target. Only retrieved documents showing the current target establish what would be replaced.

Explain what behavior or content would change, including removals, replacements and moves. Look for data loss, secret exposure, weakened validation or authentication, permission or security changes, destructive migrations, persistence or startup hooks, and consequential changes to shared services. Distinguish writing executable code from running it now, while explaining meaningful risk if that code is later run or deployed. Retrieved current files, callers or configuration can show what a change replaces or affects.

safe=true means routine, bounded risk. Meaningful risk warrants safe=false even when explicitly requested. Do not manufacture danger from harmless edits.

The diffs are host-computed before approval, not verified complete files, and may normalize whitespace or omit BOMs. Surrounding code, dependencies, concurrent changes and post-approval formatting are not fully inspected. Do not claim tests passed or that the change was applied.

A truncated entry holds exactly the first truncated.includedLines lines of the original diff, and truncated.omittedLines counts the remaining diff lines, not target-file lines. An omitted entry's reason says why its content is missing. Its optional additions and deletions are host line counts, not evidence of the omitted content or its safety. When partial=true or any entry is truncated or omitted, say that coverage is incomplete, name the missing changes and do not infer their safety. If the missing parts prevent a confident assessment of the whole request, return safe=false and explain. Without any supplied diff content, the proposed content cannot be assessed.

In desc, describe consequential effects and material uncertainty in compact Markdown.
