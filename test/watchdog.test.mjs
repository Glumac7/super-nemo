// The advisor entry in the user's WATCHDOG.yml: upgrade of the previously shipped entry, uninstall and rollback.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { INSTALL, sandbox, snapshot } from "./helpers.mjs";

const FILE = "WATCHDOG.yml";
const OLD = { name: "SUPER-NEMO", tools: ["read", "grep", "glob"] };
const NEW = { name: "SUPER-NEMO", scope: "subagent", tools: ["read", "grep", "glob"] };
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
const advisors = (s) => YAML.parse(s.read(FILE)).advisors;
const ok = (res) => assert.equal(res.code, 0, res.out);

const HEAD = "# my advisors\nadvisors:\n  - name:   'mine'   # odd   spacing\n    tools: [ read ]\n\n";
const TAIL = "\n  # the last one\n  - {name: other, tools: [read,grep]}\nextra:   {a: 1}   # größe\n";
// [label, our old entry as the user's file holds it, the same entry after the upgrade]
const STYLES = [
  ["block", "  - name: SUPER-NEMO\n    tools: [read, grep, glob]\n", "  - name: SUPER-NEMO\n    scope: subagent\n    tools: [read, grep, glob]\n"],
  ["block list and comments", "  - name: SUPER-NEMO # theirs\n    # tools it may use\n    tools:\n      - read\n      - grep\n      - glob\n",
    "  - name: SUPER-NEMO # theirs\n    # tools it may use\n    scope: subagent\n    tools:\n      - read\n      - grep\n      - glob\n"],
  ["block, tools first", "  - tools: [read, grep, glob]\n    name: SUPER-NEMO\n", "  - scope: subagent\n    tools: [read, grep, glob]\n    name: SUPER-NEMO\n"],
  ["flow", "  - {name: SUPER-NEMO, tools: [read, grep, glob]}   # ours\n", "  - {name: SUPER-NEMO, scope: subagent, tools: [read, grep, glob]}   # ours\n"],
  ["quoted flow", "  - { \"name\": \"SUPER-NEMO\", \"tools\": [\"read\", \"grep\", \"glob\"] }\n", "  - { \"name\": \"SUPER-NEMO\", scope: subagent, \"tools\": [\"read\", \"grep\", \"glob\"] }\n"],
];

// An installation made by the version before `scope`: its file and the manifest that recorded it.
function previousInstall(s, text) {
  const m = s.manifest();
  s.write(FILE, text);
  m.files.watchdogYml.postHash = sha(text);
  fs.writeFileSync(s.manifestPath, JSON.stringify(m));
}

for (const [label, before, after] of STYLES) {
  test(`install replaces our previous entry in place (${label}); its neighbours stay byte-identical`, (t) => {
    const s = sandbox(t);
    const original = HEAD + before + TAIL;
    s.write(FILE, original);
    ok(s.sn(INSTALL));
    assert.equal(s.read(FILE), HEAD + after + TAIL);
    assert.deepEqual(advisors(s)[1], NEW);
    ok(s.sn(["verify"]));
    assert.match(s.sn(INSTALL).out, /Nothing to change/);
    ok(s.sn(["uninstall"]));
    assert.equal(s.read(FILE), original);
  });
}

test("dry-run shows the upgrade of an existing installation and writes nothing; re-install applies it", (t) => {
  const s = sandbox(t);
  ok(s.sn(INSTALL));
  const current = s.read(FILE);
  previousInstall(s, YAML.stringify({ advisors: [OLD] }));
  const before = snapshot(s.home);
  const dry = s.sn([...INSTALL, "--dry-run"]);
  ok(dry);
  assert.match(dry.out, /^ {2}- update advisor guidance \(WATCHDOG\.yml\)$/m);
  const verbose = s.sn([...INSTALL, "--dry-run", "--verbose"]);
  assert.match(verbose.out, /WATCHDOG\.yml/);
  assert.deepEqual(snapshot(s.home), before);

  ok(s.sn(INSTALL));
  assert.deepEqual(YAML.parse(s.read(FILE)), YAML.parse(current));
  ok(s.sn(["verify"]));
});

test("uninstall removes our entry, upgraded or not, and leaves nothing of a file install created", (t) => {
  for (const upgrade of [false, true]) {
    const s = sandbox(t);
    const before = snapshot(s.home);
    ok(s.sn(INSTALL));
    previousInstall(s, YAML.stringify({ advisors: [OLD] }));
    if (upgrade) ok(s.sn(INSTALL));
    ok(s.sn(["uninstall"]));
    assert.deepEqual(snapshot(s.home), before, `upgraded: ${upgrade}`);
  }
});

test("uninstall removes the new and the not yet upgraded entry from a file the user kept editing", (t) => {
  for (const entry of [NEW, OLD]) {
    const s = sandbox(t);
    const mine = { name: "mine", tools: ["read"] };
    const later = { name: "later", tools: ["grep"] };
    s.write(FILE, YAML.stringify({ advisors: [mine] }));
    ok(s.sn(INSTALL));
    assert.deepEqual(advisors(s), [mine, NEW]);
    s.write(FILE, YAML.stringify({ advisors: [mine, entry, later] }));
    ok(s.sn(["uninstall"]));
    assert.deepEqual(advisors(s), [mine, later]);
  }
});

test("uninstall keeps an entry the user edited after install, and says so", (t) => {
  const s = sandbox(t);
  ok(s.sn(INSTALL));
  const edited = YAML.stringify({ advisors: [{ ...NEW, tools: ["read"] }] });
  s.write(FILE, edited);
  const res = s.sn(["uninstall"]);
  ok(res);
  assert.match(res.out, /SUPER-NEMO entry already gone or edited; left as is/);
  assert.equal(s.read(FILE), edited);
});

test("uninstall reports an entry that install upgraded and the user edited afterwards, and leaves it", (t) => {
  const s = sandbox(t);
  s.write(FILE, YAML.stringify({ advisors: [OLD] }));   // there before the first install, so it is not ours to delete
  ok(s.sn(INSTALL));
  assert.deepEqual(advisors(s), [NEW]);
  const edited = YAML.stringify({ advisors: [{ ...NEW, tools: ["read"] }] });
  s.write(FILE, edited);
  const res = s.sn(["uninstall"]);
  ok(res);
  assert.match(res.out, /SUPER-NEMO entry already gone or edited; left as is/);
  assert.equal(s.read(FILE), edited);
});

test("an existing installation whose entry the user edited aborts re-install without changes", (t) => {
  const s = sandbox(t);
  ok(s.sn(INSTALL));
  s.write(FILE, YAML.stringify({ advisors: [{ ...OLD, model: "alpha/big" }] }));
  const before = snapshot(s.home);
  const res = s.sn(INSTALL);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /advisor named SUPER-NEMO already exists and differs/);
  assert.deepEqual(snapshot(s.home), before);
});

// Turns the finished upgrade into one that was interrupted after writing WATCHDOG.yml; previous is the manifest before it.
function interrupt(s, previous, before) {
  const m = s.manifest();
  const dir = "backups/2000-01-01T00-00-00-000Z";
  fs.mkdirSync(path.join(s.snHome, "state", dir), { recursive: true });
  fs.writeFileSync(path.join(s.snHome, "state", dir, FILE), before);
  const file = { kind: "watchdogYml", path: s.file(FILE), existed: true, backup: `${dir}/${FILE}`, backupHash: sha(before), afterHash: sha(s.read(FILE)) };
  fs.writeFileSync(s.manifestPath, JSON.stringify({ ...m, status: "pending", txn: { backupDir: dir, files: [file], symlinks: [], removedLinks: [], dirs: [], previous } }));
}

test("rolling back an interrupted upgrade restores the previous entry, and keeps what the user wrote afterwards", (t) => {
  const mine = { name: "mine", tools: ["read"] };
  const later = { name: "later", tools: ["grep"] };
  for (const editedAfter of [false, true]) {
    const s = sandbox(t);
    s.write(FILE, YAML.stringify({ advisors: [mine] }));
    ok(s.sn(INSTALL));
    const old = `# mine\n${YAML.stringify({ advisors: [mine, OLD] })}`;
    previousInstall(s, old);
    const previous = s.manifest();
    ok(s.sn(INSTALL));
    assert.deepEqual(advisors(s), [mine, NEW]);
    interrupt(s, previous, old);
    if (editedAfter) {
      const doc = YAML.parseDocument(s.read(FILE));
      doc.get("advisors").add(doc.createNode(later));
      s.write(FILE, doc.toString());
    }
    const res = s.sn(["status"]);
    ok(res);
    assert.match(res.out, /interrupted install; rolling it back/);
    if (editedAfter) {
      assert.deepEqual(advisors(s), [mine, OLD, later]);
      assert.match(s.read(FILE), /^# mine\n/);
    } else assert.equal(s.read(FILE), old);
    assert.equal(s.manifest().status, "installed");
    ok(s.sn(INSTALL));
    assert.ok(advisors(s).some((a) => a.scope === "subagent"), "the upgrade can be applied again");
  }
});

test("rolling back an interrupted first install puts an entry that was already there back to its previous version", (t) => {
  const s = sandbox(t);
  s.write(FILE, YAML.stringify({ advisors: [OLD] }));
  ok(s.sn(INSTALL));
  const m = s.manifest();
  const files = Object.entries(m.files).map(([kind, f]) => ({ kind, path: f.path, existed: !f.created, backup: f.backup, backupHash: f.backupHash, afterHash: f.postHash }));
  const txn = { backupDir: path.posix.dirname(m.files.watchdogYml.backup), files, symlinks: m.symlinks.map((p) => ({ path: p, previous: null })), dirs: m.createdDirs, previous: null };
  fs.writeFileSync(s.manifestPath, JSON.stringify({ ...m, status: "pending", txn }));
  s.write(FILE, `${s.read(FILE)}# written later\n`);
  ok(s.sn(["status"]));
  assert.deepEqual(advisors(s), [OLD]);
  assert.match(s.read(FILE), /# written later/);
  assert.ok(!fs.existsSync(s.manifestPath));
});
