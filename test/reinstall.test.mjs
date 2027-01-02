import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { INSTALL, INTERNAL, seedUserContent, sandbox, snapshot, withoutKeyRefs } from "./helpers.mjs";

const setIn = (s, mutate) => {
  const doc = YAML.parseDocument(s.read("config.yml"));
  mutate(doc);
  s.write("config.yml", doc.toString());
};

test("uninstall keeps a managed key the user changed, reports it, and reverts the rest", (t) => {
  const s = sandbox(t);
  seedUserContent(s);
  assert.equal(s.sn(INSTALL).code, 0);
  setIn(s, (doc) => doc.setIn(["tools", "approvalMode"], "always-ask"));
  const res = s.sn(["uninstall"]);
  assert.equal(res.code, 0);
  assert.match(res.out, /^ {2}! Auto-approve: you changed this to off \(asks before every command\); kept it \(config\.yml: tools\.approvalMode\)$/m);
  const config = YAML.parse(s.read("config.yml"));
  assert.equal(config.tools.approvalMode, "always-ask");
  assert.equal(config.tools.approval, undefined);
  assert.deepEqual(config.modelRoles, { default: "beta/sol:medium", smol: "alpha/small" });
  assert.equal(config.task, undefined);
  assert.equal(config.advisor, undefined);
  assert.deepEqual(config.bash.patterns, [
    { match: "*rm -rf /*", approval: "deny" },
    { match: "npm test*", approval: "allow" },
  ]);
  assert.equal(config.theme.dark, "midnight");
});

test("reinstall with a drifted key: exit 3 without writing, then --overwrite-drift replaces it", (t) => {
  const s = sandbox(t);
  assert.equal(s.sn(INSTALL).code, 0);
  setIn(s, (doc) => doc.setIn(["modelRoles", "nemo-review"], "alpha/small:low"));
  const before = snapshot(s.home);
  const res = s.sn([...INSTALL, "--review", "beta/sol:medium"]);
  assert.equal(res.code, 3, res.out);
  assert.match(res.out, /^ {2}! Reviewers: you changed this to small - low \(config\.yml: modelRoles\.nemo-review\)$/m);
  assert.doesNotMatch(withoutKeyRefs(res.out), INTERNAL);
  assert.deepEqual(snapshot(s.home), before);

  const forced = s.sn([...INSTALL, "--review", "beta/sol:medium", "--overwrite-drift"]);
  assert.equal(forced.code, 0, forced.out);
  assert.equal(YAML.parse(s.read("config.yml")).modelRoles["nemo-review"], "beta/sol:medium");
});

test("status, a drift stop and uninstall name changed settings in plain words, with the key only in a trailing parenthesis", (t) => {
  const s = sandbox(t);
  assert.equal(s.sn(INSTALL).code, 0);
  setIn(s, (doc) => {
    doc.setIn(["modelRoles", "nemo-review"], "alpha/small:low");
    doc.setIn(["task", "agentModelOverrides", "scout"], "@nemo-review");
    doc.setIn(["tools", "approvalMode"], "write");
  });
  const expected = [
    /^ {2}! Reviewers: you changed this to small - low \(config\.yml: modelRoles\.nemo-review\)$/m,
    /^ {2}! Model for scout: you changed this to Reviewers model \(config\.yml: task\.agentModelOverrides\.scout\)$/m,
    /^ {2}! Auto-approve: you changed this to off \(config\.yml: tools\.approvalMode\)$/m,
  ];
  const st = s.sn(["status"]);
  assert.equal(st.code, 0, st.out);
  for (const line of expected) assert.match(st.out, line);
  assert.doesNotMatch(withoutKeyRefs(st.out), INTERNAL);

  const check = s.sn(["verify"]);
  assert.equal(check.code, 1, check.out);
  assert.match(check.out, /^x Reviewers: is small - low, expected sol - high \(config\.yml: modelRoles\.nemo-review\)$/m);
  assert.match(check.out, /^x Model for scout: is Reviewers model, expected same as main \(config\.yml: task\.agentModelOverrides\.scout\)$/m);
  assert.match(check.out, /^x Auto-approve: is off, expected on \(config\.yml: tools\.approvalMode\)$/m);

  const stop = s.sn([...INSTALL, "--review", "beta/sol:medium"]);
  assert.equal(stop.code, 3, stop.out);
  for (const line of expected) assert.match(stop.out, line);
  assert.doesNotMatch(withoutKeyRefs(stop.out), INTERNAL);

  const un = s.sn(["uninstall"]);
  assert.equal(un.code, 0, un.out);
  assert.match(un.out, /^ {2}! Reviewers: you changed this to small - low; kept it \(config\.yml: modelRoles\.nemo-review\)$/m);
  assert.match(un.out, /^ {2}! Model for scout: you changed this to Reviewers model; kept it \(config\.yml: task\.agentModelOverrides\.scout\)$/m);
  assert.doesNotMatch(withoutKeyRefs(un.out), INTERNAL);
});

test("reinstall keeps the value the user chose when their change matches the new answer", (t) => {
  const s = sandbox(t);
  assert.equal(s.sn(INSTALL).code, 0);
  setIn(s, (doc) => doc.setIn(["modelRoles", "nemo-review"], "beta/sol:low"));
  const res = s.sn([...INSTALL, "--review", "beta/sol:low"]);
  assert.equal(res.code, 0, res.out);
  assert.equal(s.manifest().config.keys["modelRoles.nemo-review"].ours, "beta/sol:low");
});

test("fast on, then off, then uninstall restores the original config", (t) => {
  const s = sandbox(t);
  seedUserContent(s);
  const original = s.read("config.yml");
  assert.equal(s.sn([...INSTALL, "--fast", "alpha/small"]).code, 0);
  assert.equal(YAML.parse(s.read("config.yml")).modelRoles["nemo-fast"], "alpha/small:low");
  assert.equal(s.sn([...INSTALL, "--fast", "none"]).code, 0);
  const config = YAML.parse(s.read("config.yml"));
  assert.equal(config.modelRoles["nemo-fast"], undefined);
  assert.equal(config.task.agentModelOverrides.scout, "@default");
  assert.equal(s.manifest().config.keys["modelRoles.nemo-fast"], undefined);
  assert.equal(s.sn(["uninstall"]).code, 0);
  assert.equal(s.read("config.yml"), original);
});

test("advisor off, then on, then uninstall removes every key we added", (t) => {
  const s = sandbox(t);
  s.write("config.yml", "theme:\n  dark: midnight\n");
  assert.equal(s.sn([...INSTALL, "--advisor", "off"]).code, 0);
  assert.equal(s.sn([...INSTALL, "--advisor", "beta/sol"]).code, 0);
  const config = YAML.parse(s.read("config.yml"));
  assert.equal(config.task.agentAdvisor, undefined);
  assert.equal(config.modelRoles.advisor, "beta/sol:medium");
  assert.equal(config.modelRoles["advisor-critical"], "beta/sol:high");
  setIn(s, (doc) => doc.setIn(["theme", "light"], "paper"));
  assert.equal(s.sn(["uninstall"]).code, 0);
  assert.deepEqual(YAML.parse(s.read("config.yml")), { theme: { dark: "midnight", light: "paper" } });
});

test("prior values come from the first install and survive later runs with other answers", (t) => {
  const s = sandbox(t);
  s.write("config.yml", "tools:\n  approvalMode: always-ask\nmodelRoles:\n  default: beta/sol:medium\n");
  const original = s.read("config.yml");
  assert.equal(s.sn([...INSTALL, "--approval", "yolo", "--impl", "alpha/big"]).code, 0);
  assert.equal(s.sn([...INSTALL, "--approval", "write", "--impl", "alpha/small:medium"]).code, 0);
  const keys = s.manifest().config.keys;
  assert.deepEqual(keys["tools.approvalMode"], { prior: { value: "always-ask" }, ours: "write" });
  assert.deepEqual(keys["modelRoles.default"], { prior: { value: "beta/sol:medium" }, ours: "alpha/small:medium" });
  setIn(s, (doc) => doc.setIn(["theme"], "dark"));
  assert.equal(s.sn(["uninstall"]).code, 0);
  assert.deepEqual(YAML.parse(s.read("config.yml")), { ...YAML.parse(original), theme: "dark" });
});

test("a pre-extension manifest upgrades, then removes only its new extension link", (t) => {
  const s = sandbox(t);
  const before = snapshot(s.home);
  assert.equal(s.sn(INSTALL).code, 0);
  const extension = path.join(s.agentDir, "extensions", "super-nemo.js");
  const old = s.manifest();
  old.symlinks = old.symlinks.filter((p) => p !== extension);
  old.createdDirs = old.createdDirs.filter((p) => p !== path.dirname(extension));
  fs.writeFileSync(s.manifestPath, JSON.stringify(old));
  fs.unlinkSync(extension);
  fs.rmdirSync(path.dirname(extension));
  const upgraded = s.sn(INSTALL);
  assert.equal(upgraded.code, 0, upgraded.out);
  assert.match(upgraded.out, /add 1 extension to OMP/);
  assert.equal(fs.readlinkSync(extension), path.join(s.manifest().repo, "extensions", "super-nemo.js"));
  assert.ok(s.manifest().createdDirs.includes(path.dirname(extension)));
  assert.equal(s.sn(["uninstall"]).code, 0);
  assert.deepEqual(snapshot(s.home), before);
});

test("an extension link into another checkout cannot be taken over or deleted", (t) => {
  const s = sandbox(t);
  assert.equal(s.sn(INSTALL).code, 0);
  const extension = path.join(s.agentDir, "extensions", "super-nemo.js");
  const other = path.join(s.home, "another-checkout", "extensions", "super-nemo.js");
  fs.unlinkSync(extension);
  fs.symlinkSync(other, extension);
  const before = snapshot(s.home);
  const install = s.sn(INSTALL);
  assert.equal(install.code, 1, install.out);
  assert.match(install.out, /extensions\/super-nemo\.js already exists \(symlink to .*another-checkout/);
  assert.deepEqual(snapshot(s.home), before);
  const un = s.sn(["uninstall"]);
  assert.equal(un.code, 0, un.out);
  assert.match(un.out, /left .*extensions\/super-nemo\.js: not a symlink into/);
  assert.equal(fs.readlinkSync(extension), other);
});

test("links into another checkout are conflicts, not ours", (t) => {
  const s = sandbox(t);
  assert.equal(s.sn(INSTALL).code, 0);
  const oldCheckout = path.join(s.home, "old-super-nemo");
  const link = path.join(s.agentDir, "skills", "super-nemo");
  fs.unlinkSync(link);
  fs.symlinkSync(path.join(oldCheckout, "skills", "super-nemo"), link);
  const before = snapshot(s.home);
  const res = s.sn(INSTALL);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /skills\/super-nemo already exists \(symlink to .*old-super-nemo/);
  assert.deepEqual(snapshot(s.home), before);
});

test("unattended install keep preserves removed keys and eval edits through reuse and uninstall", (t) => {
  const s = sandbox(t);
  assert.equal(s.sn(INSTALL).code, 0);
  setIn(s, (doc) => {
    doc.deleteIn(["modelRoles", "default"]);
    doc.setIn(["tools", "approval", "eval"], "deny");
  });
  const before = snapshot(s.home);
  const refused = s.sn(["install", "--reuse", "--no-smoke"]);
  assert.equal(refused.code, 3, refused.out);
  assert.match(refused.out, /--keep-settings/);
  assert.match(refused.out, /--overwrite-drift/);
  assert.deepEqual(snapshot(s.home), before);
  for (const args of [[...INSTALL, "--keep-settings"], ["install", "--reuse", "--keep-settings", "--no-smoke"]]) {
    const result = s.sn(args);
    assert.equal(result.code, 0, result.out);
    const config = YAML.parse(s.read("config.yml"));
    assert.equal(Object.hasOwn(config.modelRoles, "default"), false);
    assert.equal(config.tools.approval.eval, "deny");
    assert.equal(Object.hasOwn(s.manifest().config.keys, "modelRoles.default"), false);
    assert.equal(Object.hasOwn(s.manifest().config.keys, "tools.approval.eval"), false);
  }
  const removed = s.sn(["uninstall"]);
  assert.equal(removed.code, 0, removed.out);
  const config = YAML.parse(s.read("config.yml"));
  assert.equal(Object.hasOwn(config.modelRoles ?? {}, "default"), false);
  assert.equal(config.tools.approval.eval, "deny");
  assert.equal(fs.existsSync(s.manifestPath), false);
});

test("keep dry run does not record ownership changes and contradictory install flags write nothing", (t) => {
  const s = sandbox(t);
  assert.equal(s.sn(INSTALL).code, 0);
  setIn(s, (doc) => {
    doc.deleteIn(["modelRoles", "default"]);
    doc.setIn(["tools", "approval", "eval"], "deny");
  });
  const before = snapshot(s.home);
  const dry = s.sn([...INSTALL, "--keep-settings", "--dry-run"]);
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /Main model:.*kept it/);
  assert.match(dry.out, /Eval approval:.*kept it/);
  assert.deepEqual(snapshot(s.home), before);
  const contradictory = s.sn([...INSTALL, "--keep-settings", "--overwrite-drift"]);
  assert.equal(contradictory.code, 2, contradictory.out);
  assert.deepEqual(snapshot(s.home), before);
});

test("keeping legacy unowned eval deny never grants consent or ownership on unattended reuse", (t) => {
  const s = sandbox(t);
  assert.equal(s.sn(INSTALL).code, 0);
  setIn(s, (doc) => doc.setIn(["tools", "approval", "eval"], "deny"));
  const legacy = s.manifest();
  delete legacy.choices.evalApproval;
  delete legacy.config.keys["tools.approval.eval"];
  fs.writeFileSync(s.manifestPath, JSON.stringify(legacy));
  for (const args of [[...INSTALL, "--keep-settings", "--eval-approval", "allow"],
    ["install", "--reuse", "--keep-settings", "--no-smoke"]]) {
    const kept = s.sn(args);
    assert.equal(kept.code, 0, kept.out);
    assert.equal(YAML.parse(s.read("config.yml")).tools.approval.eval, "deny");
    assert.equal(Object.hasOwn(s.manifest().config.keys, "tools.approval.eval"), false);
  }
  const before = snapshot(s.home);
  const refused = s.sn(["install", "--reuse", "--overwrite-drift", "--no-smoke"]);
  assert.equal(refused.code, 3, refused.out);
  assert.deepEqual(snapshot(s.home), before);
  const removed = s.sn(["uninstall"]);
  assert.equal(removed.code, 0, removed.out);
  assert.equal(YAML.parse(s.read("config.yml")).tools.approval.eval, "deny");
});

test("uninstall never restores an old whole-file backup over settings kept on reinstall", (t) => {
  const s = sandbox(t);
  s.write("config.yml", [
    "# existing user configuration",
    "theme: midnight",
    "modelRoles:",
    "  default: beta/sol:medium",
    "tools:",
    "  approval:",
    "    eval: prompt",
    "",
  ].join("\n"));
  assert.equal(s.sn(INSTALL).code, 0);
  assert.ok(s.manifest().files.config.backup, "fixture must have a previous-file backup");
  setIn(s, (doc) => {
    doc.deleteIn(["modelRoles", "default"]);
    doc.setIn(["tools", "approval", "eval"], "deny");
  });
  const kept = s.sn(["install", "--reuse", "--keep-settings", "--no-smoke"]);
  assert.equal(kept.code, 0, kept.out);
  const reapplied = s.sn(["install", "--reuse", "--keep-settings", "--no-smoke", "--approval", "always-ask"]);
  assert.equal(reapplied.code, 0, reapplied.out);
  const removed = s.sn(["uninstall"]);
  assert.equal(removed.code, 0, removed.out);
  const config = YAML.parse(s.read("config.yml"));
  assert.equal(Object.hasOwn(config.modelRoles ?? {}, "default"), false);
  assert.equal(config.tools.approval.eval, "deny");
  assert.equal(config.tools.approvalMode, undefined);
  assert.equal(config.theme, "midnight");
  assert.equal(config.bash, undefined);
  assert.equal(config.task, undefined);
});

const FINAL_ROLE = "modelRoles.nemo-final-review";
const FINAL_OVERRIDE = "task.agentModelOverrides.nemo-final-review";

test("--final-review owns both final-review keys, survives reuse, none restores the prior values, uninstall restores the original", (t) => {
  const s = sandbox(t);
  s.write("config.yml", "# mine\ntheme: midnight\ntask:\n  agentModelOverrides:\n    nemo-final-review: alpha/plain # my own pick\n");
  const original = s.read("config.yml");

  const plain = s.sn(INSTALL);
  assert.equal(plain.code, 0, plain.out);
  let config = YAML.parse(s.read("config.yml"));
  assert.equal(config.modelRoles["nemo-final-review"], undefined, "unset: the agent frontmatter decides");
  assert.equal(config.task.agentModelOverrides["nemo-final-review"], "alpha/plain", "unset: the user's override is untouched");
  assert.equal(s.manifest().choices.finalReview, null);
  assert.equal(Object.hasOwn(s.manifest().config.keys, FINAL_OVERRIDE), false);
  assert.match(s.sn(["status"]).out, /Final reviewer +same as reviewers/);

  const chosen = s.sn([...INSTALL, "--final-review", "beta/sol"]);
  assert.equal(chosen.code, 0, chosen.out);
  config = YAML.parse(s.read("config.yml"));
  assert.equal(config.modelRoles["nemo-final-review"], "beta/sol:high");
  assert.equal(config.task.agentModelOverrides["nemo-final-review"], "@nemo-final-review");
  const keys = s.manifest().config.keys;
  assert.deepEqual(keys[FINAL_OVERRIDE], { prior: { value: "alpha/plain" }, ours: "@nemo-final-review" });
  assert.equal(keys[FINAL_ROLE].ours, "beta/sol:high");
  assert.equal(s.manifest().choices.finalReview, "beta/sol:high");
  const status = s.sn(["status"]);
  assert.match(status.out, /Final reviewer +sol - high/);
  assert.match(status.out, /Changes since install: none/);
  const verbose = s.sn([...INSTALL, "--dry-run", "--verbose", "--final-review", "beta/sol"]);
  assert.match(verbose.out, /^ {2}nemo-final-review beta\/sol:high$/m);

  const reused = s.sn(["install", "--reuse", "--no-smoke"]);
  assert.equal(reused.code, 0, reused.out);
  config = YAML.parse(s.read("config.yml"));
  assert.equal(config.modelRoles["nemo-final-review"], "beta/sol:high", "reuse keeps the recorded final reviewer");
  assert.equal(config.task.agentModelOverrides["nemo-final-review"], "@nemo-final-review");

  const none = s.sn([...INSTALL, "--final-review", "none"]);
  assert.equal(none.code, 0, none.out);
  config = YAML.parse(s.read("config.yml"));
  assert.equal(config.modelRoles?.["nemo-final-review"], undefined);
  assert.equal(config.task.agentModelOverrides["nemo-final-review"], "alpha/plain", "the user's own override comes back");
  assert.equal(Object.hasOwn(s.manifest().config.keys, FINAL_ROLE), false);
  assert.equal(Object.hasOwn(s.manifest().config.keys, FINAL_OVERRIDE), false);
  assert.equal(s.manifest().choices.finalReview, null);
  const reusedNone = s.sn(["install", "--reuse", "--no-smoke"]);
  assert.equal(reusedNone.code, 0, reusedNone.out);
  assert.equal(YAML.parse(s.read("config.yml")).modelRoles?.["nemo-final-review"], undefined, "reuse keeps 'same as reviewers'");
  assert.match(s.sn([...INSTALL, "--dry-run", "--verbose"]).out, /^ {2}nemo-final-review \(not used; final review uses @nemo-review\)$/m);

  assert.equal(s.sn([...INSTALL, "--final-review", "alpha/big:medium"]).code, 0);
  const un = s.sn(["uninstall"]);
  assert.equal(un.code, 0, un.out);
  assert.equal(s.read("config.yml"), original);
});

test("a changed final-review setting is drift: install stops, keep preserves it, uninstall keeps it", (t) => {
  const s = sandbox(t);
  assert.equal(s.sn([...INSTALL, "--final-review", "beta/sol"]).code, 0);
  setIn(s, (doc) => doc.setIn(["modelRoles", "nemo-final-review"], "alpha/small:low"));
  const changed = /^ {2}! Final reviewer: you changed this to small - low \(config\.yml: modelRoles\.nemo-final-review\)$/m;
  assert.match(s.sn(["status"]).out, changed);

  const before = snapshot(s.home);
  const stop = s.sn([...INSTALL, "--final-review", "beta/sol:medium"]);
  assert.equal(stop.code, 3, stop.out);
  assert.match(stop.out, changed);
  assert.doesNotMatch(withoutKeyRefs(stop.out), INTERNAL);
  assert.deepEqual(snapshot(s.home), before);

  const kept = s.sn(["install", "--reuse", "--keep-settings", "--no-smoke"]);
  assert.equal(kept.code, 0, kept.out);
  assert.equal(YAML.parse(s.read("config.yml")).modelRoles["nemo-final-review"], "alpha/small:low");

  const un = s.sn(["uninstall"]);
  assert.equal(un.code, 0, un.out);
  const config = YAML.parse(s.read("config.yml"));
  assert.equal(config.modelRoles?.["nemo-final-review"], "alpha/small:low", "the user's change survives uninstall");
  assert.equal(config.task?.agentModelOverrides?.["nemo-final-review"], undefined, "the untouched override is removed with the rest");
});

test("verify names an unavailable final reviewer model in plain words", (t) => {
  const s = sandbox(t);
  assert.equal(s.sn([...INSTALL, "--final-review", "alpha/plain"]).code, 0);
  const fewer = path.join(s.home, "fewer-models.json");
  const all = JSON.parse(fs.readFileSync(s.env.SN_MODELS_JSON, "utf8")).models;
  fs.writeFileSync(fewer, JSON.stringify({ models: all.filter((m) => m.selector !== "alpha/plain") }));
  const gone = s.sn(["verify"], { SN_MODELS_JSON: fewer });
  assert.equal(gone.code, 1, gone.out);
  assert.match(gone.out, /^x Final reviewer: plain is not in OMP's model list any more; log in to its provider or pick another model with sn install \(config\.yml: modelRoles\.nemo-final-review\)$/m);
});

test("install keeps stopping with exit 3 on changed settings, with or without --yes", (t) => {
  const s = sandbox(t);
  assert.equal(s.sn(INSTALL).code, 0);
  setIn(s, (doc) => doc.setIn(["tools", "approvalMode"], "write"));
  const before = snapshot(s.home);
  for (const args of [INSTALL, ["install", "--reuse", "--no-smoke"], ["install", "--reuse", "--yes", "--no-smoke"]]) {
    const res = s.sn(args);
    assert.equal(res.code, 3, `${args.join(" ")}: ${res.out}`);
    assert.match(res.out, /Auto-approve: you changed this/);
    assert.match(res.out, /--keep-settings/);
    assert.match(res.out, /--overwrite-drift/);
    assert.deepEqual(snapshot(s.home), before, args.join(" "));
  }
});
