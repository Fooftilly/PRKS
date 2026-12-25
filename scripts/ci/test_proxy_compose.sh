#!/usr/bin/env bash
# PRKS behind the documented Caddy proxy (D4), checked from outside.
#
# Runs docker-compose.yml with the Compose override and the Caddyfile that
# docs/https.md documents, plus its access log directive. Three changes make
# them run in CI: Caddy issues the certificate from its own local CA instead
# of a public one, the override reads the Caddyfile from a temporary
# directory, and Caddy publishes its ports on 127.0.0.1 only, because a process
# of the GitHub runner can hold port 443 of another loopback address.
# scripts/ci/proxy_check.py then checks headers, redirects,
# request framing and TLS, and checks the answer Caddy writes while PRKS is
# stopped. Caddy's log must keep no request path or query string.
#
# Environment: PRKS_COMPOSE_SKIP_BUILD=1 reuses an existing prks:latest;
# PRKS_COMPOSE_EXTRA_FILE adds one more Compose file (a local image override).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/ci/compose_secrets.sh
source "$root/scripts/ci/compose_secrets.sh"
temp="$(mktemp -d)"
# Until the Compose arguments exist, cleanup only removes the directory.
trap 'rm -rf "$temp"' EXIT
umask 077
project="prksproxy${GITHUB_RUN_ID:-$$}${GITHUB_RUN_ATTEMPT:-1}"
name=prks.example.org
doc="$root/docs/https.md"

compose_secrets "$temp"
mkdir -m 700 "$temp/data" "$temp/tls"
export PRKS_DATA_DIR="$temp/data" PRKS_TLS_DIR="$temp/tls"
export UID
GID="$(id -g)"
export GID

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

pass() {
  echo "ok: $*"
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

block() {
  # block MARKER: the fenced block that follows <!-- MARKER: ... --> in the document.
  awk -v marker="<!-- $1:" 'index($0, marker) == 1 { found = 1; next }
       found && /^```[a-z]+$/ { inside = 1; next }
       inside && /^```$/ { exit }
       inside { print }' "$doc"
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

# Compose substitutes the path after it parses the YAML, so no character of it is YAML syntax.
# A volume entry splits at ':', so the path itself cannot hold one.
[[ "$temp" != *:* ]] || fail "the temporary path holds ':', which a Compose volume cannot carry: $temp"
export PRKS_PROXY_CADDYFILE="$temp/Caddyfile"
block proxy-compose | awk '
  { at = index($0, "./Caddyfile:"); if (at) $0 = substr($0, 1, at - 1) "${PRKS_PROXY_CADDYFILE}:" substr($0, at + 12) }
  /^ *- "(80:80|443:443|443:443\/udp)"$/ { sub(/"/, "\"127.0.0.1:") }
  { print }
' > "$temp/proxy.yml"
grep -qF -e '${PRKS_PROXY_CADDYFILE}:/etc/caddy/Caddyfile:ro' -- "$temp/proxy.yml" \
  || fail "no Compose override with a Caddyfile mount"
[[ "$(grep -cF -e '- "127.0.0.1:' -- "$temp/proxy.yml")" == 3 ]] || fail "the Compose override does not publish 80, 443 and 443/udp"
# Caddy's local CA instead of a public certificate; the access log directive in the HTTPS site.
block proxy-access-log > "$temp/access-log"
[[ -s "$temp/access-log" ]] || fail "no access log directive"
block proxy-caddyfile | LOG_FILE="$temp/access-log" awk '
  /^\tauto_https disable_redirects$/ { print; print "\tlocal_certs"; next }
  $0 == "'"$name"' {" { print; while ((getline line < ENVIRON["LOG_FILE"]) > 0) print line; next }
  { print }' > "$temp/Caddyfile"
grep -q "local_certs" "$temp/Caddyfile" && grep -q "request>uri delete" "$temp/Caddyfile" \
  || fail "the Caddyfile has no global block or no $name site"
chmod 644 "$temp/Caddyfile"

compose=(docker compose --project-name "$project" --file "$root/docker-compose.yml" --file "$temp/proxy.yml")
if [[ -n "${PRKS_COMPOSE_EXTRA_FILE:-}" ]]; then
  compose+=(--file "$PRKS_COMPOSE_EXTRA_FILE")
fi

cleanup() {
  status=$?
  trap - EXIT
  if (( status != 0 )); then
    printf '%s\n' "Proxy check failed; recent logs:"
    "${compose[@]}" logs --tail 40 2>&1 || true
    printf '%s\n' "Sockets on the ports that Caddy publishes:"
    sudo -n ss --all --tcp --udp --numeric --processes '( sport = :80 or sport = :443 )' 2>&1 || true
  fi
  # A stack left running keeps its ports and subnet, so the next run cannot start.
  if ! down=$("${compose[@]}" down --volumes --remove-orphans 2>&1); then
    printf 'FAIL: cannot remove Compose project %s:\n%s\n' "$project" "$down" >&2
    (( status != 0 )) || status=1
  fi
  rm -rf "$temp"
  (( status != 0 )) || echo "Proxy check PASS"
  exit "$status"
}
trap cleanup EXIT

if [[ "${PRKS_COMPOSE_SKIP_BUILD:-0}" != 1 ]]; then
  "${compose[@]}" build web
fi
"${compose[@]}" up --detach web caddy

ca="$temp/caddy-root.crt"
root_issued() {
  "${compose[@]}" exec -T caddy cat /data/caddy/pki/authorities/local/root.crt > "$ca" 2>/dev/null && [[ -s "$ca" ]]
}
wait_for 60 "Caddy's local CA" root_issued
healthy() {
  [[ "$(curl --noproxy '*' --cacert "$ca" --resolve "$name:443:127.0.0.1" --silent --output /dev/null \
    --write-out '%{http_code}' --max-time 5 "https://$name/healthz" || true)" == 200 ]]
}
wait_for 120 "PRKS through Caddy" healthy
pass "PRKS answers through the documented Caddy proxy"

python3 -I "$root/scripts/ci/proxy_check.py" up --ca "$ca" --name "$name"
served=$(openssl s_client -connect 127.0.0.1:443 -servername "$name" -CAfile "$ca" -verify_return_error \
  </dev/null 2>/dev/null | openssl x509 -noout -text) || fail "cannot read the served certificate"
grep -q "Public Key Algorithm: id-ecPublicKey" <<<"$served" && grep -q "NIST CURVE: P-256" <<<"$served" \
  || fail "the served certificate key is not ECDSA P-256 (128-bit strength)"
pass "the served certificate has an ECDSA P-256 key, Caddy's default for every issuer"
"${compose[@]}" stop web
python3 -I "$root/scripts/ci/proxy_check.py" down --ca "$ca" --name "$name"

"${compose[@]}" logs --no-color caddy > "$temp/caddy.log" 2>&1
grep -q '"msg":"handled request"' "$temp/caddy.log" || fail "Caddy wrote no access log"
for value in proxy-check /api/ /healthz; do
  lacks "$value" "$temp/caddy.log" "Caddy's log keeps a request path or query ($value)"
done
pass "Caddy's access and error log keep no request path or query string"

