import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cleanStatus, git, gitDetached, githubAccess, redact, tryGit } from "./git.mjs";
import { checkUpdate } from "./install.mjs";
import { INSTALLER, shellWord, snCommand } from "./launcher.mjs";
import { openManifest } from "./transaction.mjs";
import { bullet, fail, noteLine, tilde, warn } from "./ui.mjs";
import { SnError, lstat, rmdirIfEmpty } from "./util.mjs";
import { check } from "./verify.mjs";

const short = (sha) => sha.slice(0, 12);
const refuse = (why) => new SnError(`Update refused, nothing was changed: ${why}`);
const gitError = (err) => redact(err.stderr || err.message).trim();
const gitDir = (repo) => git(repo, ["rev-parse", "--absolute-git-dir"]);

// A killed git leaves this lock behind, and every later git command that writes stops at it.
function unlockCommand(repo) {
  const lock = path.join(gitDir(repo), "index.lock");
  return lstat(lock) ? `rm -f ${shellWord(lock)}` : null;
}

function putAside(repo, again) {
  const aside = [unlockCommand(repo), `git -C ${shellWord(repo)} stash --include-untracked`].filter(Boolean).join(" && ");
  return `Make sure no git command is still running there, then put them aside: ${aside}\nThen run: ${again}`;
}

const saveCommits = (repo, commit) => `git -C ${shellWord(repo)} branch my-changes-${short(commit)}`;

// Says it in words where a printed command would show a login, or a file:// address main() shortens to ~.
function restoreOrigin(repo, origin) {
  if (redact(origin) !== origin) return `Set the address of origin in ${repo} back to that one, with its login (not shown here)`;
  if (tilde(origin).includes("://~")) return `Set the address of origin in ${repo} back to that one`;
  return `Set it back: git -C ${shellWord(repo)} remote set-url origin ${shellWord(origin)}`;
}

function tracking(repo, clone, again) {
  let top = null;
  try {
    top = git(repo, ["rev-parse", "--show-toplevel"]);
  } catch (err) {
    if (lstat(path.join(repo, ".git"))) throw refuse(`git cannot read ${repo}:\n${gitError(err)}\nFix that, then run: ${again}`);
  }
  if (top !== repo) {
    const aside = `mv ${shellWord(repo)} ${shellWord(`${repo}.old`)}`;
    throw refuse(`${repo} is not a git checkout\nMove it away: ${aside}\n${clone?.path === repo ? `Then run: ${INSTALLER}`
      : `Then clone SUPER-NEMO to ${repo} again and run: ${again}`}`);
  }
  let status;
  try {
    status = cleanStatus(repo);
  } catch (err) {
    throw refuse(`git status failed in ${repo}:\n${gitError(err)}\nFix that, then run: ${again}`);
  }
  if (status) throw refuse(`${repo} has local changes (yours, or left by a git command that was killed):\n${status}\n${putAside(repo, again)}`);
  const inRepo = `git -C ${shellWord(repo)}`;
  // The one-line installer clones a single branch, and git then records no origin/HEAD.
  const branches = tryGit(repo, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/remotes/origin"])?.split("\n") ?? [];
  const main = tryGit(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]) ?? (branches.length === 1 ? branches[0] : null);
  const branch = tryGit(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!branch) {
    const change = `${inRepo} switch ${main ? shellWord(main.replace(/^origin\//, "")) : "<branch>"}`;
    const step = tryGit(repo, ["for-each-ref", "--contains", "HEAD"]) === ""
      ? `It has commits that are on no branch. Save them on a new branch, then switch: ${saveCommits(repo, git(repo, ["rev-parse", "HEAD"]))} && ${change}`
      : `Switch to one: ${change}`;
    throw refuse(`${repo} is not on a branch\n${step}\nThen run: ${again}`);
  }
  const remote = tryGit(repo, ["config", "--get", `branch.${branch}.remote`]);
  const upstream = tryGit(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  const configured = remote && remote !== "." ? tryGit(repo, ["config", "--get-all", `remote.${remote}.url`]) : null;
  const url = configured?.split("\n")[0];
  const fetchUrl = url ? tryGit(repo, ["remote", "get-url", remote]) : null;
  const target = branches.includes(`origin/${branch}`) ? `origin/${branch}` : main;
  const track = `${inRepo} branch --set-upstream-to=${target ? shellWord(target) : "<remote>/<branch>"}\nThen run: ${again}`;
  if (!upstream || !url || !fetchUrl) throw refuse(`branch ${branch} does not track a remote branch\nChoose the one to update from: ${track}`);
  if (clone?.path === repo) {
    if (remote !== "origin") throw refuse(`branch ${branch} tracks ${remote}, not origin\nTrack origin again: ${track}`);
    if (url !== clone.origin) {
      throw refuse(`origin is ${redact(url)}, but SUPER-NEMO was installed from ${redact(clone.origin)}\n${restoreOrigin(repo, clone.origin)}\nThen run: ${again}`);
    }
  }
  return { branch, remote, upstream, fetchUrl };
}

const FETCH_HINT = {
  gh: "\nthe repository may be private or unreachable; check that `gh auth status` shows an account with access to it",
  anonymous: "\nthe repository may be private or unreachable; for a private fork install `gh` and run `gh auth login`",
};

function fetch(repo, remote, url) {
  const access = githubAccess(url);
  try {
    git(repo, ["fetch", "--quiet", "--no-write-fetch-head", remote], { access });
  } catch (err) {
    const detail = redact(err.stderr ?? "").trim();
    throw refuse(`git fetch ${remote} (${redact(url)}) failed${detail ? `:\n${detail}` : ""}${FETCH_HINT[access] ?? ""}`);
  }
}

async function verifyCurrent(ctx, branch, upstream, old, again, log) {
  const result = await check(ctx);
  if (result && !result.failures.length) {
    log(`Already up to date: ${branch} is at ${upstream} (${short(old)}).`);
    return 0;
  }
  const problems = result ? result.failures.map((f) => `  ${fail(f)}`) : ["  SUPER-NEMO is not installed."];
  log(`update applied but verification fails:\n${problems.join("\n")}\nFix them, then run: ${again}`);
  return 1;
}

// Everything that can stop an update runs in here, before the checkout moves. The new version throws
// its own SnError class, so only exitCode tells its errors apart.
async function beforeMove(again, step) {
  try {
    return await step();
  } catch (err) {
    const exitCode = err.exitCode ?? 1;
    const retry = exitCode === 3 ? "" : `\nTo try again, run: ${again}`;
    throw new SnError(`Update refused, nothing was changed:\n${err.message.replace(/^\n/, "")}${retry}`, exitCode);
  }
}

function gitSetting(repo, name, type = []) {
  try {
    return git(repo, ["config", ...type, "--get", name]);
  } catch (err) {
    if (err.status === 1) return null; // not set
    throw new SnError(`git could not read your setting ${name}:\n${gitError(err)}`);
  }
}

// git merge checks this too, but only after npm scripts and the new version's check have run. So this
// has to be as strict: same settings, and without gpg.minTrustLevel merge wants at least marginal trust.
function verifySignature(repo, branch, commit) {
  let setting = "merge.verifySignatures";
  let required = gitSetting(repo, setting, ["--type=bool"]) === "true";
  const options = `branch.${branch}.mergeOptions`;
  const last = gitSetting(repo, options)?.split(/[\s"']+/).filter((o) => /^--(no-)?verify-/.test(o)).at(-1);
  if (last) {
    setting = options;
    required = !last.startsWith("--no-");
  }
  if (!required) return;
  const trust = gitSetting(repo, "gpg.minTrustLevel") === null ? ["-c", "gpg.minTrustLevel=marginal"] : [];
  try {
    git(repo, [...trust, "verify-commit", commit]);
  } catch (err) {
    throw new SnError(err.stderr?.trim() ? `git does not accept the signature of commit ${short(commit)} (it may be from a key you have not marked as trusted), and your git setting ${setting} requires a valid one:\n${gitError(err)}`
      : `commit ${short(commit)} has no valid signature, and your git setting ${setting} requires one`);
  }
}

function removeStage(stage) {
  const st = lstat(stage);
  if (st?.isDirectory()) fs.rmSync(stage, { recursive: true });
  else if (st) fs.unlinkSync(stage);
}

function unpack(repo, commit, stage) {
  process.on("exit", () => {
    try {
      removeStage(stage);
    } catch (err) {
      console.error(warn(`Could not delete ${stage} (${err.message}). It is safe to delete that folder.`));
    }
  });
  fs.mkdirSync(stage);
  const archive = path.join(stage, "update.tar");
  git(repo, ["archive", "--format=tar", "-o", archive, commit]);
  execFileSync("tar", ["-xf", archive, "-C", stage], { stdio: ["ignore", "ignore", "pipe"] });
}

function installDependencies(ctx, dir) {
  const res = spawnSync("npm", ["ci", "--omit=dev", "--loglevel=error"], { cwd: dir, env: ctx.env, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
  if (res.status === 0) return;
  const cause = res.error?.message || res.stderr?.trim() || (res.signal ? `npm was stopped by ${res.signal}` : `npm stopped with exit code ${res.status}`);
  throw new SnError(`npm ci could not install the dependencies:\n${redact(cause)}`);
}

// Across volumes node_modules can only be copied. The sn wrapper takes node_modules/yaml as proof of a
// complete install, so yaml is the last thing to appear, by a rename.
function copyDependencies(from, live, parked) {
  fs.rmSync(live, { recursive: true });
  fs.cpSync(from, parked, { recursive: true, verbatimSymlinks: true });
  for (const name of [...fs.readdirSync(parked).filter((n) => n !== "yaml"), "yaml"]) fs.renameSync(path.join(parked, name), path.join(live, name));
  fs.rmdirSync(parked);
}

// `stage` holds the new dependencies, or is null when they stay as they are. With new ones the checkout
// has no node_modules (across volumes: no node_modules/yaml) while its code moves, so after an interruption
// the sn wrapper installs the right ones.
async function fastForward(repo, next, stage, again) {
  const live = path.join(repo, "node_modules");
  const parked = path.join(live, ".sn-update");
  const sameVolume = stage && fs.statSync(stage).dev === fs.statSync(repo).dev;
  const [from, aside] = sameVolume ? [live, path.join(stage, "node_modules.old")] : [path.join(live, "yaml"), path.join(parked, "yaml")];
  try {
    if (stage) {
      if (!sameVolume) fs.mkdirSync(parked, { recursive: true });
      fs.renameSync(from, aside);
    }
    await gitDetached(repo, ["merge", "--ff-only", "--quiet", next]);
  } catch (err) {
    if (tryGit(repo, ["rev-parse", "HEAD"]) !== next) {
      if (stage && !lstat(from)) fs.renameSync(aside, from);
      if (stage && !sameVolume) rmdirIfEmpty(parked);
      let status;
      try {
        status = cleanStatus(repo);
      } catch (statusErr) {
        status = gitError(statusErr);
      }
      if (status) {
        throw new SnError(`Update stopped: git could not finish writing ${repo}, which still is at the old commit:\n${err.message}\nFix that first. The checkout now has half-written changes:\n${status}\n${putAside(repo, again)}`);
      }
      const unlock = unlockCommand(repo);
      throw refuse(`git could not move ${repo} to ${short(next)}:\n${err.message}${unlock ? `\nIf no git command is still running there, remove its lock: ${unlock}` : ""}\nTo try again, run: ${again}`);
    }
  }
  if (!stage) return;
  try {
    const fresh = path.join(stage, "node_modules");
    if (sameVolume) fs.renameSync(fresh, live);
    else copyDependencies(fresh, live, parked);
  } catch (err) {
    throw new SnError(`The code is now at ${short(next)}, but its dependencies are not installed yet: ${err.message}\nTo finish, run: ${again}`);
  }
}

export async function update(ctx, opts, log = console.log) {
  if (opts["keep-settings"] && opts["overwrite-drift"]) {
    throw new SnError("--keep-settings and --overwrite-drift cannot be combined", 2);
  }
  const dryRun = Boolean(opts["dry-run"]);
  const manifest = openManifest(ctx, log, dryRun, (m, s) => log(noteLine(m, s)));
  if (!manifest) throw new SnError("SUPER-NEMO is not installed; nothing to update", 2);
  const repo = manifest.repo;
  const again = snCommand({ ...ctx, repo }, "update", opts);
  if (repo !== ctx.repo) throw new SnError(`SUPER-NEMO is installed from ${repo}; run ${again}`, 2);
  const { branch, remote, upstream, fetchUrl } = tracking(repo, manifest.clone, again);
  const stage = path.join(gitDir(repo), "super-nemo-update");
  if (!dryRun) {
    try {
      removeStage(stage);
    } catch (err) {
      throw refuse(`could not delete ${stage}, left by an earlier update: ${err.message}\nDelete that folder, then run: ${again}`);
    }
  }
  fetch(repo, remote, fetchUrl);
  const old = git(repo, ["rev-parse", "HEAD"]);
  const next = git(repo, ["rev-parse", "@{upstream}"]);
  const settings = opts.yes && !opts["overwrite-drift"] ? { ...opts, "keep-settings": true } : opts;
  const checkWith = (run) => run({ profile: ctx.profile, repo, opts: settings, log });
  if (old === next) {
    if (opts["pull-only"] || dryRun) {
      log(`Already up to date: ${branch} is at ${upstream} (${short(old)}).`);
      if (dryRun) log("Dry run: nothing was merged or re-applied.");
      return 0;
    }
    const { args, changes } = await beforeMove(again, () => checkWith(checkUpdate));
    if (manifest.installedCommit !== old) {
      log(`${tilde(repo)} is at ${upstream} (${short(old)}), but the installed settings were not applied from this commit yet.`);
    } else if (!changes) return verifyCurrent(ctx, branch, upstream, old, again, log);
    return reapply(ctx, old, settings, args, again, log);
  }
  if (tryGit(repo, ["merge-base", "--is-ancestor", old, next]) === null) {
    // Not back to the upstream itself: that would bring in the new version without any check.
    const start = tryGit(repo, ["merge-base", old, next]);
    throw refuse(`${branch} has commits that are not on ${upstream}, so it cannot be fast-forwarded\n${start
      ? `Save them on a new branch, then go back to where they started: ${saveCommits(repo, old)} && git -C ${shellWord(repo)} reset --keep ${start}\nThen run: ${again}`
      : `They share no history with ${upstream}. Move your work aside first.`}`);
  }
  const subjects = git(repo, ["log", "--format=%s", `${old}..${next}`]).split("\n");
  const shown = subjects.slice(0, 10).map((s) => `  ${bullet(s)}`);
  if (subjects.length > shown.length) shown.push(`  ...and ${subjects.length - shown.length} more`);
  const count = `${subjects.length} commit${subjects.length === 1 ? "" : "s"}`;
  log([`${dryRun ? "Would update" : "Updating"} SUPER-NEMO: ${short(old)}..${short(next)} (${count})`, ...shown].join("\n"));
  if (dryRun) {
    log("Dry run: nothing was merged or re-applied.");
    return 0;
  }
  const vendored = Boolean(git(repo, ["ls-tree", "--name-only", next, "--", "node_modules"]));
  const deps = !vendored && Boolean(git(repo, ["diff", "--name-only", old, next, "--", "package.json", "package-lock.json", "node_modules"]));
  let args = [];
  if (deps || !opts["pull-only"]) {
    await beforeMove(again, async () => {
      verifySignature(repo, branch, next);
      unpack(repo, next, stage);
      if (deps) installDependencies(ctx, stage);
      else if (!vendored) fs.symlinkSync(path.join(repo, "node_modules"), path.join(stage, "node_modules"));
      if (opts["pull-only"]) return;
      const version = await import(pathToFileURL(path.join(stage, "lib", "install.mjs")).href);
      if (version.checkUpdate) ({ args } = await checkWith(version.checkUpdate));
      else log(`${short(next)} cannot check your settings in advance; they are checked after the code moved.`);
    });
  }
  await fastForward(repo, next, deps ? stage : null, again);
  if (opts["pull-only"]) return 0;
  return reapply(ctx, next, settings, args, again, log);
}

function reapply(ctx, commit, opts, args, again, log) {
  log("Re-applying your recorded answers:");
  const flags = ["yes", "keep-settings", "overwrite-drift", "verbose"].filter((f) => opts[f]).map((f) => `--${f}`);
  if (ctx.profile !== undefined) flags.push("--profile", ctx.profile);
  const res = spawnSync(process.execPath, [path.join(ctx.repo, "lib", "sn.mjs"), "install", "--reuse", "--no-smoke", ...flags, ...args], { env: ctx.env, stdio: "inherit" });
  if (res.status === null) {
    log(`The code is at ${short(commit)}, but re-applying the settings did not finish: ${res.error?.message ?? `it was stopped by ${res.signal}`}\nTo finish, run: ${again}`);
    return 1;
  }
  if (res.status !== 0) {
    // Exit 3 means a setting needs a decision, so the same flags would stop again.
    const finish = res.status === 3 ? snCommand(ctx, "update", { "keep-settings": true }) : again;
    log(`The code is at ${short(commit)}, but re-applying the settings did not finish. Fix the problem above, then run: ${finish}`);
    return res.status;
  }
  return 0;
}
