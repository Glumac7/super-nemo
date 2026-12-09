#!/usr/bin/env node
// Prints the before/after deltas of two smoke.sh --metrics files.
import fs from "node:fs";

const USAGE = "usage: compare.mjs <before.json> <after.json>";
if (process.argv.length !== 4) {
  console.error(USAGE);
  process.exit(2);
}

function load(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not a metrics object");
    return data;
  } catch (err) {
    console.error(`cannot read ${file}: ${err.message}`);
    process.exit(1);
  }
}

const [before, after] = process.argv.slice(2).map(load);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const show = (v) => (v === null || v === undefined ? "n/a" : typeof v === "number" ? String(Math.round(v * 10000) / 10000) : String(v));

function delta(a, b) {
  const x = num(a);
  const y = num(b);
  if (x === null || y === null) return a === b ? "" : "changed";
  const d = Math.round((y - x) * 10000) / 10000;
  const pct = x === 0 ? "" : ` (${d >= 0 ? "+" : ""}${Math.round(((y - x) / x) * 1000) / 10}%)`;
  return d === 0 ? "0" : `${d > 0 ? "+" : ""}${d}${pct}`;
}

// Metrics without a source ran the installed copy; a --source run names its checkout's HEAD and whether it was dirty.
const source = (m) => (m.source ? `${m.source.head ?? "unknown HEAD"}${m.source.dirty ? " (dirty)" : ""}` : "installed");
const rows = [
  ["mode", before.mode, after.mode],
  ["source", source(before), source(after)],
  ["passed", before.passed, after.passed],
  ["wall seconds", before.wallSeconds, after.wallSeconds],
  ["task calls", before.taskCalls, after.taskCalls],
  ["agents spawned", before.spawned, after.spawned],
  ["tool calls (main)", before.toolCalls?.main, after.toolCalls?.main],
  ["tool calls (all sessions)", before.toolCalls?.total, after.toolCalls?.total],
  ["tokens input", before.tokens?.input, after.tokens?.input],
  ["tokens output", before.tokens?.output, after.tokens?.output],
  ["tokens cache read", before.tokens?.cacheRead, after.tokens?.cacheRead],
  ["tokens cache write", before.tokens?.cacheWrite, after.tokens?.cacheWrite],
  ["tokens total", before.tokens?.total, after.tokens?.total],
  ["cost", before.cost, after.cost],
];
const names = [...new Set([...Object.keys(before.agents ?? {}), ...Object.keys(after.agents ?? {})])].sort();
for (const name of names) rows.push([`agent ${name}`, before.agents?.[name] ?? 0, after.agents?.[name] ?? 0]);

const table = [["metric", "before", "after", "delta"], ...rows.map(([label, a, b]) => [label, show(a), show(b), delta(a, b)])];
const widths = table[0].map((_, i) => Math.max(...table.map((r) => r[i].length)));
const line = (r) => `| ${r.map((c, i) => c.padEnd(widths[i])).join(" | ")} |`;
console.log([line(table[0]), line(widths.map((w) => "-".repeat(w))), ...table.slice(1).map(line)].join("\n"));
if (before.mode !== after.mode) console.log(`\nwarning: the runs used different modes (${before.mode} vs ${after.mode}); the deltas are not comparable.`);
for (const [label, m] of [["before", before], ["after", after]]) {
  if (m.passed === false) console.log(`\n${label} run failed: ${(m.failures ?? []).join("; ") || "no reason recorded"}`);
}
