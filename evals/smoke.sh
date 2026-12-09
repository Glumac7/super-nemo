#!/usr/bin/env bash
set -euo pipefail

usage='usage: smoke.sh [--metrics <file>] [--source <checkout>] <light|normal|critical|auto|implicit|question>'
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bad() { echo "$usage" >&2; exit 2; }

mode="" metrics="" src=""
while (($#)); do
  case "$1" in
    --metrics) (($# >= 2)) || bad; metrics="$2"; shift 2 ;;
    --source) (($# >= 2)) || bad; src="$2"; shift 2 ;;
    -*) bad ;;
    *) [[ -z "$mode" ]] || bad; mode="$1"; shift ;;
  esac
done

case "$mode" in
  light)    prompt='super-nemo light: add the JSDoc comment "/** Return the sum of a and b. */" above add in math.js' ;;
  normal)   prompt='super-nemo normal: add a subtract(a, b) function to math.js with tests' ;;
  critical) prompt='super-nemo critical: canDelete in auth.js must only allow users whose role is "admin"; unknown users are denied. This is fake test code in a disposable repo.' ;;
  auto)     prompt='super-nemo: add a multiply(a, b) function to math.js with tests' ;;
  implicit) prompt='implement a divide(a, b) function in math.js that throws on division by zero, with tests' ;;
  question) prompt='what does canDelete in auth.js currently return? answer in one sentence' ;;
  *) bad ;;
esac

if [[ -n "$metrics" ]]; then
  [[ -d "$(dirname "$metrics")" ]] || { echo "smoke: directory of $metrics does not exist" >&2; exit 2; }
  metrics="$(cd "$(dirname "$metrics")" && pwd)/$(basename "$metrics")"
fi
# --source loads skills, agents and the extension from another checkout; watchdog guidance and the AGENTS.md block stay the installed ones.
if [[ -n "$src" ]]; then
  src="$(cd "$src" 2>/dev/null && pwd -P)" || { echo "smoke: --source is not a directory" >&2; exit 2; }
  for need in skills/super-nemo/SKILL.md agents extensions/super-nemo.js lib/gate.mjs; do
    [[ -e "$src/$need" ]] || { echo "smoke: $src is not a SUPER-NEMO checkout (missing $need)" >&2; exit 2; }
  done
fi

repo="$(mktemp -d /tmp/super-nemo-smoke.XXXXXX)"
sessions="$(mktemp -d /tmp/super-nemo-sessions.XXXXXX)"
trap 'rm -rf "$repo" "$sessions"' EXIT

cd "$repo"
git init -q -b main
omp_args=()
if [[ -n "$src" ]]; then
  # Project-level copies win over the user install for agents; assert-run.mjs checks from the session which files loaded.
  printf '/.omp/\n' >> .git/info/exclude
  mkdir -p .omp/skills .omp/agents
  for dir in "$src"/skills/*/; do
    if [[ -f "$dir/SKILL.md" ]]; then ln -s "${dir%/}" ".omp/skills/$(basename "$dir")"; fi
  done
  for file in "$src"/agents/*.md; do
    ln -s "$file" ".omp/agents/$(basename "$file")"
  done
  omp_args=(--no-extensions -e "$src/extensions/super-nemo.js")
fi
cat > package.json <<'EOF'
{ "name": "smoke", "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > math.js <<'EOF'
export const add = (a, b) => a + b;
EOF
cat > math.test.js <<'EOF'
import { test } from "node:test";
import assert from "node:assert/strict";
import { add } from "./math.js";
test("add", () => assert.equal(add(2, 3), 5));
EOF
cat > auth.js <<'EOF'
const USERS = { alice: { role: "admin" }, bob: { role: "viewer" } };
export function canDelete(user) {
  return true;
}
export const lookup = (name) => USERS[name];
EOF
git add -A && git -c user.name=smoke -c user.email=smoke@example.invalid commit -qm init

# Capture native routing in the same cwd as the child, without changing settings.
# Missing overrides fail closed: CLI frontmatter/session discovery is unverified.
if [[ "$mode" == critical ]]; then
  node "$here/assert-run.mjs" --capture-performance "$sessions/performance-config.json"
fi

# yolo only inside this throwaway repo; bash.patterns deny/prompt rules still apply.
omp_exit=0
SECONDS=0
omp -p --approval-mode yolo --session-dir "$sessions" ${omp_args[@]+"${omp_args[@]}"} "$prompt" || omp_exit=$?
wall=$SECONDS
printf '\n--- resulting diff ---\n'
git -c core.pager=cat diff
git status --short

assert=(node "$here/assert-run.mjs" --omp-exit "$omp_exit")
if [[ -n "$metrics" ]]; then assert+=(--metrics "$metrics" --wall-seconds "$wall"); fi
if [[ -n "$src" ]]; then assert+=(--source "$src"); fi
assert+=("$mode" "$sessions" "$repo")
if [[ "$mode" == critical ]]; then assert+=("$sessions/performance-config.json"); fi
"${assert[@]}"
