import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { REVIEWERS } from "../lib/gate.mjs";
import { REPO } from "./helpers.mjs";

const ROUTER = path.join(REPO, "skills", "super-nemo", "SKILL.md");

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : e.isFile() && e.name.endsWith(".md") ? [p] : [];
  });
}

// skill://<name>[/<file>] references in a prompt file, without trailing punctuation.
function references(file) {
  const text = fs.readFileSync(file, "utf8");
  return [...text.matchAll(/skill:\/\/([a-z0-9-]+)((?:\/[\w.-]+)*)/g)].map((m) => ({ skill: m[1], file: m[2].replace(/^\//, "").replace(/\.$/, "") }));
}

const PROMPTS = [...files(path.join(REPO, "skills")), ...files(path.join(REPO, "agents")), ...files(path.join(REPO, "blocks"))];

test("the super-nemo router stays at most 12 KB", () => {
  const size = fs.statSync(ROUTER).size;
  assert.ok(size <= 12 * 1024, `skills/super-nemo/SKILL.md is ${size} bytes`);
});

test("every skill:// reference in skills, agents and the AGENTS block resolves to a shipped file", () => {
  const broken = [];
  let checked = 0;
  for (const prompt of PROMPTS) {
    for (const ref of references(prompt)) {
      checked++;
      const target = ref.file ? path.join(REPO, "skills", ref.skill, ref.file) : path.join(REPO, "skills", ref.skill, "SKILL.md");
      if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) broken.push(`${path.relative(REPO, prompt)}: skill://${ref.skill}${ref.file ? `/${ref.file}` : ""}`);
    }
  }
  assert.ok(checked > 0);
  assert.deepEqual(broken, []);
});

// The files of the super-nemo skill that references lead to from this one.
function reachable(from) {
  const seen = new Set();
  const queue = [from];
  while (queue.length) {
    for (const ref of references(queue.shift())) {
      if (ref.skill !== "super-nemo" || !ref.file) continue;
      const target = path.join(path.dirname(ROUTER), ref.file);
      if (!seen.has(target) && fs.existsSync(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return seen;
}

test("every on-demand file of the super-nemo skill is reachable from the router", () => {
  const dir = path.dirname(ROUTER);
  const seen = reachable(ROUTER);
  const direct = new Set(references(ROUTER).filter((r) => r.skill === "super-nemo" && r.file).map((r) => r.file));
  const topLevel = fs.readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "SKILL.md");
  assert.ok(topLevel.length > 0);
  assert.deepEqual(topLevel.filter((f) => !direct.has(f)), [], "the router links every on-demand file itself");
  const unreachable = files(dir).filter((f) => f !== ROUTER && !seen.has(f)).map((f) => path.relative(dir, f));
  assert.deepEqual(unreachable, []);
});

test("critical.md leads to every file of the CRITICAL process; the router itself links none of them", () => {
  const dir = path.dirname(ROUTER);
  const rules = files(path.join(dir, "critical"));
  assert.ok(rules.length > 0);
  const seen = reachable(path.join(dir, "critical.md"));
  assert.deepEqual(rules.filter((f) => !seen.has(f)).map((f) => path.relative(dir, f)), []);
  assert.deepEqual(references(ROUTER).filter((r) => r.skill === "super-nemo" && r.file.startsWith("critical/")), [], "LIGHT and NORMAL runs are not sent there");
});

test("the quality and QA review skills hold a part per process, and a task that names no mode gets the CRITICAL one", () => {
  for (const name of ["nemo-quality-review", "nemo-qa-review"]) {
    const text = fs.readFileSync(path.join(REPO, "skills", name, "SKILL.md"), "utf8");
    const [intro, ...parts] = text.split(/^## /m);
    assert.deepEqual(parts.map((p) => p.split("\n")[0]), ["LIGHT and NORMAL", "CRITICAL"], name);
    for (const p of parts) assert.match(p, /FIX_REQUIRED/, `${name}: each part is a whole review, with its verdicts`);
    assert.match(intro, /CRITICAL, or no mode named: apply the second part only\./, name);
  }
});

test("no advisor runs in the main session or on nemo-implementer; the critical implementer has one", () => {
  const roster = YAML.parse(fs.readFileSync(path.join(REPO, "watchdog", "WATCHDOG.yml"), "utf8")).advisors;
  assert.deepEqual(roster.map((a) => [a.name, a.scope]), [["SUPER-NEMO", "subagent"]]);
  const front = (name) => YAML.parse(/^---\n([\s\S]*?)\n---/.exec(fs.readFileSync(path.join(REPO, "agents", `${name}.md`), "utf8"))[1]);
  assert.ok(!Object.hasOwn(front("nemo-implementer"), "advisor"));
  assert.equal(front("nemo-implementer-critical").advisor, "@advisor-critical");
});

test("agents autoload only shipped skills and every gated reviewer is a shipped agent", () => {
  const agents = files(path.join(REPO, "agents"));
  for (const file of agents) {
    const front = /^---\n([\s\S]*?)\n---/.exec(fs.readFileSync(file, "utf8"))?.[1] ?? "";
    const autoload = /^autoloadSkills:\s*\[([^\]]*)\]/m.exec(front)?.[1];
    for (const name of (autoload ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
      assert.ok(fs.existsSync(path.join(REPO, "skills", name, "SKILL.md")), `${path.basename(file)} autoloads ${name}`);
    }
  }
  const shipped = new Set(agents.map((f) => path.basename(f, ".md")));
  for (const reviewer of REVIEWERS) assert.ok(shipped.has(reviewer), `${reviewer} is gated but not shipped`);
});
