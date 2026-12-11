#!/usr/bin/env bash
# Upgrade a Library from one PRKS image to another, as an operator would:
# set up an owner and a Tag on OLD, stop it, start NEW on the same data root
# and database, and require the Tag to be there. NEW applies its migrations
# at start.
#
# With --expect-recreate, NEW changes a schema file that OLD applied. NEW must
# then refuse to start and leave the Library as OLD reads it.
#
# Usage: scripts/release/upgrade_check.sh [--expect-recreate] OLD_IMAGE NEW_IMAGE
set -euo pipefail
expect=upgrade
if [[ "${1:-}" == "--expect-recreate" ]]; then
  expect=recreate
  shift
fi
old="${1:?usage: upgrade_check.sh [--expect-recreate] OLD_IMAGE NEW_IMAGE}"
new="${2:?usage: upgrade_check.sh [--expect-recreate] OLD_IMAGE NEW_IMAGE}"
postgres="postgres:18.6@sha256:74935e72241653ca55e0414067e6d8763aceb8a810eb51b452253ec3dcfc4336"
name="prks-upgrade-${GITHUB_RUN_ID:-$$}-${GITHUB_RUN_ATTEMPT:-1}"
database="${name}-db"
network="${name}-net"
volume="${name}-data"
url="https://127.0.0.1:18081"
jar="$(mktemp)"
sign_in="$(mktemp)"
tls="$(mktemp -d)"
# shellcheck source=scripts/ci/disposable_tls.sh
source "$(dirname "${BASH_SOURCE[0]}")/../ci/disposable_tls.sh"
# The images run as user 1000, not the runner, so this throwaway key is
# world-readable. They bind every interface, so they must serve HTTPS.
disposable_tls "$tls" 644
curl() { command curl --cacert "$tls/cert.pem" "$@"; }
cleanup() {
  rc=$?
  if [[ "$rc" -ne 0 ]]; then
    echo "::error::Upgrade from ${old} to ${new} failed (exit ${rc})."
    docker logs --tail 80 "$name" 2>&1 || true
  fi
  docker rm -f "$name" "$database" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  rm -f "$jar" "$sign_in"
  rm -rf "$tls"
}
trap cleanup EXIT

docker network create "$network" >/dev/null
docker volume create "$volume" >/dev/null
db_secret="$(openssl rand -hex 32)"
docker run -d --name "$database" --network "$network" --network-alias db \
  --env POSTGRES_DB=prks --env POSTGRES_USER=postgres \
  --env POSTGRES_PASSWORD="$(openssl rand -hex 32)" --env PRKS_DB_PASSWORD="$db_secret" \
  --env POSTGRES_INITDB_ARGS="--locale-provider=builtin --builtin-locale=PG_UNICODE_FAST" \
  --volume "$PWD/docker/postgres/initdb:/docker-entrypoint-initdb.d:ro" \
  --tmpfs /var/lib/postgresql:rw,size=256m \
  "$postgres" >/dev/null
for attempt in $(seq 1 60); do
  docker exec "$database" pg_isready -h 127.0.0.1 -U prks -d prks >/dev/null 2>&1 && break
  [[ "$attempt" -eq 60 ]] && { echo "::error::PostgreSQL did not become ready."; exit 1; }
  sleep 1
done
# A new volume belongs to root; the image runs as user 1000.
docker run --rm --user 0 --volume "$volume:/data" --entrypoint chown "$old" 1000:1000 /data

start() {
  docker run -d --name "$name" --network "$network" --publish 127.0.0.1:18081:8080 \
    --volume "$volume:/data" --env PRKS_STORAGE=/data \
    --volume "$tls:/run/prks-tls:ro" \
    --env PRKS_TLS_CERT_FILE=/run/prks-tls/cert.pem --env PRKS_TLS_KEY_FILE=/run/prks-tls/key.pem \
    --env PRKS_DATABASE_URL="postgresql://prks:${db_secret}@db:5432/prks" \
    "$1" >/dev/null
}

signed_in() {
  for attempt in $(seq 1 60); do
    if curl --silent --fail --max-time 2 --output /dev/null "$url/readyz" \
      && curl --silent --fail --max-time 5 --output /dev/null --cookie-jar "$jar" \
        --header 'Content-Type: application/json' --header "Origin: $url" \
        --data @"$sign_in" "$url/api/login"; then
      return 0
    fi
    docker inspect --format '{{.State.Running}}' "$name" | grep -qx true \
      || { echo "::error::$1 exited before it was ready."; exit 1; }
    sleep 1
  done
  echo "::error::$1 did not become ready."
  exit 1
}

start "$old"
for attempt in $(seq 1 60); do
  docker exec "$name" test -f /data/prks-root.json && break
  [[ "$attempt" -eq 60 ]] && { echo "::error::$old never bound its data root."; exit 1; }
  sleep 1
done
owner_secret="$(openssl rand -hex 16)"
openssl rand -hex 32 | docker exec -i "$name" sh -c 'umask 077; cat > /tmp/bootstrap-token'
printf '%s' "$owner_secret" | docker exec -i "$name" sh -c 'umask 077; cat > /tmp/owner-password'
admin=(docker exec --env PRKS_BOOTSTRAP_TOKEN_FILE=/tmp/bootstrap-token "$name" python /app/prks_app.py admin bootstrap)
"${admin[@]}" issue-token --root /data
"${admin[@]}" complete --root /data --login owner --password-file /tmp/owner-password
printf '%s' "$owner_secret" | jq --raw-input --slurp '{login: "owner", password: .}' > "$sign_in"
signed_in "$old"
epoch="$(curl --fail --silent --show-error --cookie "$jar" "$url/api/session" | jq -er '.library.epoch')"
curl --fail --silent --show-error --max-time 5 --cookie "$jar" --output /dev/null \
  --header 'Content-Type: application/json' --header "Origin: $url" \
  --header "PRKS-Library-Epoch: $epoch" --data '{"name": "made-before-upgrade"}' "$url/api/tags"

docker stop --time 30 "$name" >/dev/null
docker rm "$name" >/dev/null

kept_library() {
  signed_in "$1"
  names="$(curl --fail --silent --show-error --cookie "$jar" "$url/api/tags" | jq -c '[.[].name]')"
  if [[ "$names" != '["made-before-upgrade"]' ]]; then
    echo "::error::After $1 started the Tags are $names."
    exit 1
  fi
}

if [[ "$expect" == "upgrade" ]]; then
  start "$new"
  kept_library "$new"
  echo "Upgrade from $old to $new kept the Library: PASS"
  exit 0
fi

start "$new"
status="$(timeout 120 docker wait "$name")" || { echo "::error::$new did not refuse the changed schema."; exit 1; }
log="$(docker logs "$name" 2>&1)"
# A changed or removed schema file asks to recreate the instance; removing the
# newest one asks for the release that migrated it.
if [[ "$status" != "2" || ( "$log" != *"recreate this instance"* && "$log" != *"Run the PRKS release that migrated it"* ) ]]; then
  echo "::error::$new exited with status $status, not a schema refusal."
  exit 1
fi
docker rm "$name" >/dev/null
start "$old"
kept_library "$old"
echo "$new refused the Library of $old and left it intact: PASS"
