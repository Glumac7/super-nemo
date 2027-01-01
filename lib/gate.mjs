// Mechanical SUPER-NEMO gates, loaded by extensions/super-nemo.js.
//
// SKILL.md describes ownership, review and publication rules in prose; this module enforces the
// parts OMP's extension API can check deterministically (ported from a Claude Code verify-gate):
//   - tool_call: secrets are never read; nemo-tester writes only test/fixture paths; nemo-implementer-critical
//     never writes tests; nemo-qa / nemo-performance bash stays read-only; sn publish / git push / gh pr create
//     wait for the review gate. After a final HUMAN_REVIEW_REQUIRED, the rest of the process allows only
//     sn publish, feature-branch pushes and draft PRs. Risky edits get a non-blocking security note.
//   - receipts: reviewer verdicts are captured from their structured `yield`, bound to a content
//     fingerprint (git tree) of the working tree.
//   - task: reviewers sent out while the diff needs a higher mode are refused once per code state.
//   - session_stop: a run with unreviewed changes is refused once per code state, with the missing
//     gates listed. The diff's own risk (lib/risk.mjs) sets a minimum mode the orchestrator cannot route below.
//   - tool_result: UI edits are linted with `impeccable detect` when it is installed.
// It is not a sandbox: shell heuristics can be bypassed by a determined agent.

import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sensitiveLines, sensitivePath, sqlFromValues, withoutRegexExec } from "./risk.mjs";

// ---------------------------------------------------------------- path classes

export const SENSITIVE_FILE = /(^|\/)(\.env(\.(?!example$|sample$|template$|dist$)[^/]*)?|[^/]*\.(pem|key|p12|pfx|keystore)|id_(rsa|ed25519|ecdsa)|\.npmrc|\.netrc|credentials(\.json)?)$/i;
export const TEST_PATH = /(^|\/)(tests?|__tests__|spec|specs|e2e)\/|(^|\/)test_[^/]*\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)Tests\//i;
const FIXTURE_PATH = /(^|\/)(fixtures?|__fixtures__|testdata|__snapshots__|__mocks__)\//i;
// Constructs worth a warning while editing; crypto and hash words are risk signals (risk.mjs), not mistakes.
const RISKY_EDIT = /\beval\(|\bexec\(|child_process|os\.system|shell\s*=\s*True|dangerouslySetInnerHTML|\.innerHTML\s*=|pickle\.loads?|yaml\.load\(|\brm\s+-rf/i;
export const ERROR_HANDLING = /\btry\b|\bcatch\b|\bexcept\b|\.catch\(|\brecover\(|unwrap_or|\|\|\s*true|\bfinally\b|\brescue\b|if err != nil/;
const REMOVED_GUARD = /\b(raise|throw|assert|deny|forbid|permission|authori[sz]e?|is_?admin|require|abort|validate|guard)\b/i;
const DOC = /\.(md|mdx|txt|rst|adoc|png|jpe?g|gif|webp|ico|pdf)$|(^|\/)(LICEN[CS]E|NOTICE|AUTHORS|CHANGELOG|CONTRIBUTING|CODEOWNERS)(\.\w+)?$/i;
const CONFIG = /(^|\/)(package(-lock)?\.json|pnpm-(lock|workspace)\.yaml|yarn\.lock|bun\.lockb?|tsconfig[^/]*\.json|jsconfig\.json|pyproject\.toml|setup\.(py|cfg)|requirements[^/]*\.txt|Pipfile(\.lock)?|poetry\.lock|uv\.lock|go\.(mod|sum)|Cargo\.(toml|lock)|Package\.(swift|resolved)|Makefile|Dockerfile[^/]*|docker-compose[^/]*|turbo\.json|nx\.json|vercel\.(json|ts)|\.nvmrc|[^/]*\.config\.[cm]?[jt]s|\.eslintrc[^/]*|\.babelrc|[^/]*\.(ya?ml|toml|tf|gradle|xcconfig|plist))$|(^|\/)\.github\/|(^|\/)migrations?\/|\.sql$/i;
const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb?|go\.sum|Package\.resolved|[^/]+\.lock)$/i;
// Extensions that hold text: a NUL byte in one (also UTF-16) means its lines cannot be read reliably.
const TEXT_SOURCE = /\.([cm]?[jt]sx?|vue|svelte|astro|html?|css|s[ac]ss|less|json[5c]?|ya?ml|toml|ini|cfg|conf|properties|xml|gradle|kts?|java|scala|groovy|swift|mm?|hh?|hpp|cc?|cpp|cxx|cs|vb|go|rs|pyi?|rb|erb|php|p[lm]|lua|jl|dart|exs?|erl|hs|clj|sql|graphql|proto|prisma|sh|bash|zsh|fish|ps1|psm1|bat|cmd|tf|tfvars|hcl|cmake|mk)$/i;
const UI_FILE = /\.(tsx|jsx|vue|svelte|astro|html|css|scss|sass|less)$/i;

export function category(p) {
  if (DOC.test(p)) return "docs";
  if (TEST_PATH.test(p) || FIXTURE_PATH.test(p)) return "test";
  if (CONFIG.test(p)) return "config";
  return "code";
}

// ---------------------------------------------------------------- tool inputs

const local = (p) => typeof p === "string" && p && !/^[a-z][a-z0-9+.-]*:\/\//i.test(p.replace(/^file:\/\//, ""))
  ? p.replace(/^file:\/\//, "").replace(/^\[([^#]+)#[^\]]*\]$/, "$1") : null;

const HASHLINE = /^\[([^\]#\n]+)#[^\]\n]*\]/gm;   // [path#TAG], the header above hashline operations such as MV <new path>
// Paths a write-capable tool call targets. `edit` names its files inside the patch text.
export function writeTargets(tool, input = {}) {
  const out = [];
  if (tool === "write") out.push(input.path);
  if (tool === "ast_edit") out.push(...(Array.isArray(input.paths) ? input.paths : []));
  if (tool === "edit") {
    if (typeof input.path === "string") out.push(input.path);
    if (Array.isArray(input.paths)) out.push(...input.paths);
    if (Array.isArray(input.edits)) out.push(...input.edits.map((e) => e?.rename));
    const text = typeof input.input === "string" ? input.input : "";
    for (const re of [/^@@:open[ \t]+(\S(?:.*\S)?)/gm, HASHLINE, /^\*\*\* (?:Add|Update|Delete|Edit) File:[ \t]+(\S(?:.*\S)?)/gm, /^\*\*\* Move to:[ \t]+(\S(?:.*\S)?)/gm,
      ...(text.search(HASHLINE) < 0 ? [] : [/^[ \t]*MV[ \t]+(\S(?:.*\S)?)/gm])]) {
      for (const m of text.matchAll(re)) out.push(m[1].replace(/^(["'])(.+)\1$/, "$2").trim());
    }
  }
  return [...new Set(out.map(local).filter(Boolean))];
}

// Paths whose *contents* a read-only tool call returns.
export function readTargets(tool, input = {}) {
  if (tool !== "read" && tool !== "grep") return [];
  const p = local(input.path);
  return p ? [p.replace(/:(raw|img|\d+(-\d+)?)$/, "").split("?")[0]] : [];
}

const words = (cmd) => cmd.split(/[\s;&|()<>"'`=]+/).filter(Boolean);
export const mentionsSecret = (cmd) => words(cmd).some((w) => SENSITIVE_FILE.test(w));

// ponytail: shell heuristics, not a parser; `node -e "a>b"` reads as a redirect. Good enough to stop
// a reviewer drifting into edits; a real sandbox would need OS-level isolation.
const WRITE_BASH = new RegExp([
  String.raw`(^|[;&|(]\s*|\s)(rm|mv|cp|mkdir|rmdir|touch|chmod|chown|ln|rsync|tee|truncate|dd|patch|install)\s`,
  String.raw`(^|[^0-9>=])>{1,2}\s*(?!\/dev\/null|&|=)[^\s>]`,
  String.raw`\bsed\s+(-[a-zA-Z]*i|--in-place)`,
  String.raw`\b(perl|ruby)\s+-[a-zA-Z]*i`,
  String.raw`\bgit(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|[^\s"']\S*)|-(?![Cc]\s)[\w-]+(?:=\S+)?)){0,8}\s+(add|commit|push|checkout|switch|reset|restore|apply|am|stash|rm|mv|clean|merge|rebase|cherry-pick|revert|tag)\b`,
  String.raw`\b(npm|pnpm|yarn|bun)\s+(i|install|add|remove|uninstall|update|up|link|publish|ci)\b`,
  String.raw`\bpip3?\s+install\b`,
].join("|"));
export const writesFiles = (cmd) => WRITE_BASH.test(cmd);
export const PUBLISH = /\bgit(?:\s+(?:-[Cc]\s+\S+|--?[\w-]+(?:=\S+)?))*\s+push\b|\bgh\s+pr\s+(create|ready|merge)\b/;
// gh api calls that can write: an explicit write method, any request-body flag, or GraphQL.
// A write method anywhere wins over a GET elsewhere in the command.
export function ghApiWrite(cmd) {
  if (!/\bgh\s+api\b/.test(cmd)) return false;
  if (/\bgraphql\b/.test(cmd) || /(-X|--method)[\s=]*(POST|PATCH|PUT|DELETE)\b/i.test(cmd)) return true;
  return !/(-X|--method)[\s=]*GET\b/i.test(cmd) && words(cmd).some((w) => /^(-[fF]|--field|--raw-field|--input)/.test(w));
}
// Quotes, backslashes and braces only regroup words for the shell; without them `sn "publish"` or `sn publ""ish` reads as written.
const shellText = (cmd) => cmd.replace(/\$(?=["'])/g, "").replace(/["'\\{}]/g, "");
// `sn publish` as a word anywhere (also `sn.mjs publish`); publishDir accepts only the exact shape below.
const SN_PUBLISH_WORD = /(?:^|[\s;&|(\/`,])sn(?:\.mjs)?\s+publish\b/;
// What the orchestrator's publication gate checks: a real push / PR command.
export const publishes = (cmd) => PUBLISH.test(cmd) || SN_PUBLISH_WORD.test(shellText(cmd)) || (ghApiWrite(cmd) && /\/pulls\b|graphql/.test(cmd))
  || (/\bgit\b/.test(cmd) && (/\b(send-pack|http-push)\b/.test(cmd) || /\balias\.[\w-]+=\S*push/.test(cmd)));
// Any word naming sn or sn.mjs with a later `publish` word.
const snPublishWords = (cmd) => {
  const w = shellText(cmd).split(/[\s;&|()<>`=,]+/).filter(Boolean);
  const i = w.findIndex((x) => ["sn", "sn.mjs"].includes(path.basename(x)));
  return i >= 0 && w.slice(i + 1).includes("publish");
};
// Subagents may never publish, so their test is broad: any git command naming push or a push plumbing
// command, git aliases (which can hide one), any gh api write and any sn publish.
export const subagentPublishes = (cmd) => publishes(cmd) || ghApiWrite(cmd) || snPublishWords(cmd)
  || (/\bgit\b/.test(cmd) && (words(cmd).some((w) => ["push", "send-pack", "http-push"].includes(w)) || /\balias\./.test(cmd)));
// The repository a publish command acts on, or null to refuse it. Only these exact shapes are accepted;
// anything else (wrappers, chains, expansion, gh api writes, -R/--repo) is refused rather than parsed:
//   git [-c key=value]... [-C <path>] push [plain args]
//   cd <path> && git [-c key=value]... push [plain args]
//   gh pr create|ready|merge [args, no -R/--repo, no chaining or substitution]
//   [cd <path> &&] <path>/sn publish [args, no chaining or substitution], where <path>/sn is an explicit launcher path
//     (absolute, ./, ../ or ~/) resolving to this checkout's launcher; a bare `sn` looked up on PATH is refused
const PATH_ARG = String.raw`("[\w.\/@+,: -]+"|'[\w.\/@+,: -]+'|[\w.\/@+,:-]+)`;
const GIT_PUSH = String.raw`git(?:\s+-c\s+[\w.-]+=[\w.\/@+,:=-]*)*` + "%C%" + String.raw`\s+push(?<args>(?:\s+[\w.\/@+,:=^~-]+)*)\s*`;
const SHAPES = [
  new RegExp(String.raw`^\s*` + GIT_PUSH.replace("%C%", String.raw`(?:\s+-C\s+` + PATH_ARG + ")?") + "$"),
  // cd only to an absolute or ./ ../ path: no "-", no CDPATH lookup.
  new RegExp(String.raw`^\s*cd\s+(?=["']?(?:\/|\.\.?\/))` + PATH_ARG + String.raw`\s*&&\s*` + GIT_PUSH.replace("%C%", "") + "$"),
];
// gh pr create|ready|merge with plain words or quoted text free of $, backticks, backslashes, <, > and parentheses.
const GH_WORD = String.raw`(?:[\w.\/@+,:=#%-]+|"[^"$` + "`" + String.raw`\\<>()]*"|'[^'$` + "`" + String.raw`\\<>()]*')`;
const GH_PR = new RegExp(String.raw`^\s*gh\s+pr\s+(create|ready|merge)(?:\s+` + GH_WORD + String.raw`)*\s*$`);
// The launcher is named by an explicit path (absolute, ./, ../ or ~/), never looked up on PATH.
const SN_PUBLISH = new RegExp(String.raw`^\s*(?:cd\s+(?=["']?(?:\/|\.\.?\/))` + PATH_ARG + String.raw`\s*&&\s*)?(?<sn>(?:~\/|\.\.?\/|\/)(?:[\w.\/@+,:-]*\/)?sn)\s+publish(?<args>(?:\s+` + GH_WORD + String.raw`)*)\s*$`);
const OWN_SN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "sn");
// Whether the launcher path a command names is this checkout's sn, so a look-alike script cannot borrow the
// draft-only exemption. The path is resolved as the kernel does (symlinks before `..`), not normalized first.
function ownSn(word, dir) {
  const raw = word.startsWith("~/") ? os.homedir() + word.slice(1) : word.startsWith("/") ? word : `${dir}/${word}`;
  try {
    fs.accessSync(raw, fs.constants.X_OK);
    return fs.statSync(raw).isFile() && fs.realpathSync.native(raw) === fs.realpathSync.native(OWN_SN);
  } catch {
    return false;
  }
}
export function publishDir(cmd, cwd) {
  if (/[\n\r\f\v]/.test(cmd)) return null;   // one command per line; \s in the shapes would otherwise span lines
  let arg;
  const sn = SN_PUBLISH.exec(cmd);
  if (sn) {
    arg = sn[1]?.replace(/^["']|["']$/g, "");
    if (!ownSn(sn.groups.sn, path.resolve(cwd ?? ".", arg ?? "."))) return null;
  } else if (/^\s*gh\b/.test(cmd)) {
    // gh acts on the repository a URL or -R/--repo/GH_REPO names, not this one: refuse those too.
    if (!GH_PR.test(cmd) || /(^|[\s"'])(-[A-Za-z]*R|--repo)|GH_REPO|https?:\/\/|github\.com\/|[\w.-]+\/[\w.-]+#\d/i.test(cmd)) return null;
  } else {
    const m = SHAPES.map((re) => re.exec(cmd)).find(Boolean);
    if (!m) return null;
    arg = m[1]?.replace(/^["']|["']$/g, "");
  }
  const dir = arg ? path.resolve(cwd ?? ".", arg) : cwd;
  if (!dir || !fs.existsSync(dir)) return null;
  return /(^|\/)\.git(\/|$)/i.test(dir) ? null : dir;   // inside .git the repository would not be seen
}

// Whether a `gh pr create` command accepted by publishDir opens a draft. Strict on purpose: the first argument is
// an unquoted --draft or -d (so never another flag's value), and no later word assigns the draft flag again.
function opensDraft(cmd) {
  const args = (cmd.match(new RegExp(GH_WORD, "g")) ?? []).slice(3);
  return ["--draft", "-d"].includes(args[0])
    && !args.slice(1).some((w) => /^--draft=|^-[^-]*d[^=]*=/.test(/^["']/.test(w) ? w.slice(1, -1) : w));
}

// Whether the arguments of an `sn publish` accepted by publishDir leave origin as its remote. Each shell word is one
// GH_WORD (plain, or wholly quoted with nothing to expand), so unquoting is literal. sn's parseArgs (strict) has no
// abbreviations, short or negated forms of --remote, takes its value inline (--remote=<v>) or from the next word (never
// an option-like one), and keeps the last of repeated --remote. So every --remote word, and the word after a bare
// --remote, must read origin; a --remote with no value is refused.
function snToOrigin(args) {
  const w = (args.match(new RegExp(GH_WORD, "g")) ?? []).map((x) => (/^["']/.test(x) ? x.slice(1, -1) : x));
  return w.every((x, i) => (x === "--remote" ? w[i + 1] === "origin" : !x.startsWith("--remote=") || x === "--remote=origin"));
}

// Whether a push accepted by publishDir can only update a feature branch: no -c config, only plain options, only
// branches as sources and destinations (tag pushes can trigger deploys), and no destination that is main, master or
// origin's default branch (refs/remotes/origin/HEAD). Unclear is refused.
const PUSH_OPTS = new Set(["-u", "--set-upstream", "-q", "--quiet", "-v", "--verbose"]);
const gitConfig = (dir, args) => {
  try { return git(dir, ["config", ...args]); } catch (e) { if (e.status === 1) return ""; throw e; }   // 1: not set
};
function featurePush(dir, cmd) {
  const args = SHAPES.map((re) => re.exec(cmd)).find(Boolean)?.groups.args.split(/\s+/).filter(Boolean);
  if (!args || /\bgit\s+-c\s/.test(cmd) || args.some((a) => a.startsWith("-") && !PUSH_OPTS.has(a))) return false;
  // Configured push refspecs pick the destination of a bare <src> or of no refspec; mirroring pushes everything.
  if (gitConfig(dir, ["--get-regexp", String.raw`^remote\..*\.(push|mirror)$`])) return false;
  if (gitConfig(dir, ["--bool", "--get", "push.followTags"]) === "true") return false;
  // Recursing into submodules pushes other repositories, whose default branch is not checked.
  if (!["", "no", "check"].includes(gitConfig(dir, ["--get", "push.recurseSubmodules"]))) return false;
  if (gitConfig(dir, ["--bool", "--get", "submodule.recurse"]) === "true") return false;
  const origin = git(dir, ["for-each-ref", "--format=%(symref:short)", "refs/remotes/origin/HEAD"]);
  if (!origin.startsWith("origin/")) return false;
  const kept = new Set(["main", "master", "HEAD", "@", origin.slice("origin/".length)]);
  // The branch a destination names, or "" (refused) for tags and other namespaces.
  const branchOf = (ref) => {
    const b = ref.replace(/^(refs\/)?heads\//, "");
    return /^(refs|tags)\//.test(b) ? "" : b;
  };
  // A local name as git push resolves it, symbolic refs followed: "refs/heads/x", "refs/tags/x", "HEAD" when
  // detached, "" for a commit; null (refused) when it does not resolve.
  const fullName = (r) => {
    try { return git(dir, ["rev-parse", "--verify", "--quiet", "--symbolic-full-name", r]); } catch (e) { if (e.status === 1) return null; throw e; }
  };
  const current = git(dir, ["branch", "--show-current"]);   // empty when detached
  const [remote, ...refspecs] = args.filter((a) => !a.startsWith("-"));
  // Only origin's default branch is known: other remotes and URLs are refused, also when configured.
  const config = (key) => gitConfig(dir, ["--get", key]);
  const target = remote ?? ((current && (config(`branch.${current}.pushRemote`) || config("remote.pushDefault") || config(`branch.${current}.remote`))) || "origin");
  if (target !== "origin") return false;
  // A remote group named origin would push to its member remotes.
  if (gitConfig(dir, ["--get-all", "remotes.origin"])) return false;
  if (refspecs.includes("tag")) return false;   // git's `tag <name>` shorthand pushes refs/tags/<name>
  const pushDefault = config("push.default");
  // A branch's upstream branch: none, one, or "" (refused) when several are configured.
  const upstreamOf = (branch) => {
    const merges = gitConfig(dir, ["--get-all", `branch.${branch}.merge`]).split("\n").filter(Boolean);
    return merges.length > 1 ? [""] : merges.map(branchOf);
  };
  let dsts;
  if (refspecs.length) {
    dsts = refspecs.flatMap((r) => {
      const i = r.indexOf(":");
      // Forced, a deletion, ":" (matching branches), or several ":" (git splits at the last one).
      if (r.startsWith("+") || i === 0 || i !== r.lastIndexOf(":")) return [""];
      const full = fullName(i < 0 ? r : r.slice(0, i));
      if (i >= 0) {
        // git matches an unqualified <dst> against remote refs, so "notes/x" reaches refs/notes/x.
        const dst = r.slice(i + 1);
        if (full === null || (full.startsWith("refs/") && !full.startsWith("refs/heads/"))) return [""];
        return [dst.includes("/") && !/^(refs\/)?heads\//.test(dst) ? "" : branchOf(dst)];
      }
      // A bare <src> must name a local branch literally (a symbolic branch resolves elsewhere and is refused);
      // with any push.default but simple or current, git may send it to its upstream branch.
      const literal = r === "HEAD" || r === "@" ? null : `refs/heads/${r.replace(/^refs\//, "").replace(/^heads\//, "")}`;
      if (!full?.startsWith("refs/heads/") || (literal && full !== literal)) return [""];
      const src = full.slice("refs/heads/".length);
      return ["", "simple", "current"].includes(pushDefault) ? [src] : [src, ...upstreamOf(src)];
    });
  } else {
    if (!current) return false;
    // push.default=matching could reach the default branch.
    if (!["", "simple", "current", "upstream"].includes(pushDefault)) return false;
    dsts = [current, ...upstreamOf(current)];
  }
  return dsts.every((d) => d && !kept.has(d));
}

export const READ_ONLY_BASH = new Set(["nemo-qa", "nemo-performance"]);
export const REVIEWERS = new Set(["nemo-quality", "nemo-qa", "nemo-security", "nemo-performance", "nemo-final-review", "nemo-failures"]);

// Per-call policy. agent: lowercase agent name ("" for the main session). rel maps a target to its
// repository-relative path, so a parent folder named "tests" does not make a file a test.
// Returns {block, reason} or null.
export function policy(agent, tool, input = {}, rel = (p) => p) {
  const deny = (reason) => ({ block: true, reason: `SUPER-NEMO gate: ${reason}` });
  for (const p of readTargets(tool, input)) {
    if (SENSITIVE_FILE.test(p)) return deny(`${p} may hold secrets; reading it is not allowed. Use its .example file or ask the user.`);
  }
  if (tool === "bash" && typeof input.command === "string") {
    const cmd = input.command;
    if (mentionsSecret(cmd)) return deny("this command touches a secrets file (.env, keys, credentials); not allowed.");
    if (READ_ONLY_BASH.has(agent) && writesFiles(cmd)) return deny(`${agent} is read-only: this command would change files or git state. Report what you need instead.`);
    if (agent && subagentPublishes(cmd)) return deny(`only the primary orchestrator may publish (push / PR); ${agent} may not.`);
  }
  const targets = writeTargets(tool, input);
  for (const p of targets.map(rel)) {
    if (SENSITIVE_FILE.test(p)) return deny(`${p} may hold secrets; writing it is not allowed.`);
    if (agent === "nemo-tester" && !(TEST_PATH.test(p) || FIXTURE_PATH.test(p))) {
      return deny(`nemo-tester may only write test or fixture paths; ${p} is not one. Report the needed production change to the orchestrator.`);
    }
    if (agent === "nemo-implementer-critical" && TEST_PATH.test(p)) {
      return deny(`${agent} owns production code; in CRITICAL, tests belong to nemo-tester (${p}). Hand the behavior to test to the orchestrator.`);
    }
  }
  return null;
}

// Non-blocking note for edits that add risky constructs.
export function securityNote(tool, input = {}, rel = (p) => p) {
  const text = tool === "write" ? input.content : tool === "edit" ? input.input : tool === "ast_edit" ? JSON.stringify(input) : null;
  if (typeof text !== "string") return null;
  const targets = writeTargets(tool, input).filter((p) => !TEST_PATH.test(rel(p)));
  if (!targets.length) return null;
  // In a patch the leading + marks an added line; in every other input it is code.
  const patch = tool === "edit" && !/^@@:open /m.test(text);
  const lines = text.split("\n").map((l) => (patch && l.startsWith("+") ? l.slice(1) : l));
  let hit = RISKY_EDIT.exec(withoutRegexExec(text))?.[0];
  for (let i = 0; !hit && i < lines.length; i++) hit = sqlFromValues(lines[i], lines[i + 1], lines[i - 1]);
  return hit ? `SUPER-NEMO security note: this edit to ${targets.join(", ")} adds \`${hit}\`. Make sure untrusted input cannot reach it (validate, escape, parameterize) and name it for the security review.` : null;
}

// ---------------------------------------------------------------- git state

function gitEnv(extra = {}) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...extra };   // C: callers match git's messages
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_PREFIX", "GIT_COMMON_DIR"]) delete env[k];
  if (!extra.GIT_INDEX_FILE) delete env.GIT_INDEX_FILE;
  return env;
}
// stderr is captured (never printed into OMP's terminal) and kept on the error for callers.
const git = (cwd, args, extra) => execFileSync("git", args, { cwd, env: gitEnv(extra), encoding: "utf8", maxBuffer: 64 << 20, timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }).trim();

// The repository holding dir (or its nearest existing ancestor); null only when it is not in one.
// Other git failures (git missing, timeout, safe.directory) throw, so callers can report them.
export function repoRoot(dir) {
  let d = path.resolve(dir);
  while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
  try {
    return git(d, ["rev-parse", "--show-toplevel"]);
  } catch (error) {
    // Not in a repository, or inside a .git directory (SUPER-NEMO's own $SN evidence lives there).
    if (/not a git repository|must be run in a work tree/i.test(String(error.stderr ?? ""))) return null;
    throw error;
  }
}

export function insideGitDir(dir) {
  try { return git(dir, ["rev-parse", "--git-dir"]) !== ""; } catch { return false; }
}

// Content fingerprint of the working tree (tracked + untracked, minus ignored) as a git tree id.
// Identical before and after a commit of the same content, so review receipts survive committing.
export function treeOf(root) {
  const gitDir = git(root, ["rev-parse", "--absolute-git-dir"]);
  const tmp = path.join(os.tmpdir(), `sn-gate-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    const index = fs.statSync(path.join(gitDir, "index"), { throwIfNoEntry: false });
    if (index) {
      fs.copyFileSync(path.join(gitDir, "index"), tmp);
      // Git re-reads files as new as the index. A newer copy would hide an edit of equal size made right after the index was
      // written; just below the original time (floating point must not round it up) only re-reads more.
      const time = (Math.floor(index.mtimeMs) - 1) / 1000;
      fs.utimesSync(tmp, time, time);
    }
    git(root, ["add", "-A"], { GIT_INDEX_FILE: tmp });
    return git(root, ["write-tree"], { GIT_INDEX_FILE: tmp });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Explicit diff options, so neither git settings nor .gitattributes can hide or recolor changed lines.
const DIFF = ["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M"];

// One record per changed file: {file, from (the old name of a rename), lines, opaque (git shows no lines for it)}.
function changedFiles(root, base, tree) {
  const fields = git(root, [...DIFF, "--numstat", "-z", base, tree]).split("\0");
  const out = [];
  for (let i = 0; i < fields.length; i++) {
    const record = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[i]);
    if (!record) continue;
    const [, plus, minus, name] = record;
    const from = name ? null : fields[++i];   // a rename has an empty name, then the old and the new one
    out.push({ file: name || fields[++i], from, lines: (Number(plus) || 0) + (Number(minus) || 0), opaque: plus === "-" });
  }
  return out;
}

// The added and removed lines of these files and the (up to 10) unchanged lines around each change (near), with their
// sign. File headers (+++, ---) come before a file's first @@.
function changedLines(root, base, tree, files) {
  const added = [];
  const removed = [];
  const near = [];
  let header = true;
  for (const l of (files.length ? git(root, [...DIFF, "--text", "-U10", base, tree, "--", ...files]) : "").split("\n")) {
    if (l.startsWith("diff --git ")) header = true;
    else if (l.startsWith("@@ ")) header = false;
    else if (!header && l.startsWith("+")) added.push(l);
    else if (!header && l.startsWith("-")) removed.push(l);
    else if (!header && l.startsWith(" ")) near.push(l);
  }
  return { added, removed, near };
}

// Whether a side of the change holds binary data by git's own test (a NUL in the first 8000 bytes), reading no more than that.
function isBinary(root, base, tree, { file, from }) {
  return [`${tree}:${file}`, `${base}:${from ?? file}`].some((blob) => {
    const res = spawnSync("git", ["cat-file", "blob", blob], { cwd: root, env: gitEnv(), maxBuffer: 8000, timeout: 20_000 });
    if (res.error && res.error.code !== "ENOBUFS") throw res.error;   // ENOBUFS: the limit above, with the first bytes in stdout
    if (res.status && !/does not exist|exists on disk|Not a valid object name/.test(String(res.stderr))) throw new Error(String(res.stderr).trim() || `git cat-file failed for ${blob}`);
    return res.stdout.includes(0);   // empty for the side of an added or deleted file that does not exist
  });
}

// Risk of the change between two trees, as the Claude Code verify-gate scores it.
export function assess(root, base, tree) {
  const isScored = (p) => ["code", "config"].includes(category(p));
  const changes = changedFiles(root, base, tree);
  // Only code and config lines carry risk: a test importing child_process or a doc saying "try" does not.
  // Real binaries have no lines to read; a text file that .gitattributes marks as binary or -diff does. Binary data in
  // a source or config file fails closed: its lines are read as far as possible and the file is reported.
  const isText = (p) => TEXT_SOURCE.test(p) || (category(p) === "config" && !LOCKFILE.test(p));
  const holdsText = (c) => isText(c.file) || Boolean(c.from && isText(c.from));
  const unreadable = [];
  const text = changes.filter((c) => {
    if (!isScored(c.file) && !(c.from && isScored(c.from))) return false;
    if (!c.opaque || !isBinary(root, base, tree, c)) return true;
    if (holdsText(c)) unreadable.push(c.file);
    return holdsText(c);
  });
  const names = (list) => list.flatMap((c) => (c.from ? [c.from, c.file] : [c.file])).filter(isScored);
  // Size counts the same files without generated lockfiles, so a thorough test never raises the mode.
  const sized = text.filter((c) => isScored(c.file) && !LOCKFILE.test(c.file));
  const hidden = changedLines(root, base, tree, names(sized.filter((c) => c.opaque)));   // numstat has no count for these
  const lines = sized.reduce((sum, c) => sum + c.lines, hidden.added.length + hidden.removed.length);
  const { added, removed, near } = changedLines(root, base, tree, names(text));
  // A `diff` attribute makes git show binary data as if it were text.
  if ([...added, ...removed].some((l) => l.includes("\0"))) {
    unreadable.push(...text.filter((c) => !c.opaque && holdsText(c) && isBinary(root, base, tree, c)).map((c) => c.file));
  }
  // Both names of a moved file count for its sensitivity, but it is one file.
  const moved = changes.flatMap((c) => c.from ?? []);
  return score([...changes.map((c) => c.file), ...moved], lines, added.join("\n"), removed.join("\n"), { moved, unreadable, near });
}

const listed = (paths) => `${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` and ${paths.length - 3} more` : ""}`;

// lines: changed lines of code and config files, without tests, docs and lockfiles. moved: the files that are old
// names. unreadable: source files whose lines cannot be read reliably. near: unchanged lines around the changes.
export function score(files, lines, added, removed, { moved = [], unreadable = [], near = [] } = {}) {
  const cats = Object.fromEntries(files.map((p) => [p, category(p)]));
  const code = files.filter((p) => cats[p] === "code" && !moved.includes(p));
  const config = files.filter((p) => cats[p] === "config");
  const changed = added + "\n" + removed;
  const errorHandling = ERROR_HANDLING.test(changed);
  const critical = sensitiveLines(added.split("\n"), removed.split("\n"), near);
  if (unreadable.length) critical.unshift(`binary data (a NUL byte) in source files: ${listed(unreadable)}`);
  const paths = files.filter((p) => SENSITIVE_FILE.test(p) || (["code", "config"].includes(cats[p]) && sensitivePath(p)));
  if (paths.length) critical.unshift(`security-sensitive paths: ${listed(paths)}`);
  if (critical.length) return { floor: "CRITICAL", reasons: critical, errorHandling, files };
  const normal = [];
  if (config.length) normal.push("build/config/manifest change");
  if (REMOVED_GUARD.test(removed)) normal.push("a guard, check or error path was removed or changed");
  if (lines > 400 || code.length > 15) normal.push(`large change (${lines} lines, ${code.length} code files)`);
  else if (code.length && (lines > 50 || code.length > 2)) normal.push(`${code.length} code files, ${lines} changed lines`);
  if (normal.length) return { floor: "NORMAL", reasons: normal, errorHandling, files };
  return { floor: "LIGHT", reasons: [code.length ? "small change" : "tests/docs only"], errorHandling, files };
}

// ---------------------------------------------------------------- the gate

const RANK = { LIGHT: 0, NORMAL: 1, CRITICAL: 2 };
const higher = (a, b) => (RANK[a] >= RANK[b] ? a : b);

export function modeFromSpawns(spawned) {
  if (["nemo-implementer-critical", "nemo-security", "nemo-performance"].some((a) => spawned.has(a))) return "CRITICAL";
  if (["nemo-implementer", "nemo-tester", "nemo-qa", "nemo-final-review"].some((a) => spawned.has(a))) return "NORMAL";
  return "LIGHT";
}

// Agents a mode needs. latest: their last verdict counts; current: the verdict must be on exactly this code state;
// spawned: they give no verdict the gate can read, so it only checks that they were started.
export function required(mode, errorHandling) {
  if (mode === "LIGHT") return { latest: ["nemo-quality"], current: [], spawned: [] };
  const latest = ["nemo-quality", "nemo-qa"];
  if (mode === "CRITICAL") latest.push("nemo-security", "nemo-performance");
  if (errorHandling) latest.push("nemo-failures");
  return mode === "CRITICAL"
    ? { latest, current: ["nemo-final-review"], spawned: ["reviewer", "nemo-tester"] }
    : { latest, current: [], spawned: ["reviewer"] };
}

// These reviewers apply looser rules below CRITICAL, so a PASS they gave there does not count in CRITICAL.
const RULES_PER_MODE = new Set(["nemo-quality", "nemo-qa"]);

// What still blocks this code state. run: {base, spawned:Set, receipts:[{agent, verdict, tree, mode}]}, mode being the
// run's when the reviewer was started; risk from assess().
// LIGHT needs nemo-quality to have run. NORMAL/CRITICAL need every specialist's latest verdict to be PASS (SKILL.md
// re-runs only failed reviewers), and a review of exactly this code state: in NORMAL one of those PASS verdicts, in
// CRITICAL nemo-final-review PASS or HUMAN_REVIEW_REQUIRED. They also need the agents required() lists as spawned, and
// there an optional reviewer that ran also blocks with FIX_REQUIRED.
// A verdict on the unchanged base (a plan pre-review) reviews no change; there only FIX_REQUIRED counts.
export function missing(run, risk, tree) {
  const chosen = modeFromSpawns(run.spawned);
  const mode = higher(chosen, risk.floor);
  const out = [];
  if (RANK[risk.floor] > RANK[chosen]) out.push(`risk floor: the diff needs ${risk.floor} (${risk.reasons.join("; ")}), but the run used ${chosen}`);
  const last = (a) => run.receipts.findLast((r) => r.agent === a && (r.tree !== run.base || (mode !== "LIGHT" && r.verdict === "FIX_REQUIRED")));
  const req = required(mode, risk.errorHandling);
  for (const a of req.latest) {
    const r = last(a);
    if (!r) out.push(`${a}: no verdict yet`);
    else if (mode !== "LIGHT" && r.verdict !== "PASS") out.push(`${a}: last verdict ${r.verdict}`);
    else if (mode === "CRITICAL" && r.mode !== "CRITICAL" && RULES_PER_MODE.has(a)) out.push(`${a}: its PASS was given under the rules of a lower mode; re-run it as a CRITICAL review`);
  }
  for (const a of req.current) {
    const r = last(a);
    if (!r) out.push(`${a}: no verdict yet`);
    else if (r.verdict !== "PASS" && r.verdict !== "HUMAN_REVIEW_REQUIRED") out.push(`${a}: last verdict ${r.verdict}`);
    else if (r.tree !== tree) out.push(`${a}: ${r.verdict} was for an earlier code state; review the current one`);
  }
  if (mode === "LIGHT") return { mode, items: out };
  for (const a of req.spawned) if (!run.spawned.has(a)) out.push(`${a}: has not run`);
  if (mode === "NORMAL" && req.latest.every((a) => last(a)?.verdict === "PASS") && !req.latest.some((a) => last(a).tree === tree)) {
    out.push(`every PASS was for an earlier code state; re-run one of ${req.latest.join(", ")} on the current one`);
  }
  for (const a of REVIEWERS) {
    if (!req.latest.includes(a) && !req.current.includes(a) && last(a)?.verdict === "FIX_REQUIRED") out.push(`${a}: last verdict FIX_REQUIRED`);
  }
  return { mode, items: out };
}

// Finds a reviewer verdict in a structured payload (yield input or task result data); OMP structured yields carry `data` as a JSON string.
export function findVerdict(v, depth = 0) {
  if (depth > 4) return null;
  if (typeof v === "string") {
    if (depth > 1) return null;
    let parsed;
    try {
      parsed = JSON.parse(v);
    } catch {
      return null;
    }
    return findVerdict(parsed, depth + 1);
  }
  if (!v || typeof v !== "object") return null;
  if (["PASS", "FIX_REQUIRED", "HUMAN_REVIEW_REQUIRED"].includes(v.verdict)) return v.verdict;
  for (const x of Object.values(v)) {
    const found = findVerdict(x, depth + 1);
    if (found) return found;
  }
  return null;
}

// ---------------------------------------------------------------- OMP wiring

const agentName = (ctx) => (ctx?.agent?.kind === "sub" ? String(ctx.agent.name ?? "").toLowerCase() : "");
const errText = (e) => String(e?.stderr || e?.message || e).trim().split("\n")[0];

// repo root -> {root, base, spawned, modes (agent -> the run's mode when it last started), receipts, lastTree}.
// Module level on purpose: OMP calls the extension factory again for every subagent session, and only module state is
// shared between them.
// ponytail: in memory only; after an OMP restart the gate starts a fresh run (it blocks at most once per code state).
const RUNS = new Map();
// Session state per runs map, shared by every register() call on it (a worktree is often first written by a
// spawned agent's own session). Lasts for the process and only raises requirements:
//   spawned: nemo-* and reviewer names spawned so far, seeded into runs created later;
//   batch: the agents of the main session's latest accepted `task` call. They start one by one but belong together.
//   draftOnly: a final HUMAN_REVIEW_REQUIRED on changed code was recorded; never cleared.
//   yielded: "<agent id> <verdict>" -> what receipt() returned when the reviewer yielded; its task result later only
//     passes on the problem, once, because the yield told it to the reviewer and not to the orchestrator.
//   lastYield: "<agent> <verdict>" -> the same for the latest such yield. A task result that cannot be matched by id is
//     recorded for the code and mode of that yield, never for whatever they are by the time it arrives.
const SESSIONS = new WeakMap();

// Where unpushed work starts when no run saw it being made: the upstream, else origin's default branch,
// else the empty tree (everything counts as unreviewed). Only a missing ref is a miss; other git errors throw.
const MISSING_REF = /no upstream|not a valid object name|unknown revision|ambiguous argument|no such branch|bad revision/i;
export function publishBase(root) {
  for (const ref of ["@{upstream}", "origin/HEAD"]) {
    try {
      return git(root, ["rev-parse", `${git(root, ["merge-base", "HEAD", ref])}^{tree}`]);
    } catch (error) {
      if (!MISSING_REF.test(String(error.stderr ?? "")) && error.status !== 1) throw error;   // merge-base exits 1 when unrelated
    }
  }
  return execFileSync("git", ["hash-object", "-t", "tree", "--stdin"], { cwd: root, env: gitEnv(), input: "", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

export function register(pi, { runs = RUNS, impeccable = findImpeccable() } = {}) {
  const fresh = (root, base, spawned = []) => ({ root, base, spawned: new Set(spawned), modes: new Map(), receipts: [] });
  if (!SESSIONS.has(runs)) SESSIONS.set(runs, { spawned: new Set(), batch: [], draftOnly: false, yielded: new Map(), lastYield: new Map() });
  const session = SESSIONS.get(runs);
  const refused = new Set();   // code states the stop gate already reported
  const runFor = (dir, start) => {
    for (const [r] of runs) if (!fs.existsSync(r)) runs.delete(r);   // a removed worktree is no longer gated
    const root = dir && repoRoot(dir);
    if (!root) return null;
    if (!runs.has(root) && start) runs.set(root, fresh(root, typeof start === "function" ? start(root) : treeOf(root), session.spawned));
    return runs.get(root) ?? null;
  };
  const relTo = (cwd) => (p) => {
    const abs = path.resolve(cwd ?? ".", p);
    const root = repoRoot(path.dirname(abs));
    return path.relative(root ?? cwd ?? path.dirname(abs), abs);
  };
  // Open items for a run; a passing state starts a new run, so old verdicts never satisfy a later task.
  const evaluate = (run) => {
    const tree = treeOf(run.root);
    run.lastTree = tree;
    let state = { tree, mode: "LIGHT", items: [] };
    if (tree !== run.base) {
      const risk = assess(run.root, run.base, tree);
      if (!risk.files.every((p) => category(p) === "docs")) state = { tree, ...missing(run, risk, tree) };
    }
    if (!state.items.length && tree !== run.base) {
      runs.set(run.root, { ...fresh(run.root, tree), lastTree: tree });
      for (const a of required("CRITICAL").spawned) session.spawned.delete(a);   // their work belongs to the task that just passed
    }
    return state;
  };
  // Every repository this session changed: a second repo or worktree is gated too.
  const openItems = () => [...runs.values()].filter((run) => fs.existsSync(run.root)).flatMap((run) => {
    const state = evaluate(run);
    return state.items.length ? [`${path.basename(run.root)} (${state.mode}):\n- ${state.items.join("\n- ")}`] : [];
  });
  const agentsOf = (input) => [input, ...(Array.isArray(input.tasks) ? input.tasks : [])].map((t) => String(t?.agent ?? "").toLowerCase());
  // Why a `task` call should not send reviewers yet: the diff needs a higher mode than the agents spawned so far and in
  // this call show, so their reviews would have to be repeated. Said once per code state; null when there is nothing to say.
  const early = new Set();
  const tooEarly = (input) => {
    const called = agentsOf(input);
    if (!called.some((a) => REVIEWERS.has(a))) return null;
    for (const run of runs.values()) {
      const tree = fs.existsSync(run.root) ? treeOf(run.root) : run.base;
      if (tree === run.base || early.has(`${run.root} ${tree}`)) continue;
      const risk = assess(run.root, run.base, tree);
      const chosen = modeFromSpawns(new Set([...run.spawned, ...called]));
      if (RANK[risk.floor] <= RANK[chosen] || risk.files.every((p) => category(p) === "docs")) continue;
      early.add(`${run.root} ${tree}`);
      const req = required(risk.floor, risk.errorHandling);
      const add = [...req.latest, ...req.spawned.filter((a) => !run.spawned.has(a))].filter((a) => !called.includes(a)).join(" and ");
      return `SUPER-NEMO gate: the diff in ${path.basename(run.root)} needs ${risk.floor} (${risk.reasons.join("; ")}), but this run is ${chosen}. Reviews now would have to be repeated: ${risk.floor === "CRITICAL"
        ? "meet the CRITICAL requirements first (skill://super-nemo/critical.md), then dispatch its review batch."
        : `dispatch the batch again with ${add} added. You can stay the author.`}`;
    }
    return null;
  };
  const pending = new Map();   // subagent id -> verdict awaiting OMP's acceptance of its yield
  let stopErrorReported = false;

  // A spawn counts for every repository the session works in, including runs created after it.
  pi.on("before_subagent_spawn", (event, ctx) => {
    const name = String(event?.agent?.name ?? event?.agent ?? "").toLowerCase();
    if (!name.startsWith("nemo-") && name !== "reviewer") return;
    session.spawned.add(name);
    for (const run of runs.values()) run.spawned.add(name);
    if (name === "reviewer") return;   // OMP's own agent also runs outside SUPER-NEMO, so it never starts a run
    try {
      runFor(ctx.cwd, true);
    } catch (e) {
      console.error(`SUPER-NEMO gate: could not record a baseline for ${name}: ${errText(e)}`);
    }
    for (const run of runs.values()) run.modes.set(name, modeFromSpawns(new Set([...run.spawned, ...session.batch])));
  });

  pi.on("tool_call", (event, ctx) => {
    const agent = agentName(ctx);
    const tool = event.toolName;
    const input = event.input ?? {};
    if (tool === "yield") {
      const verdict = findVerdict(input);
      if (REVIEWERS.has(agent) && verdict) pending.set(ctx.agent?.id ?? agent, { agent, id: ctx.agent?.id, verdict, cwd: ctx.cwd });
      return;
    }
    const notes = [];
    const relOf = new Map();
    try {
      const toRel = relTo(input.cwd ?? ctx.cwd);
      for (const t of writeTargets(tool, input)) relOf.set(t, toRel(t));   // one git lookup per target, inside the catch
    } catch (e) {
      relOf.clear();
      notes.push(`SUPER-NEMO gate could not inspect the repository (${errText(e)}); ownership checks used raw paths.`);
    }
    const rel = (p) => relOf.get(p) ?? p;
    const verdict = policy(agent, tool, input, rel);
    if (verdict) return verdict;
    if (!agent && tool === "task") {
      let reason = null;
      try {
        reason = tooEarly(input);
      } catch {
        // Only an early warning: the stop and publication gates evaluate the same risk and report the error.
      }
      if (reason) return { block: true, reason };
      session.batch = agentsOf(input);
    }
    try {
      const cmd = tool === "bash" ? String(input.command ?? "") : "";
      const targets = writeTargets(tool, input);
      // Baseline before the first change, in the repository that will change.
      // The tester works in a disposable copy; its accepted tests reach the real repository through the orchestrator.
      // That copy is not gated; a tester writing the session's own repository is.
      let home;
      const gated = (dir) => agent !== "nemo-tester" || repoRoot(dir) === (home ??= repoRoot(ctx.cwd ?? "."));
      for (const t of targets) {
        const dir = path.dirname(path.resolve(ctx.cwd ?? ".", t));
        if (gated(dir)) runFor(dir, true);
      }
      const bashDir = input.cwd ?? ctx.cwd;
      if (cmd && writesFiles(cmd) && !publishes(cmd) && gated(bashDir)) runFor(bashDir, true);
      if (!agent && publishes(cmd)) {
        const dir = publishDir(cmd, input.cwd ?? ctx.cwd);
        const unclear = "SUPER-NEMO gate: publish with `~/.super-nemo/current/sn publish …` (or another explicit path to this checkout's sn) as one plain command (it pushes the current feature branch and opens a draft PR; see `~/.super-nemo/current/sn --help`), or a plain `git push …`, `git -C <repo> push …`, `cd <repo> && git push …` or `gh pr create|ready|merge …` (no wrappers, chaining, substitution, -R/--repo or gh api).";
        if (!dir) return { block: true, reason: unclear };
        // Git sees a repository here but no work tree (a .git dir, bare or symlinked git dir): refuse rather than skip.
        if (!runFor(dir, publishBase) && insideGitDir(dir)) return { block: true, reason: unclear };
        const open = openItems();   // every touched repository: a compound command may push more than one
        if (open.length) return { block: true, reason: `SUPER-NEMO gate: publication waits for open review gates:\n${open.join("\n")}` };
        if (session.draftOnly) {   // sn publish only opens drafts and refuses protected branches, but must target origin
          const sn = SN_PUBLISH.exec(cmd);
          const pr = !sn && GH_PR.exec(cmd)?.[1];
          const why = sn
            ? (snToOrigin(sn.groups.args) ? "" : "draft-only allows sn publish only to origin: omit --remote or pass --remote origin; a human publishes anywhere else.")
            : pr
              ? (pr === "create" && opensDraft(cmd) ? "" : "open the PR as a draft with --draft as the first argument (gh pr create --draft --title …); a human marks it ready and merges.")
              : (featurePush(dir, cmd) ? "" : "push to a feature branch only (branches on origin; no force, delete, --all/--mirror/--tags, -c, push.followTags, submodule recursion or remote push config; origin/HEAD must be known); use a bare branch name or HEAD:refs/heads/<branch>; a human merges.");
          if (why) return { block: true, reason: `SUPER-NEMO gate: final review requires human review; ${why}` };
        }
      }
    } catch (e) {
      if (!agent && tool === "bash" && publishes(String(input.command ?? ""))) {
        return { block: true, reason: `SUPER-NEMO gate could not evaluate the review gates (${errText(e)}); not publishing. Fix the cause or ask the user.` };
      }
      notes.push(`SUPER-NEMO gate could not record a baseline (${errText(e)}); the stop gate may miss this change.`);
    }
    const note = securityNote(tool, input, rel);
    if (note) notes.push(note);
    return notes.length ? { additionalContext: notes.join("\n") } : undefined;
  });

  // states: what an earlier yield of this verdict covered (repo root -> {tree, mode}), instead of the current state.
  // Returns {problem, states}: a message when git failed, and what was recorded.
  const receipt = (cwd, agent, verdict, states = null) => {
    const recorded = new Map();
    if (!REVIEWERS.has(agent) || !verdict) return { problem: null, states: recorded };
    let problem;
    const attempt = (fn) => {
      try {
        return fn();
      } catch (e) {
        problem ??= e;
        return null;
      }
    };
    // A review covers the session's work in every repository it touched (multi-repo and author worktrees).
    attempt(() => runFor(cwd, true));
    const human = agent === "nemo-final-review" && verdict === "HUMAN_REVIEW_REQUIRED";
    if (human && problem) session.draftOnly = true;
    for (const run of runs.values()) {
      if (!fs.existsSync(run.root)) continue;
      // tree null: it counts, but for no known code state. A repository the yield did not cover got no CRITICAL review.
      // No start recorded: the run is newer than the reviewer's start.
      const { tree, mode } = states ? states.get(run.root) ?? { tree: null, mode: "LIGHT" }
        : { tree: attempt(() => treeOf(run.root)), mode: run.modes.get(agent) ?? modeFromSpawns(run.spawned) };
      recorded.set(run.root, { tree, mode });
      if (human && tree !== run.base) session.draftOnly = true;
      // Only a repeat of the agent's latest verdict is redundant: a verdict can return to an earlier one on the same code.
      const last = run.receipts.findLast((r) => r.agent === agent);
      if (last?.verdict !== verdict || last.tree !== tree || last.mode !== mode) run.receipts.push({ agent, verdict, tree, mode });
    }
    return {
      problem: problem ? `SUPER-NEMO gate could not tell which code state ${agent}'s ${verdict} covers (${errText(problem)}); the verdict is recorded, but not as a review of the current code.` : null,
      states: recorded,
    };
  };

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName === "yield") {   // the verdict counts only once OMP accepted the payload
      const key = ctx.agent?.id ?? agentName(ctx);
      const p = pending.get(key);
      pending.delete(key);
      if (!p || event.isError) return;
      const recorded = receipt(p.cwd, p.agent, p.verdict);
      if (p.id) session.yielded.set(`${p.id} ${p.verdict}`, recorded);
      session.lastYield.set(`${p.agent} ${p.verdict}`, recorded);
      return recorded.problem ? { additionalContext: recorded.problem } : undefined;
    }
    if (event.toolName === "task") {
      const problems = (event.details?.results ?? [])
        .map((r) => {
          const agent = String(r.agent ?? "").toLowerCase();
          const verdict = findVerdict(r.structuredOutput?.data) ?? findVerdict(r.extractedToolData);
          const own = r.id && session.yielded.get(`${r.id} ${verdict}`);
          const earlier = own || session.lastYield.get(`${agent} ${verdict}`);
          const now = own ? null : receipt(ctx.cwd, agent, verdict, earlier?.states).problem;
          if (r.id && !own) return now;   // another reviewer's problem is reported with that reviewer's result
          const problem = now ?? earlier?.problem;
          if (earlier) earlier.problem = null;
          return problem;
        })
        .filter(Boolean);
      return problems.length ? { additionalContext: problems.join("\n") } : undefined;
    }
    if (!impeccable || event.isError) return;
    const ui = writeTargets(event.toolName, event.input).filter((p) => UI_FILE.test(p) && !TEST_PATH.test(path.basename(p)));
    if (!ui.length) return;
    const found = await lintUi(impeccable, ui, ctx.cwd);
    return found ? { additionalContext: `Impeccable design check on ${ui.join(", ")}:\n${found}` } : undefined;
  });

  pi.on("session_stop", (_event, ctx) => {
    if (ctx?.agent?.kind === "sub") return;
    let open;
    try {
      open = openItems();
      stopErrorReported = false;   // a later failure is news again
    } catch (e) {
      if (stopErrorReported) return;   // once per session; repeating it would only loop the agent
      stopErrorReported = true;
      return { continue: true, additionalContext: `SUPER-NEMO gate could not evaluate the review gates (${errText(e)}); report the gates as unverified.` };
    }
    const key = [...runs.values()].map((r) => r.lastTree).join(",");
    if (!open.length || refused.has(key)) return;   // told once about this code state: let it report
    refused.add(key);
    return {
      decision: "block",
      reason: `SUPER-NEMO gate has open items for the current changes:\n${open.join("\n")}\n`
        + "Run the missing gates now. If one cannot run (quota, auth, timeout), report it as GATE NOT RUN; "
        + "the gate will not stop you again for this code state.",
    };
  });
}

// ---------------------------------------------------------------- Impeccable (optional)

function findImpeccable() {
  for (const p of [process.env.SN_IMPECCABLE, path.join(os.homedir(), ".claude", "skills", "impeccable", "scripts", "impeccable")]) {
    if (p && fs.existsSync(p)) return p;
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const p = dir && path.join(dir, "impeccable");
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function lintUi(bin, files, cwd) {
  return new Promise((resolve) => {
    execFile(bin, ["detect", ...files], { cwd, encoding: "utf8", timeout: 20_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const text = String(stdout ?? "").trim();
      if (err && !text) return resolve(`impeccable detect failed (${err.code ?? err.signal ?? err.message}): ${String(stderr ?? "").trim().split("\n").slice(0, 5).join(" ")}`);
      // Exit 0 with output that reports no findings is clean; anything else worth a look is passed on.
      if (!text || (!err && /\b0 (findings|issues)\b|no (findings|issues)/i.test(text))) return resolve(null);
      resolve(text.split("\n").slice(0, 40).join("\n"));
    });
  });
}
