"""The runtime role cannot change the schema or turn off Library isolation (#1789, §9.4).

Tests connect as the harness's runtime role, a member of ``prks_runtime``,
as web, worker and the admin commands do; the schema owner applied the
schema (``backend/db/schema/850_runtime_privileges.sql``).
"""

from __future__ import annotations

import uuid
import unittest

import psycopg
from psycopg import sql

from backend.db.library_isolation import RUNTIME_GROUP
from tests.pg.harness import PostgresTestCase

_TABLES_SQL = """
SELECT c.oid::regclass::text, pg_get_userbyid(c.relowner)
  FROM pg_class c
 WHERE c.relnamespace IN ('prks'::regnamespace, 'derived'::regnamespace) AND c.relkind IN ('r', 'p')
 ORDER BY 1
"""


class RuntimePrivilegeTests(PostgresTestCase):
    def refused(self, statement: str | sql.Composable) -> None:
        with self.subTest(statement=str(statement)):
            with psycopg.connect(self.database_conninfo) as conn:
                with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                    conn.execute(statement)  # type: ignore[arg-type]  # fixed test statements

    def test_every_table_is_owned_by_the_owner_and_open_to_the_runtime_role_for_data_only(self) -> None:
        with psycopg.connect(self.database_conninfo) as conn:
            tables = conn.execute(_TABLES_SQL).fetchall()
            self.assertGreaterEqual(len(tables), 60)
            for table, owner in tables:
                with self.subTest(table=table):
                    self.assertEqual(owner, self.harness.owner)
                    expected = (True, False) if table in ("prks.schema_migrations", "prks.passkeys") else (True, True)
                    row = conn.execute(
                        "SELECT has_table_privilege(%s, 'SELECT'), "
                        "has_table_privilege(%s, 'INSERT, UPDATE, DELETE')"
                        " AND has_table_privilege(%s, 'INSERT') AND has_table_privilege(%s, 'UPDATE')"
                        " AND has_table_privilege(%s, 'DELETE')",
                        (table,) * 5).fetchone()
                    self.assertEqual(row, expected)
                    row = conn.execute(
                        "SELECT has_table_privilege(%s, 'TRUNCATE') OR has_table_privilege(%s, 'TRIGGER') "
                        "OR has_table_privilege(%s, 'REFERENCES') OR has_table_privilege(%s, 'MAINTAIN')",
                        (table,) * 4).fetchone()
                    self.assertEqual(row, (False,))

    def test_a_passkey_keeps_its_key_and_owner(self) -> None:
        with psycopg.connect(self.database_conninfo) as conn:
            self.assertEqual(conn.execute(
                "SELECT has_table_privilege('prks.passkeys', 'INSERT'), has_table_privilege('prks.passkeys', 'DELETE'),"
                " has_column_privilege('prks.passkeys', 'sign_count', 'UPDATE'),"
                " has_column_privilege('prks.passkeys', 'last_used_at', 'UPDATE'),"
                " has_column_privilege('prks.passkeys', 'name', 'UPDATE')").fetchone(),
                (True, True, True, True, True))
        for column in ("public_key", "credential_id", "user_id", "created_at", "id"):
            self.refused(sql.SQL("UPDATE prks.passkeys SET {} = {}").format(
                sql.Identifier(column), sql.Identifier(column)))

    def test_the_runtime_role_cannot_turn_off_row_level_security_or_change_the_schema(self) -> None:
        for statement in (
            "ALTER TABLE prks.works NO FORCE ROW LEVEL SECURITY",
            "ALTER TABLE prks.works DISABLE ROW LEVEL SECURITY",
            "DROP POLICY library_isolation ON prks.works",
            "CREATE POLICY open ON prks.works USING (true)",
            "ALTER TABLE prks.works ADD COLUMN probe int",
            "DROP TABLE derived.work_search",
            "TRUNCATE prks.works",
            "CREATE TABLE prks.probe (x int)",
            "CREATE TABLE derived.probe (x int)",
            "CREATE FUNCTION prks.probe() RETURNS int LANGUAGE sql AS 'SELECT 1'",
            "CREATE SCHEMA probe",
            "DELETE FROM prks.schema_migrations",
            "INSERT INTO prks.schema_migrations (version, name, sha256) VALUES (999, 'x', repeat('a', 64))",
            "ALTER FUNCTION prks.create_restore_staging(uuid) SECURITY INVOKER",
        ):
            self.refused(statement)

    def test_restore_staging_schemas_go_through_the_owners_functions_only(self) -> None:
        run = uuid.uuid4()
        name = "restore_" + run.hex
        with psycopg.connect(self.database_conninfo, autocommit=True) as conn:
            row = conn.execute("SELECT prks.create_restore_staging(%s)", (run,)).fetchone()
            self.assertEqual(row, (name,))
            owner = conn.execute(
                "SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = %s", (name,)).fetchone()
            self.assertEqual(owner, (self.harness.owner,))
            conn.execute(sql.SQL("CREATE TABLE {} (LIKE prks.tags INCLUDING DEFAULTS INCLUDING CONSTRAINTS "
                                 "INCLUDING INDEXES INCLUDING GENERATED)").format(sql.Identifier(name, "tags")))
            conn.execute("SELECT prks.drop_restore_staging(%s)", (run,))
            gone = conn.execute("SELECT to_regnamespace(%s) IS NULL", (name,)).fetchone()
            self.assertEqual(gone, (True,))
            # Idempotent: a missing schema is not an error.
            conn.execute("SELECT prks.drop_restore_staging(%s)", (run,))
            for function in ("prks.create_restore_staging(uuid)", "prks.drop_restore_staging(uuid)"):
                with self.subTest(function=function):
                    row = conn.execute(
                        "SELECT p.prosecdef, p.proconfig, has_function_privilege('public', p.oid, 'EXECUTE'), "
                        "has_function_privilege(%s, p.oid, 'EXECUTE') FROM pg_proc p WHERE p.oid = %s::regprocedure",
                        (RUNTIME_GROUP, function)).fetchone()
                    self.assertEqual(row, (True, ["search_path=pg_catalog, pg_temp"], False, True))
        self.refused(sql.SQL("DROP SCHEMA {}").format(sql.Identifier("ext")))


if __name__ == "__main__":
    unittest.main()
