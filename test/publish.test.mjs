import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { githubRepo } from "../lib/publish.mjs";
import { REPO } from "./helpers.mjs";

const SN = path.join(REPO, "sn");
const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always"];

// This machine's git and gh settings must not leak in: no user/system git config, no GH_* or git location variables.
const BASE_ENV = (() => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  for (const k of Object.keys(env)) {
    if (/^(GH_|GITHUB_|GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX|SSH|SSH_COMMAND|SSH_VARIANT)$)|^NODE_TEST_CONTEXT$/.test(k)) delete env[k];
  }
  return env;
})();

function scratch(t, prefix = "sn-publish-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const git = (cwd, ...args) => execFileSync("git", [...IDENTITY, ...args], { cwd, env: BASE_ENV, encoding: "utf8" }).trim();

// Every ref of a repository with its object: what a remote holds.
function refs(repo) {
  const out = git(repo, "for-each-ref", "--format=%(refname) %(objectname)");
  return Object.fromEntries(out.split("\n").filter(Boolean).map((l) => l.split(" ")));
}

function commit(dir, file, text, message = file) {
  fs.writeFileSync(path.join(dir, file), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
}

// A work repository cloned the usual way from a local bare remote whose default branch is defaultBranch,
// with a feature branch checked out one commit ahead.
function project(t, { defaultBranch = "main", branch = "feature/x" } = {}) {
  const root = scratch(t);
  const bare = path.join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", defaultBranch, bare);
  const work = path.join(root, "work");
  git(root, "init", "-q", "-b", defaultBranch, work);
  commit(work, "a.txt", "a\n", "init");
  git(work, "remote", "add", "origin", bare);
  git(work, "push", "-q", "origin", `HEAD:refs/heads/${defaultBranch}`);
  git(work, "fetch", "-q", "origin");
  git(work, "remote", "set-head", "origin", "--auto");
  if (branch) {
    git(work, "checkout", "-q", "-b", branch);
    commit(work, "b.txt", "b\n", "feature");
  }
  return { root, bare, work, git: (...args) => git(work, ...args), head: () => git(work, "rev-parse", "HEAD") };
}

function publish(cwd, args = [], env = {}) {
  const res = spawnSync(SN, ["publish", ...args], { cwd, env: { ...BASE_ENV, ...env }, encoding: "utf8", timeout: 60_000 });
  return { code: res.status, out: res.stdout + res.stderr };
}

// The remote gained exactly refs/heads/<branch> at <sha> and nothing else changed.
function assertOnlyBranchAdded(before, after, branch, sha) {
  assert.deepEqual(after, { ...before, [`refs/heads/${branch}`]: sha });
}

const executable = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

// PATH directories with any real gh hidden behind a directory of symlinks to everything else.
function pathWithoutGh(root) {
  return (BASE_ENV.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir, i) => {
    if (!executable(path.join(dir, "gh"))) return dir;
    const shadow = path.join(root, `path-${i}`);
    fs.mkdirSync(shadow);
    for (const name of fs.readdirSync(dir)) if (name !== "gh") fs.symlinkSync(path.join(dir, name), path.join(shadow, name));
    return shadow;
  });
}

// GitHub-style remotes served locally: ssh to github.com runs git receive-pack/upload-pack under <root>/ssh,
// and a fake gh records its arguments and the GH_REPO/GH_HOST it saw.
function github(t, p, { fetchUrl = "git@github.com:fetch-owner/fetch-repo.git", pushUrl = "git@github.com:Owner/Repo.git", gh = true } = {}) {
  const tools = scratch(t, "sn-publish-tools-");
  const sshRoot = path.join(tools, "ssh");
  const repoAt = (url) => path.join(sshRoot, url.replace(/^[^:]*:/, ""));
  for (const url of new Set([fetchUrl, pushUrl])) {
    git(tools, "init", "-q", "--bare", "-b", "main", repoAt(url));
    p.git("push", "-q", repoAt(url), "main:refs/heads/main");
  }
  const bin = path.join(tools, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "fake-ssh"), [
    "#!/bin/sh",
    'for last; do :; done',
    'cd "$FAKE_SSH_ROOT" || exit 1',
    'case "$last" in',
    '  "git-receive-pack "*|"git-upload-pack "*) exec sh -c "git ${last#git-}" ;;',
    "esac",
    "exit 1",
    "",
  ].join("\n"), { mode: 0o755 });
  const log = path.join(tools, "gh.log");
  if (gh) {
    fs.writeFileSync(path.join(bin, "gh"), [
      "#!/bin/sh",
      `{ printf 'ENV GH_REPO=%s GH_HOST=%s\\n' "\${GH_REPO-unset}" "\${GH_HOST-unset}"; for a; do printf 'ARG %s\\n' "$a"; done; } >> "$GH_LOG"`,
      'exit "${FAKE_GH_EXIT:-0}"',
      "",
    ].join("\n"), { mode: 0o755 });
  }
  p.git("remote", "set-url", "origin", fetchUrl);
  p.git("remote", "set-url", "--push", "origin", pushUrl);
  return {
    push: repoAt(pushUrl),
    fetch: repoAt(fetchUrl),
    env: {
      PATH: [bin, ...pathWithoutGh(tools)].join(path.delimiter),
      GIT_SSH_COMMAND: path.join(bin, "fake-ssh"), GIT_SSH_VARIANT: "simple", FAKE_SSH_ROOT: sshRoot, GH_LOG: log,
      GH_REPO: "attacker/elsewhere", GH_HOST: "evil.example",
    },
    calls: () => {
      if (!fs.existsSync(log)) return [];
      const calls = [];
      for (const line of fs.readFileSync(log, "utf8").split("\n").filter(Boolean)) {
        if (line.startsWith("ENV ")) calls.push({ env: line.slice(4), args: [] });
        else calls.at(-1).args.push(line.slice(4));
      }
      return calls;
    },
  };
}

// ---------------------------------------------------------------- pure git, any host

test("a feature branch is pushed to a non-GitHub remote as refs/heads/<branch> only, and the PR step is skipped", (t) => {
  const p = project(t);
  const before = refs(p.bare);
  const res = publish(p.work);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /Pushed HEAD to origin \(.*remote\.git\) as feature\/x\./);
  assert.match(res.out, /^PR step skipped: the push URL is not a GitHub repository\.$/m);
  assertOnlyBranchAdded(before, refs(p.bare), "feature/x", p.head());

  const again = publish(p.work, ["--no-pr"]);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /^PR step skipped: --no-pr was given\.$/m);
});

test("push.followTags and submodule recursion do not publish tags or submodule commits", (t) => {
  const p = project(t);
  const subBare = path.join(p.root, "sub.git");
  git(p.root, "init", "-q", "--bare", "-b", "main", subBare);
  const seed = path.join(p.root, "sub-seed");
  git(p.root, "init", "-q", "-b", "main", seed);
  commit(seed, "s.txt", "s\n", "sub init");
  git(seed, "push", "-q", subBare, "HEAD:refs/heads/main");
  p.git("submodule", "add", "-q", subBare, "sub");
  p.git("commit", "-qm", "add submodule");
  const sub = path.join(p.work, "sub");
  git(sub, "config", "protocol.file.allow", "always");
  git(sub, "checkout", "-q", "-b", "feature/x");   // a HEAD refspec recurses only when the submodule is on the same branch
  commit(sub, "s2.txt", "s2\n", "unpublished submodule commit");
  p.git("add", "sub");
  p.git("commit", "-qm", "bump submodule");
  p.git("tag", "-a", "v1", "-m", "release v1");
  p.git("config", "push.followTags", "true");
  p.git("config", "submodule.recurse", "true");
  p.git("config", "push.recurseSubmodules", "on-demand");
  p.git("config", "protocol.file.allow", "always");

  const before = refs(p.bare);
  const subBefore = refs(subBare);
  const res = publish(p.work);
  assert.equal(res.code, 0, res.out);
  assertOnlyBranchAdded(before, refs(p.bare), "feature/x", p.head());
  assert.deepEqual(refs(subBare), subBefore, "the submodule remote is untouched");

  // Control: the same configuration makes a plain push publish the tag and a new submodule commit.
  const subHead = commit(sub, "s3.txt", "s3\n", "another unpublished submodule commit");
  p.git("add", "sub");
  p.git("commit", "-qm", "bump submodule again");
  p.git("push", "-q", "origin", "HEAD:refs/heads/control");
  assert.ok(refs(p.bare)["refs/tags/v1"], "push.followTags would have pushed the tag");
  assert.ok(Object.values(refs(subBare)).includes(subHead), "submodule recursion would have pushed the submodule");
});

test("detached HEAD, main, master, the default branch and the base are refused without pushing", (t) => {
  const p = project(t);
  const before = refs(p.bare);
  const refused = (args, why) => {
    const res = publish(p.work, args);
    assert.equal(res.code, 1, res.out);
    assert.match(res.out, why);
    assert.deepEqual(refs(p.bare), before, res.out);
  };

  p.git("checkout", "-q", "--detach");
  refused([], /HEAD is detached; check out the feature branch to publish/);
  for (const branch of ["main", "master"]) {
    p.git("checkout", "-q", "-B", branch);
    refused(["--no-pr"], new RegExp(`refusing to publish ${branch}:`));
  }
  p.git("checkout", "-q", "feature/x");
  p.git("branch", "-D", "main", "master");   // case-insensitive file systems cannot hold main and MAIN side by side
  for (const branch of ["MAIN", "Master"]) {
    p.git("checkout", "-q", "-b", branch);
    refused([], new RegExp(`refusing to publish ${branch}:`));
  }
  p.git("checkout", "-q", "-b", "develop");
  for (const base of ["develop", "DEVELOP", "Develop"]) refused(["--base", base], /refusing to publish develop: .*the base \(/);
});

test("the remote's default branch is refused, from origin/HEAD or else from what the remote reports, in any case", (t) => {
  const p = project(t, { defaultBranch: "trunk" });
  const before = refs(p.bare);
  p.git("checkout", "-q", "trunk");
  let res = publish(p.work);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /the default branch of origin \(trunk\)/);

  p.git("remote", "set-head", "origin", "-d");   // no local origin/HEAD: ask the remote
  res = publish(p.work);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /the default branch of origin \(trunk\)/);

  p.git("checkout", "-q", "feature/x");
  p.git("branch", "-D", "trunk");
  p.git("checkout", "-q", "-b", "TRUNK");
  res = publish(p.work);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /refusing to publish TRUNK/);
  assert.deepEqual(refs(p.bare), before);

  p.git("checkout", "-q", "feature/x");
  res = publish(p.work);
  assert.equal(res.code, 0, res.out);
  assertOnlyBranchAdded(before, refs(p.bare), "feature/x", p.head());
});

test("an unknown default branch fails closed", (t) => {
  const p = project(t);
  p.git("remote", "set-head", "origin", "-d");
  git(p.bare, "update-ref", "--no-deref", "HEAD", git(p.bare, "rev-parse", "refs/heads/main"));   // the remote's HEAD names no branch
  const before = refs(p.bare);
  const res = publish(p.work, ["--no-pr"]);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /cannot establish the default branch of origin's push destination \(.*remote\.git\)/);
  assert.deepEqual(refs(p.bare), before);
});

test("with identical fetch and push URLs the cached origin/HEAD decides the default branch", (t) => {
  const p = project(t);
  p.git("update-ref", "refs/remotes/origin/develop", "main");
  p.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");   // the remote itself still says main
  p.git("checkout", "-q", "-b", "develop");
  const before = refs(p.bare);
  const res = publish(p.work, ["--no-pr"]);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /the default branch of origin \(develop\)/);
  assert.deepEqual(refs(p.bare), before);
});

test("a push URL that differs from the fetch URL is judged by the push destination's own default branch", (t) => {
  const p = project(t);   // fetch: remote.git, default main, cached as origin/HEAD
  const push = path.join(p.root, "push.git");
  git(p.root, "init", "-q", "--bare", "-b", "trunk", push);
  p.git("push", "-q", push, "main:refs/heads/trunk");
  p.git("remote", "set-url", "--push", "origin", push);
  const fetchBefore = refs(p.bare);
  const pushBefore = refs(push);

  p.git("checkout", "-q", "-b", "trunk");
  let res = publish(p.work, ["--no-pr"]);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /refusing to publish trunk: .*the default branch of origin \(trunk\)/);
  assert.deepEqual(refs(push), pushBefore);

  p.git("checkout", "-q", "feature/x");
  res = publish(p.work, ["--no-pr"]);
  assert.equal(res.code, 0, res.out);
  assertOnlyBranchAdded(pushBefore, refs(push), "feature/x", p.head());
  assert.deepEqual(refs(p.bare), fetchBefore, "the fetch repository is not the destination");

  git(push, "update-ref", "--no-deref", "HEAD", git(push, "rev-parse", "refs/heads/trunk"));   // destination default unknown
  commit(p.work, "c.txt", "c\n");
  const published = refs(push);
  res = publish(p.work, ["--no-pr"]);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /cannot establish the default branch of origin's push destination \(.*push\.git\)/);
  assert.deepEqual(refs(push), published, "the known origin/HEAD of the fetch URL is not used");
});

test("a remote with two push URLs or a mirror remote is refused without pushing", (t) => {
  const p = project(t);
  const other = path.join(p.root, "other.git");
  git(p.root, "init", "-q", "--bare", "-b", "main", other);
  const before = refs(p.bare);
  p.git("remote", "set-url", "--add", "--push", "origin", p.bare);
  p.git("remote", "set-url", "--add", "--push", "origin", other);
  let res = publish(p.work, ["--no-pr"]);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /remote origin has 2 push URLs; sn publish needs exactly one/);
  assert.deepEqual(refs(p.bare), before);
  assert.deepEqual(refs(other), {});

  p.git("config", "--unset-all", "remote.origin.pushurl");
  p.git("config", "remote.origin.mirror", "true");
  res = publish(p.work, ["--no-pr"]);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /remote origin is a mirror remote; sn publish refuses it/);
  assert.deepEqual(refs(p.bare), before);
});

test("a configured push refspec cannot redirect the push to main", (t) => {
  const p = project(t);
  p.git("config", "remote.origin.push", "HEAD:refs/heads/main");
  const before = refs(p.bare);
  const res = publish(p.work);
  assert.equal(res.code, 0, res.out);
  assertOnlyBranchAdded(before, refs(p.bare), "feature/x", p.head());
});

test("sn publish never forces: a diverged remote branch makes it fail and stay unchanged", (t) => {
  const p = project(t);
  p.git("checkout", "-q", "-b", "other", "main");
  const diverged = commit(p.work, "c.txt", "c\n", "someone else's work");
  p.git("push", "-q", "origin", "HEAD:refs/heads/feature/x");
  p.git("checkout", "-q", "feature/x");
  const before = refs(p.bare);
  const res = publish(p.work, ["--no-pr"]);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /git push to origin \(.*\) failed/);
  assert.deepEqual(refs(p.bare), before);
  assert.equal(before["refs/heads/feature/x"], diverged);
});

test("--remote picks another remote; a missing remote or a work dir outside git fails with exit 1", (t) => {
  const p = project(t);
  const fork = path.join(p.root, "fork.git");
  git(p.root, "init", "-q", "--bare", "-b", "main", fork);
  p.git("remote", "add", "fork", fork);
  p.git("push", "-q", "fork", "main:refs/heads/main");
  p.git("fetch", "-q", "fork");
  p.git("remote", "set-head", "fork", "--auto");
  const originBefore = refs(p.bare);
  const forkBefore = refs(fork);
  const res = publish(p.work, ["--remote", "fork"]);
  assert.equal(res.code, 0, res.out);
  assertOnlyBranchAdded(forkBefore, refs(fork), "feature/x", p.head());
  assert.deepEqual(refs(p.bare), originBefore);

  const missing = publish(p.work, ["--remote", "nowhere"]);
  assert.equal(missing.code, 1, missing.out);
  assert.match(missing.out, /remote nowhere is not configured/);
  const outside = publish(scratch(t));
  assert.equal(outside.code, 1, outside.out);
  assert.match(outside.out, /sn publish must run inside a git work tree/);
});

test("bad usage exits 2 before anything is pushed", (t) => {
  const p = project(t);
  const before = refs(p.bare);
  for (const args of [["--remote=-x"], ["--remote=https://example.com/o/r.git"], ["--remote=../r"], ["--base=-f"], ["--base=a..b"], ["--base=a b"],
    ["--title="], ["--title=  "], ["--body-file=missing.md"], ["--body-file=."], ["--force"], ["--tags"], ["extra"], ["--remote"]]) {
    const res = publish(p.work, args);
    assert.equal(res.code, 2, `${args.join(" ")}\n${res.out}`);
  }
  assert.deepEqual(refs(p.bare), before);
});

// ---------------------------------------------------------------- the draft PR step on GitHub

test("on a GitHub push URL a draft PR is opened on the repository the push URL names, never GH_REPO/GH_HOST or the fetch URL", (t) => {
  const p = project(t);
  const gh = github(t, p);
  fs.writeFileSync(path.join(p.work, "pr.md"), "body\n");
  const pushBefore = refs(gh.push);
  const fetchBefore = refs(gh.fetch);
  const res = publish(p.work, ["--title=-R other/repo", "--body-file", "pr.md", "--base", "main"], gh.env);
  assert.equal(res.code, 0, res.out);
  assertOnlyBranchAdded(pushBefore, refs(gh.push), "feature/x", p.head());
  assert.deepEqual(refs(gh.fetch), fetchBefore, "the fetch URL's repository is not the destination");
  assert.deepEqual(gh.calls(), [{
    env: "GH_REPO=unset GH_HOST=unset",
    args: ["pr", "create", "--draft", "--repo=github.com/Owner/Repo", "--base=main", "--head=feature/x", "--title=-R other/repo", `--body-file=${path.join(p.work, "pr.md")}`],
  }]);
  assert.doesNotMatch(res.out, /PR step skipped/);
});

test("the base defaults to the push destination's default branch", (t) => {
  const p = project(t);
  const gh = github(t, p);
  git(gh.push, "update-ref", "refs/heads/develop", "refs/heads/main");
  git(gh.push, "symbolic-ref", "HEAD", "refs/heads/develop");   // origin/HEAD (from the fetch URL) still says main
  fs.writeFileSync(path.join(p.work, "pr.md"), "body\n");
  const res = publish(p.work, ["--title", "t", "--body-file", "pr.md"], gh.env);
  assert.equal(res.code, 0, res.out);
  assert.ok(gh.calls()[0].args.includes("--base=develop"), JSON.stringify(gh.calls()));
});

test("a repository named .github reaches the draft PR step", (t) => {
  const p = project(t);
  const gh = github(t, p, { pushUrl: "git@github.com:owner/.github.git" });
  fs.writeFileSync(path.join(p.work, "pr.md"), "body\n");
  const res = publish(p.work, ["--title", "t", "--body-file", "pr.md"], gh.env);
  assert.equal(res.code, 0, res.out);
  assert.equal(refs(gh.push)["refs/heads/feature/x"], p.head());
  assert.equal(gh.calls().length, 1);
  assert.ok(gh.calls()[0].args.includes("--repo=github.com/owner/.github"), JSON.stringify(gh.calls()));
});

test("a missing title or body file is a usage error before pushing; --no-pr and a missing gh skip the PR step", (t) => {
  const p = project(t);
  const gh = github(t, p);
  fs.writeFileSync(path.join(p.work, "pr.md"), "body\n");
  const before = refs(gh.push);
  for (const args of [[], ["--title", "t"], ["--body-file", "pr.md"]]) {
    const res = publish(p.work, args, gh.env);
    assert.equal(res.code, 2, res.out);
    assert.match(res.out, /--title and --body-file are required to open the draft PR \(or pass --no-pr\)/);
    assert.deepEqual(refs(gh.push), before, args.join(" "));
  }
  assert.deepEqual(gh.calls(), []);

  const noPr = publish(p.work, ["--no-pr"], gh.env);
  assert.equal(noPr.code, 0, noPr.out);
  assert.match(noPr.out, /^PR step skipped: --no-pr was given\.$/m);
  assertOnlyBranchAdded(before, refs(gh.push), "feature/x", p.head());
  assert.deepEqual(gh.calls(), []);

  const q = project(t);
  const noGh = github(t, q, { gh: false });
  const res = publish(q.work, [], noGh.env);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /^PR step skipped: gh is not on PATH\.$/m);
  assert.equal(refs(noGh.push)["refs/heads/feature/x"], q.head());
});

test("a failing gh exits 1 and says the branch was pushed", (t) => {
  const p = project(t);
  const gh = github(t, p);
  fs.writeFileSync(path.join(p.work, "pr.md"), "body\n");
  const res = publish(p.work, ["--title", "t", "--body-file", "pr.md"], { ...gh.env, FAKE_GH_EXIT: "1" });
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /pushed feature\/x, but gh pr create failed .*open the draft PR on github\.com\/Owner\/Repo by hand/);
  assert.equal(refs(gh.push)["refs/heads/feature/x"], p.head());
  assert.equal(gh.calls().length, 1);
});

test("only well-formed GitHub push URLs bind a PR destination", () => {
  for (const [url, repo] of [
    ["https://github.com/o/r.git", "github.com/o/r"],
    ["https://user:token@github.com/o/r", "github.com/o/r"],
    ["https://GitHub.com/O/R.git/", "github.com/O/R"],
    ["ssh://git@github.com:22/o/r.git", "github.com/o/r"],
    ["git@github.com:o/r.git", "github.com/o/r"],
    ["git@github.com:owner/.github.git", "github.com/owner/.github"],
    ["https://github.com/o/r.js", "github.com/o/r.js"],
    ["https://acme.ghe.com/team/app.git", "acme.ghe.com/team/app"],
  ]) assert.equal(githubRepo(url), repo, url);
  for (const url of ["https://gitlab.com/o/r.git", "https://github.com.evil.example/o/r", "https://evil.example/github.com/o/r", "https://github.com/o",
    "https://github.com/o/r/extra", "https://github.com/-R/r", "https://github.com/o/--repo=x", "/srv/git/r.git", "file:///github.com/o/r", "git@gitlab.com:o/r.git",
    "https://github.com/o/.", "https://github.com/o/..", "https://github.com/o/..git", "git@github.com:o/...git", "git@github.com:o/.git", "https://github.com/../r"]) {
    assert.equal(githubRepo(url), null, url);
  }
});
