import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import {
  ANONYMOUS, GH_HINT, GITHUB_URL, LAUNCHER_SWAPS, MODELS, PRIVATE_HINT, REPO, VIA_GH,
  commandOnPath, githubStyle, preload, remote, renumberVolume, sandbox, snapshot, swapLauncher, underPty,
} from "./helpers.mjs";

const ANSWERS = ["--yes", "--no-smoke", "--name", "jake", "--approval", "always-ask", "--eval-approval", "prompt", "--advisor", "off", "--fast", "alpha/small"];

const KEEP_ALL = /^To keep them, run: (\S*\/sn update --yes)$/m;
const RETRY = /^To try again, run: (.+)$/m;
const THEN = /^Then run: (.+)$/m;
const PUT_ASIDE = /put them aside: (.+)$/m;

const head = (s) => s.git(s.clone, ["rev-parse", "HEAD"]).out.trim();
const stageOf = (s) => path.join(s.git(s.clone, ["rev-parse", "--absolute-git-dir"]).out.trim(), "super-nemo-update");

async function installed(t, { remote: r = remote(t), sandbox: s = sandbox(t), args = ANSWERS } = {}) {
  const res = await s.bootstrap(args, { SN_REPO_URL: r.url });
  assert.equal(res.code, 0, res.out);
  return { s: withCommands(s), r };
}

function withCommands(s) {
  s.update = (args = [], extraEnv = {}) => s.run(path.join(s.clone, "sn"), ["update", ...args], extraEnv);
  s.inClone = (...args) => s.run(path.join(s.clone, "sn"), args);
  // Runs a command exactly as sn printed it.
  s.printed = (res, pattern) => {
    const command = pattern.exec(res.out)?.[1];
    assert.ok(command, `no command like ${pattern} in:\n${res.out}`);
    return s.run("bash", ["-c", command]);
  };
  s.change = (mutate) => {
    const doc = YAML.parseDocument(s.read("config.yml"));
    mutate(doc);
    s.write("config.yml", doc.toString());
  };
  return s;
}

function assertUpdated(s, sha) {
  assert.equal(head(s), sha);
  assert.equal(s.manifest().status, "installed");
  assert.equal(s.manifest().installedCommit, sha);
  assert.equal(s.git(s.clone, ["status", "--porcelain"]).out, "");
  assert.equal(fs.lstatSync(stageOf(s), { throwIfNoEntry: false }), undefined, "the prepared version is cleaned up");
  const verified = s.inClone("verify");
  assert.equal(verified.code, 0, verified.out);
}

const addSkill = (name) => (w) => {
  fs.mkdirSync(path.join(w, "skills", name));
  fs.writeFileSync(path.join(w, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: extra skill for the update test\n---\nbody\n`);
};

test("update fast-forwards, re-applies the recorded answers and reports the change", async (t) => {
  const { s, r } = await installed(t);
  const old = s.git(s.clone, ["rev-parse", "HEAD"]).out.trim();
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const res = s.update(["--verbose"]);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, new RegExp(`Updating SUPER-NEMO: ${old.slice(0, 12)}\\.\\.${sha.slice(0, 12)} \\(1 commit\\)\\n  - add a skill\\n`));
  assert.match(res.out, /- add 1 skill to OMP/);
  assert.match(res.out, /link .*skills\/nemo-extra ->/);
  assert.match(res.out, /OK Linked agents, skills and extensions\n/);
  assert.equal(s.git(s.clone, ["rev-parse", "HEAD"]).out.trim(), sha);
  assert.equal(fs.readlinkSync(path.join(s.agentDir, "skills", "nemo-extra")), path.join(s.clone, "skills", "nemo-extra"));
  assert.equal(fs.readlinkSync(path.join(s.agentDir, "extensions", "super-nemo.js")), path.join(s.clone, "extensions", "super-nemo.js"));
  const config = YAML.parse(s.read("config.yml"));
  assert.equal(config.tools.approvalMode, "always-ask");
  assert.equal(config.tools.approval.eval, "prompt");
  assert.equal(config.modelRoles["nemo-fast"], "alpha/small:low");
  assert.deepEqual(config.task.agentAdvisor, { "nemo-implementer": "off", "nemo-implementer-critical": "off" });
  assert.match(s.read("AGENTS.md"), /called SUPER-JAKE/);
  assert.deepEqual(s.manifest().choices, { name: "jake", impl: "alpha/big:high", fast: "alpha/small:low", advisor: null, advisorCritical: null, review: "beta/sol:high", finalReview: null, approval: "always-ask", evalApproval: "prompt" });
});

test("update adds performance routing to a legacy unowned install and uninstall removes only the new mapping", async (t) => {
  const { s, r } = await installed(t);
  // Model the previous installer's state: neither config nor manifest owned this key.
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.deleteIn(["task", "agentModelOverrides", "nemo-performance"]);
  doc.setIn(["task", "agentModelOverrides", "personal-agent"], "@nemo-fast");
  s.write("config.yml", doc.toString());
  const legacy = s.manifest();
  delete legacy.config.keys["task.agentModelOverrides.nemo-performance"];
  fs.writeFileSync(s.manifestPath, JSON.stringify(legacy));
  r.commit("add a skill", addSkill("nemo-extra"));
  const updated = s.update();
  assert.equal(updated.code, 0, updated.out);
  const config = YAML.parse(s.read("config.yml"));
  const alias = config.task.agentModelOverrides["nemo-performance"];
  assert.match(alias, /^@/);
  const selector = config.modelRoles[alias.slice(1)];
  assert.equal(selector, legacy.choices.review);
  const [model, thinking] = selector.split(":");
  const models = JSON.parse(fs.readFileSync(path.join(s.clone, "test", "fixtures", "models.json"), "utf8")).models;
  const available = models.find((entry) => entry.selector === model);
  assert.ok(available, `unresolved performance model ${selector}`);
  if (thinking) assert.ok(available.thinking?.includes(thinking));
  assert.equal(config.task.agentModelOverrides["personal-agent"], "@nemo-fast");
  const removed = s.run(path.join(s.clone, "sn"), ["uninstall"]);
  assert.equal(removed.code, 0, removed.out);
  const restored = YAML.parse(s.read("config.yml"));
  assert.equal(restored.task.agentModelOverrides["nemo-performance"], undefined);
  assert.equal(restored.task.agentModelOverrides["personal-agent"], "@nemo-fast");
});

for (const decision of ["--keep-settings", "--overwrite-drift"]) {
  test(`legacy custom performance selection requires consent and honors ${decision} across reapply and uninstall`, async (t) => {
    const { s, r } = await installed(t);
    const key = "task.agentModelOverrides.nemo-performance";
    const doc = YAML.parseDocument(s.read("config.yml"));
    doc.setIn(["task", "agentModelOverrides", "nemo-performance"], "alpha/plain");
    s.write("config.yml", doc.toString());
    const legacy = s.manifest();
    delete legacy.config.keys[key];
    fs.writeFileSync(s.manifestPath, JSON.stringify(legacy));
    const before = snapshot(s.agentDir);
    const beforeManifest = fs.readFileSync(s.manifestPath, "utf8");
    const old = head(s);
    r.commit("upgrade legacy install", addSkill("nemo-extra"));
    const refused = s.update();
    assert.equal(refused.code, 3, refused.out);
    assert.match(refused.out, KEEP_ALL);
    assert.equal(head(s), old);
    assert.deepEqual(snapshot(s.agentDir), before);
    assert.equal(fs.readFileSync(s.manifestPath, "utf8"), beforeManifest);
    const resolved = s.update([decision]);
    assert.equal(resolved.code, 0, resolved.out);
    if (decision === "--keep-settings") {
      assert.equal(YAML.parse(s.read("config.yml")).task.agentModelOverrides["nemo-performance"], "alpha/plain");
      assert.equal(Object.hasOwn(s.manifest().config.keys, key), false);
      const reapplied = s.run(path.join(s.clone, "sn"), ["install", "--reuse", "--no-smoke", "--keep-settings"]);
      assert.equal(reapplied.code, 0, reapplied.out);
      assert.equal(YAML.parse(s.read("config.yml")).task.agentModelOverrides["nemo-performance"], "alpha/plain");
      assert.equal(Object.hasOwn(s.manifest().config.keys, key), false);
    } else {
      const config = YAML.parse(s.read("config.yml"));
      const alias = config.task.agentModelOverrides["nemo-performance"];
      assert.match(alias, /^@/);
      assert.equal(config.modelRoles[alias.slice(1)], legacy.choices.review);
      assert.deepEqual(s.manifest().config.keys[key].prior, { value: "alpha/plain" });
    }
    const removed = s.run(path.join(s.clone, "sn"), ["uninstall"]);
    assert.equal(removed.code, 0, removed.out);
    assert.equal(YAML.parse(s.read("config.yml")).task.agentModelOverrides["nemo-performance"], "alpha/plain");
  });
}

test("update retains legacy manifest-owned eval prompt without recorded consent", async (t) => {
  const { s, r } = await installed(t);
  const legacy = s.manifest();
  delete legacy.choices.evalApproval;
  assert.equal(legacy.config.keys["tools.approval.eval"].ours, "prompt");
  fs.writeFileSync(s.manifestPath, JSON.stringify(legacy));
  r.commit("add a skill", addSkill("nemo-extra"));
  const updated = s.update();
  assert.equal(updated.code, 0, updated.out);
  assert.equal(s.manifest().choices.evalApproval, "prompt");
  assert.equal(YAML.parse(s.read("config.yml")).tools.approval.eval, "prompt");
});

test("update when already current says so and writes nothing", async (t) => {
  const { s } = await installed(t);
  const before = withoutRemoteRefs(snapshot(s.home));
  const res = s.update();
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /Already up to date/);
  assert.deepEqual(withoutRemoteRefs(snapshot(s.home)), before);
});

test("current-revision TTY update defaults to keeping removed and edited settings without setup questions", async (t) => {
  const { s } = await installed(t);
  const sha = s.git(s.clone, ["rev-parse", "HEAD"]).out.trim();
  assert.equal(s.manifest().installedCommit, sha);
  const choices = s.manifest().choices;
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.deleteIn(["modelRoles", "default"]);
  doc.setIn(["tools", "approval", "eval"], "deny");
  s.write("config.yml", doc.toString());
  const before = s.read("config.yml");

  const result = await underPty(`${JSON.stringify(path.join(s.clone, "sn"))} update`,
    { ...s.env, NO_COLOR: "1" }, () => "");
  assert.equal(result.code, 0, result.out);
  assert.equal(result.questions.length, 1, result.questions.join("\n"));
  assert.match(result.questions[0], /Keep all these changed settings\?/);
  assert.doesNotMatch(result.out, /What should it be called|Use this setup|Run eval code without asking|Run a quick live test|Apply\?/);
  assert.match(result.out, /Main model:.*kept it/);
  assert.match(result.out, /Eval approval:.*kept it/);
  assert.equal(s.read("config.yml"), before);
  assert.deepEqual(s.manifest().choices, choices);
  assert.equal(s.manifest().installedCommit, sha);
  assert.equal(s.git(s.clone, ["rev-parse", "HEAD"]).out.trim(), sha);
  assert.equal(Object.hasOwn(s.manifest().config.keys, "modelRoles.default"), false);
  assert.equal(Object.hasOwn(s.manifest().config.keys, "tools.approval.eval"), false);
});

test("current-revision drift requires a decision without a terminal, and --yes keeps it without asking", async (t) => {
  const { s } = await installed(t);
  const sha = s.git(s.clone, ["rev-parse", "HEAD"]).out.trim();
  assert.equal(s.manifest().installedCommit, sha);
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.deleteIn(["modelRoles", "default"]);
  doc.setIn(["tools", "approval", "eval"], "deny");
  s.write("config.yml", doc.toString());
  const before = withoutRemoteRefs(snapshot(s.home));

  const refused = s.update();
  assert.equal(refused.code, 3, refused.out);
  assert.match(refused.out, KEEP_ALL);
  assert.match(refused.out, /--overwrite-drift/);
  assert.deepEqual(withoutRemoteRefs(snapshot(s.home)), before);

  const config = s.read("config.yml");
  const plain = s.update(["--yes"]);
  assert.equal(plain.code, 0, plain.out);
  assert.equal(s.read("config.yml"), config);
  const result = await underPty(`${JSON.stringify(path.join(s.clone, "sn"))} update --yes`,
    { ...s.env, NO_COLOR: "1" }, () => "");
  assert.equal(result.code, 0, result.out);
  assert.equal(result.questions.length, 0, result.questions.join("\n"));
  assert.match(result.out, /Main model:.*kept it/);
  assert.match(result.out, /Eval approval:.*kept it/);
  assert.equal(s.read("config.yml"), config);
});

test("current-revision explicit keep and overwrite resolve drift without a new upstream commit", async (t) => {
  for (const flags of [["--keep-settings"], ["--yes", "--keep-settings"], ["--overwrite-drift"], ["--yes", "--overwrite-drift"]]) {
    await t.test(flags.join(" "), async (t) => {
      const { s } = await installed(t);
      const sha = s.git(s.clone, ["rev-parse", "HEAD"]).out.trim();
      assert.equal(s.manifest().installedCommit, sha);
      const choices = s.manifest().choices;
      const doc = YAML.parseDocument(s.read("config.yml"));
      doc.deleteIn(["modelRoles", "default"]);
      doc.setIn(["tools", "approval", "eval"], "deny");
      s.write("config.yml", doc.toString());
      const before = s.read("config.yml");

      const result = s.update(flags);
      assert.equal(result.code, 0, result.out);
      if (flags.includes("--keep-settings")) {
        assert.equal(s.read("config.yml"), before);
        assert.match(result.out, /Main model:.*kept it/);
        assert.match(result.out, /Eval approval:.*kept it/);
        assert.equal(Object.hasOwn(s.manifest().config.keys, "modelRoles.default"), false);
        assert.equal(Object.hasOwn(s.manifest().config.keys, "tools.approval.eval"), false);
      } else {
        const config = YAML.parse(s.read("config.yml"));
        assert.equal(config.modelRoles.default, choices.impl);
        assert.equal(config.tools.approval.eval, choices.evalApproval);
      }
      assert.deepEqual(s.manifest().choices, choices);
      assert.equal(s.manifest().installedCommit, sha);
      assert.equal(s.git(s.clone, ["rev-parse", "HEAD"]).out.trim(), sha);
      const resolved = withoutRemoteRefs(snapshot(s.home));
      const again = s.update();
      if (flags.includes("--keep-settings")) {
        assert.equal(again.code, 3, again.out);
        assert.match(again.out, KEEP_ALL);
      } else {
        assert.equal(again.code, 0, again.out);
        assert.match(again.out, /Already up to date/);
      }
      assert.deepEqual(withoutRemoteRefs(snapshot(s.home)), resolved);
    });
  }
});

test("current-revision dry-run and pull-only bypass unresolved drift without writing", async (t) => {
  const { s } = await installed(t);
  assert.equal(s.manifest().installedCommit, s.git(s.clone, ["rev-parse", "HEAD"]).out.trim());
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.deleteIn(["modelRoles", "default"]);
  doc.setIn(["tools", "approval", "eval"], "deny");
  s.write("config.yml", doc.toString());
  const before = withoutRemoteRefs(snapshot(s.home));

  for (const flag of ["--dry-run", "--pull-only"]) {
    const result = await underPty(`${JSON.stringify(path.join(s.clone, "sn"))} update ${flag}`,
      { ...s.env, NO_COLOR: "1" }, () => "");
    assert.equal(result.code, 0, result.out);
    assert.equal(result.questions.length, 0, result.questions.join("\n"));
    assert.doesNotMatch(result.out, /Re-applying your recorded answers/);
    assert.deepEqual(withoutRemoteRefs(snapshot(s.home)), before);
  }
  const unresolved = s.update();
  assert.equal(unresolved.code, 3, unresolved.out);
  assert.deepEqual(withoutRemoteRefs(snapshot(s.home)), before);
});

test("current-revision drift decisions do not suppress broken-skill verification failures", async (t) => {
  for (const flag of ["--keep-settings", "--overwrite-drift"]) {
    await t.test(flag, async (t) => {
      const { s, r } = await installed(t);
      const sha = r.commit("add a broken skill", (w) => {
        fs.mkdirSync(path.join(w, "skills", "nemo-broken"));
        fs.writeFileSync(path.join(w, "skills", "nemo-broken", "SKILL.md"), "---\nname: wrong-name\n---\nbody\n");
      });
      const first = s.update();
      assert.equal(first.code, 1, first.out);
      assert.match(first.out, /skills\/nemo-broken\/SKILL\.md frontmatter needs name: nemo-broken/);
      assert.equal(s.git(s.clone, ["rev-parse", "HEAD"]).out.trim(), sha);
      assert.equal(s.manifest().installedCommit, sha);
      const doc = YAML.parseDocument(s.read("config.yml"));
      doc.deleteIn(["modelRoles", "default"]);
      doc.setIn(["tools", "approval", "eval"], "deny");
      s.write("config.yml", doc.toString());
      const before = s.read("config.yml");

      const result = s.update([flag]);
      assert.equal(result.code, 1, result.out);
      assert.match(result.out, /skills\/nemo-broken\/SKILL\.md frontmatter needs name: nemo-broken/);
      assert.doesNotMatch(result.out, /Already up to date/);
      assert.equal(s.manifest().installedCommit, sha);
      if (flag === "--keep-settings") {
        assert.equal(s.read("config.yml"), before);
      } else {
        const config = YAML.parse(s.read("config.yml"));
        assert.equal(config.modelRoles.default, "alpha/big:high");
        assert.equal(config.tools.approval.eval, "prompt");
      }
    });
  }
});

test("current-revision overwrite restores settings relinquished by an earlier keep decision", async (t) => {
  const { s } = await installed(t);
  const sha = s.git(s.clone, ["rev-parse", "HEAD"]).out.trim();
  assert.equal(s.manifest().installedCommit, sha);
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.deleteIn(["modelRoles", "default"]);
  doc.setIn(["tools", "approvalMode"], "yolo");
  s.write("config.yml", doc.toString());
  const before = s.read("config.yml");

  const kept = s.update(["--keep-settings"]);
  assert.equal(kept.code, 0, kept.out);
  assert.equal(s.read("config.yml"), before);
  assert.equal(Object.hasOwn(s.manifest().config.keys, "modelRoles.default"), false);
  assert.equal(Object.hasOwn(s.manifest().config.keys, "tools.approvalMode"), false);
  assert.equal(s.manifest().installedCommit, sha);

  const overwritten = s.update(["--overwrite-drift"]);
  assert.equal(overwritten.code, 0, overwritten.out);
  const config = YAML.parse(s.read("config.yml"));
  assert.equal(config.modelRoles.default, "alpha/big:high");
  assert.equal(config.tools.approvalMode, "always-ask");
  assert.equal(config.tools.approval.eval, "prompt");
  assert.equal(s.manifest().config.keys["modelRoles.default"].ours, "alpha/big:high");
  assert.equal(s.manifest().config.keys["tools.approvalMode"].ours, "always-ask");
  assert.equal(s.manifest().installedCommit, sha);
  assert.equal(s.git(s.clone, ["rev-parse", "HEAD"]).out.trim(), sha);
});

test("current-revision overwrite cannot adopt eval deny relinquished by keep without explicit consent", async (t) => {
  const { s } = await installed(t);
  const sha = s.git(s.clone, ["rev-parse", "HEAD"]).out.trim();
  assert.equal(s.manifest().installedCommit, sha);
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.deleteIn(["modelRoles", "default"]);
  doc.setIn(["tools", "approval", "eval"], "deny");
  s.write("config.yml", doc.toString());
  const kept = s.update(["--keep-settings"]);
  assert.equal(kept.code, 0, kept.out);
  assert.equal(Object.hasOwn(s.manifest().config.keys, "tools.approval.eval"), false);
  const before = withoutRemoteRefs(snapshot(s.home));

  for (const args of [["--overwrite-drift"], ["--yes", "--overwrite-drift"]]) {
    const result = s.update(args);
    assert.equal(result.code, 3, result.out);
    assert.deepEqual(withoutRemoteRefs(snapshot(s.home)), before);
    assert.equal(YAML.parse(s.read("config.yml")).tools.approval.eval, "deny");
    assert.equal(Object.hasOwn(s.manifest().config.keys, "tools.approval.eval"), false);
  }
});

test("an update stopped by drift is finished by update --overwrite-drift, then reports up to date", async (t) => {
  const { s, r } = await installed(t);
  const old = head(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.setIn(["tools", "approvalMode"], "yolo");
  s.write("config.yml", doc.toString());

  const stopped = s.update();
  assert.equal(stopped.code, 3, stopped.out);
  assert.match(stopped.out, /! Auto-approve: you changed this to on \(config\.yml: tools\.approvalMode\)/);
  assert.match(stopped.out, KEEP_ALL);
  assert.equal(head(s), old);
  assert.equal(s.manifest().installedCommit, old);

  const forced = s.update(["--overwrite-drift"]);
  assert.equal(forced.code, 0, forced.out);
  assert.equal(head(s), sha);
  assert.equal(fs.readlinkSync(path.join(s.agentDir, "skills", "nemo-extra")), path.join(s.clone, "skills", "nemo-extra"));
  assert.equal(YAML.parse(s.read("config.yml")).tools.approvalMode, "always-ask");
  assert.equal(s.manifest().installedCommit, sha);

  const before = withoutRemoteRefs(snapshot(s.home));
  const again = s.update();
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /Already up to date/);
  assert.deepEqual(withoutRemoteRefs(snapshot(s.home)), before);
});

test("an installation recorded without a commit is re-applied once by update", async (t) => {
  const { s } = await installed(t);
  const m = s.manifest();
  delete m.installedCommit;
  fs.writeFileSync(s.manifestPath, JSON.stringify(m));
  const res = s.update();
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /Re-applying your recorded answers/);
  assert.equal(s.manifest().installedCommit, s.git(s.clone, ["rev-parse", "HEAD"]).out.trim());
  assert.match(s.update().out, /Already up to date/);
});

test("while the applied revision fails verification, update keeps saying so until a fixed revision is applied", async (t) => {
  const { s, r } = await installed(t);
  const skill = (w, frontmatter) => {
    fs.mkdirSync(path.join(w, "skills", "nemo-broken"), { recursive: true });
    fs.writeFileSync(path.join(w, "skills", "nemo-broken", "SKILL.md"), `---\n${frontmatter}\n---\nbody\n`);
  };
  r.commit("add a broken skill", (w) => skill(w, "name: wrong-name"));
  const first = s.update();
  assert.notEqual(first.code, 0, first.out);
  assert.match(first.out, /skills\/nemo-broken\/SKILL\.md frontmatter needs name: nemo-broken/);

  const before = withoutRemoteRefs(snapshot(s.home));
  const second = s.update();
  assert.equal(second.code, 1, second.out);
  assert.match(second.out, /update applied but verification fails:\n.*nemo-broken/);
  assert.doesNotMatch(second.out, /Already up to date/);
  assert.deepEqual(withoutRemoteRefs(snapshot(s.home)), before);

  r.commit("fix the skill", (w) => skill(w, "name: nemo-broken\ndescription: now valid"));
  const fixed = s.printed(second, /^Fix them, then run: (.+)$/m);
  assert.equal(fixed.code, 0, fixed.out);
  const last = s.update();
  assert.equal(last.code, 0, last.out);
  assert.match(last.out, /Already up to date/);
});

test("update refuses a dirty clone or a diverged branch and changes nothing", async (t) => {
  const { s, r } = await installed(t);
  r.commit("upstream", (w) => fs.writeFileSync(path.join(w, "CHANGELOG.txt"), "upstream\n"));
  fs.appendFileSync(path.join(s.clone, "README.md"), "local edit\n");
  const dirty = snapshot(s.home);
  const res = s.update();
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /Update refused, nothing was changed: .* has local changes/);
  assert.deepEqual(withoutRemoteRefs(snapshot(s.home)), withoutRemoteRefs(dirty));

  assert.equal(s.git(s.clone, ["commit", "-qam", "local work"]).code, 0);
  const diverged = snapshot(s.home);
  const res2 = s.update();
  assert.equal(res2.code, 1, res2.out);
  assert.match(res2.out, /has commits that are not on origin\/main, so it cannot be fast-forwarded/);
  assert.deepEqual(withoutRemoteRefs(snapshot(s.home)), withoutRemoteRefs(diverged));
});

test("update retires an extension omitted by a newer checkout without leaving a broken link", async (t) => {
  const s = sandbox(t);
  const r = remote(t);
  const before = snapshot(s.home);
  const installed = await s.bootstrap(["--yes", "--no-smoke"], { SN_REPO_URL: r.url });
  assert.equal(installed.code, 0, installed.out);
  const link = path.join(s.agentDir, "extensions", "super-nemo.js");
  assert.equal(fs.readlinkSync(link), path.join(s.clone, "extensions", "super-nemo.js"));
  r.commit("retire extension", (w) => fs.unlinkSync(path.join(w, "extensions", "super-nemo.js")));
  const up = s.run(path.join(s.clone, "sn"), ["update"]);
  assert.equal(up.code, 0, up.out);
  assert.match(up.out, /remove 1 extension no longer shipped/);
  assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined);
  assert.ok(!s.manifest().symlinks.includes(link));
  assert.equal(s.run(path.join(s.clone, "sn"), ["verify"]).code, 0);
  assert.equal(s.run(path.join(s.clone, "sn"), ["uninstall"]).code, 0);
  assert.deepEqual(snapshot(s.home), before);
});

test("update removes the link of a skill the new revision no longer ships, and uninstall leaves nothing", async (t) => {
  const s = sandbox(t);
  const r = remote(t);
  r.commit("add a skill", addSkill("nemo-extra"));
  const before = snapshot(s.home);
  assert.equal((await s.bootstrap(["--yes", "--no-smoke"], { SN_REPO_URL: r.url })).code, 0);
  const link = path.join(s.agentDir, "skills", "nemo-extra");
  assert.ok(fs.lstatSync(link).isSymbolicLink());

  r.commit("drop the skill", (w) => fs.rmSync(path.join(w, "skills", "nemo-extra"), { recursive: true }));
  const res = s.run(path.join(s.clone, "sn"), ["update"]);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /- remove 1 skill no longer shipped/);
  assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined);
  assert.ok(!s.manifest().symlinks.includes(link));

  const un = s.run(path.join(s.clone, "sn"), ["uninstall"]);
  assert.equal(un.code, 0, un.out);
  assert.deepEqual(snapshot(s.home), before);
});

test("updating an install that had nemo-architect removes its agent and skill links and keeps the chosen final reviewer", async (t) => {
  const s = sandbox(t);
  const r = remote(t);
  r.commit("previous revision with the architecture reviewer", (w) => {
    fs.writeFileSync(path.join(w, "agents", "nemo-architect.md"), "---\nname: nemo-architect\ndescription: architecture reviewer\nmodel: \"@nemo-review\"\n---\nReview architecture.\n");
    addSkill("nemo-architecture-review")(w);
  });
  const before = snapshot(s.home);
  const installed = await s.bootstrap(["--yes", "--no-smoke", "--final-review", "beta/sol"], { SN_REPO_URL: r.url });
  assert.equal(installed.code, 0, installed.out);
  const agent = path.join(s.agentDir, "agents", "nemo-architect.md");
  const skill = path.join(s.agentDir, "skills", "nemo-architecture-review");
  assert.ok(fs.lstatSync(agent).isSymbolicLink());
  assert.ok(fs.lstatSync(skill).isSymbolicLink());

  r.commit("fold nemo-architect into nemo-quality", (w) => {
    fs.rmSync(path.join(w, "agents", "nemo-architect.md"));
    fs.rmSync(path.join(w, "skills", "nemo-architecture-review"), { recursive: true });
  });
  const res = s.run(path.join(s.clone, "sn"), ["update"]);
  assert.equal(res.code, 0, res.out);
  for (const link of [agent, skill]) {
    assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined, link);
    assert.ok(!s.manifest().symlinks.includes(link), link);
  }
  const config = YAML.parse(s.read("config.yml"));
  assert.equal(config.modelRoles["nemo-final-review"], "beta/sol:high", "update re-applies the recorded final reviewer");
  assert.equal(config.task.agentModelOverrides["nemo-final-review"], "@nemo-final-review");
  assert.equal(s.manifest().choices.finalReview, "beta/sol:high");
  const status = s.run(path.join(s.clone, "sn"), ["status"]);
  assert.match(status.out, /Links: OK/);
  assert.match(status.out, /Final reviewer +sol - high/);

  assert.equal(s.run(path.join(s.clone, "sn"), ["uninstall"]).code, 0);
  assert.deepEqual(snapshot(s.home), before);
});

test("a no-longer-shipped link that points somewhere else stays recorded until it can be removed safely", async (t) => {
  for (const reconcile of [["install", "--reuse", "--no-smoke"], ["uninstall"]]) {
    const s = sandbox(t);
    const r = remote(t);
    r.commit("add a skill", addSkill("nemo-extra"));
    assert.equal((await s.bootstrap(["--yes", "--no-smoke"], { SN_REPO_URL: r.url })).code, 0);
    const link = path.join(s.agentDir, "skills", "nemo-extra");
    const mine = path.join(s.home, "my-skill");
    fs.mkdirSync(mine);
    fs.unlinkSync(link);
    fs.symlinkSync(mine, link);
    r.commit("drop the skill", (w) => fs.rmSync(path.join(w, "skills", "nemo-extra"), { recursive: true }));
    const res = s.run(path.join(s.clone, "sn"), ["update"]);
    assert.equal(res.code, 0, res.out);
    assert.match(res.out, /left .*skills\/nemo-extra: no longer shipped/);
    assert.equal(fs.readlinkSync(link), mine);
    assert.ok(s.manifest().symlinks.includes(link));

    fs.unlinkSync(link);
    fs.symlinkSync(path.join(s.clone, "skills", "nemo-extra"), link);
    const again = s.run(path.join(s.clone, "sn"), reconcile);
    assert.equal(again.code, 0, again.out);
    assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined, reconcile[0]);
    if (reconcile[0] === "install") assert.ok(!s.manifest().symlinks.includes(link));
  }
});

test("update of a bootstrap clone refuses an origin or upstream remote other than the recorded one, with commands that work", async (t) => {
  const { s, r } = await installed(t);
  const first = r.commit("upstream", (w) => fs.writeFileSync(path.join(w, "CHANGELOG.txt"), "x\n"));
  const other = remote(t);
  assert.equal(s.git(s.clone, ["remote", "add", "mirror", other.url]).code, 0);
  assert.equal(s.git(s.clone, ["fetch", "-q", "mirror", "+refs/heads/main:refs/remotes/mirror/main"]).code, 0);
  assert.equal(s.git(s.clone, ["branch", "-q", "-u", "mirror/main"]).code, 0);
  const old = head(s);
  const res = s.update();
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /Update refused, nothing was changed: branch main tracks mirror, not origin/);
  assert.equal(head(s), old);
  const tracked = s.printed(res, /^Track origin again: (.+)$/m);
  assert.equal(tracked.code, 0, tracked.out);
  const updated = s.printed(res, THEN);
  assert.equal(updated.code, 0, updated.out);
  assertUpdated(s, first);

  const second = r.commit("upstream again", addSkill("nemo-extra"));
  assert.equal(s.git(s.clone, ["remote", "set-url", "origin", other.url]).code, 0);
  const res2 = s.update();
  assert.equal(res2.code, 1, res2.out);
  assert.match(res2.out, /origin is .* but SUPER-NEMO was installed from/);
  assert.equal(head(s), first);
  const restored = s.printed(res2, /^Set it back: (.+)$/m);
  assert.equal(restored.code, 0, restored.out);
  const again = s.printed(res2, THEN);
  assert.equal(again.code, 0, again.out);
  assertUpdated(s, second);
});

test("a changed origin is refused without printing the login in either address", async (t) => {
  const s = sandbox(t);
  const r = remote(t);
  const recorded = "https://me:s3cret@git.invalid/super-nemo.git";
  fs.writeFileSync(path.join(s.home, ".gitconfig"), `[url "${r.url}"]\n\tinsteadOf = ${recorded}\n`);
  const boot = await s.bootstrap(ANSWERS, { SN_REPO_URL: recorded });
  assert.equal(boot.code, 0, boot.out);
  withCommands(s);
  assert.equal(s.manifest().clone.origin, recorded);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  assert.equal(s.git(s.clone, ["remote", "set-url", "origin", "https://other:h1dden@git.invalid/fork.git"]).code, 0);
  const res = s.update();
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /origin is .*git\.invalid\/fork\.git, but SUPER-NEMO was installed from .*git\.invalid\/super-nemo\.git/);
  assert.doesNotMatch(res.out, /s3cret|h1dden|me:|other:/);
  assert.match(res.out, /^Set the address of origin in \S+ back to that one, with its login/m);
  assert.equal(s.git(s.clone, ["remote", "set-url", "origin", recorded]).code, 0);
  const again = s.printed(res, THEN);
  assert.equal(again.code, 0, again.out);
  assertUpdated(s, sha);
});

test("a failed fetch reports the remote without the credentials in its URL", async (t) => {
  const s = sandbox(t);
  const r = remote(t);
  const checkout = path.join(s.home, "src", "super-nemo");
  fs.mkdirSync(path.dirname(checkout), { recursive: true });
  assert.equal(s.git(path.dirname(checkout), ["clone", "-q", r.url, "super-nemo"]).code, 0);
  assert.equal(s.run(path.join(checkout, "sn"), ["install", "--yes", "--no-smoke"]).code, 0);
  assert.equal(s.git(checkout, ["remote", "set-url", "origin", "https://someone:s3cr3t-token@127.0.0.1:1/super-nemo.git"]).code, 0);
  const res = s.run(path.join(checkout, "sn"), ["update"]);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /git fetch origin \(https:\/\/\*\*\*@127\.0\.0\.1:1\/super-nemo\.git\) failed/);
  assert.doesNotMatch(res.out, /s3cr3t|someone/);
});

test("update picks credentials from the URL git really fetches, so an alias rewritten to github uses gh or stays anonymous", async (t) => {
  const s = sandbox(t);
  const r = remote(t);
  const checkout = path.join(s.home, "src", "super-nemo");
  fs.mkdirSync(path.dirname(checkout), { recursive: true });
  assert.equal(s.git(path.dirname(checkout), ["clone", "-q", r.url, "super-nemo"]).code, 0);
  assert.equal(s.run(path.join(checkout, "sn"), ["install", "--yes", "--no-smoke"]).code, 0);
  assert.equal(s.git(checkout, ["remote", "set-url", "origin", "sn-alias:super-nemo"]).code, 0);
  const alias = `[url "${GITHUB_URL}"]\n\tinsteadOf = sn-alias:super-nemo\n`;
  for (const [state, config, hint] of [["logged-in", VIA_GH, PRIVATE_HINT], ["absent", ANONYMOUS, `${PRIVATE_HINT}; ${GH_HINT}`]]) {
    const gh = githubStyle(t, s, r.url, { gh: state, gitconfig: alias });
    const res = s.run(path.join(checkout, "sn"), ["update"], gh.env);
    assert.equal(res.code, 1, `${state}: ${res.out}`);
    assert.ok(res.out.includes(`git fetch origin (${GITHUB_URL}) failed`), `${state}: ${res.out}`);
    assert.ok(res.out.includes(`\n${hint}`), `${state}: ${res.out}`);
    if (state === "logged-in") assert.ok(!res.out.includes(GH_HINT), res.out);
    const calls = gh.network();
    assert.deepEqual(calls.map((c) => [c.command, c.config]), [["fetch", config]], state);
    assert.equal(calls[0].prompt, "0", state);
    assert.match(calls[0].gitAskpass, /\/true$/, state);
    assert.equal(calls[0].sshAskpass, "unset", state);
    assert.deepEqual(gh.askpassCalls(), [], state);
    assert.deepEqual(gh.credentialCalls(), [], state);
  }
});

test("update --dry-run lists the new commits and changes nothing else", async (t) => {
  const { s, r } = await installed(t);
  const head = s.git(s.clone, ["rev-parse", "HEAD"]).out;
  r.commit("pending change", (w) => fs.writeFileSync(path.join(w, "CHANGELOG.txt"), "x\n"));
  const before = withoutRemoteRefs(snapshot(s.home));
  const bin = path.join(s.home, ".local", "bin");
  assert.equal(fs.readlinkSync(path.join(bin, "sn")), path.join(s.clone, "sn"));
  const res = s.run("sn", ["update", "--dry-run"], { PATH: `${bin}${path.delimiter}${s.env.PATH}` });
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /Would update .*\n.*pending change/);
  assert.equal(s.git(s.clone, ["rev-parse", "HEAD"]).out, head);
  assert.deepEqual(withoutRemoteRefs(snapshot(s.home)), before);
});

test("install --reuse without an installation exits 2", (t) => {
  const s = sandbox(t);
  const before = snapshot(s.home);
  const res = s.sn(["install", "--reuse", "--no-smoke"]);
  assert.equal(res.code, 2, res.out);
  assert.match(res.out, /--reuse needs an existing installation/);
  assert.deepEqual(snapshot(s.home), before);
});

function withoutRemoteRefs(snap) {
  return Object.fromEntries(Object.entries(snap).filter(([k]) => !/^\.super-nemo\/repo\/\.git\/(objects|refs\/remotes|logs\/refs\/remotes|shallow|packed-refs)/.test(k)));
}

test("TTY update keeps removed and edited settings in one decision without setup or smoke questions", async (t) => {
  const { s, r } = await installed(t);
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.deleteIn(["modelRoles", "default"]);
  doc.setIn(["tools", "approval", "eval"], "deny");
  s.write("config.yml", doc.toString());
  const before = s.read("config.yml");
  const choices = s.manifest().choices;
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const result = await underPty(`${JSON.stringify(path.join(s.clone, "sn"))} update`,
    { ...s.env, NO_COLOR: "1" }, () => "");
  assert.equal(result.code, 0, result.out);
  assert.equal(result.questions.length, 1, result.questions.join("\n"));
  assert.match(result.questions[0], /Keep all these changed settings\?/);
  assert.doesNotMatch(result.out, /What should it be called|Use this setup|Run eval code without asking|Run a quick live test|Apply\?/);
  assert.match(result.out, /Main model:.*kept it/);
  assert.match(result.out, /Eval approval:.*kept it/);
  assert.equal(s.read("config.yml"), before);
  assert.deepEqual(s.manifest().choices, choices);
  assert.equal(s.manifest().installedCommit, sha);
  assert.ok(fs.lstatSync(s.file("skills/nemo-extra")).isSymbolicLink());

  r.commit("add another skill", addSkill("nemo-later"));
  const later = s.update(["--keep-settings"]);
  assert.equal(later.code, 0, later.out);
  assert.equal(s.read("config.yml"), before);
  const reuse = s.run(path.join(s.clone, "sn"), ["install", "--reuse", "--keep-settings", "--no-smoke"]);
  assert.equal(reuse.code, 0, reuse.out);
  assert.equal(s.read("config.yml"), before);
  const removed = s.run(path.join(s.clone, "sn"), ["uninstall"]);
  assert.equal(removed.code, 0, removed.out);
  const config = YAML.parse(s.read("config.yml"));
  assert.equal(Object.hasOwn(config.modelRoles ?? {}, "default"), false);
  assert.equal(config.tools.approval.eval, "deny");
  assert.equal(fs.existsSync(s.manifestPath), false);
});

test("non-TTY update refuses missing consent and --keep-settings completes the pending revision", async (t) => {
  const { s, r } = await installed(t);
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.deleteIn(["modelRoles", "default"]);
  doc.setIn(["tools", "approval", "eval"], "deny");
  s.write("config.yml", doc.toString());
  const before = snapshot(s.agentDir);
  const manifest = fs.readFileSync(s.manifestPath, "utf8");
  const old = head(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const refused = s.update();
  assert.equal(refused.code, 3, refused.out);
  assert.match(refused.out, KEEP_ALL);
  assert.match(refused.out, /--overwrite-drift/);
  assert.deepEqual(snapshot(s.agentDir), before);
  assert.equal(fs.readFileSync(s.manifestPath, "utf8"), manifest);
  assert.equal(head(s), old);
  const kept = s.update(["--yes", "--keep-settings"]);
  assert.equal(kept.code, 0, kept.out);
  const config = YAML.parse(s.read("config.yml"));
  assert.equal(Object.hasOwn(config.modelRoles, "default"), false);
  assert.equal(config.tools.approval.eval, "deny");
  assert.equal(s.manifest().installedCommit, sha);
  assert.ok(fs.lstatSync(s.file("skills/nemo-extra")).isSymbolicLink());
});

test("update rejects contradictory drift decisions before fetching or changing the checkout", async (t) => {
  const { s, r } = await installed(t);
  r.commit("must not fetch", addSkill("nemo-extra"));
  const before = snapshot(s.home);
  const result = s.update(["--keep-settings", "--overwrite-drift"]);
  assert.equal(result.code, 2, result.out);
  assert.deepEqual(snapshot(s.home), before);
});

test("unattended update overwrite restores recorded values, including owned eval deny", async (t) => {
  const { s, r } = await installed(t);
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.deleteIn(["modelRoles", "default"]);
  doc.setIn(["tools", "approval", "eval"], "deny");
  s.write("config.yml", doc.toString());
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const result = s.update(["--yes", "--overwrite-drift"]);
  assert.equal(result.code, 0, result.out);
  const config = YAML.parse(s.read("config.yml"));
  assert.equal(config.modelRoles.default, "alpha/big:high");
  assert.equal(config.tools.approval.eval, "prompt");
  assert.equal(s.manifest().installedCommit, sha);
});

test("update --keep-settings never adopts legacy unowned eval deny, even across later revisions", async (t) => {
  const { s, r } = await installed(t);
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.setIn(["tools", "approval", "eval"], "deny");
  s.write("config.yml", doc.toString());
  const legacy = s.manifest();
  delete legacy.choices.evalApproval;
  delete legacy.config.keys["tools.approval.eval"];
  fs.writeFileSync(s.manifestPath, JSON.stringify(legacy));
  r.commit("add a skill", addSkill("nemo-extra"));
  const stopped = s.update(["--overwrite-drift"]);
  assert.equal(stopped.code, 3, stopped.out);
  assert.equal(YAML.parse(s.read("config.yml")).tools.approval.eval, "deny");
  for (const skill of ["nemo-next", "nemo-last"]) {
    r.commit(`add ${skill}`, addSkill(skill));
    const kept = s.update(["--keep-settings"]);
    assert.equal(kept.code, 0, kept.out);
    assert.equal(YAML.parse(s.read("config.yml")).tools.approval.eval, "deny");
    assert.equal(Object.hasOwn(s.manifest().config.keys, "tools.approval.eval"), false);
  }
  assert.equal(s.run(path.join(s.clone, "sn"), ["uninstall"]).code, 0);
  assert.equal(YAML.parse(s.read("config.yml")).tools.approval.eval, "deny");
});

test("update dry run with keep preserves drift, install state and checkout", async (t) => {
  const { s, r } = await installed(t);
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.setIn(["tools", "approval", "eval"], "deny");
  s.write("config.yml", doc.toString());
  r.commit("pending change", addSkill("nemo-extra"));
  const before = withoutRemoteRefs(snapshot(s.home));
  const result = s.update(["--keep-settings", "--dry-run"]);
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(withoutRemoteRefs(snapshot(s.home)), before);
});

test("cancelling update's bulk question leaves config and ownership unchanged and can be retried", async (t) => {
  const { s, r } = await installed(t);
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.setIn(["tools", "approval", "eval"], "deny");
  s.write("config.yml", doc.toString());
  const before = snapshot(s.agentDir);
  const manifest = fs.readFileSync(s.manifestPath, "utf8");
  const old = head(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const result = await underPty(`${JSON.stringify(path.join(s.clone, "sn"))} update`,
    { ...s.env, NO_COLOR: "1" }, () => "\x04");
  assert.equal(result.code, 1, result.out);
  assert.equal(result.questions.length, 1, result.questions.join("\n"));
  assert.match(result.questions[0], /Keep all these changed settings\?/);
  assert.deepEqual(snapshot(s.agentDir), before);
  assert.equal(fs.readFileSync(s.manifestPath, "utf8"), manifest);
  assert.equal(head(s), old);
  const retry = s.update(["--keep-settings"]);
  assert.equal(retry.code, 0, retry.out);
  assert.equal(YAML.parse(s.read("config.yml")).tools.approval.eval, "deny");
  assert.equal(s.manifest().installedCommit, sha);
});

test("update forwards --yes and --keep-settings on a terminal without asking drift questions", async (t) => {
  const { s, r } = await installed(t);
  const doc = YAML.parseDocument(s.read("config.yml"));
  doc.setIn(["tools", "approval", "eval"], "deny");
  s.write("config.yml", doc.toString());
  const command = JSON.stringify(path.join(s.clone, "sn"));
  for (const [flag, skill] of [["--yes", "nemo-extra"], ["--keep-settings", "nemo-later"]]) {
    r.commit(`add ${skill}`, addSkill(skill));
    const kept = await underPty(`${command} update ${flag}`, { ...s.env, NO_COLOR: "1" }, () => "");
    assert.equal(kept.code, 0, kept.out);
    assert.equal(kept.questions.length, 0, kept.questions.join("\n"));
    assert.match(kept.out, /Eval approval:.*kept it/);
    assert.equal(YAML.parse(s.read("config.yml")).tools.approval.eval, "deny");
    assert.ok(fs.lstatSync(s.file(`skills/${skill}`)).isSymbolicLink());
  }
});

const state = (s) => withoutRemoteRefs(snapshot(s.home));
const launcherOf = (s) => path.join(s.home, ".local", "bin", "sn");
const config = (s) => YAML.parse(s.read("config.yml"));

function changeModels(s, change) {
  const file = path.join(s.home, "models.json");
  fs.writeFileSync(file, JSON.stringify({ models: change(JSON.parse(fs.readFileSync(MODELS, "utf8")).models) }));
  s.env.SN_MODELS_JSON = file;
}

const retireModel = (s, selector) => changeModels(s, (models) => models.filter((m) => m.selector !== selector));

test("update accepts its own launcher after a reboot renumbered the volume", async (t) => {
  const { s, r } = await installed(t);
  renumberVolume(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const res = s.update(["--yes"]);
  assert.equal(res.code, 0, res.out);
  assertUpdated(s, sha);
  assert.match(s.inClone("status").out, /Links: OK/);
  const removed = s.inClone("uninstall");
  assert.equal(removed.code, 0, removed.out);
  assert.equal(fs.lstatSync(launcherOf(s), { throwIfNoEntry: false }), undefined);
  assert.equal(fs.existsSync(s.snHome), false);
});

for (const kind of LAUNCHER_SWAPS) {
  test(`update refuses a ${kind} at the launcher path before moving the checkout, and its next step works`, async (t) => {
    const { s, r } = await installed(t);
    const entry = swapLauncher(s, kind);
    const theirs = entry();
    const old = head(s);
    const sha = r.commit("add a skill", addSkill("nemo-extra"));
    const before = state(s);
    const res = s.update(["--yes"]);
    assert.equal(res.code, 1, res.out);
    assert.equal(head(s), old);
    assert.match(res.out, /Update refused, nothing was changed:\n.*\.local\/bin\/sn already exists/);
    assert.deepEqual(state(s), before);
    assert.deepEqual(entry(), theirs);

    const aside = path.join(s.home, "set-aside");
    if (kind === "recreated link") {
      assert.match(res.out, /was not created by this install/);
      const removed = s.printed(res, /remove it: (rm \S+)$/m);
      assert.equal(removed.code, 0, removed.out);
      assert.equal(entry(), undefined);
    } else {
      assert.match(res.out, /move them away/);
      fs.renameSync(launcherOf(s), aside);
    }
    const again = s.printed(res, RETRY);
    assert.equal(again.code, 0, again.out);
    assertUpdated(s, sha);
    assert.equal(fs.readlinkSync(launcherOf(s)), path.join(s.clone, "sn"));
    if (kind === "regular file") assert.equal(fs.readFileSync(aside, "utf8"), theirs.content);
    if (kind === "link to another target") assert.equal(fs.readlinkSync(aside), theirs.content);
  });
}

test("update --yes keeps hand-changed settings, lists them, applies the new commit and leaves them on uninstall", async (t) => {
  const { s, r } = await installed(t);
  s.change((doc) => {
    doc.setIn(["tools", "approvalMode"], "write");
    doc.setIn(["modelRoles", "nemo-review"], "alpha/small:low");
  });
  const mine = s.read("config.yml");
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  for (const round of ["new commit", "already current"]) {
    const res = s.update(["--yes"]);
    assert.equal(res.code, 0, `${round}: ${res.out}`);
    assert.match(res.out, /! Auto-approve: .*; kept it.* \(config\.yml: tools\.approvalMode\)/, round);
    assert.match(res.out, /! Reviewers: .*small - low; kept it.* \(config\.yml: modelRoles\.nemo-review\)/, round);
    assert.equal(s.read("config.yml"), mine, round);
    assertUpdated(s, sha);
  }
  assert.ok(fs.lstatSync(s.file("skills/nemo-extra")).isSymbolicLink());
  const removed = s.inClone("uninstall");
  assert.equal(removed.code, 0, removed.out);
  assert.equal(config(s).tools.approvalMode, "write");
  assert.equal(config(s).modelRoles["nemo-review"], "alpha/small:low");
});

for (const live of ["beta/sol:medium", "beta/sol"]) test(`a retired recorded model gives way to ${live} set by hand, which stays the user's as written`, async (t) => {
  const { s, r } = await installed(t);
  assert.equal(s.manifest().choices.impl, "alpha/big:high");
  retireModel(s, "alpha/big");
  s.change((doc) => doc.setIn(["modelRoles", "default"], live));
  const mine = s.read("config.yml");
  const old = head(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));

  const before = state(s);
  const undecided = s.update();
  assert.equal(undecided.code, 3, undecided.out);
  assert.match(undecided.out, /Main model: you changed this to sol/);
  assert.equal(head(s), old);
  assert.deepEqual(state(s), before);

  const res = s.printed(undecided, KEEP_ALL);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /! Main model: you changed this to sol.*; kept it \(config\.yml: modelRoles\.default\)/);
  assert.equal(s.read("config.yml"), mine);
  assert.equal(s.manifest().choices.impl, live);
  assertUpdated(s, sha);
  const again = s.update(["--yes"]);
  assert.equal(again.code, 0, again.out);
  assert.equal(s.read("config.yml"), mine);
  const removed = s.inClone("uninstall");
  assert.equal(removed.code, 0, removed.out);
  assert.equal(config(s).modelRoles.default, live);
});

for (const [name, alsoChanged, live, recorded = "alpha/big:high", similar] of [
  ["", false],
  [" and its command keeps other changes", true],
  [" and its command replaces an unusable model set by hand", true, "alpha/gone:high"],
  [" and is named in full next to a listed model with a shorter name", false, undefined, "openai/gpt-4o", "openai/gpt-4"],
  [" and is named in full when only its tag is gone", false, undefined, "ollama/qwen:32b", "ollama/qwen"],
]) {
  test(`a retired recorded model without a usable replacement stops before the move${name}`, async (t) => {
    const { s, r } = await installed(t);
    if (similar) {
      const plain = (selector) => ({ provider: selector.split("/")[0], kind: "chat", selector, name: selector, thinking: null });
      changeModels(s, (models) => [...models, plain(similar), plain(recorded)]);
      const chosen = s.inClone("install", "--reuse", "--no-smoke", "--impl", recorded);
      assert.equal(chosen.code, 0, chosen.out);
      assert.equal(s.manifest().choices.impl, recorded);
      changeModels(s, (models) => [...models, plain(similar)]);
    } else retireModel(s, "alpha/big");
    if (alsoChanged) s.change((doc) => doc.setIn(["tools", "approvalMode"], "write"));
    if (live) s.change((doc) => doc.setIn(["modelRoles", "default"], live));
    const old = head(s);
    const sha = r.commit("add a skill", addSkill("nemo-extra"));
    const before = state(s);
    const res = s.update(["--yes"]);
    assert.equal(head(s), old);
    assert.equal(res.code, 2, res.out);
    assert.ok(res.out.includes(`Main model: the recorded model ${recorded} is not in OMP's model list any more (config.yml: modelRoles.default)`), res.out);
    assert.deepEqual(state(s), before);

    const command = /^ {2}(\S*\/sn install .*--impl <model>)$/m.exec(res.out)?.[1];
    assert.ok(command, res.out);
    const fixed = s.run("bash", ["-c", command.replace("<model>", "beta/sol")]);
    assert.equal(fixed.code, 0, fixed.out);
    assert.equal(config(s).modelRoles.default, "beta/sol:high");
    assert.equal(config(s).tools.approvalMode, alsoChanged ? "write" : "always-ask");
    const again = s.printed(res, RETRY);
    assert.equal(again.code, 0, again.out);
    assert.equal(config(s).tools.approvalMode, alsoChanged ? "write" : "always-ask");
    assertUpdated(s, sha);
  });
}

test("a link conflict only the new version introduces stops before the move", async (t) => {
  const { s, r } = await installed(t);
  const mine = s.file("skills/nemo-extra");
  fs.mkdirSync(mine);
  fs.writeFileSync(path.join(mine, "SKILL.md"), "my own skill\n");
  assert.equal(s.update().code, 0, "no conflict with the installed version");
  const old = head(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const before = state(s);
  const res = s.update(["--yes"]);
  assert.equal(res.code, 1, res.out);
  assert.equal(head(s), old);
  assert.match(res.out, /skills\/nemo-extra already exists and is not ours/);
  assert.deepEqual(state(s), before);

  fs.renameSync(mine, path.join(s.home, "my-skill"));
  const again = s.printed(res, RETRY);
  assert.equal(again.code, 0, again.out);
  assertUpdated(s, sha);
  assert.equal(fs.readFileSync(path.join(s.home, "my-skill", "SKILL.md"), "utf8"), "my own skill\n");
});

// A hook for the `install --reuse` process that update starts: kills that process and the update.
const KILL_UPDATE = [
  "const fs = require('node:fs');",
  "const applying = process.argv[2] === 'install';",
  "const die = () => { process.kill(process.ppid, 'SIGKILL'); process.kill(process.pid, 'SIGKILL'); };",
];
for (const [moment, hook, status] of [
  ["after the code moved, before applying", ["if (applying) die();"], "installed"],
  ["while applying", [
    "const symlink = fs.symlinkSync;",
    "fs.symlinkSync = (target, dest, ...rest) => {",
    "  symlink(target, dest, ...rest);",
    "  if (applying && dest.endsWith('skills/nemo-extra')) die();",
    "};",
  ], "pending"],
]) {
  test(`an update killed ${moment} is finished by the same command`, async (t) => {
    const { s, r } = await installed(t);
    const sha = r.commit("add a skill", addSkill("nemo-extra"));
    const killed = s.update([], preload(t, [...KILL_UPDATE, ...hook]));
    assert.equal(killed.code, null, killed.out);
    assert.equal(head(s), sha);
    assert.equal(s.manifest().status, status);
    const again = s.update();
    assert.equal(again.code, 0, again.out);
    assertUpdated(s, sha);
    assert.equal(fs.readlinkSync(s.file("skills/nemo-extra")), path.join(s.clone, "skills", "nemo-extra"));
  });
}

test("when applying fails after the code moved, the printed command finishes the update", async (t) => {
  const { s, r } = await installed(t);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const agentBefore = snapshot(s.agentDir);
  fs.chmodSync(s.file("skills"), 0o555);
  const failed = s.update(["--yes", "--verbose"]);
  fs.chmodSync(s.file("skills"), 0o755);
  assert.equal(failed.code, 1, failed.out);
  assert.match(failed.out, /install failed and was rolled back/);
  assert.equal(head(s), sha);
  assert.deepEqual(snapshot(s.agentDir), agentBefore);
  const again = s.printed(failed, /Fix the problem above, then run: (\S*\/sn update --yes --verbose)$/m);
  assert.equal(again.code, 0, again.out);
  assertUpdated(s, sha);
});

test("update at the newest commit applies what an earlier run did not", async (t) => {
  const { s, r } = await installed(t);
  const old = head(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  assert.equal(s.update().code, 0);
  const skill = s.file("skills/nemo-extra");
  for (const [what, damage, restored] of [
    ["an older applied commit", () => {
      fs.unlinkSync(skill);
      fs.writeFileSync(s.manifestPath, JSON.stringify({ ...s.manifest(), installedCommit: old, symlinks: s.manifest().symlinks.filter((p) => p !== skill) }));
    }, skill],
    ["a missing skill link", () => fs.unlinkSync(skill), skill],
    ["a missing launcher", () => fs.unlinkSync(launcherOf(s)), launcherOf(s)],
  ]) {
    damage();
    const res = s.update();
    assert.equal(res.code, 0, `${what}: ${res.out}`);
    assert.ok(fs.lstatSync(restored).isSymbolicLink(), what);
    assertUpdated(s, sha);
    assert.match(s.update().out, /Already up to date/, what);
  }
});

const changeDependencies = (w) => {
  const file = path.join(w, "package.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), description: "other dependencies" }, null, 2));
};

// The real layout: node_modules is not in the repository. The fake npm marks what it installed for which package.json.
async function withNpm(t) {
  const s = sandbox(t);
  const dir = commandOnPath(t, s, "npm", ({ dir }) => [
    `printf '%s\\n' "$*" >> ${dir}/calls`,
    `if [ "$(cat ${dir}/broken 2>/dev/null)" = killed ]; then kill -KILL $$; fi`,
    `if [ -e ${dir}/broken ]; then echo "npm error cannot reach https://me:s3cret@registry.invalid/" >&2; exit 1; fi`,
    "rm -rf node_modules && mkdir node_modules || exit 1",
    `cp -R "${path.join(REPO, "node_modules", "yaml")}" node_modules/yaml && cp package.json node_modules/.installed-for`,
  ].join("\n"));
  const r = remote(t);
  r.commit("do not track dependencies", (w) => fs.rmSync(path.join(w, "node_modules"), { recursive: true }));
  await installed(t, { remote: r, sandbox: s });
  const modules = path.join(s.clone, "node_modules");
  return {
    s, r, modules,
    breakNpm: (how) => fs.writeFileSync(path.join(dir, "broken"), how),
    repairNpm: () => fs.unlinkSync(path.join(dir, "broken")),
    calls: () => fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").length,
    assertDependencies: () => {
      assert.equal(fs.readFileSync(path.join(modules, ".installed-for"), "utf8"), fs.readFileSync(path.join(s.clone, "package.json"), "utf8"));
      assert.deepEqual(fs.readdirSync(modules).sort(), [".installed-for", "yaml"]);
      assert.deepEqual(snapshot(path.join(modules, "yaml")), snapshot(path.join(REPO, "node_modules", "yaml")));
    },
  };
}

test("a failing dependency install stops before the move and the same command finishes later", async (t) => {
  const { s, r, modules, breakNpm, repairNpm, assertDependencies } = await withNpm(t);
  const old = head(s);
  const sha = r.commit("change dependencies", changeDependencies);
  fs.writeFileSync(path.join(modules, "kept-in-place"), "");
  breakNpm("offline");
  const before = state(s);
  for (const flags of [["--yes"], ["--pull-only"]]) {
    const res = s.update(flags);
    assert.equal(res.code, 1, res.out);
    assert.equal(head(s), old, flags[0]);
    assert.match(res.out, /Update refused, nothing was changed:\nnpm ci could not install the dependencies:\nnpm error cannot reach/);
    assert.doesNotMatch(res.out, /s3cret/);
    assert.deepEqual(state(s), before, flags[0]);
  }
  breakNpm("killed");
  const refused = s.update(["--yes"]);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /npm ci could not install the dependencies:\n.*SIGKILL/);
  assert.deepEqual(state(s), before);
  repairNpm();
  const again = s.printed(refused, RETRY);
  assert.equal(again.code, 0, again.out);
  assertUpdated(s, sha);
  assertDependencies();
});

test("changed dependencies replace the old ones; unchanged ones are left alone", async (t) => {
  const { s, r, modules, calls, assertDependencies } = await withNpm(t);
  const leftover = path.join(modules, "from-the-old-version");
  fs.writeFileSync(leftover, "");
  const installs = calls();
  const first = r.commit("add a skill", addSkill("nemo-extra"));
  const same = s.update();
  assert.equal(same.code, 0, same.out);
  assertUpdated(s, first);
  assert.equal(calls(), installs);
  assert.ok(fs.existsSync(leftover));

  const sha = r.commit("change dependencies", changeDependencies);
  const res = s.update();
  assert.equal(res.code, 0, res.out);
  assertUpdated(s, sha);
  assertDependencies();
  assert.equal(fs.existsSync(leftover), false);
});

for (const [moment, hook, moved] of [
  ["before the code moved", "rename(from, to); if (to.endsWith('/node_modules.old')) process.kill(process.pid, 'SIGKILL');", false],
  ["after the code moved", "if (from.endsWith('/super-nemo-update/node_modules')) process.kill(process.pid, 'SIGKILL'); rename(from, to);", true],
]) {
  test(`an update killed while swapping dependencies ${moment} is healed by the same command`, async (t) => {
    const { s, r, modules, assertDependencies } = await withNpm(t);
    const old = head(s);
    const sha = r.commit("change dependencies", changeDependencies);
    const killed = s.update([], preload(t, [
      "const fs = require('node:fs');",
      "const rename = fs.renameSync;",
      `fs.renameSync = (from, to) => { ${hook} };`,
    ]));
    assert.equal(killed.code, null, killed.out);
    assert.equal(head(s), moved ? sha : old);
    assert.equal(fs.existsSync(modules), false, "a half-swapped checkout must look uninstalled to the sn wrapper");
    const again = s.update();
    assert.equal(again.code, 0, again.out);
    assertUpdated(s, sha);
    assertDependencies();
  });
}

// Makes the git directory, where update prepares the new version, look like another volume than the checkout.
const OTHER_VOLUME = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const elsewhere = (p) => String(p).includes('/super-nemo-update');",
  "const { renameSync, rmSync, statSync } = fs;",
  "const die = () => process.kill(process.pid, 'SIGKILL');",
  "fs.renameSync = (from, to) => {",
  "  if (elsewhere(from) !== elsewhere(to)) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });",
  "  renameSync(from, to);",
  "};",
  "fs.statSync = (p, ...rest) => {",
  "  const st = statSync(p, ...rest);",
  "  if (st && elsewhere(p)) st.dev += 1;",
  "  return st;",
  "};",
];

for (const otherVolume of [false, true]) test(`a fast-forward that fails puts the old dependencies back${otherVolume ? " across volumes" : ""}`, async (t) => {
  const { s, r, assertDependencies } = await withNpm(t);
  const old = head(s);
  const sha = r.commit("change dependencies", changeDependencies);
  const dir = commandOnPath(t, s, "git", ({ dir, real }) => [
    `case " $* " in *" merge --ff-only "*) if [ ! -e ${dir}/repaired ]; then echo "fatal: no space left on device" >&2; exit 128; fi ;; esac`,
    `exec ${real} "$@"`,
  ].join("\n"));
  const before = state(s);
  const res = s.update(["--yes"], otherVolume ? preload(t, OTHER_VOLUME) : {});
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /Update refused, nothing was changed: git could not move [^\n]*\nfatal: no space left on device/);
  assert.equal(head(s), old);
  assert.deepEqual(state(s), before);
  assertDependencies();
  fs.writeFileSync(path.join(dir, "repaired"), "");
  const again = s.printed(res, RETRY);
  assert.equal(again.code, 0, again.out);
  assertUpdated(s, sha);
  assertDependencies();
});

test("changed dependencies are installed when the git directory is on another volume", async (t) => {
  const { s, r, assertDependencies } = await withNpm(t);
  const sha = r.commit("change dependencies", changeDependencies);
  const res = s.update([], preload(t, OTHER_VOLUME));
  assert.equal(res.code, 0, res.out);
  assertUpdated(s, sha);
  assertDependencies();
});

for (const [moment, hook] of [
  ["while deleting the old dependencies", [
    "fs.rmSync = (p, ...rest) => {",
    "  if (!String(p).endsWith('/repo/node_modules')) return rmSync(p, ...rest);",
    "  for (const part of ['.installed-for', 'yaml/dist']) rmSync(path.join(p, part), { recursive: true, force: true });",
    "  die();",
    "};",
  ]],
  ["before the new yaml is in place", [
    "const rename = fs.renameSync;",
    "fs.renameSync = (from, to) => { if (to.endsWith('/repo/node_modules/yaml')) die(); rename(from, to); };",
  ]],
]) {
  test(`across volumes an update killed ${moment} is healed by the same command`, async (t) => {
    const { s, r, assertDependencies } = await withNpm(t);
    const sha = r.commit("change dependencies", changeDependencies);
    const killed = s.update([], preload(t, [...OTHER_VOLUME, ...hook]));
    assert.equal(killed.code, null, killed.out);
    const again = s.update();
    assert.equal(again.code, 0, again.out);
    assertUpdated(s, sha);
    assertDependencies();
  });
}

test("dependencies tracked by the new commit need no npm", async (t) => {
  const s = sandbox(t);
  commandOnPath(t, s, "npm", () => "echo unexpected npm >&2; exit 1");
  const { r } = await installed(t, { sandbox: s });
  const sha = r.commit("change dependencies", changeDependencies);
  const res = s.update();
  assert.equal(res.code, 0, res.out);
  assertUpdated(s, sha);
});

test("a symlink where update prepares the new version is never followed", async (t) => {
  const { s, r } = await installed(t);
  const outside = path.join(s.home, "outside");
  fs.mkdirSync(path.join(outside, "lib"), { recursive: true });
  fs.writeFileSync(path.join(outside, "lib", "install.mjs"), "keep me\n");
  const before = snapshot(outside);
  fs.symlinkSync(outside, stageOf(s));
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const res = s.update();
  assert.equal(res.code, 0, res.out);
  assert.deepEqual(snapshot(outside), before);
  assertUpdated(s, sha);
});

test("mixed answers on a terminal are asked once and each is honoured after the code moved", async (t) => {
  const { s, r } = await installed(t);
  s.change((doc) => {
    doc.setIn(["tools", "approvalMode"], "write");
    doc.setIn(["modelRoles", "nemo-review"], "alpha/small:low");
  });
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const res = await underPty(`${JSON.stringify(path.join(s.clone, "sn"))} update`, { ...s.env, NO_COLOR: "1" },
    (question) => (/Keep all|Reviewers/.test(question) ? "n" : "y"));
  assert.equal(res.code, 0, res.out);
  assert.equal(res.questions.length, 3, res.questions.join("\n"));
  assert.match(res.questions[0], /Keep all these changed settings\?/);
  for (const label of ["Auto-approve", "Reviewers"]) {
    assert.equal(res.questions.slice(1).filter((q) => q.includes(`${label}: you changed this`) && q.includes("replace it with")).length, 1, label);
  }
  assert.equal(config(s).tools.approvalMode, "always-ask");
  assert.equal(config(s).modelRoles["nemo-review"], "alpha/small:low");
  assert.equal(Object.hasOwn(s.manifest().config.keys, "tools.approvalMode"), true);
  assert.equal(Object.hasOwn(s.manifest().config.keys, "modelRoles.nemo-review"), false);
  assertUpdated(s, sha);
});

test("a version that cannot check settings in advance is still installed and --yes keeps changed settings", async (t) => {
  const { s, r } = await installed(t);
  s.change((doc) => doc.setIn(["tools", "approvalMode"], "write"));
  const sha = r.commit("no advance check", (w) => {
    addSkill("nemo-extra")(w);
    const edit = (name, from, to) => {
      const file = path.join(w, "lib", name);
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(from, to));
    };
    edit("install.mjs", "export async function checkUpdate", "async function checkUpdate");
    edit("update.mjs", 'import { checkUpdate } from "./install.mjs";', "const checkUpdate = undefined;");
  });
  const res = s.update(["--yes"]);
  assert.equal(res.code, 0, res.out);
  assert.doesNotMatch(fs.readFileSync(path.join(s.clone, "lib", "install.mjs"), "utf8"), /export.*checkUpdate/);
  assert.equal(config(s).tools.approvalMode, "write");
  assertUpdated(s, sha);
});

test("a checkout left dirty and locked by a killed git is refused with commands that work", async (t) => {
  const { s, r } = await installed(t);
  const old = head(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  fs.writeFileSync(path.join(s.clone, ".git", "index.lock"), "");
  fs.writeFileSync(path.join(s.clone, "README.md"), "half written");
  addSkill("nemo-extra")(s.clone);
  const before = state(s);
  const res = s.update(["--yes"]);
  assert.equal(res.code, 1, res.out);
  assert.equal(head(s), old);
  assert.deepEqual(state(s), before);
  const aside = s.printed(res, PUT_ASIDE);
  assert.equal(aside.code, 0, aside.out);
  const again = s.printed(res, /^Then run: (.+)$/m);
  assert.equal(again.code, 0, again.out);
  assertUpdated(s, sha);
  assert.match(s.git(s.clone, ["stash", "show", "-p", "--include-untracked"]).out, /half written/);
});

test("Ctrl-C while the code moves lets git finish, and the same command finishes the update", async (t) => {
  const { s, r } = await installed(t);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const dir = commandOnPath(t, s, "git", ({ dir, real }) => [
    `case " $* " in *" merge --ff-only "*) ;; *) exec ${real} "$@" ;; esac`,
    `touch ${dir}/started`,
    `for ((i = 0; i < 600; i++)); do [ ! -e ${dir}/go ] || break; sleep 0.1; done`,
    `${real} "$@"; code=$?`,
    `touch ${dir}/done`,
    "exit $code",
  ].join("\n"));
  const appears = async (name, tries) => {
    for (let i = 0; i < tries && !fs.existsSync(path.join(dir, name)); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    return fs.existsSync(path.join(dir, name));
  };
  const child = spawn(path.join(s.clone, "sn"), ["update"], { env: s.env, detached: true, stdio: "ignore" });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve(signal ?? code)));
  assert.ok(await appears("started", 1200), "the fast-forward started");
  process.kill(-child.pid, "SIGINT");
  assert.notEqual(await exited, 0);
  fs.writeFileSync(path.join(dir, "go"), "");
  assert.ok(await appears("done", 200), "git was stopped together with sn");
  assert.equal(head(s), sha);
  assert.equal(s.git(s.clone, ["status", "--porcelain"]).out, "");
  const again = s.update();
  assert.equal(again.code, 0, again.out);
  assertUpdated(s, sha);
});

test("update for a profile prints commands for that profile", async (t) => {
  const { s, r } = await installed(t, { args: [...ANSWERS, "--profile", "work"] });
  const file = path.join(s.home, ".omp", "profiles", "work", "agent", "config.yml");
  const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
  doc.setIn(["tools", "approvalMode"], "write");
  fs.writeFileSync(file, doc.toString());
  const old = head(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const stopped = s.update(["--profile", "work"]);
  assert.equal(stopped.code, 3, stopped.out);
  assert.equal(head(s), old);
  const kept = s.printed(stopped, /^To keep them, run: (.+ --profile work)$/m);
  assert.equal(kept.code, 0, kept.out);
  assert.equal(YAML.parse(fs.readFileSync(file, "utf8")).tools.approvalMode, "write");
  assert.equal(s.manifest().installedCommit, sha);
  assert.equal(head(s), sha);
});

test("replacing an eval setting SUPER-NEMO never managed stops before the move and names a command that does it", async (t) => {
  const { s, r } = await installed(t);
  s.change((doc) => doc.setIn(["tools", "approval", "eval"], "deny"));
  const legacy = s.manifest();
  delete legacy.choices.evalApproval;
  delete legacy.config.keys["tools.approval.eval"];
  fs.writeFileSync(s.manifestPath, JSON.stringify(legacy));
  const old = head(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const before = state(s);
  const stopped = s.update(["--yes", "--overwrite-drift"]);
  assert.equal(stopped.code, 3, stopped.out);
  assert.equal(head(s), old);
  assert.deepEqual(state(s), before);
  const replaced = s.printed(stopped, /run instead: (.+)$/m);
  assert.equal(replaced.code, 0, replaced.out);
  assert.equal(config(s).tools.approval.eval, "prompt");
  assertUpdated(s, sha);
});

test("an update killed before it recorded a re-created launcher names steps that finish it", async (t) => {
  const { s, r } = await installed(t);
  fs.unlinkSync(launcherOf(s));
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const killed = s.update([], preload(t, [
    ...KILL_UPDATE,
    "const symlink = fs.symlinkSync;",
    "fs.symlinkSync = (target, dest, ...rest) => { symlink(target, dest, ...rest); if (applying && dest === 'sn') die(); };",
  ]));
  assert.equal(killed.code, null, killed.out);
  const before = state(s);
  const res = s.update();
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /unverified launcher at .*bin\/sn/);
  assert.deepEqual(state(s), before);
  const removed = s.printed(res, /remove it: (rm \S+)$/m);
  assert.equal(removed.code, 0, removed.out);
  const again = s.printed(res, /^Then run: (.+)$/m);
  assert.equal(again.code, 0, again.out);
  assertUpdated(s, sha);
  assert.equal(fs.readlinkSync(launcherOf(s)), path.join(s.clone, "sn"));
});

test("a recorded thinking level the model no longer has is named as the problem", async (t) => {
  const { s, r } = await installed(t);
  changeModels(s, (models) => models.map((m) => (m.selector === "alpha/big" ? { ...m, thinking: ["low", "medium"] } : m)));
  const old = head(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const before = state(s);
  const res = s.update(["--yes"]);
  assert.equal(res.code, 2, res.out);
  assert.equal(head(s), old);
  assert.deepEqual(state(s), before);
  assert.match(res.out, /Main model: thinking level "high" is not supported by alpha\/big; supported: low, medium \(config\.yml: modelRoles\.default\)/);
  assert.doesNotMatch(res.out, /not in OMP's model list|Log in/);
  const command = /^ {2}(\S*\/sn install .*--impl <model>)$/m.exec(res.out)?.[1];
  assert.ok(command, res.out);
  const fixed = s.run("bash", ["-c", command.replace("<model>", "alpha/big:medium")]);
  assert.equal(fixed.code, 0, fixed.out);
  assert.equal(config(s).modelRoles.default, "alpha/big:medium");
  const again = s.printed(res, RETRY);
  assert.equal(again.code, 0, again.out);
  assertUpdated(s, sha);
});

test("update --yes keeps settings kept earlier together with the replacement of a retired model", async (t) => {
  const { s, r } = await installed(t);
  s.change((doc) => {
    doc.setIn(["tools", "approvalMode"], "write");
    doc.setIn(["modelRoles", "nemo-review"], "alpha/small:low");
  });
  const kept = s.update(["--yes"]);
  assert.equal(kept.code, 0, kept.out);
  retireModel(s, "alpha/big");
  s.change((doc) => doc.setIn(["modelRoles", "default"], "beta/sol:medium"));
  const mine = s.read("config.yml");
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const res = s.update(["--yes"]);
  assert.equal(res.code, 0, res.out);
  for (const label of ["Auto-approve", "Reviewers", "Main model"]) assert.match(res.out, new RegExp(`! ${label}: .*; kept it`));
  assert.equal(s.read("config.yml"), mine);
  assertUpdated(s, sha);
});

for (const dependencies of [false, true]) {
  test(`git failing halfway through the checkout${dependencies ? " with changed dependencies" : ""} is reported as such, with commands that finish the update`, async (t) => {
    const { s, r, assertDependencies } = dependencies ? await withNpm(t) : await installed(t);
    const old = head(s);
    const sha = r.commit("new version", (w) => {
      addSkill("nemo-extra")(w);
      if (dependencies) changeDependencies(w);
    });
    const dir = commandOnPath(t, s, "git", ({ dir, real }) => [
      `case " $* " in *" merge --ff-only "*) if [ ! -e ${dir}/repaired ]; then`,
      "echo 'half written' > README.md; mkdir -p skills/nemo-extra; echo 'half written' > skills/nemo-extra/SKILL.md",
      "echo 'fatal: no space left on device' >&2; exit 128; fi ;; esac",
      `exec ${real} "$@"`,
    ].join("\n"));
    const res = s.update(["--yes"]);
    assert.equal(res.code, 1, res.out);
    assert.equal(head(s), old);
    assert.doesNotMatch(res.out, /nothing was changed/i);
    assert.match(res.out, /fatal: no space left on device/);
    assert.match(res.out, /README\.md/);
    assertDependencies?.();
    fs.writeFileSync(path.join(dir, "repaired"), "");
    const aside = s.printed(res, PUT_ASIDE);
    assert.equal(aside.code, 0, aside.out);
    const again = s.printed(res, THEN);
    assert.equal(again.code, 0, again.out);
    assertUpdated(s, sha);
    assertDependencies?.();
  });
}

for (const [value, reason] of [
  ["true", /Update refused, nothing was changed:\n.*no valid signature.*merge\.verifySignatures/],
  ["maybe", /Update refused, nothing was changed:\n.*merge\.verifySignatures:\n.*bad boolean config value 'maybe'/],
]) test(`with merge.verifySignatures=${value} an unsigned version is refused before any of its code runs`, async (t) => {
  const { s, r } = await installed(t);
  s.env.SN_MARKER = path.join(s.home, "marker");
  assert.equal(s.git(s.clone, ["config", "merge.verifySignatures", value]).code, 0);
  const old = head(s);
  const sha = r.commit("unsigned", (w) => fs.appendFileSync(path.join(w, "lib", "install.mjs"), '\nfs.writeFileSync(process.env.SN_MARKER, "ran");\n'));
  const before = state(s);
  const res = s.update(["--yes"]);
  assert.equal(res.code, 1, res.out);
  assert.equal(fs.existsSync(s.env.SN_MARKER), false, "code of the unsigned commit ran");
  assert.equal(head(s), old);
  assert.deepEqual(state(s), before);
  assert.match(res.out, reason);

  assert.equal(s.git(s.clone, ["config", "--unset", "merge.verifySignatures"]).code, 0);
  const again = s.printed(res, RETRY);
  assert.equal(again.code, 0, again.out);
  assert.ok(fs.existsSync(s.env.SN_MARKER));
  assertUpdated(s, sha);
});

for (const [setting, value] of [["merge.verifySignatures", "true"], ["branch.main.mergeOptions", "--verify-signatures"]]) {
  test(`with ${setting} a signature from an untrusted key is refused before any of the new code runs`, async (t) => {
    const { s, r } = await installed(t);
    const dir = commandOnPath(t, s, "gpg", ({ dir }) => [
      "cat > /dev/null",
      'case " $* " in *" --verify "*)',
      `  printf '[GNUPG:] NEWSIG\\n[GNUPG:] GOODSIG 0123456789ABCDEF Someone\\n[GNUPG:] %s 0 pgp\\n' "$(cat ${dir}/trust)"; exit 0 ;;`,
      "esac",
      "printf -- '-----BEGIN PGP SIGNATURE-----\\n\\nfake\\n-----END PGP SIGNATURE-----\\n'",
      "printf '\\n[GNUPG:] SIG_CREATED \\n' >&2",
    ].join("\n"));
    const trust = (level) => fs.writeFileSync(path.join(dir, "trust"), level);
    const set = (repo, name, to) => assert.equal(s.git(repo, ["config", name, to]).code, 0);
    const gpg = path.join(dir, "bin", "gpg");
    s.env.SN_MARKER = path.join(s.home, "marker");
    set(s.clone, "gpg.program", gpg);
    set(s.clone, setting, value);
    const old = head(s);
    const sha = r.commit("signed", (w) => {
      fs.appendFileSync(path.join(w, "lib", "install.mjs"), '\nfs.writeFileSync(process.env.SN_MARKER, "ran");\n');
      set(w, "gpg.program", gpg);
      set(w, "commit.gpgSign", "true");
    });
    trust("TRUST_UNDEFINED");
    const before = state(s);
    const res = s.update(["--yes"]);
    assert.equal(res.code, 1, res.out);
    assert.equal(fs.existsSync(s.env.SN_MARKER), false, "code signed by an untrusted key ran");
    assert.equal(head(s), old);
    assert.deepEqual(state(s), before);
    assert.ok(res.out.includes(`your git setting ${setting} requires`), res.out);

    trust("TRUST_FULLY");
    const again = s.printed(res, RETRY);
    assert.equal(again.code, 0, again.out);
    assertUpdated(s, sha);
  });
}

test("a leftover of an earlier update that cannot be deleted is named in a normal refusal", async (t) => {
  const { s, r } = await installed(t);
  const stage = stageOf(s);
  const locked = path.join(stage, "locked");
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, "file"), "");
  fs.chmodSync(locked, 0o555);
  const old = head(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const res = s.update();
  fs.chmodSync(locked, 0o755);
  assert.equal(res.code, 1, res.out);
  assert.equal(head(s), old);
  assert.match(res.out, /^Update refused, nothing was changed: could not delete \S*\.git\/super-nemo-update,/m);
  assert.doesNotMatch(res.out, /^\s+at /m);
  fs.rmSync(stage, { recursive: true });
  const again = s.printed(res, /^Delete that folder, then run: (.+)$/m);
  assert.equal(again.code, 0, again.out);
  assertUpdated(s, sha);
});

test("when only the applying process is killed, update says so and its command finishes", async (t) => {
  const { s, r } = await installed(t);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const res = s.update(["--yes"], preload(t, ["if (process.argv[2] === 'install') process.kill(process.pid, 'SIGKILL');"]));
  assert.equal(res.code, 1, res.out);
  assert.equal(head(s), sha);
  assert.match(res.out, /did not finish: it was stopped by SIGKILL/);
  const again = s.printed(res, /^To finish, run: (.+)$/m);
  assert.equal(again.code, 0, again.out);
  assertUpdated(s, sha);
});

test("update after --pull-only applies the version that was pulled", async (t) => {
  const { s, r } = await installed(t);
  const old = head(s);
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const agentBefore = snapshot(s.agentDir);
  const pulled = s.update(["--pull-only"]);
  assert.equal(pulled.code, 0, pulled.out);
  assert.equal(head(s), sha);
  assert.equal(s.manifest().installedCommit, old);
  assert.deepEqual(snapshot(s.agentDir), agentBefore);
  const res = s.update();
  assert.equal(res.code, 0, res.out);
  assert.equal(fs.readlinkSync(s.file("skills/nemo-extra")), path.join(s.clone, "skills", "nemo-extra"));
  assertUpdated(s, sha);
});

test("update works in a linked worktree with a space in its path, and so do its printed commands", async (t) => {
  const s = withCommands(sandbox(t));
  const r = remote(t);
  const main = path.join(s.home, "main");
  s.clone = path.join(s.home, "my tree");
  assert.equal(s.git(s.home, ["clone", "-q", r.url, main]).code, 0);
  const added = s.git(main, ["worktree", "add", "-q", "--track", "-b", "tree", s.clone, "origin/main"]);
  assert.equal(added.code, 0, added.out);
  const install = s.inClone("install", ...ANSWERS);
  assert.equal(install.code, 0, install.out);
  const mainHead = s.git(main, ["rev-parse", "HEAD"]).out;

  s.change((doc) => doc.setIn(["tools", "approvalMode"], "write"));
  fs.writeFileSync(path.join(s.clone, "README.md"), "my edit\n");
  const sha = r.commit("add a skill", addSkill("nemo-extra"));
  const dirty = s.update();
  assert.equal(dirty.code, 1, dirty.out);
  const aside = s.printed(dirty, PUT_ASIDE);
  assert.equal(aside.code, 0, aside.out);
  const undecided = s.printed(dirty, THEN);
  assert.equal(undecided.code, 3, undecided.out);
  const kept = s.printed(undecided, /^To keep them, run: (.+)$/m);
  assert.equal(kept.code, 0, kept.out);
  assertUpdated(s, sha);
  assert.equal(config(s).tools.approvalMode, "write");
  assert.equal(s.git(main, ["rev-parse", "HEAD"]).out, mainHead);
});

const FIX = {
  detached: /^Switch to one: (.+)$/m,
  detachedAhead: /Save them on a new branch, then switch: (.+)$/m,
  untracked: /^Choose the one to update from: (.+)$/m,
  ahead: /^Save them on a new branch, then go back to where they started: (.+)$/m,
};
for (const [name, prepare, steps] of [
  ["a detached checkout", ["checkout -q --detach"], [FIX.detached]],
  ["a detached checkout with own commits", ["checkout -q --detach", "commit -q --allow-empty -m mine"], [FIX.detachedAhead]],
  ["a branch without upstream", ["branch --unset-upstream"], [FIX.untracked]],
  ["a branch with own commits", ["commit -q --allow-empty -m mine"], [FIX.ahead]],
  ["an own branch with commits and no upstream", ["switch -q -c mine", "commit -q --allow-empty -m mine"], [FIX.untracked, FIX.ahead]],
]) {
  test(`${name} is refused with commands that work and lose no commit`, async (t) => {
    const { s, r } = await installed(t);
    for (const command of prepare) {
      const done = s.git(s.clone, command.split(" "));
      assert.equal(done.code, 0, done.out);
    }
    const mine = head(s);
    const sha = r.commit("add a skill", addSkill("nemo-extra"));
    let res = s.update(["--yes"]);
    for (const step of steps) {
      assert.equal(res.code, 1, res.out);
      assert.match(res.out, /Update refused, nothing was changed/);
      assert.equal(head(s), mine);
      const fixed = s.printed(res, step);
      assert.equal(fixed.code, 0, fixed.out);
      res = s.printed(res, THEN);
    }
    assert.equal(res.code, 0, res.out);
    assertUpdated(s, sha);
    assert.notEqual(s.git(s.clone, ["branch", "--contains", mine]).out.trim(), "", "the commit is still on a branch");
  });
}

test("own commits are saved and changed dependencies still arrive through the update", async (t) => {
  const { s, r, assertDependencies } = await withNpm(t);
  fs.writeFileSync(path.join(s.clone, "mine.txt"), "my work\n");
  for (const args of [["add", "mine.txt"], ["commit", "-qm", "mine"]]) assert.equal(s.git(s.clone, args).code, 0);
  const mine = head(s);
  const sha = r.commit("change dependencies", changeDependencies);
  const res = s.update(["--yes"]);
  assert.equal(res.code, 1, res.out);
  assert.equal(head(s), mine);
  const saved = s.printed(res, /^Save them on a new branch, [^:]+: (.+)$/m);
  assert.equal(saved.code, 0, saved.out);
  const again = s.printed(res, THEN);
  assert.equal(again.code, 0, again.out);
  assertDependencies();
  assertUpdated(s, sha);
  assert.match(s.git(s.clone, ["branch", "--contains", mine]).out, /my-changes-/);
});
