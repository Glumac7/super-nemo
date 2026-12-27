super-nemo: Remove one small batch of dead code from this repository.

This is a scheduled run and nobody is watching. Never ask questions or wait for an answer. When in doubt, change nothing.

## Pick

- Read the repository's instructions first. Let SUPER-NEMO choose the mode from the actual change.
- Look for unused files, exports, functions, types, assets and flags. Choose ONE small group of related items that a person can review in a few minutes. Ignore the rest.
- Leave out anything that recent commits suggest is unfinished work.

## Prove

For each item, show that nothing uses it. A search for its name or one tool's report is not enough. Check:

- dynamic imports, reflection, dependency injection, decorators, generated code and names built from strings
- configuration, templates, storyboards and other resource files, routes, database content and serialized names
- use from other languages in the repository, scripts, CI, package entry points, command-line tools and documentation that tells people to run it
- scheduled jobs and services, including launchd entries that start files from this repository
- public API: something other repositories, installed apps or older clients may still call is not dead

If only tests use an item, decide whether the tests describe behavior someone still needs. If so, or if you can't tell, keep both. Never delete a test just to make a removal pass.

## Change

- Only remove the proven items, and what becomes unused because of that. No behavior changes, refactors, renames, formatting or dependency version changes.
- Work only in the worktree named below. Its dependencies may not be installed; install them there from the lockfile if a check needs them.
- Never start, stop, restart or reconfigure services. Never deploy, install to a device, write to a live database or contact production systems, even when repository instructions say to do so after a change.
- Put disposable copies in a temporary directory and remove any extra Git worktree or branch you create.

## Check

Run the repository's own checks (types, lint, tests, build) for every part you touch, on the base and again after the change, and compare. A check that already failed on the base must not get worse. Then finish the required SUPER-NEMO reviews.

## Finish

If you have a reviewed change, commit it to your branch with a message that says what was removed and why it is safe. Leave no uncommitted or untracked files. In the PR description or, without a PR, the commit message, list each removed item with its proof and the check results.

End with exactly one result:

- `changed`: the reviewed change is committed on your branch, and published if this message authorizes that. Set `prUrl` if you opened a PR.
- `nothing`: you found nothing that is safe to remove. Undo any edits and leave no commits. This is a good outcome.
- `blocked`: there is a worthwhile change, but a required check or review can't run or doesn't pass, or publishing failed.

`summary` is one or two plain sentences for the owner: what was removed, or why nothing was, or what blocks it.
