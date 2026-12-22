import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createContext } from "../lib/context.mjs";
import { loadPlanningAssets } from "../lib/planning.mjs";

// Discovery must remain read-only: do not activate/install the extension or inspect
// the user's active OMP configuration just to enumerate shipped capabilities.
test("read-only discovery exposes the planning skill and extension without installing upstream tooling", (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sn-plan-discovery-")));
  const keys = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home; process.env.USERPROFILE = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, "isolated-agent");
  delete process.env.OMP_PROFILE; delete process.env.PI_PROFILE;
  const context = createContext();
  assert.equal(context.home, home);
  assert.ok(context.names.skills.includes("nemo-planning"));
  assert.ok(context.names.skills.includes("super-nemo"));
  assert.ok(context.names.agents.includes("nemo-tester"));
  const planningLink = context.symlinks.find((entry) => entry.path === path.join(context.agentDir, "skills", "nemo-planning"));
  assert.deepEqual(planningLink, { path: path.join(home, "isolated-agent", "skills", "nemo-planning"), target: path.join(context.repo, "skills", "nemo-planning") });
  assert.deepEqual(context.symlinks.find((entry) => entry.path === path.join(context.agentDir, "extensions", "super-nemo.js")), { path: path.join(home, "isolated-agent", "extensions", "super-nemo.js"), target: path.join(context.repo, "extensions", "super-nemo.js") });
  // The capability is usable from the checkout before any links/config exist.
  for (const stage of ["bmad", "gsd"]) {
    const templates = loadPlanningAssets(stage);
    assert.equal(templates.length, 2);
    for (const item of templates) assert.equal(item.text, fs.readFileSync(path.join(planningLink.target, "upstream", item.source.file), "utf8"));
  }
  assert.equal(context.names.skills.some((name) => /^(gsd-pi|bmad-method|gsd-core)$/.test(name)), false);
  assert.deepEqual(fs.readdirSync(home), [], "discovery must not write config, state, links, installers, or model settings");
});
