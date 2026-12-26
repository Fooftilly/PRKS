#!/usr/bin/env bash
set -euo pipefail
state="$RUNNER_TEMP/prks-postgres"
if [[ "${1:-}" == "start" ]]; then
  echo "$$" > "$state/pid"
  status=0
  bash "$GITHUB_ACTION_PATH/start.sh" || status=$?
  echo "$status" > "$state/status"
  exit
fi
mkdir "$state"
# Its own session: the runner ends the processes of a step with the step.
setsid --fork bash "$0" start > "$state/log" 2>&1 < /dev/null
while [[ ! -s "$state/pid" ]]; do sleep 0.1; done
