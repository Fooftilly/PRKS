#!/usr/bin/env bash
# Upgrade a Library from one PRKS image to another, as an operator would:
# set up an owner and a Tag on OLD, stop it, run NEW's migrate on the same
# data root and database, start NEW, and require the Tag to be there.
#
# An image with backend/db/schema/850_runtime_privileges.sql applies the
# schema only through `migrate`, as prks_owner, and serves as prks, a member
# of prks_runtime. An older image owns everything as prks and migrates at
# start. Between the two, the script runs the documented role split
# (docs/postgresql-architecture.md §9.4) before NEW's migrate.
#
# With --expect-recreate, NEW changes a schema file that OLD applied. NEW must
# then refuse to migrate and leave the Library as OLD reads it.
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
postgres="public.ecr.aws/docker/library/postgres:18.6@sha256:74935e72241653ca55e0414067e6d8763aceb8a810eb51b452253ec3dcfc4336"
name="prks-upgrade-${GITHUB_RUN_ID:-$$}-${GITHUB_RUN_ATTEMPT:-1}"
database="${name}-db"
network="${name}-net"
volume="${name}-data"
url="https://127.0.0.1:18081"
# The client's password, one-time code, passkey key and cookie jar.
client="$(mktemp -d)"
jar="$client/jar"
tls="$(mktemp -d)"
# shellcheck source=scripts/ci/disposable_tls.sh
source "$(dirname "${BASH_SOURCE[0]}")/../ci/disposable_tls.sh"
# shellcheck source=scripts/ci/passkey_client.sh
source "$(dirname "${BASH_SOURCE[0]}")/../ci/passkey_client.sh"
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
  rm -rf "$tls" "$client"
}
trap cleanup EXIT

split_roles() {
  docker run --rm --entrypoint test "$1" -f /app/backend/db/schema/850_runtime_privileges.sql
}
old_split=no
split_roles "$old" && old_split=yes
new_split=no
split_roles "$new" && new_split=yes
if [[ "$old_split" == yes && "$new_split" == no ]]; then
  echo "::error::$new predates the role split of $old."
  exit 1
fi
if [[ "$expect" == recreate && "$old_split" != "$new_split" ]]; then
  echo "::error::A changed schema file and the role split in one upgrade are not supported."
  exit 1
fi

docker network create "$network" >/dev/null
docker volume create "$volume" >/dev/null
db_secret="$(openssl rand -hex 32)"
owner_db_secret="$(openssl rand -hex 32)"
docker run -d --name "$database" --network "$network" --network-alias db \
  --env POSTGRES_DB=prks --env POSTGRES_USER=postgres \
  --env POSTGRES_PASSWORD="$(openssl rand -hex 32)" \
  --env POSTGRES_INITDB_ARGS="--locale-provider=builtin --builtin-locale=PG_UNICODE_FAST" \
  --tmpfs /var/lib/postgresql:rw,size=256m \
  "$postgres" >/dev/null
for attempt in $(seq 1 60); do
  docker exec "$database" pg_isready -h 127.0.0.1 -U postgres -d prks >/dev/null 2>&1 && break
  [[ "$attempt" -eq 60 ]] && { echo "::error::PostgreSQL did not become ready."; exit 1; }
  sleep 1
done

superuser() {
  docker exec -i "$database" psql --no-psqlrc -q -v ON_ERROR_STOP=1 -U postgres -d prks \
    --set=password="$db_secret" --set=owner_password="$owner_db_secret" --set=days=365 "$@"
}

if [[ "$old_split" == yes ]]; then
  # As docker/postgres/initdb/10-prks-role.sh.
  superuser <<'SQL'
SELECT (pg_catalog.now() + pg_catalog.make_interval(days => :days))::text AS valid_until \gset
CREATE ROLE prks_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'owner_password' VALID UNTIL :'valid_until';
CREATE ROLE prks_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE prks LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS IN ROLE prks_runtime PASSWORD :'password' VALID UNTIL :'valid_until';
ALTER DATABASE prks OWNER TO prks_owner;
REVOKE CONNECT, TEMPORARY ON DATABASE prks FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE prks TO prks;
SQL
else
  superuser <<'SQL'
CREATE ROLE prks LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'password';
ALTER DATABASE prks OWNER TO prks;
SQL
fi
# A new volume belongs to root; the image runs as user 1000.
docker run --rm --user 0 --volume "$volume:/data" --entrypoint chown "$old" 1000:1000 /data

migrate() {
  docker run --rm --network "$network" --volume "$volume:/data" --env PRKS_STORAGE=/data \
    --env PRKS_DATABASE_URL="postgresql://prks_owner:${owner_db_secret}@db:5432/prks" \
    "$1" migrate
}

launch() {
  # An image with the role split serves only a migrated schema.
  if split_roles "$1"; then
    migrate "$1" >/dev/null
  fi
  start "$1"
}

start() {
  docker run -d --name "$name" --network "$network" --publish 127.0.0.1:18081:8080 \
    --volume "$volume:/data" --env PRKS_STORAGE=/data \
    --volume "$tls:/run/prks-tls:ro" \
    --env PRKS_TLS_CERT_FILE=/run/prks-tls/cert.pem --env PRKS_TLS_KEY_FILE=/run/prks-tls/key.pem \
    --env PRKS_DATABASE_URL="postgresql://prks:${db_secret}@db:5432/prks" \
    "$1" >/dev/null
}

# The client runs in the new image: an old one may lack fido2. It signs in
# with the password alone where the image has no passkeys.
client_run() { passkey_client "$new" "$url" "$tls" "$client" "$@"; }

# An owner set up by an image without passkeys has none after the upgrade:
# the operator issues a one-time code, as login-security.md has it.
enroll_upgraded_owner() {
  docker exec "$name" python /app/prks_app.py admin reset-passkeys owner --root /data \
    | sed -n 's/^One-time code: //p' > "$client/code"
  [[ -s "$client/code" ]] || { echo "::error::$1 issued no one-time code for the owner."; exit 1; }
  client_run enroll --code-file /state/code
}

signed_in() {
  for attempt in $(seq 1 60); do
    status=0
    if curl --silent --fail --max-time 2 --output /dev/null "$url/readyz"; then
      client_run sign-in --login owner --jar /state/jar || status=$?
      [[ "$status" -eq 0 ]] && return 0
      if [[ "$status" -eq 3 ]]; then
        enroll_upgraded_owner "$1"
        continue
      fi
    fi
    docker inspect --format '{{.State.Running}}' "$name" | grep -qx true \
      || { echo "::error::$1 exited before it was ready."; exit 1; }
    sleep 1
  done
  echo "::error::$1 did not become ready."
  exit 1
}

launch "$old"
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
(umask 077; printf '%s' "$owner_secret" > "$client/password")
# An image with passkeys prints a one-time code for the first passkey; it
# goes to an owner-only file, never to the log.
"${admin[@]}" complete --root /data --login owner --password-file /tmp/owner-password \
  | sed -n 's/^One-time code: //p' > "$client/code"
if [[ -s "$client/code" ]]; then
  for attempt in $(seq 1 60); do
    curl --silent --fail --max-time 2 --output /dev/null "$url/readyz" && break
    [[ "$attempt" -eq 60 ]] && { echo "::error::$old did not become ready."; exit 1; }
    sleep 1
  done
  client_run enroll --code-file /state/code
fi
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

if [[ "$old_split" == no && "$new_split" == yes ]]; then
  # The role split of an existing database, as README.md has it.
  role_split="$(cat <<'SQL'
BEGIN;
SELECT (pg_catalog.now() + pg_catalog.make_interval(days => :days))::text AS valid_until \gset
CREATE ROLE prks_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'owner_password' VALID UNTIL :'valid_until';
CREATE ROLE prks_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
ALTER ROLE prks VALID UNTIL :'valid_until';
REASSIGN OWNED BY prks TO prks_owner;
GRANT prks_runtime TO prks;
REVOKE CONNECT, TEMPORARY ON DATABASE prks FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE prks TO prks;
COMMIT;
SQL
)"
  # A split that stops before COMMIT changes nothing, so it can run again.
  if superuser <<<"${role_split/COMMIT;/SELECT 1 / 0;}" 2>/dev/null; then
    echo "::error::The role split with a failing last statement succeeded."
    exit 1
  fi
  left="$(superuser -tA <<<"SELECT count(*) FROM pg_roles WHERE rolname IN ('prks_owner', 'prks_runtime')
    UNION ALL SELECT count(*) FROM pg_class WHERE relowner <> 'prks'::regrole AND relnamespace = 'prks'::regnamespace
    UNION ALL SELECT count(*) FROM pg_roles WHERE rolname = 'prks' AND rolvaliduntil IS NOT NULL")"
  if [[ "$left" != $'0\n0\n0' ]]; then
    echo "::error::A failed role split left changes behind: $left"
    exit 1
  fi
  superuser <<<"$role_split"
  expiring="$(superuser -tA <<<"SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles
    WHERE rolname IN ('prks', 'prks_owner')
      AND rolvaliduntil BETWEEN now() + interval '364 days' AND now() + interval '366 days'")"
  if [[ "$expiring" != "prks,prks_owner" ]]; then
    echo "::error::After the role split the passwords expiring in 365 days are: $expiring"
    exit 1
  fi
fi

if [[ "$expect" == "upgrade" ]]; then
  launch "$new"
  kept_library "$new"
  echo "Upgrade from $old to $new kept the Library: PASS"
  exit 0
fi

if [[ "$new_split" == yes ]]; then
  status=0
  log="$(timeout 120 docker run --rm --network "$network" --volume "$volume:/data" --env PRKS_STORAGE=/data \
    --env PRKS_DATABASE_URL="postgresql://prks_owner:${owner_db_secret}@db:5432/prks" "$new" migrate 2>&1)" \
    || status=$?
  refused=1
else
  start "$new"
  status="$(timeout 120 docker wait "$name")" || { echo "::error::$new did not refuse the changed schema."; exit 1; }
  log="$(docker logs "$name" 2>&1)"
  docker rm "$name" >/dev/null
  refused=2
fi
# A changed or removed schema file asks to recreate the instance; removing the
# newest one asks for the release that migrated it.
if [[ "$status" != "$refused" || ( "$log" != *"recreate this instance"* && "$log" != *"Run the PRKS release that migrated it"* ) ]]; then
  echo "::error::$new exited with status $status, not a schema refusal."
  exit 1
fi
launch "$old"
kept_library "$old"
echo "$new refused the Library of $old and left it intact: PASS"
