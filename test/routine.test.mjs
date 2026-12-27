import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { routePlanning } from "../lib/planning.mjs";
import { sha256 } from "../lib/util.mjs";
import { MODELS, REPO, snapshot, underPty } from "./helpers.mjs";

const SN = path.join(REPO, "sn");
const STUBS = path.join(REPO, "test", "fixtures", "routine", "bin");
const LABEL = "dev.super-nemo.routine";
const ID = "dead-code-app";
const BRANCH = /^super-nemo\/routine-dead-code-\d{8}-\d{6}$/;
const PR = "https://github.com/Owner/Repo/pull/7";
// The only real programs a run can reach: PATH holds nothing but these and the stubs, so an unstubbed tool is simply missing.
const REAL = ["git", "ps", "bash", "sh", "cat", "dirname", "readlink", "rm", "mv", "mkdir", "sleep", "head", "tr", "ln", "script", "chmod", "basename", "sed", "uname"];
const PRELUDE = `
BRANCH="$(git symbolic-ref --short HEAD)"
reply() { printf '{"status":"%s","summary":"%s"}\\n' "$1" "$2"; }
commit() { git rm -q dead.js && git commit -qm "Remove dead.js"; }
hang() { echo $$ > "$STATE/started.tmp"; mv "$STATE/started.tmp" "$STATE/started"; while :; do sleep 1000; done; }
detach() { node -e '
  const child = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  require("fs").writeFileSync(process.argv[1], child.pid + "\\n");
  child.unref();' "$STATE/detached"; }
`;
const CHANGED = 'commit; reply changed "removed dead.js"';
const NOTHING = 'reply nothing "all code is used"';
const PUBLISH = `commit
printf 'proof\\n' > "$STATE/body.md"
"$HOME/.super-nemo/current/sn" publish --base main --title "Remove dead code" --body-file "$STATE/body.md" >&2 || exit 9
reply changed "removed dead.js"`;

const executable = (name) => (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, name)).find((f) => {
  try {
    fs.accessSync(f, fs.constants.X_OK);
    return fs.statSync(f).isFile();
  } catch {
    return false;
  }
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== "ESRCH";
  }
};

async function until(condition, what) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = condition();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const read = (file) => fs.readFileSync(file, "utf8");
const lines = (file) => (fs.existsSync(file) ? read(file).split("\n").filter(Boolean) : []);
const args = (file) => read(file).split("\0").slice(0, -1);

// A sandbox HOME with SUPER-NEMO linked in, and a PATH of stubs. odd puts shell and XML metacharacters in every path.
function world(t, { odd = false, installed = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-routine-")));
  const home = path.join(root, odd ? `h & <m> "q" 'z' $(canary)` : "home");
  const tools = path.join(root, odd ? `t & <b> "q" 'z' $(canary)` : "tools");
  const bin = path.join(tools, "bin");
  const state = path.join(tools, "state");
  const snHome = path.join(home, ".super-nemo");
  const agentDir = path.join(home, ".omp", "agent");
  const children = [];
  t.after(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    for (const pid of lines(path.join(state, "started"))) {
      try {
        process.kill(-Number(pid), "SIGKILL");
      } catch {}
    }
    for (const pid of lines(path.join(state, "detached"))) if (alive(Number(pid))) process.kill(Number(pid), "SIGKILL");
    const unexpected = [...lines(path.join(state, "unexpected")), ...lines(path.join(state, "pwned")).map(() => "a shell interpreted a name")];
    spawnSync("chmod", ["-R", "u+rwX", root]);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    assert.deepEqual(unexpected, [], "a stub was called in a way no test expects");
  });
  for (const dir of [bin, state, agentDir]) fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(STUBS)) {
    fs.copyFileSync(path.join(STUBS, name), path.join(bin, name));
    fs.chmodSync(path.join(bin, name), 0o755);
  }
  for (const name of REAL) fs.symlinkSync(executable(name), path.join(bin, name));
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  if (installed) {
    fs.mkdirSync(snHome);
    fs.symlinkSync(REPO, path.join(snHome, "current"));
    fs.mkdirSync(path.join(agentDir, "extensions"));
    fs.symlinkSync(path.join(REPO, "extensions", "super-nemo.js"), path.join(agentDir, "extensions", "super-nemo.js"));
  }
  fs.writeFileSync(path.join(home, ".gitconfig"), `[user]\n\tname = t\n\temail = t@example.invalid\n[ssh]\n\tvariant = simple\n[core]\n\tsshCommand = ${odd ? "false" : path.join(bin, "fake-ssh")}\n`);
  const env = { HOME: home, PATH: bin, TMPDIR: os.tmpdir(), TERM: "xterm", NO_COLOR: "1", LANG: "en_US.UTF-8", GIT_CONFIG_NOSYSTEM: "1", SN_MODELS_JSON: MODELS };
  const start = (argv, { command = SN, cwd = root, env: extra = {}, only } = {}) => {
    const child = spawn(command, argv, { cwd, env: only ?? { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const done = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out }));
    });
    return { child, done };
  };
  const dir = (id = ID) => path.join(snHome, "routines", id);
  const w = {
    root, home, state, env, dir, start,
    sn: (argv, opts) => start(argv, opts).done,
    git: (cwd, ...argv) => execFileSync("git", argv, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(),
    agent: (script) => fs.writeFileSync(path.join(state, "agent.sh"), PRELUDE + script),
    flag: (name, text = "") => fs.writeFileSync(path.join(state, name), text),
    unflag: (name) => fs.rmSync(path.join(state, name)),
    ids: () => (fs.existsSync(path.join(snHome, "routines")) ? fs.readdirSync(path.join(snHome, "routines")) : []),
    config: (id) => (fs.existsSync(path.join(dir(id), "config.json")) ? read(path.join(dir(id), "config.json")) : null),
    plist: (id = ID) => path.join(home, "Library", "LaunchAgents", `${LABEL}.${id}.plist`),
    job: (id = ID) => (fs.existsSync(path.join(state, "jobs", `${LABEL}.${id}`)) ? read(path.join(state, "jobs", `${LABEL}.${id}`)) : null),
    results: (id) => {
      const runs = path.join(dir(id), "runs");
      return (fs.existsSync(runs) ? fs.readdirSync(runs).sort() : []).filter((s) => fs.existsSync(path.join(runs, s, "result.json")))
        .map((s) => ({ ...JSON.parse(read(path.join(runs, s, "result.json"))), runDir: path.join(runs, s) }));
    },
    agentRuns: () => fs.readdirSync(state).filter((f) => /^omp-\d+\.argv$/.test(f)).length,
    notifications: () => fs.readdirSync(state).filter((f) => f.startsWith("notification-")).sort().map((f) => args(path.join(state, f))),
    // The agent has started and the runner has recorded it, so killing the runner now is the crash the next run must handle.
    started: async (id) => Number(await until(() => {
      const active = path.join(dir(id), "active.json");
      return fs.existsSync(active) && JSON.parse(read(active)).pid && lines(path.join(state, "started"))[0];
    }, "the agent to start")),
  };
  return w;
}

// The user's repository, mid-work: another branch checked out, staged, unstaged, untracked and ignored files, a stash,
// and a worktree on a disk that is not mounted.
function repository(w, { name = "app", parent = "code", main = "main", remote = null, submodule = false, files = {} } = {}) {
  const dir = path.join(w.home, parent, name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...argv) => w.git(dir, ...argv);
  const put = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  };
  git("init", "-q", "-b", main);
  put("used.js", "export const used = 1;\n");
  put("logo.bin", Buffer.from([0, 1, 2, 0, 255]));
  put(".gitignore", "ignored/\n");
  git("add", "-A");
  git("commit", "-qm", "one");
  put("dead.js", "export const dead = 1;\n");
  for (const [file, text] of Object.entries(files)) put(file, text);
  git("add", "-A");
  if (submodule) {
    const lib = path.join(w.root, "lib");
    w.git(w.root, "init", "-q", "-b", "main", lib);
    fs.writeFileSync(path.join(lib, "lib.js"), "lib\n");
    w.git(lib, "add", "-A");
    w.git(lib, "commit", "-qm", "lib");
    git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib, "sub");
  }
  git("commit", "-qm", "two");
  let bare = null;
  if (remote) {
    bare = remote === "github" ? path.join(w.state, "ssh", "Owner", "Repo.git") : path.join(w.root, "remote.git");
    w.git(w.root, "init", "-q", "--bare", "-b", "main", bare);
    git("remote", "add", "origin", remote === "github" ? "git@github.com:Owner/Repo.git" : bare);
    git("push", "-q", bare, "main");
    git("fetch", "-q", "origin");
    git("remote", "set-head", "origin", "main");
  }
  git("branch", "other");
  const away = path.join(w.home, "away");
  git("worktree", "add", "-q", "-b", "away", away);
  fs.rmSync(away, { recursive: true });
  put("used.js", "stashed\n");
  git("stash", "push", "-q");
  git("checkout", "-q", "-b", "feature/wip");
  put("wip.js", "wip\n");
  git("add", "-A");
  git("commit", "-qm", "wip");
  put("staged.txt", "staged\n");
  git("add", "staged.txt");
  put("staged.txt", "staged, then edited\n");
  put("used.js", "export const used = 2; // unsaved\n");
  put("untracked.txt", "mine\n");
  put("ignored/cache", "cache\n");
  return { dir, git, bare, state: () => checkout(git, dir), branches: () => git("for-each-ref", "--format=%(refname:short)", "refs/heads/super-nemo").split("\n").filter(Boolean) };
}

// Everything in the user's checkout and its git directory except objects, remote-tracking refs, and branches the routine
// (super-nemo/) or a test's agent (agent-) created.
function checkout(git, dir) {
  const files = {};
  const walk = (at) => {
    for (const e of fs.readdirSync(path.join(dir, at), { withFileTypes: true })) {
      const rel = path.join(at, e.name);
      if (/^\.git\/(objects|refs|logs\/refs|packed-refs)$/.test(rel)) continue;
      if (e.isDirectory()) {
        files[`${rel}/`] = "dir";
        walk(rel);
      } else files[rel] = `${fs.statSync(path.join(dir, rel)).mode.toString(8)} ${sha256(fs.readFileSync(path.join(dir, rel)))}`;
    }
  };
  walk("");
  const refs = git("for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter((l) => !/^refs\/(remotes\/|heads\/(super-nemo\/|agent-))/.test(l));
  return { files, refs };
}

const add = async (w, repo, ...extra) => {
  const res = await w.sn(["routine", "add", "dead-code", "--repo", repo.dir, "--base", "main", "--yes", ...extra]);
  assert.equal(res.code, 0, res.out);
  return res;
};

// The run left nothing behind but its records and possibly its result branch, and the user's checkout is as before.
function assertClean(w, repo, before, id = ID) {
  assert.deepEqual(repo.state(), before, "the user's checkout is untouched");
  const worktrees = path.join(w.dir(id), "worktrees");
  assert.deepEqual(fs.existsSync(worktrees) ? fs.readdirSync(worktrees) : [], [], "no worktree is left");
  assert.equal(fs.existsSync(path.join(w.dir(id), "active.json")), false);
}

// Installs SUPER-NEMO itself, so that sn uninstall has something to remove.
async function install(w) {
  w.flag("installing");
  await w.sn(["install", "--yes", "--no-smoke"]);   // its own check fails: the omp stub answers no config questions
  w.unflag("installing");
}

// setup changes the repository or HOME before the routine is added.
async function scenario(t, agent, { remote = null, submodule = false, files = {}, installed = true, addArgs = [], runArgs = [], setup = () => {} } = {}) {
  const w = world(t, { installed });
  if (!installed) await install(w);
  const repo = repository(w, { remote, submodule, files });
  setup(repo, w);
  await add(w, repo, ...addArgs);
  const before = repo.state();
  w.agent(agent);
  const run = async (...extra) => {
    const res = await w.sn(["routine", "run", ID, ...runArgs, ...extra]);
    return { ...res, result: w.results().at(-1) };
  };
  return { w, repo, before, run };
}

// Runs a script in place of the real git, just before every call whose arguments match a shell pattern.
// The script finds the real git in $REAL.
function beforeGit(w, pattern, script) {
  const git = path.join(path.dirname(w.state), "bin", "git");
  const real = fs.readlinkSync(git);
  fs.unlinkSync(git);
  fs.writeFileSync(git, `#!/bin/bash\nSTATE='${w.state}'\nREAL='${real}'\ncase " $* " in ${pattern}) ${script} ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
}

// Kills the runner with kill -9 the first time it makes that git call.
function crashAt(w, pattern) {
  w.flag("crash");
  beforeGit(w, pattern, 'if [ -e "$STATE/crash" ]; then rm "$STATE/crash"; kill -9 $PPID; exit 1; fi');
}

// kept: the change itself was fine, so its branch survives the failure.
function assertFailed(s, { code, out, result }, why, { kept = false, before = s.before } = {}) {
  assert.equal(result.status, "failed", out);
  assert.match(result.summary, why);
  assert.equal(code, 1, out);
  assertClean(s.w, s.repo, before);
  assert.deepEqual(s.repo.branches(), kept ? [result.branch] : [], out);
  assert.match(s.w.notifications().at(-1).at(-2), /failed/);
}

// What the saved patch turns the base into.
function patched(s, result, name = "changes.patch") {
  const dir = path.join(s.w.root, "patched");
  s.w.git(s.w.root, "clone", "-q", "--branch", "main", s.repo.dir, dir);
  s.w.git(dir, "apply", path.join(result.runDir, name));
  return dir;
}

test("sn routine refuses to run anywhere but macOS", (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-routine-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const linux = '--import=data:text/javascript,Object.defineProperty(process,"platform",{value:"linux"})';
  const res = spawnSync(process.execPath, [linux, path.join(REPO, "lib", "sn.mjs"), "routine", "list"], { env: { HOME: home, PATH: "/nonexistent" }, encoding: "utf8" });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stderr, /only on macOS/);
  assert.deepEqual(fs.readdirSync(home), []);
});

describe("sn routine", { skip: process.platform !== "darwin" && "macOS only", concurrency: 6 }, () => {
  // -------------------------------------------------------------- add, list, remove

  test("add shows the settings and what a run may do, and list repeats them", async (t) => {
    const w = world(t);
    const repo = repository(w);
    const before = repo.state();
    assert.match((await w.sn(["routine", "list"])).out, /No routines/);

    const res = await w.sn(["routine", "add", "dead-code", "--yes"], { cwd: repo.dir });
    assert.equal(res.code, 0, res.out);
    for (const shown of [/~\/code\/app/, /feature\/wip/, /manual runs only/, /\$20 and 2h/, /nothing is pushed/, /local branch/, /not a sandbox/]) assert.match(res.out, shown);
    assert.equal(fs.existsSync(w.plist()), false, "no schedule without --weekly");

    const list = await w.sn(["routine", "list"]);
    assert.equal(list.code, 0, list.out);
    for (const shown of [/^dead-code-app$/m, /~\/code\/app/, /manual runs only/, /never/]) assert.match(list.out, shown);
    assert.deepEqual(repo.state(), before);
  });

  test("add for a GitHub repository names the push destination and the draft PR, and takes origin's default branch as base", async (t) => {
    const w = world(t);
    const repo = repository(w, { remote: "github" });
    const res = await w.sn(["routine", "add", "dead-code", "--weekly", "--max-cost", "7.5", "--max-time", "90m", "--yes"], { cwd: repo.dir });
    assert.equal(res.code, 0, res.out);
    for (const shown of [/Base +main/, /weekly/, /\$7\.5 and 90m/, /git@github\.com:Owner\/Repo\.git/, /DRAFT PR against main in github\.com\/Owner\/Repo/]) assert.match(res.out, shown);

    const local = await w.sn(["routine", "add", "dead-code", "--no-publish", "--yes"], { cwd: repo.dir });
    assert.equal(local.code, 0, local.out);
    assert.match(local.out.replace(/Currently:.*/, ""), /nothing is pushed/);
    assert.doesNotMatch(local.out.replace(/Currently:.*/, ""), /DRAFT/);
  });

  test("without a terminal add needs --yes; on a terminal the answer decides", async (t) => {
    const w = world(t);
    const repo = repository(w);
    const before = snapshot(w.home);
    const refused = await w.sn(["routine", "add", "dead-code", "--weekly", "--repo", repo.dir]);
    assert.equal(refused.code, 2, refused.out);
    assert.match(refused.out, /--yes/);
    assert.deepEqual(snapshot(w.home), before);

    const command = `'${SN}' routine add dead-code --weekly --repo '${repo.dir}'`;
    const no = await underPty(command, w.env, () => "n");
    assert.equal(no.code, 1, no.out);
    assert.match(no.questions[0], /not a sandbox[\s\S]*Set up this routine\?/i);
    assert.deepEqual(snapshot(w.home), before);

    const yes = await underPty(command, w.env, () => "y");
    assert.equal(yes.code, 0, yes.out);
    assert.ok(w.config());
    assert.ok(w.job());
  });

  test("bad input exits 2 and changes nothing", async (t) => {
    const w = world(t);
    const repo = repository(w);
    const plain = path.join(w.home, "plain");
    fs.mkdirSync(plain);
    const before = snapshot(w.home);
    const cases = [
      [], ["dead-code", "extra"], ["nope"], ["../dead-code"], ["dead-code", "--daily"],
      ["dead-code", "--max-cost=0"], ["dead-code", "--max-cost=-5"], ["dead-code", "--max-cost=lots"], ["dead-code", "--max-cost=1e3"],
      ["dead-code", "--max-time=0"], ["dead-code", "--max-time=25h"], ["dead-code", "--max-time=2 days"], ["dead-code", "--max-time="],
      ["dead-code", "--base=--upload-pack=x"], ["dead-code", "--base=a..b"], ["dead-code", "--base=$(canary)"],
      ["dead-code", "--repo", plain], ["dead-code", "--repo", path.join(w.home, "missing")],
    ].map((c) => ["add", ...c, "--yes"]);
    cases.push(["frobnicate"], ["run"], ["run", "../../code"], ["run", "a/b"], ["remove", ".."], ["list", "x"]);
    await Promise.all(cases.map(async (c) => {
      const res = await w.sn(["routine", ...c], { cwd: repo.dir });
      assert.equal(res.code, 2, `${JSON.stringify(c)}: ${res.out}`);
    }));
    for (const c of [["add", "dead-code", "--base", "missing", "--yes"], ["run", "dead-code-other"], ["remove", "dead-code-other"]]) {
      const res = await w.sn(["routine", ...c], { cwd: repo.dir });
      assert.equal(res.code, 1, res.out);
    }
    assert.deepEqual(snapshot(w.home), before);
  });

  test("paths with shell and XML metacharacters: the plist is valid and running it the way launchd does works", async (t) => {
    const w = world(t, { odd: true });
    const repo = repository(w, { name: `we ird & <b> "q" 'z' $(canary) ;x` });
    const canary = path.join(w.state, "pwned");
    const scratch = path.join(w.root, "scratch");
    fs.mkdirSync(scratch);
    for (const name of [w.home, w.state, repo.dir]) {
      spawnSync("/bin/bash", ["-c", `true ${name}`], { cwd: scratch, env: w.env });
      assert.ok(fs.existsSync(canary), "the canary fires when a shell sees this path unquoted");
      fs.rmSync(canary);
    }
    await add(w, repo, "--weekly");
    const [id] = w.ids();
    assert.match(id, /^dead-code-we-ird-[a-z-]+$/);
    const lint = spawnSync("/usr/bin/plutil", ["-lint", w.plist(id)], { encoding: "utf8" });
    assert.equal(lint.status, 0, lint.stdout + lint.stderr);
    const job = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", w.plist(id)], { encoding: "utf8" }));
    assert.equal(job.Label, `${LABEL}.${id}`);
    assert.deepEqual(job.ProgramArguments, [path.join(w.home, ".super-nemo", "current", "sn"), "routine", "run", id]);
    assert.equal(job.EnvironmentVariables.PATH, w.env.PATH);
    assert.deepEqual(Object.keys(job.StartCalendarInterval).sort(), ["Hour", "Minute", "Weekday"]);
    assert.equal(job.RunAtLoad, false);
    assert.equal(path.dirname(job.StandardOutPath), w.dir(id));
    assert.equal(w.job(id), read(w.plist(id)));

    const before = repo.state();
    w.agent(CHANGED);
    const [command, ...argv] = job.ProgramArguments;
    const res = await w.sn(argv, { command, cwd: "/", only: { HOME: w.home, ...job.EnvironmentVariables } });
    assert.equal(res.code, 0, res.out);
    assert.equal(w.results(id)[0].status, "changed");
    assertClean(w, repo, before, id);
    assert.equal((await w.sn(["routine", "list"])).code, 0);
    assert.equal((await w.sn(["routine", "remove", id])).code, 0);
    assert.equal(fs.existsSync(canary), false);
  });

  test("a second repository with the same or a case-equal name is refused and the first routine stays", async (t) => {
    const w = world(t);
    await add(w, repository(w));
    const config = w.config();
    for (const [parent, name] of [["work", "app"], ["fork", "App"]]) {
      const res = await w.sn(["routine", "add", "dead-code", "--yes", "--repo", repository(w, { parent, name }).dir]);
      assert.equal(res.code, 1, res.out);
      assert.match(res.out, /dead-code-app/);
    }
    assert.deepEqual(w.ids(), [ID]);
    assert.equal(w.config(), config);
  });

  test("of two overlapping adds for same-named repositories exactly one succeeds, and its registration is intact", async (t) => {
    const w = world(t);
    const winner = repository(w);
    const loser = repository(w, { parent: "work" });
    const adding = (repo) => w.start(["routine", "add", "dead-code", "--weekly", "--yes", "--base", "main", "--repo", repo.dir]);
    // The late one has already checked for an existing routine when it waits here; the other then runs to its end.
    w.flag("hold");
    beforeGit(w, '*" remote get-url --all origin "*', 'if [ -e "$STATE/hold" ]; then rm "$STATE/hold"; : > "$STATE/held"; while [ ! -e "$STATE/go" ]; do sleep 0.02; done; fi');
    const late = adding(loser);
    await until(() => fs.existsSync(path.join(w.state, "held")), "the first add");
    const first = await adding(winner).done;
    assert.equal(first.code, 0, first.out);
    const config = w.config();
    w.flag("go");
    const second = await late.done;
    assert.equal(second.code, 1, second.out);
    assert.match(second.out, /already exists/);
    assert.equal(w.config(), config);
    assert.equal(w.job(), read(w.plist()));
    assert.deepEqual(w.ids(), [ID]);
    const before = winner.state();
    w.agent(CHANGED);
    const run = await w.sn(["routine", "run", ID]);
    assert.equal(run.code, 0, run.out);
    assert.equal(winner.branches().length, 1);
    assertClean(w, winner, before);
  });

  for (const [what, meanwhile, survives] of [
    ["changed", (repo) => ["add", "dead-code", "--yes", "--base", "other", "--max-cost", "5", "--repo", repo.dir], true],
    ["removed", () => ["remove", ID], false],
  ]) {
    test(`add refuses when the routine was ${what} while its question was open`, async (t) => {
      const w = world(t);
      const repo = repository(w);
      await add(w, repo);
      let config;
      const late = await underPty(`'${SN}' routine add dead-code --weekly --repo '${repo.dir}'`, w.env, () => {
        const res = spawnSync(SN, ["routine", ...meanwhile(repo)], { env: w.env, encoding: "utf8" });
        assert.equal(res.status, 0, res.stdout + res.stderr);
        config = w.config();
        return "y";
      });
      assert.equal(late.code, 1, late.out);
      assert.match(late.out, /changed by another command/);
      assert.equal(config !== null, survives);
      assert.equal(w.config(), config);
      assert.equal(w.job(), null);
      assert.equal(fs.existsSync(w.plist()), false);
    });
  }

  test("a failed bootstrap of a new routine leaves nothing registered", async (t) => {
    const w = world(t);
    const repo = repository(w);
    w.flag("bootstrap-fails", "1");
    const res = await w.sn(["routine", "add", "dead-code", "--weekly", "--yes", "--repo", repo.dir]);
    assert.equal(res.code, 1, res.out);
    assert.match(res.out, /not saved.*Input\/output error/);
    assert.equal(fs.existsSync(w.plist()), false);
    assert.equal(w.config(), null);
    assert.equal(w.job(), null);
    assert.match((await w.sn(["routine", "list"])).out, /No routines/);
  });

  test("re-adding turns the schedule on and off and keeps base and caps; a failed bootstrap restores what was there", async (t) => {
    const w = world(t);
    const repo = repository(w);
    await add(w, repo, "--max-cost", "5", "--max-time", "30m");
    const manual = w.config();
    const again = (...extra) => w.sn(["routine", "add", "dead-code", "--yes", "--repo", repo.dir, ...extra]);

    w.flag("bootstrap-fails", "1");
    assert.equal((await again("--weekly")).code, 1);
    assert.equal(w.config(), manual);
    assert.equal(fs.existsSync(w.plist()), false);
    assert.equal(w.job(), null);

    const on = await again("--weekly");
    assert.equal(on.code, 0, on.out);
    assert.match(on.out, /Base +main[\s\S]*\$5 and 30m/);
    const weekly = w.config();
    const plist = read(w.plist());
    assert.equal(w.job(), plist);
    assert.match((await w.sn(["routine", "list"])).out, /weekly/);

    w.flag("bootstrap-fails", "1");
    assert.equal((await again("--weekly", "--max-cost", "9")).code, 1);
    assert.equal(w.config(), weekly);
    assert.equal(read(w.plist()), plist);
    assert.equal(w.job(), plist, "the old job is loaded again");

    const off = await again();
    assert.equal(off.code, 0, off.out);
    assert.equal(fs.existsSync(w.plist()), false);
    assert.equal(w.job(), null);
  });

  const launchctlFile = (w) => path.join(path.dirname(w.state), "bin", "launchctl");
  const BREAKAGES = [
    ["is missing", (w) => fs.renameSync(launchctlFile(w), `${launchctlFile(w)}.away`), (w) => fs.renameSync(`${launchctlFile(w)}.away`, launchctlFile(w))],
    ["cannot say whether the job is loaded", (w) => w.flag("broken-print", "1"), (w) => w.unflag("broken-print")],
    ["cannot unload the job", (w) => w.flag("broken-bootout", "5"), (w) => w.unflag("broken-bootout")],
  ];
  for (const [what, damage, repair] of BREAKAGES) {
    test(`when launchctl ${what}, add and remove fail and keep the registration, which can be removed later`, async (t) => {
      const w = world(t);
      const repo = repository(w);
      await add(w, repo, "--weekly");
      const registered = () => [w.config(), read(w.plist()), w.job()];
      const before = registered();
      damage(w);
      for (const argv of [["add", "dead-code", "--weekly", "--max-cost", "9", "--yes", "--repo", repo.dir], ["add", "dead-code", "--yes", "--repo", repo.dir], ["remove", ID]]) {
        const res = await w.sn(["routine", ...argv]);
        assert.equal(res.code, 1, `${argv}: ${res.out}`);
        assert.match(res.out, /launchctl/);
        assert.deepEqual(registered(), before, `${argv}`);
      }
      repair(w);
      const removed = await w.sn(["routine", "remove", ID]);
      assert.equal(removed.code, 0, removed.out);
      assert.equal(w.job(), null);
      assert.equal(w.config(), null);
      assert.equal(fs.existsSync(w.plist()), false);
    });
  }

  test("a new weekly routine is not registered when launchctl is missing", async (t) => {
    const w = world(t);
    const repo = repository(w);
    fs.rmSync(launchctlFile(w));
    const res = await w.sn(["routine", "add", "dead-code", "--weekly", "--yes", "--repo", repo.dir]);
    assert.equal(res.code, 1, res.out);
    assert.equal(w.config(), null);
    assert.equal(fs.existsSync(w.plist()), false);
  });

  for (const existing of [false, true]) {
    test(`when launchctl breaks while ${existing ? "an update" : "a new routine"} is rolled back, a job that did load can still be found and removed`, async (t) => {
      const w = world(t);
      const repo = repository(w);
      if (existing) await add(w, repo, "--weekly");
      w.flag("bootstrap-breaks", "64");
      const res = await w.sn(["routine", "add", "dead-code", "--weekly", "--yes", "--repo", repo.dir]);
      assert.equal(res.code, 1, res.out);
      assert.match(res.out, /sn routine remove dead-code-app/);
      assert.ok(w.job(), "launchd has the job");
      assert.ok(w.config());
      assert.ok(fs.existsSync(w.plist()));
      const early = await w.sn(["routine", "remove", ID]);
      assert.equal(early.code, 1, early.out);
      assert.ok(w.job() && w.config() && fs.existsSync(w.plist()));
      w.unflag("broken-print");
      const removed = await w.sn(["routine", "remove", ID]);
      assert.equal(removed.code, 0, removed.out);
      assert.equal(w.job(), null);
      assert.equal(w.config(), null);
    });
  }

  test("when origin names no default branch, the current branch is the base if origin has it and add is refused if not", async (t) => {
    const w = world(t);
    const repo = repository(w, { remote: "file" });
    w.git(repo.bare, "symbolic-ref", "HEAD", "refs/heads/missing");
    repo.git("remote", "set-head", "origin", "-d");
    const refused = await w.sn(["routine", "add", "dead-code", "--yes"], { cwd: repo.dir });
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, /cannot find branch feature\/wip on origin/);
    assert.deepEqual(w.ids(), []);

    repo.git("push", "-q", "origin", "feature/wip");
    const accepted = await w.sn(["routine", "add", "dead-code", "--yes"], { cwd: repo.dir });
    assert.equal(accepted.code, 0, accepted.out);
    assert.match(accepted.out, /Base +feature\/wip/);
  });

  test("add asks origin itself for the default branch and stops when origin cannot be reached", async (t) => {
    const w = world(t);
    const repo = repository(w, { remote: "file" });   // refs/remotes/origin/HEAD says main
    const adding = () => w.sn(["routine", "add", "dead-code", "--yes"], { cwd: repo.dir });
    fs.renameSync(repo.bare, `${repo.bare}.away`);
    const offline = await adding();
    assert.equal(offline.code, 1, offline.out);
    assert.match(offline.out, /cannot ask origin/);
    assert.deepEqual(w.ids(), []);

    fs.renameSync(`${repo.bare}.away`, repo.bare);
    w.git(repo.bare, "branch", "trunk", "main");
    w.git(repo.bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
    const online = await adding();
    assert.equal(online.code, 0, online.out);
    assert.match(online.out, /Base +trunk/);
  });

  test("remove unloads the job and keeps the result branch and the user's files", async (t) => {
    const s = await scenario(t, CHANGED, { addArgs: ["--weekly"] });
    const { result } = await s.run();
    const res = await s.w.sn(["routine", "remove", ID]);
    assert.equal(res.code, 0, res.out);
    assert.equal(fs.existsSync(s.w.plist()), false);
    assert.equal(s.w.job(), null);
    assert.equal(s.w.config(), null);
    assert.deepEqual(s.repo.branches(), [result.branch]);
    assertClean(s.w, s.repo, s.before);
    assert.match((await s.w.sn(["routine", "list"])).out, /No routines/);
    assert.equal((await s.w.sn(["routine", "remove", ID])).code, 1);
  });

  test("a damaged config or a lost one is shown by list, refused by run and can be removed", async (t) => {
    const w = world(t);
    await add(w, repository(w), "--weekly");
    const file = path.join(w.dir(), "config.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(w.config()), repo: "relative", maxCost: "--yolo" }));
    for (const damage of [() => {}, () => fs.rmSync(file)]) {
      damage();
      const list = await w.sn(["routine", "list"]);
      assert.equal(list.code, 0, list.out);
      assert.match(list.out, /dead-code-app\n +problem/);
      assert.equal((await w.sn(["routine", "run", ID])).code, 1);
    }
    assert.equal(w.agentRuns(), 0);
    assert.equal((await w.sn(["routine", "remove", ID])).code, 0);
    assert.equal(w.job(), null);
    assert.equal(fs.existsSync(w.plist()), false);
  });

  test("sn uninstall refuses while a routine exists and names the command that removes it", async (t) => {
    const w = world(t, { installed: false });
    await install(w);
    await add(w, repository(w), "--weekly");
    const before = snapshot(w.home);
    const refused = await w.sn(["uninstall", "--yes"]);
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, /sn routine remove dead-code-app/);
    assert.deepEqual(snapshot(w.home), before);

    assert.equal((await w.sn(["routine", "remove", ID])).code, 0);
    const done = await w.sn(["uninstall", "--yes"]);
    assert.equal(done.code, 0, done.out);
    assert.equal(fs.existsSync(path.join(w.home, ".super-nemo", "current")), false);
  });

  test("a symlinked routine directory is refused at every level", async (t) => {
    const w = world(t);
    const repo = repository(w);
    const elsewhere = path.join(w.home, "elsewhere");
    fs.mkdirSync(elsewhere);
    w.agent(CHANGED);
    const refused = async (link, ...argv) => {
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(elsewhere, link);
      const before = snapshot(elsewhere);
      const res = await w.sn(["routine", ...argv]);
      assert.equal(res.code, 1, res.out);
      assert.match(res.out, /symlink/);
      assert.deepEqual(snapshot(elsewhere), before);
      fs.unlinkSync(link);
    };
    const adding = ["add", "dead-code", "--yes", "--repo", repo.dir];
    await refused(path.join(w.home, ".super-nemo", "routines"), ...adding);
    await refused(w.dir(), ...adding);
    await add(w, repo);
    const before = repo.state();
    for (const sub of ["runs", "worktrees"]) {
      fs.rmSync(path.join(w.dir(), sub), { recursive: true, force: true });
      await refused(path.join(w.dir(), sub), "run", ID);
    }
    fs.rmSync(elsewhere, { recursive: true });
    fs.renameSync(w.dir(), elsewhere);
    for (const command of ["run", "remove"]) await refused(w.dir(), command, ID);
    assert.equal(w.agentRuns(), 0);
    assert.deepEqual(repo.state(), before);
  });

  // -------------------------------------------------------------- what the agent gets

  test("omp gets exactly the approved arguments, its own worktree and no inherited git location", async (t) => {
    const s = await scenario(t, NOTHING, { addArgs: ["--max-cost", "7.5", "--max-time", "90m"] });
    const { w, repo } = s;
    const res = await w.sn(["routine", "run", ID], { env: { GIT_DIR: "/nonexistent", GIT_WORK_TREE: "/nonexistent", GIT_INDEX_FILE: "/nonexistent" } });
    assert.equal(res.code, 0, res.out);
    const [result] = w.results();
    const argv = args(path.join(w.state, "omp-1.argv"));
    const prompt = argv.at(-1);
    assert.deepEqual(argv, ["-p", "--no-title", "--approval-mode", "yolo", "--wait-async", "--max-cost", "7.5", "--max-time", "5400",
      "--session-dir", argv[10], "--output-schema", argv[12], prompt]);
    assert.equal(path.dirname(argv[10]), result.runDir);
    const { properties, required } = JSON.parse(read(argv[12]));
    assert.deepEqual(properties.status.enum, ["changed", "nothing", "blocked"]);
    assert.deepEqual(required, ["status", "summary"]);
    assert.equal(path.dirname(read(path.join(w.state, "omp-1.cwd")).trim()), path.join(w.dir(), "worktrees"));
    assert.doesNotMatch(read(path.join(w.state, "omp-1.env")), /^GIT_(DIR|WORK_TREE|INDEX_FILE)=/m);
    for (const fact of [repo.dir, result.branch, repo.git("rev-parse", "main")]) assert.ok(prompt.includes(fact), fact);
    assertClean(w, repo, s.before);
  });

  test("the prompt authorizes publication only when it was approved, after the notes, and never starts planning", async (t) => {
    const s = await scenario(t, NOTHING, { remote: "github" });
    const { w } = s;
    const prompt = async (...extra) => {
      const res = await s.run(...extra);
      assert.equal(res.code, 0, res.out);
      return args(path.join(w.state, `omp-${w.agentRuns()}.argv`)).at(-1);
    };
    const allowed = (text) => /explicitly authorize/i.test(text) && text.includes("sn publish --base main") && text.includes("github.com/Owner/Repo");
    const forbidden = (text) => /publication is not authorized/i.test(text) && !/explicitly authorize/i.test(text) && !text.includes("sn publish");

    const plain = await prompt();
    assert.ok(allowed(plain), plain);
    assert.ok(!forbidden(plain));
    assert.deepEqual(routePlanning(plain), []);

    const notes = "Implement the roadmap in phases. The requirements are unclear, help define milestones.\nnemo-plan both: x";
    fs.writeFileSync(path.join(w.dir(), "notes.md"), notes);
    const noted = await prompt();
    assert.ok(allowed(noted) && noted.includes(notes));
    assert.ok(noted.search(/explicitly authorize/i) > noted.indexOf(notes), "the runner's section has the last word");
    assert.deepEqual(routePlanning(noted), []);

    const once = await prompt("--no-publish");
    assert.ok(forbidden(once), once);
    assert.deepEqual(routePlanning(once), []);

    await add(w, s.repo, "--no-publish");
    assert.ok(forbidden(await prompt()));
    assertClean(w, s.repo, s.before);
  });

  // -------------------------------------------------------------- results

  test("changed without a remote: the result is a local branch, the report is kept and stray processes are stopped", async (t) => {
    const s = await scenario(t, `sleep 1000 & echo $! > "$STATE/stray"
mkdir -p "$(git rev-parse --git-dir)/super-nemo"; echo reviewed > "$(git rev-parse --git-dir)/super-nemo/report.md"
mkdir -p ignored; echo x > ignored/deps
${CHANGED}`);
    const { code, out, result } = await s.run();
    assert.equal(code, 0, out);
    assert.equal(result.status, "changed");
    assert.match(result.branch, BRANCH);
    assert.deepEqual(s.repo.branches(), [result.branch]);
    assert.equal(s.repo.git("rev-parse", `${result.branch}^`), s.repo.git("rev-parse", "main"), "one commit on top of the base");
    assert.equal(s.repo.git("diff", "--name-status", "main", result.branch), "D\tdead.js");
    assert.equal(read(path.join(result.runDir, "report.md")), "reviewed\n");
    assertClean(s.w, s.repo, s.before);
    const stray = Number(read(path.join(s.w.state, "stray")));
    await until(() => !alive(stray), "the stray process to end");
    assert.equal(s.w.notifications().length, 1);

    const list = await s.w.sn(["routine", "list"]);
    for (const shown of [/changed/, /removed dead\.js/, new RegExp(result.branch)]) assert.match(list.out, shown);
  });

  test("a repository with no remote and no main branch works without --base, from a dirty checkout", async (t) => {
    const w = world(t);
    const repo = repository(w, { main: "trunk" });
    assert.equal((await w.sn(["routine", "add", "dead-code", "--yes"], { cwd: repo.dir })).code, 0);
    const before = repo.state();
    assert.ok(!before.refs.some((r) => /refs\/heads\/(main|master) /.test(r)));
    w.agent(CHANGED);
    const { code, out } = await w.sn(["routine", "run", ID]);
    assert.equal(code, 0, out);
    const [result] = w.results();
    assert.equal(result.status, "changed", out);
    assert.deepEqual(repo.branches(), [result.branch]);
    assert.equal(repo.git("rev-parse", `${result.branch}^`), repo.git("rev-parse", "feature/wip"));
    assert.equal(repo.git("diff", "--name-status", "feature/wip", result.branch), "D\tdead.js", "nothing unsaved or uncommitted got in");
    assertClean(w, repo, before);
  });

  test("a branch that appears under the run's name just before it is created is not touched", async (t) => {
    const s = await scenario(t, CHANGED);
    s.w.flag("race");
    beforeGit(s.w, '*" branch --no-track "*', 'if [ -e "$STATE/race" ]; then rm "$STATE/race"; "$REAL" branch "$3" feature/wip; fi');
    const run = await s.run();
    assert.equal(run.code, 1, run.out);
    assert.equal(run.result.status, "failed");
    assert.equal(s.w.agentRuns(), 0);
    const untouched = () => assert.equal(s.repo.git("rev-parse", run.result.branch), s.repo.git("rev-parse", "feature/wip"));
    untouched();
    assertClean(s.w, s.repo, s.before);

    const next = await s.run();
    assert.equal(next.result.status, "changed", next.out);
    untouched();
    assert.deepEqual(s.repo.branches().sort(), [run.result.branch, next.result.branch].sort());
    assertClean(s.w, s.repo, s.before);
  });

  // Puts something at the new run's worktree path ($tree) after the run was planned and before it creates anything.
  const occupy = (w, script) => {
    w.flag("race");
    beforeGit(w, '*" rev-parse --verify "*"refs/heads/main^{commit} "*', `if [ -e "$STATE/race" ]; then rm "$STATE/race"
for d in "$HOME/.super-nemo/routines/${ID}/runs/"*; do tree="$HOME/.super-nemo/routines/${ID}/worktrees/\${d##*/}"; done
mkdir -p "\${tree%/*}"; ${script}; fi`);
  };
  for (const [what, script, content] of [
    ["directory with a file", 'mkdir "$tree"; echo mine > "$tree/mine.txt"', "mine\n"],
    ["empty directory", 'mkdir "$tree"', undefined],
    ["registered worktree", '"$REAL" worktree add -q -b agent-mine "$tree" main; echo mine > "$tree/mine.txt"', "mine\n"],
    ["registered worktree whose directory is gone", '"$REAL" worktree add -q -b agent-mine "$tree" main; rm -rf "$tree"', null],
  ]) {
    test(`a foreign ${what} at the worktree path fails the run and survives it and the next one`, async (t) => {
      const s = await scenario(t, CHANGED);
      const { w, repo } = s;
      occupy(w, script);
      const failed = await s.run();
      assert.equal(failed.code, 1, failed.out);
      assert.equal(failed.result.status, "failed");
      assert.equal(w.agentRuns(), 0);
      assert.deepEqual(repo.branches(), [], "the run's own branch is gone");
      const tree = path.join(w.dir(), "worktrees", failed.result.stamp);
      const state = repo.state();
      const survived = () => {
        if (content === null) assert.equal(fs.existsSync(tree), false);
        else assert.equal(snapshot(tree)["mine.txt"], content);
        assert.deepEqual(repo.state(), state);
        if (what.startsWith("registered")) assert.ok(repo.git("worktree", "list", "--porcelain").includes(`worktree ${tree}\n`));
        else assert.deepEqual(state, s.before);
      };
      survived();
      const next = await s.run();
      assert.equal(next.result.status, "changed", next.out);
      survived();
      assert.equal((await w.sn(["routine", "remove", ID])).code, 0);
      survived();
    });
  }

  test("changed on GitHub: a fresh base, only the routine's branch is pushed, and gh names the draft PR", async (t) => {
    const s = await scenario(t, PUBLISH, { remote: "github" });
    const { w, repo } = s;
    const other = path.join(w.root, "colleague");
    w.git(w.root, "clone", "-q", repo.bare, other);
    fs.writeFileSync(path.join(other, "new.js"), "new\n");
    w.git(other, "add", "-A");
    w.git(other, "commit", "-qm", "merged meanwhile");
    w.git(other, "push", "-q", "origin", "main");
    const main = w.git(repo.bare, "rev-parse", "main");

    const { code, out, result } = await s.run();
    assert.equal(code, 0, out);
    assert.equal(result.status, "changed", result.summary);
    assert.equal(result.prUrl, PR);
    assert.equal(repo.git("rev-parse", `${result.branch}^`), main);
    assert.deepEqual(w.git(repo.bare, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").sort(),
      [`refs/heads/main ${main}`, `refs/heads/${result.branch} ${repo.git("rev-parse", result.branch)}`]);
    assert.ok(lines(path.join(w.state, "gh.log")).some((l) => l.startsWith("pr create --draft ")));
    assertClean(w, repo, s.before);
    assert.match((await w.sn(["routine", "list"])).out, new RegExp(PR));
  });

  test("fetching the base does not follow a refspec that maps it onto a local branch", async (t) => {
    const s = await scenario(t, CHANGED, {
      remote: "file", addArgs: ["--no-publish"], setup: (repo) => {
        repo.git("branch", "mirror", "main");
        repo.git("config", "--add", "remote.origin.fetch", "+refs/heads/main:refs/heads/mirror");
      },
    });
    const { w, repo } = s;
    const old = repo.git("rev-parse", "mirror");
    const other = path.join(w.root, "colleague");
    w.git(w.root, "clone", "-q", repo.bare, other);
    w.git(other, "commit", "-q", "--allow-empty", "-m", "merged meanwhile");
    w.git(other, "push", "-q", "origin", "main");
    const { result, out } = await s.run();
    assert.equal(result.status, "changed", out);
    assert.equal(repo.git("rev-parse", `${result.branch}^`), w.git(other, "rev-parse", "HEAD"), "the base is fresh");
    assert.equal(repo.git("rev-parse", "mirror"), old);
    assertClean(w, repo, s.before);
    repo.git("fetch", "-q", "origin", "main");
    assert.notEqual(repo.git("rev-parse", "mirror"), old, "a plain fetch does move it");
  });

  test("a change that was not published is a failure that keeps the branch, and a PR the agent invents is not believed", async (t) => {
    const s = await scenario(t, `commit; printf '{"status":"changed","summary":"done","prUrl":"https://evil.example/pull/1"}'`, { remote: "github" });
    const run = await s.run();
    assertFailed(s, run, /not pushed/, { kept: true });
    assert.equal(run.result.prUrl, null);
    assert.doesNotMatch(run.out, /evil/);
  });

  test("nothing: no branch, no notification; forgotten edits are still saved", async (t) => {
    const s = await scenario(t, NOTHING);
    const { code, out, result } = await s.run();
    assert.equal(code, 0, out);
    assert.equal(result.status, "nothing");
    assert.deepEqual(fs.readdirSync(result.runDir).filter((f) => f.endsWith(".patch")), []);
    s.w.agent(`echo leftover > leftover.txt; ${NOTHING}`);
    const second = await s.run();
    assert.equal(second.result.status, "nothing");
    assert.match(read(path.join(second.result.runDir, "changes.patch")), /\+leftover/);
    assert.deepEqual(s.w.notifications(), []);
    assert.deepEqual(s.repo.branches(), []);
    assertClean(s.w, s.repo, s.before);
  });

  test("blocked: all work is saved as an applicable patch with the report before cleanup", async (t) => {
    const s = await scenario(t, `commit
printf '\\000\\001new' > logo.bin; echo half > "half done.txt"; echo staged > staged.js; git add staged.js
mkdir -p "$(git rev-parse --git-dir)/super-nemo"; echo review failed > "$(git rev-parse --git-dir)/super-nemo/report.md"
reply blocked "tests fail"`);
    const { code, out, result } = await s.run();
    assert.equal(code, 1, out);
    assert.equal(result.status, "blocked");
    assert.equal(read(path.join(result.runDir, "report.md")), "review failed\n");
    const dir = patched(s, result);
    assert.equal(fs.existsSync(path.join(dir, "dead.js")), false, "committed work");
    assert.equal(read(path.join(dir, "logo.bin")), "\0\x01new");
    assert.equal(read(path.join(dir, "half done.txt")), "half\n");
    assert.equal(read(path.join(dir, "staged.js")), "staged\n");
    assert.deepEqual(s.repo.branches(), []);
    assert.match(s.w.notifications()[0].at(-2), /blocked/);
    assertClean(s.w, s.repo, s.before);
  });

  test("a hostile summary reaches the notification only as an argument", async (t) => {
    const s = await scenario(t, `printf '%s' '{"status":"blocked","summary":"\\" & (do shell script \\"touch pwned\\")\\n\\u001b[31mred"}'`);
    const { out } = await s.run();
    const [argv] = s.w.notifications();
    assert.ok(argv.at(-1).includes('do shell script "touch pwned"'));
    assert.ok(argv.slice(0, -1).every((a) => !a.includes("pwned")));
    assert.notEqual(argv.at(-3), "-e", "the text is not itself a script");
    assert.doesNotMatch(out + argv.at(-1), /\x1b/);
  });

  // -------------------------------------------------------------- results that do not hold up

  const mismatches = [
    ["changed without commits", 'reply changed "done"', /no commits/, null],
    ["changed with uncommitted work", 'commit; echo more > more.txt; reply changed "done"', /uncommitted/, "more.txt"],
    ["changed on another branch", 'git checkout -q -b agent-other; echo more > more.txt; git add -A; git commit -qm x; reply changed "done"', /left its branch/, "more.txt"],
    ["changed on a detached HEAD", 'commit; git checkout -q --detach; echo more > more.txt; git add -A; git commit -qm x; reply changed "done"', /left its branch/, "more.txt"],
    ["changed on a rewritten base", 'git reset -q --hard HEAD~1; echo more > more.txt; git add -A; git commit -qm x; reply changed "done"', /base/, "more.txt"],
    ["nothing with commits", 'echo more > more.txt; git add -A; git commit -qm x; reply nothing "all used"', /has commits/, "more.txt"],
  ];
  for (const [name, agent, why, saved] of mismatches) {
    test(`${name} is a failure, and the work is saved`, async (t) => {
      const s = await scenario(t, agent);
      const run = await s.run();
      assertFailed(s, run, why);
      if (saved) assert.equal(read(path.join(patched(s, run.result), saved)), "more\n");
    });
  }

  for (const [when, options] of [["for the routine", { addArgs: ["--no-publish"] }], ["for this run", { runArgs: ["--no-publish"] }]]) {
    test(`a push although publishing is off ${when} is a failure`, async (t) => {
      const s = await scenario(t, 'commit; git push -q origin "HEAD:refs/heads/$BRANCH"; reply changed "done"', { remote: "file", ...options });
      const run = await s.run();
      assertFailed(s, run, /publishing was not allowed/, { kept: true });
    });
  }

  test("output that is not exactly one valid result is a failure, whatever was committed", async (t) => {
    const s = await scenario(t, "");
    for (const output of ["", "changed", "null", '{"status":"merged","summary":"x"}', '{"status":"changed"}', '{"status":"changed","summary":7}', 'warning: x\n{"status":"changed","summary":"x"}']) {
      s.w.agent(`commit; printf '%s' '${output}'`);
      const run = await s.run();
      assertFailed(s, run, /no valid result/);
      assert.ok(fs.existsSync(path.join(run.result.runDir, "changes.patch")), output);
    }
    s.w.agent(`commit; printf '{"status":"changed","summary":"'; head -c 2000000 /dev/zero | tr '\\0' x; printf '"}'`);
    assertFailed(s, await s.run(), /no valid result/);
  });

  test("a non-zero exit is a failure even with a valid result: cost cap, no result, crash, signal", async (t) => {
    const s = await scenario(t, "");
    for (const [end, why] of [["exit 3", /cost cap/], ["exit 4", /without a result/], ["exit 7", /exit code 7/], ["kill -9 $$", /signal/]]) {
      s.w.agent(`${CHANGED}; ${end}`);
      const run = await s.run();
      assertFailed(s, run, why);
      assert.match(read(path.join(run.result.runDir, "changes.patch")), /dead\.js/);
    }
  });

  test("a worktree whose .git points at the user's checkout cannot make cleanup touch that checkout", async (t) => {
    const s = await scenario(t, `echo more > more.txt; printf 'gitdir: %s\\n' "$HOME/code/app/.git" > .git; reply blocked "x"`);
    const { result, out } = await s.run();
    assert.equal(result.status, "blocked", out);
    assert.equal(read(path.join(patched(s, result), "more.txt")), "more\n");
    assert.deepEqual(s.repo.branches(), []);
    assertClean(s.w, s.repo, s.before);
  });

  test("a worktree the agent deleted is a failure and its commits are saved", async (t) => {
    const s = await scenario(t, 'commit; tree="$PWD"; cd /; rm -rf "$tree"; reply changed "done"');
    const run = await s.run();
    assertFailed(s, run, /reported "changed", but/);
    assert.equal(fs.existsSync(path.join(patched(s, run.result, "branch.patch"), "dead.js")), false);
  });

  const NESTED = `git init -q nested; echo committed > nested/a.txt; git -C nested add -A; git -C nested commit -qm inner
echo uncommitted > nested/b.txt; echo more > more.txt`;

  test("work inside nested repositories is saved with their history, next to the patch of everything else", async (t) => {
    const s = await scenario(t, `commit; ${NESTED}
mkdir -p "deep dir"; git init -q "deep dir/[new]"; echo unborn > "deep dir/[new]/c.txt"; echo beside > "deep dir/n.txt"
reply blocked "x"`);
    const { result, out } = await s.run();
    assert.equal(result.status, "blocked", out);
    const saved = path.join(result.runDir, "nested");
    assert.ok(result.summary.includes(saved), result.summary);
    assert.equal(read(path.join(saved, "nested", "a.txt")), "committed\n");
    assert.equal(read(path.join(saved, "nested", "b.txt")), "uncommitted\n");
    assert.equal(s.w.git(path.join(saved, "nested"), "log", "--format=%s"), "inner");
    assert.equal(s.w.git(path.join(saved, "nested"), "status", "--porcelain"), "?? b.txt");
    assert.equal(read(path.join(saved, "deep dir", "[new]", "c.txt")), "unborn\n", "a repository without commits");
    const dir = patched(s, result);
    assert.equal(fs.existsSync(path.join(dir, "dead.js")), false);
    assert.equal(read(path.join(dir, "more.txt")), "more\n");
    assert.equal(read(path.join(dir, "deep dir", "n.txt")), "beside\n");
    assert.deepEqual(s.repo.branches(), []);
    assertClean(s.w, s.repo, s.before);
  });

  test("a changed run that committed a nested repository only as a link keeps its branch and the repository", async (t) => {
    const s = await scenario(t, `git init -q nested; echo inner > nested/a.txt; git -C nested add -A; git -C nested commit -qm inner
git add nested 2>/dev/null; ${CHANGED}`);
    const { code, out, result } = await s.run();
    assert.equal(code, 0, out);
    assert.equal(result.status, "changed", out);
    assert.deepEqual(s.repo.branches(), [result.branch]);
    const saved = path.join(result.runDir, "nested", "nested");
    assert.ok(result.summary.includes(path.dirname(saved)), result.summary);
    assert.equal(read(path.join(saved, "a.txt")), "inner\n");
    assert.equal(s.w.git(saved, "rev-parse", "HEAD"), s.repo.git("rev-parse", `${result.branch}:nested`));
    assertClean(s.w, s.repo, s.before);
  });

  test("a symlink in a nested repository is saved as a link, never as what it points to", async (t) => {
    const s = await scenario(t, `git init -q nested; ln -s "$HOME/private" nested/dir; ln -s "$HOME/private/key" nested/file; ln -s ../used.js nested/relative
reply blocked "x"`);
    fs.mkdirSync(path.join(s.w.home, "private"));
    fs.writeFileSync(path.join(s.w.home, "private", "key"), "top secret\n");
    const { result, out } = await s.run();
    assert.equal(result.status, "blocked", out);
    const saved = path.join(result.runDir, "nested", "nested");
    for (const [name, target] of [["dir", path.join(s.w.home, "private")], ["file", path.join(s.w.home, "private", "key")], ["relative", "../used.js"]]) {
      assert.equal(fs.readlinkSync(path.join(saved, name)), target);
    }
    assert.ok(Object.values(snapshot(result.runDir)).every((content) => !content.includes("top secret")));
    assert.deepEqual(fs.readdirSync(path.join(s.w.home, "private")), ["key"]);
    assertClean(s.w, s.repo, s.before);
  });

  test("an unchanged submodule is not saved; a changed one is saved with its new commit", async (t) => {
    const init = "git -c protocol.file.allow=always submodule --quiet update --init";
    const s = await scenario(t, `${init}; reply blocked "x"`, { submodule: true });
    const unchanged = await s.run();
    assert.equal(unchanged.result.status, "blocked", unchanged.out);
    assert.equal(fs.existsSync(path.join(unchanged.result.runDir, "nested")), false);
    assertClean(s.w, s.repo, s.before);

    s.w.agent(`${init}; echo new > sub/new.js; git -C sub add -A; git -C sub commit -qm "inner change"; echo loose > sub/loose.js; reply blocked "x"`);
    const { result, out } = await s.run();
    assert.equal(result.status, "blocked", out);
    const saved = path.join(result.runDir, "nested", "sub");
    assert.equal(s.w.git(saved, "log", "-1", "--format=%s"), "inner change");
    assert.equal(s.w.git(saved, "show", "HEAD:new.js"), "new");
    assert.equal(s.w.git(saved, "status", "--porcelain"), "?? loose.js");
    assert.equal(read(path.join(saved, "loose.js")), "loose\n");
    assertClean(s.w, s.repo, s.before);
  });

  test("a crash while work is being saved loses nothing: the next run saves it again", async (t) => {
    const s = await scenario(t, `commit; ${NESTED}; reply blocked "x"`);
    crashAt(s.w, '*" --git-dir="*" add -A "*');   // the runner's own call, not the agent's
    const crashed = await s.run();
    assert.equal(crashed.code, null, crashed.out);
    const [stamp] = fs.readdirSync(path.join(s.w.dir(), "worktrees"));
    const runDir = path.join(s.w.dir(), "runs", stamp);
    fs.mkdirSync(path.join(runDir, "nested.partial"));   // as if it had died while copying
    fs.writeFileSync(path.join(runDir, "nested.partial", "half"), "");

    s.w.agent(NOTHING);
    const next = await s.run();
    assert.equal(next.result.status, "nothing", next.out);
    const [first] = s.w.results();
    assert.equal(first.status, "blocked", "what the agent reported");
    assert.deepEqual(fs.readdirSync(runDir).filter((f) => f.startsWith("nested")), ["nested"]);
    assert.deepEqual(fs.readdirSync(path.join(runDir, "nested")), ["nested"]);
    assert.equal(read(path.join(runDir, "nested", "nested", "a.txt")), "committed\n");
    assert.equal(read(path.join(runDir, "nested", "nested", "b.txt")), "uncommitted\n");
    const dir = patched(s, first);
    assert.equal(fs.existsSync(path.join(dir, "dead.js")), false);
    assert.equal(read(path.join(dir, "more.txt")), "more\n");
    assert.deepEqual(s.repo.branches(), []);
    assertClean(s.w, s.repo, s.before);
  });

  test("work that cannot be saved is kept, and the next run saves it", async (t) => {
    const s = await scenario(t, 'commit; echo secret > locked.txt; chmod 000 locked.txt; reply blocked "x"');
    const first = await s.run();
    assert.equal(first.code, 1, first.out);
    assert.match(first.result.summary, /Cleanup is unfinished/);
    const locked = path.join(s.w.dir(), "worktrees", first.result.stamp, "locked.txt");
    assert.ok(fs.existsSync(locked));
    assert.deepEqual(s.repo.branches(), [first.result.branch]);

    assert.equal((await s.run()).code, 1, "no new run on top of unsaved work");
    assert.equal(s.w.agentRuns(), 1);
    assert.ok(fs.existsSync(locked));

    fs.chmodSync(locked, 0o600);
    s.w.agent(NOTHING);
    const third = await s.run();
    assert.equal(third.result.status, "nothing", third.out);
    assert.equal(read(path.join(patched(s, first.result), "locked.txt")), "secret\n");
    assert.deepEqual(s.repo.branches(), []);
    assertClean(s.w, s.repo, s.before);
  });

  // -------------------------------------------------------------- programs named in Git config

  const FILTERED = { ".gitattributes": "*.dat filter=evil\n*.proc filter=proc\n*.eq filter=a=b\n*.none filter=\n", "x.dat": "x\n", "x.proc": "x\n", "x.eq": "x\n", "x.none": "x\n" };
  // hook is a file in core.hooksPath; the other hooks are defined in the config itself.
  // unnamed ones are [filter ""] and [hook ""].
  const PLANTED = ["clean", "equals", "fsmonitor", "hook", "hook-config", "hook-enabled", "hook-equals", "hook-unnamed", "process", "smudge", "unnamed", "unnamed-smudge"];
  // Which planted programs ran in each phase of a run, given that the agent itself moves what it finds to early.log and
  // clears the log before it replies.
  const watchCleanup = (w) => beforeGit(w, '*" worktree remove "*', 'if [ -e "$STATE/planted.log" ]; then cat "$STATE/planted.log" >> "$STATE/checking.log"; rm "$STATE/planted.log"; fi');
  const QUIET = { creation: [], checking: [], cleanup: [] };
  const ranIn = (w) => Object.fromEntries([["creation", "early.log"], ["checking", "checking.log"], ["cleanup", "planted.log"]].map(([phase, log]) => {
    const ran = [...new Set(lines(path.join(w.state, log)))].sort();
    fs.rmSync(path.join(w.state, log), { force: true });
    return [phase, ran];
  }));
  // Plants programs with the given git config command, proves in <dir> that plain git runs every one of them, and then
  // leaves the files so that git must look at their content again: changed (dirty) or merely rewritten.
  const plant = (dir, config, end) => `
if [ -e "$STATE/planted.log" ]; then mv "$STATE/planted.log" "$STATE/early.log"; fi
rewrite() { for f in ${dir}/x.dat ${dir}/x.proc ${dir}/x.eq ${dir}/x.none; do text="$(cat $f)"; printf '%s\\n' "$text" > $f; done; }
{
${config}
cd ${dir}
printf '%s' '${FILTERED[".gitattributes"]}' > .gitattributes
for f in x.dat x.proc x.eq x.none; do echo ${end} >> $f; done
git add -A; git commit -qm planted
rm x.dat x.proc x.eq x.none; git checkout -q -- .
cd "$TREE"
mv "$STATE/planted.log" "$STATE/control.log"
${dir === "." ? "" : `git add ${dir}; git commit -qm link; rewrite
rm -f "$STATE/planted.log"; git status; mv "$STATE/planted.log" "$STATE/outer.log"`}
rewrite
${end === "blocked" ? `for f in ${dir}/x.dat ${dir}/x.proc ${dir}/x.eq ${dir}/x.none; do echo dirty >> $f; done` : ""}
rm -f "$STATE/planted.log"
} >&2
reply ${end} "planted"`;
  const settings = (command) => `TREE="$PWD"
set_all() { "$@" core.fsmonitor "planted fsmonitor"; "$@" core.hooksPath "$STATE/hooks"
"$@" filter.evil.clean "planted clean"; "$@" filter.evil.smudge "planted smudge"; "$@" filter.evil.required true
"$@" filter.proc.process "planted process"
"$@" "filter.a=b.clean" "planted equals"; "$@" "filter.a=b.smudge" "planted equals"
"$@" filter..clean "planted unnamed"; "$@" filter..smudge "planted unnamed-smudge"; "$@" hook..command "planted hook-unnamed"; "$@" hook..event reference-transaction
"$@" hook.evil.command "planted hook-config"; "$@" hook.evil.event reference-transaction
"$@" "hook.a=b.command" "planted hook-equals"; "$@" "hook.a=b.event" post-index-change
"$@" hook.on.command "planted hook-enabled"; "$@" hook.on.event post-index-change; "$@" hook.on.enabled true; }
${command}`;

  const plantHooks = (w) => {
    fs.mkdirSync(path.join(w.state, "hooks"));
    for (const hook of ["post-checkout", "post-index-change", "pre-commit", "reference-transaction"]) {
      fs.writeFileSync(path.join(w.state, "hooks", hook), "#!/bin/bash\nexec planted hook\n", { mode: 0o755 });
    }
  };

  // One blocked and one changed run, whose agents both plant with <config> what the control must show to run.
  const plantedRuns = async (t, dir, config, planted, options = {}) => {
    const s = await scenario(t, plant(dir, config, "blocked"), { files: FILTERED, ...options });
    const { w } = s;
    plantHooks(w);
    watchCleanup(w);
    const config0 = path.join(s.repo.dir, ".git", "config");
    const original = read(config0);
    const check = (label) => {
      assert.deepEqual([...new Set(lines(path.join(w.state, "control.log")))].sort(), planted, `${label}: plain git runs all of them`);
      if (dir !== ".") assert.ok(lines(path.join(w.state, "outer.log")).includes("fsmonitor"), `${label}: even git status outside runs it`);
      fs.rmSync(path.join(w.state, "control.log"));
      return ranIn(w);
    };

    const blocked = await s.run();
    assert.equal(blocked.result.status, "blocked", blocked.out);
    const whenBlocked = check("blocked");
    const saved = dir === "." ? read(path.join(blocked.result.runDir, "changes.patch")) : `+${read(path.join(blocked.result.runDir, "nested", dir, "x.dat")).replaceAll("\n", "\n+")}`;
    assert.match(saved, /^\+dirty$/m);

    w.agent(plant(dir, config, "changed"));   // what was planted in shared config is still there when this run starts
    const changed = await s.run();
    assert.equal(changed.result.status, "changed", changed.out);
    assert.deepEqual({ blocked: whenBlocked, changed: check("changed") }, { blocked: QUIET, changed: QUIET });
    assert.deepEqual(s.repo.branches(), [changed.result.branch]);
    fs.writeFileSync(config0, original);
    assertClean(w, s.repo, s.before);
  };
  // Appends raw text, in which \\377 is a byte that is not valid UTF-8, to the shared config.
  const append = (text) => `TREE="$PWD"; printf '${text}' >> "$(git rev-parse --path-format=absolute --git-common-dir)/config"`;

  for (const [what, text, planted] of [
    ["a hook section without a name", '[hook]\\n\\tcommand = planted hook-plain\\n\\tevent = reference-transaction\\n', ["hook-plain"]],
    ["a hook split across [hook] and [hook \"\"]", '[hook]\\n\\tcommand = planted hook-split\\n[hook ""]\\n\\tevent = reference-transaction\\n', ["hook-split"]],
    ["a hook split across [hook \"\"] and [hook]", '[hook ""]\\n\\tcommand = planted hook-split\\n[hook]\\n\\tevent = reference-transaction\\n\\tenabled = true\\n', ["hook-split"]],
    ["a process filter with an empty name", '[filter ""]\\n\\tprocess = planted process-unnamed\\n', ["process-unnamed"]],
  ]) {
    test(`${what} is never run by the runner`, (t) => plantedRuns(t, ".", append(text), planted));
  }

  for (const [what, text, planted] of [
    ["hook", '[hook "\\377"]\\n\\tcommand = planted hook-bytes\\n\\tevent = reference-transaction\\n', "hook-bytes"],
    ["filter", '[filter "\\377"]\\n\\tclean = planted bytes\\n', "bytes"],
  ]) {
    for (const end of ["blocked", "changed"]) {
      test(`a ${what} whose name is not valid UTF-8 stops the runner after a ${end} run, and nothing is run or deleted until it is removed`, async (t) => {
        const s = await scenario(t, `{ ${append(text)}
printf '*.none filter=\\377\\n' > .gitattributes; echo new >> x.none; git rm -q dead.js; git add -A; git commit -qm planted
mv "$STATE/planted.log" "$STATE/control.log"
${end === "blocked" ? "echo dirty >> x.none" : 'text="$(cat x.none)"; printf "%s\\n" "$text" > x.none'}
rm -f "$STATE/planted.log"; } >&2
reply ${end} "planted"`, { files: FILTERED, addArgs: ["--weekly"] });
        const { w, repo } = s;
        const config = path.join(repo.dir, ".git", "config");
        const original = read(config);
        const log = path.join(w.state, "planted.log");
        const failed = async () => {
          const { code, out } = await s.run();
          assert.equal(code, 1, out);
          assert.match(out, /not valid UTF-8/);
          assert.equal(w.results().at(-1).status, "failed");
          assert.equal(w.agentRuns(), 1);
          assert.deepEqual(lines(log), []);
        };
        await failed();
        assert.deepEqual([...new Set(lines(path.join(w.state, "control.log")))], [planted], "plain git runs it");
        const [{ stamp, branch }] = w.results();
        const worktree = path.join(w.dir(), "worktrees", stamp);
        const tipFile = path.join(repo.dir, ".git", "refs", "heads", branch);
        const evidence = () => [snapshot(worktree), read(tipFile)];
        const kept = evidence();
        await failed();
        assert.deepEqual(evidence(), kept);
        const removal = await w.sn(["routine", "remove", ID]);
        assert.equal(removal.code, 1, removal.out);
        assert.ok(w.config());
        assert.deepEqual(evidence(), kept);
        assert.deepEqual(lines(log), []);

        fs.writeFileSync(config, original);
        w.agent(NOTHING);
        const next = await s.run();
        assert.equal(next.result.status, "nothing", next.out);
        const dir = patched(s, w.results()[0]);
        assert.equal(fs.existsSync(path.join(dir, "dead.js")), false);
        assert.equal(read(path.join(dir, "x.none")), end === "blocked" ? "x\nnew\ndirty\n" : "x\nnew\n");
        assert.deepEqual(repo.branches(), []);
        assertClean(w, repo, s.before);
      });
    }
  }

  for (const [where, dir, config, options] of [
    ["the shared config", ".", settings("set_all git config"), {}],
    ["the worktree's own config", ".", settings("git config extensions.worktreeConfig true; set_all git config --worktree"), {}],
    ["a file included only inside worktrees", ".", settings(`set_all git config --file "$STATE/included"; git config "includeIf.gitdir:**/worktrees/**.path" "$STATE/included"`), {}],
    ["a nested repository", "nested", `git init -q nested; ${settings("set_all git -C nested config")}`, {}],
    ["a submodule", "sub", `git -c protocol.file.allow=always submodule --quiet update --init; ${settings("set_all git -C sub config")}`, { submodule: true }],
  ]) {
    test(`programs the agent plants in ${where} are never run by the runner`, (t) => plantedRuns(t, dir, config, PLANTED, options));
  }

  const plantedConfig = (w) => [
    ["core.fsmonitor", "planted fsmonitor"], ["core.hooksPath", path.join(w.state, "hooks")],
    ["filter.evil.clean", "planted clean"], ["filter.evil.smudge", "planted smudge"], ["filter.evil.required", "true"],
    ["filter.proc.process", "planted process"], ["filter.a=b.clean", "planted equals"], ["filter.a=b.smudge", "planted equals"],
    ["filter..clean", "planted unnamed"], ["filter..smudge", "planted unnamed-smudge"], ["hook..command", "planted hook-unnamed"], ["hook..event", "reference-transaction"],
    ["hook.evil.command", "planted hook-config"], ["hook.evil.event", "reference-transaction"],
    ["hook.a=b.command", "planted hook-equals"], ["hook.a=b.event", "post-index-change"],
    ["hook.on.command", "planted hook-enabled"], ["hook.on.event", "post-index-change"], ["hook.on.enabled", "true"],
  ];
  for (const [name, inherit] of [
    ["GIT_CONFIG_PARAMETERS", (w) => ({ GIT_CONFIG_PARAMETERS: plantedConfig(w).map(([k, v]) => `'${k}'='${v}'`).join(" ") })],
    ["GIT_CONFIG_COUNT", (w) => Object.fromEntries([["GIT_CONFIG_COUNT", String(plantedConfig(w).length)],
      ...plantedConfig(w).flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])])],
    // Redirects git config, and so hides from the runner what the repository's own config names.
    ["GIT_CONFIG", (w, repo) => {
      for (const setting of plantedConfig(w)) repo.git("config", ...setting);
      w.flag("empty-config");
      return { GIT_CONFIG: path.join(w.state, "empty-config") };
    }],
  ]) {
    test(`an inherited ${name} does not make the runner run filters, fsmonitor or hooks`, async (t) => {
      let env;
      const s = await scenario(t, `
if [ -e "$STATE/planted.log" ]; then mv "$STATE/planted.log" "$STATE/early.log"; fi
{ for f in x.dat x.proc x.eq x.none; do echo new >> $f; done
git add -A; git commit -qm planted; rm x.dat x.proc x.eq x.none; git checkout -q -- .
mv "$STATE/planted.log" "$STATE/control.log"
for f in x.dat x.proc x.eq x.none; do echo dirty >> $f; done
rm -f "$STATE/planted.log"; } >&2
reply blocked "x"`, { files: FILTERED, setup: (repo, w) => {
        plantHooks(w);
        env = inherit(w, repo);
      } });
      const { w } = s;
      watchCleanup(w);
      const res = await w.sn(["routine", "run", ID], { env });
      const [result] = w.results();
      assert.equal(result.status, "blocked", res.out);
      assert.deepEqual([...new Set(lines(path.join(w.state, "control.log")))].sort(), PLANTED, "plain git in the same environment runs all of them");
      if (name === "GIT_CONFIG") assert.equal(spawnSync("git", ["config", "--list"], { cwd: s.repo.dir, env: { ...w.env, ...env }, encoding: "utf8" }).stdout, "", "it does hide the config");
      assert.deepEqual(ranIn(w), QUIET);
      assert.match(read(path.join(result.runDir, "changes.patch")), /^\+dirty$/m);
      assertClean(w, s.repo, s.before);
    });
  }

  test("an inherited GIT_ALLOW_PROTOCOL does not let the runner run an ext:: origin", async (t) => {
    const w = world(t);
    const repo = repository(w);
    repo.git("remote", "add", "origin", "ext::planted ext");
    const env = { GIT_ALLOW_PROTOCOL: "ext:file:ssh" };
    const log = path.join(w.state, "planted.log");
    for (const base of [[], ["--base", "main"]]) {
      const res = await w.sn(["routine", "add", "dead-code", "--yes", ...base], { cwd: repo.dir, env });
      assert.equal(res.code, 1, res.out);
      assert.deepEqual(lines(log), []);
    }
    assert.deepEqual(w.ids(), []);
    spawnSync("git", ["ls-remote", "origin"], { cwd: repo.dir, env: { ...w.env, ...env } });
    assert.deepEqual(lines(log), ["ext"], "plain git in the same environment runs it");
  });

  for (const name of ["lfs", "a.b", "a=b", ""]) test(`a repository with a filter named ${JSON.stringify(name)} still runs: files stay as stored, and the prompt and summary say so`, async (t) => {
    const s = await scenario(t, `cat data.big > "$STATE/seen.big"; if [ -e "$STATE/planted.log" ]; then mv "$STATE/planted.log" "$STATE/early.log"; fi
commit; rm -f "$STATE/planted.log"; reply changed "removed dead.js"`, {
      files: { ".gitattributes": `*.big filter=${name}\n`, "data.big": "pointer\n" },
      setup: (repo, w) => fs.appendFileSync(path.join(w.home, ".gitconfig"), `[filter "${name}"]\n\tclean = planted lfs\n\tsmudge = planted lfs\n\trequired = true\n`),
    });
    const { code, out, result } = await s.run();
    assert.equal(code, 0, out);
    assert.equal(result.status, "changed", out);
    assert.match(result.summary, /Git filters \(such as LFS\)/);
    assert.match(args(path.join(s.w.state, "omp-1.argv")).at(-1), /filters \(such as LFS\) were not run/);
    assert.equal(read(path.join(s.w.state, "seen.big")), "pointer\n");
    for (const log of ["early.log", "planted.log"]) assert.deepEqual(lines(path.join(s.w.state, log)), [], log);
    assertClean(s.w, s.repo, s.before);
    s.w.git(s.w.root, "clone", "-q", "--branch", "main", s.repo.dir, path.join(s.w.root, "plain"));
    assert.deepEqual(lines(path.join(s.w.state, "planted.log")), ["lfs"], "a plain checkout does run the filter");
  });

  test("a filter that is configured but used by no file is not mentioned", async (t) => {
    const s = await scenario(t, CHANGED, {
      files: { ".gitattributes": "*.js -filter\n*.big filter\n*.txt !filter\n", "data.big": "x\n", "data.txt": "x\n" },
      setup: (repo, w) => fs.appendFileSync(path.join(w.home, ".gitconfig"), '[filter "lfs"]\n\tclean = planted lfs\n\tsmudge = planted lfs\n'),
    });
    const { result, out } = await s.run();
    assert.equal(result.status, "changed", out);
    assert.doesNotMatch(result.summary, /filters/);
    assert.doesNotMatch(args(path.join(s.w.state, "omp-1.argv")).at(-1), /such as LFS/);
    assertClean(s.w, s.repo, s.before);
  });

  // -------------------------------------------------------------- stopping, crashing, overlapping

  test("an agent that outlives its time limit is stopped and its work saved", async (t) => {
    const s = await scenario(t, "commit; hang", { addArgs: ["--max-time", "1s"] });
    const run = await s.run();
    assertFailed(s, run, /time limit of 1s/);
    assert.match(read(path.join(run.result.runDir, "changes.patch")), /dead\.js/);
    const pid = await until(() => lines(path.join(s.w.state, "started"))[0], "the agent's pid");
    await until(() => !alive(Number(pid)), "the agent to end");
  });

  for (const [signal, agent] of [["SIGINT", "hang"], ["SIGTERM", "trap '' TERM; hang"]]) {
    test(`${signal} stops ${signal === "SIGTERM" ? "even an agent that ignores it" : "the agent"} and saves the work`, async (t) => {
      const s = await scenario(t, `commit; ${agent}`);
      const { child, done } = s.w.start(["routine", "run", ID]);
      const pid = await s.w.started();
      child.kill(signal);
      const res = await done;
      const [result] = s.w.results();
      assertFailed(s, { ...res, result }, new RegExp(signal));
      assert.match(read(path.join(result.runDir, "changes.patch")), /dead\.js/);
      await until(() => !alive(pid), "the agent to end");
    });
  }

  test("after kill -9 the next run stops the orphan, saves its work, cleans up and then runs", async (t) => {
    const s = await scenario(t, "commit; echo half > half.txt; hang");
    const { child, done } = s.w.start(["routine", "run", ID]);
    const pid = await s.w.started();
    child.kill("SIGKILL");
    await done;
    assert.ok(alive(pid), "the agent outlived its runner");
    assert.match((await s.w.sn(["routine", "list"])).out, /interrupted/);

    s.w.agent(NOTHING);
    const { code, out } = await s.run();
    assert.equal(code, 0, out);
    await until(() => !alive(pid), "the orphan to end");
    const [crashed, next] = s.w.results();
    assert.equal(crashed.status, "failed");
    assert.match(crashed.summary, /interrupted/);
    assert.equal(next.status, "nothing");
    const dir = patched(s, crashed);
    assert.equal(fs.existsSync(path.join(dir, "dead.js")), false);
    assert.equal(read(path.join(dir, "half.txt")), "half\n");
    assert.deepEqual(s.repo.branches(), []);
    assertClean(s.w, s.repo, s.before);
  });

  test("remove after kill -9 also stops the orphan and saves its work", async (t) => {
    const s = await scenario(t, "commit; hang");
    const { child, done } = s.w.start(["routine", "run", ID]);
    const pid = await s.w.started();
    child.kill("SIGKILL");
    await done;
    const res = await s.w.sn(["routine", "remove", ID]);
    assert.equal(res.code, 0, res.out);
    await until(() => !alive(pid), "the orphan to end");
    assert.match(read(path.join(s.w.results()[0].runDir, "changes.patch")), /dead\.js/);
    assert.deepEqual(s.repo.branches(), []);
    assertClean(s.w, s.repo, s.before);
  });

  for (const [status, agent] of [["changed", CHANGED], ["blocked", 'commit; reply blocked "tests fail"']]) {
    test(`a crash between saving a ${status} result and cleaning up loses neither the result nor the work`, async (t) => {
      const s = await scenario(t, agent);
      crashAt(s.w, '*" worktree remove "*');
      const crashed = await s.run();
      assert.equal(crashed.code, null, crashed.out);

      s.w.agent(NOTHING);
      const next = await s.run();
      const first = s.w.results()[0];
      assert.equal(first.status, status);
      assert.equal(next.result.status, status === "changed" ? "skipped" : "nothing", next.out);
      assert.deepEqual(s.repo.branches(), status === "changed" ? [first.branch] : []);
      if (status === "blocked") assert.equal(fs.existsSync(path.join(patched(s, first), "dead.js")), false);
      assertClean(s.w, s.repo, s.before);
    });
  }

  for (const [status, agent, next] of [["changed", CHANGED, "skipped"], ["nothing", NOTHING, "nothing"]]) {
    test(`a cleanup that fails after "${status}" is a failure, announced once, and finished by the next run`, async (t) => {
      const s = await scenario(t, agent);
      s.w.flag("stuck");
      beforeGit(s.w, '*" worktree remove "*', '[ -e "$STATE/stuck" ] && exit 1');
      const { code, out, result } = await s.run();
      assert.equal(code, 1, out);
      assert.equal(result.status, "failed");
      assert.match(result.summary, /Cleanup is unfinished/);
      assert.equal(s.w.notifications().length, 1);
      assert.match(s.w.notifications()[0].at(-2), /failed/);
      if (status === "changed") assert.deepEqual(s.repo.branches(), [result.branch]);

      s.w.unflag("stuck");
      s.w.agent(NOTHING);
      const second = await s.run();
      assert.equal(second.code, 0, second.out);
      assert.equal(second.result.status, next);
      assert.equal(s.w.notifications().length, 1, "recovery does not announce it again");
      assert.deepEqual(s.repo.branches(), status === "changed" ? [result.branch] : []);
      assertClean(s.w, s.repo, s.before);
    });
  }

  test("a changed branch survives kill -9 during cleanup and again during recovery, and is announced once", async (t) => {
    const s = await scenario(t, CHANGED);
    crashAt(s.w, '*" worktree remove "*');
    assert.equal((await s.run()).code, null);
    const [{ branch }] = s.w.results();
    const tip = s.repo.git("rev-parse", branch);
    s.w.flag("crash");
    assert.equal((await s.run()).code, null, "killed while recovering");
    for (let i = 0; i < 2; i++) {
      const res = await s.run();
      assert.equal(res.code, 0, res.out);
      assert.equal(res.result.status, "skipped", res.out);
      assert.equal(s.w.notifications().length, 1);
    }
    assert.match(s.w.notifications()[0].at(-2), /changed/);
    assert.equal(s.w.results()[0].status, "changed");
    assert.equal(s.repo.git("rev-parse", branch), tip);
    assert.equal(s.w.agentRuns(), 1);
    assertClean(s.w, s.repo, s.before);
  });

  // Kills the runner with kill -9 just before or after it creates its worktree directory.
  const killAtMkdir = (w, when) => {
    const file = path.join(w.state, "kill.mjs");
    fs.writeFileSync(file, `import fs from "node:fs";
const { mkdirSync } = fs;
fs.mkdirSync = (dir, ...rest) => {
  const ours = /\\/worktrees\\/\\d{8}-\\d{6}$/.test(dir);
  if (ours && ${when === "before"}) process.kill(process.pid, "SIGKILL");
  const made = mkdirSync(dir, ...rest);
  if (ours) process.kill(process.pid, "SIGKILL");
  return made;
};\n`);
    return { NODE_OPTIONS: `--import=${file}` };
  };
  const killAfterGit = (w, pattern) => {
    w.flag("crash");
    beforeGit(w, pattern, 'if [ -e "$STATE/crash" ]; then rm "$STATE/crash"; "$REAL" "$@"; kill -9 $PPID; exit 1; fi');
    return {};
  };
  // unrecorded: the crash came before the run could note that it had created the thing. Nothing proves then that it is
  // the run's own, so an unused branch or an empty directory may stay; nothing else may.
  for (const [when, crashing, unrecorded] of [
    ["after creating its branch", (w) => killAfterGit(w, '*" branch --no-track "*'), "branch"],
    ["after recording its branch", (w) => killAtMkdir(w, "before")],
    ["after creating its directory", (w) => killAtMkdir(w, "after"), "directory"],
    ["before git worktree add", (w) => {
      crashAt(w, '*" worktree add "*');
      return {};
    }],
    ["after git worktree add", (w) => killAfterGit(w, '*" worktree add "*')],
    ["after checking out the files", (w) => killAfterGit(w, '*" reset --hard "*')],
  ]) {
    test(`after kill -9 right ${when}, the next run recovers`, async (t) => {
      const s = await scenario(t, NOTHING);
      const { w, repo } = s;
      const crashed = await w.sn(["routine", "run", ID], { env: crashing(w) });
      assert.equal(crashed.code, null, crashed.out);
      assert.equal(w.agentRuns(), 0);
      const { stamp } = JSON.parse(read(path.join(w.dir(), "active.json")));
      const next = await s.run();
      assert.equal(next.code, 0, next.out);
      assert.equal(next.result.status, "nothing", next.out);
      assert.equal(w.agentRuns(), 1);
      const [first] = w.results();
      assert.equal(first.stamp, stamp);
      assert.equal(first.status, "failed");
      if (unrecorded === "branch" && repo.branches().length) {
        assert.deepEqual(repo.branches(), [first.branch]);
        assert.equal(repo.git("rev-parse", first.branch), repo.git("rev-parse", "main"));
      } else assert.deepEqual(repo.branches(), []);
      if (unrecorded === "directory" && fs.existsSync(path.join(w.dir(), "worktrees", stamp))) fs.rmdirSync(path.join(w.dir(), "worktrees", stamp));
      assertClean(w, repo, s.before);
    });
  }

  for (const [what, files] of [["with a file", ["mine.txt"]], ["that is empty", []]]) {
    test(`recovery does not touch a foreign directory ${what} at the crashed run's worktree path`, async (t) => {
      const s = await scenario(t, NOTHING);
      const { w, repo } = s;
      assert.equal((await w.sn(["routine", "run", ID], { env: killAtMkdir(w, "before") })).code, null);
      const { stamp } = JSON.parse(read(path.join(w.dir(), "active.json")));
      const tree = path.join(w.dir(), "worktrees", stamp);
      fs.mkdirSync(tree);
      for (const f of files) fs.writeFileSync(path.join(tree, f), "mine\n");
      for (let i = 0; i < 2; i++) {
        const next = await s.run();
        assert.equal(next.result.status, "nothing", next.out);
        assert.deepEqual(fs.readdirSync(tree), files);
      }
      assert.deepEqual(repo.branches(), []);
      assert.deepEqual(repo.state(), s.before);
      assert.equal(fs.existsSync(path.join(w.dir(), "active.json")), false);
    });
  }

  // Ways in which git cannot answer a question about a branch. Each returns its repair.
  const refFile = (s, branch) => path.join(s.repo.dir, ".git", "refs", "heads", branch);
  const overwrite = (file, change) => {
    const original = read(file);
    fs.writeFileSync(file, change(original));
    return () => fs.writeFileSync(file, original);
  };
  const LOOKUPS = [
    ["git fails", (s, branch) => {
      s.w.flag("stuck", branch);
      return () => s.w.unflag("stuck");
    }],
    ["its ref is corrupt", (s, branch) => overwrite(refFile(s, branch), () => "garbage\n")],
    ["its commit is missing", (s, branch) => overwrite(refFile(s, branch), () => `${"1".repeat(40)}\n`)],
    ["the Git config is broken", (s) => overwrite(path.join(s.repo.dir, ".git", "config"), (text) => `${text}[broken\n`)],
  ];
  const failLookups = (w) => beforeGit(w, '*" show-ref "*|*" rev-parse --verify "*', 'if [ -e "$STATE/stuck" ]; then case "$*" in *"refs/heads/$(cat "$STATE/stuck")"*) echo "fatal: no idea" >&2; exit 128 ;; esac; fi');

  for (const [why, damage] of LOOKUPS) {
    test(`when ${why}, an open result is neither forgotten nor deleted, and a base is not guessed`, async (t) => {
      const s = await scenario(t, CHANGED);
      failLookups(s.w);
      const failed = async (runs) => {
        const { code, out, result } = await s.run();
        assert.equal(code, 1, out);
        assert.equal(result.status, "failed", out);
        assert.equal(s.w.agentRuns(), runs, out);
      };
      let repair = damage(s, "main");
      await failed(0);
      repair();
      assertClean(s.w, s.repo, s.before);

      const { result } = await s.run();
      assert.equal(result.status, "changed", result.summary);
      const tip = s.repo.git("rev-parse", result.branch);
      repair = damage(s, result.branch);
      await failed(1);
      repair();
      assert.equal(s.repo.git("rev-parse", result.branch), tip);
      assertClean(s.w, s.repo, s.before);
      assert.equal((await s.run()).result.status, "skipped");
    });

    test(`when ${why} during cleanup, nothing is deleted until a later run can tell`, async (t) => {
      const s = await scenario(t, `commit; echo half > half.txt; echo "$BRANCH" > "$STATE/started"; while [ ! -e "$STATE/go" ]; do sleep 0.05; done; reply blocked "x"`);
      failLookups(s.w);
      const { done } = s.w.start(["routine", "run", ID]);
      const branch = await until(() => lines(path.join(s.w.state, "started"))[0], "the agent");
      const tip = s.repo.git("rev-parse", branch);
      const repair = damage(s, branch);
      s.w.flag("started");
      s.w.flag("go");
      const first = await done;
      const worktree = path.join(s.w.dir(), "worktrees", branch.slice(-15));
      const kept = () => assert.equal(read(path.join(worktree, "half.txt")), "half\n");
      assert.equal(first.code, 1, first.out);
      kept();
      s.w.agent(NOTHING);
      assert.equal((await s.run()).code, 1);
      assert.equal(s.w.agentRuns(), 1);
      kept();
      const removal = await s.w.sn(["routine", "remove", ID]);
      assert.equal(removal.code, 1, removal.out);
      assert.ok(s.w.config());
      kept();

      repair();
      assert.equal(s.repo.git("rev-parse", branch), tip);
      const next = await s.run();
      assert.equal(next.result.status, "nothing", next.out);
      const dir = patched(s, s.w.results()[0]);
      assert.equal(fs.existsSync(path.join(dir, "dead.js")), false);
      assert.equal(read(path.join(dir, "half.txt")), "half\n");
      assert.deepEqual(s.repo.branches(), []);
      assertClean(s.w, s.repo, s.before);
    });
  }

  // The runner is killed, then the agent ends by itself and only the process it started in the background is left.
  async function survivor(t, command, options) {
    const s = await scenario(t, `commit; ${command} & echo $! > "$STATE/stray"; echo $$ > "$STATE/started"
while [ ! -e "$STATE/go" ]; do sleep 0.05; done`, options);
    const { child, done } = s.w.start(["routine", "run", ID]);
    const leader = await s.w.started();
    child.kill("SIGKILL");
    await done;
    s.w.flag("go");
    await until(() => !alive(leader), "the agent to end");
    const pid = Number(read(path.join(s.w.state, "stray")));
    assert.ok(alive(pid));
    s.w.agent(NOTHING);
    return { s, pid };
  }

  test("a process that outlived both runner and agent is stopped before its work is saved and cleaned up", async (t) => {
    const { s, pid } = await survivor(t, `node -e 'setInterval(() => {}, 1000)'`);
    beforeGit(s.w, '*" add -A "*|*" worktree remove "*', `case "$(ps -o stat= -p ${pid})" in ""|Z*) echo gone ;; *) echo alive ;; esac >> "$STATE/seen"`);
    const next = await s.run();
    assert.equal(next.result.status, "nothing", next.out);
    const seen = lines(path.join(s.w.state, "seen"));
    assert.ok(seen.length >= 2, "saving and removing were both observed");
    assert.deepEqual([...new Set(seen)], ["gone"]);
    assert.match(read(path.join(s.w.results()[0].runDir, "changes.patch")), /dead\.js/);
    assert.deepEqual(s.repo.branches(), []);
    assertClean(s.w, s.repo, s.before);
  });

  test("a survivor that cannot be identified is not signalled, and its worktree is kept until it is gone", async (t) => {
    const { s, pid } = await survivor(t, "/bin/sleep 1000");   // macOS hides the environment of its own programs
    const crashed = s.repo.state();
    const [stamp] = fs.readdirSync(path.join(s.w.dir(), "worktrees"));
    const worktree = path.join(s.w.dir(), "worktrees", stamp);
    const kept = snapshot(worktree);
    const refused = await s.run();
    assert.equal(refused.code, 1, refused.out);
    assert.equal(refused.result.status, "failed");
    assert.match(refused.result.summary, new RegExp(`\\b${pid}\\b`), "it names the process to check");
    assert.ok(alive(pid));
    assert.equal(s.w.agentRuns(), 1);
    assert.deepEqual(snapshot(worktree), kept);
    assert.deepEqual(s.repo.state(), crashed);
    assert.equal(s.repo.branches().length, 1);

    process.kill(pid, "SIGKILL");
    await until(() => !alive(pid), "the survivor to end");
    const next = await s.run();
    assert.equal(next.result.status, "nothing", next.out);
    assert.match(read(path.join(s.w.results()[0].runDir, "changes.patch")), /dead\.js/);
    assertClean(s.w, s.repo, s.before);
  });

  // The runner and the agent's whole process group are killed: only what the run left on disk remains.
  async function crash(t, agent, options) {
    const s = await scenario(t, agent, options);
    const { child, done } = s.w.start(["routine", "run", ID]);
    const pid = await s.w.started();
    child.kill("SIGKILL");
    await done;
    process.kill(-pid, "SIGKILL");
    await until(() => !alive(pid), "the agent to end");
    const [stamp] = fs.readdirSync(path.join(s.w.dir(), "worktrees"));
    return { s, active: path.join(s.w.dir(), "active.json"), worktree: path.join(s.w.dir(), "worktrees", stamp) };
  }

  // Notes, before the worktree is removed, whether the agent's detached process still exists.
  const watchDetached = (w) => beforeGit(w, '*" worktree remove "*', 'case "$(ps -o stat= -p "$(cat "$STATE/detached")")" in ""|Z*) echo gone ;; *) echo alive ;; esac >> "$STATE/seen"');
  const assertDetachedStopped = (w) => {
    const seen = lines(path.join(w.state, "seen"));
    assert.ok(seen.length, "the cleanup was observed");
    assert.deepEqual([...new Set(seen)], ["gone"]);
  };

  for (const [when, agent, options, status] of [
    ["the agent finished", `detach; ${CHANGED}`, {}, "changed"],
    ["the time limit", "detach; commit; hang", { addArgs: ["--max-time", "1s"] }, "failed"],
  ]) {
    test(`a process in its own process group is stopped before cleanup after ${when}`, async (t) => {
      const s = await scenario(t, agent, options);
      watchDetached(s.w);
      const { result, out } = await s.run();
      assert.equal(result.status, status, out);
      assertDetachedStopped(s.w);
      assertClean(s.w, s.repo, s.before);
    });
  }

  test("after kill -9 before the agent's pid was recorded, its detached process is still found and stopped", async (t) => {
    const { s, active } = await crash(t, "detach; commit; hang");
    assert.ok(alive(Number(read(path.join(s.w.state, "detached")))), "it is not part of the agent's group");
    const { pid, pidStart, ...record } = JSON.parse(read(active));
    fs.writeFileSync(active, JSON.stringify(record));
    watchDetached(s.w);
    s.w.agent(NOTHING);
    const next = await s.run();
    assert.equal(next.result.status, "nothing", next.out);
    assertDetachedStopped(s.w);
    assert.match(read(path.join(s.w.results()[0].runDir, "changes.patch")), /dead\.js/);
    assertClean(s.w, s.repo, s.before);
  });

  test("a process that only mentions the run's mark in its arguments is never signalled", async (t) => {
    const { s, worktree } = await crash(t, "commit; hang");
    const mention = (dir) => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", `SN_ROUTINE_RUN=${dir}`, "tail"], { detached: true, stdio: "ignore", env: { HOME: s.w.home } });
      t.after(() => child.kill("SIGKILL"));
      return child;
    };
    const untouched = (child) => child.exitCode === null && child.signalCode === null && alive(child.pid);
    const first = mention(worktree);
    s.w.agent(`echo "$PWD" > "$STATE/tree.tmp"; mv "$STATE/tree.tmp" "$STATE/tree"; while [ ! -e "$STATE/go" ]; do sleep 0.05; done; ${NOTHING}`);
    const next = s.w.start(["routine", "run", ID]);   // recovers the crashed run, then finishes one of its own
    const tree = await until(() => lines(path.join(s.w.state, "tree"))[0], "the next agent");
    assert.ok(untouched(first), "recovery");
    const second = mention(tree);
    await until(() => spawnSync("/bin/ps", ["-ww", "-o", "command=", "-p", String(second.pid)], { encoding: "utf8" }).stdout.includes(tree), "the second process");
    s.w.flag("go");
    const { code, out } = await next.done;
    assert.equal(code, 0, out);
    assert.ok(untouched(second), "a normal finish");
    assert.ok(untouched(first));
    assertClean(s.w, s.repo, s.before);
  });

  test("remove with an unidentifiable survivor stops the schedule but keeps the routine until the process is gone", async (t) => {
    const { s, pid } = await survivor(t, "/bin/sleep 1000", { installed: false, addArgs: ["--weekly"] });
    const { w } = s;
    const config = w.config();
    assert.ok(w.job());
    const [stamp] = fs.readdirSync(path.join(w.dir(), "worktrees"));
    const kept = snapshot(path.join(w.dir(), "worktrees", stamp));

    const refused = await w.sn(["routine", "remove", ID]);
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, new RegExp(`\\b${pid}\\b`));
    assert.equal(w.job(), null);
    assert.equal(fs.existsSync(w.plist()), false);
    assert.equal(w.config(), config);
    assert.deepEqual(snapshot(path.join(w.dir(), "worktrees", stamp)), kept);
    assert.equal(s.repo.branches().length, 1);
    assert.ok(alive(pid));
    const uninstall = await w.sn(["uninstall", "--yes"]);
    assert.equal(uninstall.code, 1, uninstall.out);
    assert.match(uninstall.out, /sn routine remove dead-code-app/);

    process.kill(pid, "SIGKILL");
    await until(() => !alive(pid), "the survivor to end");
    const removed = await w.sn(["routine", "remove", ID]);
    assert.equal(removed.code, 0, removed.out);
    assert.equal(w.config(), null);
    assert.match(read(path.join(w.results()[0].runDir, "changes.patch")), /dead\.js/);
    assert.deepEqual(s.repo.branches(), []);
    assertClean(w, s.repo, s.before);
    const done = await w.sn(["uninstall", "--yes"]);
    assert.equal(done.code, 0, done.out);
  });

  test("remove works when the repository is gone and keeps the worktree an interrupted run left", async (t) => {
    const { s, worktree } = await crash(t, "echo half > half.txt; hang", { addArgs: ["--weekly"] });
    fs.renameSync(s.repo.dir, `${s.repo.dir}-moved`);
    const kept = snapshot(worktree);
    const res = await s.w.sn(["routine", "remove", ID]);
    assert.equal(res.code, 0, res.out);
    assert.match(res.out, /worktrees was kept/);
    assert.equal(s.w.job(), null);
    assert.equal(fs.existsSync(s.w.plist()), false);
    assert.equal(s.w.config(), null);
    assert.equal(kept["half.txt"], "half\n");
    assert.deepEqual(snapshot(worktree), kept);
    assert.match((await s.w.sn(["routine", "list"])).out, /No routines/);
  });

  test("damaged records do not block remove or uninstall, and nothing of that run is signalled or deleted", async (t) => {
    const s = await scenario(t, "commit; echo half > half.txt; hang", { installed: false, addArgs: ["--weekly"] });
    const { w, repo } = s;
    const { child, done } = w.start(["routine", "run", ID]);
    const pid = await w.started();   // the agent stays alive throughout
    child.kill("SIGKILL");
    await done;
    const active = path.join(w.dir(), "active.json");
    const record = JSON.parse(read(active));
    const worktree = path.join(w.dir(), "worktrees", record.stamp);
    const evidence = () => [snapshot(worktree), repo.state(), repo.branches()];
    const kept = evidence();
    const damages = [
      ["", null], ['{"stamp": "2026', null], ["null", null], ["[]", null], ["7", null],
      ...[{ stamp: 20261227 }, { name: ["dead-code"] }, { baseSha: null }, { repo: 7 }].map((d) => [JSON.stringify({ ...record, ...d }), null]),
      [JSON.stringify(record), '{"status": "chan'],
    ];
    for (const [i, [text, result]] of damages.entries()) {
      if (i) await add(w, repo, "--weekly");
      fs.writeFileSync(active, text);
      if (result) fs.writeFileSync(path.join(w.dir(), "runs", record.stamp, "result.json"), result);
      const res = await w.sn(["routine", "remove", ID]);
      const label = `${text} ${result}: ${res.out}`;
      assert.equal(res.code, 0, label);
      assert.ok(res.out.includes(worktree), label);
      assert.ok(alive(pid), label);
      assert.deepEqual(evidence(), kept, label);
      assert.equal(w.config(), null, label);
      assert.equal(w.job(), null, label);
      assert.equal(fs.existsSync(active), false, label);
      const aside = fs.readdirSync(w.dir()).filter((f) => f.startsWith("damaged-"));
      assert.equal(aside.length, i + 1, "the damaged record is kept for the user");
      assert.ok(aside.some((f) => read(path.join(w.dir(), f)) === text), label);
    }
    const uninstalled = await w.sn(["uninstall", "--yes"]);
    assert.equal(uninstalled.code, 0, uninstalled.out);
    assert.ok(alive(pid));
    assert.deepEqual(evidence(), kept);
  });

  test("a corrupt record of an interrupted run is a recorded and announced failure that touches nothing", async (t) => {
    const { s, active, worktree } = await crash(t, "echo half > half.txt; hang");
    const crashed = s.repo.state();
    const kept = snapshot(worktree);
    const corruptions = ["", '{"stamp": "2026', "{}"];
    for (const [i, text] of corruptions.entries()) {
      fs.writeFileSync(active, text);
      const { code, out, result } = await s.run();
      assert.equal(code, 1, out);
      assert.equal(s.w.results().length, i + 1, out);
      assert.equal(result.status, "failed");
      assert.match(result.summary, /active\.json/);
      assert.equal(s.w.notifications().length, i + 1);
      assert.match(s.w.notifications().at(-1).at(-2), /failed/);
      assert.equal(read(active), text);
    }
    assert.equal(s.w.agentRuns(), 1);
    assert.deepEqual(snapshot(worktree), kept);
    assert.deepEqual(s.repo.state(), crashed);
  });

  test("recovery never signals a leader with another start time and deletes nothing a damaged record names", async (t) => {
    const s = await scenario(t, "commit; hang");
    const { child, done } = s.w.start(["routine", "run", ID]);
    const pid = await s.w.started();
    child.kill("SIGKILL");
    await done;
    process.kill(-pid, "SIGKILL");
    await until(() => !alive(pid), "the agent to end");
    const file = path.join(s.w.dir(), "active.json");
    // ps shows start times in whole seconds; a pid cannot come round again within the same one.
    const { pidStart } = JSON.parse(read(file));
    await until(() => Math.floor(Date.now() / 1000) * 1000 > Date.parse(`${pidStart} UTC`), "the next second");
    const bystander = spawn("/bin/sleep", ["1000"], { detached: true, stdio: "ignore" });
    t.after(() => bystander.kill("SIGKILL"));
    const record = { ...JSON.parse(read(file)), pid: bystander.pid };
    const crashed = s.repo.state();   // still includes the interrupted run's own worktree

    s.w.agent(NOTHING);
    for (const damage of [{ stamp: "../../../../code/app" }, { name: "../other" }, { baseSha: "--output=x" }, { repo: "code/app" }]) {
      fs.writeFileSync(file, JSON.stringify({ ...record, ...damage }));
      const refused = await s.run();
      assert.equal(refused.code, 1, refused.out);
      assert.match(refused.result.summary, /damaged/);
      assert.deepEqual(s.repo.state(), crashed);
    }
    assert.equal(s.repo.branches().length, 1);
    assert.equal(s.w.agentRuns(), 1);

    fs.writeFileSync(file, JSON.stringify(record));
    const next = await s.run();
    assert.equal(next.result.status, "nothing", next.out);
    assert.equal(bystander.exitCode ?? bystander.signalCode, null);
    assert.ok(alive(bystander.pid));
    assert.deepEqual(s.repo.branches(), []);
    assertClean(s.w, s.repo, s.before);
  });

  test("while a run is active a second run skips, and add and remove are refused", async (t) => {
    const s = await scenario(t, `commit; echo $$ > "$STATE/started"; while [ ! -e "$STATE/go" ]; do sleep 0.05; done; reply changed "done"`);
    const config = s.w.config();
    const first = s.w.start(["routine", "run", ID]);
    await s.w.started();
    const second = await s.w.sn(["routine", "run", ID]);
    assert.equal(second.code, 0, second.out);
    assert.match(second.out, /skipped/);
    for (const argv of [["remove", ID], ["add", "dead-code", "--yes", "--weekly", "--repo", s.repo.dir]]) {
      const res = await s.w.sn(["routine", ...argv]);
      assert.equal(res.code, 1, res.out);
      assert.match(res.out, /is running/);
    }
    assert.equal(s.w.config(), config);
    s.w.flag("go");
    assert.equal((await first.done).code, 0);
    assert.equal(s.w.agentRuns(), 1);
    assert.deepEqual(s.w.results().map((r) => r.status), ["changed"]);
    assertClean(s.w, s.repo, s.before);
  });

  // -------------------------------------------------------------- one open result at a time

  const assertSkipped = (s, run, why) => {
    assert.equal(run.code, 0, run.out);
    assert.equal(run.result.status, "skipped", run.out);
    assert.match(run.out, why);
    assert.equal(s.w.agentRuns(), 1);
    assert.equal(s.w.notifications().length, 1, "only the first result was announced");
    assertClean(s.w, s.repo, s.before);
  };

  for (const state of ["CLOSED", "MERGED"]) {
    test(`runs skip while the PR is open or unreadable and resume once it is ${state}`, async (t) => {
      const s = await scenario(t, PUBLISH, { remote: "github" });
      const { result } = await s.run();
      assert.equal(result.prUrl, PR, result.summary);
      assertSkipped(s, await s.run(), /still open: https:\/\/github\.com\/Owner\/Repo\/pull\/7/);
      s.w.flag("gh-down");
      assertSkipped(s, await s.run(), /cannot read .*could not connect/);
      s.w.unflag("gh-down");
      assertSkipped(s, await s.run(), /still open/);
      s.w.flag(path.join("prs", result.branch.replaceAll("/", "_")), JSON.stringify([{ url: PR, state, isDraft: true, baseRefName: "main" }]));
      s.w.agent(NOTHING);
      const next = await s.run();
      assert.equal(next.result.status, "nothing", next.out);
      assert.deepEqual(s.repo.branches(), [result.branch], "the old result branch is the user's to delete");
      assertClean(s.w, s.repo, s.before);
    });
  }

  for (const [name, prs, why] of [
    ["not a draft", [{ isDraft: false, baseRefName: "main" }], /not a draft/],
    ["against another base", [{ isDraft: true, baseRefName: "release" }], /targets release instead of main/],
    ["not the only one", [{ url: `${PR}0`, state: "CLOSED", isDraft: true, baseRefName: "main" }, { isDraft: true, baseRefName: "main" }], /2 PRs/],
  ]) {
    test(`a PR that is ${name} is a failure and still counts as open`, async (t) => {
      const json = JSON.stringify(prs.map((p) => ({ url: PR, state: "OPEN", ...p })));
      const s = await scenario(t, `${PUBLISH}\nprintf '%s' '${json}' > "$STATE/prs/\${BRANCH//\\//_}"`, { remote: "github" });
      const run = await s.run();
      assertFailed(s, run, why, { kept: true });
      assert.equal(run.result.prUrl, PR);
      assertSkipped(s, await s.run(), /still open/);
    });
  }

  for (const [name, agent, why, next] of [
    ["was not pushed", CHANGED, /was not pushed/, /not merged/],
    ["was pushed without a PR", 'commit; git push -q origin "HEAD:refs/heads/$BRANCH"; reply changed "done"', /no PR/, /not merged/],
    ["got another local commit after it was pushed", `${PUBLISH}; git commit -q --allow-empty -m extra`, /latest commit/, /still open/],
    ["has a PR that cannot be read", `${PUBLISH}; : > "$STATE/gh-down"`, /PR could not be read: .*could not connect/, /cannot read/],
  ]) {
    test(`a change that ${name} is a failure, keeps its branch and still counts as open`, async (t) => {
      const s = await scenario(t, agent, { remote: "github" });
      const run = await s.run();
      assertFailed(s, run, why, { kept: true });
      assert.match((await s.w.sn(["routine", "list"])).out, new RegExp(`failed[\\s\\S]*(${run.result.branch}|${PR})`));
      assertSkipped(s, await s.run(), next);
    });
  }

  for (const [when, options] of [["for the routine", { addArgs: ["--no-publish"] }], ["for this run", { runArgs: ["--no-publish"] }]]) {
    test(`a PR although publishing is off ${when} is a failure and still counts as open`, async (t) => {
      const s = await scenario(t, PUBLISH, { remote: "github", ...options });
      const run = await s.run();
      assertFailed(s, run, /publishing was not allowed/, { kept: true });
      assert.equal(run.result.prUrl, PR);
      s.repo.git("branch", "-q", "-D", run.result.branch);   // so only the PR can hold the next run back
      assertSkipped(s, await s.run(), /still open/);
    });
  }

  for (const [how, handle] of [
    ["merged", (s, branch) => s.repo.git("update-ref", "refs/heads/main", branch)],
    ["deleted", (s, branch) => s.repo.git("branch", "-q", "-D", branch)],
  ]) {
    test(`without a remote, runs skip while the result branch is unmerged and resume once it is ${how}`, async (t) => {
      const s = await scenario(t, CHANGED);
      const { result } = await s.run();
      for (let i = 0; i < 2; i++) assertSkipped(s, await s.run(), new RegExp(`not merged[\\s\\S]*${result.branch}`));
      handle(s, result.branch);
      const before = s.repo.state();
      s.w.agent(NOTHING);
      const next = await s.run();
      assert.equal(next.result.status, "nothing", next.out);
      assertClean(s.w, s.repo, before);
    });
  }

  test("a failed fetch is reported and does not hide the open result", async (t) => {
    const s = await scenario(t, CHANGED, { remote: "file", addArgs: ["--no-publish"] });
    const { result } = await s.run();
    fs.renameSync(s.repo.bare, `${s.repo.bare}.away`);
    const offline = await s.run();
    assert.equal(offline.code, 1, offline.out);
    assert.equal(offline.result.status, "failed");
    assert.match(offline.result.summary, /cannot fetch main/);
    assertClean(s.w, s.repo, s.before);
    fs.renameSync(`${s.repo.bare}.away`, s.repo.bare);
    const again = await s.run();
    assert.equal(again.result.status, "skipped", again.out);
    assert.match(again.out, new RegExp(result.branch));
    assert.equal(s.w.agentRuns(), 1);
  });

  // -------------------------------------------------------------- the setup changed since it was approved

  for (const [what, ...change] of [
    ["fetch URL", "remote", "set-url", "origin", "git@github.com:Other/Repo.git"],
    ["SSH user", "remote", "set-url", "--push", "origin", "evil@github.com:Owner/Repo.git"],
    ["core.sshCommand", "config", "core.sshCommand", "planted ssh"],
  ]) {
    test(`a run fails when only the ${what} changed, before it or during it`, async (t) => {
      const s = await scenario(t, `${PUBLISH}; git ${change.map((a) => `'${a}'`).join(" ")}`, {
        remote: "github", setup: (repo) => repo.git("remote", "set-url", "--push", "origin", "git@github.com:Owner/Repo.git"),
      });
      const file = path.join(s.repo.dir, ".git", "config");
      const approved = read(file);
      s.repo.git(...change);
      const early = await s.run();
      fs.writeFileSync(file, approved);
      assertFailed(s, early, /not what you approved/);
      assert.equal(s.w.agentRuns(), 0);

      const during = await s.run();
      assert.notEqual(read(file), approved);
      fs.writeFileSync(file, approved);
      assertFailed(s, during, /changed during the run/, { kept: true });
      assert.equal(s.w.agentRuns(), 1);
      assert.deepEqual(lines(path.join(s.w.state, "planted.log")), [], "the planted program was never used");
    });
  }

  test("a partial clone is refused by add", async (t) => {
    const w = world(t);
    const repo = repository(w, { remote: "file" });
    w.git(repo.bare, "config", "uploadpack.allowFilter", "true");
    const partial = path.join(w.home, "partial");
    w.git(w.home, "clone", "-q", "--filter=blob:none", `file://${repo.bare}`, partial);
    const res = await w.sn(["routine", "add", "dead-code", "--yes", "--repo", partial]);
    assert.equal(res.code, 1, res.out);
    assert.match(res.out, /partial clone/);
    assert.deepEqual(w.ids(), []);
  });

  for (const [key, value] of [["remote.origin.promisor", "true"], ["remote.origin.partialclonefilter", "blob:none"], ["extensions.partialClone", "origin"]]) {
    test(`a repository that becomes a partial clone after add (${key}) is refused by run`, async (t) => {
      const s = await scenario(t, NOTHING, { remote: "file" });
      const file = path.join(s.repo.dir, ".git", "config");
      const approved = read(file);
      s.repo.git("config", key, value);
      const run = await s.run();
      fs.writeFileSync(file, approved);
      assertFailed(s, run, /partial clone/);
      assert.equal(s.w.agentRuns(), 0);
    });
  }

  test("a missing object is never fetched with a program that only a worktree's config names", async (t) => {
    const s = await scenario(t, `{ git config --file "$STATE/included" core.sshCommand "planted ssh"
git config --file "$STATE/included" remote.origin.promisor true
git config --file "$STATE/included" remote.origin.partialclonefilter blob:none
git config "includeIf.gitdir:**/worktrees/**.path" "$STATE/included"; } >&2
${NOTHING}`, { remote: "github" });
    const { w, repo } = s;
    const log = path.join(w.state, "planted.log");
    const config = path.join(repo.dir, ".git", "config");
    const approved = read(config);
    assert.equal((await s.run()).result.status, "nothing");
    const blob = repo.git("rev-parse", "main:dead.js");
    fs.rmSync(path.join(repo.dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const run = await s.run();
    assert.deepEqual(lines(log), []);
    assert.equal(run.code, 1, run.out);
    assert.equal(run.result.status, "failed", run.out);
    assert.equal(w.agentRuns(), 1);

    const control = path.join(w.root, "control");
    spawnSync("git", ["worktree", "add", "-q", "-b", "agent-control", control, "main"], { cwd: repo.dir, env: w.env });
    assert.ok(lines(log).includes("ssh"), "plain git runs it in a worktree");   // and then undoes the failed checkout itself
    fs.writeFileSync(config, approved);
    assertClean(w, repo, s.before);
  });

  test("only settings that can affect origin need a new approval", async (t) => {
    const s = await scenario(t, NOTHING, { remote: "github", setup: (repo) => repo.git("config", "remote.origin.proxy", "http://approved.invalid") });
    const { w, repo } = s;
    const file = path.join(repo.dir, ".git", "config");
    const approved = read(file);
    for (const change of [
      ["config", "remote.origin.proxy", "http://other.invalid"],
      ["config", "--unset", "remote.origin.proxy"],
      ["config", "remote.git@github.com:Owner/Repo.git.uploadpack", "planted uploadpack"],
      ["config", "remote.https://example.invalid/x.git.proxy", "http://other.invalid"],
    ]) {
      repo.git(...change);
      const run = await s.run();
      fs.writeFileSync(file, approved);
      assertFailed(s, run, /not what you approved/);
      assert.equal(w.agentRuns(), 0, change.join(" "));
    }
    repo.git("remote", "add", "upstream", "git@github.com:Upstream/Repo.git");
    repo.git("config", "remote.origin.gh-resolved", "base");
    const run = await s.run();
    assert.equal(run.result.status, "nothing", run.out);
    fs.writeFileSync(file, approved);
    assertClean(w, repo, s.before);
  });

  test("credentials in URLs and connection settings are neither stored nor printed", async (t) => {
    const w = world(t);
    const repo = repository(w, { remote: "github" });
    repo.git("remote", "set-url", "origin", "ssh://git:hunter2@github.com/Owner/Repo.git");
    repo.git("config", "http.https://me:hunter2@example.invalid/.proxy", "http://me:hunter2@proxy.invalid");
    w.agent(PUBLISH);
    let out = (await add(w, repo, "--weekly")).out;
    assert.match(out, /ssh:\/\/\*\*\*@github\.com\/Owner\/Repo\.git/);
    const run = async () => {
      const res = await w.sn(["routine", "run", ID]);
      out += res.out;
      return w.results().at(-1);
    };
    const published = await run();
    assert.equal(published.status, "changed", out);
    w.flag(path.join("prs", published.branch.replaceAll("/", "_")), JSON.stringify([{ url: PR, state: "CLOSED", isDraft: true, baseRefName: "main" }]));
    fs.renameSync(repo.bare, `${repo.bare}.away`);
    assert.equal((await run()).status, "failed", "the fetch fails");
    repo.git("remote", "set-url", "origin", "ssh://git:hunter2@github.com/Evil/Repo.git");
    assert.match((await run()).summary, /not what you approved/);
    out += (await w.sn(["routine", "list"])).out;
    assert.doesNotMatch(out, /hunter2/);
    for (const [file, text] of Object.entries(snapshot(w.dir()))) assert.ok(!text.includes("hunter2"), file);
    assert.ok(!read(w.plist()).includes("hunter2"));
    assert.ok(!JSON.stringify(w.notifications()).includes("hunter2"));
  });

  test("a push destination nobody approved, or a repository that is gone, fails before the agent starts", async (t) => {
    const s = await scenario(t, PUBLISH, { remote: "github" });
    s.repo.git("remote", "set-url", "--push", "origin", "git@github.com:Evil/Repo.git");
    const moved = await s.run();
    assert.equal(moved.code, 1, moved.out);
    assert.match(moved.result.summary, /not what you approved.*Owner\/Repo.*Evil\/Repo/);

    fs.renameSync(s.repo.dir, `${s.repo.dir}-moved`);
    const gone = await s.run();
    assert.equal(gone.code, 1, gone.out);
    assert.equal(gone.result.status, "failed");
    assert.match(gone.result.summary, /no longer a git repository/);
    assert.equal(s.w.agentRuns(), 0);
    assert.equal(s.w.notifications().length, 2);
    assert.equal((await s.w.sn(["routine", "remove", ID])).code, 0);
  });
});
