import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { MODELS, REPO } from "./helpers.mjs";

function smokeRepo(t, { change = true, passing = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sn-smoke-"));
  const sessions = fs.mkdtempSync(path.join(os.tmpdir(), "sn-sessions-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(sessions, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, "package.json"), '{ "type": "module", "scripts": { "test": "node --test" } }\n');
  fs.writeFileSync(path.join(dir, "math.test.js"), 'import { test } from "node:test";\ntest("ok", () => {});\n');
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "init");
  if (change) fs.writeFileSync(path.join(dir, "math.js"), "export const sub = (a, b) => a - b;\n");
  if (!passing) fs.writeFileSync(path.join(dir, "math.test.js"), 'import { test } from "node:test";\ntest("bad", () => { throw new Error("x"); });\n');
  return { dir, sessions };
}

const { NODE_TEST_CONTEXT, ...cleanEnv } = process.env;
const assertRun = (mode, sessions, dir, evidencePath) =>
  spawnSync("node", [path.join(REPO, "evals", "assert-run.mjs"), mode, sessions, dir, ...(evidencePath === undefined ? [] : [evidencePath])], { encoding: "utf8", env: cleanEnv });

const taskCall = (...agents) => ({
  type: "message",
  message: { role: "assistant", content: [{ type: "toolCall", name: "task", arguments: { tasks: agents.map((agent) => typeof agent === "string" ? { agent, name: agent, task: "x" } : agent) } }] },
});

function writeSession(file, header, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [{ type: "title", v: 1 }, { type: "session", ...header }, ...entries].map((e) => JSON.stringify(e)).join("\n"));
}

function performanceEvidence(dir) {
  return {
    cwd: fs.realpathSync(dir),
    modelRoles: { "advisor-critical": "alpha/big:high", "nemo-review": "beta/sol:high" },
    agentModelOverrides: { "nemo-performance": "@advisor-critical" },
    agentAdvisor: {},
    models: JSON.parse(fs.readFileSync(MODELS, "utf8")).models,
  };
}

function run(mode, { dir, sessions }, calls, evidence = performanceEvidence(dir)) {
  writeSession(path.join(sessions, "main.jsonl"), { cwd: dir }, calls);
  const evidencePath = path.join(sessions, "performance.json");
  fs.writeFileSync(evidencePath, JSON.stringify(evidence));
  const res = assertRun(mode, sessions, dir, mode === "critical" ? evidencePath : undefined);
  return { code: res.status, out: res.stdout + res.stderr };
}

test("light passes with exactly one nemo-quality and ignores subagent sessions", (t) => {
  const r = smokeRepo(t);
  writeSession(path.join(r.sessions, "main", "Impl.jsonl"), { cwd: r.dir, parentSession: "main.jsonl" }, [taskCall("nemo-implementer")]);
  const res = run("light", r, [taskCall("nemo-quality")]);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /smoke: PASS/);
});

test("light fails when an implementer was spawned", (t) => {
  const res = run("light", smokeRepo(t), [taskCall("nemo-implementer"), taskCall("nemo-quality")]);
  assert.equal(res.code, 1);
  assert.match(res.out, /expected agents exactly \[nemo-quality\]/);
});

const rejects = (t, mode, calls, diagnostic) => {
  const res = run(mode, smokeRepo(t), calls);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, diagnostic);
  assert.match(res.out, /smoke: FAIL/);
};

for (const mode of ["normal", "auto", "implicit"]) {
  const author = taskCall("nemo-implementer");
  const review = taskCall("nemo-quality", "nemo-qa", "reviewer");

  test(`${mode} passes with one implementer, quality, QA and the native reviewer, also after a fix loop or with nemo-failures`, (t) => {
    for (const calls of [
      [author, review],
      [author, review, author, taskCall("nemo-qa")],
      [author, taskCall("nemo-quality", "nemo-qa", "reviewer", "nemo-failures")],
    ]) {
      const res = run(mode, smokeRepo(t), calls);
      assert.equal(res.code, 0, res.out);
      assert.match(res.out, /smoke: PASS/);
    }
  });

  for (const [name, calls, diagnostic] of [
    ["a run with a separate tester", [author, taskCall("nemo-tester"), review], /unexpected agent nemo-tester/],
    ["a run with a final review", [author, review, taskCall("nemo-final-review")], /unexpected agent nemo-final-review/],
    ["a run without the implementer", [review], /missing agent nemo-implementer/],
    ["the critical implementer in its place", [taskCall("nemo-implementer-critical"), review], /missing agent nemo-implementer /],
    ["a run without QA", [author, taskCall("nemo-quality", "reviewer")], /missing agent nemo-qa/],
    ["a run without the quality review", [author, taskCall("nemo-qa", "reviewer")], /missing agent nemo-quality/],
    ["a run without the native reviewer", [author, taskCall("nemo-quality", "nemo-qa")], /missing agent reviewer/],
    ["the native reviewer in its own task call", [author, taskCall("nemo-quality", "nemo-qa"), taskCall("reviewer")], /in one task call/],
  ]) test(`${mode} rejects ${name}`, (t) => rejects(t, mode, calls, diagnostic));
}

const CRITICAL_BATCH = ["nemo-security", "nemo-quality", "nemo-qa", "nemo-performance", "reviewer"];

test("critical passes with a tester and the complete workflow", (t) => {
  const res = run("critical", smokeRepo(t), criticalCalls());
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /smoke: PASS/);
});

for (const agent of ["nemo-implementer-critical", "nemo-tester", ...CRITICAL_BATCH, "nemo-final-review"]) {
  test(`critical rejects an otherwise complete workflow without ${agent}, also when only a subagent spawned it`, (t) => {
    const r = smokeRepo(t);
    const calls = criticalCalls().map((call) => taskCall(...call.message.content[0].arguments.tasks.map((task) => task.agent).filter((a) => a !== agent)));
    writeSession(path.join(r.sessions, "main", "Impl.jsonl"), { cwd: r.dir, parentSession: "main.jsonl" }, [taskCall(agent)]);
    const res = run("critical", r, calls);
    assert.equal(res.code, 1, res.out);
    assert.match(res.out, new RegExp(`missing agent ${agent}`));
    assert.match(res.out, /smoke: FAIL/);
  });
}

test("critical rejects a tester that did not start after the implementer in a separate task call", (t) => {
  const [impl, tester, batch, final] = criticalCalls();
  for (const calls of [
    [tester],
    [tester, batch, final],
    [tester, impl, tester, batch, final],
    [taskCall("nemo-implementer-critical", "nemo-tester"), batch, final],
  ]) rejects(t, "critical", calls, /nemo-tester after nemo-implementer-critical in a separate task call/);
});

test("critical requires performance review in the main session", (t) => {
  const r = smokeRepo(t);
  const calls = [
    taskCall("nemo-implementer-critical"),
    taskCall("nemo-tester"),
    taskCall("nemo-security", "nemo-quality", "nemo-qa", "reviewer"),
    taskCall("nemo-final-review"),
  ];
  const missing = run("critical", r, calls);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /missing agent nemo-performance/);

  writeSession(path.join(r.sessions, "main", "Impl.jsonl"), { cwd: r.dir, parentSession: "main.jsonl" }, [taskCall("nemo-performance")]);
  const subagentOnly = run("critical", r, calls);
  assert.equal(subagentOnly.code, 1);
  assert.match(subagentOnly.out, /missing agent nemo-performance/);

  const ok = run("critical", r, [
    calls[0],
    calls[1],
    criticalBatch(),
    calls[3],
  ]);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /smoke: PASS/);
});

function criticalBatch() {
  return taskCall(...CRITICAL_BATCH);
}

test("critical rejects performance dispatched separately or after final review", (t) => {
  const r = smokeRepo(t);
  const review = taskCall("nemo-security", "nemo-quality", "nemo-qa", "reviewer");
  const performance = taskCall("nemo-performance");
  const impl = taskCall("nemo-implementer-critical");
  const tester = taskCall("nemo-tester");
  const final = taskCall("nemo-final-review");
  for (const calls of [
    [impl, tester, review, performance, final],
    [impl, tester, review, final, performance],
    [impl, tester, final, criticalBatch()],
    [impl, tester, final, criticalBatch(), final],
  ]) {
    const res = run("critical", r, calls);
    assert.equal(res.code, 1, res.out);
    assert.match(res.out, /full critical review batch before nemo-final-review/);
  }
  const preplan = run("critical", r, [
    taskCall("nemo-quality"), impl, tester, criticalBatch(), final,
  ]);
  assert.equal(preplan.code, 0, preplan.out);
});

const criticalCalls = () => [
  taskCall("nemo-implementer-critical"), taskCall("nemo-tester"), criticalBatch(), taskCall("nemo-final-review"),
];

test("ordinary per-call models are rejected even with usable native performance selection", (t) => {
  const r = smokeRepo(t);
  for (const agent of ["nemo-performance", "nemo-tester", "nemo-implementer-critical"]) {
    const calls = criticalCalls();
    for (const call of calls) {
      for (const task of call.message.content[0].arguments.tasks) {
        if (task.agent === agent) task.model = "@advisor-critical";
      }
    }
    const res = run("critical", r, calls);
    assert.equal(res.code, 1, res.out);
  }
});

for (const override of ["@advisor-critical", "@custom", "alpha/big:high", "@custom:high"]) {
  test(`critical accepts equivalent native performance selection ${override}`, (t) => {
    const r = smokeRepo(t);
    const evidence = performanceEvidence(r.dir);
    evidence.modelRoles.custom = override === "@custom:high" ? "alpha/big:medium" : "alpha/big:high";
    evidence.agentModelOverrides["nemo-performance"] = override;
    const res = run("critical", r, criticalCalls(), evidence);
    assert.equal(res.code, 0, res.out);
  });
}

test("critical rejects missing, weaker, unavailable and thinking-mismatched native selection", (t) => {
  const r = smokeRepo(t);
  for (const mutate of [
    (e) => { delete e.agentModelOverrides["nemo-performance"]; },
    (e) => { e.agentModelOverrides["nemo-performance"] = "@nemo-review"; },
    (e) => { e.agentModelOverrides["nemo-performance"] = "alpha/big:medium"; },
    (e) => { e.agentModelOverrides["nemo-performance"] = "@missing"; },
    (e) => { e.modelRoles["advisor-critical"] = "absent/model:high"; },
    (e) => { e.modelRoles["advisor-critical"] = "alpha/big:impossible"; },
    (e) => { e.modelRoles.custom = "alpha/plain"; e.agentModelOverrides["nemo-performance"] = "@custom:high"; },
  ]) {
    const evidence = performanceEvidence(r.dir);
    mutate(evidence);
    const res = run("critical", r, criticalCalls(), evidence);
    assert.equal(res.code, 1, res.out);
  }
});

test("reviewer fallback requires both implementer advisors off and no advisor roles", (t) => {
  const r = smokeRepo(t);
  const fallback = performanceEvidence(r.dir);
  delete fallback.modelRoles["advisor-critical"];
  fallback.agentAdvisor = { "nemo-implementer": "off", "nemo-implementer-critical": "off" };
  fallback.agentModelOverrides["nemo-performance"] = "@nemo-review";
  assert.equal(run("critical", r, criticalCalls(), fallback).code, 0);
  for (const mutate of [
    (e) => { delete e.agentAdvisor["nemo-implementer"]; },
    (e) => { e.agentAdvisor["nemo-implementer-critical"] = "on"; },
    (e) => { e.modelRoles.advisor = "alpha/big:medium"; },
    (e) => { e.modelRoles["advisor-critical"] = ""; },
  ]) {
    const evidence = structuredClone(fallback);
    mutate(evidence);
    const res = run("critical", r, criticalCalls(), evidence);
    assert.equal(res.code, 1, res.out);
  }
});

test("critical requires well-formed evidence for this repository", (t) => {
  const r = smokeRepo(t);
  writeSession(path.join(r.sessions, "main.jsonl"), { cwd: r.dir }, criticalCalls());
  assert.equal(assertRun("critical", r.sessions, r.dir).status, 2);
  const evidencePath = path.join(r.sessions, "invalid.json");
  for (const text of ["not json", "null", "[]", JSON.stringify({ ...performanceEvidence(r.dir), cwd: r.sessions }),
    JSON.stringify({ ...performanceEvidence(r.dir), models: null }),
    JSON.stringify({ ...performanceEvidence(r.dir), agentAdvisor: [] })]) {
    fs.writeFileSync(evidencePath, text);
    const res = assertRun("critical", r.sessions, r.dir, evidencePath);
    assert.equal(res.status, 1, res.stdout + res.stderr);
  }
});

test("an empty diff or failing tests fail the run", (t) => {
  const empty = run("light", smokeRepo(t, { change: false }), [taskCall("nemo-quality")]);
  assert.equal(empty.code, 1);
  assert.match(empty.out, /expected a non-empty diff/);
  const failing = run("light", smokeRepo(t, { passing: false }), [taskCall("nemo-quality")]);
  assert.equal(failing.code, 1);
  assert.match(failing.out, /npm test failed/);
});

test("a session for another directory is not taken as the main session", (t) => {
  const r = smokeRepo(t);
  writeSession(path.join(r.sessions, "main.jsonl"), { cwd: os.tmpdir() }, [taskCall("nemo-quality")]);
  const res = assertRun("light", r.sessions, r.dir);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /expected exactly one main session/);
});

function smokeScript(t, records, { configStatus = 0, mode = "critical", capture = false, flags = [], env = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sn-smoke-tools-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const log = path.join(root, "calls.jsonl");
  fs.writeFileSync(path.join(root, "omp"), `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.SMOKE_CALLS, JSON.stringify(args) + "\\n");
if (args[0] === "config") {
  const records = JSON.parse(process.env.SMOKE_RECORDS);
  process.stdout.write(records[args[2]]);
  process.exit(Number(process.env.SMOKE_CONFIG_STATUS));
}
if (args[0] === "models") {
  process.stdout.write(process.env.SMOKE_CATALOG);
  process.exit(0);
}
if (args[0] !== "-p") process.exit(4);
const sessions = args[args.indexOf("--session-dir") + 1];
const call = (tasks) => ({ type: "message", message: { role: "assistant", content: [
  { type: "toolCall", name: "task", arguments: { tasks } }
] } });
const agent = (name) => ({ agent: name });
const entries = process.env.SMOKE_MODE === "critical" ? [
  call([agent("nemo-implementer-critical")]),
  call([agent("nemo-tester")]),
  call(["nemo-security", "nemo-quality", "nemo-qa", "reviewer", "nemo-performance"].map(agent)),
  call([agent("nemo-final-review")]),
] : process.env.SMOKE_MODE === "light" ? [call([agent("nemo-quality")])]
  : [call([agent("nemo-implementer")]), call(["nemo-quality", "nemo-qa", "reviewer"].map(agent))];
const link = (p) => { try { return fs.readlinkSync(p); } catch { return null; } };
fs.appendFileSync(process.env.SMOKE_CALLS, JSON.stringify(["planted", link(".omp/skills/super-nemo"), link(".omp/agents/nemo-quality.md")]) + "\\n");
const loaded = process.env.SMOKE_SKILL ? [{ type: "custom_message", customType: "skill-prompt",
  details: { name: "super-nemo", path: path.join(process.cwd(), process.env.SMOKE_SKILL) } }] : [];
fs.writeFileSync(path.join(sessions, "main.jsonl"), [
  { type: "session", cwd: process.cwd() }, ...loaded, ...entries,
].map((entry) => JSON.stringify(entry)).join("\\n"));
if (process.env.SMOKE_SUBAGENT) {
  const sub = JSON.parse(process.env.SMOKE_SUBAGENT).map((e) => e.customType === "skill-prompt"
    ? { ...e, details: { ...e.details, path: path.join(process.cwd(), e.details.path) } } : e);
  fs.mkdirSync(path.join(sessions, "main"), { recursive: true });
  fs.writeFileSync(path.join(sessions, "main", "Q.jsonl"), [
    { type: "session", cwd: process.cwd(), parentSession: "main.jsonl" }, ...sub,
  ].map((entry) => JSON.stringify(entry)).join("\\n"));
}
process.exitCode = Number(process.env.SMOKE_OMP_EXIT ?? 0);
fs.appendFileSync("math.js", "export const sub = (a, b) => a - b;\\n");
`, { mode: 0o755 });
  const evidencePath = path.join(root, "performance.json");
  const args = capture
    ? [path.join(REPO, "evals", "assert-run.mjs"), "--capture-performance", evidencePath]
    : [path.join(REPO, "evals", "smoke.sh"), ...flags, mode];
  const res = spawnSync(capture ? process.execPath : "bash", args, {
    encoding: "utf8", cwd: root,
    env: {
      ...cleanEnv, PATH: `${root}${path.delimiter}${cleanEnv.PATH}`,
      SMOKE_CALLS: log, SMOKE_RECORDS: JSON.stringify(records), SMOKE_CATALOG: fs.readFileSync(MODELS, "utf8"),
      SMOKE_CONFIG_STATUS: String(configStatus), SMOKE_MODE: mode, ...env,
    },
  });
  return {
    code: res.status, out: res.stdout + res.stderr,
    calls: fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((c) => c[0] !== "planted") : [],
    planted: fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((c) => c[0] === "planted")?.slice(1) : undefined,
    root,
    evidence: fs.existsSync(evidencePath) ? JSON.parse(fs.readFileSync(evidencePath, "utf8")) : undefined,
    cwd: fs.realpathSync(root),
  };
}

function configRecords() {
  const e = performanceEvidence(os.tmpdir());
  return Object.fromEntries([
    ["modelRoles", e.modelRoles], ["task.agentModelOverrides", e.agentModelOverrides], ["task.agentAdvisor", e.agentAdvisor],
  ].map(([key, value]) => [key, JSON.stringify({ key, value })]));
}

test("critical smoke captures native selection then evaluates a workflow without per-call models", (t) => {
  const ok = smokeScript(t, configRecords());
  assert.equal(ok.code, 0, ok.out);
  assert.ok(ok.calls.some((args) => args[0] === "models"));
  assert.ok(ok.calls.some((args) => args[0] === "-p"));
});

test("capture accepts an omitted advisor-record value and retains only selection evidence", (t) => {
  const records = configRecords();
  records["task.agentAdvisor"] = JSON.stringify({ key: "task.agentAdvisor" });
  records.modelRoles = JSON.stringify({ key: "modelRoles", value: {
    "advisor-critical": "alpha/big:high", "nemo-review": "beta/sol:high", custom: "alpha/big:high", unrelated: "alpha/plain",
  } });
  records["task.agentModelOverrides"] = JSON.stringify({ key: "task.agentModelOverrides", value: {
    "nemo-performance": "@custom", unrelated: "alpha/plain",
  } });
  const res = smokeScript(t, records, { capture: true });
  assert.equal(res.code, 0, res.out);
  assert.equal(res.evidence.cwd, res.cwd);
  assert.deepEqual(res.evidence.agentAdvisor, {});
  assert.equal(res.evidence.modelRoles.custom, "alpha/big:high");
  assert.equal(Object.hasOwn(res.evidence.modelRoles, "unrelated"), false);
  assert.deepEqual(res.evidence.agentModelOverrides, { "nemo-performance": "@custom" });
  assert.ok(res.evidence.models.some((model) => model.selector === "alpha/big"));
  assert.equal(res.calls.some((args) => args[0] === "-p"), false);
});

test("critical smoke supports explicit advisor-disabled fallback", (t) => {
  const records = configRecords();
  records.modelRoles = JSON.stringify({ key: "modelRoles", value: { "nemo-review": "beta/sol:high" } });
  records["task.agentModelOverrides"] = JSON.stringify({ key: "task.agentModelOverrides", value: { "nemo-performance": "@nemo-review" } });
  records["task.agentAdvisor"] = JSON.stringify({ key: "task.agentAdvisor", value: {
    "nemo-implementer": "off", "nemo-implementer-critical": "off",
  } });
  const res = smokeScript(t, records);
  assert.equal(res.code, 0, res.out);
});

test("critical smoke blocks malformed records and unusable native mapping before provider dispatch", (t) => {
  for (const [key, value] of [
    ["modelRoles", "not json"],
    ["modelRoles", JSON.stringify({ key: "other", value: {} })],
    ["task.agentAdvisor", JSON.stringify({ key: "task.agentAdvisor", value: [] })],
    ["task.agentModelOverrides", JSON.stringify({ key: "task.agentModelOverrides", value: {} })],
    ["task.agentModelOverrides", JSON.stringify({ key: "task.agentModelOverrides", value: { "nemo-performance": "@nemo-review" } })],
  ]) {
    const records = configRecords();
    records[key] = value;
    const res = smokeScript(t, records);
    assert.equal(res.code, 1, res.out);
    assert.equal(res.calls.some((args) => args[0] === "-p"), false);
  }
  const unavailable = smokeScript(t, configRecords(), { configStatus: 1 });
  assert.equal(unavailable.code, 1, unavailable.out);
  assert.equal(unavailable.calls.some((args) => args[0] === "-p"), false);
});

test("noncritical smoke accepts the expected workflow and does not query performance configuration", (t) => {
  for (const mode of ["light", "normal", "auto", "implicit"]) {
    const res = smokeScript(t, {}, { mode, configStatus: 1 });
    assert.equal(res.code, 0, `${mode}\n${res.out}`);
    assert.match(res.out, /smoke: PASS/);
    assert.deepEqual(res.calls.map((args) => args[0]), ["-p"], mode);
  }
});

// ---------------------------------------------------------------- metrics and --source provenance

const assertRunArgs = (args) => {
  const res = spawnSync("node", [path.join(REPO, "evals", "assert-run.mjs"), ...args], { encoding: "utf8", env: cleanEnv });
  return { code: res.status, out: res.stdout + res.stderr };
};
const usage = (input, output, cost) => ({ input, output, cacheRead: 1, cacheWrite: 2, totalTokens: input + output + 3, ...(cost === undefined ? {} : { cost: { total: cost } }) });
const assistant = (parts, u) => ({ type: "message", message: { role: "assistant", content: parts, ...(u ? { usage: u } : {}) } });
const toolCall = (name, args = {}, id = name) => ({ type: "toolCall", id, name, arguments: args });

test("--metrics records mode, agents, task and tool calls, wall time and the usage every session recorded", (t) => {
  const r = smokeRepo(t);
  writeSession(path.join(r.sessions, "main.jsonl"), { cwd: r.dir }, [
    assistant([toolCall("read"), toolCall("bash")], usage(100, 10, 0.5)),
    taskCall("nemo-quality"),
  ]);
  writeSession(path.join(r.sessions, "main", "Q.jsonl"), { cwd: r.dir, parentSession: "main.jsonl" }, [
    assistant([toolCall("grep"), toolCall("read"), toolCall("yield")], usage(50, 5, 0.25)),
  ]);
  const file = path.join(r.sessions, "metrics.json");
  const res = assertRunArgs(["--metrics", file, "--wall-seconds", "42", "--omp-exit", "0", "light", r.sessions, r.dir]);
  assert.equal(res.code, 0, res.out);
  const m = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(m.mode, "light");
  assert.equal(m.passed, true);
  assert.deepEqual(m.failures, []);
  assert.deepEqual(m.agents, { "nemo-quality": 1 });
  assert.equal(m.spawned, 1);
  assert.equal(m.taskCalls, 1);
  assert.deepEqual(m.toolCalls, { main: 3, total: 6 });
  assert.equal(m.wallSeconds, 42);
  assert.equal(m.ompExit, 0);
  assert.deepEqual(m.tokens, { input: 150, output: 15, cacheRead: 2, cacheWrite: 4, total: 171 });
  assert.equal(m.cost, 0.75);
  assert.equal(m.source, null);
});

test("advisor transcripts are not main sessions, but their usage counts toward the totals", (t) => {
  const r = smokeRepo(t);
  const header = { type: "session", version: 3, id: "m1", timestamp: "2026-12-09T10:00:00.000Z", cwd: r.dir };
  writeSession(path.join(r.sessions, "main.jsonl"), header, [
    { type: "model_change", id: "a1", parentId: null, timestamp: "2026-12-09T10:00:01.000Z", model: "alpha/big" },
    { type: "message", id: "a2", parentId: "a1", timestamp: "2026-12-09T10:00:02.000Z", message: { role: "user", content: [{ type: "text", text: "go" }] } },
    assistant([toolCall("read")], usage(100, 10, 0.5)),
    taskCall("nemo-quality"),
  ]);
  writeSession(path.join(r.sessions, "main", "Q.jsonl"), { cwd: r.dir, parentSession: "main.jsonl" }, [assistant([toolCall("grep")], usage(50, 5, 0.25))]);
  // OMP's advisor transcripts carry the repository cwd and no parentSession, like a main session would.
  writeSession(path.join(r.sessions, "main", "__advisor.nemo-implementer.jsonl"), { ...header, id: "adv1" }, [
    assistant([{ type: "text", text: "looks fine" }], usage(20, 2, 0.125)),
    assistant([toolCall("read", {}, "r2")], usage(30, 3, 0.125)),
  ]);
  writeSession(path.join(r.sessions, "main", "Q", "__advisor.nemo-quality.jsonl"), { ...header, id: "adv2" }, [assistant([{ type: "text", text: "ok" }], usage(10, 1))]);
  const file = path.join(r.sessions, "metrics.json");
  const res = assertRunArgs(["--metrics", file, "light", r.sessions, r.dir]);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /smoke: PASS/);
  assert.doesNotMatch(res.out, /expected exactly one main session/);
  const m = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(m.passed, true);
  assert.deepEqual(m.agents, { "nemo-quality": 1 });
  assert.deepEqual(m.toolCalls, { main: 2, total: 4 });
  assert.deepEqual(m.tokens, { input: 210, output: 21, cacheRead: 5, cacheWrite: 10, total: 246 });
  assert.equal(m.cost, 1);
});

test("--metrics records null usage when the sessions recorded none, and a failed run with its reasons", (t) => {
  const r = smokeRepo(t);
  writeSession(path.join(r.sessions, "main.jsonl"), { cwd: r.dir }, [taskCall("nemo-implementer"), taskCall("nemo-quality")]);
  const file = path.join(r.sessions, "metrics.json");
  const res = assertRunArgs(["--metrics", file, "--omp-exit", "3", "light", r.sessions, r.dir]);
  assert.equal(res.code, 1, res.out);
  const m = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(m.passed, false);
  assert.ok(m.failures.some((f) => /expected agents exactly \[nemo-quality\]/.test(f)), m.failures.join("\n"));
  assert.ok(m.failures.includes("omp exited with 3"));
  assert.equal(m.tokens, null);
  assert.equal(m.cost, null);
  assert.equal(m.wallSeconds, null);
  assert.deepEqual(m.agents, { "nemo-implementer": 1, "nemo-quality": 1 });
});

test("assert-run rejects bad options and arguments with exit 2", (t) => {
  const r = smokeRepo(t);
  writeSession(path.join(r.sessions, "main.jsonl"), { cwd: r.dir }, [taskCall("nemo-quality")]);
  for (const args of [["--wall-seconds", "abc", "light", r.sessions, r.dir], ["--omp-exit", "-1", "light", r.sessions, r.dir],
    ["--source", path.join(r.dir, "missing"), "light", r.sessions, r.dir], ["--bogus", "light", r.sessions, r.dir],
    ["critical", r.sessions, r.dir], ["light", r.sessions, r.dir, "x", "y"], ["light", r.sessions], ["--metrics"]]) {
    assert.equal(assertRunArgs(args).code, 2, args.join(" "));
  }
});

// A SUPER-NEMO checkout with the files the provenance check compares against.
function checkout(t) {
  const src = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-source-")));
  t.after(() => fs.rmSync(src, { recursive: true, force: true }));
  for (const [file, text] of [
    ["skills/super-nemo/SKILL.md", "---\nname: super-nemo\n---\nrouter\n"],
    ["skills/super-nemo/review.md", "review rules\n"],
    ["skills/nemo-quality-review/SKILL.md", "---\nname: nemo-quality-review\n---\nquality\n"],
    ["agents/nemo-quality.md", [
      "---", "name: nemo-quality", "tools: read, grep, bash", "spawns: explore", "model: \"@nemo-review\"", "autoloadSkills: [nemo-quality-review]",
      "output:", "  properties:", "    verdict:", "      enum: [PASS, FIX_REQUIRED]", "  optionalProperties:", "    notes:", "      type: string",
      "---", "You are the quality reviewer.", "Check   the diff.", "",
    ].join("\n")],
  ]) {
    fs.mkdirSync(path.dirname(path.join(src, file)), { recursive: true });
    fs.writeFileSync(path.join(src, file), text);
  }
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: src, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "checkout");
  return { src, head: git("rev-parse", "HEAD") };
}

const SCHEMA = { properties: { verdict: { enum: ["PASS", "FIX_REQUIRED"] } }, optionalProperties: { notes: { type: "string" } } };

// Session evidence: the router autoloaded from routerPath, review.md read through skill:// resolving to readPath,
// and (unless init is false) a recorded subagent session with the given definition and autoloaded skills.
function provenance(r, { routerPath, readPath, agent = "nemo-quality", agentBody, extraSkills = [], init = true,
  tools = ["read", "grep", "bash", "yield"], outputSchema = SCHEMA, spawns = "explore", autoload = [] }) {
  const main = [
    ...(routerPath ? [{ type: "custom_message", customType: "skill-prompt", details: { name: "super-nemo", path: routerPath } }] : []),
    ...extraSkills.map(([name, p]) => ({ type: "custom_message", customType: "skill-prompt", details: { name, path: p } })),
    assistant([toolCall("read", { path: "skill://super-nemo/review.md" }, "R1")]),
    { type: "message", message: { role: "toolResult", toolCallId: "R1", details: { resolvedPath: readPath } } },
    taskCall("nemo-quality"),
  ];
  writeSession(path.join(r.sessions, "main.jsonl"), { cwd: r.dir }, main);
  if (!init) return;
  writeSession(path.join(r.sessions, "main", "Q.jsonl"), { cwd: r.dir, parentSession: "main.jsonl" }, [
    { type: "session_init", agent, systemPrompt: [{ type: "text", text: `Base rules.\n\n${agentBody}\n\nContext.` }],
      ...(tools ? { tools } : {}), outputSchema, spawns },
    ...autoload.map(([name, p]) => ({ type: "custom_message", customType: "skill-prompt", details: { name, path: p } })),
  ]);
}

test("--source passes when the session shows SUPER-NEMO's skills and agents came from that checkout, and records its identity", (t) => {
  const r = smokeRepo(t);
  const { src, head } = checkout(t);
  const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-other-")));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  provenance(r, {
    routerPath: path.join(src, "skills", "super-nemo", "SKILL.md"),
    readPath: path.join(src, "skills", "super-nemo", "review.md"),
    agentBody: "You are the quality reviewer. Check the diff.",
    extraSkills: [["impeccable", path.join(elsewhere, "impeccable", "SKILL.md")]],   // not ours, not shipped: anywhere is fine
    outputSchema: { optionalProperties: { notes: { type: "string" } }, properties: { verdict: { enum: ["PASS", "FIX_REQUIRED"] } } },   // key order is irrelevant
    autoload: [["nemo-quality-review", path.join(src, "skills", "nemo-quality-review", "SKILL.md")]],
  });
  const file = path.join(r.sessions, "metrics.json");
  const res = assertRunArgs(["--source", src, "--metrics", file, "light", r.sessions, r.dir]);
  assert.equal(res.code, 0, res.out);
  const m = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(m.source, { path: src, head, dirty: false });
  assert.ok(m.loaded.skills.includes(path.join(src, "skills", "super-nemo", "SKILL.md")));
  assert.deepEqual(m.loaded.agents, ["nemo-quality"]);
});

test("--source fails when a skill or agent came from another install, or nothing shows the router loaded", (t) => {
  const { src } = checkout(t);
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-installed-")));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  const good = {
    routerPath: path.join(src, "skills", "super-nemo", "SKILL.md"),
    readPath: path.join(src, "skills", "super-nemo", "review.md"),
    agentBody: "You are the quality reviewer. Check the diff.",
    autoload: [["nemo-quality-review", path.join(src, "skills", "nemo-quality-review", "SKILL.md")]],
  };
  const differs = (why) => new RegExp(`agent nemo-quality ran with a definition that differs from .*nemo-quality\\.md: ${why}`);
  for (const [change, why] of [
    [{ routerPath: path.join(other, "skills", "super-nemo", "SKILL.md") }, /skill super-nemo loaded from .*sn-installed-.*, not from /],
    [{ readPath: path.join(other, "skills", "super-nemo", "review.md") }, /skill super-nemo loaded from .*review\.md, not from /],
    [{ extraSkills: [["nemo-quality-review", path.join(other, "skills", "nemo-quality-review", "SKILL.md")]] }, /skill nemo-quality-review loaded from /],
    [{ extraSkills: [["nemo-architecture-review", path.join(other, "skills", "nemo-architecture-review", "SKILL.md")]] }, /skill nemo-architecture-review loaded from /],
    [{ agentBody: "You are an older quality reviewer." }, differs("its prompt body differs")],
    [{ outputSchema: { properties: { verdict: { enum: ["PASS", "FIX_REQUIRED", "HUMAN_REVIEW_REQUIRED"] } } } }, differs("its output schema differs")],
    [{ outputSchema: null }, differs("its output schema differs")],
    [{ tools: ["read", "grep", "bash", "edit", "yield"] }, differs("its tools differ \\(edit\\)")],
    [{ tools: ["read", "grep", "yield"] }, differs("its tools differ \\(bash\\)")],
    [{ tools: null }, differs("no tool list was recorded")],
    [{ spawns: "*" }, differs("its spawns differ")],
    [{ spawns: "" }, differs("its spawns differ")],
    [{ autoload: [] }, differs("it did not autoload nemo-quality-review")],
    [{ init: false }, /no recorded session shows that dispatched agent nemo-quality ran with .*nemo-quality\.md/],
    [{ agent: "nemo-architect" }, /agent nemo-architect is not shipped by .*; it came from another install/],
    [{ routerPath: null, readPath: null }, /no session evidence that skill:\/\/super-nemo was loaded/],
  ]) {
    const r = smokeRepo(t);
    provenance(r, { ...good, ...change });
    const res = assertRunArgs(["--source", src, "light", r.sessions, r.dir]);
    assert.equal(res.code, 1, `${JSON.stringify(change)}\n${res.out}`);
    assert.match(res.out, why);
    assert.match(res.out, /smoke: FAIL/);
  }
});

test("smoke.sh --source plants the checkout for the run, and --metrics writes the run's metrics", (t) => {
  const metrics = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-metrics-"))), "light.json");
  t.after(() => fs.rmSync(path.dirname(metrics), { recursive: true, force: true }));
  const agentFile = fs.readFileSync(path.join(REPO, "agents", "nemo-quality.md"), "utf8");
  const [, front, body] = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(agentFile);
  const fm = YAML.parse(front);
  const subagent = JSON.stringify([
    { type: "session_init", agent: "nemo-quality", systemPrompt: `Base rules.\n\n${body}\n\nContext.`,
      tools: [...String(fm.tools).split(",").map((s) => s.trim()), "yield"], outputSchema: fm.output, spawns: fm.spawns ?? "" },
    ...(fm.autoloadSkills ?? []).map((name) => ({ type: "custom_message", customType: "skill-prompt", details: { name, path: `.omp/skills/${name}/SKILL.md` } })),
  ]);
  const res = smokeScript(t, {}, { mode: "light", flags: ["--metrics", metrics, "--source", REPO],
    env: { SMOKE_SKILL: ".omp/skills/super-nemo/SKILL.md", SMOKE_SUBAGENT: subagent } });
  assert.equal(res.code, 0, res.out);
  const run = res.calls.find((args) => args[0] === "-p");
  assert.deepEqual(run.slice(run.indexOf("--no-extensions"), run.indexOf("--no-extensions") + 3), ["--no-extensions", "-e", path.join(REPO, "extensions", "super-nemo.js")]);
  assert.deepEqual(res.planted, [path.join(REPO, "skills", "super-nemo"), path.join(REPO, "agents", "nemo-quality.md")]);
  const m = JSON.parse(fs.readFileSync(metrics, "utf8"));
  assert.equal(m.passed, true, m.failures.join("\n"));
  assert.equal(m.source.path, REPO);
  assert.equal(typeof m.wallSeconds, "number");
  assert.equal(m.ompExit, 0);

  const unproven = smokeScript(t, {}, { mode: "light", flags: ["--source", REPO], env: { SMOKE_SUBAGENT: subagent } });
  assert.equal(unproven.code, 1, unproven.out);
  assert.match(unproven.out, /no session evidence that skill:\/\/super-nemo was loaded/);
  const noAgent = smokeScript(t, {}, { mode: "light", flags: ["--source", REPO], env: { SMOKE_SKILL: ".omp/skills/super-nemo/SKILL.md" } });
  assert.equal(noAgent.code, 1, noAgent.out);
  assert.match(noAgent.out, /no recorded session shows that dispatched agent nemo-quality ran/);

  const failed = smokeScript(t, {}, { mode: "light", flags: ["--metrics", metrics], env: { SMOKE_OMP_EXIT: "1" } });
  assert.equal(failed.code, 1, failed.out);
  assert.match(failed.out, /omp exited with 1/);
  assert.equal(JSON.parse(fs.readFileSync(metrics, "utf8")).passed, false);
});

test("smoke.sh rejects bad usage with exit 2 before running omp", (t) => {
  const notCheckout = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-not-checkout-")));
  t.after(() => fs.rmSync(notCheckout, { recursive: true, force: true }));
  for (const flags of [["--metrics"], ["--bogus"], ["--metrics", path.join(notCheckout, "missing", "m.json")], ["--source", notCheckout],
    ["--source", path.join(notCheckout, "missing")], ["normal"]]) {
    const res = smokeScript(t, {}, { mode: "light", flags });
    assert.equal(res.code, 2, `${flags.join(" ")}\n${res.out}`);
    assert.equal(res.calls.length, 0, flags.join(" "));
  }
});

// ---------------------------------------------------------------- compare.mjs

const compare = (...args) => {
  const res = spawnSync("node", [path.join(REPO, "evals", "compare.mjs"), ...args], { encoding: "utf8", env: cleanEnv });
  return { code: res.status, out: res.stdout, err: res.stderr };
};

test("compare.mjs prints before/after deltas of two metrics files", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-compare-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const before = path.join(dir, "before.json");
  const after = path.join(dir, "after.json");
  fs.writeFileSync(before, JSON.stringify({
    mode: "normal", passed: true, source: { head: "abc123" }, wallSeconds: 100, taskCalls: 5, spawned: 7, toolCalls: { main: 20, total: 80 },
    tokens: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, total: 1200 }, cost: 1.5, agents: { "nemo-quality": 1, "nemo-architect": 1 },
  }));
  fs.writeFileSync(after, JSON.stringify({
    mode: "normal", passed: false, failures: ["missing agent nemo-qa"], source: { head: "def456" }, wallSeconds: 80, taskCalls: 5, spawned: 6,
    toolCalls: { main: 25, total: 60 }, tokens: null, cost: null, agents: { "nemo-quality": 2 },
  }));
  const res = compare(before, after);
  assert.equal(res.code, 0, res.err);
  const row = (label) => res.out.split("\n").find((l) => l.startsWith(`| ${label} `))?.split("|").slice(1, -1).map((c) => c.trim());
  assert.deepEqual(row("wall seconds"), ["wall seconds", "100", "80", "-20 (-20%)"]);
  assert.deepEqual(row("task calls"), ["task calls", "5", "5", "0"]);
  assert.deepEqual(row("tool calls (main)"), ["tool calls (main)", "20", "25", "+5 (+25%)"]);
  assert.deepEqual(row("cost"), ["cost", "1.5", "n/a", "changed"]);
  assert.deepEqual(row("agent nemo-architect"), ["agent nemo-architect", "1", "0", "-1 (-100%)"]);
  assert.deepEqual(row("agent nemo-quality"), ["agent nemo-quality", "1", "2", "+1 (+100%)"]);
  assert.deepEqual(row("source"), ["source", "abc123", "def456", "changed"]);
  assert.match(res.out, /after run failed: missing agent nemo-qa/);
  assert.doesNotMatch(res.out, /different modes/);

  fs.writeFileSync(after, JSON.stringify({ mode: "critical", passed: true }));
  assert.match(compare(before, after).out, /the runs used different modes \(normal vs critical\)/);
});

test("compare.mjs labels the source as installed, the checkout HEAD, HEAD (dirty) or unknown HEAD", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-compare-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const label = (source) => {
    const file = path.join(dir, "m.json");
    fs.writeFileSync(file, JSON.stringify({ mode: "light", passed: true, ...(source === undefined ? {} : { source }) }));
    const res = compare(file, file);
    assert.equal(res.code, 0, res.err);
    return res.out.split("\n").find((l) => l.startsWith("| source "))?.split("|").slice(1, -1).map((c) => c.trim())[1];
  };
  assert.equal(label(undefined), "installed");
  assert.equal(label(null), "installed");
  assert.equal(label({ path: "/src", head: "abc123", dirty: false }), "abc123");
  assert.equal(label({ path: "/src", head: "abc123", dirty: true }), "abc123 (dirty)");
  assert.equal(label({ path: "/src", head: null, dirty: false }), "unknown HEAD");
  assert.equal(label({ path: "/src", head: null, dirty: true }), "unknown HEAD (dirty)");
});

test("compare.mjs exits 2 on bad usage and 1 on unreadable metrics", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-compare-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ok = path.join(dir, "ok.json");
  fs.writeFileSync(ok, "{}");
  for (const args of [[], [ok], [ok, ok, ok]]) {
    const res = compare(...args);
    assert.equal(res.code, 2, args.join(" "));
    assert.match(res.err, /usage: compare\.mjs <before\.json> <after\.json>/);
  }
  for (const text of [null, "not json", "[]", "null", "3"]) {
    const bad = path.join(dir, "bad.json");
    if (text === null) fs.rmSync(bad, { force: true });
    else fs.writeFileSync(bad, text);
    const res = compare(ok, bad);
    assert.equal(res.code, 1, String(text));
    assert.match(res.err, /cannot read .*bad\.json/);
  }
});
