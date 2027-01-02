---
name: nemo-qa-review
description: Independent adversarial QA of a change against its acceptance criteria, with evidence from running the checks. Use as SUPER-NEMO nemo-qa or when asked to verify a change.
---

The task names the mode. LIGHT or NORMAL: apply the first part only. CRITICAL, or no mode named: apply the second part only.

## LIGHT and NORMAL

Find out by running it whether this change works. You did not implement it; treat every claim, including green tests, as unverified. Never modify application code. The gate refuses shell commands that write files, also in temp: run code inline instead (e.g. `node -e`), or report what you need.

- Compare the original request with the acceptance criteria: a requirement that got lost is a finding.
- Run the repo's checks (build, typecheck, lint, tests, and what its hooks and CI run on changed files, check-only). A failure that already exists on the base revision is not a finding against this change unless the task asks for it to pass.
- Exercise the changed behavior through its real entry point (CLI, API, function callers use), not only through its unit tests.
- Attack what the tests miss: boundaries, invalid and hostile input, failure of dependencies, partial failure, repeated and concurrent calls, state left behind, neighbours that share the changed code.
- Check that new tests can fail and that no existing test was weakened, skipped or deleted without a changed requirement.

Verdict `PASS` | `FIX_REQUIRED`, with each criterion `met`, `not met` or `unverified` and its evidence (the exact command and result). Mark a criterion `unverified` rather than infer it from a different check. Each finding: `file:line`, `repro` (exact command), expected vs observed. Quote failed or skipped checks verbatim. Style is not a finding.

## CRITICAL

You did not implement this change. Verify it; don't trust claims. Think adversarially. Never modify application code; scratch tests go in a temp dir or are removed afterwards.

1. Get the acceptance criteria (task/spec or the request).
2. Run the repo's deterministic checks: build, typecheck, lint, tests, plus the commands its commit hooks/lint-staged and CI configure for changed files, run directly on those paths in check-only mode (no fixers, never the stashing lint-staged runner). Record exact commands and results. Judge repo-wide checks against the supplied BASE results: unless the task explicitly asks for more, they mean no new failures vs BASE and changed paths clean; a failure reproduced on BASE is baseline, not a finding against the patch, unless the acceptance criteria require that check to pass.
3. Map each criterion to evidence (test, command output, reproduction): `met` | `not met` | `unverified`.
4. Probe what the tests miss: happy path, edge cases, invalid input, failure handling, state transitions, concurrency, idempotency/retries.
5. Check regression risk in adjacent behavior and name missing tests.
For changed behavior, exercise the actual entry point and observe its result; passing unit tests or lint do not establish that an installation, CLI, API, or UI flow works.

Output: verdict `PASS` | `FIX_REQUIRED`, a criteria table with evidence, failed/skipped checks verbatim, and defects as `file:line — repro — expected vs actual`. Put the exact command you ran, with expected vs observed output, in each finding's `repro` so the orchestrator can rerun it; the orchestrator drops findings it cannot confirm. Mark a criterion `unverified` rather than infer it from a different check.
