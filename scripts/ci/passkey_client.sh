#!/usr/bin/env bash
# Source this file. passkey_client IMAGE ORIGIN TLS_DIR STATE_DIR COMMAND [ARGS...]
# runs scripts/ci/passkey_client.py with the Python of IMAGE, which has fido2
# and cryptography. STATE_DIR holds the files the client reads and writes:
# password, code, passkey.json and the curl cookie jar "jar".
_passkey_client_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
passkey_client() {
  local image="$1" origin="$2" tls_dir="$3" state="$4" command="$5"
  shift 5
  docker run --rm --network host --user "$(id -u):$(id -g)" --entrypoint python \
    --volume "$_passkey_client_dir/passkey_client.py:/client/scripts/ci/passkey_client.py:ro" \
    --volume "$_passkey_client_dir/../../tests/software_authenticator.py:/client/tests/software_authenticator.py:ro" \
    --volume "$tls_dir:/tls:ro" --volume "$state:/state" \
    "$image" /client/scripts/ci/passkey_client.py "$command" --origin "$origin" --cacert /tls/cert.pem \
    --state /state/passkey.json --password-file /state/password "$@"
}
