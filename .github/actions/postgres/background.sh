#!/usr/bin/env bash
set -euo pipefail
state="$RUNNER_TEMP/prks-postgres"
mkdir "$state"
# Its own session: the runner ends the processes of a step with the step.
setsid --fork bash -c '
  echo "$$" > "$2/pid"
  status=0
  bash "$1/start.sh" || status=$?
  echo "$status" > "$2/status"
' sh "$GITHUB_ACTION_PATH" "$state" > "$state/log" 2>&1 < /dev/null
while [[ ! -s "$state/pid" ]]; do sleep 0.1; done
