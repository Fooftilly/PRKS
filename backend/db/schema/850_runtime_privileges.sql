-- Runtime privileges (#1789; docs/postgresql-architecture.md §9.4). The role
-- that runs this file owns the schema; only `prks_app.py migrate` connects
-- as it. Web, worker and the admin commands connect as a member of the
-- NOLOGIN group prks_runtime, which gets data access only: it owns no
-- table, so it cannot disable row-level security or change the schema.
-- The operator creates prks_runtime before the first migrate.
--
-- ALL TABLES covers only the tables of the files before this one. A file
-- after it MUST grant prks_runtime its own tables
-- (tests/pg/test_runtime_privileges.py checks every table).

GRANT USAGE ON SCHEMA prks, derived, ext TO prks_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA prks, derived TO prks_runtime;
REVOKE INSERT, UPDATE, DELETE ON prks.schema_migrations FROM prks_runtime;
-- A passkey's key and owner never change after registration; a sign-in only
-- records the signature counter and the time of use, and its holder renames it.
REVOKE UPDATE ON prks.passkeys FROM prks_runtime;
GRANT UPDATE (sign_count, last_used_at, name) ON prks.passkeys TO prks_runtime;
-- Restore staging takes fresh identity values from the live sequences.
GRANT USAGE ON ALL SEQUENCES IN SCHEMA prks, derived TO prks_runtime;

-- Restore staging builds tables in a schema of its own per run. The runtime
-- role cannot create schemas, so these two functions do it for the owner.
-- The uuid argument limits them to names restore_<32 hex>.
CREATE FUNCTION prks.create_restore_staging(run uuid) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  name text := 'restore_' || replace(run::text, '-', '');
BEGIN
  EXECUTE format('CREATE SCHEMA %I', name);
  EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO prks_runtime', name);
  RETURN name;
END
$$;

CREATE FUNCTION prks.drop_restore_staging(run uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', 'restore_' || replace(run::text, '-', ''));
END
$$;

REVOKE ALL ON FUNCTION prks.create_restore_staging(uuid), prks.drop_restore_staging(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION prks.create_restore_staging(uuid), prks.drop_restore_staging(uuid) TO prks_runtime;
