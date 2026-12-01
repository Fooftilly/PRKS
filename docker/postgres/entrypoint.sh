#!/bin/sh
# The db service's entrypoint: reads the prks role's password while still root
# (the secret file is owner-only), for the init script, which runs as postgres.
set -eu
PRKS_DB_PASSWORD="$(cat /run/secrets/prks_db_password)"
export PRKS_DB_PASSWORD
exec docker-entrypoint.sh "$@"
