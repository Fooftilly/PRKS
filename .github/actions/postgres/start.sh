#!/usr/bin/env bash
set -euo pipefail
image="$(bash "$GITHUB_WORKSPACE/scripts/ci/pull_postgres.sh")"
docker run -d --name prks-ci-postgres --publish 127.0.0.1:5432:5432 \
  --env POSTGRES_HOST_AUTH_METHOD=trust --env POSTGRES_INITDB_ARGS="$INITDB_ARGS" \
  "$image" >/dev/null
# The entrypoint's initdb server listens on the socket only: TCP readiness
# means the final server is up.
for attempt in $(seq 1 60); do
  if docker exec prks-ci-postgres pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
    exit 0
  fi
  if [[ "$(docker inspect -f '{{.State.Running}}' prks-ci-postgres)" != true || "$attempt" -eq 60 ]]; then
    docker logs prks-ci-postgres >&2 || true
    echo "::error title=PostgreSQL::The server did not become ready." >&2
    exit 1
  fi
  sleep 1
done
