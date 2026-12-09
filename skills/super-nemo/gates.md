# SUPER-NEMO: mechanical gates (all modes)

`lib/gate.mjs`, loaded by the SUPER-NEMO extension, enforces these rules through OMP tool hooks, not only through instructions:
- Nobody reads or writes `.env`, key or credential files; `.example` files stay readable.
- `nemo-tester` can write only test/fixture paths; implementers cannot write test paths; `nemo-qa` and `nemo-performance` cannot run file- or git-changing shell commands.
- Reviewer verdicts are recorded from their structured output against a content fingerprint of the working tree. `nemo-final-review` must PASS or return HUMAN_REVIEW_REQUIRED on the current code state, and every other required reviewer's latest verdict must be PASS. After HUMAN_REVIEW_REQUIRED on changed code, the rest of the OMP process allows only `sn publish` to origin (no `--remote`, or `--remote origin`; it always opens drafts and refuses protected branches), `git push` to a feature branch (never main/master/origin's default, no force/delete) and a draft PR with `--draft` (or `-d`) as the first argument (`gh pr create --draft --title …`); a human marks the PR ready and merges. This does not survive an OMP restart.
- The diff's own risk sets a minimum mode: security-sensitive paths or risky constructs need CRITICAL; config/manifest changes, removed guards or non-trivial code changes need NORMAL. Routing below it is reported as an open gate.
- Before you finish, the gate lists open items once per code state; `sn publish`, `git push` and `gh pr create` are refused until they are closed.
- Risky edits (eval/exec, shell=True, innerHTML, raw SQL concatenation, …) return a security note to the author; UI edits are linted with `impeccable detect` when it is installed.

A block is evidence, not an obstacle: fix the cause or report the gate as pending. Never work around a block (other tools, encodings, copies). Without the extension (another runtime) these rules still apply as instructions.
