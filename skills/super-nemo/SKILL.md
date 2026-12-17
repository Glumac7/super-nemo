---
name: super-nemo
description: SUPER-NEMO risk-routed engineering workflow (LIGHT / NORMAL / CRITICAL) on Oh My Pi. Use whenever a message starts with "super-nemo:", "super-nemo light:", "super-nemo normal:" or "super-nemo critical:", and in OMP for any request to change code in a repository (AUTO).
---

# SUPER-NEMO

Standards: `~/.super-nemo/current/standards/ENGINEERING.md`. Repository and company instructions override SUPER-NEMO.

Details live in on-demand files. Read each one when its trigger applies; its rules bind like this file:
- `skill://super-nemo/scope.md`: writing `task.md` (contract, overlap with other work, scope decisions, approach challenge).
- `skill://super-nemo/scope-audit.md`: before implementing (pre-task state), before accepting any author output, before handoff.
- `skill://super-nemo/authorship.md`: NORMAL/CRITICAL, before dispatching an implementer or tester, and in fix loops.
- `skill://super-nemo/evidence.md`: at the integrated check stage.
- `skill://super-nemo/review.md`: dispatching reviewers, and before acting on any finding.
- `skill://super-nemo/bug-fix.md`: the request is a defect.
- `skill://super-nemo/ui.md`: the change is visible in a UI.
- `skill://super-nemo/critical.md`: CRITICAL, before the review batch.
- `skill://super-nemo/gates.md`: a SUPER-NEMO gate blocks a call or the stop.
- `skill://super-nemo/recovery.md`: a task fails, is cancelled or returns no verdict.
- `skill://super-nemo/publish.md`: PR body, publication, or the user asks to be grilled before a PR.

## 0. Runtime

SUPER-NEMO runs on OMP with the `nemo-*` task agents. If your `task` tool does not offer `nemo-implementer`, you are not in OMP. Without a `super-nemo` prefix, ignore this skill and work normally. With a prefix, don't emulate the workflow: tell the user to run `omp "<their original message>"` from the repository, and stop.

## Selective planning before implementation

When the extension prepares a planning request or the user supplies `nemo-plan` controls, read `skill://nemo-planning`. Planning selection is separate from risk mode: explicit ambiguity selects the BMad template-backed requirements/architecture adapter; explicit multi-session/milestone/roadmap work selects the GSD Core phased-planning adapter. Both run sequentially, with explicit content-digest user approval of BMad before GSD. Tiny-edit signals always skip automatic selection even alongside ambiguity/project keywords; explicit bmad/gsd/both controls still override. Reading/questions and ordinary substantial changes without planning signals also skip. See that skill for the exact conservative predicates.

The extension loads verified real templates, persists the task/request, and accepts structured model drafting through `nemo_plan`. Loading means prepared, not completed. Only new direct main-session interactive/RPC `nemo-plan approve <id> <draft-digest>` input grants approval; a tool, subagent, prose assent or persisted status cannot. Resume after restart requires fresh stage approvals. At most two clarification rounds with three questions each; unresolved material scope stops before coding. `nemo-plan revise <id>: <answers/feedback>` supplies answers or requests changes. `nemo-plan off: <new task>` never clears another pending plan.

Planning blocks coding/alternate execution/subagent surfaces while pending and fails closed on unsafe/corrupt/unavailable state or assets, independently of existing review hooks. Approved requirements, acceptance criteria and phases are retained as a scope fragment in the worktree Git metadata planning ledger; incorporate them into the existing scope contract without overwriting task.md. New unrelated tasks never inherit approval. These are inert template-backed adapters, not full BMad/GSD tooling or a replacement coding/review loop. GSD Pi is not installed. All following ownership, review, risk and publication controls remain required; no model/advisor changes.

## 1. Route

An explicit mode wins. For `super-nemo:` or an unprefixed engineering request (AUTO), classify:

- **CRITICAL**: authn/authz, security-sensitive code, secrets, PII, DB migrations, infrastructure/deploy, agent/tool permissions, destructive operations, money, major architecture, or production-critical behavior.
- **LIGHT**: tiny fix, UI tweak, small test, trivial refactor; isolated and low-risk.
- **NORMAL**: everything else (features, business logic, APIs, meaningful refactors, bug fixes).

Judge inline from the request and a bounded inspection of the affected code; never spawn a judge or review agent to pick a mode. Choose LIGHT when the change is clearly tiny, isolated and low-risk; don't inflate it for hypothetical future scope. When concrete scope or risk stays uncertain between two modes, pick the higher. State the mode and a one-line reason. Re-route explicitly: upward only when inspection or implementation reveals concrete scope/risk beyond the mode; downward only when, after user steering, the whole remaining change (including integrated author output) is LIGHT, then follow LIGHT including its single `nemo-quality` review. In NORMAL/CRITICAL, taking over production code yourself is a re-route. When the user steers mid-run, answer first and never block in `wait` on an author whose task they changed: steer it via `write agent://<id>` or cancel it (`recovery.md`). The mode alone decides the native review gate and test author: LIGHT has neither; NORMAL and CRITICAL always require both, also when routed automatically.

## 2. Prepare (all modes)

1. Must be inside a git repo. Read its instructions and the code the task touches.
2. On `main`/`master`/a protected branch, create a branch first (repo's naming convention, else `super-nemo/<slug>`). Never commit to a protected branch.
3. Record `BASE=$(git rev-parse HEAD)`.
4. `SN="$(git rev-parse --absolute-git-dir)/super-nemo"; mkdir -p "$SN"`: evidence lives there, inside `.git`, so it is never tracked.
5. Write a short scope contract in `$SN/task.md` (`scope.md`) and record pre-task state (`scope-audit.md`). NORMAL/CRITICAL: check overlap with other work (`scope.md`). No new tracked planning/report files.

Before implementation, follow these yourself for LIGHT work and put them in the implementer's task for NORMAL/CRITICAL: `ui.md` for UI changes, `bug-fix.md` for defects, and the **order of work**: first a correct working feature with the smallest sound implementation; then simplify/clean up and check architecture; then measure and optimize demonstrated bottlenecks. Security, correctness and resource constraints apply throughout: no deliberately inefficient first pass, avoidable allocations/copies/computation, or speculative optimization. Do not attribute this sequence to Uncle Bob without a source or claim AI makes it inapplicable.

**Elegant solution checkpoint** (all modes): after the first correct implementation and before integrated checks, ask: “Knowing everything you know now, what is the simplest sound solution?” If the patch relies on duplicated logic, symptom-only exceptions or obsolete paths, replace that complexity within the approved scope. Do not blindly discard working code, unrelated edits or user work. In NORMAL/CRITICAL the production implementer owns this cleanup; preserve tester ownership, re-route if risk grows, and run the existing checks and review gates on the resulting patch.

## 3. Modes

The mode selects the implementer, and the implementer's definition attaches the advisor (models `@advisor` / `@advisor-critical`, guidance from the SUPER-NEMO watchdog). Never change `advisor.*` settings or run `/advisor` yourself. Advisor notes are input for the implementer and reviewers, never verdicts. After an advised implementer settles, read its full transcript `<id>.jsonl` in the session artifacts dir (`history://<id>` truncates notes) for `<advisory>` notes delivered after its final yield; send unresolved concern/blocker notes back to the same implementer via `write agent://<id>` and include them in reviewer context.

**LIGHT**: explicit tiny-change exception: no swarm, no advisor, no dedicated tester, no native or final review gate. If concrete evidence shows the work is bigger or riskier than LIGHT, stop and re-route upward.
1. Implement the smallest sound change yourself, including any necessary tests. Keep preparation/evidence concise; inspect the affected path and direct dependencies, not unrelated subsystems.
2. Run relevant checks and exercise changed behavior; for documentation-only changes, inspect the instructions directly. Record actual results in `checks.md`; no unrelated check matrices or reruns of unchanged green checks.
3. Dispatch exactly one `nemo-quality` review with the scope contract, diff and check evidence, explicitly identifying LIGHT. Review the changed path and only the surrounding code needed to establish a concrete defect; no additional reviewers or separate judging pass.
4. Only confirmed (`review.md`) material defects require correction: incorrect behavior, a security risk, a broken contract, unauthorized scope, or unnecessary complexity with a concrete maintenance cost. Optional polish and style are non-blocking. On `FIX_REQUIRED`, fix confirmed material findings once and re-run affected checks; no second review cycle. An unresolved material finding is reported as unresolved and blocks handoff rather than claiming PASS. Otherwise report the verdict, corrections and check results; stop.

**NORMAL**
1. Plan: add a short spec to `task.md` (approach, production files, tests and ownership).
2. Spawn one `nemo-implementer` (`authorship.md`) with the spec for production changes only; it runs with the NORMAL advisor.
3. Integrate its source, then dispatch `nemo-tester` with `isolated: false` in the dedicated disposable target containing that exact effective source state for behavioral tests and necessary fixtures, including failure paths.
4. Audit the complete candidate against the source snapshot and explicit allowlist before applying validated tests, then diff + checks (`evidence.md`). Route failures to the appropriate owner and repeat until green.
5. One batch in parallel: `nemo-quality`, `nemo-qa`, native `reviewer` (`review.md`), plus `nemo-failures` when the diff changes error handling (try/catch/except, `.catch(`, `finally`, `|| true`, `if err != nil`).
6. On `FIX_REQUIRED` or a material `reviewer` finding: confirm it (`review.md`), route confirmed findings to the responsible implementer or tester, then refresh evidence, re-run affected checks, and re-run only reviewers that failed (`reviewer` only if it had material findings). Max two loops, then report what is open.
7. `nemo-final-review` with task, diff, checks and all findings, including `reviewer`'s and any you refuted.

**CRITICAL**: safety over speed.
1. Add requirements and a threat sketch to `task.md`: assets, trust boundaries, abuse cases, rollback.
2. If the design is non-trivial: `nemo-quality` pre-review of the plan.
3. `nemo-implementer-critical` (`authorship.md`) for production changes only; it runs with the stronger critical advisor and reports how it resolved each advisor concern/blocker.
4. Integrate its source, then dispatch `nemo-tester` with `isolated: false` in the dedicated disposable target containing that exact effective source state, for behavioral tests and necessary fixtures, including failure and threat-sketch abuse paths.
5. Audit the complete candidate against the source snapshot and explicit allowlist before applying validated tests, then diff + checks including security tooling; route failures by ownership and require green before continuing, as in NORMAL.
6. After the model preflight in `critical.md`, one batch in parallel: `nemo-security`, `nemo-quality`, `nemo-qa`, **`nemo-performance`**, native `reviewer`, plus `nemo-failures` when the diff changes error handling.
7. Fix loop as in NORMAL, preserving production/test ownership and integration order, including `nemo-performance`: resolve confirmed `FIX_REQUIRED` findings, refresh measurements for relevant changes after source and test integration, and re-run failed reviewers. Record measurement limits even when there is no supported finding.
8. `nemo-final-review` with all evidence and findings, including performance verdict, measurements and limits.
9. End with **HUMAN REVIEW REQUIRED**: list what the human must check. By default leave local changes on the feature branch; only the primary orchestrator may perform the explicitly authorized draft handoff (`publish.md`). A draft never satisfies human review.

## 4. Rules and report

- You orchestrate; you never approve. Verdicts come from the reviewers.
- Implementers and reviewers must never commit, push, open PRs, merge, deploy, run destructive DB/infra commands, or read secrets. Only the primary orchestrator may evaluate direct session-level publication approval (`publish.md`).
- Never push protected branches, merge, deploy, mark PRs ready for review, run destructive DB/infra operations, or read secrets as part of this workflow.
- Never amend `task.md` acceptance criteria after review to clear a verdict. Required gates and unresolved material findings cannot be waived for publication.
- Details go to `$SN/report.md`: each reviewer's verdict (`reviewer`: `overall_correctness` + material findings and how each was resolved), confirmed and refuted findings with reasons, performance evidence/limits in CRITICAL and the final-review verdict verbatim.
- Chat report (short), linking the absolute path of `$SN/report.md`: lead with mode, branch, what changed and what the user must do next; checks with actual results in one line; pending gates and open items. End with one line naming exactly what is pending, distinguishing required gate/finding resolution from publication authorization (in CRITICAL, after the **HUMAN REVIEW REQUIRED** block); this is not a new approval path (`publish.md` is unchanged).
