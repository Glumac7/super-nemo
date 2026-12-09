# SUPER-NEMO: pre-task state and scope audit

## Pre-task state (before implementation)

- For tasks that change runtime behavior, before implementation record the paths and identities of pre-existing relevant tracked and untracked workspace changes in `$SN/task.md`, and preserve enough state under `$SN` to reconstruct them safely for comparison. Exclude secrets and ignored private files; record any resulting capture limits. Documentation-only tasks do not require this comparison-state capture. Preserve user work in place: do not stash/reset it or modify the default branch.
- In every mode, retain the pre-task path inventory and safe state identities needed to attribute later changes (§ Scope audit). Documentation-only work needs no full workspace copy or behavioral comparison snapshot.

## Scope audit (orchestrator, all modes)

Before accepting any author output and again before handoff, mechanically inventory the candidate/worktree from its repository root against the session-held base. Run these read-only commands, not an agent's summary; retain complete NUL-delimited records using NUL-aware tooling (no newline splitting or truncated lists):

```sh
git diff --no-ext-diff --no-textconv --name-status -z -M "$BASE" HEAD --
git diff --no-ext-diff --no-textconv --name-status -z -M --cached HEAD --
git diff --no-ext-diff --no-textconv --name-status -z -M --
git ls-files --others --exclude-standard -z --
```

Union all paths, including deletions and **both** rename endpoints; the three diffs cover committed, staged and unstaged changes independently. The last command includes hidden nonignored untracked additions; never scan ignored private files. Run the same inventory before work and compare the union of pre-task and candidate paths, so disappearance of pre-existing untracked files is not missed. Retain safe pre-task identities in session state: HEAD plus `git status --porcelain=v2 -z --untracked-files=all` for index identities/modes, and `git hash-object --no-filters -- "$path"` only for known non-sensitive changed regular files needing worktree/untracked identity; record absence for deletions. Never hash/read secrets or dereference symlinks for capture; record attribution limits instead. No full workspace copy is required for this audit.

Compare task-attributable paths with the session-held owner bounds and inspect their changes against the pre-task identities/state, not just clean HEAD. Unchanged pre-existing edits are neither violations nor permission to edit those paths; subsequent edits on a dirty path still need attribution and authorization. Unproven attribution leaves acceptance pending, never blanket-exempt dirty paths or erase user work.

Identify all repo dependency manifests/lockfiles (root and nested, including new/deleted files and both rename endpoints). Inspect their actual changes in each layer, even inside allowed paths; for each safe selected manifest path, use:

```sh
git diff --no-ext-diff --no-textconv "$BASE" HEAD -- "$path"
git diff --no-ext-diff --no-textconv --cached HEAD -- "$path"
git diff --no-ext-diff --no-textconv -- "$path"
```

Use the same scoped commands for review diffs; for each reviewed safe untracked regular file, append `git diff --no-ext-diff --no-textconv --no-index -- /dev/null "$path"` (exit 1 means differences, not failure). Inspect names/safety before contents; do not broaden capture or stage user files. Record actual audit commands/results, manifest inspection and attribution limits in existing `checks.md`; give reviewers the approved scope and decisions from session state, not merely copied evidence as authority.

Unexpected paths, unplanned dependency/manifest/lockfile/public-contract/behavior changes, unauthorized amendments or unproven attribution block acceptance/handoff. Route evidence to the responsible owner for removal of task edits or justification, obtain the proper scope decision before continuing, and re-audit after fixes or approved amendments. Preserve unrelated user work: never reset/delete it to pass. Inspect isolated candidates before integration where supported; if source auto-application already occurred, audit before acceptance and disclose that writes were not prevented. The stricter tester pre-integration gate (`skill://super-nemo/authorship.md`) still applies.

Existing `nemo-quality` independently checks scope/simplicity in **all** modes and, in NORMAL/CRITICAL, architecture/dependencies/config/contracts; final review verifies audit evidence and unresolved material findings. Use their existing owner fix loops, with handoff blocked on evidence-backed `FIX_REQUIRED`. This is deterministic Git inventory plus model/orchestrator judgment, not automatic write interception, a sandbox or protection against malicious same-user execution. If trusted scope state is unavailable, require human review before acceptance; mutable evidence is no substitute.
