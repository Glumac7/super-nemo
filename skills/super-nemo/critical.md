# SUPER-NEMO: CRITICAL

Safety over speed. This is the complete CRITICAL process: it replaces Prepare, Modes and the diff procedure in `SKILL.md`. Routing, the limits in every mode and the report apply too; where both files name a rule, this one decides, and confirming findings follows `skill://super-nemo/critical/review.md`.

Read each of these when its trigger applies; its rules bind like this file:
- `skill://super-nemo/critical/scope.md`: writing `task.md` (contract, overlap with other work, scope decisions, approach challenge).
- `skill://super-nemo/critical/scope-audit.md`: before implementing (pre-task state), before accepting any author output, before handoff.
- `skill://super-nemo/critical/authorship.md`: before dispatching an implementer or tester, and in fix loops.
- `skill://super-nemo/critical/evidence.md`: at the integrated check stage.
- `skill://super-nemo/critical/performance.md`: before the review batch (model preflight, performance evidence).
- `skill://super-nemo/critical/review.md`: dispatching reviewers, and before acting on any finding.

## A run raised from LIGHT or NORMAL

Keep the existing code, but meet this whole process for the whole change; start no NORMAL review batch first. Do Prepare for what is missing, with the state before the task (not the raised run's own edits) as the pre-task state, and add the threat sketch. Then `nemo-implementer-critical` takes over the production code: it checks the existing code against the acceptance criteria and threat sketch and fixes it. `nemo-tester` covers the criteria and abuse cases independently and checks the tests the earlier author wrote, so put those on its allowlist. Follow the steps below in order, with one CRITICAL review batch (step 6).

## Prepare

1. Must be inside a git repo. Read its instructions and the code the task touches.
2. On `main`/`master`/a protected branch, create a branch first (repo's naming convention, else `super-nemo/<slug>`). Never commit to a protected branch.
3. Record `BASE=$(git rev-parse HEAD)`.
4. `SN="$(git rev-parse --absolute-git-dir)/super-nemo"; mkdir -p "$SN"`: evidence lives there, inside `.git`, so it is never tracked.
5. Write a short scope contract in `$SN/task.md` (`critical/scope.md`) and record pre-task state (`critical/scope-audit.md`). Check overlap with other work (`critical/scope.md`). No new tracked planning/report files.

Before implementation, put these in the implementer's task: `skill://super-nemo/ui.md` for UI changes, `skill://super-nemo/bug-fix.md` for defects, and the **order of work**: first a correct working feature with the smallest sound implementation; then simplify/clean up and check architecture; then measure and optimize demonstrated bottlenecks. Security, correctness and resource constraints apply throughout: no deliberately inefficient first pass, avoidable allocations/copies/computation, or speculative optimization. Do not attribute this sequence to Uncle Bob without a source or claim AI makes it inapplicable.

**Elegant solution checkpoint**: after the first correct implementation and before integrated checks, ask: “Knowing everything you know now, what is the simplest sound solution?” If the patch relies on duplicated logic, symptom-only exceptions or obsolete paths, replace that complexity within the approved scope. Do not blindly discard working code, unrelated edits or user work. The production implementer owns this cleanup; preserve tester ownership, and run the existing checks and review gates on the resulting patch.

## Advisor

The implementer's definition attaches the advisor (model `@advisor-critical`, guidance from the SUPER-NEMO watchdog). Never change `advisor.*` settings or run `/advisor` yourself. Advisor notes are input for the implementer and reviewers, never verdicts. After an advised implementer settles, read its full transcript `<id>.jsonl` in the session artifacts dir (`history://<id>` truncates notes) for `<advisory>` notes delivered after its final yield; send unresolved concern/blocker notes back to the same implementer via `write agent://<id>` and include them in reviewer context.

## Steps

The native review gate and the separate test author are always required, also when routed automatically. Taking over production code yourself is a re-route. When the user steers mid-run, answer first and never block in `wait` on an author whose task they changed: steer it via `write agent://<id>` or cancel it (`skill://super-nemo/recovery.md`).

1. Add requirements and a threat sketch to `task.md`: assets, trust boundaries, abuse cases, rollback.
2. If the design is non-trivial: `nemo-quality` pre-review of the plan.
3. `nemo-implementer-critical` (`critical/authorship.md`) for production changes only; it runs with the stronger critical advisor and reports how it resolved each advisor concern/blocker.
4. Integrate its source, then dispatch `nemo-tester` with `isolated: false` in the dedicated disposable target containing that exact effective source state, for behavioral tests and necessary fixtures, including failure and threat-sketch abuse paths.
5. Audit the complete candidate against the source snapshot and explicit allowlist before applying validated tests, then diff + checks including security tooling (`critical/evidence.md`). Route failures to the appropriate owner and repeat until green; require green before continuing.
6. After the model preflight in `critical/performance.md`, one batch in parallel: `nemo-security`, `nemo-quality`, `nemo-qa`, **`nemo-performance`**, native `reviewer` (`critical/review.md`), plus `nemo-failures` when the diff changes error handling (try/catch/except, `.catch(`, `finally`, `|| true`, `if err != nil`). Name the mode, CRITICAL, in the context of every reviewer you dispatch, also in the plan pre-review, re-runs and the final review.
7. On `FIX_REQUIRED` or a material `reviewer` finding: confirm it (`critical/review.md`), route confirmed findings to the responsible implementer or tester, preserving production/test ownership and integration order, then refresh evidence, re-run affected checks, and re-run only reviewers that failed (`reviewer` only if it had material findings). This includes `nemo-performance`: resolve confirmed `FIX_REQUIRED` findings, refresh measurements for relevant changes after source and test integration, and re-run failed reviewers. Record measurement limits even when there is no supported finding. Max two loops, then report what is open.
8. `nemo-final-review` with task, diff, checks, all evidence and all findings, including `reviewer`'s and any you refuted, and the performance verdict, measurements and limits.
9. End with **HUMAN REVIEW REQUIRED**: list what the human must check. By default leave local changes on the feature branch; only the primary orchestrator may perform the explicitly authorized draft handoff (`skill://super-nemo/publish.md`). A draft never satisfies human review.

## Rules and report

- You orchestrate; you never approve. Verdicts come from the reviewers.
- Implementers and reviewers must never commit, push, open PRs, merge, deploy, run destructive DB/infra commands, or read secrets. Only the primary orchestrator may evaluate direct session-level publication approval (`publish.md`).
- Never push protected branches, merge, deploy, mark PRs ready for review, run destructive DB/infra operations, or read secrets as part of this workflow.
- Never amend `task.md` acceptance criteria after review to clear a verdict. Required gates and unresolved material findings cannot be waived for publication.
- Details go to `$SN/report.md`: each reviewer's verdict (`reviewer`: `overall_correctness` + material findings and how each was resolved), confirmed and refuted findings with reasons, performance evidence/limits and the final-review verdict verbatim.
- Chat report (short), linking the absolute path of `$SN/report.md`: lead with mode, branch, what changed and what the user must do next; checks with actual results in one line; pending gates and open items. End with one line naming exactly what is pending, distinguishing required gate/finding resolution from publication authorization, after the **HUMAN REVIEW REQUIRED** block; this is not a new approval path (`publish.md` is unchanged).
