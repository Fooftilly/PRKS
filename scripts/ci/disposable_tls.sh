#!/usr/bin/env bash
# Writes a throwaway self-signed certificate for 127.0.0.1 and localhost
# into DIR: cert.pem and key.pem, valid for one day. CI only.
#
# Usage: source it, then `disposable_tls DIR [KEY_MODE]`.
disposable_tls() {
  local dir=$1 mode=${2:-600}
  mkdir -p "$dir"
  chmod 755 "$dir"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 \
    -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1,DNS:localhost" \
    -keyout "$dir/key.pem" -out "$dir/cert.pem" 2>/dev/null
  chmod "$mode" "$dir/key.pem"
  chmod 644 "$dir/cert.pem"
}
