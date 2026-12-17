#!/bin/bash
# usage: shot.sh <url> <out-prefix> [width] [height] [budget-ms...]
# One PNG per virtual-time budget (animation frames) via headless Google Chrome; each run is killed after SHOT_TIMEOUT s (default 180).
# CHROME overrides the browser binary. Headless Brave can hang; prefer Chrome.
chrome="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
url="$1"; out="$2"; w="${3:-1280}"; h="${4:-800}"; shift 4 2>/dev/null
budgets=("$@"); [ ${#budgets[@]} -eq 0 ] && budgets=(4000)
prof=$(mktemp -d /tmp/shot-prof.XXXXXX)
trap 'rm -rf "$prof"' EXIT
for b in "${budgets[@]}"; do
  perl -e 'alarm shift; exec @ARGV' "${SHOT_TIMEOUT:-180}" "$chrome" --headless=new --user-data-dir="$prof" --no-first-run --hide-scrollbars --mute-audio \
    --window-size="$w,$h" --virtual-time-budget="$b" --screenshot="${out}-${b}.png" "$url" >/dev/null 2>&1 \
    || echo "fail $url $b" >&2
done
