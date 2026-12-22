#!/bin/bash
# usage: shot.sh <url> <out-prefix> [width=1280] [height=800] [budget-ms...=4000]   (url with its scheme: https:, file:, data:)
# One <out-prefix>-<budget>.png per budget via headless Google Chrome, at exactly width x height.
# A budget is real time in ms after the page's load event; several budgets give animation frames, late content needs a longer one.
# Exit: 0 all written, 1 at least one failed (reason on stderr), 2 bad arguments. Needs node >= 20.
# CHROME overrides the browser binary (headless Brave can hang; prefer Chrome); SHOT_TIMEOUT = seconds per budget,
# including browser start and page load (default 180).
command -v node >/dev/null || { echo "shot.sh: node (>= 20) not found on PATH" >&2; exit 127; }
dir="${BASH_SOURCE[0]%/*}"; [ "$dir" = "${BASH_SOURCE[0]}" ] && dir=.
exec node "$dir/shot.mjs" "$@"
