#!/bin/sh
# Runs once, when the db volume is created (docs/postgresql-architecture.md
# §9.4). prks_owner owns the database and the schema: only the migrate service
# connects as it. prks, a member of the NOLOGIN group prks_runtime, is the
# role web and worker connect as: it gets data access from the schema files
# and owns nothing, so it cannot turn off row-level security. Neither has
# SUPERUSER or BYPASSRLS. The superuser (POSTGRES_USER) is the operator's
# recovery role and never expires; the passwords of prks and prks_owner
# expire after PRKS_DB_ROLE_VALID_DAYS (scripts/rotate-db-password renews them).
set -eu
days="${PRKS_DB_ROLE_VALID_DAYS:-365}"
case "$days" in
  ''|*[!0-9]*) echo "PRKS_DB_ROLE_VALID_DAYS must be a whole number from 1 to 3650." >&2; exit 1 ;;
esac
if [ "${#days}" -gt 4 ] || [ "$days" -lt 1 ] || [ "$days" -gt 3650 ]; then
  echo "PRKS_DB_ROLE_VALID_DAYS must be a whole number from 1 to 3650." >&2
  exit 1
fi
psql --no-psqlrc -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  --set=password="$PRKS_DB_PASSWORD" --set=owner_password="$PRKS_DB_OWNER_PASSWORD" \
  --set=db="$POSTGRES_DB" --set=days="$days" <<'SQL'
SELECT (pg_catalog.now() + pg_catalog.make_interval(days => :days))::text AS valid_until \gset
CREATE ROLE prks_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'owner_password' VALID UNTIL :'valid_until';
CREATE ROLE prks_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE prks LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS IN ROLE prks_runtime PASSWORD :'password' VALID UNTIL :'valid_until';
ALTER DATABASE :"db" OWNER TO prks_owner;
REVOKE CONNECT, TEMPORARY ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE :"db" TO prks;
SQL
