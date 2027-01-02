import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { EVAL_APPROVALS, KINDS, MANAGED_KEYS, createContext, desiredKeys, ourPatterns, resolveEvalApproval, runOmp, watchdogEntry } from "./context.mjs";
import { originUrl, tryGit } from "./git.mjs";
import { INSTALLER, createLauncher, launcherMatches, shellWord, snCommand } from "./launcher.mjs";
import { backupPath, isStaleLink, saveManifest, staleLinkSpec, symlinkSpec } from "./manifest.mjs";
import {
  BEGIN, DEFAULT_NAME, WATCHDOG_BODY, addWatchdog, agentsBody, displayName, normalizeName, checkBlock, checkMapPath, checkPatterns, checkWatchdog, equal, getValue, insertPatterns,
  detachOwnedPatterns, parseYaml, patternList, patternsEqual, restoreValue, setValue, stringifyYaml, upgradeWatchdog, upsertBlock,
} from "./merge.mjs";
import { LEVELS, cheapestReasoning, formatRole, isLocalModel, loadModels, parseRole, pickThinking, roleFromFlag, strongest, unsupportedThinking } from "./models.mjs";
import { askName, choose, ttyPrompter, yesNo, yesNoChange } from "./prompts.mjs";
import { backupRel, openManifest, rollback, timestamp } from "./transaction.mjs";
import {
  KEPT, bold, bullet, changedSetting, dim, fail, modelName, noteLine, ok, sep, settingNote, settingValue, setupRows, table, tilde, warn,
} from "./ui.mjs";
import { SnError, isDirectory, lstat, missingDirs, readLink, readRegularFile, rmdirIfEmpty, sha256, writeIfUnchanged } from "./util.mjs";
import { smokeTest, verify } from "./verify.mjs";

const APPROVALS = ["write", "always-ask", "yolo"];
const YAML_KINDS = new Set(["config", "watchdogYml"]);
const UNOWNED_MIGRATION_KEYS = new Set(["tools.approval.eval", "task.agentModelOverrides.nemo-performance"]);

async function preflightTools(ctx) {
  const res = await runOmp(ctx, ["--version"]);
  if (!res.ok) throw new SnError("omp is not on PATH; install Oh My Pi 18.3.0 or newer");
  const v = /(\d+)\.(\d+)\.(\d+)/.exec(res.stdout)?.slice(1).map(Number);
  if (!v || v[0] < 18 || (v[0] === 18 && v[1] < 3)) throw new SnError(`omp ${res.stdout.trim()} is too old; need 18.3.0 or newer`);
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
  } catch {
    throw new SnError("git is not on PATH");
  }
  if (Number(process.versions.node.split(".")[0]) < 20) throw new SnError("node 20 or newer is required");
}

function installedGit() {
  const name = process.platform === "win32" ? "git.exe" : "git";
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    try {
      const candidate = fs.realpathSync(path.join(dir, name));
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // A nonexistent or unusable PATH entry cannot be the Git preflight just checked.
    }
  }
  throw new SnError("could not resolve the installed git executable");
}

function inspect(ctx, manifest) {
  const problems = [];
  const texts = {};
  const docs = {};
  if (ctx.configProblem) problems.push(ctx.configProblem);
  if (lstat(ctx.snHome) && !isDirectory(ctx.snHome)) problems.push(`${ctx.snHome} exists and is not a directory`);
  const state = lstat(ctx.state);
  if (state && !manifest) problems.push(`${ctx.state} exists but holds no SUPER-NEMO manifest; move it away first`);
  if (state && !state.isDirectory()) problems.push(`${ctx.state} is not a directory`);
  const backups = lstat(ctx.backupsDir);
  if (backups && !backups.isDirectory()) problems.push(`${ctx.backupsDir} is a symlink or not a directory`);
  if (lstat(ctx.agentDir) && !isDirectory(ctx.agentDir)) problems.push(`${ctx.agentDir} is not a directory`);
  for (const dir of ["skills", "agents", "extensions"].map((d) => path.join(ctx.agentDir, d))) {
    const st = lstat(dir);
    if (st && !st.isDirectory()) problems.push(`${dir} is a symlink or not a directory; refusing to write through it`);
  }
  for (const dir of [path.dirname(ctx.binDir), ctx.binDir]) {
    const st = lstat(dir);
    if (st && !st.isDirectory()) problems.push(`${dir} is a symlink or not a directory; refusing to install the sn launcher through it`);
  }
  const dirs = [...new Set([
    ...["skills", "agents", ...(ctx.symlinks.some((s) => s.path === path.join(ctx.agentDir, "extensions", "super-nemo.js")) ? ["extensions"] : [])]
      .flatMap((d) => missingDirs(path.join(ctx.agentDir, d))),
    ...missingDirs(ctx.binDir),
  ])];
  for (const d of dirs) if (!ctx.allowedDirs.includes(d)) problems.push(`${path.dirname(d)} does not exist`);
  const symlinks = [];
  let foreign = false;
  for (const spec of ctx.symlinks) {
    const st = lstat(spec.path);
    const link = readLink(spec.path);
    if (!st) symlinks.push(spec);
    else if (link !== spec.target) {
      foreign = true;
      problems.push(`${spec.path} already exists${link !== null ? ` (symlink to ${link})` : ""} and is not ours`);
    } else if (spec.path === ctx.launcher && (!manifest?.symlinks.includes(spec.path) || !launcherMatches(ctx, manifest.launcherIdentity))) {
      problems.push(`${spec.path} already exists (symlink to ${link}), was not created by this install and is not ours; remove it: rm ${shellWord(spec.path)}`);
    }
  }
  if (foreign) {
    problems.push("leftovers from a manual install, or links into another checkout of this repo, count as conflicts: move them away (or run uninstall from that checkout)");
  }
  const entry = watchdogEntry(ctx);
  for (const kind of KINDS) {
    const file = ctx.files[kind];
    try {
      texts[kind] = readRegularFile(file);
      if (YAML_KINDS.has(kind)) docs[kind] = parseYaml(texts[kind], file);
      else checkBlock(texts[kind] ?? "", file);
    } catch (err) {
      if (!(err instanceof SnError)) throw err;
      problems.push(err.message);
    }
  }
  if (docs.config) {
    try {
      for (const key of MANAGED_KEYS) checkMapPath(docs.config, key, ctx.files.config);
      checkPatterns(docs.config, ctx.files.config);
    } catch (err) {
      problems.push(err.message);
    }
  }
  if (docs.watchdogYml) {
    try {
      checkWatchdog(docs.watchdogYml, entry, ctx.files.watchdogYml);
    } catch (err) {
      problems.push(err.message);
    }
  }
  const staleLinks = [];
  const keptLinks = [];
  const notes = [];
  for (const p of manifest?.symlinks ?? []) {
    if (typeof p !== "string" || symlinkSpec(ctx, p) || !lstat(p)) continue;
    const spec = staleLinkSpec(ctx, p);
    if (!spec) notes.push(`left ${p}: not a path this installer manages`);
    else if (isStaleLink(ctx, p)) staleLinks.push(spec);
    else {
      keptLinks.push(p);
      notes.push(`left ${p}: no longer shipped and not a link into ${ctx.repo} that SUPER-NEMO can prove it owns`);
    }
  }
  return { problems, texts, docs, symlinks, dirs, staleLinks, keptLinks, notes };
}

function currentRole(models, doc, key) {
  const v = getValue(doc, key);
  return !v.absent && parseRole(models, v.value) ? v.value : null;
}

function withThinking(models, role, preferred) {
  const model = parseRole(models, role).model;
  return formatRole(model, pickThinking(model, preferred));
}

export function computeDefaults(models, doc, manifest, flags) {
  if (!models.length) throw new SnError("omp models --json lists no models; log in to a provider in omp first");
  const flag = (name, thinking) => roleFromFlag(models, flags[name], `--${name}`, thinking);
  const remote = models.filter((m) => !isLocalModel(m));
  const top = strongest(remote);
  const savedImpl = currentRole(models, doc, "modelRoles.default");
  if (!top && !flags.impl && !savedImpl) {
    throw new SnError("Only local models are available. Log in to a remote provider in omp, or explicitly choose a local model with --impl <selector> (see omp models).", 2);
  }
  const impl = flags.impl ? flag("impl", "high") : savedImpl ?? formatRole(top, pickThinking(top, "high"));
  const implModel = parseRole(models, impl).model;
  let fast = currentRole(models, doc, "modelRoles.nemo-fast");
  if (flags.fast === "none") fast = null;
  else if (flags.fast) fast = flag("fast", "low");
  else if (!fast && !manifest && top && isLocalModel(implModel)) {
    const cheap = cheapestReasoning(remote, top.provider);
    fast = formatRole(cheap, pickThinking(cheap, "low"));
  }
  const advisorOff = getValue(doc, "task.agentAdvisor.nemo-implementer").value === "off";
  const advisorBase = top && isLocalModel(implModel) ? formatRole(top, pickThinking(top, "medium")) : withThinking(models, impl, "medium");
  let advisor = advisorOff ? null : currentRole(models, doc, "modelRoles.advisor") ?? advisorBase;
  if (flags.advisor === "off") advisor = null;
  else if (flags.advisor) advisor = flag("advisor", "medium");
  if (flags["advisor-critical"] && !advisor) throw new SnError("--advisor-critical cannot be combined with the advisor turned off", 2);
  const advisorSuggestion = advisor ?? advisorBase;
  let advisorCritical = flags["advisor-critical"] ? flag("advisor-critical", "high") : currentRole(models, doc, "modelRoles.advisor-critical");
  advisorCritical ??= withThinking(models, advisorSuggestion, "high");
  const other = strongest(remote.filter((m) => m.provider !== implModel.provider));
  const review = flags.review ? flag("review", "high") : currentRole(models, doc, "modelRoles.nemo-review")
    ?? (other ? formatRole(other, pickThinking(other, "high")) : top ? formatRole(top, pickThinking(top, "high")) : withThinking(models, impl, "high"));
  let finalReview = currentRole(models, doc, "modelRoles.nemo-final-review");
  if (flags["final-review"] === "none") finalReview = null;
  else if (flags["final-review"]) finalReview = flag("final-review", "high");
  if (flags.approval && !APPROVALS.includes(flags.approval)) {
    throw new SnError(`--approval must be one of ${APPROVALS.join(", ")}`, 2);
  }
  const configuredApproval = getValue(doc, "tools.approvalMode").value;
  const approval = flags.approval ?? manifest?.choices?.approval
    ?? (APPROVALS.includes(configuredApproval) ? configuredApproval : "yolo");
  const evalApproval = resolveEvalApproval(manifest, flags["eval-approval"]);
  const name = flags.name === undefined ? normalizeName(manifest?.choices?.name) ?? DEFAULT_NAME : normalizeName(flags.name);
  if (!name) throw new SnError("--name must be a word of lowercase letters, digits and dashes (up to 30), like jake for super-jake", 2);
  return { name, impl, fast, advisor, advisorCritical: advisor ? advisorCritical : null, review, finalReview, approval, evalApproval, installed: Boolean(manifest) };
}

const choicesOf = (d) => ({ name: d.name, impl: d.impl, fast: d.fast, advisor: d.advisor, advisorCritical: d.advisorCritical, review: d.review, finalReview: d.finalReview, approval: d.approval, evalApproval: d.evalApproval });

export const setupTable = (header, choices) => `${bold(header)}\n${table(setupRows(choices))}`;

async function pickModel(p, models, title, role, preferredThinking, { first, mark, cheapest } = {}) {
  const current = role ? parseRole(models, role) : null;
  const offset = first ? 1 : 0;
  const def = current ? offset + models.indexOf(current.model) : 0;
  const labels = [...(first ? [first] : []), ...models.map((m) => `${modelName(m.selector)}${dim(`${sep()}${m.provider}`)}`)].map((label, i) => {
    if (i === def) return `${label}  (${mark})`;
    return cheapest && models[i - offset] === cheapest ? `${label}  ${dim("(cheapest)")}` : label;
  });
  const i = await choose(p, title, labels, def);
  if (first && i === 0) return null;
  const model = models[i - offset];
  if (!model.thinking) return model.selector;
  const keep = model === current?.model && current.thinking;
  const want = keep ? current.thinking : pickThinking(model, preferredThinking);
  const t = model.thinking.indexOf(want);
  const levels = model.thinking.map((level, j) => (j === t ? `${level}  (${keep ? mark : "suggested"})` : level));
  return formatRole(model, model.thinking[await choose(p, `Thinking for ${modelName(model.selector)}`, levels, t)]);
}

async function changeSetup(p, models, s, mark, fresh) {
  const impl = await pickModel(p, models, bold("Main model") + dim(" (writes the code; also your everyday OMP model)"), s.impl, "high", { mark });
  const remote = models.filter((m) => !isLocalModel(m));
  const implModel = parseRole(models, impl).model;
  const bestRemote = strongest(remote);
  const cheapest = cheapestReasoning(remote, isLocalModel(implModel) ? bestRemote?.provider : implModel.provider);
  const changedToLocal = Boolean(fresh && bestRemote && isLocalModel(implModel) && impl !== s.impl && !s.fast);
  const suggestedFast = changedToLocal ? formatRole(cheapest, pickThinking(cheapest, "low")) : s.fast;
  const fast = await pickModel(p, models, bold("Cheap model") + dim(" (used for quick searches)"), suggestedFast, "low",
    { first: "same as main", mark: changedToLocal ? "suggested" : mark, cheapest });
  const advisor = await pickModel(p, models, bold("Advisor") + dim(" (watches the coder on critical work)"), s.advisor, "medium", { first: "off", mark });
  let advisorCritical = null;
  if (advisor) {
    const same = s.advisor && s.advisorCritical && parseRole(models, s.advisor).model === parseRole(models, advisor).model;
    const suggested = same ? s.advisorCritical : bestRemote && isLocalModel(parseRole(models, advisor).model)
      ? formatRole(bestRemote, pickThinking(bestRemote, "high")) : withThinking(models, advisor, "high");
    advisorCritical = await pickModel(p, models, bold("Advisor for critical work"), suggested, "high", { mark: same ? mark : "suggested" });
  }
  const review = await pickModel(p, models, bold("Reviewers") + dim(" (a different provider than the main model reviews better)"), s.review, "high", { mark });
  const finalReview = await pickModel(p, models, bold("Final reviewer") + dim(" (last independent check; another vendor catches different mistakes)"), s.finalReview, "high",
    { first: "same as reviewers", mark });
  const yolo = await yesNo(p, "Auto-approve every command? (yes = runs commands that change things without asking)", s.approval === "yolo");
  const approval = yolo ? "yolo" : s.approval === "always-ask" ? "always-ask" : "write";
  return { name: s.name, impl, fast, advisor, advisorCritical, review, finalReview, approval, evalApproval: s.evalApproval };
}

export async function askChoices(p, models, d) {
  let choices = { ...choicesOf(d), name: await askName(p, d.name) };
  let header = d.installed ? "Current setup" : "Suggested setup";
  let mark = d.installed ? "current" : "suggested";
  let question = "Use this setup? [Y/n/c=change] ";
  for (;;) {
    p.say(`${setupTable(header, choices)}\n`);
    const answer = await yesNoChange(p, question);
    if (answer === "y") {
      if (!d.evalApprovalExplicit) {
        choices.evalApproval = await yesNo(p, "Run eval code without asking for confirmation? (eval can access your files and processes)", choices.evalApproval === "allow") ? "allow" : "prompt";
      }
      p.say(`${setupTable("Your setup", choices)}\n`);
      return choices;
    }
    if (answer === "n") return null;
    choices = await changeSetup(p, models, choices, mark, !d.installed);
    p.say("");
    header = "Your setup";
    mark = "your choice";
    question = "Use this setup? [Y/n/c] ";
  }
}

function findDrift(doc, manifest, desired, retired) {
  const prev = manifest?.config?.keys ?? {};
  const drift = Object.entries(prev).flatMap(([key, e]) => {
    const cur = getValue(doc, key);
    if (equal(cur, { value: e.ours })) return [];
    const next = key in desired ? { value: desired[key] } : e.prior;
    return equal(cur, next) && !retired?.has(key) ? [] : [{ key, cur, ours: e.ours, next }];
  });
  for (const key of manifest?.config?.kept ?? []) {
    if (Object.hasOwn(prev, key) || !(key in desired)) continue;
    drift.push({ key, cur: getValue(doc, key), next: { value: desired[key] }, unowned: UNOWNED_MIGRATION_KEYS.has(key) });
  }
  for (const key of UNOWNED_MIGRATION_KEYS) {
    if (manifest && !Object.hasOwn(prev, key) && !manifest.config.kept?.includes(key) && key in desired) {
      const cur = getValue(doc, key);
      if (!cur.absent) {
        drift.push({ key, cur, next: { value: desired[key] }, unowned: true });
      }
    }
  }
  return drift;
}

const show = (v) => (v.absent ? "(absent)" : JSON.stringify(v.value));

export function buildPlan(ctx, inspected, manifest, choices, keep) {
  const { texts, docs } = inspected;
  const lines = [];
  const changedKeys = [];
  const kept = [];
  const doc = docs.config;
  const desired = desiredKeys(choices);
  const prevKeys = manifest?.config?.keys ?? {};
  const createdMaps = [...(manifest?.config?.createdMaps ?? [])];
  const keys = {};
  const expect = {};
  let mutated = false;
  for (const key of keep) {
    const cur = getValue(doc, key);
    lines.push(`  keep ${key} = ${show(cur)} (${prevKeys[key] ? "changed by you" : "left unmanaged"})`);
    kept.push(prevKeys[key] ? changedSetting(key, cur, ctx.files.config, KEPT)
      : settingNote(key, ctx.files.config, `is ${settingValue(key, cur)}; kept it unmanaged`));
  }
  for (const [key, ours] of Object.entries(desired)) {
    const prev = prevKeys[key];
    // Keeping a user value relinquishes ownership, rather than rebasing ours.
    if (keep.has(key)) continue;
    const cur = getValue(doc, key);
    keys[key] = { prior: prev ? prev.prior : cur, ours };
    expect[key] = ours;
    if (!equal(cur, { value: ours })) {
      setValue(doc, key, ours, createdMaps);
      mutated = true;
      lines.push(`  set ${key}: ${show(cur)} -> ${JSON.stringify(ours)}`);
      changedKeys.push(key);
    }
  }
  for (const [key, prev] of Object.entries(prevKeys)) {
    if (key in desired || keep.has(key)) continue;
    const cur = getValue(doc, key);
    if (!equal(cur, prev.prior)) {
      restoreValue(doc, key, prev.prior, createdMaps);
      mutated = true;
      lines.push(`  restore ${key}: ${show(cur)} -> ${show(prev.prior)}`);
      changedKeys.push(key);
    }
  }
  const prevPatterns = manifest?.config?.patterns ?? null;
  const unchanged = prevPatterns?.before && prevPatterns.after && patternsEqual(doc, prevPatterns.after);
  const baseline = unchanged ? { before: prevPatterns.before, owned: prevPatterns.inserted, notes: [] } : { owned: [], ...detachOwnedPatterns(doc, prevPatterns?.inserted ?? []) };
  if (baseline.changed) mutated = true;
  const added = insertPatterns(doc, ourPatterns(ctx), createdMaps);
  const patterns = {
    inserted: [...baseline.owned, ...added.inserted],
    createdKey: baseline.before.absent === true,
    before: baseline.before,
    after: patternList(doc),
  };
  if (added.inserted.length) lines.push(`  bash.patterns: insert ${added.inserted.length} entries (deny rules first, allow rules last)`);
  const next = { config: mutated || added.inserted.length ? stringifyYaml(doc) : texts.config ?? "" };

  const blocks = {};
  for (const [kind, body] of [["agents", agentsBody(choices.name)], ["watchdogMd", WATCHDOG_BODY]]) {
    const r = upsertBlock(texts[kind] ?? "", body, ctx.files[kind]);
    blocks[kind] = manifest?.blocks?.[kind] ?? { sep: r.sep, prior: r.prior };
    next[kind] = r.text;
  }
  const entry = watchdogEntry(ctx);
  const wdoc = docs.watchdogYml;
  let watchdogYml = manifest?.watchdogYml ?? { claimed: false, createdKey: false };
  next.watchdogYml = texts.watchdogYml ?? "";
  const version = checkWatchdog(wdoc, entry, ctx.files.watchdogYml);
  if (!version) {
    const r = addWatchdog(wdoc, entry);
    watchdogYml = { claimed: true, createdKey: watchdogYml.createdKey || r.createdKey };
    next.watchdogYml = stringifyYaml(wdoc);
  } else if (version === "previous") {
    watchdogYml = { ...watchdogYml, upgraded: true };
    next.watchdogYml = upgradeWatchdog(texts.watchdogYml, wdoc, entry);
  }

  const files = KINDS.filter((k) => next[k] !== (texts[k] ?? "")).map((kind) => ({
    kind, path: ctx.files[kind], before: texts[kind], after: next[kind],
  }));
  const now = new Date().toISOString();
  const createdDirs = [...new Set([...(manifest?.createdDirs ?? []), ...inspected.dirs])];
  const nextManifest = {
    tool: "super-nemo",
    version: 1,
    status: "installed",
    repo: ctx.repo,
    agentDir: ctx.agentDir,
    snHome: ctx.snHome,
    installedAt: manifest?.installedAt ?? now,
    installedCommit: tryGit(ctx.repo, ["rev-parse", "HEAD"]),
    gitPath: installedGit(),
    launcherIdentity: manifest?.launcherIdentity ?? null,
    updatedAt: now,
    createdHome: manifest ? manifest.createdHome : !lstat(ctx.snHome) || (ctx.bootstrap.createdHome && ctx.repo === ctx.cloneDir),
    clone: manifest ? manifest.clone : bootstrapClone(ctx),
    choices,
    createdDirs,
    symlinks: [...ctx.symlinks.map((s) => s.path), ...inspected.keptLinks],
    files: { ...(manifest?.files ?? {}) },
    config: { keys, kept: [...keep], createdMaps, patterns },
    blocks,
    watchdogYml,
  };
  // A full-file uninstall restore must not undo a kept value, even if the
  // user later makes the file match an older installed snapshot again.
  if (keep.size && nextManifest.files.config) {
    nextManifest.files.config = { ...nextManifest.files.config, backup: null, backupHash: null };
  }
  // Manifests from before the name choice existed mean the default name.
  const choicesChanged = !equal(manifest?.choices && { name: DEFAULT_NAME, ...manifest.choices }, choices);
  return {
    ts: timestamp(),
    dirs: inspected.dirs,
    symlinks: inspected.symlinks,
    staleLinks: inspected.staleLinks,
    files,
    configLines: lines,
    changedKeys,
    patternsAdded: added.inserted,
    fresh: !manifest,
    notes: [...inspected.notes, ...baseline.notes, ...kept],
    expect,
    manifest: nextManifest,
    empty: !files.length && !inspected.symlinks.length && !inspected.dirs.length && !inspected.staleLinks.length && !choicesChanged
      && !manifest?.ignored?.length && manifest?.repo === ctx.repo && equal(prevKeys, keys) && equal(manifest?.config?.kept ?? [], nextManifest.config.kept)
      && equal(prevPatterns, patterns) && equal(manifest.symlinks, nextManifest.symlinks)
      && manifest.installedCommit === nextManifest.installedCommit && manifest.gitPath === nextManifest.gitPath,
  };
}

function bootstrapClone(ctx) {
  if (!ctx.bootstrap.clone || ctx.repo !== ctx.cloneDir) return null;
  const origin = originUrl(ctx.repo);
  return origin ? { path: ctx.repo, createdByBootstrap: true, origin } : null;
}

export function describePlan(ctx, plan) {
  const out = [`Agent dir:       ${ctx.agentDir}`, `SUPER-NEMO home: ${ctx.snHome}`, `Repo:            ${ctx.repo}`];
  const c = plan.manifest.choices;
  out.push(`Name:            ${displayName(c.name)}`, "Roles:", `  default           ${c.impl}`, `  nemo-fast         ${c.fast ?? "(not used; scout/sonic use @default)"}`,
    `  advisor           ${c.advisor ?? "off"}`, `  advisor-critical  ${c.advisorCritical ?? "off"}`,
    `  nemo-review       ${c.review}`, `  nemo-final-review ${c.finalReview ?? "(not used; final review uses @nemo-review)"}`, `  tools.approvalMode ${c.approval}`);
  if (plan.empty) return out.join("\n");
  for (const d of plan.dirs) out.push(`mkdir ${d}`);
  for (const s of plan.staleLinks) out.push(`unlink ${s.path} (no longer shipped)`);
  for (const s of plan.symlinks) out.push(`link ${s.path} -> ${s.target}`);
  for (const f of plan.files) {
    out.push(`${f.before === null ? "create" : "update"} ${f.path}${f.before !== null ? ` (backup in ${ctx.backupsDir}/${plan.ts}/)` : ""}`);
    if (f.kind === "config") out.push(...plan.configLines);
  }
  out.push(`write ${ctx.manifestPath}`);
  return out.join("\n");
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function linkCount(ctx, links) {
  const n = (dir) => links.filter((s) => path.dirname(s.path) === path.join(ctx.agentDir, dir)).length;
  return [[n("agents"), "agent"], [n("skills"), "skill"], [n("extensions"), "extension"]].filter(([k]) => k).map(([k, w]) => plural(k, w)).join(" and ");
}

const CONFIG_GROUPS = [
  ["model roles", (k) => /^(modelRoles|task\.agentModelOverrides|task\.agentAdvisor)\./.test(k)],
  ["tool approval", (k) => k.startsWith("tools.")],
  ["task settings", (k) => k.startsWith("task.") || k.startsWith("advisor.")],
];

function configParts(plan) {
  const group = (k) => CONFIG_GROUPS.find(([, test]) => test(k))?.[0] ?? "other settings";
  const groups = new Set(plan.changedKeys.map(group));
  const deny = plan.patternsAdded.filter((e) => e.approval === "deny").length;
  const allow = plan.patternsAdded.length - deny;
  return [
    ...(groups.has("model roles") ? ["model roles"] : []),
    ...(deny ? [plural(deny, "blocked command")] : []),
    ...(allow ? [plural(allow, "allowed git command")] : []),
    ...[...groups].filter((g) => g !== "model roles"),
  ];
}

function fileLines(plan) {
  const out = [];
  const guidance = [];
  for (const f of plan.files) {
    const file = tilde(f.path);
    if (f.kind === "config") {
      const parts = configParts(plan);
      out.push(`${f.before === null ? "create" : "update"} ${file}${parts.length ? `: ${parts.join(", ")}` : ""}`);
    } else if (f.kind === "agents") {
      if (f.before === null) out.push(`create ${file} with the SUPER-NEMO block`);
      else out.push(f.before.includes(BEGIN) ? `update the SUPER-NEMO block in ${file}` : `add the SUPER-NEMO block to ${file}`);
    } else guidance.push(path.basename(f.path));
  }
  if (guidance.length) out.push(`${plan.fresh ? "add" : "update"} advisor guidance (${guidance.join(" / ")})`);
  return out;
}

export function summarizePlan(ctx, plan) {
  const notes = plan.notes.map((n) => `  ${warn(n)}`);
  if (!(ctx.env.PATH ?? "").split(path.delimiter).includes(ctx.binDir)) {
    notes.push(`Add ${tilde(ctx.binDir)} to PATH to use the sn command (for this shell: export PATH="$HOME/.local/bin:$PATH")`);
  }
  if (plan.empty) return ["Nothing to change: already installed with these choices.", ...notes].join("\n");
  const items = [];
  const added = linkCount(ctx, plan.symlinks);
  if (added) items.push(`add ${added} to OMP (linked to ${tilde(ctx.repo)}, so updates are instant)`);
  if (plan.symlinks.some((s) => s.path === ctx.launcher)) items.push(`add sn command at ${tilde(ctx.launcher)}`);
  const removed = linkCount(ctx, plan.staleLinks);
  if (removed) items.push(`remove ${removed} no longer shipped`);
  items.push(...fileLines(plan));
  if (!items.length) items.push("record the installation");
  const out = ["This will", ...items.map((i) => `  ${bullet(i)}`)];
  if (plan.files.some((f) => f.before !== null)) out.push(`  Backups of changed files: ${tilde(path.join(ctx.backupsDir, plan.ts))}`);
  out.push(...notes);
  return out.join("\n");
}

function validatePersisted(ctx, plan) {
  const hashes = {};
  for (const f of plan.files) {
    const text = readRegularFile(f.path);
    if (text !== f.after) throw new SnError(`${f.path} does not contain what was written`);
    hashes[f.kind] = sha256(text);
  }
  const doc = parseYaml(readRegularFile(ctx.files.config) ?? "", ctx.files.config);
  for (const [key, value] of Object.entries(plan.expect)) {
    if (!equal(getValue(doc, key), { value })) throw new SnError(`${ctx.files.config}: ${key} did not persist`);
  }
  return hashes;
}

function fileSteps(plan) {
  const step = (files, doing, done) => ({ files, doing, done });
  const created = (files) => files.every((f) => f.before === null);
  const of = (kinds) => plan.files.filter((f) => kinds.includes(f.kind));
  const config = of(["config"]);
  const agents = of(["agents"]);
  const guidance = of(["watchdogMd", "watchdogYml"]);
  return [
    created(config) ? step(config, "Creating OMP config", "Created OMP config") : step(config, "Updating OMP config", "Updated OMP config"),
    created(agents) ? step(agents, "Creating AGENTS.md", "Created AGENTS.md") : step(agents, "Updating AGENTS.md", "Updated AGENTS.md"),
    plan.fresh ? step(guidance, "Adding advisor guidance", "Added advisor guidance") : step(guidance, "Updating advisor guidance", "Updated advisor guidance"),
  ].filter((g) => g.files.length);
}

function apply(ctx, plan, prev, log) {
  const createdHome = !lstat(ctx.snHome);
  const createdState = !lstat(ctx.state);
  const txnDir = path.join(ctx.backupsDir, plan.ts);
  const txnFiles = plan.files.map((f) => ({
    kind: f.kind,
    path: f.path,
    existed: f.before !== null,
    backup: f.before === null ? null : backupRel(plan.ts, f.path),
    backupHash: null,
    afterHash: sha256(f.after),
  }));
  const pending = {
    ...plan.manifest,
    status: "pending",
    txn: {
      backupDir: path.posix.join("backups", plan.ts),
      files: txnFiles,
      symlinks: plan.symlinks.map((s) => ({ path: s.path })),
      removedLinks: plan.staleLinks.map((s) => ({ path: s.path })),
      dirs: plan.dirs,
      previous: prev ?? null,
    },
  };
  const copied = [];
  try {
    fs.mkdirSync(ctx.snHome, { recursive: true });
    if (createdState) fs.mkdirSync(ctx.state, { mode: 0o700 });
    if (!lstat(ctx.backupsDir)) fs.mkdirSync(ctx.backupsDir, { mode: 0o700 });
    fs.mkdirSync(txnDir, { recursive: true, mode: 0o700 });
    for (const f of txnFiles.filter((x) => x.backup)) {
      const dest = path.join(ctx.state, f.backup);
      const data = fs.readFileSync(f.path);
      fs.writeFileSync(dest, data, { mode: 0o600, flag: "wx" });
      copied.push(dest);
      f.backupHash = sha256(data);
    }
    saveManifest(ctx, pending);
  } catch (err) {
    for (const p of copied) fs.rmSync(p, { force: true });
    for (const d of [txnDir, ctx.backupsDir, createdState && ctx.state, createdHome && ctx.snHome]) if (d) rmdirIfEmpty(d);
    throw new SnError(`could not prepare backups, nothing was changed: ${err.message}`);
  }
  let final;
  let step = "Linking agents, skills and extensions";
  try {
    for (const s of plan.staleLinks) if (isStaleLink(ctx, s.path)) fs.unlinkSync(s.path);
    for (const d of plan.dirs.filter((p) => p !== ctx.binDir && p !== path.dirname(ctx.binDir))) fs.mkdirSync(d);
    for (const s of plan.symlinks.filter((spec) => spec.path !== ctx.launcher)) fs.symlinkSync(s.target, s.path);
    if (plan.symlinks.some((spec) => spec.path === ctx.launcher)) {
      try {
        pending.launcherIdentity = createLauncher(ctx);
      } catch (error) {
        if (error.code === "LAUNCHER_CONFLICT") {
          // Publication never happened. Roll back the other links, but not the
          // command a concurrent user created after preflight.
          pending.txn.symlinks = pending.txn.symlinks.filter((s) => s.path !== ctx.launcher);
          saveManifest(ctx, pending);
        }
        throw error;
      }
      plan.manifest.launcherIdentity = pending.launcherIdentity;
      saveManifest(ctx, pending);
    }
    if (plan.symlinks.length || plan.staleLinks.length) log(ok("Linked agents, skills and extensions"));
    for (const group of fileSteps(plan)) {
      step = group.doing;
      for (const f of group.files) writeIfUnchanged(f.path, f.before, f.after);
      log(ok(group.done));
    }
    step = "Saving the installation record";
    const hashes = validatePersisted(ctx, plan);
    final = { ...plan.manifest };
    for (const f of txnFiles) {
      const old = prev?.files?.[f.kind];
      const oldHash = f.existed ? sha256(plan.files.find((x) => x.kind === f.kind).before) : null;
      const reuse = old?.backup && old.postHash === oldHash && old.path === f.path
        && !(f.kind === "config" && plan.manifest.config.kept.length);
      const backup = old ? (reuse ? { backup: old.backup, backupHash: old.backupHash } : { backup: null, backupHash: null })
        : { backup: f.backup, backupHash: f.backupHash };
      final.files[f.kind] = { path: f.path, created: old ? old.created : !f.existed, ...backup, postHash: hashes[f.kind] };
    }
    saveManifest(ctx, final);
  } catch (err) {
    log(fail(`${step}: ${err.message}`));
    log("Rolling back.");
    try {
      rollback(ctx, pending, (m, s) => log(noteLine(m, s)));
    } catch (rollbackErr) {
      throw new SnError(`install failed (${err.message}) and the automatic rollback did not finish: ${rollbackErr.message}`);
    }
    throw new SnError(`install failed and was rolled back: ${err.message}`);
  }
  const keep = new Set(Object.values(final.files).map((f) => f.backup).filter(Boolean));
  const stale = [...txnFiles.map((f) => f.backup), ...Object.values(prev?.files ?? {}).map((f) => f.backup)];
  for (const rel of stale) {
    const abs = rel && !keep.has(rel) ? backupPath(ctx, rel) : null;
    if (abs) {
      fs.unlinkSync(abs);
      rmdirIfEmpty(path.dirname(abs));
    }
  }
  rmdirIfEmpty(txnDir);
}

function reuseFlags(choices, opts) {
  const c = choices && typeof choices === "object" ? choices : {};
  const flags = { ...opts };
  const take = (flag, key, none) => {
    if (flags[flag] !== undefined || !Object.hasOwn(c, key)) return;
    if (c[key] === null && none) flags[flag] = none;
    else if (typeof c[key] === "string") flags[flag] = c[key];
  };
  take("name", "name");
  take("impl", "impl");
  take("fast", "fast", "none");
  take("advisor", "advisor", "off");
  if (flags.advisor !== "off") take("advisor-critical", "advisorCritical");
  take("review", "review");
  take("final-review", "finalReview", "none");
  take("approval", "approval");
  return flags;
}

const ROLE_FLAGS = [
  ["impl", "modelRoles.default", "impl"], ["fast", "modelRoles.nemo-fast", "fast"], ["advisor", "modelRoles.advisor", "advisor"],
  ["advisor-critical", "modelRoles.advisor-critical", "advisorCritical"], ["review", "modelRoles.nemo-review", "review"],
  ["final-review", "modelRoles.nemo-final-review", "finalReview"],
];

// Recorded models are reused exactly as recorded, without the thinking level a flag would add. One that
// OMP no longer offers gives way to the one now in config.yml. That setting was still changed by hand,
// so its key is returned in `retired` and stays drift.
function recordedRoles(ctx, models, doc, manifest, flags, opts) {
  const roles = {};
  const retired = new Set();
  const missing = [];
  for (const [flag, key, choice] of ROLE_FLAGS) {
    const value = flags[flag];
    if (opts[flag] !== undefined || value === undefined || value === "none" || value === "off") continue;
    roles[choice] = value;
    if (parseRole(models, value)) continue;
    const live = currentRole(models, doc, key);
    if (live) {
      roles[choice] = flags[flag] = live;
      retired.add(key);
    } else {
      const i = value.lastIndexOf(":");
      const thinking = value.slice(i + 1);
      const listed = i > 0 && LEVELS.includes(thinking) ? models.find((m) => m.selector === value.slice(0, i)) : undefined;
      missing.push({ flag, key, value, listed, thinking });
    }
  }
  if (missing.length) {
    const changed = findDrift(doc, manifest, desiredKeys({ ...manifest.choices, evalApproval: resolveEvalApproval(manifest) })).length > 0;
    const command = snCommand(ctx, "install", { reuse: true, "no-smoke": true, "keep-settings": changed });
    throw new SnError([
      ...missing.map((m) => settingNote(m.key, ctx.files.config, m.listed ? unsupportedThinking(m.listed, m.thinking)
        : `the recorded model ${m.value} is not in OMP's model list any more`)),
      `${missing.every((m) => m.listed) ? "Pick" : "Log in to its provider again, or pick"} a model from \`omp models\` and run:`,
      `  ${command} ${missing.map((m) => `--${m.flag} <model>`).join(" ")}`,
    ].join("\n"), 2);
  }
  return { roles, retired };
}

// The read-only half of an install: finds every problem, settles changed settings and plans the writes.
// `command` is what the user ran. The caller closes the returned prompter.
async function prepare(ctx, manifest, opts, log, command) {
  const interactive = !opts.yes && !opts.reuse;
  const driftInteractive = !opts.yes && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (opts.reuse && !manifest) throw new SnError("--reuse needs an existing installation, but SUPER-NEMO is not installed", 2);
  const inspected = inspect(ctx, manifest);
  if (inspected.problems.length) {
    const problems = inspected.problems.map((p) => `  - ${p}`).join("\n");
    const again = !manifest && ctx.bootstrap.clone && ctx.repo === ctx.cloneDir ? INSTALLER
      : snCommand(ctx, command, { ...opts, "keep-keys": undefined, "replace-keys": undefined });
    throw new SnError(command === "update" ? problems : `Install aborted, nothing was written:\n${problems}\nTo try again, run: ${again}`);
  }
  const models = await loadModels(ctx);
  const doc = inspected.docs.config;
  const flags = opts.reuse ? reuseFlags(manifest.choices, opts) : opts;
  const { roles, retired } = opts.reuse && models.length ? recordedRoles(ctx, models, doc, manifest, flags, opts) : {};
  const defaults = { ...computeDefaults(models, doc, manifest, flags), ...roles };
  defaults.evalApprovalExplicit = opts["eval-approval"] !== undefined;
  if (!opts.reuse) log(`${bold("SUPER-NEMO setup")}\nFound models for: ${[...new Set(models.map((m) => m.provider))].join(", ")}\n`);
  const prompter = interactive || (driftInteractive && !opts["keep-settings"]) ? ttyPrompter() : null;
  try {
    const choices = interactive ? await askChoices(prompter, models, defaults) : choicesOf(defaults);
    if (!choices) return { prompter };
    if (!interactive && !opts.reuse) log(`${setupTable("Setup", choices)}\n`);
    const desired = desiredKeys(choices);
    const drift = findDrift(doc, manifest, desired, retired);
    const keep = new Set((manifest?.config?.kept ?? []).filter((key) => !(key in desired)));
    let answered = [];
    if (opts["keep-settings"]) {
      // A model named on the command line is a decision about its own role.
      const chosen = ROLE_FLAGS.filter(([flag, key]) => opts[flag] !== undefined && key in desired).map(([, key]) => key);
      for (const d of drift) if (!chosen.includes(d.key)) keep.add(d.key);
    } else {
      const named = (flag) => opts[flag]?.split(",") ?? [];
      const replace = named("replace-keys");
      for (const key of named("keep-keys")) if (drift.some((d) => d.key === key)) keep.add(key);
      const open = drift.filter((d) => !keep.has(d.key) && !replace.includes(d.key));
      const describe = (list) => `These settings differ from or were not managed by the recorded installation:\n${list.map((d) => `  ${warn(d.unowned
        ? settingNote(d.key, ctx.files.config, `is ${settingValue(d.key, d.cur)} and was not previously managed`)
        : changedSetting(d.key, d.cur, ctx.files.config))}`).join("\n")}`;
      const keepAll = `To keep them, run: ${snCommand(ctx, "update", { yes: true })}`;
      const unownedEval = open.some((d) => d.unowned && d.key === "tools.approval.eval");
      if (unownedEval && !driftInteractive && opts["eval-approval"] === undefined) {
        if (command === "update") {
          const adopt = snCommand(ctx, "install", { reuse: true, "no-smoke": true, "overwrite-drift": true, "eval-approval": "prompt" });
          throw new SnError(`${describe(open)}\n${keepAll}\nTo replace them all and let SUPER-NEMO manage eval approval, run instead: ${adopt} && ${snCommand(ctx, "update")}`, 3);
        }
        throw new SnError("Eval approval was not previously managed. Use --keep-settings to leave it unmanaged, or pass --eval-approval allow|prompt and --overwrite-drift to manage it noninteractively.", 3);
      }
      const decisions = open.filter((d) => !opts["overwrite-drift"]
        || (d.unowned && d.key === "tools.approval.eval" && opts["eval-approval"] === undefined));
      if (decisions.length) {
        const details = describe(decisions);
        if (!driftInteractive) {
          throw new SnError(`${details}\n${command === "update" ? `${keepAll}\nTo replace them instead, use --overwrite-drift.`
            : "Re-run with --keep-settings to preserve them, --overwrite-drift to replace them (unmanaged eval also requires --eval-approval allow|prompt), or use a terminal without --yes to choose."}`, 3);
        }
        log(details);
        if (await yesNo(prompter, "Keep all these changed settings?", true)) {
          for (const d of decisions) keep.add(d.key);
        } else {
          for (const d of decisions) {
            const suffix = retired?.has(d.key) ? "; let SUPER-NEMO manage it from now on?" : `; replace it with ${settingValue(d.key, d.next)}?`;
            const question = d.unowned
              ? settingNote(d.key, ctx.files.config, `is ${settingValue(d.key, d.cur)} and was not previously managed; let SUPER-NEMO manage it as ${settingValue(d.key, d.next)}?`)
              : changedSetting(d.key, d.cur, ctx.files.config, ` since install${suffix}`);
            if (!(await yesNo(prompter, question, false))) keep.add(d.key);
          }
        }
        answered = decisions.map((d) => d.key);
      }
    }
    return { prompter, choices, drift, keep, answered, plan: buildPlan(ctx, inspected, manifest, choices, keep) };
  } catch (err) {
    prompter?.close();
    throw err;
  }
}

// Called by `sn update` in the version it is about to install, before the checkout moves. Writes nothing.
// `args` carries the answers given here to that same version's `install --reuse`.
export async function checkUpdate({ profile, repo, opts, log = console.log }) {
  const ctx = createContext({ profile, repo });
  await preflightTools(ctx);
  const manifest = openManifest(ctx, log, true, () => {});
  const { prompter, drift, keep, answered, plan } = await prepare(ctx, manifest, { ...opts, reuse: true }, log, "update");
  prompter?.close();
  const kept = answered.filter((key) => keep.has(key));
  const replaced = answered.filter((key) => !keep.has(key));
  return {
    args: [...(kept.length ? ["--keep-keys", kept.join(",")] : []), ...(replaced.length ? ["--replace-keys", replaced.join(",")] : [])],
    changes: !plan.empty || drift.length > 0,
  };
}

export async function install(ctx, opts, log = console.log) {
  if (opts["keep-settings"] && opts["overwrite-drift"]) {
    throw new SnError("--keep-settings and --overwrite-drift cannot be combined", 2);
  }
  if (opts["eval-approval"] !== undefined && !EVAL_APPROVALS.includes(opts["eval-approval"])) {
    throw new SnError(`--eval-approval must be one of ${EVAL_APPROVALS.join(", ")}`, 2);
  }
  const interactive = !opts.yes && !opts.reuse;
  if (interactive && !(process.stdin.isTTY && process.stdout.isTTY)) {
    throw new SnError("no terminal for questions; re-run with --yes and flags (see --help)", 2);
  }
  await preflightTools(ctx);
  const manifest = openManifest(ctx, log, opts["dry-run"], (m, s) => log(noteLine(m, s)));
  const { prompter, choices, plan } = await prepare(ctx, manifest, opts, log, "install");
  try {
    if (!choices) {
      log("Nothing was changed.");
      return 1;
    }
    if (opts.verbose) log(`${describePlan(ctx, plan)}\n`);
    log(summarizePlan(ctx, plan));
    if (opts["dry-run"]) {
      log(`\nDry run: nothing was written.${opts.verbose ? "" : " Add --verbose for every file and setting."}`);
      return 0;
    }
    if (!plan.empty && interactive && !(await yesNo(prompter, "Apply?", true))) {
      log("Nothing was changed.");
      return 1;
    }
    log("");
    if (!plan.empty) {
      apply(ctx, plan, manifest, log);
      if (prompter) prompter.afterCancel = "SUPER-NEMO is installed.";
    }
    const sn = tilde(path.join(ctx.repo, "sn"));
    if (!(await verify(ctx, { label: "Checked installation" }, log))) {
      log(`Fix the problems above, then run: ${sn} verify`);
      return 1;
    }
    const smoke = interactive
      ? await yesNo(prompter, "Run a quick live test? OMP does two tiny tasks in a throwaway folder to prove the agents work (~3-4 min, uses model quota).", false)
      : !opts["no-smoke"];
    if (smoke && !smokeTest(ctx, log)) {
      log(`Try it again: ${sn} verify --smoke`);
      return 1;
    }
    const installed = `${displayName(choices.name)} is installed.`;
    if (opts.reuse) {
      log(ok(installed));
      return 0;
    }
    if (!smoke) log(`Test it later: ${sn} verify --smoke`);
    log([
      "",
      ok(installed),
      "  Next: open a NEW omp session in a repo and ask it to change some code.",
      `  Update:    ${sn} update`,
      `  Uninstall: ${sn} uninstall`,
    ].join("\n"));
    return 0;
  } finally {
    prompter?.close();
  }
}
