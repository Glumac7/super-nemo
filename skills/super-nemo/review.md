# SUPER-NEMO: reviewers and findings

Reviewers are read-only and only get what you give them: give their `context` the absolute paths of `$SN/task.md`, `$SN/diff.patch` and `$SN/checks.md`. Pass evidence, not your conclusions.

## Confirm every finding before fixing (all reviewers)

A finding from any reviewer (`nemo-*`, native `reviewer`, `nemo-final-review`) enters a fix loop only after you confirm it yourself:
- Runnable findings (behavior, correctness, data loss, performance regressions) carry a `repro`: command plus expected vs observed. Inspect the command before running it; run it only under the probe rules in `skill://super-nemo/evidence.md` (bounded, local, disposable target, no secrets, production services or destructive operations). Rerun it on the current code state and record the command and output in `checks.md`. It is confirmed when the observed failure reproduces.
- Non-runnable findings (structure, scope, missing guard, secret exposure) and repros that are unsafe to run are confirmed by reading the cited `file:line` and checking that the code there shows what the finding claims.
- A runnable finding without a `repro` needs one: construct it yourself from the cited path under the same rules. It is confirmed only when that repro reproduces; reading the code is not enough for a runnable, safe-to-run finding.
- Security findings backed by conclusive static evidence at the cited location count as confirmed; never require a live exploit.
- Record unconfirmed findings as refuted with the reason in `$SN/report.md`; never fix them.
- NORMAL/CRITICAL: a reviewer's `FIX_REQUIRED` stays its latest verdict until it is re-run. Re-run it with the refutation evidence within the loop limit; if it still holds, report it as an open disagreement for human review.
- LIGHT keeps its single review and one correction pass: record refutations and any disagreement in `$SN/report.md` and the chat report; never re-run the review.

Confirmed findings go to their owner (`skill://super-nemo/authorship.md`; LIGHT: you).

## Native review gate (NORMAL and CRITICAL; never LIGHT)

OMP's `/review` only expands into a prompt that dispatches the bundled `reviewer` agent, and you cannot type slash commands, so dispatch that agent directly:
- Only once checks are green. Add `agent: "reviewer"` tasks to the mode's review batch, sized like `/review` by hand-written changed lines (source + tests; generated, tabular/data, lockfile and snapshot files are excluded and covered by the slice owning their schema/loader): 1 task for <100 changed lines or ≤2 files, else split the files across 2 (<500 lines), up to 4 (<2000), up to 8. When a retry is approved under Gate not run, re-run only the slices that did not complete.
- Assignment: the files it owns plus "MUST run `git diff $BASE -- <path>` for assigned files; MAY read full files". Context: the three evidence paths. Add no rubric or output schema; the bundled prompt defines the review.
- It yields `overall_correctness`, `confidence` and findings with `priority` P0–P3, `confidence`, `file_path`, lines.
- Material: P0/P1, or P2 with confidence ≥ 0.8 describing a correctness, security or data-loss defect. Everything else (P3, style, low confidence) is recorded and reported, never fixed or re-reviewed.
- Confirm material findings as above before forwarding them. Confirmed findings join the fix loop like `FIX_REQUIRED`. It is an additional gate: never skip or replace a specialist because `reviewer` passed.
