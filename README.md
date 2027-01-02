# SUPER-NEMO

A risk-routed coding workflow for [Oh My Pi](https://github.com/can1357/oh-my-pi) (`omp`). Once installed, it runs inside OMP whenever you ask for a change to a Git repository: small changes get a short path, most changes get independent reviews, and risky ones also get a dedicated tester, a security review and a human-review handoff. It is OMP configuration (skills, agents, an extension), not a library you add to your project.

The authoritative workflow is [`skills/super-nemo/`](skills/super-nemo/): a short router ([`SKILL.md`](skills/super-nemo/SKILL.md)) plus on-demand rule files it names. This README covers installing, using and maintaining it.

## Install

Requires `omp` 18.3.0+ (signed in with `omp login`), git, Node.js 20+ and npm (the `sn` launcher runs `npm ci` on a fresh checkout).

```sh
curl -fsSL https://raw.githubusercontent.com/Glumac7/super-nemo/main/install.sh | bash
```

This clones to `~/.super-nemo/repo` and proposes models and settings. You confirm them or change them per role, then approve the plan before your OMP config changes. From your own clone, run `./sn install` instead. `--yes` accepts the proposed defaults **and runs the paid live smoke test** unless you also pass `--no-smoke`.

Install links the skills, agents and `extensions/super-nemo.js` into `~/.omp/agent/` (or `~/.omp/profiles/<name>/agent/` with `--profile`) and points `~/.super-nemo/current` at the checkout. It sets the model roles `default` and `nemo-review`, adds `advisor`, `advisor-critical`, `nemo-fast` and `nemo-final-review` when you select them, and adds the `AGENTS.md` block, the advisor watchdog and bash allow/deny patterns. It also creates `~/.local/bin/sn` but never edits shell startup files. If `~/.local/bin` is not on `PATH`, use `~/.super-nemo/repo/sn`.

> [!WARNING]
> **Approval defaults are permissive.** Install keeps your existing `tools.approvalMode`. If none is set, it uses `yolo`, and OMP runs commands without asking. Pass `--approval write` or `--approval always-ask` to keep prompts. Eval approval is a separate setting: the fresh default `allow` runs eval code without confirmation, even under `write` or `always-ask`. Use `--eval-approval prompt`, or answer no, to keep the prompt.
>
> Deny patterns are not a sandbox, and a project-level OMP config can override them. `sn verify` warns when the effective value differs from the installed one. Check effective approvals before using this on a sensitive repository. Reviews and smoke tests cost model API calls.

## Use

From the repository you want to change:

```sh
omp "Fix the login form error and check the changed behavior"
omp "super-nemo light: Fix the typo in the footer"   # force a mode: light | normal | critical
```

Change requests trigger the workflow automatically. Questions and code reading don't. `super-nemo:` with no mode, or no prefix at all, lets it choose:

| Mode | When | Path |
| --- | --- | --- |
| LIGHT | Tiny, isolated, low-risk | Implement directly → checks → one `nemo-quality` review |
| NORMAL | Most features, bug fixes, refactors | `nemo-implementer` writes code and tests and runs the checks → checks on the finished state → `nemo-quality` (including architecture), `nemo-qa` and OMP's native `reviewer`, plus `nemo-failures` if error handling changed |
| CRITICAL | Auth, secrets, PII, migrations, infra/deploy, permissions, money | Threat sketch → `nemo-implementer-critical` with an advisor → `nemo-tester` (including abuse cases) → checks including security tooling → NORMAL reviewers plus `nemo-security` and `nemo-performance` → `nemo-final-review` → **human review required** |

Rules that hold in every mode:

- **Written task.** Before work, the orchestrator records the outcome, acceptance criteria, non-goals, approach and expected paths. Authors and reviewers work from that file. A different outcome, a new dependency, or a public-contract or architecture change you did not ask for needs your decision.
- **Independent review.** Authors never approve their own work, and tests are never weakened to make a change pass.
- **Local by default.** Work happens on a non-protected branch, and changes stay local. Only an explicit request in the session (or your approval of a [routine](#routines)) lets the orchestrator commit and run `sn publish`, which pushes the feature branch and opens a **draft** PR. It never merges, deploys or marks a PR ready.
- **Proof-backed findings.** A reviewer finding is fixed only after the orchestrator confirms it: it reruns the finding's `repro` (command plus expected vs observed) or reads the cited `file:line`. Unconfirmed findings are recorded as refuted, with the reason, and not fixed.
- **Gates not run.** Infrastructure failures (quota, auth, timeout) leave a gate *not run*, never passed.

**Stricter CRITICAL process** ([`critical.md`](skills/super-nemo/critical.md)). The task also names the allowed production and test paths, and the orchestrator audits every changed path against them. It challenges the approach before implementation and again before costly or hard-to-reverse steps. Tests have a separate author: after the source is integrated, `nemo-tester` writes only allowlisted tests and fixtures, in a disposable copy of that exact source. The orchestrator verifies the source snapshot is unchanged and applies only validated test changes. This is a workflow rule, not an OS sandbox. A run that turns out to be CRITICAL midway keeps its code but goes through this whole process.

**Mechanical gates** ([`lib/gate.mjs`](lib/gate.mjs), loaded by the extension) back up a narrower subset of these rules through OMP tool hooks:

- No agent may read or write `.env`, key, `.npmrc`/`.netrc` or credential files. This includes this repo's own `.npmrc`.
- Per-role write limits apply. `nemo-tester` writes only test and fixture paths, `nemo-implementer-critical` never writes tests, and `nemo-qa`/`nemo-performance` can't change files from the shell.
- The diff's own risk sets a minimum mode ([`lib/risk.mjs`](lib/risk.mjs)). Security-sensitive paths, risky constructs, cryptography, SQL built from values, dynamic HTML, added or removed access checks and decision results (`allowed = false`), spending limits, one-use sign-in links, agent permission settings and source files with binary data need CRITICAL. The gate names the path or code that caused it, first when reviewers are dispatched for a lower mode. It matches names and text line by line, so it can miss a sensitive change; the orchestrator still judges the risk itself.
- `sn publish`, `git push` and `gh pr create` are refused until the hook's recorded reviews clear. In LIGHT, `nemo-quality` only needs a recorded verdict. In NORMAL, the latest verdicts of `nemo-quality` and `nemo-qa` must be PASS, at least one required PASS must be for exactly the current code, and the native `reviewer` must have been started. In CRITICAL, quality, QA, `nemo-security` and `nemo-performance` must be PASS, the final review must be PASS or HUMAN_REVIEW_REQUIRED on exactly the current code, and `reviewer` and `nemo-tester` must have been started; the gate can't read the results of those two. NORMAL and CRITICAL also need a PASS from `nemo-failures` when error handling changed, and any other reviewer that ran blocks while its latest verdict is FIX_REQUIRED. Docs-only changes open no mechanical review gate (the workflow's own requirements and any draft-only limit still apply).
- `sn publish` counts only as one plain command that names the launcher by an explicit path (`~/.super-nemo/current/sn publish …`, `/abs/path/sn publish …`, `./sn publish …` or `cd <repo> && <that path> publish …`, with no chaining or substitution) resolving to this checkout's `sn`. Bare `sn publish` from `PATH` and other shapes are refused.
- After a final HUMAN_REVIEW_REQUIRED on code that differs from the run's tracked starting point, that OMP process accepts only `sn publish` to `origin` (no `--remote`, or `--remote origin`), pushes to feature branches on `origin` (not main, master or the branch named by local `origin/HEAD`; no force, delete or tags) and `gh pr create` with `--draft` or `-d` first. A human marks the PR ready and merges. An OMP restart clears this limit.
- These checks read command text and local git refs and config, not the remote, and have known bypasses (for example `gh` pushing on its own, push URL rewrites, or a stale `origin/HEAD`). Remote branch protection and human review are the real enforcement.

If the gate module fails to load, OMP shows a warning and the rules fall back to instructions only. The hooks only see recognized tool calls and are heuristics against same-user processes, not a sandbox.

## Selective planning

With OMP 19.6.1's extension API, planning can run **before** the ordinary risk-routed workflow. An engineering request with explicit ambiguity (`unclear`, `ambiguous`, `not sure`, requirements/architecture TBD) selects a BMad template-backed requirements/architecture adapter. Explicit multi-session work, milestones, a phased rollout or a roadmap selects a GSD Core template-backed phased-planning adapter. Both signals select **BMad, then GSD**, with separate user approvals. Tiny-edit signals always skip automatic planning, even with project keywords (`Fix a typo in roadmap.md`); explicit bmad/gsd/both controls still override. Questions skip, and a plain substantial change alone selects neither. These are conservative documented lexical predicates, not semantic inference.

Override from direct main-session interactive/RPC input:

```text
nemo-plan bmad: Build a feature whose requirements are unclear
nemo-plan gsd: Implement the multi-session migration roadmap
nemo-plan both: Build the new product
nemo-plan auto: <task>
nemo-plan off: <task>
nemo-plan resume <id>
nemo-plan revise <id>: <feedback or clarification answers>
nemo-plan approve <id> <draft-digest>
```

The extension actually loads integrity-verified pinned templates and prepares a durable model-drafting request. The model submits structured drafts/questions through `nemo_plan`; **only your new direct digest-bound approval** can authorize the next stage or release planning's coding block. At most two rounds of three questions per stage; unresolved requirements stop coding. `off` does not clear another pending task. Unknown controls fail closed.

The approved scope fragment is retained in `super-nemo/planning/state.json` inside this worktree's Git metadata, never over an existing task.md. Restarting loses approval authority: resume and approve the restored stage content again (BMad first for both). Unrelated tasks never inherit approval. Missing/corrupt assets or state, unsafe symlinks, concurrent mutation and unavailable planning fail closed independently of existing review hooks. Pending planning blocks writes, bash, alternate execution tools and subagent spawning; these are tool heuristics, not an OS sandbox.

Only a small verbatim MIT-licensed template subset is bundled: BMad brief/architecture spine and GSD requirements/roadmap, with pinned provenance, size and SHA256 verification. **No upstream tooling is installed or invoked**, embedded commands are inert, and GSD Pi remains separate/uninstalled. Template preparation is not evidence of model drafting quality; that needs an authorized live run. No model/advisor mappings, publication rules or global configuration change.

Full predicates, control grammar, data schema, source pins and recovery: [`skills/nemo-planning/SKILL.md`](skills/nemo-planning/SKILL.md).

## Routines

A routine is a maintenance task that runs on its own, on a schedule or when you start it. Routines need macOS and an installed SUPER-NEMO. The only one so far is `dead-code`, which removes one small batch of provably unused code.

```sh
cd ~/code/my-app
sn routine add dead-code --no-publish   # shows what it may do, then asks; manual runs only
sn routine run dead-code-my-app         # run it now
sn routine add dead-code --weekly       # same routine, now weekly and allowed to open draft PRs
sn routine list                         # schedules and last results
sn routine remove dead-code-my-app      # stop it; result branches stay
```

Each run starts from the latest base branch in its own worktree under `~/.super-nemo/routines/<id>/`, not in your checkout. It goes through the normal workflow and reviews, and ends as one of these:

| Result | What you get |
| --- | --- |
| `changed` | One new branch `super-nemo/routine-…`. It is pushed with a **draft** PR if `origin` is on GitHub, only pushed on other hosts, and stays local without an `origin` or with `--no-publish` |
| `nothing` | Nothing was safe to remove |
| `blocked`, `failed` | The work so far, saved as a patch in `~/.super-nemo/routines/<id>/runs/<time>/` with the logs. If the change itself was fine but publishing or cleanup went wrong, its branch is kept instead, and later runs wait for it as they do after `changed` |
| `skipped` | The last result is still waiting: its PR is open, or its local branch is neither merged nor deleted |

You get a notification for `changed`, `blocked` and `failed`; `sn routine run` exits `1` for the last two. SUPER-NEMO checks a reported change against Git before it counts.

- **Your approval is standing.** Saying yes to `sn routine add` (or passing `--yes`) lets every later run commit, push its own branch and open a draft PR to the `origin` shown there. If `origin` changes (its fetch or push URL, including the login in it, or repository settings for connecting such as `core.sshCommand`), runs fail until you add the routine again. It never has permission to merge or mark a PR ready.
- **Caps.** Each run stops at $20 or 2 hours; change that with `--max-cost` and `--max-time`. Requests already in flight can go slightly over.
- **Schedule.** Weekly means Monday 03:00. A sleeping Mac runs it when it wakes; one that is switched off waits for the next week.
- **Changing settings.** Run `add` again. Base and caps keep their values unless you pass them; `--weekly` and `--no-publish` apply only if you pass them again.
- **Tuning.** Put instructions for one repository in `~/.super-nemo/routines/<id>/notes.md`, for example code to leave alone.
- **Git LFS and other filters.** Outside the agent, a run never executes Git hooks, filters or fsmonitor programs, because the agent could have changed them. Files under a filter are therefore checked out as stored (LFS pointers), and a saved patch has them as they were on disk. The run's summary says so.
- **Connecting to `origin`** still uses the SSH, proxy and credential programs from your Git config. Those set in the repository itself are part of what you approve with `add`. These checks can't stop another process running as you from changing Git config in the middle of a run.
- **Partial clones** (`git clone --filter=…`) are refused; use a full clone.
- `sn uninstall` refuses while routines are set up and lists the commands to remove them.

> [!WARNING]
> **A routine is not a sandbox.** Its agent runs commands without asking, with your account's access to files, credentials and the network. The deny patterns and gates are the only command limit, and text in the repository can try to mislead the agent. `--no-publish` is an instruction plus a check of the routine's own branch afterwards, not a technical block on every push. Only add routines for repositories you trust.

## Manage the install

```sh
sn status      # installed state, chosen models, settings changed since install
sn verify      # check links and skills; --smoke also runs live light + normal evals
sn update      # check first, then fast-forward the checkout and reapply your recorded answers
sn uninstall   # remove what install added, restore settings where safe
sn publish     # in a repo: push the current feature branch and open a draft PR
sn routine     # scheduled maintenance runs: add, list, run, remove
sn --help      # all flags
```

`sn publish [--remote <name>] [--base <branch>] [--title <t>] [--body-file <f>] [--no-pr]` works with any Git host. It refuses a detached HEAD, `main`, `master`, the remote's default branch and the base, needs exactly one push URL and pushes only `HEAD:refs/heads/<branch>` (no force, no tags, no submodule recursion). It opens the draft PR only when the push URL is on GitHub and `gh` is on `PATH`; otherwise it prints why it skipped that step and exits 0. Exit codes: `0` ok, `1` failed, `2` bad usage.

Key flags:

| Flag | Effect |
| --- | --- |
| `--profile <name>` | Target a different OMP profile |
| `--dry-run` | Install/uninstall: print the plan only. Update: fetch and list new commits only |
| `--yes` | No questions. `update` keeps settings you changed; `install` stops on them (see Drift) |
| `--reuse` | Install: reuse recorded answers |
| `--name <name>` | Rename the workflow to SUPER-`<NAME>`. `super-nemo` prefixes keep working |
| `--impl`, `--fast`, `--advisor`, `--advisor-critical`, `--review` | Pick a model per role (`sel[:thinking]`) |
| `--final-review <sel[:thinking]\|none>` | Model for `nemo-final-review`, for example another vendor than the reviewers. `none` (the default) uses the reviewers' model |
| `--keep-settings` / `--overwrite-drift` | Keep or replace settings you changed, without questions. A model you pass with a flag is set even with `--keep-settings`. The two can't be combined |
| `--no-smoke` | Skip the post-install live test |
| `--pull-only` | Update: fast-forward only, don't reapply |

Exit codes: `0` ok, `1` failed, `2` bad usage, `3` drift needs a decision.

**Drift.** If settings SUPER-NEMO manages were changed by hand, install and update list them and ask whether to keep them all. Kept settings stay as you set them, and SUPER-NEMO no longer manages them. Nothing is replaced unless you say so, in the questions or with `--overwrite-drift`.

- `sn update --yes` keeps them and lists them.
- `sn update` without a terminal, and `sn install` with `--yes` or without a terminal, stop with exit `3`. Add `--keep-settings` or `--overwrite-drift`.

If OMP no longer offers a model you chose, update uses the one now set for that role in your OMP config. If that one is not available either, it stops and prints the command to pick another. Unattended examples:

```sh
sn update --yes
sn install --reuse --keep-settings --no-smoke
```

Gotchas:

- **Eval approval and `nemo-performance` override.** An older install may already have `tools.approval.eval` or `task.agentModelOverrides.nemo-performance` set without SUPER-NEMO managing it. Those values stay unmanaged until you explicitly adopt them. Non-interactively, that takes `--overwrite-drift` (plus `--eval-approval allow|prompt` for eval).
- **CRITICAL model check.** Before dispatching `nemo-performance`, CRITICAL checks the model it will actually get. The override wins, then the agent's frontmatter, then the session default. That model must be an available `@advisor-critical`. `@nemo-review` is allowed only when advisors are disabled and neither advisor role is configured. Install sets the override to match, but a missing, weaker or unresolvable selection blocks the run instead of repairing your config.
- **Advisor.** It watches only advised subagents, never your main session. Out of the box that is `nemo-implementer-critical`, on the `advisor-critical` model. To advise `nemo-implementer` too, on the `advisor` model, set `task.agentAdvisor.nemo-implementer` to `on` (in OMP: `/agents`).
- **Edited advisor entry.** Install and update replace SUPER-NEMO's own older entry in `WATCHDOG.yml`, but stop when you changed the entry named SUPER-NEMO. Rename or remove yours first.
- **Old prompts.** Start a new OMP session after `sn update`. Running sessions keep the old prompts.
- **Updates.** They need a clean checkout with an upstream branch. Conflicting files, changed settings, missing models and new dependencies are checked with the new version before your checkout moves, so a stop there changes nothing. If an update fails or is interrupted later, the new code stays; run the same command again to finish. It also restores missing links. If Git itself was killed, the checkout can be left with half-written files; the next update prints the command to put them aside.
- **Update notice.** It only appears for the installer-managed checkout of the official repo on `main`, in interactive sessions, at most once every 24 hours. It never installs anything.
- **Launcher.** Install, update and uninstall replace or remove `~/.local/bin/sn` only if install created it. Another file or link there stops install and update, with the next step printed. If an install was cut off in the moment it created the link, SUPER-NEMO can't tell who made it: remove it with the printed command, then continue.

## Repository layout

| Path | Contents |
| --- | --- |
| `skills/super-nemo/` | The workflow ([`SKILL.md`](skills/super-nemo/SKILL.md) router and its on-demand rule files; `critical.md` and `critical/` hold the CRITICAL process) and the fallback PR template |
| `skills/nemo-*-review/`, `skills/super-nemo-security-review/` | Review skills used by the reviewer agents |
| `skills/design-inspiration/` | Visual design research for UI work (example sites, capture and contact-sheet tools), loaded from `ui.md` |
| `agents/` | Implementer, tester and reviewer agent definitions |
| `extensions/super-nemo.js` | OMP extension: mechanical gates and the update notice |
| `standards/ENGINEERING.md`, `blocks/AGENTS.md` | Engineering baseline and the block installed into `AGENTS.md` |
| `watchdog/` | Advisor guidance (`WATCHDOG.md`/`.yml`) |
| `config/deny-patterns.json` | Bash allow/deny patterns added to OMP config |
| `routines/` | Prompts for `sn routine` |
| `sn`, `install.sh`, `lib/` | CLI and installer (`lib/sn.mjs` entry point), `sn publish`, `sn routine` and gate logic |
| `test/`, `evals/` | Unit tests and live smoke evals |
| `.github/pull_request_template.md` | PR template for *this* repo only |

## Development

```sh
npm ci
npm test                      # node --test
evals/smoke.sh light          # live eval in a throwaway repo: light|normal|critical|auto|implicit|question
```

Smoke evals call real models, cost money and run `omp` in YOLO mode inside a temp repo. `sn verify --smoke` runs the light and normal ones.

Changes to prompt files (`skills/`, `agents/`, `watchdog/`) include before/after smoke metrics in the PR. Run the same mode against both checkouts with the same model settings and compare:

```sh
evals/smoke.sh --source <before-checkout> --metrics /tmp/before.json normal
evals/smoke.sh --source <after-checkout> --metrics /tmp/after.json normal
node evals/compare.mjs /tmp/before.json /tmp/after.json
```

`--metrics` records the mode, pass/fail, spawned agents and their counts, task and tool calls, wall time, and tokens and cost when the session records them (else `null`). `--source` loads the skills, agents and extension of that checkout instead of the installed ones, records its path and HEAD, and fails when the session shows that a SUPER-NEMO skill or agent came from somewhere else. Watchdog guidance and the `AGENTS.md` block still come from the install, so `watchdog/` changes need the install pointed at each checkout in turn.
