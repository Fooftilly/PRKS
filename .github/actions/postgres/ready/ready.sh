#!/usr/bin/env bash
set -euo pipefail
state="$RUNNER_TEMP/prks-postgres"
[[ -f "$state/pid" ]] || { echo "::error title=PostgreSQL::No start is in progress." >&2; exit 1; }
# start.sh bounds its own time. A start that was killed writes no status.
while [[ ! -s "$state/status" ]] && kill -0 "$(<"$state/pid")" 2>/dev/null; do
  sleep 0.2
done
cat "$state/log"
[[ -s "$state/status" ]] || { echo "::error title=PostgreSQL::The start ended without a result." >&2; exit 1; }
exit "$(<"$state/status")"
