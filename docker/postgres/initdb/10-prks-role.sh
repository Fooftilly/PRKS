#!/bin/sh
# Runs once, when the db volume is created. PRKS connects as `prks`, the owner
# of the database: a role without SUPERUSER or BYPASSRLS, so row-level
# security binds it (docs/postgresql-architecture.md §9.4). The superuser
# (POSTGRES_USER) is the operator's; PRKS refuses to connect as it.
set -eu
psql --no-psqlrc -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  --set=password="$PRKS_DB_PASSWORD" --set=db="$POSTGRES_DB" <<'SQL'
CREATE ROLE prks LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'password';
ALTER DATABASE :"db" OWNER TO prks;
SQL
