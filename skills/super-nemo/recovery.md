# SUPER-NEMO: failed, cancelled or unrun tasks

## Cancelling or recovering an author

Before cancelling an author, or after failure/cancellation, inspect actual run metadata/status, output (`agent://<id>`), capture/release state and any existing patch, branch or retained workspace. A retained workspace may contain uncaptured edits and an artifact may be stale. Preserve/recover actual work before releasing or discarding it; reuse/discard requires an explicit decision. An absent patch or clean production tree is not proof that no work exists. Report unavailable artifacts/workspaces as recovery limits, never false recovery success.

## Gate not run (all modes)

A reviewer, tester or author task that fails for infrastructure reasons (provider quota/usage limit, auth, timeout; a failed job without a verdict) is GATE NOT RUN, never PASS. Do not retry blindly, dispatch further tasks on the same exhausted model role, or run final review while required gates are unrun. Report the exact pending gate and model if known; offer wait/retry later or stop with gates pending. Ordinary agents do not support per-call `model`; never use `tasks[].model`, auto-edit settings, change models/roles, substitute generic agents or use seance for implementation as recovery. Mandatory gates remain required and block publication (`skill://super-nemo/publish.md`).
