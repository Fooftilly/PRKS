#!/usr/bin/env bash
# PostgreSQL Compose acceptance (docs/postgresql-architecture.md §12.3, §11.1; L-D-1 #630).
#
# Runs docker-compose.yml as an operator would: db, migrate, web and
# worker on a fresh data root, first-run setup with `prks_app.py admin`, then
# restarts (web and worker alone too), an upgrade-style migrate beside a running
# stack, database copies refused after the original moved on (by migrate, web
# and worker), a simulated migrate killed between its database bump and its
# marker write (set with psql: no fault hooks in the image), and a recreated
# database volume that bootstrap refuses; a runtime password rotation, a
# verify-full connection to a disposable TLS database, and security events
# forwarded to a disposable TLS syslog server. web serves HTTPS from a
# disposable certificate, as Compose requires; without one it refuses to start.
#
# Usage: test_postgres_compose.sh [restarts|credentials]
# Without an argument every check runs. CI runs the two parts side by side: each
# starts its own stack, then `restarts` checks restarts, stale copies and the
# recreated volume, and `credentials` checks database TLS, password rotation
# and log forwarding.
#
# Environment: PRKS_COMPOSE_SKIP_BUILD=1 reuses an existing prks:latest;
# PRKS_COMPOSE_EXTRA_FILE adds one more Compose file (a local image override).
set -euo pipefail

part="${1:-all}"
case "$part" in
  all | restarts | credentials) ;;
  *) echo "usage: $0 [restarts|credentials]" >&2; exit 2 ;;
esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/ci/disposable_tls.sh
source "$root/scripts/ci/disposable_tls.sh"
# shellcheck source=scripts/ci/compose_secrets.sh
source "$root/scripts/ci/compose_secrets.sh"
temp="$(mktemp -d)"
# Until the Compose arguments exist, cleanup only removes the directory.
trap 'rm -rf "$temp"' EXIT
umask 077
project="prkspg${GITHUB_RUN_ID:-$$}${GITHUB_RUN_ATTEMPT:-1}"
port="${PRKS_PUBLISH_PORT:-18080}"

compose_secrets "$temp"
mkdir -m 700 "$temp/data"
export PRKS_DATA_DIR="$temp/data"
export PRKS_PUBLISH_PORT="$port"
# web runs as UID:GID below, the owner of the owner-only key.
disposable_tls "$temp/tls"
export PRKS_TLS_DIR="$temp/tls"
https=(--cacert "$temp/tls/cert.pem")
export PRKS_SESSION_IDLE_MINUTES=30 PRKS_SESSION_MAX_HOURS=9
export PRKS_SECURITY_LOG_RETENTION_DAYS=30 PRKS_SECURITY_LOG_MAX_BYTES=268435456
# Empty: Compose's default lifetime (365 days), whatever the caller's shell sets.
export PRKS_DB_ROLE_VALID_DAYS=
export UID
GID="$(id -g)"
export GID

compose=(docker compose --project-name "$project" --file "$root/docker-compose.yml")
if [[ -n "${PRKS_COMPOSE_EXTRA_FILE:-}" ]]; then
  compose+=(--file "$PRKS_COMPOSE_EXTRA_FILE")
fi

stop_sink() {
  [[ -n "${sink_pid:-}" ]] || return 0
  kill "$sink_pid" 2>/dev/null || true
  wait "$sink_pid" 2>/dev/null || true
  sink_pid=
}

cleanup() {
  status=$?
  trap - EXIT
  stop_sink
  if (( status != 0 )); then
    printf '%s\n' "PostgreSQL Compose acceptance failed; recent logs:"
    "${compose[@]}" logs --tail 40 2>&1 || true
  fi
  # A stack left running keeps its ports and subnet, so the next run cannot start.
  if ! down=$("${compose[@]}" down --volumes --remove-orphans 2>&1); then
    printf 'FAIL: cannot remove Compose project %s:\n%s\n' "$project" "$down" >&2
    (( status != 0 )) || status=1
  fi
  rm -rf "$temp"
  (( status != 0 )) || echo "PostgreSQL Compose acceptance PASS"
  exit "$status"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

same_image_as_web() {
  # same_image_as_web OUT COMPOSE_ARGS...: write to OUT a Compose file that runs admin-events from
  # the image web resolves to, so a local image override (PRKS_COMPOSE_EXTRA_FILE) covers it too.
  local out=$1 image
  shift
  image=$(docker compose "$@" config --format json \
    | python3 -c 'import json, sys; print(json.load(sys.stdin)["services"]["web"]["image"])') \
    || fail "cannot resolve the image of web"
  printf 'services:\n  admin-events:\n    image: "%s"\n' "$image" > "$out"
}

lacks() {
  # lacks VALUE FILE WHAT: fail with WHAT when FILE holds VALUE, and also when FILE cannot be searched.
  local found=0
  grep -qF -e "$1" -- "$2" || found=$?
  case $found in
    0) fail "$3" ;;
    1) ;;
    *) fail "cannot search $2 (grep exit $found)" ;;
  esac
}

pass() {
  echo "ok: $*"
}

query() {
  # As the superuser, over the bridge network with its secret, read inside the
  # container: copies need CREATEDB, which no PRKS role has.
  "${compose[@]}" exec -T db sh -eu -c '
    PGPASSWORD="$(cat /run/secrets/prks_db_admin_password)"
    export PGPASSWORD
    exec psql --no-psqlrc --tuples-only --no-align \
      --set ON_ERROR_STOP=1 --username postgres --dbname "${2:-prks}" \
      --host db --command "$1"
  ' sh "$1" "${2:-prks}"
}

db_state() {
  query "SELECT start_generation || ':' || start_token FROM prks.instance" "${1:-prks}"
}

marker_state() {
  python3 -c '
import json, sys
doc = json.load(open(sys.argv[1]))
print("%s:%s" % (doc.get("start_generation", 0), doc.get("start_token", "")))
' "$temp/data/prks-root.json"
}

readyz() {
  curl "${https[@]}" --silent --output /dev/null --write-out '%{http_code}' --max-time 5 \
    "https://127.0.0.1:$port/readyz" || true
}

wait_for() {
  # wait_for SECONDS DESCRIPTION COMMAND...
  local deadline=$((SECONDS + $1)) what=$2
  shift 2
  until "$@"; do
    (( SECONDS < deadline )) || fail "timed out waiting for $what"
    sleep 2
  done
}

is_ready() { [[ "$(readyz)" == 200 ]]; }
is_healthy() {
  [[ "$(docker inspect --format '{{.State.Health.Status}}' "$("${compose[@]}" ps -q web)")" == healthy ]]
}
is_paired() { [[ "$(db_state)" == "$(marker_state)" ]]; }

stale_start() {
  # stale_start SERVICE DATABASE ROLE...: runs prks_app.py ROLE in a one-off
  # SERVICE container against DATABASE (a copy) instead of prks.
  local service=$1
  shift
  "${compose[@]}" run --rm --no-deps --entrypoint sh "$service" -c '
    copy=$1
    shift
    # migrate holds only the owner URL secret; web and worker the runtime one.
    secret=/run/secrets/prks_database_url
    [ -r "$secret" ] || secret=/run/secrets/prks_owner_database_url
    PRKS_DATABASE_URL="$(sed "s#/prks\$#/$copy#" "$secret")" \
    PRKS_DATABASE_URL_FILE= exec python /app/prks_app.py "$@"
  ' sh "$@"
}

refuses_stale() {
  # refuses_stale SERVICE DATABASE ROLE...: the start fails as a stale copy and
  # changes neither the copy nor the marker.
  local copy_before refusal
  copy_before=$(db_state "$2")
  if refusal=$(stale_start "$@" 2>&1); then
    fail "$1 started on the stale copy $2"
  fi
  grep -q "stale copy" <<<"$refusal" || fail "$1 refused $2 for another reason: $refusal"
  [[ "$(db_state "$2")" == "$copy_before" ]] || fail "$1 bumped the refused copy $2"
  is_paired || fail "$1 on the refused copy $2 changed the marker"
}

wait_settled() {
  # web ready and healthy, every start done: database and marker equal, at
  # generation $1.
  local deadline database marker
  wait_for 120 "web to be ready" is_ready
  wait_for 120 "web to be healthy" is_healthy
  deadline=$((SECONDS + 60))
  while true; do
    database=$(db_state)
    marker=$(marker_state)
    [[ "${database%%:*}" == "$1" && "$database" == "$marker" ]] && return 0
    (( SECONDS < deadline )) \
      || fail "generation $1 on both sides; database ${database%%:*}, marker ${marker%%:*}"
    sleep 2
  done
}

settle_after() {
  # settle_after COUNT: COUNT starts since the last settled generation are done.
  generation=$((generation + $1))
  wait_settled "$generation"
}

if [[ "${PRKS_COMPOSE_SKIP_BUILD:-0}" != 1 ]]; then
  "${compose[@]}" build web
fi
"${compose[@]}" config --quiet

# --- web without HTTPS refuses to start ---------------------------------------------

if refusal=$(PRKS_TLS_CERT_FILE= PRKS_TLS_KEY_FILE= "${compose[@]}" run --rm --no-deps web serve --host 0.0.0.0 2>&1); then
  fail "web started over plain HTTP on every container interface"
fi
grep -q "needs a loopback bind" <<<"$refusal" || fail "plain-HTTP web refused for another reason: $refusal"
if refusal=$(PRKS_TLS_CERT_FILE= PRKS_TLS_KEY_FILE= PRKS_PUBLIC_ORIGIN=https://prks.example \
    "${compose[@]}" run --rm --no-deps web serve --host 0.0.0.0 2>&1); then
  fail "web started behind a public origin without a trusted proxy"
fi
grep -q "needs PRKS_TRUSTED_PROXIES" <<<"$refusal" || fail "proxy web refused for another reason: $refusal"
pass "web refuses plain HTTP off loopback, and a public origin without a trusted proxy"
if refusal=$(PRKS_SECURITY_LOG_MAX_BYTES=1 "${compose[@]}" run --rm --no-deps web serve --host 0.0.0.0 2>&1); then
  fail "web started with an invalid security log budget"
fi
grep -q "PRKS_SECURITY_LOG_MAX_BYTES must be" <<<"$refusal" \
  || fail "web refused an invalid security log budget for another reason: $refusal"
if refusal=$(PRKS_SESSION_IDLE_DAYS=7 "${compose[@]}" run --rm --no-deps web serve --host 0.0.0.0 2>&1); then
  fail "web started with a retired session setting"
fi
grep -q "PRKS_SESSION_IDLE_DAYS is no longer read" <<<"$refusal" \
  || fail "web refused a retired session setting for another reason: $refusal"
pass "web refuses an invalid security log setting and a retired session setting"

# --- first run --------------------------------------------------------------------

if refusal=$(PRKS_DB_ROLE_VALID_DAYS=0 "${compose[@]}" run --rm --no-deps db 2>&1); then
  fail "db started with an invalid password lifetime"
fi
grep -q "PRKS_DB_ROLE_VALID_DAYS must be a whole number from 1 to 3650" <<<"$refusal" \
  || fail "db refused an invalid password lifetime for another reason: $refusal"
"${compose[@]}" run --rm --no-deps --entrypoint sh db -c 'test ! -e "$PGDATA/PG_VERSION"' \
  || fail "an invalid password lifetime left an initialized database volume"
pass "db refuses an invalid password lifetime before it initializes the volume"
# The corrected start below initializes the same volume: both roles get 365 days.

"${compose[@]}" up --detach
db=$("${compose[@]}" ps -q db)
mount=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Type}}:{{.Name}}{{end}}{{end}}' "$db")
[[ "$mount" == "volume:${project}_pgdata" ]] || fail "db does not use the named volume at /var/lib/postgresql"
bindings=$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$db")
[[ "$bindings" == "null" || "$bindings" == "{}" ]] || fail "db publishes a host port"
for service in web worker; do
  container=$("${compose[@]}" ps -q "$service")
  secret=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/run/secrets/prks_database_url"}}yes{{end}}{{end}}' "$container")
  [[ "$secret" == yes ]] || fail "$service does not list the prks_database_url secret"
done
pass "volume at /var/lib/postgresql, no db host port, web and worker list the URL secret"
for service in web worker; do
  container=$("${compose[@]}" ps -q "$service")
  owner_secret=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/run/secrets/prks_owner_database_url"}}yes{{end}}{{end}}' "$container")
  [[ -z "$owner_secret" ]] || fail "$service holds the schema owner's URL secret"
done
pass "only migrate holds the schema owner's URL"

# The bridge interface needs the password (never trust), and the cluster has
# the builtin locale, which a restart never changes on an existing volume.
if "${compose[@]}" exec -T db sh -eu -c '
  export PGPASSWORD="definitely-not-the-generated-password"
  exec psql --no-psqlrc --tuples-only --no-align --set ON_ERROR_STOP=1 \
    --username prks --dbname prks --host db --command "SELECT 1"
' >/dev/null 2>&1; then
  fail "db accepted an incorrect password on its bridge interface"
fi
[[ "$(query "SELECT current_setting('server_version_num')::int / 10000")" == 18 ]] || fail "not PostgreSQL 18"
[[ "$(query "SELECT datlocprovider::text || '|' || datlocale FROM pg_database WHERE datname = current_database()")" \
   == "b|PG_UNICODE_FAST" ]] || fail "db does not use the builtin PG_UNICODE_FAST locale"
pass "db refuses a wrong password; PostgreSQL 18 with the builtin locale"
[[ "$(query "SELECT bool_or(r.rolsuper OR r.rolbypassrls), pg_get_userbyid(d.datdba) FROM pg_roles r, pg_database d \
            WHERE r.rolname IN ('prks', 'prks_owner') AND d.datname = 'prks' GROUP BY d.datdba")" == "f|prks_owner" ]] \
  || fail "a PRKS role is privileged, or prks_owner does not own the database"
pass "prks_owner owns the database; no PRKS role bypasses row-level security"
[[ "$(query "SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles WHERE rolname IN ('prks', 'prks_owner')
            AND rolvaliduntil BETWEEN now() + interval '364 days' AND now() + interval '366 days'")" == "prks,prks_owner" ]] \
  || fail "the passwords of prks and prks_owner do not expire in 365 days"
[[ "$(query "SELECT rolvaliduntil IS NULL FROM pg_roles WHERE rolname = 'postgres'")" == t ]] \
  || fail "the recovery role postgres has a VALID UNTIL time"
wait_for 60 "web to report its password expiry" \
  bash -c '"$@" logs web 2>&1 | grep -q "The password of database role prks expires on .*, in 365 days"' sh "${compose[@]}"
pass "the passwords of prks and prks_owner expire in 365 days, and web reports it; postgres never expires"
[[ "$(query "SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_authid
            WHERE rolname IN ('prks', 'prks_owner') AND rolpassword LIKE 'SCRAM-SHA-256\$%'")" == "prks,prks_owner" ]] \
  || fail "a PRKS role password is not a SCRAM-SHA-256 verifier"
[[ "$(query "SELECT bool_and(auth_method = 'scram-sha-256') FROM pg_hba_file_rules WHERE type = 'host' AND address = 'all'")" == t ]] \
  || fail "the database does not ask network clients for SCRAM-SHA-256"
pass "network logins use SCRAM-SHA-256 verifiers"

as_runtime() {
  # As prks, the role web and worker connect as, over the bridge network.
  "${compose[@]}" exec -T db sh -eu -c '
    PGPASSWORD="$(cat /run/secrets/prks_db_password)"
    export PGPASSWORD
    exec psql --no-psqlrc --tuples-only --no-align --set ON_ERROR_STOP=1 --set VERBOSITY=sqlstate \
      --username prks --dbname prks --host db --command "$1"
  ' sh "$1"
}

# migrate applied the schema and left the root alone: nothing is set up yet.
[[ "$(query "SELECT count(*) FROM prks.instance")" == 0 ]] || fail "an instance row before setup"
wait_for 60 "web to bind the new root" test -f "$temp/data/prks-root.json"
[[ "$(readyz)" != 200 ]] || fail "web is ready before setup"
"${compose[@]}" ps --status running --services | grep -qx worker || fail "the worker is not waiting"
pass "first run: schema applied, root bound by web, web not ready and worker waiting before setup"
[[ "$(as_runtime "SELECT current_user")" == prks ]] || fail "cannot query as the runtime role prks"
for statement in "ALTER TABLE prks.works NO FORCE ROW LEVEL SECURITY" \
                 "ALTER TABLE prks.works DISABLE ROW LEVEL SECURITY" \
                 "CREATE TABLE prks.probe (x int)" "CREATE SCHEMA probe" \
                 "DELETE FROM prks.schema_migrations"; do
  # Only insufficient_privilege counts: a failed login or a SQL error proves nothing.
  if refusal="$(as_runtime "$statement" 2>&1 >/dev/null)"; then
    fail "the runtime role could run: $statement"
  fi
  [[ "$refusal" == *42501* ]] || fail "not refused for privilege ($refusal): $statement"
done
pass "the runtime role cannot turn off row-level security, change the schema or its ledger"

# --- setup -------------------------------------------------------------------------

token="$(openssl rand -hex 32)"
printf '%s' "$token" | "${compose[@]}" exec -T web sh -c 'umask 077; cat > /tmp/bootstrap-token'
printf '%s' "owner-password-$(openssl rand -hex 8)" \
  | "${compose[@]}" exec -T web sh -c 'umask 077; cat > /tmp/owner-password'
admin=("${compose[@]}" exec -T -e PRKS_BOOTSTRAP_TOKEN_FILE=/tmp/bootstrap-token web
       python /app/prks_app.py admin bootstrap)
"${admin[@]}" issue-token --root /data
# The one-time code is a credential: count it, never print it to the log.
completed="$("${admin[@]}" complete --root /data --login owner --password-file /tmp/owner-password)" \
  || fail "bootstrap complete failed"
printed="$(grep -c '^One-time code: ' <<<"$completed" || true)"
unset completed
[[ "$printed" == 1 ]] || fail "bootstrap complete printed no one-time code"
# The claim is generation 1; web and the worker each bump once when they see setup ready.
wait_settled 3
pass "bootstrap; web ready and healthy; database and marker at generation 3"
[[ "$(curl "${https[@]}" --silent --output /dev/null --write-out '%{http_code}' "https://127.0.0.1:$port/healthz")" == 200 ]] \
  || fail "/healthz"
[[ "$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 "http://127.0.0.1:$port/healthz" || true)" != 200 ]] \
  || fail "web answered plain HTTP"
pass "web answers HTTPS only"
lifetime="$("${compose[@]}" exec -T web python -c 'import os
from backend.domain.identity.sessions import lifetime_from_env
lifetime = lifetime_from_env(os.environ)
print(int(lifetime.idle.total_seconds()), int(lifetime.maximum.total_seconds()))')"
[[ "$lifetime" == "1800 32400" ]] || fail "web reads the session limits from .env as $lifetime"
pass "web reads the session limits that .env sets"
log_policy="$("${compose[@]}" exec -T web python -c 'import json
with open("/data/prks-security.log.policy", "rb") as f:
    stored = json.load(f)
print(stored["retention_days"], stored["max_bytes"])
with open("/data/prks-security.log", encoding="utf-8") as f:
    print(any(json.loads(line).get("process") == "admin" for line in f))')"
[[ "$log_policy" == $'30 268435456\nTrue' ]] \
  || fail "web stores the security log settings from .env, and admin writes under them: $log_policy"
pass "web stores the security log settings that .env sets; admin in web writes under the same policy"

# --- an upgrade-style migrate beside the running stack ------------------------------

out=$("${compose[@]}" run --rm --no-deps migrate)
grep -q "start generation 4" <<<"$out" || fail "migrate beside web and worker did not bump: $out"
wait_settled 4
generation=4
pass "migrate runs and bumps under the shared lease while web and worker hold it"

check_restarts() {
  # --- restart; a copy taken before it is refused afterwards --------------------------

  "${compose[@]}" stop web worker
  query "CREATE DATABASE prks_copy TEMPLATE prks OWNER prks_owner" >/dev/null
  "${compose[@]}" down
  "${compose[@]}" up --detach
  # migrate, web and worker each bump once.
  settle_after 3
  [[ "$(query "SELECT count(*) FROM prks.users")" == 1 ]] || fail "the owner did not survive down/up"
  pass "down/up keeps the database volume; every start bumped once (generation $generation)"

  refuses_stale migrate prks_copy migrate
  pass "a database copy taken before the restart is refused against the root"

  "${compose[@]}" up --detach --force-recreate
  settle_after 3
  pass "container recreation keeps the data; generation $generation"

  # web and worker restarted without migrate still move the marker, one bump each.
  "${compose[@]}" restart web worker
  settle_after 2
  pass "restart of web and worker alone bumps database and marker (generation $generation)"

  # --- migrate killed between its database bump and its marker write ----------------

  # A copy taken before the interrupted bump. web and worker come back without
  # migrate (`compose start` would also start the finished migrate again).
  "${compose[@]}" stop web worker
  query "CREATE DATABASE prks_before_bump TEMPLATE prks OWNER prks_owner" >/dev/null
  "${compose[@]}" up --detach --no-deps web worker
  settle_after 2

  query "UPDATE prks.instance SET prev_start_token = start_token, start_token = md5(random()::text), \
         start_generation = start_generation + 1" >/dev/null
  is_not_ready() { [[ "$(readyz)" == 503 ]]; }
  wait_for 30 "web to turn not ready" is_not_ready
  out=$("${compose[@]}" run --rm --no-deps migrate)
  grep -q "reconciled an interrupted start" <<<"$out" || fail "migrate did not reconcile: $out"
  settle_after 2
  pass "a bump without its marker write keeps web not ready until the next start reconciles it"

  # The copy from before that bump is now an older cluster: every role refuses it.
  # A second web would first meet the running web's content lock, so web stops.
  refuses_stale migrate prks_before_bump migrate
  refuses_stale worker prks_before_bump worker
  "${compose[@]}" stop web
  refuses_stale web prks_before_bump serve --host 0.0.0.0
  "${compose[@]}" up --detach --no-deps web
  settle_after 1
  pass "a copy taken before the interrupted bump is refused by migrate, worker and web"
}

check_credentials_and_forwarding() {
  # --- a verifying database connection: sslmode=verify-full -------------------------

  # A disposable server certificate for the service name, and a CA that did not sign it.
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj "/CN=db" \
    -addext "subjectAltName=DNS:db" -keyout "$temp/db-key.pem" -out "$temp/db-cert.pem" 2>/dev/null
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj "/CN=other" \
    -keyout "$temp/other-key.pem" -out "$temp/other-ca.pem" 2>/dev/null
  for name in key cert; do
    "${compose[@]}" exec -T -u postgres db sh -c 'umask 077; cat > "$PGDATA/prks-test-server.$1"' sh "$name" \
      < "$temp/db-$name.pem"
  done
  query "ALTER SYSTEM SET ssl_cert_file = 'prks-test-server.cert'" >/dev/null
  query "ALTER SYSTEM SET ssl_key_file = 'prks-test-server.key'" >/dev/null
  query "ALTER SYSTEM SET ssl = on" >/dev/null
  query "SELECT pg_reload_conf()" >/dev/null
  ssl_on() { [[ "$(query "SHOW ssl")" == on ]]; }
  wait_for 30 "the database to serve TLS" ssl_on
  for name in db-cert other-ca; do
    "${compose[@]}" exec -T web sh -c 'cat > "/tmp/$1.pem"' sh "$name" < "$temp/$name.pem"
  done
  verify=$("${compose[@]}" exec -T web python -c '
import socket
import psycopg
from psycopg.conninfo import make_conninfo
from backend.db.config import load_database_config

base = load_database_config(role="web").conninfo

def attempt(**params):
    conninfo = load_database_config({"PRKS_DATABASE_URL": make_conninfo(base, **params)}, role="web").conninfo
    try:
        with psycopg.connect(conninfo, connect_timeout=10) as conn:
            row = conn.execute("SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()").fetchone()
            return "tls" if row and row[0] else "plain"
    except psycopg.OperationalError:
        return "refused"

print(attempt(sslmode="verify-full", sslrootcert="/tmp/db-cert.pem"),
      attempt(sslmode="verify-full", sslrootcert="/tmp/other-ca.pem"),
      attempt(sslmode="verify-full", sslrootcert="/tmp/db-cert.pem",
              host="wrong.invalid", hostaddr=socket.gethostbyname("db")))
')
  [[ "$verify" == "tls refused refused" ]] \
    || fail "verify-full did not connect only to the certified server (right CA, wrong CA, wrong name): $verify"
  pass "the runtime role connects with sslmode=verify-full; a wrong CA or host name is refused"

  # --- rotating passwords (scripts/rotate-db-password) over a verifying URL ---------

  cat > "$temp/db-ca.yml" <<YAML
services:
  web:
    volumes: ["$temp/db-cert.pem:/run/prks-db-ca.pem:ro"]
  worker:
    volumes: ["$temp/db-cert.pem:/run/prks-db-ca.pem:ro"]
  migrate:
    volumes: ["$temp/db-cert.pem:/run/prks-owner-ca.pem:ro"]
YAML
  chmod 644 "$temp/db-cert.pem"
  compose_ca=("${compose[@]:2}" --file "$temp/db-ca.yml")
  printf 'postgresql://prks:%s@db:5432/prks?sslmode=verify-full&sslrootcert=/run/prks-db-ca.pem\n' "$password" \
    > "$temp/database_url"
  docker compose "${compose_ca[@]}" up --detach --force-recreate --no-deps web worker
  settle_after 2
  old_password="$password"
  # The new verifier keeps the server's SCRAM work factor, and the change commits
  # durably even when the server commits asynchronously.
  query "ALTER SYSTEM SET scram_iterations = 8192" >/dev/null
  query "ALTER SYSTEM SET synchronous_commit = off" >/dev/null
  query "SELECT pg_reload_conf()" >/dev/null
  "$root/scripts/rotate-db-password" prks "${compose_ca[@]}" \
    || fail "scripts/rotate-db-password prks failed"
  password="$(cat "$temp/db_password")"
  [[ "$(query "SELECT rolpassword FROM pg_authid WHERE rolname = 'prks'")" == 'SCRAM-SHA-256$8192:'* ]] \
    || fail "the rotation did not use the server's scram_iterations"
  query "ALTER SYSTEM RESET scram_iterations" >/dev/null
  query "ALTER SYSTEM RESET synchronous_commit" >/dev/null
  query "SELECT pg_reload_conf()" >/dev/null
  [[ "$password" != "$old_password" && ! -e "$temp/db_password.new" && ! -e "$temp/database_url.new" ]] \
    || fail "the rotation did not install its staged files"
  grep -q "sslmode=verify-full" "$temp/database_url" && grep -q "sslrootcert=/run/prks-db-ca.pem" "$temp/database_url" \
    || fail "the rotated URL lost its TLS settings"
  # web and worker each start with the new password and bump once.
  settle_after 2
  transport=$(docker compose "${compose_ca[@]}" exec -T web python -c '
import psycopg
from backend.db.config import load_database_config
with psycopg.connect(load_database_config(role="web").conninfo) as conn:
    print(conn.execute("SELECT current_user, ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()").fetchone())
')
  [[ "$transport" == "('prks', True)" ]] || fail "web does not connect as prks over TLS after the rotation: $transport"
  [[ "$(as_runtime "SELECT current_user")" == prks ]] || fail "the new runtime password does not sign in"
  if refusal=$("${compose[@]}" exec -T db sh -c '
    PGPASSWORD="$1" exec psql --no-psqlrc --username prks --dbname prks --host db \
      --command "SELECT 1"' sh "$old_password" 2>&1); then
    fail "the old runtime password still signs in"
  fi
  # psql prints no SQLSTATE for a refused connection, only the server's message.
  [[ "$refusal" == *'password authentication failed for user "prks"'* ]] || fail "the old runtime password failed for another reason: $refusal"
  # A refusal after a right password (here a startup option the server rejects
  # once it has checked the password) is not a password problem: the rotation
  # stops before it changes anything.
  verifier_before="$(query "SELECT rolpassword FROM pg_authid WHERE rolname = 'prks'")"
  cp "$temp/database_url" "$temp/database_url.kept"
  sed -i 's|sslmode=verify-full|options=-c%20lock_timeout%3Dnot-a-time\&sslmode=verify-full|' "$temp/database_url"
  if out=$("$root/scripts/rotate-db-password" prks "${compose_ca[@]}" 2>&1); then
    fail "the rotation went on although the current password is right"
  fi
  cat "$temp/database_url.kept" > "$temp/database_url"
  rm "$temp/database_url.kept"
  [[ "$out" == *"reason other than its password"* && "$(cat "$temp/db_password")" == "$password" \
    && ! -e "$temp/db_password.new" \
    && "$(query "SELECT rolpassword FROM pg_authid WHERE rolname = 'prks'")" == "$verifier_before" ]] \
    || fail "the rotation refused after a right password changed something: $out"
  # An expired role signs in with no password: web names the expiry as a cause,
  # and a rotation renews the role with the default validity in the password's
  # transaction.
  query "ALTER ROLE prks VALID UNTIL '2000-01-01'" >/dev/null
  docker compose "${compose_ca[@]}" up --detach --force-recreate --no-deps web
  wait_for 60 "web to refuse the expired role" \
    bash -c '"$@" logs web 2>&1 | grep -q "the role.s VALID UNTIL time may have passed"' sh "${compose[@]}"
  [[ "$(readyz)" != 200 ]] || fail "web is ready although its role has expired"
  # Its restart loop would read the new URL file before the rotation recreates it, a start too many.
  "${compose[@]}" stop web >/dev/null
  "$root/scripts/rotate-db-password" prks "${compose_ca[@]}" \
    || fail "scripts/rotate-db-password prks failed for an expired role"
  password="$(cat "$temp/db_password")"
  [[ "$(query "SELECT rolvaliduntil BETWEEN now() + interval '364 days' AND now() + interval '366 days'
               FROM pg_roles WHERE rolname = 'prks'")" == t ]] \
    || fail "the rotation did not renew VALID UNTIL by 365 days"
  settle_after 2
  [[ "$(as_runtime "SELECT current_user")" == prks ]] || fail "the renewed runtime role does not sign in"
  # The owner URL names a CA that only migrate mounts: the rotation checks it there.
  printf 'postgresql://prks_owner:%s@db:5432/prks?sslmode=verify-full&sslrootcert=/run/prks-owner-ca.pem\n' \
    "$owner_password" > "$temp/owner_database_url"
  "$root/scripts/rotate-db-password" prks_owner "${compose_ca[@]}" \
    || fail "scripts/rotate-db-password prks_owner failed"
  owner_password="$(cat "$temp/db_owner_password")"
  grep -q "sslrootcert=/run/prks-owner-ca.pem" "$temp/owner_database_url" && grep -q "$owner_password" "$temp/owner_database_url" \
    || fail "the rotated owner URL lost its TLS settings or did not change"
  [[ "$(query "SELECT rolvaliduntil BETWEEN now() + interval '364 days' AND now() + interval '366 days'
               FROM pg_roles WHERE rolname = 'prks_owner'")" == t ]] \
    || fail "the rotation did not give prks_owner a new VALID UNTIL"
  # Thirty days or less before the expiry, the start warns.
  query "ALTER ROLE prks_owner VALID UNTIL '$(date -u -d '+10 days' '+%Y-%m-%d %H:%M:%S')+00'" >/dev/null
  out=$(docker compose "${compose_ca[@]}" run --rm --no-deps migrate 2>&1) || fail "migrate does not start with the new owner password"
  grep -q "start generation $((generation + 1))" <<<"$out" || fail "migrate with the new owner password did not bump: $out"
  grep -q "migrate: warning: The password of database role prks_owner expires on .*, in 10 days" <<<"$out" \
    || fail "migrate did not warn ten days before its role expires: $out"
  settle_after 1
  pass "rotating passwords: URLs keep verify-full, each is checked in its own service, each renews VALID UNTIL, an expired role is refused at start and renewed, a near expiry warns, the old password is refused"
  # --- forwarding to a separate log server (docs/security-events.md, "Forwarding") -----

  log_sink() {
    # log_sink DIR PORT OUT: a TLS syslog server with DIR's certificate. It appends what it receives
    # to OUT, each failed handshake to OUT.handshake, and creates OUT.ready once it listens.
    rm -f "$3.ready" "$3.handshake"
    python3 - "$@" <<'PY' &
import socket, ssl, sys, threading
certs, port, out = sys.argv[1], int(sys.argv[2]), sys.argv[3]
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.minimum_version = ssl.TLSVersion.TLSv1_2
context.load_cert_chain(f"{certs}/cert.pem", f"{certs}/key.pem")
server = socket.create_server(("127.0.0.1", port))
open(f"{out}.ready", "w").close()
lock = threading.Lock()

def serve(conn):
    try:
        tls = context.wrap_socket(conn, server_side=True)
    except (ssl.SSLError, OSError) as exc:
        with lock, open(f"{out}.handshake", "a") as handle:
            handle.write(f"{type(exc).__name__}: {exc}\n")
        return
    try:
        with tls:
            while chunk := tls.recv(65536):
                with lock, open(out, "ab") as handle:
                    handle.write(chunk)
    except OSError:
        pass

while True:
    conn, _ = server.accept()
    threading.Thread(target=serve, args=(conn,), daemon=True).start()
PY
    sink_pid=$!
    wait_for 10 "the log server to listen" test -e "$3.ready"
  }
  sink_port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
  disposable_tls "$temp/log-sink"
  disposable_tls "$temp/log-sink-other"
  # Trusted as its own CA, but issued for another name: only the host name check refuses it.
  mkdir -p "$temp/log-sink-name"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 \
    -subj "/CN=other.invalid" -addext "subjectAltName=DNS:other.invalid" \
    -keyout "$temp/log-sink-name/key.pem" -out "$temp/log-sink-name/cert.pem" 2>/dev/null
  chmod 755 "$temp/log-sink-name"
  chmod 600 "$temp/log-sink-name/key.pem"
  chmod 644 "$temp/log-sink-name/cert.pem"
  awk '/^<!-- compose-log-forwarding:/ { found = 1; next }
       found && /^```yaml$/ { inside = 1; next }
       inside && /^```$/ { exit }
       inside { print }' "$root/docs/security-events.md" > "$temp/compose.log-forwarding.yml"
  grep -q "driver: syslog" "$temp/compose.log-forwarding.yml" || fail "docs/security-events.md has no forwarding block"
  compose_forward=("${compose_ca[@]}" --file "$temp/compose.log-forwarding.yml")
  export PRKS_LOG_FORWARD_ADDRESS="127.0.0.1:$sink_port" PRKS_LOG_FORWARD_CA_FILE="$temp/log-sink/cert.pem"
  same_image_as_web "$temp/admin-events-image.yml" "${compose_forward[@]}"
  compose_forward+=(--file "$temp/admin-events-image.yml")
  log_sink "$temp/log-sink" "$sink_port" "$temp/forwarded.log"
  docker compose "${compose_forward[@]}" up --detach --force-recreate --no-deps web worker admin-events \
    || fail "web, worker and admin-events do not start with log forwarding"
  wait_for 90 "web with log forwarding to be ready" is_ready
  code=$(curl "${https[@]}" --silent --output /dev/null --write-out '%{http_code}' --max-time 5 \
    --header "Host: attacker.example" "https://127.0.0.1:$port/api/works" || true)
  [[ "$code" == 421 ]] || fail "a request for another host was not refused: $code"
  forwarded() { grep -q 'prks-.*"event":"request.refused","outcome":"refused".*"reason":"untrusted_host"' "$temp/forwarded.log" 2>/dev/null; }
  wait_for 30 "the refused request to reach the log server" forwarded
  # exec output bypasses the log driver of web: admin-events forwards the event, not the code.
  issued="$(docker compose "${compose_forward[@]}" exec -T web python /app/prks_app.py admin reset-password owner --root /data)" \
    || fail "admin reset-password failed"
  code="$(sed -n 's/^One-time code: //p' <<<"$issued")"
  unset issued
  [[ -n "$code" ]] || fail "admin reset-password printed no one-time code"
  admin_forwarded() { grep -q 'prks-.*"event":"account.setup_code","outcome":"success","process":"admin","reason":"operator"' "$temp/forwarded.log" 2>/dev/null; }
  wait_for 30 "the admin event to reach the log server" admin_forwarded
  lacks "$code" "$temp/forwarded.log" "the log server received a one-time code"
  unset code
  docker compose "${compose_forward[@]}" rm --stop --force admin-events >/dev/null \
    || fail "admin-events does not stop"
  stop_sink
  # A log server whose certificate the CA did not sign gets nothing: the service does not start.
  log_sink "$temp/log-sink-other" "$sink_port" "$temp/forwarded-other.log"
  if out=$(docker compose "${compose_forward[@]}" up --detach --force-recreate --no-deps web 2>&1); then
    fail "web started although the log server is not trusted"
  fi
  [[ "$out" == *"logging driver"* && "$out" == *x509* ]] || fail "web failed to start for another reason: $out"
  wait_for 10 "the log server to record the refused handshake" test -s "$temp/forwarded-other.log.handshake"
  stop_sink
  [[ ! -s "$temp/forwarded-other.log" ]] || fail "an untrusted log server received lines"
  # A trusted certificate for another host name gets nothing either.
  export PRKS_LOG_FORWARD_CA_FILE="$temp/log-sink-name/cert.pem"
  log_sink "$temp/log-sink-name" "$sink_port" "$temp/forwarded-name.log"
  if out=$(docker compose "${compose_forward[@]}" up --detach --force-recreate --no-deps web 2>&1); then
    fail "web started although the log server certificate names another host"
  fi
  [[ "$out" == *"logging driver"* && "$out" == *x509* ]] || fail "web failed to start for another reason: $out"
  wait_for 10 "the log server to record the refused handshake" test -s "$temp/forwarded-name.log.handshake"
  stop_sink
  [[ ! -s "$temp/forwarded-name.log" ]] || fail "a log server with another host name received lines"
  unset PRKS_LOG_FORWARD_ADDRESS PRKS_LOG_FORWARD_CA_FILE
  docker compose "${compose_ca[@]}" up --detach --force-recreate --no-deps web \
    || fail "web does not start again without log forwarding"
  wait_for 90 "web without log forwarding to be ready" is_ready
  pass "log forwarding: security events, admin events included, reach a separate syslog server over verified TLS without command results; an untrusted server or one with another host name gets nothing"
  # The next volume has no server certificate.
  printf 'postgresql://prks:%s@db:5432/prks\n' "$password" > "$temp/database_url"
  printf 'postgresql://prks_owner:%s@db:5432/prks\n' "$owner_password" > "$temp/owner_database_url"
}

check_recreated_volume() {
  # --- a recreated database volume: bootstrap refuses the used root -------------------

  "${compose[@]}" down
  docker volume rm "${project}_pgdata" >/dev/null
  marker_before=$(sha256sum "$temp/data/prks-root.json")
  "${compose[@]}" up --detach
  schema_applied() { [[ "$(query "SELECT count(*) FROM prks.schema_migrations" 2>/dev/null)" =~ ^[1-9] ]]; }
  wait_for 60 "migrate to apply the schema" schema_applied
  token="$(openssl rand -hex 32)"
  printf '%s' "$token" | "${compose[@]}" exec -T web sh -c 'umask 077; cat > /tmp/bootstrap-token'
  printf '%s' "owner-password-$(openssl rand -hex 8)" \
    | "${compose[@]}" exec -T web sh -c 'umask 077; cat > /tmp/owner-password'
  "${admin[@]}" issue-token --root /data
  if refusal=$("${admin[@]}" complete --root /data --login owner --password-file /tmp/owner-password 2>&1); then
    fail "bootstrap claimed a root an earlier database used"
  fi
  # Refused for the marker's instance id: the root holds no stored file yet.
  grep -q "belongs to an earlier database" <<<"$refusal" \
    || fail "bootstrap refused the used root for another reason: $refusal"
  holds=$("${compose[@]}" exec -T web python -c \
    'from backend.storage.objects import root_holds_objects; print(root_holds_objects("/data"))')
  [[ "$holds" == False ]] || fail "the root holds stored objects, so the refusal does not isolate the marker"
  [[ "$(sha256sum "$temp/data/prks-root.json")" == "$marker_before" ]] || fail "the used root's marker changed"
  [[ "$(readyz)" != 200 ]] || fail "web is ready against an empty database"
  pass "a recreated database volume: bootstrap refuses the used root and leaves it untouched"
}

if [[ "$part" != credentials ]]; then
  check_restarts
fi
if [[ "$part" != restarts ]]; then
  check_credentials_and_forwarding
fi
if [[ "$part" != credentials ]]; then
  check_recreated_volume
fi
