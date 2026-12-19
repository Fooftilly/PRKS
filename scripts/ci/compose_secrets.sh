#!/usr/bin/env bash
# Throwaway database passwords and URLs for a CI Compose stack, written
# owner-only into DIR and exported as the PRKS_DB_* file variables docker-compose.yml reads.
# Sets `password` and `owner_password` for callers that rewrite the URLs.
#
# Usage: source it, then `compose_secrets DIR`.
compose_secrets() {
  local dir=$1 mask
  mask=$(umask)
  umask 077
  password="$(openssl rand -hex 32)"
  owner_password="$(openssl rand -hex 32)"
  openssl rand -hex 32 > "$dir/db_admin_password"
  printf '%s\n' "$owner_password" > "$dir/db_owner_password"
  printf '%s\n' "$password" > "$dir/db_password"
  printf 'postgresql://prks_owner:%s@db:5432/prks\n' "$owner_password" > "$dir/owner_database_url"
  printf 'postgresql://prks:%s@db:5432/prks\n' "$password" > "$dir/database_url"
  export PRKS_DB_ADMIN_PASSWORD_FILE="$dir/db_admin_password"
  export PRKS_DB_OWNER_PASSWORD_FILE="$dir/db_owner_password"
  export PRKS_DB_PASSWORD_FILE="$dir/db_password"
  export PRKS_DB_OWNER_URL_FILE="$dir/owner_database_url"
  export PRKS_DB_URL_FILE="$dir/database_url"
  umask "$mask"
}
