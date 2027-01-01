# SUPER-NEMO: mechanical gates (all modes)

`lib/gate.mjs`, loaded by the SUPER-NEMO extension, enforces these rules through OMP tool hooks:
- Nobody reads or writes `.env`, key or credential files; `.example` files stay readable.
- `nemo-tester` can write only test/fixture paths; `nemo-implementer-critical` cannot write test paths; `nemo-qa` and `nemo-performance` cannot run file- or git-changing shell commands; subagents cannot publish.
- **Risk floor**: the diff sets a minimum mode. Security-sensitive paths, risky constructs, cryptography, SQL built from values, dynamic HTML, added or removed access checks and decision results (`allowed = false`), spending limits, one-use sign-in links, agent permission settings and source files with binary data need CRITICAL; config/manifest changes, removed guards or non-trivial code changes need NORMAL. The message names the path or code that caused it. Routing below the floor is an open item: meet the higher mode's requirements for the whole change. The first `task` call that sends reviewers below the floor is refused once per code state, before any review is paid for. From LIGHT to NORMAL you stay the author and add the reviewers it names.
- **Reviews**: verdicts are recorded from the reviewers' structured output, against a fingerprint of the working tree at that moment.
  - LIGHT: `nemo-quality` has run.
  - NORMAL: the latest verdicts of `nemo-quality` and `nemo-qa` are PASS, and at least one of the required PASS verdicts is for exactly the current code. After a late edit, re-run one. Native `reviewer` has run.
  - CRITICAL: the latest verdicts of `nemo-quality`, `nemo-qa`, `nemo-security` and `nemo-performance` are PASS, and `nemo-final-review` returned PASS or HUMAN_REVIEW_REQUIRED on exactly the current code. A PASS of `nemo-quality` or `nemo-qa` from before the run became CRITICAL does not count. Native `reviewer` and `nemo-tester` have run.
  - NORMAL and CRITICAL also need `nemo-failures` to PASS when error handling changed. Any other reviewer that ran (such as a final review in NORMAL) blocks while its latest verdict is FIX_REQUIRED. A PASS on a plan, before any change, does not count as a review of the change.
  - For `reviewer` and `nemo-tester` the gate sees only that they were started, not what they found or whether they finished; you judge that.
- **Stop and publish**: before you finish, the gate lists open items once per code state; `sn publish`, `git push` and `gh pr create` are refused until they are closed.
- After a final HUMAN_REVIEW_REQUIRED on changed code, the rest of the OMP process allows only `sn publish` to origin (no `--remote`, or `--remote origin`; it always opens drafts and refuses protected branches), `git push` to a feature branch (never main/master/origin's default, no force/delete) and a draft PR with `--draft` (or `-d`) as the first argument (`gh pr create --draft --title …`); a human marks the PR ready and merges. This does not survive an OMP restart.
- Risky edits (eval/exec, shell=True, innerHTML, raw SQL concatenation, …) return a security note to the author; UI edits are linted with `impeccable detect` when it is installed.

A block is evidence, not an obstacle: fix the cause or report the gate as pending. Never work around a block (other tools, encodings, copies). Without the extension (another runtime) these rules still apply as instructions.
