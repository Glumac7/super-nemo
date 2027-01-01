import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findVerdict, missing, modeFromSpawns, policy, publishDir, publishes, register, repoRoot, required, subagentPublishes, score, securityNote, treeOf, writesFiles, writeTargets } from "../lib/gate.mjs";
import { REPO } from "./helpers.mjs";

// The gate's git must not see this machine's git settings (push.default, push remotes, ...).
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";

const blocked = (...a) => policy(...a)?.block === true;

test("write targets include edit patch headers, ast_edit paths and write paths", () => {
  assert.deepEqual(writeTargets("edit", { input: "[src/a.ts#AB12]\n+x\n*** Update File: src/b.ts\n*** Move to: src/c.ts" }).sort(), ["src/a.ts", "src/b.ts", "src/c.ts"]);
  assert.deepEqual(writeTargets("ast_edit", { paths: ["src/x.ts"] }), ["src/x.ts"]);
  assert.deepEqual(writeTargets("write", { path: "[src/y.ts#TAG]" }), ["src/y.ts"]);
  assert.deepEqual(writeTargets("write", { path: "agent://1" }), []);
  assert.deepEqual(writeTargets("read", { path: "src/a.ts" }), []);
});

test("ownership: tester writes only tests/fixtures, nemo-implementer owns code and tests, the critical implementer never writes tests", () => {
  assert.ok(blocked("nemo-tester", "write", { path: "src/app.ts" }));
  assert.ok(!blocked("nemo-tester", "write", { path: "/tmp/target/test/app.test.ts" }));
  assert.ok(!blocked("nemo-tester", "write", { path: "test/fixtures/data.json" }));
  for (const p of ["src/__tests__/a.test.ts", "tests/test_auth.py", "pkg/x_test.go", "e2e/login.spec.ts"]) {
    assert.ok(!blocked("nemo-implementer", "edit", { input: `[${p}#AB]` }), `NORMAL implementer: ${p}`);
    assert.ok(blocked("nemo-implementer-critical", "edit", { input: `[${p}#AB]` }), `CRITICAL implementer: ${p}`);
    assert.ok(blocked("nemo-implementer-critical", "write", { path: p }), `CRITICAL implementer: ${p}`);
  }
  assert.ok(blocked("nemo-implementer-critical", "ast_edit", { paths: ["src/app.ts", "test/app.test.ts"] }), "one test among several targets");
  for (const agent of ["nemo-implementer", "nemo-implementer-critical"]) assert.ok(!blocked(agent, "write", { path: "src/app.ts" }), agent);
  assert.ok(!blocked("", "write", { path: "test/app.test.ts" }), "the orchestrator writes LIGHT tests");
});

// The edit tool's patch format. The header is put together here so that no line of this file is one itself.
const openHeader = (p) => `${"@@"}:open ${p}`;
const patchOf = (...files) => files.map((p) => [openHeader(p), `${"@@"}:find`, "old", `${"@@"}:rep`, "new"].join("\n")).join("\n");

test("ownership holds for the edit tool's open-header patches, in every file section", () => {
  for (const p of ["src/app.ts", "lib/a b.js", "[src/app.ts#AB12]"]) {
    assert.ok(blocked("nemo-tester", "edit", { input: patchOf(p) }), `tester: ${p}`);
    assert.ok(blocked("nemo-tester", "edit", { input: patchOf("test/a.test.ts", p) }), `tester, second section: ${p}`);
    assert.ok(!blocked("nemo-implementer-critical", "edit", { input: patchOf(p) }), `critical implementer: ${p}`);
  }
  for (const p of ["test/a.test.ts", "src/__tests__/a.ts", "tests/test_auth.py"]) {
    assert.ok(!blocked("nemo-tester", "edit", { input: patchOf(p) }), `tester: ${p}`);
    assert.ok(blocked("nemo-implementer-critical", "edit", { input: patchOf(p) }), `critical implementer: ${p}`);
    assert.ok(blocked("nemo-implementer-critical", "edit", { input: patchOf("src/app.ts", p) }), `critical implementer, second section: ${p}`);
    assert.ok(!blocked("nemo-implementer", "edit", { input: patchOf("src/app.ts", p) }), `NORMAL implementer: ${p}`);
  }
  assert.ok(blocked("nemo-tester", "edit", { input: patchOf("src/app.ts").replaceAll("\n", "\r\n") }), "CRLF patch");
  assert.ok(blocked("", "edit", { input: patchOf(".env") }), "secret files stay closed to everyone");
  assert.deepEqual(writeTargets("edit", { input: patchOf("src/a.ts", "test/b.test.ts", "src/a.ts") }), ["src/a.ts", "test/b.test.ts"]);
  assert.deepEqual(writeTargets("edit", { input: `${patchOf("test/a.test.ts")}\n\\${openHeader("src/b.ts")}` }), ["test/a.test.ts"], "an escaped header is text");
});

test("open headers the edit tool also accepts, with extra spaces or a quoted path, name the same file", () => {
  for (const spelled of [(p) => `  ${p}`, (p) => `"${p}"`]) {
    assert.deepEqual(writeTargets("edit", { input: patchOf(spelled("src/a.ts")) }), ["src/a.ts"], spelled("src/a.ts"));
    assert.ok(blocked("nemo-implementer-critical", "edit", { input: patchOf(spelled("tests/helper.py")) }), spelled("tests/helper.py"));
    assert.ok(!blocked("nemo-tester", "edit", { input: patchOf(spelled("tests/helper.py")) }), spelled("tests/helper.py"));
    assert.ok(blocked("", "edit", { input: patchOf(spelled(".env")) }), spelled(".env"));
  }
});

test("the new name of a moved file obeys ownership and the secret-file rule, in hashline and edits form", () => {
  const moves = (from, to) => [{ input: `[${from}#AB12]\nMV ${to}` }, { input: `[${from}#AB12]\n  MV "${to}"  ` }, { input: `[lib/x.test.js#AB12]\n+x\n[${from}#AB12]\nMV ${to}` }, { path: from, edits: [{ op: "update", rename: to }] }, { path: from, edits: [{ op: "update" }, { rename: to }] }];
  for (const input of moves("test/a.test.js", "lib/gate.mjs")) {
    assert.ok(blocked("nemo-tester", "edit", input), `tester: ${JSON.stringify(input)}`);
    assert.ok(writeTargets("edit", input).includes("lib/gate.mjs"), JSON.stringify(input));
  }
  for (const input of moves("test/a.test.js", "test/b.test.js")) assert.ok(!blocked("nemo-tester", "edit", input), `tester, test to test: ${JSON.stringify(input)}`);
  for (const input of moves("src/a.js", "test/a.test.js")) assert.ok(blocked("nemo-implementer-critical", "edit", input), `critical implementer: ${JSON.stringify(input)}`);
  for (const input of moves("config.txt", ".env")) assert.ok(blocked("", "edit", input), `secret file: ${JSON.stringify(input)}`);
  assert.ok(!blocked("nemo-tester", "edit", { input: `${patchOf("test/a.test.js")}\nMV lib/gate.mjs` }), "MV is text in a patch without hashline headers");
});

test("the files an edit names are found in bounded time behind long runs of spaces, tabs or tags", () => {
  const inputs = [" ", "\t", " \t"].flatMap((unit) => {
    const run = unit.repeat(200_000 / unit.length);
    return [openHeader(`a${run}x`), openHeader(`${run}x`), `*** Update File: a${run}x`, `*** Move to: a${run}x`, `[a#T]\nMV a${run}x`, `[a#T]\n${run}x`].map((input) => ({ input }));
  });
  for (const input of [...inputs, { path: `[${"#".repeat(200_000)}` }, { path: `[a${"#]".repeat(100_000)}x` }]) {
    const start = performance.now();
    writeTargets("edit", input);
    const ms = Math.round(performance.now() - start);
    assert.ok(ms < 2000, `${JSON.stringify(input).slice(0, 40)}: took ${ms} ms`);
  }
});

test("an open-header edit starts a gate run, is judged by the real path and gets the security note", (t) => {
  const { dir } = repo(t);
  const omp = fakeOmp();
  const runs = new Map();
  register(omp.pi, { runs, impeccable: null });
  const main = { cwd: dir, agent: { kind: "main", name: "main" } };
  const edit = (input, ctx) => omp.emit("tool_call", { toolName: "edit", input: { input } }, ctx);
  const tester = { cwd: dir, agent: { kind: "sub", id: "T", name: "nemo-tester" } };
  assert.equal(edit(patchOf("test/../a.js"), tester)?.block, true, "a path that only passes through test/");
  assert.equal(edit(patchOf(path.join(dir, "a.js")), tester)?.block, true, "an absolute path");
  assert.equal(runs.size, 0, "a refused edit starts nothing");

  const note = edit(`${patchOf("a.js")}\neval(input);`, main);
  assert.notEqual(note?.block, true);
  assert.match(note?.additionalContext ?? "", /this edit to a\.js adds `eval\(`/);
  assert.deepEqual([...runs.keys()], [dir]);
  fs.writeFileSync(path.join(dir, "a.js"), SMALL);
  assert.match(omp.emit("session_stop", {}, main)?.reason ?? "", /nemo-quality: no verdict yet/);
  assert.match(omp.emit("tool_call", { toolName: "bash", input: { command: "git push -u origin work" } }, main)?.reason ?? "", /publication waits/);
});

test("read-only reviewers cannot change files through bash", () => {
  for (const cmd of ["echo x > a.txt", "sed -i '' s/a/b/ f", "git commit -m x", "npm install left-pad", "rm -rf dist", "cp a b"]) {
    assert.ok(blocked("nemo-qa", "bash", { command: cmd }), cmd);
  }
  for (const cmd of ["npm test 2>&1 | tail -5", "git diff --stat", "node --test > /dev/null", "rg foo src"]) {
    assert.ok(!blocked("nemo-performance", "bash", { command: cmd }), cmd);
  }
  assert.ok(!blocked("nemo-implementer", "bash", { command: "echo x > a.txt" }), "authors may write");
});

// Whether nemo-qa or nemo-performance is refused a command, with a repository below /tmp as the one under review.
function shellRule(t) {
  const repoDir = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "sn-repo-"));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  withEnv(t, "TMPDIR", "/var/folders/xx/T/");
  const omp = fakeOmp();
  register(omp.pi, { runs: new Map(), impeccable: null });
  const refused = (command, agent = "nemo-qa") => omp.emit("tool_call", { toolName: "bash", input: { command } }, { cwd: repoDir, agent: { kind: "sub", id: agent, name: agent } })?.block === true;
  return { repoDir, refused };
}

test("read-only reviewers are refused writes below temp too", (t) => {
  const { repoDir, refused } = shellRule(t);
  for (const cmd of [
    "mkdir -p /tmp/w/x && cp -R src /tmp/w/x", `cp -R ${repoDir} /tmp/w`, "touch /private/tmp/w", "touch /var/folders/xx/w", "touch \"$TMPDIR/w\"", "echo x > \"/tmp/w\"",
    "npm test > /tmp/w.log 2>&1", "npm test &> /tmp/w.log", "echo x | tee -a /tmp/w", "rm -rf /tmp/b", "ln -s /usr/lib /tmp/w", "rsync -a src/ /tmp/w/",
  ]) for (const agent of ["nemo-qa", "nemo-performance"]) assert.ok(refused(cmd, agent), `${agent}: ${cmd}`);
});

test("a redirect of both streams and rsync are writes", (t) => {
  const { refused } = shellRule(t);
  for (const cmd of ["npm test &> out.log", "npm test &>out.log", "npm test &>> out.log", "rsync -a --delete src/ dist/"]) {
    for (const agent of ["nemo-qa", "nemo-performance"]) assert.ok(refused(cmd, agent), `${agent}: ${cmd}`);
  }
  for (const cmd of ["npm test &> /dev/null", "npm test &>/dev/null", "npm test > /dev/null 2>&1"]) assert.ok(!refused(cmd), cmd);
});

test("whether a 400 KB command writes is found in bounded time", () => {
  for (const unit of ["git ", "git -C ", "git -c a=b ", "git -C \"", "git --a=", "-C /tmp ", "&> ", "=>", "rsync"]) {
    const start = performance.now();
    assert.equal(writesFiles(`git ${unit.repeat(Math.ceil(400_000 / unit.length))}`), false, unit);
    const ms = Math.round(performance.now() - start);
    assert.ok(ms < 2000, `${unit}: took ${ms} ms`);
  }
});

test("arrow functions and comparisons are not writes", (t) => {
  const { refused } = shellRule(t);
  for (const cmd of ["node -e \"[1].map(x => x + 1)\"", "node -e '[1].map(x=>x)'", "node -e 'process.exit(1 >= 0 ? 0 : 1)'"]) assert.ok(!refused(cmd), cmd);
});

test("read-only reviewers are refused every other write", (t) => {
  const { repoDir, refused } = shellRule(t);
  for (const cmd of [
    // relative, outside temp, the temp root itself
    "echo x > a.txt", "cd /tmp/w && echo x > f", "cp /tmp/w src/", "touch /etc/w", "touch /tmpfile", "rm -rf /tmp", "rm -rf /tmp/",
    // not literal
    "rm -rf /tmp/../etc/w", "rm -rf /tmp/*", "touch /tmp/{a,b}", "touch ~/w", "touch $OUT/w", "touch \"$OUT/w\"", "touch /tmp/$X", "touch \"$(mktemp -d)/w\"", "touch /tmp/`id`", "touch /tmp/a\\ b",
    "TMPDIR=/etc touch $TMPDIR/w", "export TMPDIR=/etc; touch $TMPDIR/w",
    // the repository, although it lies below temp
    `echo x > ${repoDir}/a.js`, `rm -rf ${repoDir}`, `cp /tmp/w ${repoDir}/a.js`, `touch ${repoDir.replace(/^\/private/, "")}/a.js`,
    // one bad write among good ones
    "touch /tmp/w; rm a.js", "touch /tmp/w\nrm a.js", "touch /tmp/w && git add -A", "rm /tmp/w a.js", "echo x | tee /tmp/w a.js", "touch /tmp/w > a.js", "mv a.js /tmp/w", "bash -c 'rm a.js' > /tmp/w",
    // options and commands that write elsewhere or are not on the list
    "cp -t src /tmp/w", "rsync -a --remove-source-files src/ /tmp/w/", "ln a.js /tmp/w", "sed -i s/a/b/ /tmp/w", "npm install left-pad > /tmp/w", "echo x &> a.js", "echo x >| a.js",
  ]) assert.ok(refused(cmd), cmd);
});

test("git writes with options before the subcommand are refused to read-only reviewers", (t) => {
  const { refused } = shellRule(t);
  for (const cmd of ["git -C /tmp/w commit -m x", "git -C . add -A", "git -c a.b=c commit -m x", "git --no-pager checkout main"]) assert.ok(refused(cmd), cmd);
  for (const cmd of ["git -C /tmp/w log --oneline", "git -C . diff --stat", "git --no-pager show HEAD"]) assert.ok(!refused(cmd), cmd);
});

test("secrets are never read or written; example files are fine", () => {
  assert.ok(blocked("", "read", { path: ".env" }));
  assert.ok(blocked("nemo-quality", "grep", { pattern: "KEY", path: "config/.env.production" }));
  assert.ok(blocked("", "bash", { command: "cat .env.local | head" }));
  assert.ok(blocked("", "read", { path: "keys/server.pem" }));
  assert.ok(blocked("nemo-implementer", "write", { path: ".env" }));
  assert.ok(!blocked("", "read", { path: ".env.example" }));
  assert.ok(!blocked("", "read", { path: "src/environment.ts" }));
});

test("risky edits get a security note, tests do not", () => {
  assert.match(securityNote("write", { path: "src/a.js", content: "el.innerHTML = html" }), /innerHTML/);
  assert.match(securityNote("edit", { input: "[app.py#AB]\n+subprocess.run(cmd, shell=True)" }), /shell=True/);
  assert.equal(securityNote("write", { path: "src/a.js", content: "const x = 1" }), null);
  assert.equal(securityNote("write", { path: "test/a.test.js", content: "eval(x)" }), null);
  for (const content of ["const m = RE.exec(line);", "const m = /a+/g.exec(line);", "while ((m = re.exec(s))) n++;", "namePattern.exec(s)"]) {
    assert.equal(securityNote("write", { path: "src/a.js", content }), null, content);
  }
  for (const content of ["db.exec(sql)", "cp.exec(cmd)", "exec(cmd)", "const m = RE.exec(line); cp.exec(m[1])"]) {
    assert.match(securityNote("write", { path: "src/a.js", content }) ?? "", /exec\(/, content);
  }
});

test("risk floor follows the verify-gate scoring", () => {
  assert.equal(score(["src/auth/session.ts"], 5, "+x", "").floor, "CRITICAL");
  assert.equal(score(["src/a.ts"], 5, "+eval(input)", "").floor, "CRITICAL");
  assert.equal(score(["package.json"], 2, "+x", "").floor, "NORMAL");
  assert.equal(score(["src/a.ts"], 4, "+x", "-  throw new Error('bad')").floor, "NORMAL");
  assert.equal(score(["src/a.ts"], 4, "+x", "").floor, "LIGHT");
  assert.equal(score(["README.md"], 300, "+x", "").floor, "LIGHT");
  assert.equal(score(["src/a.ts"], 4, "+} catch (e) {}", "").errorHandling, true);
});

test("missing gates by mode, receipts and code state", () => {
  const run = (spawned, receipts) => ({ spawned: new Set(spawned), receipts });
  const low = { floor: "LIGHT", reasons: [], errorHandling: false };
  assert.deepEqual(missing(run([], [{ agent: "nemo-quality", verdict: "FIX_REQUIRED", tree: "t0" }]), low, "t1").items, []);
  assert.deepEqual(missing(run([], []), low, "t1").items, ["nemo-quality: no verdict yet"]);

  const normal = ["nemo-implementer", "reviewer"];
  const pass = (agent, tree = "t1") => ({ agent, verdict: "PASS", tree });
  const all = [pass("nemo-quality", "t0"), pass("nemo-qa")];
  assert.deepEqual(missing(run(normal, all), low, "t1"), { mode: "NORMAL", items: [] });
  assert.match(missing(run(normal, all), low, "t2").items.join(), /every PASS was for an earlier code state/);
  assert.match(missing(run(normal, [...all, { agent: "nemo-qa", verdict: "FIX_REQUIRED", tree: "t1" }]), low, "t1").items.join(), /nemo-qa: last verdict FIX_REQUIRED/);
  assert.match(missing(run(normal, all), { ...low, errorHandling: true }, "t1").items.join(), /nemo-failures: no verdict/);

  const floor = missing(run([], [pass("nemo-quality")]), { floor: "CRITICAL", reasons: ["security-sensitive paths"], errorHandling: false }, "t1");
  assert.equal(floor.mode, "CRITICAL");
  assert.match(floor.items[0], /risk floor: the diff needs CRITICAL/);
  assert.ok(floor.items.some((i) => i.startsWith("nemo-security")));
});

test("required reviewers per mode, and the mode each spawned agent implies", () => {
  const needs = (mode, errorHandling) => Object.fromEntries(Object.entries(required(mode, errorHandling)).map(([kind, agents]) => [kind, [...agents].sort()]));
  assert.deepEqual(needs("LIGHT", false), { latest: ["nemo-quality"], current: [], spawned: [] });
  assert.deepEqual(needs("NORMAL", false), { latest: ["nemo-qa", "nemo-quality"], current: [], spawned: ["reviewer"] });
  assert.deepEqual(needs("NORMAL", true).latest, ["nemo-failures", "nemo-qa", "nemo-quality"]);
  assert.deepEqual(needs("CRITICAL", false), { latest: ["nemo-performance", "nemo-qa", "nemo-quality", "nemo-security"], current: ["nemo-final-review"], spawned: ["nemo-tester", "reviewer"] });
  assert.deepEqual(needs("CRITICAL", true).latest, ["nemo-failures", "nemo-performance", "nemo-qa", "nemo-quality", "nemo-security"]);
  for (const [mode, agents] of [
    ["LIGHT", ["nemo-architect", "nemo-quality", "reviewer"]],
    ["NORMAL", ["nemo-implementer", "nemo-tester", "nemo-qa", "nemo-final-review"]],
    ["CRITICAL", ["nemo-implementer-critical", "nemo-security", "nemo-performance"]],
  ]) for (const agent of agents) assert.equal(modeFromSpawns(new Set([agent])), mode, agent);
});

test("verdicts are found in structured payloads", () => {
  assert.equal(findVerdict({ verdict: "PASS" }), "PASS");
  assert.equal(findVerdict({ data: { result: { verdict: "FIX_REQUIRED" } } }), "FIX_REQUIRED");
  assert.equal(findVerdict({ verdict: "maybe" }), null);
});

test("verdicts yielded as JSON strings are found; strings without a valid verdict are not", () => {
  for (const verdict of ["PASS", "FIX_REQUIRED", "HUMAN_REVIEW_REQUIRED"]) {
    assert.equal(findVerdict({ data: JSON.stringify({ verdict, summary: "x", findings: [] }) }), verdict);
    assert.equal(findVerdict(JSON.stringify({ verdict, summary: "x" })), verdict, "the payload itself is a JSON string");
  }
  assert.equal(findVerdict({ data: '{"verdict": "PASS"' }), null, "not JSON");
  assert.equal(findVerdict({ data: JSON.stringify({ verdict: "pass", summary: "x" }) }), null, "not a verdict");
  assert.equal(findVerdict({ data: "PASS" }), null);
  assert.equal(findVerdict({ data: JSON.stringify("PASS") }), null);
  assert.equal(findVerdict({ data: { verdict: "maybe", note: JSON.stringify({ verdict: "PASS" }) } }), null, "strings below a top-level field are not decoded");
  assert.equal(findVerdict({ data: JSON.stringify(JSON.stringify({ verdict: "PASS" })) }), null, "repeated encoding stops at the depth limit");
});

function repo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-gate-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-q", "-b", "work");
  fs.writeFileSync(path.join(dir, "a.js"), "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  return { dir, git };
}

test("the code fingerprint covers untracked files and survives a commit", (t) => {
  const { dir, git } = repo(t);
  const clean = treeOf(dir);
  fs.writeFileSync(path.join(dir, "b.js"), "export const b = 2;\n");
  const changed = treeOf(dir);
  assert.notEqual(changed, clean);
  git("add", "-A");
  git("commit", "-qm", "b");
  assert.equal(treeOf(dir), changed);
  assert.equal(git("status", "--porcelain"), "", "fingerprinting leaves the real index alone");
});

test("the code fingerprint sees an edit of the same size made in the same second as the commit, also later", async (t) => {
  const { dir, git } = repo(t);
  const file = path.join(dir, "a.js");
  const second = (f) => Math.floor(fs.statSync(f).mtimeMs / 1000);
  let base;
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 1010 - (Date.now() % 1000)));   // start of a second, so commit and edit share it
    fs.writeFileSync(file, `export const a = ${i};\n`);
    git("commit", "-qam", "digit", "--allow-empty");
    base = git("rev-parse", "HEAD^{tree}").trim();
    fs.writeFileSync(file, "export const a = 6;\n");
    if (second(file) === second(path.join(dir, ".git", "index"))) break;   // else a slow machine: try again
  }
  assert.notEqual(treeOf(dir), base, "at once");
  await new Promise((r) => setTimeout(r, 1100));
  assert.notEqual(treeOf(dir), base, "a second later");
});

function yieldVerdict(omp, ctx, verdict, isError = false) {
  omp.emit("tool_call", { toolName: "yield", input: { data: { verdict, summary: "x" } } }, ctx);
  return omp.emit("tool_result", { toolName: "yield", isError }, ctx);
}

function fakeOmp() {
  const handlers = {};
  return { pi: { on: (name, fn) => { handlers[name] = fn; } }, emit: (name, event, ctx) => handlers[name]?.(event, ctx) };
}

// OMP structured subagents yield `data` as a JSON string, not an object.
function yieldJson(omp, ctx, data) {
  omp.emit("tool_call", { toolName: "yield", input: { data: JSON.stringify(data) } }, ctx);
  return omp.emit("tool_result", { toolName: "yield", isError: false }, ctx);
}

test("end to end: the stop gate blocks once per code state, receipts close it, push waits for it", async (t) => {
  const { dir } = repo(t);
  const omp = fakeOmp();
  register(omp.pi, { runs: new Map(), impeccable: null });
  const main = { cwd: dir, agent: { kind: "main", name: "main" } };
  const sub = (name) => ({ cwd: dir, agent: { kind: "sub", id: name, name } });

  omp.emit("before_subagent_spawn", { agent: "nemo-implementer" }, main);
  assert.equal(omp.emit("tool_call", { toolName: "write", input: { path: path.join(dir, "a.js") } }, sub("nemo-implementer")), undefined);
  fs.writeFileSync(path.join(dir, "a.js"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n");

  const first = omp.emit("session_stop", {}, main);
  assert.equal(first?.decision, "block");
  assert.match(first.reason, /nemo-quality: no verdict yet/);
  assert.match(first.reason, /nemo-qa: no verdict yet/);
  assert.match(first.reason, /- reviewer: has not run/);
  assert.doesNotMatch(first.reason, /final-review|performance|tester/, "NORMAL needs none of them");
  assert.equal(omp.emit("session_stop", {}, main), undefined, "told once about this code state");
  assert.match(omp.emit("tool_call", { toolName: "bash", input: { command: "git push -u origin work" } }, main)?.reason ?? "", /publication waits/);

  for (const a of ["nemo-quality", "nemo-qa"]) yieldVerdict(omp, sub(a), "PASS");
  assert.match(omp.emit("tool_call", { toolName: "bash", input: { command: "git push -u origin work" } }, main)?.reason ?? "", /\(NORMAL\):\n- reviewer: has not run$/);
  omp.emit("before_subagent_spawn", { agent: "reviewer" }, main);
  assert.equal(omp.emit("tool_call", { toolName: "bash", input: { command: "git push -u origin work" } }, main), undefined);

  fs.appendFileSync(path.join(dir, "a.js"), "export const d = 4;\nexport const e = 5;\n");
  assert.match(omp.emit("session_stop", {}, main)?.reason ?? "", /nemo-quality: no verdict yet/, "a passed gate starts a new run");
});

test("subagent sessions share the run with the main session", async (t) => {
  const { dir } = repo(t);
  const main = fakeOmp(), child = fakeOmp();
  register(main.pi, { impeccable: null });
  register(child.pi, { impeccable: null });   // OMP rebinds the factory per subagent; default state must be shared
  main.emit("tool_call", { toolName: "write", input: { path: path.join(dir, "b.js") } }, { cwd: dir, agent: { kind: "main" } });
  fs.writeFileSync(path.join(dir, "b.js"), "export const b = 2;\n");
  yieldVerdict(child, { cwd: dir, agent: { kind: "sub", id: "Q1", name: "nemo-quality" } }, "PASS");
  assert.equal(main.emit("session_stop", {}, { cwd: dir, agent: { kind: "main" } }), undefined);
});

test("task results also deliver receipts", async (t) => {
  for (const data of [{ verdict: "PASS" }, JSON.stringify({ verdict: "PASS" })]) {
    const { dir } = repo(t);
    const omp = fakeOmp();
    const runs = new Map();
    register(omp.pi, { runs, impeccable: null });
    const main = { cwd: dir, agent: { kind: "main", name: "main" } };
    await omp.emit("tool_result", { toolName: "task", details: { results: [{ agent: "nemo-quality", structuredOutput: { data } }] } }, main);
    assert.deepEqual([...runs.values()][0].receipts.map((r) => [r.agent, r.verdict]), [["nemo-quality", "PASS"]], typeof data);
  }
});

test("end to end: a reviewer verdict yielded as a JSON string closes the gate; a non-reviewer's does not", async (t) => {
  const { dir } = repo(t);
  const omp = fakeOmp();
  const runs = new Map();
  register(omp.pi, { runs, impeccable: null });
  const main = { cwd: dir, agent: { kind: "main", name: "main" } };
  const sub = (name) => ({ cwd: dir, agent: { kind: "sub", id: name, name } });
  const push = () => omp.emit("tool_call", { toolName: "bash", input: { command: "git push -u origin work" } }, main);
  const pass = { verdict: "PASS", summary: "x", findings: [] };
  omp.emit("tool_call", { toolName: "write", input: { path: path.join(dir, "b.js") } }, main);
  fs.writeFileSync(path.join(dir, "b.js"), "export const b = 2;\n");

  await yieldJson(omp, sub("nemo-implementer"), pass);
  assert.equal([...runs.values()].flatMap((r) => r.receipts).length, 0, "only reviewers deliver receipts");
  assert.match(push()?.reason ?? "", /nemo-quality: no verdict yet/);

  await yieldJson(omp, sub("nemo-quality"), pass);
  assert.deepEqual([...runs.values()].flatMap((r) => r.receipts.map((x) => [x.agent, x.verdict])), [["nemo-quality", "PASS"]]);
  assert.equal(omp.emit("session_stop", {}, main), undefined);
  assert.equal(push(), undefined);
});

test("ownership is judged relative to the repository, not parent folders", (t) => {
  const { dir } = repo(t);
  const nested = path.join(dir, "tests-home");
  const rel = (p) => path.relative(dir, p);
  assert.ok(!blocked("nemo-implementer", "write", { path: path.join(dir, "src", "a.ts") }, rel));
  assert.ok(blocked("nemo-tester", "write", { path: path.join(nested, "src", "a.ts") }, () => "src/a.ts"));
  assert.ok(!blocked("nemo-implementer", "write", { path: "/Users/me/specs/app/src/a.ts" }, () => "src/a.ts"));
});

test("subagents never publish; git options before push are caught", () => {
  assert.ok(blocked("nemo-implementer", "bash", { command: "git push origin x" }));
  assert.ok(blocked("nemo-tester", "bash", { command: "gh pr create --fill" }));
  for (const c of ["git -C repo push", "git -c a=b push -u origin x", "git --no-pager push"]) assert.match(c, /push/), assert.ok(blocked("nemo-implementer", "bash", { command: c }), c);
  assert.ok(!blocked("nemo-implementer", "bash", { command: "git log --oneline" }));
});

test("risk ignores risky words in tests and docs", () => {
  assert.equal(score(["test/a.test.js"], 3, "", "").floor, "LIGHT");
  assert.equal(score(["README.md"], 3, "", "").errorHandling, false);
});

test("edit inputs listing paths are covered", () => {
  assert.deepEqual(writeTargets("edit", { paths: ["src/a.ts", "src/b.ts"] }), ["src/a.ts", "src/b.ts"]);
});

test("a rejected yield records no verdict; an accepted one does", async (t) => {
  const { dir } = repo(t);
  const omp = fakeOmp();
  const runs = new Map();
  register(omp.pi, { runs, impeccable: null });
  const ctx = { cwd: dir, agent: { kind: "sub", id: "Q", name: "nemo-quality" } };
  await yieldVerdict(omp, ctx, "PASS", true);
  assert.equal([...runs.values()].flatMap((r) => r.receipts).length, 0);
  await yieldVerdict(omp, ctx, "PASS");
  assert.equal([...runs.values()].flatMap((r) => r.receipts).length, 1);
});

test("git failures never block ordinary work and are reported", () => {
  const omp = fakeOmp();
  register(omp.pi, { runs: new Map(), impeccable: null });
  const gone = path.join(os.tmpdir(), `sn-gate-missing-${process.pid}`);
  const ctx = { cwd: gone, agent: { kind: "sub", name: "nemo-implementer" } };
  const out = omp.emit("tool_call", { toolName: "write", input: { path: path.join(gone, "a.js") } }, ctx);
  assert.notEqual(out?.block, true);
});

test("pushes with no run are still checked against the upstream", (t) => {
  const { dir, git } = repo(t);
  git("branch", "base");
  git("branch", "--set-upstream-to=base");
  fs.writeFileSync(path.join(dir, "b.js"), "export const b = 2;\nexport const c = 3;\n");
  git("add", "-A");
  git("commit", "-qm", "unreviewed");
  const omp = fakeOmp();
  register(omp.pi, { runs: new Map(), impeccable: null });
  const out = omp.emit("tool_call", { toolName: "bash", input: { command: "git push" } }, { cwd: dir, agent: { kind: "main" } });
  assert.match(out?.reason ?? "", /publication waits/);
});

test("subagent publish detection covers wrapped git push and gh api PR writes", (t) => {
  for (const c of ["sh -c 'git push'", "git -c core.x=1 -C . push", "gh api repos/o/r/pulls -X POST -f title=x", "git -c alias.p=push p", "git send-pack x", "gh api graphql -f q=x"]) assert.ok(subagentPublishes(c), c);
  for (const c of ["git log", "gh api repos/o/r/pulls", "echo push"]) assert.ok(!subagentPublishes(c), c);
  for (const c of ['git commit -am "retry push"', "git log --grep=push", "git stash push"]) assert.ok(!publishes(c), `orchestrator: ${c}`);
  for (const c of ["git send-pack origin x", "git -c alias.p=push p", "gh api repos/o/r/pulls -X GET -X POST -f t=x"]) assert.ok(publishes(c), `orchestrator: ${c}`);
  const base = fs.realpathSync(os.tmpdir());
  assert.equal(publishDir(`git -C ${base} push`, "/"), base);
  assert.equal(publishDir(`cd '${base}' && git push`, "/"), base);
  assert.equal(publishDir("cd r2; git push", "/w/r1"), null, "unclear target");
  assert.equal(publishDir("git --git-dir=x push", "/w/r1"), null);
  assert.equal(publishDir("git -C /w/r1/.git push", "/w/r1"), null, "a push from inside .git is refused");
  assert.equal(publishDir("git push", "/w/r1/.git/hooks"), null);
  assert.equal(publishDir("git -C /tmp -C /usr push", "/tmp"), null, "several -C are ambiguous");
  assert.equal(publishDir("git -C $HOME/x push", "/tmp"), null, "shell expansion is refused");
  for (const c of ["git -C /tm[p] push", "git -C {/tmp,/usr} push", "cd /tmp && git -C /usr push", 'git -C "/tmp"x push']) assert.equal(publishDir(c, "/"), null, c);
  for (const c of ["{ cd /usr; git push; }", "if cd /usr; then git push; fi", "x=1 cd /usr && git push", "env -C /usr git push", 'sh -c "cd /usr && git push"', "bash -c 'git push'", "eval git push"]) assert.equal(publishDir(c, "/tmp"), null, c);
  const spaced = fs.mkdtempSync(path.join(os.tmpdir(), "sn gate "));
  t.after(() => fs.rmSync(spaced, { recursive: true, force: true }));
  assert.equal(publishDir(`cd "${spaced}" && git push`, "/"), spaced, "quoted paths may contain spaces");
  assert.equal(publishDir("git -C /does/not/exist push", "/tmp"), null, "a missing target is refused");
});

test("a second repository is gated at stop and on push", (t) => {
  const r1 = repo(t), r2 = repo(t);
  const omp = fakeOmp();
  register(omp.pi, { runs: new Map(), impeccable: null });
  const main = { cwd: r1.dir, agent: { kind: "main" } };
  omp.emit("tool_call", { toolName: "write", input: { path: path.join(r2.dir, "x.js") } }, main);
  fs.writeFileSync(path.join(r2.dir, "x.js"), "export const x = 1;\nexport const y = 2;\n");
  assert.match(omp.emit("tool_call", { toolName: "bash", input: { command: `git -C ${r2.dir} push` } }, main)?.reason ?? "", /publication waits/);
  assert.match(omp.emit("session_stop", {}, main)?.reason ?? "", new RegExp(path.basename(r2.dir)));
});

test("with no upstream and no origin, every file counts as unreviewed", (t) => {
  const { dir } = repo(t);
  const omp = fakeOmp();
  register(omp.pi, { runs: new Map(), impeccable: null });
  const out = omp.emit("tool_call", { toolName: "bash", input: { command: "git push -u origin work" } }, { cwd: dir, agent: { kind: "main" } });
  assert.match(out?.reason ?? "", /publication waits/);
});

test("a real git failure is reported, never blocks a write, and the stop note comes once", (t) => {
  const { dir } = repo(t);
  const omp = fakeOmp();
  register(omp.pi, { runs: new Map(), impeccable: null });
  const main = { cwd: dir, agent: { kind: "main" } };
  omp.emit("tool_call", { toolName: "write", input: { path: path.join(dir, "a.js") } }, main);   // run exists
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sn-fakegit-"));
  fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\necho 'fatal: simulated failure' >&2\nexit 2\n", { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  t.after(() => { process.env.PATH = PATH; fs.rmSync(bin, { recursive: true, force: true }); });
  const out = omp.emit("tool_call", { toolName: "write", input: { path: path.join(dir, "b.js") } }, { cwd: dir, agent: { kind: "sub", name: "nemo-implementer" } });
  assert.notEqual(out?.block, true);
  assert.match(out?.additionalContext ?? "", /could not/);
  assert.match(omp.emit("session_stop", {}, main)?.additionalContext ?? "", /could not evaluate/);
  assert.equal(omp.emit("session_stop", {}, main), undefined, "reported once per session");
  assert.match(omp.emit("tool_call", { toolName: "bash", input: { command: "git push" } }, main)?.reason ?? "", /could not evaluate/);
});

test("verdicts reach every touched repository; tester copies and removed worktrees are not gated", (t) => {
  const r1 = repo(t), r2 = repo(t), copy = repo(t);
  const omp = fakeOmp();
  register(omp.pi, { runs: new Map(), impeccable: null });
  const main = { cwd: r1.dir, agent: { kind: "main" } };
  omp.emit("tool_call", { toolName: "write", input: { path: path.join(r2.dir, "x.js") } }, main);
  fs.writeFileSync(path.join(r2.dir, "x.js"), "export const x = 1;\n");
  omp.emit("tool_call", { toolName: "write", input: { path: path.join(copy.dir, "test", "x.test.js") } }, { cwd: r1.dir, agent: { kind: "sub", name: "nemo-tester" } });
  fs.mkdirSync(path.join(copy.dir, "test"));
  fs.writeFileSync(path.join(copy.dir, "test", "x.test.js"), "test\n");
  omp.emit("tool_call", { toolName: "bash", input: { command: "npm install", cwd: copy.dir } }, { cwd: r1.dir, agent: { kind: "sub", name: "nemo-tester" } });
  yieldVerdict(omp, { cwd: r1.dir, agent: { kind: "sub", id: "Q", name: "nemo-quality" } }, "PASS");
  fs.writeFileSync(path.join(copy.dir, "test", "x.test.js"), "test 2\n");   // the copy keeps changing after the review
  assert.equal(omp.emit("tool_call", { toolName: "bash", input: { command: `git -C ${r2.dir} push` } }, main), undefined, "r2 reviewed; copy not gated");
  fs.rmSync(r2.dir, { recursive: true, force: true });
  assert.equal(omp.emit("session_stop", {}, main), undefined, "removed worktree and tester copy are not gated");
});

test("the orchestrator's ordinary git commands are not gated", (t) => {
  const { dir } = repo(t);
  const omp = fakeOmp();
  register(omp.pi, { runs: new Map(), impeccable: null });
  const main = { cwd: dir, agent: { kind: "main" } };
  omp.emit("tool_call", { toolName: "write", input: { path: path.join(dir, "a.js") } }, main);
  fs.writeFileSync(path.join(dir, "a.js"), "export const a = 2;\nexport const b = 3;\n");
  assert.notEqual(omp.emit("tool_call", { toolName: "bash", input: { command: 'git commit -am "retry push"' } }, main)?.block, true);
  assert.match(omp.emit("tool_call", { toolName: "bash", input: { command: "cd x; git push" } }, main)?.reason ?? "", /publish with `~\/\.super-nemo\/current\/sn publish …`/);
});

test("SUPER-NEMO's own evidence files inside .git are not gated and raise no warning", (t) => {
  const { dir } = repo(t);
  const omp = fakeOmp();
  const runs = new Map();
  register(omp.pi, { runs, impeccable: null });
  const out = omp.emit("tool_call", { toolName: "write", input: { path: path.join(dir, ".git", "super-nemo", "task.md") } }, { cwd: dir, agent: { kind: "main" } });
  assert.equal(out, undefined);
  assert.equal(runs.size, 0);
});

test("a push aimed at a git directory without a work tree is refused", (t) => {
  const { dir } = repo(t);
  const omp = fakeOmp();
  register(omp.pi, { runs: new Map(), impeccable: null });
  const main = { cwd: dir, agent: { kind: "main" } };
  fs.symlinkSync(path.join(dir, ".git"), path.join(dir, "GITDIR"));
  for (const target of [path.join(dir, "GITDIR"), path.join(dir, ".GIT")]) {
    assert.match(omp.emit("tool_call", { toolName: "bash", input: { command: `git -C ${target} push` } }, main)?.reason ?? "", /publish with `~\/\.super-nemo\/current\/sn publish …`/, target);
  }
});

test("only plain publish shapes are accepted", () => {
  const base = fs.realpathSync(os.tmpdir());
  for (const c of ["git push", "git push -u origin feature/x", "git -c push.default=current push", `git -C ${base} push origin main`, `cd ${base} && git push`, 'gh pr create --title "Fix the parser" --draft']) {
    assert.notEqual(publishDir(c, base), null, c);
  }
  for (const c of ["git push && rm -rf x", "git push; git push", "git push $(echo origin)", "python -c 'import os; os.system(\"git push\")'", "gh pr create -R other/repo", "gh pr merge https://github.com/o/r/pull/1", "gh pr ready github.com/o/r/pull/2", "gh pr create --repo=o/r", "gh pr create && git push", "gh api repos/o/r/pulls -X POST -f t=x", 'gh pr create --body "$(cat x)"', "gh pr create --body <(cat x)", "gh pr create -Rother/repo", 'gh pr create "-R" o/r', "GH_REPO=o/r gh pr create", "gh pr merge HTTPS://GITHUB.COM/o/r/pull/1", "cd - && git push", "cd repo && git push", "cd -P /tmp && git push", "gh pr merge --squash -sR o/r 1", "gh pr merge -dRfoo/bar 1", "gh pr merge o/r#12", "git push\ngit -C /usr push", "cd /tmp && git push\ncd /usr\ngit push", "gh pr create\ngit -C /usr push", 'gh pr create --body "a\nb"']) {
    assert.equal(publishDir(c, base), null, c);
  }
});

// ---------------------------------------------------------------- worktree sessions and HUMAN_REVIEW_REQUIRED

// The orchestrator runs in a folder that is not a repository and the work happens in a separate repository, or
// (inCheckout) it runs in an unchanged main checkout and the work happens in a git worktree of it.
function worktreeSession(t, runs = new Map(), { inCheckout = false } = {}) {
  let session, wt;
  if (inCheckout) {
    const checkout = repo(t);
    withOrigin(checkout.git);
    const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-worktree-")));
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    wt = { dir: path.join(parent, "a") };
    checkout.git("worktree", "add", "-q", "-b", "feature", wt.dir);
    session = checkout.dir;
  } else {
    session = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-session-")));
    t.after(() => fs.rmSync(session, { recursive: true, force: true }));
    assert.equal(repoRoot(session), null, "the session folder is not a git repository");
    wt = repo(t);
    withOrigin(wt.git);
  }
  const omp = fakeOmp();
  register(omp.pi, { runs, impeccable: null });
  const main = { cwd: session, agent: { kind: "main", name: "main" } };
  const sub = (name, cwd = session) => ({ cwd, agent: { kind: "sub", id: name, name } });
  const spawn = (...names) => { for (const name of names) omp.emit("before_subagent_spawn", { agent: { name } }, main); };
  const write = (ctx, file, content, root = wt.dir) => {
    const p = path.join(root, file);
    assert.notEqual(omp.emit("tool_call", { toolName: "write", input: { path: p } }, ctx)?.block, true, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  const review = async (verdict, ...agents) => { for (const a of agents) await yieldVerdict(omp, sub(a), verdict); };
  const sh = (command, cwd = wt.dir) => omp.emit("tool_call", { toolName: "bash", input: { command, cwd } }, main);
  return { session, wt, omp, runs, main, sub, spawn, write, review, sh, stop: () => omp.emit("session_stop", {}, main) };
}
// origin's default branch is <branch> at the current commit: the refs a clone leaves, without a network remote.
function withOrigin(git, branch = "main") {
  git("remote", "add", "origin", "https://example.invalid/r.git");
  git("update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
}

const SPECIALISTS = ["nemo-quality", "nemo-qa"];
const CRITICAL_SPECIALISTS = [...SPECIALISTS, "nemo-security", "nemo-performance"];
// The agents that count as soon as they were started: an author, and those whose results the gate cannot read.
const NORMAL_TEAM = ["nemo-implementer", "reviewer"];
const CRITICAL_TEAM = ["nemo-implementer-critical", "nemo-tester", "reviewer"];
const SMALL = "export const a = 1;\nexport const b = 2;\n";   // a small code change: LIGHT risk floor
const PUSH = "git push -u origin work";

test("spawns from a session outside any repository count for the worktree it already changes", async (t) => {
  const s = worktreeSession(t);
  s.write(s.main, "src/auth/session.js", "export const ttl = 60;\n");   // security-sensitive path: CRITICAL floor
  const team = [...CRITICAL_TEAM, ...CRITICAL_SPECIALISTS, "nemo-final-review"];
  s.spawn(...team);
  assert.deepEqual([...s.runs.values()].map((r) => [...r.spawned].sort()), [[...team].sort()]);

  const first = s.stop();
  assert.equal(first?.decision, "block");
  assert.match(first.reason, /\(CRITICAL\):/);
  assert.match(first.reason, /nemo-security: no verdict yet/);
  assert.doesNotMatch(first.reason, /risk floor|used LIGHT/, "the run used CRITICAL");

  await s.review("PASS", ...CRITICAL_SPECIALISTS, "nemo-final-review");
  assert.equal(s.sh(PUSH), undefined, "every required review passed");
});

test("a worktree first changed after the spawns starts with the session's spawns", async (t) => {
  const runs = new Map();
  const s = worktreeSession(t, runs);
  const implementer = fakeOmp();
  register(implementer.pi, { runs, impeccable: null });   // the spawned agent's own session shares the runs
  for (const agent of NORMAL_TEAM) s.omp.emit("before_subagent_spawn", { agent }, s.main);
  assert.equal(runs.size, 0, "no repository is touched yet");

  const file = path.join(s.wt.dir, "a.js");
  implementer.emit("tool_call", { toolName: "write", input: { path: file } }, s.sub("nemo-implementer", s.wt.dir));
  fs.writeFileSync(file, SMALL);
  assert.deepEqual([...runs.values()].map((r) => [...r.spawned]), [NORMAL_TEAM]);

  await s.review("PASS", "nemo-quality");
  const reason = s.stop()?.reason ?? "";
  assert.match(reason, /\(NORMAL\):/, "the implementer's spawn raised the mode above the LIGHT floor");
  assert.match(reason, /nemo-qa: no verdict yet/);
  assert.doesNotMatch(reason, /risk floor/);

  await s.review("PASS", "nemo-qa");
  assert.equal(s.sh(PUSH), undefined);
});

test("a run reset after a passing state starts with no spawns or receipts", async (t) => {
  const s = worktreeSession(t);
  s.spawn(...NORMAL_TEAM);
  s.write(s.sub("nemo-implementer"), "a.js", SMALL);
  await s.review("PASS", ...SPECIALISTS);
  assert.equal(s.sh(PUSH), undefined);
  const [run] = s.runs.values();
  assert.equal(run.spawned.size, 0, "old spawns do not carry into the next task");
  assert.equal(run.receipts.length, 0, "old verdicts do not carry into the next task");

  s.write(s.main, "a.js", `${SMALL}export const c = 3;\n`);
  const reason = s.stop()?.reason ?? "";
  assert.match(reason, /\(LIGHT\):/);
  assert.match(reason, /nemo-quality: no verdict yet/);
  assert.doesNotMatch(reason, /nemo-qa|final-review/);

  s.spawn("nemo-implementer");   // a later spawn still reaches the reset run
  assert.match(s.sh(PUSH)?.reason ?? "", /\(NORMAL\):[\s\S]*nemo-qa: no verdict yet/);
});

test("a recorded spawn never lowers what the diff's risk requires", async (t) => {
  const s = worktreeSession(t);
  const other = repo(t);
  s.write(s.main, "src/auth/session.js", "export const ttl = 60;\n");
  s.write(s.main, "a.js", SMALL, other.dir);
  s.spawn("explore", ...NORMAL_TEAM);
  for (const run of s.runs.values()) assert.deepEqual([...run.spawned], NORMAL_TEAM, run.root);

  await s.review("PASS", ...SPECIALISTS, "nemo-final-review");
  const reason = s.sh(PUSH)?.reason ?? "";
  assert.match(reason, /publication waits/);
  assert.match(reason, /risk floor: the diff needs CRITICAL \(security-sensitive paths: src\/auth\/session\.js\), but the run used NORMAL/);
  assert.match(reason, /nemo-security: no verdict yet/);
  assert.doesNotMatch(reason, new RegExp(path.basename(other.dir)), "the small change elsewhere passed at NORMAL");
});

test("a final HUMAN_REVIEW_REQUIRED counts only for the final review and only on the current code state", () => {
  assert.equal(findVerdict({ data: { verdict: "HUMAN_REVIEW_REQUIRED" } }), "HUMAN_REVIEW_REQUIRED");
  const run = (receipts) => ({ spawned: new Set(CRITICAL_TEAM), receipts });
  const low = { floor: "LIGHT", reasons: [], errorHandling: false };
  const r = (agent, verdict, tree = "t1") => ({ agent, verdict, tree, mode: "CRITICAL" });
  const specialists = CRITICAL_SPECIALISTS.map((a) => r(a, "PASS", "t0"));
  const human = (tree) => r("nemo-final-review", "HUMAN_REVIEW_REQUIRED", tree);

  assert.deepEqual(missing(run([...specialists, human("t1")]), low, "t1").items, []);
  assert.deepEqual(missing(run([...specialists, r("nemo-final-review", "FIX_REQUIRED", "t0"), human("t1")]), low, "t1").items, []);
  assert.deepEqual(missing(run([...specialists, human("t0")]), low, "t1").items, ["nemo-final-review: HUMAN_REVIEW_REQUIRED was for an earlier code state; review the current one"]);
  assert.deepEqual(missing(run([...specialists, human("t0"), r("nemo-final-review", "FIX_REQUIRED")]), low, "t1").items, ["nemo-final-review: last verdict FIX_REQUIRED"]);
  assert.deepEqual(missing(run([...specialists, r("nemo-qa", "HUMAN_REVIEW_REQUIRED"), human("t1")]), low, "t1").items, ["nemo-qa: last verdict HUMAN_REVIEW_REQUIRED"]);
});

test("end to end: in CRITICAL a final HUMAN_REVIEW_REQUIRED on the current code state clears an older FIX_REQUIRED", async (t) => {
  const s = worktreeSession(t);
  const author = s.sub("nemo-implementer-critical");
  s.spawn(...CRITICAL_TEAM);
  s.write(author, "a.js", SMALL);
  await s.review("PASS", ...CRITICAL_SPECIALISTS);
  await s.review("FIX_REQUIRED", "nemo-final-review");
  assert.match(s.sh(PUSH)?.reason ?? "", /nemo-final-review: last verdict FIX_REQUIRED/);

  s.write(author, "a.js", `${SMALL}export const c = 3;\n`);
  await s.review("HUMAN_REVIEW_REQUIRED", "nemo-final-review");
  s.write(author, "a.js", `${SMALL}export const c = 4;\n`);
  assert.match(s.sh(PUSH)?.reason ?? "", /nemo-final-review: HUMAN_REVIEW_REQUIRED was for an earlier code state/);

  await s.review("HUMAN_REVIEW_REQUIRED", "nemo-final-review");
  assert.equal(s.stop(), undefined);
  assert.equal(s.sh(PUSH), undefined);
});

test("end to end: a specialist's HUMAN_REVIEW_REQUIRED is not a PASS and does not limit publication", async (t) => {
  const s = worktreeSession(t);
  s.spawn(...NORMAL_TEAM);
  s.write(s.sub("nemo-implementer"), "a.js", SMALL);
  await s.review("PASS", "nemo-quality", "nemo-final-review");
  await s.review("HUMAN_REVIEW_REQUIRED", "nemo-qa");
  assert.match(s.stop()?.reason ?? "", /nemo-qa: last verdict HUMAN_REVIEW_REQUIRED/);
  assert.match(s.sh(PUSH)?.reason ?? "", /nemo-qa: last verdict HUMAN_REVIEW_REQUIRED/);

  await s.review("PASS", "nemo-qa");
  assert.equal(s.sh("gh pr create --title x"), undefined, "only the final review limits publication to a draft");
});

// ---------------------------------------------------------------- the lean NORMAL and CRITICAL gates

const LOW = { floor: "LIGHT", reasons: [], errorHandling: false };
const verdictOf = (agent, verdict = "PASS", tree = "t1", mode = "CRITICAL") => ({ agent, verdict, tree, mode });
const itemsOf = (spawned, receipts, risk = LOW, tree = "t1") => missing({ spawned: new Set(spawned), receipts }, risk, tree).items;

async function normalRun(t) {
  const s = worktreeSession(t);
  s.spawn(...NORMAL_TEAM);
  s.write(s.sub("nemo-implementer"), "a.js", SMALL);
  let n = 2;
  const edit = () => s.write(s.sub("nemo-implementer"), "a.js", `${SMALL}export const c = ${++n};\n`);
  return { ...s, edit };
}

test("NORMAL: PASS verdicts that are all for an older tree block; one current PASS from a required reviewer clears", async (t) => {
  for (const again of SPECIALISTS) {
    const s = await normalRun(t);
    await s.review("PASS", ...SPECIALISTS);
    s.edit();
    assert.match(s.sh(PUSH)?.reason ?? "", /\(NORMAL\):\n- every PASS was for an earlier code state; re-run one of nemo-quality, nemo-qa/);
    assert.equal(s.stop()?.decision, "block");
    await s.review("PASS", "nemo-failures", "nemo-final-review");
    assert.match(s.sh(PUSH)?.reason ?? "", /every PASS was for an earlier code state/, "a reviewer NORMAL does not require is no substitute");
    await s.review("PASS", again);
    assert.equal(s.sh(PUSH), undefined, again);
  }
});

test("NORMAL: a stale tree is blocked per reviewer verdict, and changed error handling adds nemo-failures", () => {
  const errors = { ...LOW, errorHandling: true };
  const old = SPECIALISTS.map((a) => verdictOf(a, "PASS", "t0"));
  assert.deepEqual(itemsOf(NORMAL_TEAM, [verdictOf("nemo-qa"), verdictOf("nemo-quality", "FIX_REQUIRED", "t0")]), ["nemo-quality: last verdict FIX_REQUIRED"]);
  assert.deepEqual(itemsOf(NORMAL_TEAM, old, errors), ["nemo-failures: no verdict yet"]);
  assert.deepEqual(itemsOf(NORMAL_TEAM, [...old, verdictOf("nemo-failures")], errors), []);
  assert.equal(itemsOf(NORMAL_TEAM, [...old, verdictOf("nemo-failures", "PASS", "t0")], errors).length, 1);
  assert.deepEqual(itemsOf(["reviewer"], SPECIALISTS.map((a) => verdictOf(a)), { ...LOW, floor: "NORMAL", reasons: ["r"] }).filter((i) => !i.startsWith("risk floor")), []);
});

test("an optional reviewer that ran blocks with FIX_REQUIRED in NORMAL and CRITICAL until its latest verdict is PASS", async (t) => {
  const critical = [...CRITICAL_SPECIALISTS, "nemo-final-review"].map((a) => verdictOf(a));
  for (const a of ["nemo-final-review", "nemo-failures"]) {
    const s = await normalRun(t);
    await s.review("PASS", ...SPECIALISTS);
    await s.review("FIX_REQUIRED", a);
    assert.match(s.sh(PUSH)?.reason ?? "", new RegExp(`${a}: last verdict FIX_REQUIRED`), a);
    await s.review("PASS", a);
    assert.equal(s.sh(PUSH), undefined, a);
  }
  assert.deepEqual(itemsOf(CRITICAL_TEAM, [...critical, verdictOf("nemo-failures", "FIX_REQUIRED", "t0")]), ["nemo-failures: last verdict FIX_REQUIRED"]);
  assert.deepEqual(itemsOf(CRITICAL_TEAM, [...critical, verdictOf("nemo-failures", "FIX_REQUIRED"), verdictOf("nemo-failures")]), []);
});

// The task call's result: one entry per subagent. Without an id the gate cannot match it to the session that yielded.
const taskResult = (s, ...results) => s.omp.emit("tool_result", { toolName: "task", details: { results: results.map(([agent, verdict, id]) => ({ id, agent, structuredOutput: { data: { verdict } } })) } }, s.main);

test("a task result that arrives after a later edit does not refresh the verdict its reviewer already yielded", async (t) => {
  const s = await normalRun(t);
  await s.review("PASS", ...SPECIALISTS);
  s.edit();
  await taskResult(s, ...SPECIALISTS.map((a) => [a, "PASS"]));
  assert.match(s.sh(PUSH)?.reason ?? "", /every PASS was for an earlier code state/);
  await s.review("PASS", "nemo-qa");
  await taskResult(s, ["nemo-qa", "PASS"]);
  assert.equal(s.sh(PUSH), undefined, "a real re-review counts");
});

test("a late task result with an old FIX_REQUIRED does not undo the reviewer's newer PASS", async (t) => {
  const s = await normalRun(t);
  await s.review("PASS", "nemo-quality");
  await s.review("FIX_REQUIRED", "nemo-qa");
  s.edit();
  await s.review("PASS", "nemo-qa");
  await taskResult(s, ["nemo-qa", "FIX_REQUIRED"], ["nemo-qa", "PASS"]);
  assert.equal(s.sh(PUSH), undefined);
});

test("a verdict that only the task result delivers counts, also when another reviewer of that kind yielded the same one before", async (t) => {
  for (const id of ["Q2", null]) {
    const s = await normalRun(t);
    await s.review("FIX_REQUIRED", "nemo-quality");
    await s.review("PASS", ...SPECIALISTS);
    await taskResult(s, ["nemo-quality", "FIX_REQUIRED", id]);
    assert.match(s.sh(PUSH)?.reason ?? "", /nemo-quality: last verdict FIX_REQUIRED/, `subagent id ${id}`);
  }
});

// Verdicts yielded while git cannot read the repository: each reviewer is told so.
async function unreadable(s, verdict, ...agents) {
  const index = path.join(s.wt.dir, ".git", "index");
  fs.renameSync(index, `${index}.kept`);
  fs.mkdirSync(index);   // git and the gate both fail on it, also as root
  const out = [];
  for (const a of agents) out.push(await yieldVerdict(s.omp, s.sub(a), verdict));
  fs.rmdirSync(index);
  fs.renameSync(`${index}.kept`, index);
  for (const o of out) assert.match(o?.additionalContext ?? "", /could not tell which code state .* covers/);
}

test("the orchestrator learns once, from the task result, that a verdict could not be tied to a code state", async (t) => {
  for (const id of ["nemo-qa", undefined]) {   // with and without the subagent's id in the task result
    const s = await normalRun(t);
    await unreadable(s, "PASS", "nemo-qa");
    await s.review("PASS", "nemo-quality");
    const first = await taskResult(s, ["nemo-quality", "PASS", "nemo-quality"], ["nemo-qa", "PASS", id]);
    assert.equal(first?.additionalContext.match(/could not tell which code state nemo-qa's PASS covers/g)?.length, 1, `id ${id}`);
    assert.doesNotMatch(first.additionalContext, /nemo-quality's/);
    assert.equal(await taskResult(s, ["nemo-qa", "PASS", id]), undefined, `id ${id}: said once`);
  }
  const fine = await normalRun(t);
  await fine.review("PASS", "nemo-qa");
  assert.equal(await taskResult(fine, ["nemo-qa", "PASS", "nemo-qa"]), undefined, "nothing went wrong");
});

test("a verdict whose code state cannot be read still counts, but its PASS never as a review of the current code", async (t) => {
  const s = await normalRun(t);
  await s.review("PASS", ...SPECIALISTS);
  await unreadable(s, "FIX_REQUIRED", "nemo-qa");
  assert.match(s.sh(PUSH)?.reason ?? "", /nemo-qa: last verdict FIX_REQUIRED/);
  await unreadable(s, "PASS", ...SPECIALISTS);
  assert.match(s.sh(PUSH)?.reason ?? "", /every PASS was for an earlier code state/);
  await s.review("PASS", "nemo-quality");
  assert.equal(s.sh(PUSH), undefined, "one review of the current code");

  const human = await normalRun(t);
  await human.review("PASS", ...SPECIALISTS);
  await unreadable(human, "HUMAN_REVIEW_REQUIRED", "nemo-final-review");
  assert.match(human.sh("gh pr merge")?.reason ?? "", DRAFT_ONLY, "an unreadable state does not lift the human review");
});

test("a PASS on the unchanged base, like a plan review, does not satisfy a required review of the change", async (t) => {
  for (const [mode, spawns, others] of [["LIGHT", [], []], ["NORMAL", NORMAL_TEAM, ["nemo-qa"]]]) {
    const s = worktreeSession(t);
    s.omp.emit("tool_call", { toolName: "write", input: { path: path.join(s.wt.dir, "a.js") } }, s.main);   // the run starts here
    s.spawn(...spawns);
    await s.review("PASS", "nemo-quality");
    s.write(s.main, "a.js", SMALL);
    await s.review("PASS", ...others);
    assert.match(s.sh(PUSH)?.reason ?? "", new RegExp(`\\(${mode}\\):\n- nemo-quality: no verdict yet$`), mode);
    await s.review("PASS", "nemo-quality");
    assert.equal(s.sh(PUSH), undefined, mode);
  }
  const all = [...CRITICAL_SPECIALISTS, "nemo-final-review"];
  const run = { base: "t0", spawned: new Set(CRITICAL_TEAM), receipts: all.map((a) => verdictOf(a, "PASS", "t0")) };
  assert.deepEqual(missing(run, LOW, "t1").items, all.map((a) => `${a}: no verdict yet`));
  run.receipts = [...all.map((a) => verdictOf(a)), verdictOf("nemo-failures", "FIX_REQUIRED", "t0")];
  assert.deepEqual(missing(run, LOW, "t1").items, ["nemo-failures: last verdict FIX_REQUIRED"], "an open finding about the plan still counts");
});

test("NORMAL needs the native reviewer to have run, CRITICAL nemo-tester too, also when only the diff made it CRITICAL", () => {
  const receipts = [...CRITICAL_SPECIALISTS, "nemo-final-review"].map((a) => verdictOf(a));
  const reviewer = "reviewer: has not run";
  const tester = "nemo-tester: has not run";
  const critical = { ...LOW, floor: "CRITICAL", reasons: ["r"] };
  assert.deepEqual(itemsOf(["nemo-implementer"], receipts), [reviewer]);
  assert.deepEqual(itemsOf(NORMAL_TEAM, receipts), []);
  assert.deepEqual(itemsOf(["nemo-implementer-critical"], receipts).sort(), [tester, reviewer]);
  assert.deepEqual(itemsOf(["nemo-implementer-critical", "reviewer"], receipts), [tester]);
  assert.deepEqual(itemsOf(["nemo-implementer-critical", "nemo-tester"], receipts), [reviewer]);
  assert.deepEqual(itemsOf(["nemo-implementer"], receipts, critical).filter((i) => !i.startsWith("risk floor")).sort(), [tester, reviewer]);
  assert.deepEqual(itemsOf([], [verdictOf("nemo-quality")]), [], "LIGHT needs neither");
});

test("the native reviewer starts no run and raises no mode, but counts for runs that exist and runs that come later", async (t) => {
  const alone = worktreeSession(t, new Map(), { inCheckout: true });
  alone.spawn("reviewer");
  assert.equal(alone.runs.size, 0, "a review outside SUPER-NEMO, in a repository");
  assert.equal(alone.stop(), undefined);
  alone.write(alone.main, "a.js", SMALL);
  assert.deepEqual([...alone.runs.values()].map((r) => [...r.spawned]), [["reviewer"]], "a run that starts later");
  await alone.review("PASS", "nemo-quality");
  assert.equal(alone.sh("git push -u origin feature"), undefined, "the change stays LIGHT");

  const existing = worktreeSession(t);
  existing.spawn("nemo-implementer");
  existing.write(existing.sub("nemo-implementer"), "a.js", SMALL);
  await existing.review("PASS", ...SPECIALISTS);
  assert.match(existing.sh(PUSH)?.reason ?? "", /\(NORMAL\):\n- reviewer: has not run$/);
  existing.omp.emit("before_subagent_spawn", { agent: { name: "Reviewer" } }, existing.main);
  assert.equal(existing.sh(PUSH), undefined, "a run that exists, whatever the case of the name");
});

test("each NORMAL task needs its own native reviewer", async (t) => {
  const s = await normalRun(t);
  await s.review("PASS", ...SPECIALISTS);
  assert.equal(s.sh(PUSH), undefined, "the first task passes");
  s.spawn("nemo-implementer");
  s.edit();
  await s.review("PASS", ...SPECIALISTS);
  assert.match(s.sh(PUSH)?.reason ?? "", /\(NORMAL\):\n- reviewer: has not run$/, "the first task's reviewer does not count");
  s.spawn("reviewer");
  assert.equal(s.sh(PUSH), undefined);
});

test("starting nemo-performance makes the run CRITICAL, and its FIX_REQUIRED is not ignored", async (t) => {
  const s = await normalRun(t);
  s.spawn("nemo-performance");
  await s.review("PASS", ...SPECIALISTS);
  const reason = s.sh(PUSH)?.reason ?? "";
  for (const item of [/\(CRITICAL\):/, /nemo-performance: no verdict yet/, /nemo-security: no verdict yet/, /nemo-final-review: no verdict yet/, /nemo-tester: has not run/]) assert.match(reason, item);
  s.spawn("nemo-tester");
  await s.review("PASS", "nemo-security", "nemo-final-review");
  await s.review("FIX_REQUIRED", "nemo-performance");
  assert.match(s.sh(PUSH)?.reason ?? "", /\(CRITICAL\):\n- nemo-performance: last verdict FIX_REQUIRED$/);
  await s.review("PASS", "nemo-performance");
  assert.equal(s.sh(PUSH), undefined);
});

// ---------------------------------------------------------------- reviewers sent below the diff's risk

// The orchestrator's `task` call with these agents.
const dispatch = (s, ...agents) => s.omp.emit("tool_call", { toolName: "task", input: { tasks: agents.map((agent) => ({ agent, task: "x" })) } }, s.main);
const SENSITIVE = "export const ttl = 60;\n";
const NORMAL_DIFF = Array.from({ length: 60 }, (_, i) => `export const v${i} = ${i};\n`).join("");

test("reviewers for a CRITICAL diff in a NORMAL run are refused once per code state", async (t) => {
  const s = await normalRun(t);
  const change = (ttl) => s.write(s.sub("nemo-implementer"), "src/auth/session.js", `export const ttl = ${ttl};\n`);
  change(60);
  const first = dispatch(s, ...SPECIALISTS);
  assert.equal(first?.block, true);
  assert.match(first.reason, /needs CRITICAL \(security-sensitive paths: src\/auth\/session\.js\), but this run is NORMAL/);
  assert.match(first.reason, /skill:\/\/super-nemo\/critical\.md/);
  assert.equal(dispatch(s, ...SPECIALISTS), undefined, "the identical call passes");
  change(61);
  assert.equal(dispatch(s, "nemo-qa")?.block, true, "a new code state is news");
  assert.equal(dispatch(s, "nemo-qa"), undefined);
  assert.match(s.sh(PUSH)?.reason ?? "", /risk floor: the diff needs CRITICAL/, "passing the call lifts no gate");
});

test("a reviewer for a NORMAL diff in a LIGHT run is refused once, naming the reviewers to add", (t) => {
  // The agents a refusal asks to add to the batch.
  const added = (reason) => /dispatch the batch again with (.+?) added\./.exec(reason)?.[1].split(/ and |, /).sort();
  for (const [content, add] of [[NORMAL_DIFF, ["nemo-qa", "reviewer"]], [`${NORMAL_DIFF}try { run(); } catch (e) { report(e); }\n`, ["nemo-failures", "nemo-qa", "reviewer"]]]) {
    for (const send of [(s) => dispatch(s, "nemo-quality"), (s) => s.omp.emit("tool_call", { toolName: "task", input: { agent: "nemo-quality", task: "x" } }, s.main)]) {
      const s = worktreeSession(t);
      s.write(s.main, "a.js", content);
      const first = send(s);
      assert.equal(first?.block, true, add.join());
      assert.match(first.reason, /needs NORMAL \(.*\), but this run is LIGHT/);
      assert.deepEqual(added(first.reason), add, first.reason);
      assert.equal(send(s), undefined, "the identical call passes");
    }
  }
  const s = worktreeSession(t);
  s.write(s.main, "a.js", NORMAL_DIFF);
  assert.deepEqual(added(dispatch(s, "nemo-quality", "reviewer")?.reason), ["nemo-qa"], "reviewer is in the call");
  const ran = worktreeSession(t);
  ran.write(ran.main, "a.js", NORMAL_DIFF);
  ran.spawn("reviewer");
  assert.deepEqual(added(dispatch(ran, "nemo-quality")?.reason), ["nemo-qa"], "reviewer has run");
});

test("the batch the diff needs passes at once, and a refused call does not count as a dispatch", async (t) => {
  const light = worktreeSession(t);
  light.write(light.main, "a.js", SMALL);
  assert.equal(dispatch(light, "nemo-quality"), undefined, "LIGHT");

  const normal = worktreeSession(t);
  normal.write(normal.main, "a.js", NORMAL_DIFF);
  assert.equal(dispatch(normal, ...SPECIALISTS), undefined, "NORMAL without an implementer agent");

  const critical = worktreeSession(t);
  critical.spawn("nemo-implementer-critical", "nemo-tester");
  critical.write(critical.sub("nemo-implementer-critical"), "src/auth/session.js", SENSITIVE);
  assert.equal(dispatch(critical, ...CRITICAL_SPECIALISTS), undefined, "CRITICAL");

  const refused = worktreeSession(t);
  refused.write(refused.main, "src/auth/session.js", SENSITIVE);
  assert.equal(dispatch(refused, ...SPECIALISTS)?.block, true);
  assert.match(refused.stop()?.reason ?? "", /but the run used LIGHT/, "nobody was spawned");
});

test("a task call is never refused for its risk without a changed diff, without reviewers, from a subagent or when git fails", (t) => {
  const start = (file, content) => {
    const s = worktreeSession(t);
    s.omp.emit("tool_call", { toolName: "write", input: { path: path.join(s.wt.dir, file) } }, s.main);   // the run starts here
    if (content) s.write(s.main, file, content);
    return s;
  };
  assert.equal(dispatch(worktreeSession(t), "nemo-quality"), undefined, "no run yet");
  assert.equal(dispatch(start("src/auth/session.js"), "nemo-quality", "nemo-security"), undefined, "a plan review: nothing changed yet");
  assert.equal(dispatch(start("docs/auth.md", "login\n".repeat(500)), "nemo-quality"), undefined, "docs only");

  const s = start("src/auth/session.js", SENSITIVE);
  for (const agents of [["nemo-implementer"], ["nemo-implementer-critical"], ["nemo-tester"], ["explore", "reviewer"], []]) assert.equal(dispatch(s, ...agents), undefined, `no gated reviewer: ${agents}`);
  assert.equal(s.omp.emit("tool_call", { toolName: "task", input: { tasks: [{ agent: "nemo-quality" }] } }, s.sub("nemo-implementer", s.wt.dir)), undefined, "from a subagent");
  const PATH = process.env.PATH;
  const bin = scratch(t, "sn-fakegit-");
  fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\necho 'fatal: simulated failure' >&2\nexit 2\n", { mode: 0o755 });
  try {
    process.env.PATH = `${bin}${path.delimiter}${PATH}`;
    assert.notEqual(dispatch(s, "nemo-quality")?.block, true, "git fails");
  } finally {
    process.env.PATH = PATH;
  }
  assert.equal(dispatch(s, "nemo-quality")?.block, true, "control: none of these used up the one refusal");
});

test("a second CRITICAL task in the session needs its own nemo-tester and reviewer, in the same repository or another one", async (t) => {
  const all = [...CRITICAL_SPECIALISTS, "nemo-final-review"];
  const missingBoth = /\(CRITICAL\):\n(?=[\s\S]*- nemo-tester: has not run)(?=[\s\S]*- reviewer: has not run)- .*\n- .*$/;
  const s = worktreeSession(t);
  s.spawn(...CRITICAL_TEAM);
  s.write(s.sub("nemo-implementer-critical"), "a.js", SMALL);
  await s.review("PASS", ...all);
  assert.equal(s.sh(PUSH), undefined, "the first task passes");

  s.spawn("nemo-implementer-critical");
  s.write(s.sub("nemo-implementer-critical"), "a.js", `${SMALL}export const c = 3;\n`);
  await s.review("PASS", ...all);
  assert.match(s.sh(PUSH)?.reason ?? "", missingBoth, "the first task's tester and reviewer do not count");
  s.spawn("nemo-tester", "reviewer");
  assert.equal(s.sh(PUSH), undefined, "its own do");

  const other = repo(t);
  s.write(s.main, "src/auth/session.js", "export const ttl = 60;\n", other.dir);
  s.spawn("nemo-implementer-critical");
  await s.review("PASS", ...all);
  assert.match(s.sh(PUSH, other.dir)?.reason ?? "", missingBoth, "a repository first touched afterwards");
  s.spawn("nemo-tester", "reviewer");
  assert.equal(s.sh(PUSH, other.dir), undefined);
});

test("a late final-review task result does not carry a CRITICAL verdict over to newer code", async (t) => {
  const s = worktreeSession(t);
  s.spawn(...CRITICAL_TEAM);
  s.write(s.sub("nemo-implementer-critical"), "a.js", SMALL);
  await s.review("PASS", ...CRITICAL_SPECIALISTS, "nemo-final-review");
  s.write(s.sub("nemo-implementer-critical"), "a.js", `${SMALL}export const c = 3;\n`);
  await taskResult(s, ["nemo-final-review", "PASS"]);
  assert.match(s.sh(PUSH)?.reason ?? "", /nemo-final-review: PASS was for an earlier code state/);
});

test("FIX_REQUIRED, PASS, FIX_REQUIRED on the same tree blocks: the latest verdict wins, not the first of its kind", async (t) => {
  const s = await normalRun(t);
  await s.review("PASS", "nemo-quality");
  for (const v of ["FIX_REQUIRED", "PASS", "FIX_REQUIRED"]) await s.review(v, "nemo-qa");
  assert.match(s.sh(PUSH)?.reason ?? "", /nemo-qa: last verdict FIX_REQUIRED/);
  await s.review("PASS", "nemo-qa");
  assert.equal(s.sh(PUSH), undefined);
});

test("CRITICAL needs quality, QA, security, performance and a final review of the current code", () => {
  const all = [...CRITICAL_SPECIALISTS, "nemo-final-review"];
  const spawned = CRITICAL_TEAM;
  assert.deepEqual(itemsOf(spawned, all.map((a) => verdictOf(a))), []);
  assert.deepEqual(itemsOf(spawned, all.map((a) => verdictOf(a, "PASS", a === "nemo-final-review" ? "t1" : "t0"))), [], "specialists may be older");
  for (const a of all) {
    const others = all.filter((x) => x !== a).map((x) => verdictOf(x));
    assert.deepEqual(itemsOf(spawned, others), [`${a}: no verdict yet`]);
    assert.deepEqual(itemsOf(spawned, [...others, verdictOf(a, "FIX_REQUIRED")]), [`${a}: last verdict FIX_REQUIRED`]);
  }
  assert.deepEqual(itemsOf(spawned, all.map((a) => verdictOf(a, "PASS", a === "nemo-final-review" ? "t0" : "t1"))),
    ["nemo-final-review: PASS was for an earlier code state; review the current one"]);
});

// The items a refused push lists, without the repository line.
const openItems = (s) => (s.sh(PUSH)?.reason ?? "").split("\n- ").slice(1);
const LOWER_MODE = (a) => `${a}: its PASS was given under the rules of a lower mode; re-run it as a CRITICAL review`;
const NOT_IN_NORMAL = ["nemo-security", "nemo-performance", "nemo-final-review"];

test("end to end: quality and QA that passed under NORMAL rules must run again once the run is CRITICAL", async (t) => {
  for (const [first, second] of [SPECIALISTS, [...SPECIALISTS].reverse()]) {
    const s = await normalRun(t);
    await s.review("PASS", ...SPECIALISTS);
    s.write(s.sub("nemo-implementer"), "src/accesstoken.js", "export const ttl = 60;\n");
    s.spawn("nemo-tester", ...NOT_IN_NORMAL);
    await s.review("PASS", ...NOT_IN_NORMAL);
    assert.deepEqual(openItems(s), SPECIALISTS.map(LOWER_MODE), "every agent that had not run has passed");
    s.spawn(first);
    await s.review("PASS", first);
    assert.deepEqual(openItems(s), [LOWER_MODE(second)]);
    s.spawn(second);
    await s.review("PASS", second);
    assert.equal(s.sh(PUSH), undefined);
  }
});

test("a FIX_REQUIRED from NORMAL still blocks in CRITICAL until that reviewer passes there", async (t) => {
  for (const a of SPECIALISTS) {
    const s = await normalRun(t);
    await s.review("FIX_REQUIRED", a);
    s.spawn("nemo-implementer-critical", "nemo-tester");
    await s.review("PASS", ...CRITICAL_SPECIALISTS.filter((x) => x !== a), "nemo-final-review");
    assert.deepEqual(openItems(s), [`${a}: last verdict FIX_REQUIRED`]);
    await s.review("PASS", a);
    assert.equal(s.sh(PUSH), undefined, a);
  }
});

test("a task result that arrives after the run became CRITICAL keeps the mode its reviewer yielded in", async (t) => {
  for (const withId of [true, false]) {
    const s = await normalRun(t);
    await s.review("PASS", ...SPECIALISTS);
    s.spawn("nemo-implementer-critical", "nemo-tester");
    await s.review("PASS", ...NOT_IN_NORMAL);
    const late = () => taskResult(s, ...SPECIALISTS.map((a) => [a, "PASS", withId ? a : undefined]));
    await late();
    assert.deepEqual(openItems(s), SPECIALISTS.map(LOWER_MODE), `id: ${withId}`);
    await s.review("PASS", ...SPECIALISTS);
    await late();
    assert.equal(s.sh(PUSH), undefined, `id: ${withId}, after the CRITICAL reviews`);
  }
});

test("quality and QA started in NORMAL and still running when the run becomes CRITICAL count as NORMAL reviews", async (t) => {
  const s = await normalRun(t);
  s.spawn(...SPECIALISTS);
  s.spawn("nemo-implementer-critical", "nemo-tester");
  await s.review("PASS", ...SPECIALISTS);
  s.spawn(...NOT_IN_NORMAL);
  await s.review("PASS", ...NOT_IN_NORMAL);
  assert.deepEqual(openItems(s), SPECIALISTS.map(LOWER_MODE));
});

test("quality and QA listed before security in one CRITICAL batch count as CRITICAL reviews, also when a refused task call comes in between", async (t) => {
  for (const refusedCall of [false, true]) {
    const s = await normalRun(t);
    s.write(s.sub("nemo-implementer"), "src/accesstoken.js", SENSITIVE);
    assert.equal(dispatch(s, ...CRITICAL_SPECIALISTS), undefined);
    if (refusedCall) assert.equal(dispatch(s, "nemo-qa")?.block, true, "sent before the batch started, so the run still looks NORMAL");
    s.spawn(...CRITICAL_SPECIALISTS);   // one by one, quality and QA first
    await s.review("PASS", ...CRITICAL_SPECIALISTS);
    s.spawn("nemo-tester", "nemo-final-review");
    await s.review("PASS", "nemo-final-review");
    assert.deepEqual(openItems(s), [], `refused call: ${refusedCall}`);
  }
});

test("end to end: a CRITICAL diff cannot be published on NORMAL reviews; the missing agents and a second quality and QA review open it", async (t) => {
  const s = await normalRun(t);
  s.write(s.sub("nemo-implementer"), "src/accesstoken.js", "export const ttl = 60;\n");
  await s.review("PASS", ...SPECIALISTS);
  const reason = s.sh(PUSH)?.reason ?? "";
  assert.match(reason, /risk floor: the diff needs CRITICAL \(security-sensitive paths: src\/accesstoken\.js\)/);
  assert.match(reason, /nemo-security: no verdict yet/);
  assert.match(reason, /nemo-final-review: no verdict yet/);
  assert.match(reason, /nemo-performance: no verdict yet/);
  assert.match(reason, /nemo-tester: has not run/);
  assert.doesNotMatch(reason, /\n- reviewer/, "it ran in the NORMAL batch");
  s.spawn("nemo-tester");
  assert.equal(dispatch(s, ...CRITICAL_SPECIALISTS), undefined);
  s.spawn(...CRITICAL_SPECIALISTS, "nemo-final-review");
  await s.review("PASS", ...CRITICAL_SPECIALISTS, "nemo-final-review");
  assert.equal(s.sh(PUSH), undefined);
});

const DRAFT_ONLY = /^SUPER-NEMO gate: final review requires human review; open the PR as a draft with --draft as the first argument \(gh pr create --draft --title …\); a human marks it ready and merges\.$/;
const PUSH_REFUSED = /^SUPER-NEMO gate: final review requires human review; push to a feature branch only \(.*\); use a bare branch name or HEAD:refs\/heads\/<branch>; a human merges\.$/;

async function humanReview(t, options) {
  const s = worktreeSession(t, new Map(), options);
  s.spawn(...NORMAL_TEAM);
  s.write(s.sub("nemo-implementer"), "a.js", SMALL);
  await s.review("PASS", ...SPECIALISTS);
  await s.review("HUMAN_REVIEW_REQUIRED", "nemo-final-review");
  return s;
}

test("after a final HUMAN_REVIEW_REQUIRED only a push and a draft PR are allowed", async (t) => {
  const s = await humanReview(t);
  for (const c of [PUSH, "gh pr create --draft --title x", "gh pr create -d --fill"]) assert.equal(s.sh(c), undefined, c);
  const refused = ["gh pr create", "gh pr create --title x", "gh pr create --fill", "gh pr create --title -d", "gh pr create --title x -d",
    "gh pr create --draft --draft=false", 'gh pr create -d "-d=false"', "gh pr create -fd", 'gh pr create "--draft"',
    "gh pr ready", "gh pr ready 12", "gh pr merge", "gh pr merge --squash 12"];
  for (const c of refused) {
    const out = s.sh(c);
    assert.equal(out?.block, true, c);
    assert.match(out.reason, DRAFT_ONLY, c);
  }
  assert.equal(s.sh("gh pr create --draft --title x"), undefined, "a refused command changes nothing");
});

test("after a final PASS a ready PR, marking ready, merging and a push to main are allowed", async (t) => {
  const s = worktreeSession(t);
  s.spawn(...NORMAL_TEAM);
  s.write(s.sub("nemo-implementer"), "a.js", SMALL);
  await s.review("PASS", ...SPECIALISTS, "nemo-final-review");
  for (const c of ["gh pr create --title x", "gh pr ready", "gh pr merge --squash 12", "git push origin HEAD:main"]) assert.equal(s.sh(c), undefined, c);
});

test("draft-only survives a push followed by a docs edit, and a stop", async (t) => {
  const docs = await humanReview(t);
  assert.equal(docs.sh(PUSH), undefined);
  docs.write(docs.main, "README.md", "# notes\n");
  assert.equal(docs.stop(), undefined, "a docs edit opens no gate");
  assert.match(docs.sh("gh pr merge")?.reason ?? "", DRAFT_ONLY);
  assert.match(docs.sh("gh pr ready")?.reason ?? "", DRAFT_ONLY);
  assert.equal(docs.sh("gh pr create --draft --fill"), undefined);

  const stopped = await humanReview(t);
  assert.equal(stopped.stop(), undefined);
  assert.match(stopped.sh("gh pr merge")?.reason ?? "", DRAFT_ONLY);
});

test("draft-only lasts for the session: no later PASS, reset or reviewed code change lifts it", async (t) => {
  const same = await humanReview(t);
  await same.review("PASS", "nemo-final-review");
  assert.match(same.sh("gh pr ready")?.reason ?? "", DRAFT_ONLY, "a final PASS on the same code state");

  const later = await humanReview(t);
  later.write(later.sub("nemo-implementer"), "a.js", `${SMALL}export const c = 3;\n`);
  await later.review("PASS", ...SPECIALISTS, "nemo-final-review");
  assert.match(later.sh("gh pr ready")?.reason ?? "", DRAFT_ONLY, "a final PASS on a later code state in the same run");

  const s = await humanReview(t);
  assert.equal(s.sh(PUSH), undefined);   // the passing state resets the run
  await s.review("PASS", "nemo-final-review");
  assert.match(s.sh("gh pr ready")?.reason ?? "", DRAFT_ONLY, "after the reset, a final PASS on the same code state");
  s.write(s.main, "a.js", `${SMALL}export const c = 3;\n`);   // a LIGHT change: nemo-quality alone closes its gate
  await s.review("PASS", "nemo-quality");
  assert.match(s.sh("gh pr ready")?.reason ?? "", DRAFT_ONLY, "a closed LIGHT gate");
  s.spawn(...NORMAL_TEAM);
  s.write(s.sub("nemo-implementer"), "a.js", `${SMALL}export const c = 4;\n`);
  assert.match(s.sh("gh pr ready")?.reason ?? "", /publication waits/);
  await s.review("PASS", ...SPECIALISTS, "nemo-final-review");
  for (const c of ["gh pr ready", "gh pr create --title x", "gh pr merge --squash 12"]) assert.match(s.sh(c)?.reason ?? "", DRAFT_ONLY, c);
  for (const c of [PUSH, "gh pr create --draft --fill"]) assert.equal(s.sh(c), undefined, c);
});

test("draft-only survives removing the worktree that got HUMAN_REVIEW_REQUIRED", async (t) => {
  const s = await humanReview(t);
  const other = repo(t);
  withOrigin(other.git);
  fs.rmSync(s.wt.dir, { recursive: true, force: true });
  assert.match(s.sh("gh pr ready", other.dir)?.reason ?? "", DRAFT_ONLY);
  assert.match(s.sh("gh pr merge --squash 12", other.dir)?.reason ?? "", DRAFT_ONLY);
  assert.equal(s.sh("gh pr create --draft --fill", other.dir), undefined, "the other repository has no open gate");
});

test("a final HUMAN_REVIEW_REQUIRED limits publication only once a repository has changes", async (t) => {
  const s = worktreeSession(t, new Map(), { inCheckout: true });
  s.spawn(...NORMAL_TEAM);   // the main checkout gets a run; nothing has changed yet
  assert.deepEqual([...s.runs.keys()], [s.session]);
  await s.review("HUMAN_REVIEW_REQUIRED", "nemo-final-review");
  for (const c of ["gh pr create --title x", "gh pr ready"]) assert.equal(s.sh(c), undefined, c);

  s.write(s.sub("nemo-implementer"), "a.js", SMALL);   // the worktree of the main checkout changes
  await s.review("PASS", ...SPECIALISTS);
  await s.review("HUMAN_REVIEW_REQUIRED", "nemo-final-review");
  assert.match(s.sh("gh pr ready")?.reason ?? "", DRAFT_ONLY);
  assert.equal(s.sh("git push -u origin HEAD"), undefined, "the worktree's feature branch may be pushed");
});

test("while draft-only, git push may only update a feature branch", async (t) => {
  const s = await humanReview(t);
  const git = s.wt.git;
  git("branch", "feature");   // a bare <src> must name a real local branch
  const refused = (c) => assert.match(s.sh(c)?.reason ?? "", PUSH_REFUSED, c);
  for (const c of ["git push origin HEAD:main", "git push origin HEAD:refs/heads/main", "git push origin main", "git push origin refs/heads/master",
    "git push origin feature HEAD:main", "git push origin +HEAD:feature", "git push --force origin feature", "git push -f origin feature",
    "git push --force-with-lease origin feature", "git push --mirror origin", "git push --all origin", "git push --delete origin feature",
    "git push -d origin feature", "git push --tags origin", "git push origin :feature", "git push origin :", "git -c push.default=matching push"]) refused(c);
  for (const c of ["git push -u origin HEAD:refs/heads/feature", "git push origin feature", "git push origin HEAD", "git push"]) assert.equal(s.sh(c), undefined, c);

  git("config", "branch.work.remote", "origin");
  git("config", "branch.work.merge", "refs/heads/main");
  refused("git push");   // a bare push on a branch tracking main
  git("config", "branch.work.merge", "refs/heads/work");
  assert.equal(s.sh("git push"), undefined, "a bare push on a branch tracking itself");

  git("config", "remote.origin.push", "refs/heads/feature:refs/heads/main");
  for (const c of ["git push", "git push origin feature"]) refused(c);
  git("config", "--unset", "remote.origin.push");
  git("config", "remote.origin.mirror", "true");
  refused("git push origin feature");
  git("config", "--unset", "remote.origin.mirror");

  git("checkout", "-q", "--detach");
  for (const c of ["git push", "git push origin HEAD"]) refused(c);
  git("checkout", "-q", "work");

  git("checkout", "-q", "-b", "feat");
  git("config", "branch.feat.remote", "origin");
  git("config", "branch.feat.merge", "refs/heads/feature-x");
  for (const c of ["git push origin feat", "git push"]) assert.equal(s.sh(c), undefined, `${c}, push.default unset`);
  git("config", "push.default", "simple");
  assert.equal(s.sh("git push origin feat"), undefined, "push.default=simple");
  git("config", "push.default", "upstream");   // a bare <branch> goes to its upstream branch
  git("config", "branch.feat.merge", "refs/heads/main");
  for (const c of ["git push -u origin feat", "git push origin HEAD"]) refused(c);
  git("config", "branch.feat.merge", "refs/heads/feature-x");
  assert.equal(s.sh("git push -u origin feat"), undefined, "push.default=upstream, tracking a feature branch");
  git("config", "--add", "branch.feat.merge", "refs/heads/feature-y");
  refused("git push");   // several upstream branches
  git("config", "--unset-all", "branch.feat.merge");
  git("config", "--unset", "push.default");

  for (const c of ["git push upstream feat", "git push git@github.com:o/r.git feat", "git push . feat:x"]) refused(c);   // only origin
  git("config", "branch.feat.remote", "fork");
  refused("git push");
  git("config", "branch.feat.remote", "origin");
  git("config", "branch.feat.pushRemote", "fork");
  refused("git push");
  git("config", "--unset", "branch.feat.pushRemote");
  git("config", "remote.pushDefault", "fork");
  refused("git push");
  git("config", "--unset", "remote.pushDefault");
  git("config", "--unset", "branch.feat.remote");
  assert.equal(s.sh("git push"), undefined, "a bare push with no remote config goes to origin");

  git("tag", "v1");
  git("branch", "main");
  git("symbolic-ref", "refs/heads/alias", "refs/heads/main");
  for (const c of ["git push origin v1", "git push origin v1:feat", "git push origin HEAD:refs/tags/x", "git push origin HEAD:tags/x",
    "git push origin feat:refs/notes/x", "git push origin alias", "git push origin nope"]) refused(c);
  const sha = git("rev-parse", "HEAD").trim();
  for (const c of ["git push origin feat", "git push origin HEAD:feat", `git push origin ${sha}:refs/heads/feat`]) assert.equal(s.sh(c), undefined, c);
  git("checkout", "-q", "--detach");
  refused("git push origin HEAD");
  assert.equal(s.sh("git push origin HEAD:feat"), undefined, "detached HEAD to a named feature branch");
  git("checkout", "-q", "feat");
  git("config", "push.followTags", "true");   // tags would travel with any push
  for (const c of ["git push origin feat", "git push origin HEAD:feat", "git push"]) refused(c);
  git("config", "--unset", "push.followTags");

  git("branch", "feature-x");
  git("symbolic-ref", "refs/heads/alias", "refs/heads/feature-x");
  refused("git push origin alias");   // a symbolic branch, even to a feature branch
  git("symbolic-ref", "refs/heads/x", "refs/heads/feature-x");
  git("config", "branch.x.merge", "refs/heads/main");
  git("config", "push.default", "upstream");
  refused("git push origin x");
  git("config", "--unset", "branch.x.merge");

  git("config", "branch.feat.merge", "refs/heads/main");
  git("config", "push.default", "tracking");   // the deprecated name of upstream
  refused("git push -u origin feat");
  git("config", "push.default", "simple");   // simple pushes a branch to the same name
  assert.equal(s.sh("git push -u origin feat"), undefined, "push.default=simple, tracking main");
  git("config", "--unset", "push.default");
  git("config", "--unset", "branch.feat.merge");

  for (const value of ["on-demand", "only"]) {
    git("config", "push.recurseSubmodules", value);
    refused("git push origin feat");
  }
  git("config", "push.recurseSubmodules", "check");
  assert.equal(s.sh("git push origin feat"), undefined, "push.recurseSubmodules=check pushes nothing else");
  git("config", "--unset", "push.recurseSubmodules");
  git("config", "submodule.recurse", "true");
  refused("git push origin feat");
  git("config", "--unset", "submodule.recurse");

  git("branch", "topic/foo");   // "feature" is already a branch, so "feature/foo" cannot be one
  git("branch", "2026/11/IT-1/foo");
  for (const c of ["git push origin feat:notes/x", "git push origin HEAD:notes/x", "git push origin HEAD:deploy/prod",
    "git push origin HEAD:2026/11/IT-1/foo", "git push origin feat:remotes/origin/x"]) refused(c);   // a slash outside refs/heads/ or heads/
  for (const c of ["git push origin HEAD:refs/heads/topic/foo", "git push origin HEAD:refs/heads/2026/11/IT-1/foo", "git push origin HEAD:heads/feat",
    "git push origin HEAD:feat", "git push origin topic/foo", "git push -u origin 2026/11/IT-1/foo"]) assert.equal(s.sh(c), undefined, c);
  git("branch", "other");
  for (const c of ["git push origin other:sub:main", "git push origin HEAD:a:feat"]) refused(c);   // more than one ":"
  assert.equal(s.sh("git push origin HEAD:refs/heads/feat"), undefined);

  git("branch", "tag");
  git("update-ref", "refs/tags/HEAD", "HEAD");
  for (const c of ["git push origin tag HEAD", "git push origin tag v1", "git push origin feat tag v1"]) refused(c);   // `tag <name>` pushes a tag
  git("update-ref", "-d", "refs/tags/HEAD");
  git("branch", "-D", "tag");
  git("config", "remotes.origin", "origin fork");   // a remote group named origin pushes to fork too
  refused("git push origin feat");
  git("config", "--unset", "remotes.origin");
  assert.equal(s.sh("git push origin feat"), undefined);
  git("checkout", "-q", "work");

  git("update-ref", "refs/remotes/origin/trunk", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  for (const c of ["git push origin HEAD:trunk", "git push origin refs/heads/trunk", "git push origin main"]) refused(c);
  assert.equal(s.sh("git push origin feature"), undefined);
  git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  refused("git push origin feature");   // origin's default branch is unknown: refused
});

// ---------------------------------------------------------------- sn publish

const SN = path.join(REPO, "sn");
const UNCLEAR = /^SUPER-NEMO gate: publish with `~\/\.super-nemo\/current\/sn publish …` \(or another explicit path to this checkout's sn\) as one plain command/;

function scratch(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// A script named sn that is not this checkout's launcher.
function lookAlike(t) {
  const dir = scratch(t, "sn-fake-");
  fs.writeFileSync(path.join(dir, "sn"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return dir;
}
function withEnv(t, key, value) {
  const old = process.env[key];
  process.env[key] = value;
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
}

test("sn publish is accepted only as one plain command of this checkout's launcher", (t) => {
  const base = fs.realpathSync(os.tmpdir());
  const accepted = [`${SN} publish`, `${SN} publish --no-pr`, `${SN} publish --remote origin --base main --title "Fix the parser" --body-file pr.md`,
    `${SN} publish --title 'a; b && c | d'`, `cd ${base} && ${SN} publish --no-pr`, `cd '${base}' && ${SN} publish`];
  for (const c of accepted) {
    assert.ok(publishes(c), `gated: ${c}`);
    assert.equal(publishDir(c, base), base, c);
  }
  assert.equal(publishDir("./sn publish --no-pr", REPO), REPO, "./sn");
  const lib = path.join(REPO, "lib");
  assert.equal(publishDir("../sn publish --no-pr", lib), lib, "../sn");
  assert.equal(publishDir(`cd ${lib} && ../sn publish`, "/"), lib, "a relative launcher path is resolved from the cd target");
  const home = scratch(t, "sn-home-");
  fs.mkdirSync(path.join(home, "bin"));
  fs.symlinkSync(SN, path.join(home, "bin", "sn"));
  withEnv(t, "HOME", home);
  assert.equal(publishDir("~/bin/sn publish --no-pr", base), base, "~/ path linking to the launcher");

  const refused = [`${SN} publish && git push origin main`, `${SN} publish; git push origin main`, `${SN} publish || true`, `${SN} publish | tee log`,
    `${SN} publish &`, `${SN} publish > out`, `${SN} publish --title "$(cat x)"`, `${SN} publish --title "\`id\`"`, `${SN} publish --title \`id\``,
    `${SN} publish --title $HOME`, `${SN} publish --body-file <(cat x)`, `${SN} publish --title "a\\"; git push origin main"`,
    `${SN} publish\ngit push origin main`, `cd /tmp && ${SN} publish\ngit push`, `env ${SN} publish`, `sh -c '${SN} publish'`, `bash -c "${SN} publish"`,
    `timeout 60 ${SN} publish`, `eval ${SN} publish`, `X=1 ${SN} publish`, `node ${path.join(REPO, "lib", "sn.mjs")} publish --no-pr`,
    `cd repo && ${SN} publish`, `cd /tmp; ${SN} publish`, `{ ${SN} publish; }`];
  for (const c of refused) {
    assert.ok(publishes(c), `still gated: ${c}`);
    assert.equal(publishDir(c, base), null, c);
  }
});

test("an sn that does not resolve to this checkout's launcher is refused", (t) => {
  const base = fs.realpathSync(os.tmpdir());
  const fake = lookAlike(t);
  const copy = scratch(t, "sn-copy-");
  fs.copyFileSync(SN, path.join(copy, "sn"));
  fs.chmodSync(path.join(copy, "sn"), 0o755);
  for (const c of [`${fake}/sn publish --no-pr`, `${copy}/sn publish --no-pr`, `cd ${fake} && ./sn publish`]) assert.equal(publishDir(c, base), null, c);
  assert.equal(publishDir("./sn publish", fake), null, "a relative sn in another directory");
  const home = scratch(t, "sn-home-");
  fs.mkdirSync(path.join(home, "bin"));
  fs.copyFileSync(path.join(fake, "sn"), path.join(home, "bin", "sn"));
  fs.chmodSync(path.join(home, "bin", "sn"), 0o755);
  withEnv(t, "HOME", home);
  assert.equal(publishDir("~/bin/sn publish", base), null, "~/ path to a look-alike");

  // Symlinks resolve before `..`: <d>/bridge/../sn is <elsewhere>/sn, not <d>/sn.
  const d = scratch(t, "sn-bridge-");
  const elsewhere = lookAlike(t);
  fs.mkdirSync(path.join(elsewhere, "inner"));
  fs.symlinkSync(SN, path.join(d, "sn"));
  fs.symlinkSync(path.join(elsewhere, "inner"), path.join(d, "bridge"));
  assert.equal(publishDir(`${d}/sn publish`, base), base, "control: the launcher link itself is accepted");
  for (const c of [`${d}/bridge/../sn publish`, "./bridge/../sn publish", `cd ${d} && ./bridge/../sn publish`]) {
    assert.equal(publishDir(c, d), null, c);
  }
});

test("a bare sn publish is refused even when PATH resolves sn to this checkout's launcher", (t) => {
  const base = fs.realpathSync(os.tmpdir());
  const linked = scratch(t, "sn-bin-");
  fs.symlinkSync(SN, path.join(linked, "sn"));
  withEnv(t, "PATH", `${linked}${path.delimiter}${process.env.PATH}`);
  for (const c of ["sn publish --no-pr", `cd ${base} && sn publish --title x --body-file pr.md`, "lib/../sn publish"]) {
    assert.ok(publishes(c), `gated: ${c}`);
    assert.equal(publishDir(c, REPO), null, c);
  }
});

test("quoted or split forms of sn publish are publish commands: refused to subagents, blocked for the orchestrator", (t) => {
  const { dir } = repo(t);
  const omp = fakeOmp();
  register(omp.pi, { runs: new Map(), impeccable: null });
  const main = { cwd: dir, agent: { kind: "main" } };
  const mjs = path.join(REPO, "lib", "sn.mjs");
  for (const c of ['sn "publish"', "sn 'publish'", 'sn publ""ish', "sn pub''lish", `${SN} "publish" --no-pr`, `"${SN}" publish`, `node lib/sn.mjs "publish"`,
    `node ${mjs} 'publish' --no-pr`, 'sn \\publish', "s\\n publish", '"sn" publish']) {
    assert.ok(publishes(c), `orchestrator gate: ${c}`);
    assert.ok(subagentPublishes(c), `subagent gate: ${c}`);
    assert.match(policy("nemo-implementer", "bash", { command: c })?.reason ?? "", /only the primary orchestrator may publish/, c);
    const out = omp.emit("tool_call", { toolName: "bash", input: { command: c } }, main);
    assert.equal(out?.block, true, c);
    assert.match(out.reason, new RegExp(`${UNCLEAR.source}|publication waits`), c);
  }
});

test("subagents may never run sn publish, in any shape", () => {
  for (const agent of ["nemo-implementer", "nemo-implementer-critical", "nemo-tester", "nemo-quality", "nemo-qa"]) {
    for (const c of [`${SN} publish --no-pr`, "sn publish", `cd /tmp && ${SN} publish`, `node ${path.join(REPO, "lib", "sn.mjs")} publish`, "x=$(sn publish)", "echo ok && ~/sn publish"]) {
      assert.ok(subagentPublishes(c), c);
      assert.match(policy(agent, "bash", { command: c })?.reason ?? "", /only the primary orchestrator may publish/, `${agent}: ${c}`);
    }
  }
});

test("sn publish waits for the review gates like git push and stays refused to subagents", async (t) => {
  const s = worktreeSession(t);
  s.spawn(...CRITICAL_TEAM);
  s.write(s.sub("nemo-implementer-critical"), "a.js", SMALL);
  const publish = `${SN} publish --title x --body-file pr.md`;
  assert.match(s.sh(publish)?.reason ?? "", /publication waits[\s\S]*nemo-quality: no verdict yet/);
  assert.match(s.sh(`cd ${s.wt.dir} && ${SN} publish --no-pr`, s.session)?.reason ?? "", /publication waits/);
  await s.review("PASS", ...CRITICAL_SPECIALISTS);
  assert.match(s.sh(publish)?.reason ?? "", /nemo-final-review: no verdict yet/, "the final review still gates sn publish in CRITICAL");
  await s.review("PASS", "nemo-final-review");
  const sub = s.omp.emit("tool_call", { toolName: "bash", input: { command: publish, cwd: s.wt.dir } }, s.sub("nemo-implementer", s.wt.dir));
  assert.match(sub?.reason ?? "", /only the primary orchestrator may publish/);
  assert.match(s.sh(`${lookAlike(t)}/sn publish --no-pr`)?.reason ?? "", UNCLEAR, "a look-alike sn is not accepted even after review");
  assert.equal(s.sh(publish), undefined);
});

test("after a final HUMAN_REVIEW_REQUIRED sn publish is allowed; draft-only still holds for gh, look-alikes and chains", async (t) => {
  const s = await humanReview(t);
  for (const c of [`${SN} publish --title x --body-file pr.md`, `${SN} publish --no-pr`, `cd ${s.wt.dir} && ${SN} publish --base main --title "Fix it" --body-file pr.md`]) {
    assert.equal(s.sh(c), undefined, c);
  }
  for (const c of ["gh pr create --title x", "gh pr ready", "gh pr merge --squash 12"]) assert.match(s.sh(c)?.reason ?? "", DRAFT_ONLY, c);
  assert.match(s.sh("git push origin HEAD:main")?.reason ?? "", PUSH_REFUSED);
  for (const c of [`${lookAlike(t)}/sn publish --no-pr`, `${SN} publish --no-pr && gh pr ready`, `${SN} publish --no-pr; git push origin HEAD:main`,
    `node ${path.join(REPO, "lib", "sn.mjs")} publish --no-pr`]) {
    const out = s.sh(c);
    assert.equal(out?.block, true, c);
    assert.match(out.reason, UNCLEAR, c);
  }
  assert.equal(s.sh("gh pr create --draft --title x"), undefined, "existing draft shapes keep working");
});

const SN_ORIGIN_ONLY = /^SUPER-NEMO gate: final review requires human review; draft-only allows sn publish only to origin: omit --remote or pass --remote origin; a human publishes anywhere else\.$/;

test("while draft-only, sn publish may only target origin; every other or unclear --remote is refused", async (t) => {
  const s = await humanReview(t);
  for (const args of ["", " --remote origin", " --remote=origin", ' --remote "origin"', " --remote 'origin'", " --title x --remote origin --no-pr"]) {
    assert.equal(s.sh(`${SN} publish${args}`), undefined, args || "no --remote");
  }
  assert.equal(s.sh(`cd ${s.wt.dir} && ${SN} publish --remote origin`), undefined, "cd form to origin");
  const refused = [" --remote other", " --remote=other", ' --remote "other"', " --remote 'other'", " --remote origin --remote other",
    " --remote=origin --remote=other", " --remote origin --remote=other", " --remote", " --remote=", ' "--remote=other"', ' --remote "origin "',
    " --remote origin2", " --remote --title", " --title x --remote"];
  for (const args of refused) {
    const out = s.sh(`${SN} publish${args}`);
    assert.equal(out?.block, true, args);
    assert.match(out.reason, SN_ORIGIN_ONLY, args);
  }
  assert.match(s.sh(`cd ${s.wt.dir} && ${SN} publish --remote=other`)?.reason ?? "", SN_ORIGIN_ONLY, "cd form to another remote");
  const unclear = s.sh(`${SN} publish --remote="origin"`);
  assert.equal(unclear?.block, true, "a partly quoted word is not one plain shell word");
  assert.match(unclear.reason, UNCLEAR);
  assert.equal(s.sh(`${SN} publish --remote origin`), undefined, "a refused command changes nothing");
});

test("outside draft-only, sn publish to another remote waits only for the review gates", async (t) => {
  const s = worktreeSession(t);
  s.spawn(...NORMAL_TEAM);
  s.write(s.sub("nemo-implementer"), "a.js", SMALL);
  assert.match(s.sh(`${SN} publish --remote other`)?.reason ?? "", /publication waits/);
  await s.review("PASS", ...SPECIALISTS, "nemo-final-review");
  for (const c of [`${SN} publish --remote other`, `${SN} publish --remote=other`, `${SN} publish --remote origin --remote other`]) assert.equal(s.sh(c), undefined, c);
});

test("the unclear-publish message points at a help command the gate does not block", (t) => {
  const { dir } = repo(t);
  const omp = fakeOmp();
  register(omp.pi, { runs: new Map(), impeccable: null });
  const reason = omp.emit("tool_call", { toolName: "bash", input: { command: "cd x; git push" } }, { cwd: dir, agent: { kind: "main" } })?.reason ?? "";
  assert.match(reason, UNCLEAR);
  assert.ok(reason.includes("`~/.super-nemo/current/sn --help`"), reason);
  assert.ok(!reason.includes("sn publish --help"), reason);
  assert.equal(publishes("~/.super-nemo/current/sn --help"), false, "the hinted command is not itself gated");
});
