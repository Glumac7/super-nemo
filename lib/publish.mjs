import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { LOCATION, redact } from "./git.mjs";
import { SnError } from "./util.mjs";

// Remote and branch names as plain words: never an option, never a URL.
const NAME = /^[A-Za-z0-9][\w.\/-]*$/;
const GITHUB_HOST = /^(github\.com|[a-z0-9-]+\.ghe\.com)$/i;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const REPO = /^(?!\.+$)[\w.-]+$/;

const without = (keys) => {
  const env = { ...process.env };
  for (const k of keys) delete env[k];
  return env;
};

export function run(file, args, cwd, { env = without(LOCATION), inherit = false, timeout = 60_000 } = {}) {
  try {
    const out = execFileSync(file, args, { cwd, env, encoding: "utf8", timeout, maxBuffer: 16 << 20, stdio: inherit ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"] });
    return { ok: true, out: (out ?? "").trim() };
  } catch (error) {
    return { ok: false, status: error.status, err: redact(String(error.stderr || error.message || "").trim().split("\n")[0]) };
  }
}

const git = (cwd, args, opts) => run("git", args, cwd, opts);

// owner/repo binding for gh, derived only from the validated push URL: "<host>/<owner>/<repo>" or null.
export function githubRepo(url) {
  const m = /^(?:https?|ssh|git\+ssh|ssh\+git):\/\/(?:[^@\/]*@)?([^\/:]+)(?::\d+)?\/(.+)$/i.exec(url)
    ?? /^(?:[^@\/:]+@)?([^\/:]+):(?!\/)(.+)$/.exec(url);   // scp-like user@host:owner/repo
  if (!m || !GITHUB_HOST.test(m[1])) return null;
  const parts = m[2].replace(/\/+$/, "").replace(/\.git$/i, "").split("/");
  return parts.length === 2 && OWNER.test(parts[0]) && REPO.test(parts[1]) ? `${m[1].toLowerCase()}/${parts[0]}/${parts[1]}` : null;
}

export function onPath(name) {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  return null;
}

export function validName(root, value, flag) {
  if (!NAME.test(value) || !git(root, ["check-ref-format", `refs/heads/${value}`]).ok) {
    throw new SnError(`${flag}: ${JSON.stringify(value)} is not a valid name`, 2);
  }
}

// The default branch of the push destination: the cached refs/remotes/<remote>/HEAD only when the remote fetches
// from exactly that URL, else what the destination itself reports; null when unknown.
function defaultBranch(root, remote, pushUrl) {
  const fetchUrls = git(root, ["remote", "get-url", "--all", remote]);
  if (fetchUrls.ok && fetchUrls.out === pushUrl) {
    const local = git(root, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
    const prefix = `refs/remotes/${remote}/`;
    if (local.ok && local.out.startsWith(prefix)) return local.out.slice(prefix.length);
  }
  const remoteHead = git(root, ["ls-remote", "--symref", "--", pushUrl, "HEAD"], { env: { ...without(LOCATION), GIT_TERMINAL_PROMPT: "0" } });
  return remoteHead.ok ? /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(remoteHead.out)?.[1] ?? null : null;
}

// sn publish: push the current branch to one verified destination and open a draft PR where that is possible.
export function publish(opts, cwd = process.cwd(), log = console.log) {
  const remote = opts.remote ?? "origin";
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) throw new SnError("sn publish must run inside a git work tree");
  const root = top.out;
  if (!NAME.test(remote)) throw new SnError(`--remote: ${JSON.stringify(remote)} is not a remote name`, 2);
  if (opts.base !== undefined) validName(root, opts.base, "--base");
  if (opts.title !== undefined && !opts.title.trim()) throw new SnError("--title must not be empty", 2);
  let bodyFile;
  if (opts["body-file"] !== undefined) {
    bodyFile = path.resolve(cwd, opts["body-file"]);
    try {
      fs.accessSync(bodyFile, fs.constants.R_OK);
      if (!fs.statSync(bodyFile).isFile()) throw new Error("not a file");
    } catch {
      throw new SnError(`--body-file: ${opts["body-file"]} is not a readable file`, 2);
    }
  }

  const head = git(root, ["symbolic-ref", "--quiet", "HEAD"]);
  if (!head.ok || !head.out.startsWith("refs/heads/")) throw new SnError("HEAD is detached; check out the feature branch to publish");
  const branch = head.out.slice("refs/heads/".length);
  const urls = git(root, ["remote", "get-url", "--push", "--all", remote]);
  if (!urls.ok) throw new SnError(`remote ${remote} is not configured: ${urls.err}`);
  const pushUrls = urls.out.split("\n").filter(Boolean);
  if (pushUrls.length !== 1) throw new SnError(`remote ${remote} has ${pushUrls.length} push URLs; sn publish needs exactly one`);
  const url = pushUrls[0];
  if (git(root, ["config", "--bool", "--get", `remote.${remote}.mirror`]).out === "true") {
    throw new SnError(`remote ${remote} is a mirror remote; sn publish refuses it`);
  }
  const defaultName = defaultBranch(root, remote, url);
  if (!defaultName) throw new SnError(`cannot establish the default branch of ${remote}'s push destination (${redact(url)}); make sure it is reachable and reports a HEAD, then retry`);
  const base = opts.base ?? defaultName;
  const kept = new Set(["main", "master", defaultName, base].map((b) => b.toLowerCase()));
  if (kept.has(branch.toLowerCase())) {
    throw new SnError(`refusing to publish ${branch}: it is main, master, the default branch of ${remote} (${defaultName}) or the base (${base})`);
  }

  let skipped = null;
  let repo = null;
  let gh = null;
  if (opts["no-pr"]) skipped = "--no-pr was given";
  else if (!(repo = githubRepo(url))) skipped = "the push URL is not a GitHub repository";
  else if (!(gh = onPath("gh"))) skipped = "gh is not on PATH";
  if (!skipped && (opts.title === undefined || bodyFile === undefined)) {
    throw new SnError("--title and --body-file are required to open the draft PR (or pass --no-pr)", 2);
  }

  const shown = redact(url);
  const push = git(root, ["push", "--no-follow-tags", "--recurse-submodules=no", remote, `HEAD:refs/heads/${branch}`], { inherit: true, timeout: 600_000 });
  if (!push.ok) throw new SnError(`git push to ${remote} (${shown}) failed${push.status ? ` (exit ${push.status})` : `: ${push.err}`}`);
  log(`Pushed HEAD to ${remote} (${shown}) as ${branch}.`);
  if (skipped) {
    log(`PR step skipped: ${skipped}.`);
    return 0;
  }
  const pr = run(gh, ["pr", "create", "--draft", `--repo=${repo}`, `--base=${base}`, `--head=${branch}`, `--title=${opts.title}`, `--body-file=${bodyFile}`],
    root, { env: without(["GH_REPO", "GH_HOST", ...LOCATION]), inherit: true, timeout: 120_000 });
  if (!pr.ok) throw new SnError(`pushed ${branch}, but gh pr create failed${pr.status ? ` (exit ${pr.status})` : `: ${pr.err}`}; open the draft PR on ${repo} by hand`);
  return 0;
}
