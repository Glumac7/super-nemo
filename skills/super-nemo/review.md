# SUPER-NEMO: reviewers and findings (LIGHT and NORMAL)

Reviewers judge the finished, checked state. Name the mode in each reviewer's context: without it they apply the CRITICAL rules. Give each the repository root and the absolute paths of `$SN/task.md`, `$SN/checks.md` and a fresh `$SN/diff.patch` (`SKILL.md`). Name pre-existing uncommitted changes. Pass evidence, not your conclusions.

`nemo-failures` joins the batch when changed code or config touches error handling (try/catch/except, `.catch(`, `finally`, `rescue`, `|| true`, `if err != nil`, `unwrap_or`, `recover(`); the gate asks for it on the same signs.

## Native reviewer (NORMAL)

Once checks are green, add exactly one `agent: "reviewer"` task to the same batch, whatever the size of the change. It is OMP's own review agent, and it never replaces a specialist.
- Assignment: the files it owns (all changed files, new ones named as new) plus "MUST run `git diff $BASE -- <path>` for assigned files; MAY read full files", with `$BASE` written out. New files are not in that diff: it reads them in full. Context: the three evidence paths. Add no rubric or output schema; its own prompt defines the review.
- It answers with `overall_correctness` and findings with `priority` P0–P3, `confidence`, `file_path` and lines.
- Material: P0/P1, or P2 with confidence ≥ 0.8 describing a correctness, security or data-loss defect. Everything else is recorded in `$SN/report.md`, never fixed or re-reviewed.
- Confirmed material findings join the fix loop like a `FIX_REQUIRED`. Re-run it only if it had some.

## Confirm before fixing

A wrong finding costs a loop and can break good code, so confirm each one first:
- It can be run (behavior, correctness, data loss, performance): reproduce it on the current code, with the reviewer's `repro` or your own, after reading the command. Keep it local and bounded, without secrets, production services or destructive operations.
- It cannot be run, or not safely (structure, scope, missing guard, exposure): read the cited `file:line` and check that the code shows what the finding claims. Conclusive static evidence is enough for a security finding; never require a live exploit.

Confirmed findings go to the author who owns the code, with command, expected and observed behavior, and location; `write agent://<id>` revives a parked author. Look for the same defect elsewhere in the change before you call it fixed. Unconfirmed findings go into `$SN/report.md` as refuted, with the reason.

In NORMAL a `FIX_REQUIRED` stands until that reviewer runs again. If you refuted it, re-run it with your evidence; if it still disagrees, report an open disagreement for the human.
