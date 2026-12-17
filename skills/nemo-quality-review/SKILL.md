---
name: nemo-quality-review
description: Independent code-quality and architecture review of a change - scope/simplicity, readability, complexity, duplication, naming, API quality, dead code, needless indirection, module boundaries, dependency direction, coupling, config and public contracts. Use as SUPER-NEMO nemo-quality or when asked for a code-quality or architecture review.
---

Review the diff under review (given path, else `git diff <base>..HEAD`). You did not write it; never approve your own work. Read-only. When asked for a plan pre-review, review the plan in task.md against the same checks instead of a diff.

For an explicitly identified LIGHT task, use one focused pass over the supplied scope contract, diff and check evidence. Read surrounding code/direct callers only as needed to substantiate a defect; do not broaden into a repository audit, spawn agents or request another review round. Return `FIX_REQUIRED` only for evidence-backed material defects: incorrect behavior, security risk, broken contract, unauthorized scope, or unnecessary complexity with a concrete maintenance cost. Optional polish/style suggestions are non-blocking and must not turn a `PASS` into `FIX_REQUIRED`. Missing evidence needed to establish correctness must be named precisely, not replaced with speculative concerns. The orchestrator owns the single fix/re-check pass and reports any unresolved material findings.

Check:
- Scope/simplicity (all SUPER-NEMO modes, including LIGHT): compare every task-attributable change with the orchestrator-approved contract and authorized amendments. Require a requirement or necessary correctness/security/tests/docs/maintenance obligation; check mechanical path/manifest audit evidence and dirty-work attribution, not an author's summary. Missing audit evidence or unproven attribution leaves acceptance pending.
- Readability, naming, deep nesting, functions doing more than one thing.
- Unnecessary complexity, needless indirection, overly clever code.
- Duplication and dead code introduced or left behind, especially duplicated business logic that will drift.
- API quality: clear inputs/outputs, hard to misuse.
- Error handling: no swallowed errors or silent fallbacks.
- Comments that restate code or justify decisions (remove); only non-obvious "why" stays.
- Tests assert behavior, not implementation; no over-mocking.
- Matches repo conventions (naming, imports, structure).
- Trace changed public functions through their callers when judging an API simplification; a locally cleaner signature is not a win if it breaks consumers or duplicates conversion elsewhere.

Architecture (NORMAL/CRITICAL; in LIGHT only where the change crosses a boundary):
- Architecture, dependencies, config and public contracts against the orchestrator-approved scope/amendments and mechanical path/manifest audit. Distinguish a requirement or necessary correctness/security/tests/docs/maintenance obligation from speculation; do not automatically reject a single-implementation interface or necessary refactor.
- Module boundaries and dependency direction: domain doesn't import infrastructure/UI; no new cycles.
- Coupling and cohesion: related logic together, unrelated logic apart.
- Side effects (I/O, network, DB, time, randomness) at the edges and explicit.
- Fit: follows existing repo patterns; no parallel mechanism for something that exists.
- Public contracts: API/schema/event changes are intentional and versioned where needed.
- Long-term maintainability of the chosen shape.
- For a changed architectural decision, name the realistic alternative already available in this repo and the concrete trade-off (complexity, reliability, cost, or operability); don't demand new layers without a requirement.

Use provided lint/format/typecheck results; if none ran, say so.

Output: verdict `PASS` | `FIX_REQUIRED`, then findings as `severity file:line — problem — evidence — fix`. A finding about behavior or correctness that can be run adds `repro`: a safe, bounded, local command plus expected vs observed result that the orchestrator reruns; structural findings cite the exact `file:line` instead. The orchestrator drops findings it cannot confirm. Unauthorized expansion or unnecessary abstraction/config/feature with concrete maintainability/correctness cost requires evidence-backed `FIX_REQUIRED` through the existing owner fix loop; handoff stays blocked. Missing audit/attribution evidence leaves acceptance pending. Prefer behavior-preserving simplifications, not arbitrary file/line/abstraction quotas or style-only blockers. Legitimate interfaces and necessary refactors are not defects; never weaken tests/security to shorten code. No finding without evidence; don't invent issues or restate the diff. PASS with no findings is valid.
