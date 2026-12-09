import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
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

test("every on-demand file of the super-nemo skill is reachable from the router", () => {
  const dir = path.dirname(ROUTER);
  const seen = new Set();
  const queue = [ROUTER];
  while (queue.length) {
    const file = queue.shift();
    for (const ref of references(file)) {
      if (ref.skill !== "super-nemo" || !ref.file) continue;
      const target = path.join(dir, ref.file);
      if (!seen.has(target) && fs.existsSync(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  const direct = new Set(references(ROUTER).filter((r) => r.skill === "super-nemo" && r.file).map((r) => r.file));
  assert.ok(direct.size >= 8, `the router links its on-demand files: ${[...direct]}`);
  const unreachable = files(dir).filter((f) => f !== ROUTER && !seen.has(f)).map((f) => path.relative(dir, f));
  assert.deepEqual(unreachable, []);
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
