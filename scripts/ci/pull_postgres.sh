#!/usr/bin/env bash
# Pull the CI PostgreSQL image and print the reference that was pulled.
# Docker Hub comes first. Its anonymous pull limit answers 429 at once; then
# Google's Docker Hub mirror and the Amazon ECR Public copy of the Docker
# official images, which serve the same digest and have their own anonymous
# limits. Keep PRIMARY equal to the db image of docker-compose.yml.
set -euo pipefail
PRIMARY="postgres:18.6@sha256:74935e72241653ca55e0414067e6d8763aceb8a810eb51b452253ec3dcfc4336"
BACKUPS=("mirror.gcr.io/library/${PRIMARY}" "public.ecr.aws/docker/library/${PRIMARY}")
RETRY_SECONDS="${PRKS_PULL_RETRY_SECONDS:-15}"
# A stalled registry must not use the time of the next one. In CI all Docker
# calls together must also leave the 10-minute PostgreSQL shards time to test.
# A local pull on a slow connection can take minutes.
if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
  ATTEMPT_SECONDS="${PRKS_PULL_ATTEMPT_SECONDS:-60}"
  BUDGET_SECONDS="${PRKS_PULL_BUDGET_SECONDS:-180}"
else
  ATTEMPT_SECONDS="${PRKS_PULL_ATTEMPT_SECONDS:-300}"
  BUDGET_SECONDS="${PRKS_PULL_BUDGET_SECONDS:-900}"
fi
DEADLINE=$((SECONDS + BUDGET_SECONDS))

# Runs a Docker command for at most the attempt limit and what is left of the
# budget. GNU timeout is not on macOS, so this polls the process: TERM first,
# then KILL for a command that ignores TERM.
bounded() {
  local limit=$((DEADLINE - SECONDS))
  ((limit < ATTEMPT_SECONDS)) || limit="$ATTEMPT_SECONDS"
  ((limit > 0)) || return 124
  local grace=$((limit >= 10 ? 5 : limit / 2)) started=$SECONDS
  "$@" &
  local pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if ((SECONDS - started >= limit - grace)); then
      kill -TERM "$pid" 2>/dev/null || true
      while kill -0 "$pid" 2>/dev/null && ((SECONDS - started < limit)); do sleep 0.2; done
      kill -KILL "$pid" 2>/dev/null || true
      # A command that ended on its own just before TERM still counts.
      local status=0
      wait "$pid" 2>/dev/null || status=$?
      ((status != 0)) || return 0
      echo "docker $1 ${*: -1}: no answer in ${limit} s" >&2
      return 124
    fi
    sleep 0.2
  done
  wait "$pid"
}

# A digest reference names one image, so a copy from an earlier step serves.
for image in "$PRIMARY" "${BACKUPS[@]}"; do
  if bounded docker image inspect "$image" >/dev/null 2>&1; then
    echo "$image"
    exit 0
  fi
done
for round in 1 2; do
  for image in "$PRIMARY" "${BACKUPS[@]}"; do
    ((DEADLINE > SECONDS)) || break 2
    if bounded docker pull --quiet "$image" >/dev/null; then
      if [[ "$image" != "$PRIMARY" ]]; then
        echo "::warning title=PostgreSQL image::Docker Hub refused the pull; using ${image%%@*}" >&2
      fi
      echo "$image"
      exit 0
    fi
  done
  if [[ "$round" -eq 1 ]]; then
    ((DEADLINE - SECONDS > RETRY_SECONDS)) || break
    sleep "$RETRY_SECONDS"
  fi
done
echo "::error title=PostgreSQL image::No registry served ${PRIMARY%%@*}" >&2
exit 1
