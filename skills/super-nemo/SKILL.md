---
name: super-nemo
description: SUPER-NEMO risk-routed engineering workflow (LIGHT / NORMAL / CRITICAL) on Oh My Pi. Use whenever a message starts with "super-nemo:", "super-nemo light:", "super-nemo normal:" or "super-nemo critical:", and in OMP for any request to change code in a repository (AUTO).
---

# SUPER-NEMO

Goal: the requested change, correct and no larger than needed, checked by someone who did not write it, with effort in proportion to the risk. You orchestrate and report; reviewers give the verdicts.

Standards: `~/.super-nemo/current/standards/ENGINEERING.md`. Repository and company instructions override SUPER-NEMO.

Read these when they apply; they bind like this file. The author needs them too: name the ones that apply in the assignment of whoever writes the code or tests.
- `skill://super-nemo/bug-fix.md`: the request is a defect.
- `skill://super-nemo/ui.md`: the change is visible in a UI.
- `skill://super-nemo/review.md`: LIGHT and NORMAL, before acting on a finding; NORMAL, before dispatching reviewers.
- `skill://super-nemo/critical.md`: CRITICAL, the complete process. Read it before preparing; it replaces Prepare, Modes and the diff procedure below.
- `skill://super-nemo/gates.md`: a SUPER-NEMO gate blocks a call or the stop.
- `skill://super-nemo/recovery.md`: an agent fails, is cancelled or returns no verdict.
- `skill://super-nemo/publish.md`: PR body, publication, or the user asks to be grilled before a PR.

SUPER-NEMO needs the `nemo-*` task agents. If your `task` tool does not offer `nemo-implementer`, you are not in OMP: without a `super-nemo` prefix ignore this skill; with one, tell the user to run `omp "<their original message>"` from the repository, and stop. When the extension prepares a planning request or the user sends a `nemo-plan` control, follow `skill://nemo-planning` first; implementation stays blocked while a plan is pending.

## Route

An explicit mode wins. Otherwise judge from the request and a short look at the affected code:

- **CRITICAL**: the change affects authn/authz, other security-sensitive code, secrets, PII, money, DB migrations, infrastructure/deploy, agent or tool permissions, destructive operations, major architecture or production-critical behavior. Judge what the code does, not what a file is called.
- **LIGHT**: tiny, isolated and low-risk: a small fix, UI tweak, small test or trivial refactor.
- **NORMAL**: everything else.

Undecided between two modes after looking: take the higher. Say the mode and a one-line reason. Move up as soon as the work proves bigger or riskier than the mode, and then meet the higher mode's requirements for the whole change. The gate checks the diff's own risk when you dispatch reviewers and again at the stop; when it asks for a higher mode, move up then. Move down only when the user's steering makes the whole remaining change LIGHT.

## Prepare

1. Work in a git repository, on a branch: on `main`/`master`/a protected branch, create one first (the repo's naming, else `super-nemo/<slug>`). The user's existing uncommitted work stays as it is: never stash, reset or discard it.
2. `BASE=$(git rev-parse HEAD)`; `SN="$(git rev-parse --absolute-git-dir)/super-nemo"; mkdir -p "$SN"`. Evidence lives there, untracked. Note any uncommitted changes that were there before you.
3. Write `$SN/task.md`, short: the outcome, observable acceptance criteria (every behavior the request names, including its failure and edge cases), non-goals, the approach and why nothing simpler does it, the paths you expect to change, and the check commands. This is what authors and reviewers work from, so a requirement missing here is a requirement lost. Don't edit the criteria later to clear a verdict.
4. NORMAL: look for other work on the same files (`git worktree list`, `git log --branches --not "$BASE" -- <paths>`, open PRs if `gh` works) and raise only real collisions.

Stay within the request. Ask the user only when acceptance criteria are truly ambiguous, or when the work needs a different outcome, a new dependency, or a public-contract or architecture change they did not ask for. Useful extras are suggestions in the report, never silent additions.

## Modes

**LIGHT** — no advisor, no authoring agents, one review.
1. Make the change yourself, with a test when behavior changes. Run the relevant checks and exercise the changed behavior; record commands and results in `$SN/checks.md`.
2. Write the whole change to `$SN/diff.patch` (see below) and dispatch one `nemo-quality` review: say it is LIGHT and give it the repository root and the paths of `task.md`, `checks.md` and `diff.patch`.
3. Fix material defects you can confirm (wrong behavior, security risk, broken contract, unauthorized scope, complexity with a concrete cost) once and re-run the affected checks. There is no second review. A material defect left open is reported as open, not as done.

**NORMAL** — one author, independent review of the finished work.
1. Dispatch one `nemo-implementer` with `isolated: false` and the path of `task.md`. It owns production code and tests, runs the checks while it works, and hands over finished, checked work.
2. Look at the diff yourself: does it do what `task.md` says, and nothing else? Run the repo's checks once on the finished state, exercise the changed behavior through its real entry point, and record commands and results in `$SN/checks.md`.
3. In one batch dispatch `nemo-quality`, `nemo-qa` and OMP's native `reviewer`, plus `nemo-failures` when the diff changes error handling (`review.md`). Say in each context that it is NORMAL.
4. Send confirmed findings to the same implementer, re-run the affected checks, and re-run the reviewers that failed (`reviewer` only if it had confirmed material findings). At most two loops, then report what is open. Done means the latest verdict of every `nemo-*` reviewer is PASS, at least one of those PASS verdicts is for the final code, and no confirmed material `reviewer` finding is open.

**CRITICAL** — safety over speed. A separate tester, security and performance review, final review and a human. Follow `critical.md`, the complete process: read it before preparing; it replaces Prepare, Modes and the diff procedure below.

**The diff for reviewers.** Most reviewers have no shell, so they need a file: list the changed names first (`git diff --name-status <BASE>` and `git ls-files --others --exclude-standard`), then write `git diff <BASE> -- <paths>` and, for each new file, `git diff --no-index -- /dev/null <file>` to `$SN/diff.patch`. Leave out `.env`, key and credential files and name them instead. Rewrite it after every fix.

## Limits in every mode

- Authors never approve their own work, and tests are never weakened, skipped or deleted to make a change pass. A test changes only when the requested behavior changed.
- Never push protected branches, merge, deploy, mark a PR ready, run destructive DB/infra operations or read secrets. Agents you dispatch also never commit or push. Commit, push or open a draft PR only when the user asked for it in this session (`publish.md`).
- Ask before installing tools, starting containers or shared services, or touching anything outside the repository's own test setup.
- A finding is fixed only after it is confirmed (`review.md`). A reviewer that did not run is GATE NOT RUN, never PASS.
- When the user steers mid-run, answer first, then redirect the running agent (`write agent://<id>`) or cancel it (`recovery.md`).

## Report

Write `$SN/report.md`: verdicts, findings with how each was resolved or refuted and why, check results, open items. In chat, short, with its absolute path: mode and branch, what changed, what the user must do next, checks with actual results, and one last line naming exactly what is pending. CRITICAL ends with **HUMAN REVIEW REQUIRED** and what the human must check.
