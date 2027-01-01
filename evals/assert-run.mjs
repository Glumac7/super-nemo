#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import YAML from "yaml";
import { LEVELS, parseRole } from "../lib/models.mjs";

const NORMAL_EXPECT = {
  includes: ["nemo-implementer", "nemo-quality", "nemo-qa", "reviewer"],
  excludes: ["nemo-tester", "nemo-final-review"],
  batch: ["nemo-quality", "nemo-qa", "reviewer"],
  changes: true,
};

const EXPECT = {
  light: { exactly: ["nemo-quality"], forbidPrefix: "nemo-implementer", changes: true },
  normal: NORMAL_EXPECT,
  critical: {
    includes: [
      "nemo-implementer-critical",
      "nemo-tester",
      "nemo-security",
      "nemo-quality",
      "nemo-qa",
      "nemo-performance",
      "reviewer",
      "nemo-final-review",
    ],
    implementer: "nemo-implementer-critical",
    changes: true,
  },
  auto: NORMAL_EXPECT,
  implicit: NORMAL_EXPECT,
  question: { exactly: [], changes: false },
};

const PERFORMANCE_AGENT = "nemo-performance";
const SAFE_SELECTOR = /^[A-Za-z0-9._@+/-][A-Za-z0-9._@+/:-]*$/;

function roleReference(value) {
  if (typeof value !== "string") return null;
  const match = /^@([A-Za-z0-9._-]+)(?::([a-z]+))?$/.exec(value);
  return match ? { name: match[1], thinking: match[2] } : null;
}

function configRecord(key) {
  const result = JSON.parse(execFileSync("omp", ["config", "get", key, "--json"], { encoding: "utf8" }));
  if (key === "task.agentAdvisor" && result?.key === key && result.value === undefined) return {};
  if (result?.key !== key || !result.value || typeof result.value !== "object" || Array.isArray(result.value)) {
    throw new Error(`expected ${key} config result with a record value`);
  }
  return result.value;
}

function performanceSelection(evidence, repoDir) {
  if (!evidence || evidence.cwd !== fs.realpathSync(repoDir)) throw new Error("performance evidence cwd does not match the smoke repo");
  const { modelRoles: roles, agentModelOverrides: overrides, agentAdvisor: advisors, models } = evidence;
  for (const [key, value] of Object.entries({ modelRoles: roles, agentModelOverrides: overrides, agentAdvisor: advisors })) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${key} evidence must be a record`);
  }
  const fallback = !Object.hasOwn(roles, "advisor-critical") && !Object.hasOwn(roles, "advisor");
  if (fallback && (advisors["nemo-implementer"] !== "off" || advisors["nemo-implementer-critical"] !== "off")) {
    throw new Error("reviewer fallback requires both implementer advisors off and neither advisor role configured");
  }
  const role = fallback ? "nemo-review" : "advisor-critical";
  const selector = roles[role];
  if (typeof selector !== "string" || !SAFE_SELECTOR.test(selector) || selector.startsWith("@")) {
    throw new Error(`modelRoles.${role} must be a configured concrete model selector`);
  }
  if (!Object.hasOwn(overrides, PERFORMANCE_AGENT)) {
    throw new Error("missing task.agentModelOverrides.nemo-performance; frontmatter/session fallback discovery is unverified");
  }
  const override = overrides[PERFORMANCE_AGENT];
  if (!Array.isArray(models) || !models.every((m) => m && typeof m.selector === "string"
    && SAFE_SELECTOR.test(m.selector) && typeof m.provider === "string"
    && (m.thinking === null || (Array.isArray(m.thinking) && m.thinking.every((level) => LEVELS.includes(level)))))) {
    throw new Error("performance model catalog evidence is malformed");
  }
  const required = parseRole(models, selector);
  if (!required) throw new Error(`configured ${role} model is unavailable or its thinking level is unsupported`);
  const reference = roleReference(override);
  const resolved = reference
    ? parseRole(models, Object.hasOwn(roles, reference.name) ? roles[reference.name] : undefined)
    : parseRole(models, override);
  const thinking = reference?.thinking ?? resolved?.thinking;
  if (!resolved || resolved.model.selector !== required.model.selector || thinking !== required.thinking
    || (reference?.thinking && !resolved.model.thinking?.includes(reference.thinking))) {
    throw new Error(`effective nemo-performance override must resolve to configured @${role} (${selector}), got ${JSON.stringify(override)}`);
  }
  return { role: `@${role}`, selector, fallback };
}

function capturePerformance(file) {
  const roles = configRecord("modelRoles");
  const overrides = configRecord("task.agentModelOverrides");
  const advisors = configRecord("task.agentAdvisor");
  const catalog = JSON.parse(execFileSync("omp", ["models", "--json"], { encoding: "utf8" }));
  if (!Array.isArray(catalog?.models)) throw new Error("expected model catalog with a models array");
  const pick = (record, keys) => Object.fromEntries(keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]));
  const override = overrides[PERFORMANCE_AGENT];
  const referencedRole = roleReference(override)?.name;
  const evidence = {
    cwd: fs.realpathSync(process.cwd()),
    modelRoles: pick(roles, ["advisor", "advisor-critical", "nemo-review", ...(referencedRole ? [referencedRole] : [])]),
    agentModelOverrides: pick(overrides, [PERFORMANCE_AGENT]),
    agentAdvisor: pick(advisors, ["nemo-implementer", "nemo-implementer-critical"]),
    models: catalog.models.filter((m) => m && (m.kind === undefined || m.kind === "chat"))
      .map((m) => ({ selector: m.selector, provider: m.provider, thinking: m.thinking ?? null })),
  };
  const selection = performanceSelection(evidence, process.cwd());
  fs.writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  console.log(`critical smoke: captured native nemo-performance selection ${selection.role} (${selection.selector})`);
  if (selection.fallback) console.log("critical smoke: explicit advisor-disabled/no-advisor-role fallback to @nemo-review");
}

function jsonlFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return jsonlFiles(p);
    return e.isFile() && e.name.endsWith(".jsonl") ? [p] : [];
  });
}

function readEntries(file) {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

// OMP writes advisor transcripts as `__advisor.<name>.jsonl` with the repository cwd and no parentSession; they are not main sessions.
function mainSession(sessionsDir, repoDir) {
  const repoReal = fs.realpathSync(repoDir);
  const mains = [];
  for (const file of jsonlFiles(sessionsDir)) {
    if (path.basename(file).startsWith("__advisor.")) continue;
    const entries = readEntries(file);
    const header = entries.find((e) => e.type === "session");
    if (!header || header.parentSession || typeof header.cwd !== "string") continue;
    let cwd;
    try {
      cwd = fs.realpathSync(header.cwd);
    } catch {
      continue;
    }
    if (cwd === repoReal) mains.push(entries);
  }
  if (mains.length !== 1) throw new Error(`expected exactly one main session for ${repoDir}, found ${mains.length}`);
  return mains[0];
}

const assistantParts = (entries) => entries.flatMap((entry) =>
  entry.type === "message" && entry.message?.role === "assistant" && Array.isArray(entry.message.content) ? entry.message.content : []);

function taskCalls(entries) {
  return assistantParts(entries).filter((part) => part?.type === "toolCall" && part.name === "task")
    .map((part) => (part.arguments?.tasks ?? []).filter((task) => typeof task?.agent === "string"));
}

function textOf(prompt) {
  if (typeof prompt === "string") return prompt;
  if (Array.isArray(prompt)) return prompt.map(textOf).join("\n");
  return typeof prompt?.text === "string" ? prompt.text : "";
}
const squash = (text) => text.replace(/\s+/g, " ").trim();
const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

// What the sessions show was loaded: skill files read through skill:// or autoloaded, and each subagent's
// recorded definition (system prompt, tools, output schema, spawns, autoloaded skills).
function loadedFrom(sessionsDir) {
  const skills = [];
  const agents = [];
  for (const file of jsonlFiles(sessionsDir)) {
    const reads = new Map();
    const autoloaded = [];
    let init = null;
    for (const e of readEntries(file)) {
      if (e.type === "custom_message" && e.customType === "skill-prompt" && typeof e.details?.path === "string") {
        const name = String(e.details.name ?? "").split("/").pop();
        autoloaded.push(name);
        skills.push({ name, path: real(e.details.path) });
      } else if (e.type === "session_init" && typeof e.agent === "string") {
        init = e;
      } else if (e.type === "message" && e.message?.role === "assistant") {
        for (const part of assistantParts([e])) {
          const uri = part?.type === "toolCall" && part.name === "read" ? part.arguments?.path : null;
          if (typeof uri === "string" && uri.startsWith("skill://")) reads.set(part.id, uri);
        }
      } else if (e.type === "message" && e.message?.role === "toolResult" && reads.has(e.message.toolCallId)
        && typeof e.message.details?.resolvedPath === "string") {
        skills.push({ name: /^skill:\/\/([^/:?]+)/.exec(reads.get(e.message.toolCallId))?.[1] ?? "", path: real(e.message.details.resolvedPath) });
      }
    }
    if (init) {
      agents.push({
        name: init.agent,
        prompt: squash(textOf(init.systemPrompt)),
        tools: Array.isArray(init.tools) ? init.tools : null,
        outputSchema: init.outputSchema ?? null,
        spawns: init.spawns ?? "",
        autoloaded,
      });
    }
  }
  return { skills, agents };
}

const ours = (name) => name.startsWith("nemo-") || name.startsWith("super-nemo");
const names = (v) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : []).map((s) => String(s).trim()).filter(Boolean);
const canon = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
// Tools that change files, run commands or spawn agents: a recorded session must have exactly the declared ones.
const CAPABILITY_TOOLS = ["edit", "write", "ast_edit", "bash", "eval", "task"];

// Why a recorded subagent session does not match the checkout's agent file, or null when it matches.
function mismatch(record, file) {
  const text = fs.readFileSync(file, "utf8");
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return `${file} has no frontmatter`;
  let fm;
  try {
    fm = YAML.parse(m[1]) ?? {};
  } catch (err) {
    return `${file} frontmatter does not parse: ${err.message}`;
  }
  if (!record.prompt.includes(squash(text.slice(m[0].length)))) return "its prompt body differs";
  if (canon(record.outputSchema) !== canon(fm.output ?? null)) return "its output schema differs";
  if (!record.tools) return "no tool list was recorded";
  const declared = names(fm.tools);
  const differs = CAPABILITY_TOOLS.filter((t) => record.tools.includes(t) !== declared.includes(t));
  if (differs.length) return `its tools differ (${differs.join(", ")})`;
  if (canon(names(record.spawns)) !== canon(names(fm.spawns))) return "its spawns differ";
  const missing = names(fm.autoloadSkills).filter((s) => !record.autoloaded.includes(s));
  if (missing.length) return `it did not autoload ${missing.join(", ")}`;
  return null;
}

// --source runs must show that SUPER-NEMO's skills and agents came from that checkout, not from an installed copy:
// every loaded SUPER-NEMO skill resolves into the checkout, and every dispatched SUPER-NEMO agent has a recorded
// session matching the checkout's definition. Missing evidence fails.
function sourceFailures(src, loaded, dispatched, expectUse) {
  const failures = [];
  const skillsDir = path.join(src, "skills") + path.sep;
  for (const s of loaded.skills) {
    const shipped = s.name && fs.existsSync(path.join(src, "skills", s.name, "SKILL.md"));
    if ((shipped || ours(s.name)) && !s.path.startsWith(skillsDir)) failures.push(`skill ${s.name} loaded from ${s.path}, not from ${src}`);
  }
  const matched = new Set();
  for (const a of loaded.agents) {
    if (!ours(a.name)) continue;
    const file = path.join(src, "agents", `${a.name}.md`);
    if (!fs.existsSync(file)) {
      failures.push(`agent ${a.name} is not shipped by ${src}; it came from another install`);
      continue;
    }
    const why = mismatch(a, file);
    if (why) failures.push(`agent ${a.name} ran with a definition that differs from ${file}: ${why}`);
    else matched.add(a.name);
  }
  for (const name of new Set(dispatched.filter(ours))) {
    if (!matched.has(name)) failures.push(`no recorded session shows that dispatched agent ${name} ran with ${path.join(src, "agents", `${name}.md`)}`);
  }
  if (expectUse && !loaded.skills.some((s) => s.name === "super-nemo")) failures.push("no session evidence that skill://super-nemo was loaded");
  return failures;
}

function sourceIdentity(src) {
  const git = (...args) => spawnSync("git", args, { cwd: src, encoding: "utf8" });
  const head = git("rev-parse", "HEAD");
  const status = git("status", "--porcelain");
  return { path: src, head: head.status === 0 ? head.stdout.trim() : null, dirty: status.status === 0 ? status.stdout.trim() !== "" : null };
}

// Tool calls of every session (main, subagents, advisors) and the usage they recorded; null when none was recorded.
function usageTotals(sessionsDir) {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let toolCalls = 0;
  let cost = 0;
  let tokensSeen = false;
  let costSeen = false;
  for (const file of jsonlFiles(sessionsDir)) {
    for (const e of readEntries(file)) {
      if (e.type !== "message" || e.message?.role !== "assistant") continue;
      toolCalls += assistantParts([e]).filter((part) => part?.type === "toolCall").length;
      const u = e.message.usage;
      if (!u || typeof u !== "object") continue;
      tokensSeen = true;
      for (const k of ["input", "output", "cacheRead", "cacheWrite"]) tokens[k] += Number(u[k]) || 0;
      tokens.total += Number(u.totalTokens) || 0;
      if (typeof u.cost?.total === "number") {
        cost += u.cost.total;
        costSeen = true;
      }
    }
  }
  return { toolCalls, tokens: tokensSeen ? tokens : null, cost: costSeen ? cost : null };
}

function repoChanged(repoDir) {
  const git = (...args) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
  const root = git("rev-list", "--max-parents=0", "HEAD").trim().split("\n")[0];
  const tracked = spawnSync("git", ["diff", "--quiet", root], { cwd: repoDir }).status !== 0;
  return tracked || git("ls-files", "--others", "--exclude-standard").trim() !== "";
}

function check(mode, calls, { changed, testsPass }) {
  const batches = calls.map((tasks) => tasks.map((task) => task.agent));
  const want = EXPECT[mode];
  if (!want) return [`unknown mode ${mode}`];
  const agents = batches.flat();
  const failures = [];
  for (const task of calls.flat()) {
    if (task.agent !== "seance" && Object.hasOwn(task, "model")) {
      failures.push(`${task.agent} uses unsupported ordinary per-call model override`);
    }
  }
  if (want.exactly && JSON.stringify(agents) !== JSON.stringify(want.exactly)) {
    failures.push(`expected agents exactly [${want.exactly}], got [${agents}]`);
  }
  if (want.forbidPrefix && agents.some((a) => a.startsWith(want.forbidPrefix))) {
    failures.push(`no ${want.forbidPrefix}* agent expected, got [${agents}]`);
  }
  for (const name of want.includes ?? []) {
    if (!agents.includes(name)) failures.push(`missing agent ${name} in [${agents}]`);
  }
  for (const name of want.excludes ?? []) {
    if (agents.includes(name)) failures.push(`unexpected agent ${name} in [${agents}]`);
  }
  if (want.batch && !batches.some((batch) => want.batch.every((name) => batch.includes(name)))) {
    failures.push(`expected ${want.batch.join(", ")} in one task call`);
  }
  if (want.implementer) {
    const implementerBatch = batches.findIndex((batch) => batch.includes(want.implementer));
    const testerBatch = batches.findIndex((batch) => batch.includes("nemo-tester"));
    // Dispatch order is observable here; awaiting and source integration are not.
    if (testerBatch !== -1 && (implementerBatch === -1 || implementerBatch >= testerBatch)) {
      failures.push(`expected nemo-tester after ${want.implementer} in a separate task call`);
    }
  }
  if (mode === "critical") {
    const reviewers = ["nemo-security", "nemo-quality", "nemo-qa", "nemo-performance", "reviewer"];
    const finalIndex = calls.findIndex((tasks) => tasks.some((task) => task.agent === "nemo-final-review"));
    const reviewBatch = calls.some((tasks, index) =>
      index < finalIndex && reviewers.every((agent) => tasks.some((task) => task.agent === agent)));
    if (!reviewBatch) failures.push("expected the full critical review batch before nemo-final-review");
  }
  if (want.changes && !changed) failures.push("expected a non-empty diff");
  if (!want.changes && changed) failures.push("expected no changes");
  if (want.changes && !testsPass) failures.push("npm test failed in the smoke repo");
  return failures;
}

if (process.argv[2] === "--capture-performance") {
  if (process.argv.length !== 4) {
    console.error("usage: assert-run.mjs --capture-performance <evidence-json>");
    process.exit(2);
  }
  try {
    capturePerformance(process.argv[3]);
  } catch (err) {
    console.error(`critical smoke model selection failed: ${err.message}`);
    process.exit(1);
  }
  process.exit(0);
}

const USAGE = "usage: assert-run.mjs [--metrics <file> [--wall-seconds <n>]] [--source <checkout>] [--omp-exit <code>] <mode> <sessions-dir> <repo-dir> <performance-evidence-json (required for critical)>";
let opts;
let positionals;
try {
  ({ values: opts, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { metrics: { type: "string" }, "wall-seconds": { type: "string" }, source: { type: "string" }, "omp-exit": { type: "string" } },
  }));
} catch (err) {
  console.error(`${err.message}\n${USAGE}`);
  process.exit(2);
}
const [mode, sessionsDir, repoDir, performanceEvidencePath] = positionals;
const numeric = (v) => v === undefined || /^\d+$/.test(v);
if (!mode || !sessionsDir || !repoDir || positionals.length > 4 || (mode === "critical" && !performanceEvidencePath)
  || !numeric(opts["wall-seconds"]) || !numeric(opts["omp-exit"]) || (opts.source !== undefined && !fs.existsSync(opts.source))) {
  console.error(USAGE);
  process.exit(2);
}
const src = opts.source === undefined ? null : fs.realpathSync(opts.source);
let failures;
let main = [];
let calls = [];
try {
  if (mode === "critical") {
    const selection = performanceSelection(JSON.parse(fs.readFileSync(performanceEvidencePath, "utf8")), repoDir);
    console.log(`critical smoke: captured native selection ${selection.role} (${selection.selector})${selection.fallback ? "; advisor-disabled fallback" : ""}`);
    console.log("Selection evidence is a pre-run config snapshot, not proof of live model use, unchanged configuration or gate completion.");
  }
  main = mainSession(sessionsDir, repoDir);
  calls = taskCalls(main);
  const changed = repoChanged(repoDir);
  const testsPass = EXPECT[mode]?.changes
    ? spawnSync("npm", ["test", "--silent"], { cwd: repoDir, stdio: "ignore" }).status === 0
    : true;
  failures = check(mode, calls, { changed, testsPass });
} catch (err) {
  failures = [err.message];
}
const ompExit = opts["omp-exit"] === undefined ? null : Number(opts["omp-exit"]);
if (ompExit) failures.push(`omp exited with ${ompExit}`);
let loaded = null;
if (src || opts.metrics) {
  try {
    loaded = loadedFrom(sessionsDir);
  } catch (err) {
    failures.push(`cannot read the session evidence: ${err.message}`);
  }
}
const agents = calls.flat().map((task) => task.agent);
if (src && loaded) failures.push(...sourceFailures(src, loaded, agents, Boolean(EXPECT[mode]?.changes)));
console.log(`\n--- smoke assertions (${mode}) ---\nagents spawned: [${agents.join(", ")}]`);
for (const f of failures) console.log(`FAIL ${f}`);
console.log(failures.length ? "smoke: FAIL" : "smoke: PASS");
if (opts.metrics) {
  const counts = {};
  for (const a of agents) counts[a] = (counts[a] ?? 0) + 1;
  let usage = { toolCalls: null, tokens: null, cost: null };
  try {
    usage = usageTotals(sessionsDir);
  } catch (err) {
    console.error(`metrics: cannot read session usage: ${err.message}`);
  }
  const metrics = {
    mode,
    passed: failures.length === 0,
    failures,
    source: src ? sourceIdentity(src) : null,
    loaded: loaded && { skills: [...new Set(loaded.skills.map((s) => s.path))].sort(), agents: [...new Set(loaded.agents.map((a) => a.name))].sort() },
    agents: counts,
    spawned: agents.length,
    taskCalls: calls.length,
    toolCalls: { main: assistantParts(main).filter((part) => part?.type === "toolCall").length, total: usage.toolCalls },
    wallSeconds: opts["wall-seconds"] === undefined ? null : Number(opts["wall-seconds"]),
    ompExit,
    tokens: usage.tokens,
    cost: usage.cost,
  };
  try {
    fs.writeFileSync(opts.metrics, `${JSON.stringify(metrics, null, 2)}\n`);
    console.log(`metrics: ${opts.metrics}`);
  } catch (err) {
    console.error(`cannot write metrics to ${opts.metrics}: ${err.message}`);
    process.exit(1);
  }
}
process.exit(failures.length ? 1 : 0);
