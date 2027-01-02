import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const GITHUB = /^https:\/\/github\.com\//;
export const LOCATION = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"];
const DISPOSABLE = /^!! (node_modules\/.*|(.*\/)?\.DS_Store)$/;

const CREDENTIALS = {
  gh: ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "-c", "core.askPass="],
  anonymous: ["-c", "credential.helper=", "-c", "core.askPass="],
};

function silentAskpass() {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, "true");
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  return "true";
}

export function githubAccess(url) {
  if (!GITHUB.test(url)) return null;
  const gh = spawnSync("gh", ["auth", "status", "--hostname", "github.com"], { env: gitEnv(), stdio: "ignore" });
  return gh.status === 0 ? "gh" : "anonymous";
}

export const redact = (text) => String(text).replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, "$1***@");

function gitEnv(access) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  for (const k of LOCATION) delete env[k];
  if (CREDENTIALS[access]) {
    env.GIT_ASKPASS = silentAskpass();
    delete env.SSH_ASKPASS;
  }
  return env;
}

export function git(cwd, args, { access } = {}) {
  return execFileSync("git", [...(CREDENTIALS[access] ?? []), ...args], {
    cwd,
    encoding: "utf8",
    env: gitEnv(access),
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(/\n$/, "");
}

// Runs in its own session: Ctrl-C in the terminal stops sn, but lets git finish writing the checkout.
export function gitDetached(cwd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env: gitEnv(), detached: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code, signal) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `git ${args[0]} stopped (${signal ?? code})`))));
  });
}

export function tryGit(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

export const originUrl = (dir) => tryGit(dir, ["config", "--get", "remote.origin.url"]);

export const cleanStatus = (dir) => git(dir, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]);

function unpushedBranch(dir, ref, upstream) {
  const name = ref.replace(/^refs\/heads\//, "");
  if (!upstream.startsWith("refs/remotes/") || tryGit(dir, ["rev-parse", "--verify", "--quiet", `${upstream}^{commit}`]) === null) {
    return `branch ${name} does not track a remote branch`;
  }
  const ahead = tryGit(dir, ["rev-list", "--count", `${upstream}..${ref}`]);
  if (ahead === null) return "git cannot read it";
  return ahead === "0" ? null : `branch ${name} has commits that are not on the remote (${upstream.replace(/^refs\/remotes\//, "")})`;
}

export function unpushedWork(dir) {
  const status = tryGit(dir, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none", "--ignored"]);
  const stash = tryGit(dir, ["stash", "list"]);
  const head = tryGit(dir, ["symbolic-ref", "--quiet", "HEAD"]);
  const branches = tryGit(dir, ["for-each-ref", "--format=%(refname)%00%(upstream)", "refs/heads"]);
  if (status === null || stash === null || branches === null) return "git cannot read it";
  if (status.split("\n").some((l) => l && !DISPOSABLE.test(l))) return "it has local changes or ignored files (git status is not clean)";
  if (stash) return "it has stashed changes";
  if (!head) return "HEAD is detached";
  for (const line of branches.split("\n").filter(Boolean)) {
    const why = unpushedBranch(dir, ...line.split("\0"));
    if (why) return why;
  }
  return null;
}
