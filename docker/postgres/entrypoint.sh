#!/bin/sh
# The db service's entrypoint: reads the PRKS roles' passwords while still root
# (the secret files are owner-only), for the init script, which runs as postgres.
set -eu
PRKS_DB_PASSWORD="$(cat /run/secrets/prks_db_password)"
PRKS_DB_OWNER_PASSWORD="$(cat /run/secrets/prks_db_owner_password)"
export PRKS_DB_PASSWORD PRKS_DB_OWNER_PASSWORD
exec docker-entrypoint.sh "$@"
