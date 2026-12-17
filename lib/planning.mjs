import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const ASSETS = fileURLToPath(new URL("../skills/nemo-planning/upstream/", import.meta.url));
const MANIFEST_HASH = "7f5297fef0d1f87027f0d61dd4a028c8c64b0e5fd4c99a6324407414341df958";
const ID = /^[a-f0-9]{64}$/;
const MAX_STATE = 1024 * 1024;
const MAX_TEXT = 24000;
const HISTORY = 8;
const STAGES = ["bmad", "gsd"];
const STATUSES = ["selected", "prepared", "questions", "draft", "blocked", "failed", "cancelled", "approved"];
const GIT_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"];
const PLANNING_DIR = ["super-nemo", "planning"];

// A rejected model submission: nothing changed and the current request can be retried.
export class PlanningInputError extends Error {}

export function digest(value) {
  return createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest("hex");
}

export function routePlanning(prompt, { subagent = false } = {}) {
  if (subagent || typeof prompt !== "string" || !prompt.trim()) return [];
  const text = prompt.trim().replace(/^super-nemo(?:\s+(?:light|normal|critical))?:\s*/i, "");
  if (!/^(implement|add|build|create|design|refactor|migrate|fix|support)\b/i.test(text)) return [];
  if (/\b(typo|rename|comment|tiny|one-line|small fix)\b/i.test(text)) return [];
  const gsd = /\b(multi-session|multiple sessions|milestones?|phased rollout|roadmap)\b/i.test(text);
  const bmad = /\b(unclear|ambiguous|not sure|help (?:define|clarify|decide)|(?:requirements|architecture)\s+(?:are\s+|is\s+)?(?:TBD|unspecified))\b/i.test(text);
  return [bmad && "bmad", gsd && "gsd"].filter(Boolean);
}

export function parsePlanningControl(text) {
  if (typeof text !== "string" || !/^nemo-plan\b/i.test(text)) return null;
  let match;
  if ((match = /^nemo-plan (auto|off|bmad|gsd|both): ([^\n]+)(?:\n([\s\S]*))?$/.exec(text))) {
    return { action: "select", mode: match[1], task: [match[2], match[3]].filter(Boolean).join("\n").trim() };
  }
  if ((match = /^nemo-plan resume ([a-f0-9]{64})$/.exec(text))) return { action: "resume", id: match[1] };
  if ((match = /^nemo-plan approve ([a-f0-9]{64}) ([a-f0-9]{64})$/.exec(text))) return { action: "approve", id: match[1], digest: match[2] };
  if ((match = /^nemo-plan revise ([a-f0-9]{64}): ([^\n]+)(?:\n([\s\S]*))?$/.exec(text))) {
    return { action: "revise", id: match[1], feedback: [match[2], match[3]].filter(Boolean).join("\n").trim() };
  }
  throw new Error("Invalid nemo-plan control; use the documented whole first-line grammar.");
}

function safeDirectories(target) {
  const absolute = path.resolve(target);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Planning directory is not a non-symlink directory.");
  }
  return absolute;
}

function readFile(file, maxBytes) {
  safeDirectories(path.dirname(file));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error("Unsafe or oversized planning file.");
    const bytes = fs.readFileSync(fd);
    if (bytes.length > maxBytes) throw new Error("Oversized planning file.");
    return bytes;
  } finally { fs.closeSync(fd); }
}

export function loadPlanningAssets(stage, root = ASSETS) {
  if (!STAGES.includes(stage)) throw new Error("Unknown planning stage.");
  const bytes = readFile(path.join(root, "manifest.json"), 16000);
  if (digest(bytes) !== MANIFEST_HASH) throw new Error("Planning provenance integrity failure.");
  const manifest = JSON.parse(bytes.toString("utf8"));
  const templates = [];
  for (const entry of manifest.files.filter((item) => item.stage === stage)) {
    // The anchored manifest contains only these fixed paths, never caller-supplied paths.
    const data = readFile(path.join(root, entry.file), 32000);
    if (data.length !== entry.bytes || digest(data) !== entry.sha256) throw new Error(`Planning asset integrity failure: ${entry.file}`);
    if (entry.sourcePath !== "LICENSE") templates.push({ source: entry, text: data.toString("utf8") });
  }
  if (templates.length !== 2) throw new Error("Planning templates unavailable.");
  return templates;
}

export function planningRepository(cwd) {
  const env = { ...process.env };
  for (const key of GIT_ENV) delete env[key];
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  const git = (args) => execFileSync("git", ["-C", cwd, "rev-parse", ...args], { env, encoding: "utf8", timeout: 3000, maxBuffer: 16000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const root = safeDirectories(git(["--show-toplevel"]));
  const dotGit = fs.lstatSync(path.join(root, ".git"));
  if (dotGit.isSymbolicLink() || !(dotGit.isFile() || dotGit.isDirectory())) throw new Error("Unsafe worktree Git entry.");
  const gitDir = safeDirectories(git(["--absolute-git-dir"]));
  if (gitDir !== path.join(root, ".git")) {
    // Relative output is relative to git's physical working directory, not the worktree root.
    const common = safeDirectories(path.resolve(fs.realpathSync(cwd), git(["--git-common-dir"])));
    // Linked worktrees own a distinct worktrees/<name> gitdir whose backlink names this worktree's .git file;
    // otherwise a forged .git file could adopt another worktree's slot.
    const backlink = path.resolve(gitDir, readFile(path.join(gitDir, "gitdir"), 4096).toString("utf8").trim());
    if (!dotGit.isFile() || path.dirname(gitDir) !== path.join(common, "worktrees") || path.basename(backlink) !== ".git" || fs.realpathSync(path.dirname(backlink)) !== root) {
      throw new Error("Planning requires worktree-local Git metadata.");
    }
  }
  const rootStat = fs.lstatSync(root), gitStat = fs.lstatSync(gitDir);
  return { root, gitDir, binding: digest([root, gitDir, rootStat.dev, rootStat.ino, gitStat.dev, gitStat.ino]) };
}

function text(value, max = MAX_TEXT) {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error("Invalid planning text.");
  return value;
}
function strings(value, { min = 0, max = 40 } = {}) {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new Error("Invalid planning list.");
  value.forEach((item) => text(item, 4000));
  return value;
}
function exactKeys(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) throw new Error("Invalid planning object.");
}

export function validatePlanningOutput(stage, value) {
  exactKeys(value, ["summary", "requirements", "acceptanceCriteria", "architecture", "phases", "unresolved"]);
  text(value.summary, 8000);
  strings(value.requirements, { min: 1 });
  strings(value.acceptanceCriteria, { min: 1 });
  strings(value.architecture);
  strings(value.unresolved, { max: 20 });
  if (!Array.isArray(value.phases) || value.phases.length > 20 || (stage === "gsd" && value.phases.length === 0) || (stage === "bmad" && value.phases.length !== 0)) throw new Error("Invalid planning phases.");
  for (const phase of value.phases) {
    exactKeys(phase, ["name", "goal", "requirements", "acceptanceCriteria"]);
    text(phase.name, 500); text(phase.goal, 4000);
    strings(phase.requirements, { min: 1 }); strings(phase.acceptanceCriteria, { min: 1 });
  }
  if (JSON.stringify(value).length > 64000) throw new Error("Planning draft is too large.");
  // Normalize key order so equivalent structured submissions have the same content digest.
  return { summary: value.summary, requirements: value.requirements, acceptanceCriteria: value.acceptanceCriteria, architecture: value.architecture, phases: value.phases.map((p) => ({ name: p.name, goal: p.goal, requirements: p.requirements, acceptanceCriteria: p.acceptanceCriteria })), unresolved: value.unresolved };
}

function taskId(repo, task, stages) { return digest([repo.binding, task, stages]); }
function outputDigest(plan, stage, output) { return digest([plan.repository, plan.id, plan.task, stage, output]); }
function requestDigest(plan) { const record = plan.records[plan.stage]; return digest([plan.id, plan.stage, record.history, record.revision, record.rounds, record.draftDigest]); }
// history: every user answer/revision for the stage (with the questions it answered), bounded by
// HISTORY entries and MAX_TEXT characters, so a restored or revised request still carries all
// binding clarifications. exhausted: the clarification limit was hit; only user feedback clears it.
function emptyRecord() { return { revision: 0, rounds: 0, questions: [], output: null, draftDigest: null, submission: null, history: [], exhausted: false }; }
// A restored stage waits where user input is still owed: exhausted clarification, an existing draft
// or unanswered questions.
function restoredStatus(record) {
  if (record.exhausted) return "blocked";
  if (record.output) return record.output.unresolved.length ? "blocked" : "draft";
  return record.questions.length ? "questions" : "selected";
}
function feedbackChars(history) { return history.reduce((total, entry) => total + entry.feedback.length, 0); }
// At capacity only finished plans (approved, no longer active) are evicted, oldest first; a pending
// or active plan is never dropped.
function evictFinished(ledger) {
  const index = ledger.plans.findIndex((plan) => plan.id !== ledger.active && plan.status === "approved");
  if (index >= 0) ledger.plans.splice(index, 1);
  return index >= 0;
}

function validateLedger(ledger, repo) {
  exactKeys(ledger, ["version", "repository", "active", "plans"]);
  if (ledger.version !== 1 || ledger.repository !== repo.binding || !Array.isArray(ledger.plans) || ledger.plans.length > 64) throw new Error("Invalid/stale planning repository state.");
  const ids = new Set();
  for (const plan of ledger.plans) {
    if (!ID.test(plan.id) || ids.has(plan.id) || plan.repository !== repo.binding || !Array.isArray(plan.stages) || !plan.stages.length || plan.stages.some((s, i) => !STAGES.includes(s) || (i && s !== "gsd")) || new Set(plan.stages).size !== plan.stages.length) throw new Error("Invalid planning identity.");
    ids.add(plan.id);
    text(plan.task);
    if (plan.id !== taskId(repo, plan.task, plan.stages) || !plan.stages.includes(plan.stage) || !STATUSES.includes(plan.status)) throw new Error("Invalid/stale planning task state.");
    for (const stage of plan.stages) {
      const record = plan.records?.[stage];
      if (!record || !Number.isSafeInteger(record.revision) || record.revision < 0 || !Number.isInteger(record.rounds) || record.rounds < 0 || record.rounds > 2) throw new Error("Invalid planning rounds/revision.");
      strings(record.questions, { max: 3 });
      if (typeof record.exhausted !== "boolean" || !Array.isArray(record.history) || record.history.length > HISTORY) throw new Error("Invalid planning history.");
      for (const entry of record.history) { exactKeys(entry, ["questions", "feedback"]); strings(entry.questions, { max: 3 }); text(entry.feedback); }
      if (feedbackChars(record.history) > MAX_TEXT) throw new Error("Invalid planning history.");
      if (record.output !== null) {
        const output = validatePlanningOutput(stage, record.output);
        if (record.draftDigest !== outputDigest(plan, stage, output)) throw new Error("Planning draft content mismatch.");
      } else if (record.draftDigest !== null) throw new Error("Invalid planning digest.");
    }
  }
  // Every persisted plan was made active when selected; a ledger with plans but no active task hides one.
  if (ledger.plans.length ? !ids.has(ledger.active) : ledger.active !== null) throw new Error("Invalid active planning task.");
  return ledger;
}

// One bounded ledger and a lock in this worktree's Git metadata. No caller paths or task.md writes.
export class PlanningStore {
  constructor(repo) {
    this.repo = repo;
    this.dir = path.join(repo.gitDir, ...PLANNING_DIR);
    for (const dir of [path.dirname(this.dir), this.dir]) {
      safeDirectories(path.dirname(dir));
      try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
      safeDirectories(dir);
    }
    this.file = path.join(this.dir, "state.json");
    this.expected = undefined;
    this.read();
  }
  // Startup discovery without creating directories. Only provably absent metadata means no plan;
  // a symlinked or non-directory component is unsafe, never evidence of absence.
  static exists(repo) {
    let current = repo.gitDir;
    for (const part of [...PLANNING_DIR, "state.json"]) {
      current = path.join(current, part);
      let stat;
      try { stat = fs.lstatSync(current); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
      if (part !== "state.json" && (stat.isSymbolicLink() || !stat.isDirectory())) throw new Error("Planning directory is not a non-symlink directory.");
    }
    return true;
  }
  read() {
    safeDirectories(this.dir);
    let bytes = null;
    try { bytes = readFile(this.file, MAX_STATE); } catch (error) { if (error.code !== "ENOENT") throw error; }
    const hash = bytes === null ? null : digest(bytes);
    if (this.expected !== undefined && this.expected !== hash) throw new Error("Planning state conflict: another process changed the ledger; restart and resume explicitly.");
    const ledger = bytes === null ? { version: 1, repository: this.repo.binding, active: null, plans: [] } : validateLedger(JSON.parse(bytes.toString("utf8")), this.repo);
    this.expected = hash;
    return ledger;
  }
  update(change) {
    safeDirectories(this.dir);
    const lock = path.join(this.dir, "state.lock");
    const fd = fs.openSync(lock, "wx", 0o600);
    let temp;
    try {
      const ledger = this.read();
      const result = change(ledger);
      validateLedger(ledger, this.repo);
      let bytes = JSON.stringify(ledger, null, 2) + "\n";
      while (Buffer.byteLength(bytes) > MAX_STATE) {
        if (!evictFinished(ledger)) throw new Error("Planning state capacity reached; no pending plan was dropped.");
        bytes = JSON.stringify(ledger, null, 2) + "\n";
      }
      const name = path.join(this.dir, `state-${randomUUID()}.tmp`);
      const out = fs.openSync(name, "wx", 0o600);
      temp = name; // Only a file this call created is ever removed.
      try { fs.writeFileSync(out, bytes); fs.fsyncSync(out); } finally { fs.closeSync(out); }
      this.read(); // Detect a non-cooperating writer before replacing the fixed file.
      fs.renameSync(temp, this.file);
      temp = null;
      this.expected = digest(bytes);
      return result;
    } finally {
      try { if (temp) fs.unlinkSync(temp); }
      finally { fs.closeSync(fd); fs.unlinkSync(lock); }
    }
  }
}

export class PlanningSession {
  constructor(store, { assets = loadPlanningAssets } = {}) {
    this.store = store;
    this.assets = assets;
    this.approvals = new Set(); // Sole authority; persisted status/handoff are never authority.
  }
  key(plan, stage) { return `${plan.id}:${stage}:${plan.records[stage].draftDigest}`; }
  active() {
    const ledger = this.store.read();
    return ledger.plans.find((plan) => plan.id === ledger.active) ?? null;
  }
  authorized(plan) {
    return plan.status === "approved" && plan.stages.every((stage) => this.approvals.has(this.key(plan, stage)));
  }
  pending() {
    const plan = this.active();
    return plan && !this.authorized(plan);
  }
  invalidate(plan, from = 0) {
    for (const stage of plan.stages.slice(from)) {
      for (const key of this.approvals) if (key.startsWith(`${plan.id}:${stage}:`)) this.approvals.delete(key);
    }
    plan.handoff = null;
  }
  select(task, stages) {
    text(task);
    const id = taskId(this.store.repo, task, stages);
    this.store.update((ledger) => {
      const active = ledger.plans.find((p) => p.id === ledger.active);
      if (active && active.id !== id && !this.authorized(active)) throw new Error(`Planning conflict: ${active.id} is pending; resume or finish it before selecting another task.`);
      let plan = ledger.plans.find((p) => p.id === id);
      if (!plan) {
        if (ledger.plans.length >= 64 && !evictFinished(ledger)) throw new Error("Planning task capacity reached; no pending plan was dropped.");
        plan = { id, repository: this.store.repo.binding, task, stages, stage: stages[0], status: "selected", records: Object.fromEntries(stages.map((s) => [s, emptyRecord()])), handoff: null };
        ledger.plans.push(plan);
      }
      ledger.active = id;
    });
    return this.prepare();
  }
  resume(id) {
    this.store.update((ledger) => {
      const plan = ledger.plans.find((p) => p.id === id);
      if (!plan) throw new Error("Planning task not found in this worktree.");
      const active = ledger.plans.find((p) => p.id === ledger.active);
      if (active && active.id !== id && !this.authorized(active)) throw new Error("A different planning task is pending.");
      this.invalidate(plan);
      plan.stage = plan.stages[0];
      plan.status = restoredStatus(plan.records[plan.stage]);
      ledger.active = id;
    });
    return this.prepare();
  }
  prepare() {
    let plan = this.active();
    if (!plan) return null;
    const templates = this.assets(plan.stage); // Verify real templates and licence even for restored drafts.
    if (plan.status === "selected") {
      this.store.update((ledger) => { ledger.plans.find((p) => p.id === plan.id).status = "prepared"; });
      plan = this.active();
    }
    return { plan, requestDigest: requestDigest(plan), templates, authorized: this.authorized(plan), statePath: this.store.file };
  }
  feedback(feedback, id = this.active()?.id, revise = false) {
    text(feedback);
    this.store.update((ledger) => {
      const plan = ledger.plans.find((p) => p.id === ledger.active);
      if (!plan || plan.id !== id) throw new Error("No matching active planning task.");
      if (!revise && plan.status !== "questions") throw new Error("Use nemo-plan revise <id>: <feedback> to revise a draft.");
      // Any revise, even one refused below, ends live approval authority for this stage and later ones.
      this.invalidate(plan, plan.stages.indexOf(plan.stage));
      // Answers and revisions bind the stage, so none is ever evicted: at capacity the control is refused.
      if (plan.records[plan.stage].history.length >= HISTORY || feedbackChars(plan.records[plan.stage].history) + feedback.length > MAX_TEXT) {
        throw new PlanningInputError(`This stage already holds its maximum ${HISTORY} answers/revisions or ${MAX_TEXT} characters of them; the revision was not recorded and nothing was dropped. Approval authority for this stage and any later stage is revoked, so implementation stays blocked: resume and approve a resolved draft again, or resolve the plan manually.`);
      }
      // Feedback supersedes this stage's draft, questions and exhaustion and every downstream draft;
      // a fresh draft is required, so a later resume cannot promote the superseded one. Earlier
      // answers stay with their stage.
      for (const stage of plan.stages.slice(plan.stages.indexOf(plan.stage))) {
        const previous = plan.records[stage];
        const history = stage === plan.stage ? [...previous.history, { questions: previous.questions, feedback }] : previous.history;
        plan.records[stage] = { ...emptyRecord(), rounds: previous.rounds, revision: previous.revision + 1, history };
      }
      delete plan.error;
      plan.status = "selected";
    });
    return this.prepare();
  }
  approve(id, expectedDigest) {
    let approvedKey;
    // Asset availability is part of the approval boundary too.
    const before = this.active();
    if (!before || before.id !== id) throw new Error("No matching active planning task.");
    this.assets(before.stage);
    if (before.stages.some((stage) => before.records[stage].draftDigest === expectedDigest && this.approvals.has(this.key(before, stage)))) return this.prepare();
    this.store.update((ledger) => {
      const plan = ledger.plans.find((p) => p.id === ledger.active);
      const record = plan.records[plan.stage];
      if (plan.id !== id || plan.status !== "draft" || !record.output || record.output.unresolved.length || record.draftDigest !== expectedDigest) throw new Error("Approval requires the current resolved draft and its exact digest.");
      const index = plan.stages.indexOf(plan.stage);
      if (plan.stages.slice(0, index).some((s) => !this.approvals.has(this.key(plan, s)))) throw new Error("Resume and freshly approve the preceding BMad draft first.");
      approvedKey = this.key(plan, plan.stage);
      if (index + 1 < plan.stages.length) {
        plan.stage = plan.stages[index + 1];
        plan.status = restoredStatus(plan.records[plan.stage]);
      } else {
        plan.status = "approved";
        plan.handoff = { repository: plan.repository, taskId: plan.id, taskDigest: digest(plan.task), stages: plan.stages.map((s) => ({ stage: s, digest: plan.records[s].draftDigest, ...plan.records[s].output })) };
      }
    });
    this.approvals.add(approvedKey);
    return this.prepare();
  }
  submit({ id, stage, requestDigest: token, kind, output, questions, error }, signal) {
    if (signal?.aborted) throw new PlanningInputError("Planning output cancelled; no state was changed.");
    let draft;
    try {
      if (kind === "questions") strings(questions, { min: 1, max: 3 });
      else if (kind === "draft") draft = validatePlanningOutput(stage, output);
      else if (kind === "failure") text(error, 4000);
      else throw new Error("Unknown planning output kind; tools cannot approve drafts.");
    } catch (cause) { throw new PlanningInputError(cause.message); }
    const submission = digest({ id, stage, requestDigest: token, kind, output, questions, error });
    this.store.update((ledger) => {
      const plan = ledger.plans.find((p) => p.id === ledger.active);
      if (!plan || plan.id !== id || plan.stage !== stage) throw new PlanningInputError("Stale or mismatched planning task/stage.");
      const record = plan.records[stage];
      if (record.submission === submission) return; // Retry of an already persisted structured output.
      if (token !== requestDigest(plan) || !["prepared", "questions"].includes(plan.status)) throw new PlanningInputError("Stale planning request; prepare/resume the current stage.");
      if (plan.status === "questions" && kind !== "failure") throw new PlanningInputError("Wait for the user's clarification answers.");
      this.assets(stage);
      this.invalidate(plan, plan.stages.indexOf(stage));
      delete plan.error;
      if (kind === "questions") {
        if (record.rounds >= 2) { record.exhausted = true; plan.status = "blocked"; plan.error = "Clarification limit reached; unresolved requirements must be revised explicitly."; }
        else { record.rounds++; record.questions = questions; plan.status = "questions"; }
      } else if (kind === "draft") {
        record.output = draft;
        record.draftDigest = outputDigest(plan, stage, record.output);
        record.questions = [];
        plan.status = record.output.unresolved.length ? "blocked" : "draft";
      } else { plan.status = "failed"; plan.error = error; }
      record.submission = submission;
    });
    return this.prepare();
  }
}

// Pending planning denies unknown/alternate execution surfaces rather than trying to parse shell code.
export function planningToolAllowed(tool, input = {}) {
  if (["read", "grep", "glob", "nemo_plan", "yield"].includes(tool)) return true;
  return tool === "lsp" && ["status", "capabilities", "diagnostics", "symbols", "definition", "references", "hover", "type_definition", "implementation"].includes(input.action);
}
