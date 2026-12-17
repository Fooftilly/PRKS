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
# In CI all pulls together must leave the 10-minute PostgreSQL shards time to
# test, and a stalled registry must not use the time of the next one. A local
# pull on a slow connection can take minutes, so local runs have no deadline.
if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
  ATTEMPT_SECONDS="${PRKS_PULL_ATTEMPT_SECONDS:-60}"
  BUDGET_SECONDS="${PRKS_PULL_BUDGET_SECONDS:-180}"
else
  ATTEMPT_SECONDS="${PRKS_PULL_ATTEMPT_SECONDS:-0}"
  BUDGET_SECONDS="${PRKS_PULL_BUDGET_SECONDS:-0}"
fi
DEADLINE=$((SECONDS + BUDGET_SECONDS))

# GNU timeout is not on macOS, so the deadline is a poll of the pull process.
pull() {
  local image="$1" limit="$2" started=$SECONDS
  docker pull --quiet "$image" >/dev/null &
  local pid=$!
  while ((limit > 0)) && kill -0 "$pid" 2>/dev/null; do
    if ((SECONDS - started >= limit)); then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      echo "${image%%@*}: no answer in ${limit} s" >&2
      return 1
    fi
    sleep 0.2
  done
  wait "$pid"
}

# A digest reference names one image, so a copy from an earlier step serves.
for image in "$PRIMARY" "${BACKUPS[@]}"; do
  if docker image inspect "$image" >/dev/null 2>&1; then
    echo "$image"
    exit 0
  fi
done
for round in 1 2; do
  for image in "$PRIMARY" "${BACKUPS[@]}"; do
    limit="$ATTEMPT_SECONDS"
    if ((BUDGET_SECONDS > 0)); then
      left=$((DEADLINE - SECONDS))
      ((left > 0)) || break 2
      ((limit > 0 && limit <= left)) || limit="$left"
    fi
    if pull "$image" "$limit"; then
      if [[ "$image" != "$PRIMARY" ]]; then
        echo "::warning title=PostgreSQL image::Docker Hub refused the pull; using ${image%%@*}" >&2
      fi
      echo "$image"
      exit 0
    fi
  done
  if [[ "$round" -eq 1 ]]; then
    wait_seconds="$RETRY_SECONDS"
    if ((BUDGET_SECONDS > 0)); then
      left=$((DEADLINE - SECONDS))
      ((left > wait_seconds)) || break
    fi
    sleep "$wait_seconds"
  fi
done
echo "::error title=PostgreSQL image::No registry served ${PRIMARY%%@*}" >&2
exit 1
