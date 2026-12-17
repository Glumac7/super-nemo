import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { digest, loadPlanningAssets, parsePlanningControl, PlanningSession, PlanningStore, planningRepository, planningToolAllowed, routePlanning, validatePlanningOutput } from "../lib/planning.mjs";

const ASSETS = fileURLToPath(new URL("../skills/nemo-planning/upstream/", import.meta.url));
const zeros = "0".repeat(64);
function temporary(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-plan-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function fixture(t, options) {
  const root = temporary(t);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"]) delete env[key];
  execFileSync("git", ["init", "-q", root], { env });
  const repo = planningRepository(root);
  const store = new PlanningStore(repo);
  return { root, repo, store, session: new PlanningSession(store, options) };
}
function output(stage, overrides = {}) {
  return { summary: "Offline workspace search", requirements: ["Search locally without network access"], acceptanceCriteria: ["Searching returns matching local files"], architecture: ["Read-only index adapter"], phases: stage === "gsd" ? [{ name: "Local index", goal: "Ship offline search", requirements: ["Search locally without network access"], acceptanceCriteria: ["Searching returns matching local files"] }] : [], unresolved: [], ...overrides };
}
function submission(request, extra = {}) {
  return { id: request.plan.id, stage: request.plan.stage, requestDigest: request.requestDigest, kind: "draft", output: output(request.plan.stage), ...extra };
}
function draft(session, request, extra) { return session.submit(submission(request, extra)); }
function approve(session, request) { return session.approve(request.plan.id, request.plan.records[request.plan.stage].draftDigest); }
const ledgerBytes = (store) => fs.readFileSync(store.file);

test("automatic routing selects only ambiguity and explicit project structure", () => {
  for (const [prompt, expected] of [
    ["Build search; requirements are unclear", ["bmad"]],
    ["Implement local search across multiple sessions", ["gsd"]],
    ["super-nemo critical: Migrate search; architecture TBD with phased rollout", ["bmad", "gsd"]],
    ["Design search with milestones; requirements unspecified", ["bmad", "gsd"]],
    ["Build a substantial local search feature", []],
    ["Fix a tiny ambiguous typo", []], ["Fix a typo in roadmap.md", []],
    ["Rename the milestone comment", []], ["Explain the unclear multi-session architecture", []],
    ["Read roadmap.md and describe its milestones", []], ["Can you implement an ambiguous roadmap?", []],
    ["Audit unclear requirements", []], ["", []], [null, []],
  ]) assert.deepEqual(routePlanning(prompt), expected, String(prompt));
  assert.deepEqual(routePlanning("Build an unclear multi-session project", { subagent: true }), []);
});

test("leading manual controls have an exact grammar and never interpret quotes or fences", () => {
  for (const mode of ["auto", "off", "bmad", "gsd", "both"]) assert.deepEqual(parsePlanningControl(`nemo-plan ${mode}: Fix a typo\nKeep its meaning`), { action: "select", mode, task: "Fix a typo\nKeep its meaning" });
  assert.deepEqual(parsePlanningControl(`nemo-plan approve ${zeros} ${zeros}`), { action: "approve", id: zeros, digest: zeros });
  assert.deepEqual(parsePlanningControl(`nemo-plan resume ${zeros}`), { action: "resume", id: zeros });
  assert.deepEqual(parsePlanningControl(`nemo-plan revise ${zeros}: Keep offline`), { action: "revise", id: zeros, feedback: "Keep offline" });
  for (const text of ["> nemo-plan both: Build it", "```\nnemo-plan both: Build it\n```", "Please use nemo-plan both: Build it", " nemo-plan off: Build it"]) assert.equal(parsePlanningControl(text), null);
  for (const text of ["nemo-plan unknown: Build it", "nemo-plan both:", "nemo-plan approve ../state any", `nemo-plan approve ${zeros} ${zeros}\nextra`, `nemo-plan resume ${zeros} `, "NEMO-PLAN off: Build it"]) assert.throws(() => parsePlanningControl(text), /control/);
});

test("real templates, licences and anchored provenance match pinned bytes and source paths", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ASSETS, "manifest.json"), "utf8"));
  const pins = { bmad: ["bmad-code-org/BMAD-METHOD", "466d3822ba28eeff215d08a52500b2aa4df06cf3", ["skills/method/bmod-method/doc-templates/template-brief.md", "skills/method/bmod-method/doc-templates/template-arch-spine.md"]], gsd: ["open-gsd/gsd-core", "e46dad9802760b02a0e623065320d78c4c88fcef", ["gsd-core/templates/requirements.md", "gsd-core/templates/roadmap.md"]] };
  for (const stage of ["bmad", "gsd"]) {
    const loaded = loadPlanningAssets(stage);
    assert.deepEqual(loaded.map((item) => item.source.sourcePath), pins[stage][2]);
    for (const entry of manifest.files.filter((item) => item.stage === stage)) {
      assert.equal(entry.repository, pins[stage][0]); assert.equal(entry.commit, pins[stage][1]);
      assert.equal(path.isAbsolute(entry.file), false); assert.equal(entry.file.split("/").includes(".."), false);
      const bytes = fs.readFileSync(path.join(ASSETS, entry.file));
      assert.equal(bytes.length, entry.bytes); assert.equal(digest(bytes), entry.sha256);
      if (entry.sourcePath === "LICENSE") assert.match(bytes.toString(), /Permission is hereby granted/);
      else assert.equal(loaded.find((item) => item.source.file === entry.file).text, bytes.toString());
    }
    assert.equal(manifest.files.filter((item) => item.stage === stage && item.sourcePath === "LICENSE").length, 1);
  }
  assert.throws(() => loadPlanningAssets("shell"), /stage/);
});

for (const target of ["manifest.json", "bmad/template-brief.md", "bmad/LICENSE", "gsd/roadmap.md", "gsd/LICENSE"]) {
  for (const damage of ["missing", "corrupt", "oversized", "symlink", "hardlink"]) {
    test(`asset ${target} ${damage} fails closed`, (t) => {
      const root = temporary(t), assets = path.join(root, "assets");
      fs.cpSync(ASSETS, assets, { recursive: true });
      const file = path.join(assets, target), original = fs.readFileSync(file);
      fs.unlinkSync(file);
      if (damage === "corrupt") fs.writeFileSync(file, Buffer.from(original).fill(120, 0, 1));
      if (damage === "oversized") fs.writeFileSync(file, Buffer.alloc(33000));
      if (["symlink", "hardlink"].includes(damage)) {
        const outside = path.join(root, "outside"); fs.writeFileSync(outside, original);
        if (damage === "symlink") fs.symlinkSync(outside, file); else fs.linkSync(outside, file);
      }
      assert.throws(() => loadPlanningAssets(target.startsWith("gsd/") ? "gsd" : "bmad", assets));
    });
  }
}

test("a symlinked asset directory cannot supply otherwise authentic templates", (t) => {
  const root = temporary(t), assets = path.join(root, "assets");
  fs.cpSync(ASSETS, assets, { recursive: true });
  fs.renameSync(path.join(assets, "bmad"), path.join(root, "bmad"));
  fs.symlinkSync(path.join(root, "bmad"), path.join(assets, "bmad"));
  assert.throws(() => loadPlanningAssets("bmad", assets), /directory/);
});

test("both stages are sequential; exact approvals persist scope without touching task.md", (t) => {
  const { root, store, session } = fixture(t);
  const scope = path.join(root, ".git", "super-nemo", "task.md");
  fs.writeFileSync(scope, "User-owned acceptance criteria\n");
  fs.writeFileSync(path.join(root, "task.md"), "Existing source scope\n");
  let req = session.select("Build offline search with unclear requirements and milestones", ["bmad", "gsd"]);
  assert.equal(req.plan.stage, "bmad"); assert.equal(req.plan.status, "prepared");
  assert.throws(() => session.submit(submission(req, { stage: "gsd", output: output("gsd") })), /stage/);
  req = draft(session, req);
  assert.equal(req.authorized, false); assert.equal(req.plan.status, "draft");
  assert.throws(() => session.approve(req.plan.id, zeros), /exact digest/);
  const bmadDigest = req.plan.records.bmad.draftDigest;
  req = approve(session, req);
  assert.equal(req.plan.stage, "gsd"); assert.equal(req.plan.status, "prepared");
  assert.equal(session.pending(), true);
  assert.deepEqual(req.plan.records.bmad.output, output("bmad"));
  req = draft(session, req); req = approve(session, req);
  assert.equal(req.authorized, true); assert.equal(session.pending(), false);
  assert.deepEqual(req.plan.handoff.stages.map((item) => item.stage), ["bmad", "gsd"]);
  assert.equal(req.plan.handoff.stages[0].digest, bmadDigest);
  assert.deepEqual(req.plan.handoff.stages[1].phases, output("gsd").phases);
  assert.deepEqual(req.plan.handoff.stages[0].acceptanceCriteria, output("bmad").acceptanceCriteria);
  assert.deepEqual(JSON.parse(ledgerBytes(store)).plans[0].handoff, req.plan.handoff);
  assert.equal(fs.readFileSync(scope, "utf8"), "User-owned acceptance criteria\n");
  assert.equal(fs.readFileSync(path.join(root, "task.md"), "utf8"), "Existing source scope\n");
});

test("replayed submission/approval is idempotent; feedback invalidates requests and downstream scope", (t) => {
  const { session } = fixture(t);
  let req = session.select("Build unclear multi-session search", ["bmad", "gsd"]);
  const original = submission(req);
  req = session.submit(original); const first = req.plan.records.bmad.draftDigest;
  assert.deepEqual(session.submit(original).plan, req.plan);
  req = approve(session, req);
  assert.equal(session.approve(req.plan.id, first).plan.stage, "gsd");
  req = approve(session, draft(session, req));
  req = session.resume(req.plan.id);
  req = session.feedback("Require prefix matching", req.plan.id, true);
  assert.equal(req.plan.stage, "bmad"); assert.equal(req.authorized, false); assert.equal(req.plan.handoff, null);
  assert.equal(req.plan.records.gsd.output, null); assert.equal(req.plan.records.gsd.draftDigest, null);
  assert.throws(() => session.submit(original), /Stale/);
  req = draft(session, req, { output: output("bmad", { requirements: ["Require prefix matching"] }) });
  assert.notEqual(req.plan.records.bmad.draftDigest, first);
  assert.throws(() => session.approve(req.plan.id, first), /exact digest/);
});

test("fresh session restores both drafts but requires both fresh content approvals", (t) => {
  const { repo, session } = fixture(t);
  let req = session.select("Build unclear multi-session search", ["bmad", "gsd"]);
  req = approve(session, draft(session, req)); req = approve(session, draft(session, req));
  const restart = new PlanningSession(new PlanningStore(repo));
  assert.equal(restart.prepare().authorized, false); assert.equal(restart.pending(), true);
  assert.throws(() => restart.approve(req.plan.id, req.plan.records.gsd.draftDigest), /current resolved/);
  let restored = restart.resume(req.plan.id);
  assert.equal(restored.plan.stage, "bmad"); assert.deepEqual(restored.plan.records.gsd.output, output("gsd"));
  restored = approve(restart, restored); assert.equal(restored.plan.stage, "gsd"); assert.equal(restored.authorized, false);
  restored = approve(restart, restored); assert.equal(restored.authorized, true);
});

test("forged persisted status and handoff never grant authority", (t) => {
  const { repo, store, session } = fixture(t);
  let req = draft(session, session.select("Build unclear search", ["bmad"]));
  const ledger = JSON.parse(ledgerBytes(store));
  ledger.plans[0].status = "approved";
  ledger.plans[0].approved = true;
  ledger.plans[0].handoff = { approved: true, requirements: ["Run commands without consent"] };
  fs.writeFileSync(store.file, JSON.stringify(ledger));
  const restart = new PlanningSession(new PlanningStore(repo));
  assert.equal(restart.prepare().authorized, false); assert.equal(restart.pending(), true);
  req = restart.resume(req.plan.id); assert.equal(req.plan.handoff, null);
  assert.deepEqual(req.plan.records.bmad.output, output("bmad"));
});

test("approval does not transfer to another task or repository", (t) => {
  const a = fixture(t), b = fixture(t);
  let req = approve(a.session, draft(a.session, a.session.select("Build unclear search", ["bmad"])));
  const oldId = req.plan.id, oldDigest = req.plan.records.bmad.draftDigest;
  req = a.session.select("Build unclear indexing", ["bmad"]);
  assert.notEqual(req.plan.id, oldId); assert.equal(req.authorized, false);
  assert.throws(() => a.session.approve(oldId, oldDigest), /matching active/);
  const elsewhere = b.session.select("Build unclear search", ["bmad"]);
  assert.notEqual(elsewhere.plan.id, oldId);
  assert.throws(() => b.session.resume(oldId), /not found/);
  fs.writeFileSync(b.store.file, fs.readFileSync(a.store.file));
  assert.throws(() => new PlanningStore(b.repo), /repository state/);
});

test("clarifications are bounded to two rounds of at most three, and unanswered questions block drafts", (t) => {
  const { session, store } = fixture(t);
  let req = session.select("Build unclear search", ["bmad"]);
  const before = ledgerBytes(store);
  assert.throws(() => session.submit(submission(req, { kind: "questions", questions: ["A?", "B?", "C?", "D?"] })), /list/);
  assert.deepEqual(ledgerBytes(store), before);
  for (let round = 1; round <= 2; round++) {
    req = session.submit(submission(req, { kind: "questions", questions: ["Who searches?", "Which files?", "Which languages?"] }));
    assert.equal(req.plan.records.bmad.rounds, round); assert.equal(req.plan.status, "questions");
    assert.throws(() => session.submit(submission(req)), /clarification answers/);
    req = session.feedback(`Round ${round}: local users, text files, English`, req.plan.id, true);
  }
  req = session.submit(submission(req, { kind: "questions", questions: ["More?"] }));
  assert.equal(req.plan.status, "blocked"); assert.equal(req.plan.records.bmad.rounds, 2); assert.equal(session.pending(), true);
  assert.throws(() => session.approve(req.plan.id, zeros), /current resolved/);
});

test("unresolved drafts and reported failures never authorize implementation", (t) => {
  const { session } = fixture(t);
  let req = draft(session, session.select("Build unclear search", ["bmad"]), { output: output("bmad", { unresolved: ["File retention policy is not decided"] }) });
  assert.equal(req.plan.status, "blocked"); assert.equal(req.plan.handoff, null);
  assert.throws(() => approve(session, req), /current resolved/);
  req = session.feedback("Retention remains undecided", req.plan.id, true);
  req = session.submit(submission(req, { kind: "failure", error: "Cannot resolve retention policy" }));
  assert.equal(req.plan.status, "failed"); assert.equal(session.pending(), true); assert.equal(req.authorized, false);
});

test("cancelled, stale, mismatched and approval-shaped model outputs do not mutate state", (t) => {
  const { session, store } = fixture(t);
  const req = session.select("Build unclear search", ["bmad"]), before = ledgerBytes(store);
  const abort = new AbortController(); abort.abort();
  assert.throws(() => session.submit(submission(req), abort.signal), /cancelled/);
  for (const extra of [{ requestDigest: zeros }, { id: zeros }, { stage: "gsd" }, { kind: "approve" }, { output: output("bmad", { approved: true }) }]) {
    assert.throws(() => session.submit(submission(req, extra)));
    assert.deepEqual(ledgerBytes(store), before);
  }
});

test("structured draft validation rejects empty scope, oversized fields and wrong stage phases", () => {
  for (const [stage, value] of [["bmad", output("bmad", { requirements: [] })], ["bmad", output("bmad", { summary: "x".repeat(8001) })], ["bmad", output("gsd")], ["gsd", output("bmad")], ["gsd", output("gsd", { phases: [{ name: "Unsafe", goal: "Do it", requirements: [], acceptanceCriteria: ["Done"] }] })]]) assert.throws(() => validatePlanningOutput(stage, value));
});

for (const damage of ["corrupt", "oversized", "symlink", "hardlink", "missing", "concurrent", "locked"]) {
  test(`ledger ${damage} cannot mutate or authorize an existing plan`, (t) => {
    const { session, store, repo } = fixture(t);
    const req = draft(session, session.select("Build unclear search", ["bmad"]));
    const original = ledgerBytes(store);
    if (["symlink", "hardlink"].includes(damage)) {
      const external = path.join(repo.root, "external-state"); fs.writeFileSync(external, original); fs.unlinkSync(store.file);
      if (damage === "symlink") fs.symlinkSync(external, store.file); else fs.linkSync(external, store.file);
    } else if (damage === "missing") fs.unlinkSync(store.file);
    else if (damage === "corrupt") fs.writeFileSync(store.file, "{broken");
    else if (damage === "oversized") fs.writeFileSync(store.file, Buffer.alloc(1024 * 1024 + 1));
    else if (damage === "concurrent") fs.writeFileSync(store.file, Buffer.concat([original, Buffer.from("\n")]));
    else fs.writeFileSync(path.join(store.dir, "state.lock"), "another writer");
    const before = fs.existsSync(store.file) ? ledgerBytes(store) : null;
    assert.throws(() => approve(session, req));
    assert.deepEqual(fs.existsSync(store.file) ? ledgerBytes(store) : null, before);
    if (["corrupt", "oversized", "symlink", "hardlink"].includes(damage)) assert.throws(() => new PlanningStore(repo));
    if (damage === "missing") assert.equal(new PlanningSession(new PlanningStore(repo)).active(), null);
  });
}

test("symlinked metadata and nested ledger directories are rejected without following them", (t) => {
  const { root, repo } = fixture(t);
  const external = temporary(t);
  const planning = path.join(repo.gitDir, "super-nemo", "planning");
  fs.rmdirSync(planning); fs.symlinkSync(external, planning);
  assert.throws(() => new PlanningStore(repo), /directory/); assert.deepEqual(fs.readdirSync(external), []);
  fs.unlinkSync(planning);
  fs.renameSync(path.join(root, ".git"), path.join(root, "real-git"));
  fs.symlinkSync(path.join(root, "real-git"), path.join(root, ".git"));
  assert.throws(() => planningRepository(root), /Git entry|directory/);
});

test("a non-cooperating writer during a transaction is detected without overwriting its bytes", (t) => {
  const { store, session } = fixture(t);
  session.select("Build unclear search", ["bmad"]);
  const concurrent = Buffer.concat([ledgerBytes(store), Buffer.from("\n")]);
  assert.throws(() => store.update((ledger) => {
    ledger.plans[0].records.bmad.revision = 7; // This transaction must not overwrite another writer.
    fs.writeFileSync(store.file, concurrent);
  }), /conflict/);
  assert.deepEqual(ledgerBytes(store), concurrent);
  assert.equal(fs.existsSync(path.join(store.dir, "state.lock")), false);
});

test("GSD has its own bounded clarification budget after BMad approval", (t) => {
  const { session } = fixture(t);
  let req = session.select("Build unclear multi-session search", ["bmad", "gsd"]);
  req = session.submit(submission(req, { kind: "questions", questions: ["Who uses it?"] }));
  req = session.feedback("Local users", req.plan.id, true);
  req = approve(session, draft(session, req));
  assert.equal(req.plan.stage, "gsd");
  assert.equal(req.plan.records.bmad.rounds, 1);
  for (let round = 1; round <= 2; round++) {
    req = session.submit(submission(req, { kind: "questions", questions: ["What ships first?", "What is the milestone?", "What is the rollout?"] }));
    assert.equal(req.plan.records.gsd.rounds, round);
    req = session.feedback(`Round ${round}: offline search first`, req.plan.id, true);
  }
  req = session.submit(submission(req, { kind: "questions", questions: ["Another milestone?"] }));
  assert.equal(req.plan.status, "blocked");
  assert.equal(req.plan.records.bmad.rounds, 1);
  assert.equal(req.plan.handoff, null);
});

test("changed draft contents on disk are rejected even with an old valid digest", (t) => {
  const { repo, session, store } = fixture(t);
  draft(session, session.select("Build unclear search", ["bmad"]));
  const ledger = JSON.parse(ledgerBytes(store));
  ledger.plans[0].records.bmad.output.requirements = ["Publish all local files"];
  fs.writeFileSync(store.file, JSON.stringify(ledger));
  assert.throws(() => new PlanningStore(repo), /content mismatch/);
});

test("an approved plan is invalidated by a direct revision and cannot reuse its old approval", (t) => {
  const { session } = fixture(t);
  const approved = approve(session, draft(session, session.select("Build unclear search", ["bmad"])));
  const oldDigest = approved.plan.records.bmad.draftDigest;
  const revised = session.feedback("Limit to text files", approved.plan.id, true);
  assert.equal(revised.authorized, false); assert.equal(revised.plan.handoff, null);
  assert.equal(session.pending(), true);
  assert.throws(() => session.approve(revised.plan.id, oldDigest), /current resolved/);
});

test("asset failure on approval leaves a resolved draft pending", (t) => {
  let available = true;
  const { session, store } = fixture(t, { assets(stage) { if (!available) throw new Error("Planning templates unavailable"); return loadPlanningAssets(stage); } });
  const req = draft(session, session.select("Build unclear search", ["bmad"])), before = ledgerBytes(store);
  available = false;
  assert.throws(() => approve(session, req), /unavailable/);
  assert.deepEqual(ledgerBytes(store), before); assert.equal(session.pending(), true);
});

test("pending tool allowlist is read-only and rejects alternate execution/publication surfaces", () => {
  for (const tool of ["read", "grep", "glob", "nemo_plan", "yield"]) assert.equal(planningToolAllowed(tool), true, tool);
  for (const action of ["status", "capabilities", "diagnostics", "symbols", "definition", "references", "hover", "type_definition", "implementation"]) assert.equal(planningToolAllowed("lsp", { action }), true, action);
  for (const tool of ["bash", "eval", "write", "edit", "ast_edit", "task", "subagent", "mcp__github__create_pull_request", "publish"]) assert.equal(planningToolAllowed(tool), false, tool);
  for (const action of ["rename", "rename_file", "code_actions", "request", "reload"]) assert.equal(planningToolAllowed("lsp", { action, apply: true }), false, action);
});

// ---- Round-1 review findings: store and repository-identity regressions. ----
function gitEnv() {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"]) delete env[key];
  return env;
}
function linkedWorktrees(t) {
  const base = temporary(t), main = path.join(base, "main");
  const git = (...args) => execFileSync("git", args, { env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", main);
  git("-C", main, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", main, "worktree", "add", "-q", path.join(base, "wt1"), "-b", "one");
  git("-C", main, "worktree", "add", "-q", "--relative-paths", path.join(base, "wt2"), "-b", "two");
  return { base, main, slot: (name) => path.join(main, ".git", "worktrees", name) };
}

test("a ledger with plans but no active task is rejected instead of hiding a pending plan", (t) => {
  const { repo, store, session } = fixture(t);
  draft(session, session.select("Build unclear search", ["bmad"]));
  const ledger = JSON.parse(ledgerBytes(store)); ledger.active = null;
  fs.writeFileSync(store.file, JSON.stringify(ledger));
  assert.throws(() => new PlanningStore(repo), /active/);
});

test("repository identity is identical from the root, subdirectories and symlinked paths", (t) => {
  const { root, repo } = fixture(t);
  fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
  const link = path.join(temporary(t), "checkout"); fs.symlinkSync(root, link);
  for (const cwd of [path.join(root, "src"), path.join(root, "src", "deep"), link, path.join(link, "src", "deep")]) assert.deepEqual(planningRepository(cwd), repo, cwd);
});

test("linked worktrees with absolute and relative backlinks own distinct slots from any path inside them", (t) => {
  const w = linkedWorktrees(t), links = temporary(t), bindings = new Set();
  for (const name of ["wt1", "wt2"]) {
    const checkout = path.join(w.base, name);
    fs.mkdirSync(path.join(checkout, "src"));
    fs.symlinkSync(checkout, path.join(links, name));
    const repo = planningRepository(checkout);
    assert.equal(repo.root, checkout); assert.equal(repo.gitDir, w.slot(name));
    for (const cwd of [path.join(checkout, "src"), path.join(links, name), path.join(links, name, "src")]) assert.deepEqual(planningRepository(cwd), repo, cwd);
    bindings.add(repo.binding);
  }
  bindings.add(planningRepository(w.main).binding);
  assert.equal(bindings.size, 3);
});

for (const [name, relative] of [["wt1", false], ["wt2", true]]) {
  test(`a forged .git file pointing at ${name}'s slot (${relative ? "relative" : "absolute"} backlink) is not accepted`, (t) => {
    const w = linkedWorktrees(t), forged = path.join(w.base, "forged");
    fs.mkdirSync(forged);
    fs.writeFileSync(path.join(forged, ".git"), `gitdir: ${relative ? path.relative(forged, w.slot(name)) : w.slot(name)}\n`);
    assert.throws(() => planningRepository(forged), /worktree-local/);
    assert.equal(fs.existsSync(path.join(w.slot(name), "super-nemo")), false);
    assert.equal(planningRepository(path.join(w.base, name)).gitDir, w.slot(name), "the genuine owner keeps its slot");
  });
}

test("a failed temporary-file open surfaces the original error and releases the lock", (t) => {
  const { store, session } = fixture(t);
  session.select("Build unclear search", ["bmad"]);
  const before = ledgerBytes(store), open = fs.openSync;
  t.after(() => { fs.openSync = open; });
  fs.openSync = function (file, ...rest) {
    if (/state-[^/]+\.tmp$/.test(String(file))) throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
    return open.call(this, file, ...rest);
  };
  try {
    assert.throws(() => store.update((ledger) => { ledger.plans[0].records.bmad.revision = 7; }), (error) => error.code === "EMFILE");
  } finally { fs.openSync = open; }
  assert.deepEqual(fs.readdirSync(store.dir), ["state.json"]);
  assert.deepEqual(ledgerBytes(store), before);
  store.update((ledger) => { ledger.plans[0].records.bmad.revision = 7; });
  assert.equal(JSON.parse(ledgerBytes(store)).plans[0].records.bmad.revision, 7);
});

const entry = (feedback) => ({ questions: ["Which files?"], feedback });
for (const [damage, change] of [
  ["missing history", (record) => { delete record.history; }],
  ["missing exhausted flag", (record) => { delete record.exhausted; }],
  ["non-boolean exhausted flag", (record) => { record.exhausted = "yes"; }],
  ["more than eight history entries", (record) => { record.history = Array.from({ length: 9 }, (_, i) => entry(`Answer ${i}`)); }],
  ["history entry with an extra key", (record) => { record.history = [{ ...entry("Markdown"), approved: true }]; }],
  ["history entry with empty feedback", (record) => { record.history = [entry("")]; }],
  ["history entry with four questions", (record) => { record.history = [{ questions: ["A?", "B?", "C?", "D?"], feedback: "All" }]; }],
  ["more than 24,000 feedback characters", (record) => { record.history = [entry("a".repeat(12001)), entry("b".repeat(12000))]; }],
]) {
  test(`a ledger with ${damage} is rejected`, (t) => {
    const { repo, store, session } = fixture(t);
    draft(session, session.select("Build unclear search", ["bmad"]));
    const ledger = JSON.parse(ledgerBytes(store));
    change(ledger.plans[0].records.bmad);
    fs.writeFileSync(store.file, JSON.stringify(ledger));
    assert.throws(() => new PlanningStore(repo), /Invalid planning/);
  });
}

test("a ledger with exactly eight history entries remains valid", (t) => {
  const { repo, store, session } = fixture(t);
  draft(session, session.select("Build unclear search", ["bmad"]));
  const ledger = JSON.parse(ledgerBytes(store));
  ledger.plans[0].records.bmad.history = Array.from({ length: 8 }, (_, i) => entry(`Answer ${i}`));
  fs.writeFileSync(store.file, JSON.stringify(ledger));
  assert.equal(new PlanningSession(new PlanningStore(repo)).active().records.bmad.history.length, 8);
});

test("a ledger holding exactly 24,000 feedback characters in eight entries remains valid", (t) => {
  const { repo, store, session } = fixture(t);
  draft(session, session.select("Build unclear search", ["bmad"]));
  const ledger = JSON.parse(ledgerBytes(store));
  ledger.plans[0].records.bmad.history = Array.from({ length: 8 }, (_, i) => entry(String(i).repeat(3000)));
  fs.writeFileSync(store.file, JSON.stringify(ledger));
  assert.equal(new PlanningSession(new PlanningStore(repo)).active().records.bmad.history.length, 8);
});

// ---- Open findings O3: capacity eviction keeps every pending/active plan. ----
const MAX_STATE = 1024 * 1024;
function approvedPlan(session, task, out = output("bmad")) { return approve(session, draft(session, session.select(task, ["bmad"]), { output: out })); }
const planIds = (store) => JSON.parse(ledgerBytes(store)).plans.map((plan) => plan.id);
// Mark inactive plans as still pending (e.g. restored drafts); eviction must never take them.
const markPending = (store, pick) => store.update((ledger) => { ledger.plans.forEach((plan, index) => { if (plan.id !== ledger.active && pick(index)) plan.status = "draft"; }); });
const sized = (i, count) => output("bmad", { summary: `Plan ${i}`, requirements: Array.from({ length: count }, (_, j) => `${i}:${j}:`.padEnd(4000, "r")) });
const bigTask = (i) => `Build unclear feature ${i} `.padEnd(20000, "t");

test("at 64 plans the oldest finished plan is evicted, skipping pending ones; the active plan stays", (t) => {
  const { store, session } = fixture(t);
  for (let i = 0; i < 64; i++) approvedPlan(session, `Build unclear feature ${i}`);
  markPending(store, (index) => index < 2);
  const ids = planIds(store);
  const next = session.select("Build unclear feature 64", ["bmad"]);
  assert.deepEqual(planIds(store), [ids[0], ids[1], ...ids.slice(3), next.plan.id]);
  assert.equal(session.pending(), true);
});

test("at 64 plans with nothing finished, selecting fails closed without dropping a plan", (t) => {
  const { store, session } = fixture(t);
  for (let i = 0; i < 64; i++) approvedPlan(session, `Build unclear feature ${i}`);
  markPending(store, () => true);
  const before = ledgerBytes(store);
  assert.throws(() => session.select("Build unclear feature 64", ["bmad"]), /capacity/);
  assert.deepEqual(ledgerBytes(store), before);
  assert.equal(session.pending(), false, "the approved active plan keeps its authority");
});

test("at 1 MiB the oldest finished plans are evicted until the ledger fits, skipping pending ones", (t) => {
  const { store, session } = fixture(t);
  const seen = [];
  let evicted = false;
  for (let i = 0; i < 20 && !evicted; i++) {
    seen.push(approvedPlan(session, bigTask(i), sized(i, 15)).plan.id);
    if (i === 1) markPending(store, (index) => index === 0);
    const ids = planIds(store);
    assert.ok(ledgerBytes(store).length <= MAX_STATE);
    if ((evicted = ids.length < seen.length)) assert.deepEqual(ids, [seen[0], ...seen.slice(seen.length - ids.length + 1)]);
  }
  assert.ok(evicted, "the byte limit was reached");
  assert.equal(session.active().id, seen.at(-1)); assert.equal(session.pending(), false);
});

test("at 1 MiB with nothing finished, growth fails closed without dropping a plan", (t) => {
  // Growth of one large approved plan, measured on an identical scratch repository.
  const scratch = fixture(t);
  approvedPlan(scratch.session, bigTask("x"), sized("x", 15));
  const large = ledgerBytes(scratch.store).length - 1000;
  const { store, session } = fixture(t);
  for (let i = 0; !fs.existsSync(store.file) || ledgerBytes(store).length + large <= MAX_STATE; i++) approvedPlan(session, `Build unclear feature ${i} `.padEnd(10000, "m"), sized(i, 10));
  const ids = planIds(store);
  const request = session.select(bigTask("x"), ["bmad"]);
  markPending(store, () => true);
  assert.throws(() => approve(session, draft(session, request, { output: sized("x", 15) })), /capacity/);
  assert.deepEqual(planIds(store), [...ids, request.plan.id]);
  assert.ok(ledgerBytes(store).length <= MAX_STATE);
  assert.equal(session.pending(), true);
});
