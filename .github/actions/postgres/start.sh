#!/usr/bin/env bash
set -euo pipefail
image="$(bash "$GITHUB_WORKSPACE/scripts/ci/pull_postgres.sh")"
# The server must be ready in this time, and no Docker call may outlast it:
# a stalled daemon must fail the step, not use the shard's 10 minutes.
DEADLINE=$((SECONDS + ${PRKS_POSTGRES_START_SECONDS:-90}))
CALL_SECONDS="${PRKS_POSTGRES_CALL_SECONDS:-8}"
docker_call() {
  local cap=$1 left=$((DEADLINE - SECONDS))
  shift
  ((left > 0)) || return 124
  ((left < cap)) || left=$cap
  timeout --kill-after=2 "$left" docker "$@"
}
fail() {
  timeout --kill-after=2 8 docker logs prks-ci-postgres >&2 || true
  echo "::error title=PostgreSQL::$1" >&2
  exit 1
}
# Creating the container on a busy runner can take many seconds.
docker_call "$DEADLINE" run -d --name prks-ci-postgres --publish 127.0.0.1:5432:5432 \
  --env POSTGRES_HOST_AUTH_METHOD=trust --env POSTGRES_INITDB_ARGS="$INITDB_ARGS" \
  "$image" >/dev/null || fail "The server container did not start."
# The entrypoint's initdb server listens on the socket only: TCP readiness
# means the final server is up.
while ((SECONDS < DEADLINE)); do
  if docker_call "$CALL_SECONDS" exec prks-ci-postgres pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
    exit 0
  fi
  if [[ "$(docker_call "$CALL_SECONDS" inspect -f '{{.State.Running}}' prks-ci-postgres 2>/dev/null)" == false ]]; then
    fail "The server stopped before it was ready."
  fi
  sleep 1
done
fail "The server did not become ready."
