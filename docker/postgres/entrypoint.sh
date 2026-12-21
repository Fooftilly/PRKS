#!/bin/sh
# The db service's entrypoint: reads the PRKS roles' passwords while still root
# (the secret files are owner-only), for the init script, which runs as postgres.
set -eu
# Checked before the image entrypoint runs initdb: once the volume holds a
# cluster, PostgreSQL skips the init scripts, so a refusal there would leave
# a volume without PRKS roles.
PRKS_DB_ROLE_VALID_DAYS="${PRKS_DB_ROLE_VALID_DAYS:-365}"
case "$PRKS_DB_ROLE_VALID_DAYS" in
  [1-9]|[1-9][0-9]|[1-9][0-9][0-9]|[1-9][0-9][0-9][0-9]) valid_days=$PRKS_DB_ROLE_VALID_DAYS ;;
  *) valid_days=0 ;;
esac
if [ "$valid_days" -lt 1 ] || [ "$valid_days" -gt 3650 ]; then
  echo "PRKS_DB_ROLE_VALID_DAYS must be a whole number from 1 to 3650." >&2
  exit 1
fi
export PRKS_DB_ROLE_VALID_DAYS
PRKS_DB_PASSWORD="$(cat /run/secrets/prks_db_password)"
PRKS_DB_OWNER_PASSWORD="$(cat /run/secrets/prks_db_owner_password)"
export PRKS_DB_PASSWORD PRKS_DB_OWNER_PASSWORD
exec docker-entrypoint.sh "$@"
