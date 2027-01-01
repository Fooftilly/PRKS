#!/usr/bin/env bash
# Start a built PRKS production image beside a volatile PostgreSQL, set up an
# owner as an operator would, and check the works API and the served bundles
# byte for byte against the files inside the image (#339). Then add a PDF, read
# and search it, and take it through a backup and a restore.
#
# Usage: scripts/ci/runtime_smoke.sh IMAGE
set -euo pipefail
image="${1:?usage: runtime_smoke.sh IMAGE}"
container="prks-runtime-smoke-${GITHUB_RUN_ID:-$$}-${GITHUB_RUN_ATTEMPT:-1}"
database="${container}-db"
network="${container}-net"
response="$(mktemp)"
html="$(mktemp)"
asset="$(mktemp)"
# The client's password, one-time code, passkey key and cookie jar.
client="$(mktemp -d)"
jar="$client/jar"
tls="$(mktemp -d)"
# shellcheck source=scripts/ci/disposable_tls.sh
source "$(dirname "${BASH_SOURCE[0]}")/disposable_tls.sh"
# shellcheck source=scripts/ci/passkey_client.sh
source "$(dirname "${BASH_SOURCE[0]}")/passkey_client.sh"
# The image runs as its own user, not the runner's, so this throwaway key is
# world-readable. The image binds every interface, so it must serve HTTPS.
disposable_tls "$tls" 644
curl() { command curl --cacert "$tls/cert.pem" "$@"; }
cleanup() {
  rc=$?
  if [[ "$rc" -ne 0 ]]; then
    echo "::error::Production runtime startup / API smoke failed (exit ${rc})."
    docker logs --tail 120 "$container" 2>&1 || true
    docker inspect --format 'Container status: {{.State.Status}}; exit code: {{.State.ExitCode}}' "$container" 2>&1 || true
  fi
  docker rm -f "$container" >/dev/null 2>&1 || true
  docker rm -f "$database" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -f "$response" "$html" "$asset"
  rm -rf "$tls" "$client"
}
trap cleanup EXIT

# PostgreSQL is the only Library backend (PG-C2 #641): a volatile
# PostgreSQL 18 on a private network, reachable only by the image.
postgres="$(bash "$(dirname "${BASH_SOURCE[0]}")/pull_postgres.sh")"
docker network create "$network" >/dev/null
db_secret="$(openssl rand -hex 32)"
owner_secret_db="$(openssl rand -hex 32)"
admin_secret="$(openssl rand -hex 32)"
# The roles Compose's init script creates: prks_owner applies the schema,
# prks (a member of prks_runtime) serves. Neither has SUPERUSER or BYPASSRLS.
docker run -d --name "$database" --network "$network" --network-alias db \
  --env POSTGRES_DB=prks --env POSTGRES_USER=postgres \
  --env POSTGRES_PASSWORD="$admin_secret" --env PRKS_DB_PASSWORD="$db_secret" \
  --env PRKS_DB_OWNER_PASSWORD="$owner_secret_db" \
  --env PRKS_DB_ROLE_VALID_DAYS=365 \
  --env POSTGRES_INITDB_ARGS="--locale-provider=builtin --builtin-locale=PG_UNICODE_FAST" \
  --volume "$PWD/docker/postgres/initdb:/docker-entrypoint-initdb.d:ro" \
  --tmpfs /var/lib/postgresql:rw,size=256m \
  "$postgres" >/dev/null
for attempt in $(seq 1 60); do
  if docker exec "$database" pg_isready -h 127.0.0.1 -U prks -d prks >/dev/null 2>&1; then
    break
  fi
  if [[ "$attempt" -eq 60 ]]; then
    echo "::error::PostgreSQL did not become ready."
    exit 1
  fi
  sleep 1
done

# migrate is the only schema runner, as the schema owner.
docker run --rm --network "$network" --tmpfs /data:rw,size=16m,uid=1000,gid=1000 \
  --env PRKS_STORAGE=/data \
  --env PRKS_DATABASE_URL="postgresql://prks_owner:${owner_secret_db}@db:5432/prks" \
  "$image" migrate

# Volatile isolated data; no host-mounted database or persistent secrets.
# Publish only to loopback on the isolated GitHub-hosted runner.
docker run -d --name "$container" --network "$network" --publish 127.0.0.1:18080:8080 \
  --tmpfs /data:rw,size=128m,uid=1000,gid=1000 \
  --env PRKS_STORAGE=/data --env PRKS_PDF_LINEARIZE=1 \
  --volume "$tls:/run/prks-tls:ro" \
  --env PRKS_TLS_CERT_FILE=/run/prks-tls/cert.pem --env PRKS_TLS_KEY_FILE=/run/prks-tls/key.pem \
  --env PRKS_DATABASE_URL="postgresql://prks:${db_secret}@db:5432/prks" \
  "$image"

# First run: the web process verifies the schema, binds the new root
# and waits for setup. Set up an owner as an operator would.
for attempt in $(seq 1 60); do
  if ! docker inspect --format '{{.State.Running}}' "$container" | grep -qx true; then
    echo "::error::Production container exited before binding its root (attempt ${attempt}/60)."
    exit 1
  fi
  if docker exec "$container" test -f /data/prks-root.json; then
    break
  fi
  if [[ "$attempt" -eq 60 ]]; then
    echo "::error::Production container never bound its data root."
    exit 1
  fi
  sleep 1
done
owner_secret="$(openssl rand -hex 16)"
openssl rand -hex 32 | docker exec -i "$container" sh -c 'umask 077; cat > /tmp/bootstrap-token'
printf '%s' "$owner_secret" | docker exec -i "$container" sh -c 'umask 077; cat > /tmp/owner-password'
admin=(docker exec --env PRKS_BOOTSTRAP_TOKEN_FILE=/tmp/bootstrap-token "$container"
       python /app/prks_app.py admin bootstrap)
"${admin[@]}" issue-token --root /data
(umask 077; printf '%s' "$owner_secret" > "$client/password")
# The one-time code goes to an owner-only file, never to the log.
"${admin[@]}" complete --root /data --login owner --password-file /tmp/owner-password \
  | sed -n 's/^One-time code: //p' > "$client/code"
[[ -s "$client/code" ]] || { echo "::error::admin bootstrap complete printed no one-time code."; exit 1; }
sign_in() {
  passkey_client "$image" https://127.0.0.1:18080 "$tls" "$client" sign-in --login owner --jar /state/jar
}
enrolled=0
ready=0
for attempt in $(seq 1 60); do
  if ! docker inspect --format '{{.State.Running}}' "$container" | grep -qx true; then
    echo "::error::Production container exited before API readiness on attempt ${attempt}/60."
    exit 1
  fi
  if curl --silent --fail --max-time 2 --output /dev/null https://127.0.0.1:18080/readyz \
    && { [[ "$enrolled" -eq 1 ]] \
      || { passkey_client "$image" https://127.0.0.1:18080 "$tls" "$client" enroll --code-file /state/code \
        && enrolled=1; }; } \
    && sign_in \
    && status=$(curl --silent --show-error --fail --max-time 2 --cookie "$jar" \
    --write-out '%{http_code}' --output "$response" \
    https://127.0.0.1:18080/api/works 2>/dev/null) \
    && [[ "$status" == "200" ]]; then
    # A fresh production Library must expose an empty works
    # catalogue. A static page or error JSON is NOT sufficient.
    python scripts/ci/check_runtime_smoke.py < "$response"
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" -ne 1 ]]; then
  echo "::error::Production API did not become ready in 60 attempts."
  exit 1
fi

# Verify the real production server also serves generated frontend,
# rather than passing from an unrelated container or static mock.
curl --fail --silent --show-error --max-time 5 \
  --output "$html" https://127.0.0.1:18080/index.html
grep -q 'prks-classic-head.bundle.js' "$html"
grep -q 'prks-classic-body.bundle.js' "$html"
# Check a real executable script element, not a string in an HTML
# comment, template, or other inert markup.
python scripts/ci/check_runtime_smoke.py --html < "$html"

# A missing static JS path can return index.html with HTTP 200.
# Compare *all* bytes served over HTTP against the corresponding
# generated file inside this very production image. MIME/markers alone
# would accept a prefix truncated after the first source comment.
for bundle in prks-classic-head.bundle.js prks-classic-body.bundle.js; do
  expected_sha="$(docker exec "$container" python -c \
    'import hashlib,sys; from pathlib import Path; print(hashlib.sha256(Path(sys.argv[1]).read_bytes()).hexdigest())' \
    "/app/frontend/js/${bundle}")"
  mime="$(curl --fail --silent --show-error --max-time 5 \
    --write-out '%{content_type}' --output "$asset" \
    "https://127.0.0.1:18080/js/${bundle}")"
  python scripts/ci/check_runtime_smoke.py \
    --asset bundle "$mime" "$expected_sha" < "$asset"
done
# Vue is shipped separately from the classic bundles. Confirm the
# HTTP asset matches the actual Vue build bytes inside this image.
expected_sha="$(docker exec "$container" python -c \
  'import hashlib,sys; from pathlib import Path; print(hashlib.sha256(Path(sys.argv[1]).read_bytes()).hexdigest())' \
  /app/frontend/vue/prks-vue.js)"
mime="$(curl --fail --silent --show-error --max-time 5 \
  --write-out '%{content_type}' --output "$asset" \
  https://127.0.0.1:18080/vue/prks-vue.js)"
python scripts/ci/check_runtime_smoke.py \
  --asset vue "$mime" "$expected_sha" < "$asset"
expected_sha="$(docker exec "$container" python -c \
  'import hashlib,sys; from pathlib import Path; print(hashlib.sha256(Path(sys.argv[1]).read_bytes()).hexdigest())' \
  /app/frontend/sw.js)"
mime="$(curl --fail --silent --show-error --max-time 5 \
  --write-out '%{content_type}' --output "$asset" \
  https://127.0.0.1:18080/sw.js)"
python scripts/ci/check_runtime_smoke.py \
  --asset worker "$mime" "$expected_sha" < "$asset"

# The image ships the licence notices that the frontend build writes.
docker exec "$container" sh -c '
  set -e
  test -s /app/frontend/vue/THIRD_PARTY_LICENSES.md
  test -s /app/frontend/vendor/prks-pdf-viewer/THIRD_PARTY.md
  for dir in /app/frontend/vendor/*/; do
    ls "$dir" | grep -qiE "^(LICENSE|LICENSES|THIRD_PARTY)" || { echo "no licence notice in $dir" >&2; exit 1; }
  done' || { echo "The image lacks a frontend licence notice." >&2; exit 1; }

# Backup and restore round trip through the shipped admin commands: a Tag
# made before the backup survives the restore, and one made after it does not.
session="$(curl --fail --silent --show-error --max-time 5 --cookie "$jar" https://127.0.0.1:18080/api/session)"
library="$(jq -er '.library.id' <<<"$session")"
epoch="$(jq -er '.library.epoch' <<<"$session")"
make_tag() {
  curl --fail --silent --show-error --max-time 5 --cookie "$jar" \
    --header 'Content-Type: application/json' --header 'Origin: https://127.0.0.1:18080' \
    --header "PRKS-Library-Epoch: $1" --data "{\"name\": \"$2\"}" \
    --output /dev/null https://127.0.0.1:18080/api/tags
}
tag_names() {
  curl --fail --silent --show-error --max-time 5 --cookie "$jar" https://127.0.0.1:18080/api/tags \
    | jq -c '[.[].name] | sort'
}

# A PDF: PRKS reads its pages and its text only in the restricted child, so this
# fails on a processor where that child cannot run.
pdf="tests/browser/assets/minimal.pdf"
send() {
  curl --fail-with-body --silent --show-error --max-time 30 --cookie "$jar" \
    --header 'Origin: https://127.0.0.1:18080' --header "PRKS-Library-Epoch: $epoch" "$@"
}
item="$(send --header 'Content-Type: application/pdf' --header 'Idempotency-Key: runtime-smoke-pdf' \
  --data-binary "@$pdf" https://127.0.0.1:18080/api/processing-items | jq -er '.item.id')"
work="$(send --header 'Content-Type: application/json' --data '{}' \
  "https://127.0.0.1:18080/api/processing-items/${item}/import" | jq -er '.work_id')"
pdf_asset="$(send "https://127.0.0.1:18080/api/works/${work}" | jq -er '.primary_asset_id')"
# pdf_works WHEN: the PDF has the bytes that were sent, two pages, and words that the search finds.
pdf_works() {
  local attempt found=""
  send "https://127.0.0.1:18080/api/assets/${pdf_asset}/content" | cmp - "$pdf" \
    || { echo "::error::The PDF $1 is not the one that was added."; return 1; }
  send "https://127.0.0.1:18080/api/assets/${pdf_asset}/pages" | jq -e '.page_count == 2' >/dev/null \
    || { echo "::error::The pages of the PDF $1 cannot be read."; return 1; }
  for attempt in $(seq 1 60); do
    found="$(send --get --data-urlencode 'q=!pdf selectable fixture' https://127.0.0.1:18080/api/search)"
    jq -e --arg work "$work" 'any(.[]; .id == $work)' >/dev/null <<<"$found" && return 0
    sleep 1
  done
  echo "::error::The search does not find the text of the PDF $1 (${attempt} attempts)."
  return 1
}
pdf_works "before the backup"
echo "PDF added, read and searched: PASS"

make_tag "$epoch" "kept-by-backup"
docker exec "$container" mkdir -p /tmp/prks-backup
admin_root=(docker exec "$container" python /app/prks_app.py admin)
"${admin_root[@]}" backup --root /data --library "$library" --out /tmp/prks-backup
archive="$(docker exec "$container" sh -c 'ls /tmp/prks-backup/*.prks-backup')"
make_tag "$epoch" "dropped-by-restore"
[[ "$(tag_names)" == '["dropped-by-restore","kept-by-backup"]' ]]
"${admin_root[@]}" restore --root /data --library "$library" --archive "$archive" --owner owner
# A restore gives the Library a new epoch; sign in again, as a client would.
# The jar keeps the session from before the restore, so a tag read counts only
# after a sign-in that succeeded.
await_restored_tags() {
  local attempt names="" signed_in=0
  for attempt in $(seq 1 30); do
    if sign_in; then
      signed_in=1
      names="$(tag_names 2>/dev/null)" && [[ "$names" == '["kept-by-backup"]' ]] && return 0
    fi
    sleep 1
  done
  if [[ "$signed_in" -eq 0 ]]; then
    echo "::error::After restore the owner could not sign in."
  else
    echo "::error::After restore the Tags are ${names:-unreadable}, not the backed-up set."
  fi
  return 1
}
await_restored_tags
pdf_works "after the restore"
echo "Backup and restore round trip: PASS"

echo "Production Docker startup, works API, byte-matched JS bundles and service worker: PASS"
