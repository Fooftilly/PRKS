"""The schema migration runner against real PostgreSQL (#624, §4.4).

Each test gets its own empty harness database, so the runner starts from the
state a fresh install has.
"""

from __future__ import annotations

import ast
import contextlib
import io
import os
import shutil
import subprocess
import sys
import secrets
import tempfile
import threading
import time
import unittest
from collections.abc import Callable

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from backend.db.migrate import (
    MIGRATION_LOCK_KEY,
    SCHEMA_DIR,
    MigrationError,
    MigrationResult,
    SchemaFile,
    load_schema_files,
    migrate,
    verify_schema,
)
from tests.pg.harness import get_harness

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class EmptyDatabaseTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.harness = get_harness()
        self.name = self.harness.create_database("mig", empty=True)
        self.addCleanup(self.harness.drop_database, self.name)
        # migrate runs as the owner; web and worker verify as the runtime role.
        self.conninfo = self.harness.owner_conninfo(self.name)
        self.runtime_conninfo = self.harness.conninfo(self.name)

    def query(self, statement: str, params: tuple[object, ...] | None = None) -> list[tuple[object, ...]]:
        return self._query(self.conninfo, statement, params)

    def admin_query(self, statement: str, params: tuple[object, ...] | None = None) -> list[tuple[object, ...]]:
        return self._query(self.harness.admin_conninfo(self.name), statement, params)

    def _query(self, conninfo: str, statement: str, params: tuple[object, ...] | None) -> list[tuple[object, ...]]:
        with psycopg.connect(conninfo, autocommit=True) as conn:
            cursor = conn.execute(statement.encode(), params)
            return list(cursor.fetchall()) if cursor.description is not None else []

    def ledger(self) -> list[tuple[object, ...]]:
        return self.query("SELECT version, name, sha256 FROM prks.schema_migrations ORDER BY version")

    def schema_copy(self) -> str:
        directory = tempfile.mkdtemp(prefix="prks-schema-")
        self.addCleanup(shutil.rmtree, directory, True)
        for entry in os.listdir(SCHEMA_DIR):
            if entry.endswith(".sql"):
                shutil.copy(os.path.join(SCHEMA_DIR, entry), directory)
        return directory

    def write(self, directory: str, filename: str, body: str) -> None:
        with open(os.path.join(directory, filename), "w", encoding="utf-8") as handle:
            handle.write(body)

    def assert_refused(
        self, reason: str, fn: Callable[..., object], *args: object, **kwargs: object
    ) -> MigrationError:
        with self.assertRaises(MigrationError) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.reason, reason, caught.exception.message)
        return caught.exception


class MigrateTests(EmptyDatabaseTestCase):
    def test_fresh_database_applies_every_file_once_in_order(self) -> None:
        files = load_schema_files()
        result = migrate(self.conninfo)
        self.assertEqual(result.applied, tuple(f.filename for f in files))
        self.assertEqual(result.current, 0)
        self.assertEqual(self.ledger(), [(f.version, f.name, f.sha256) for f in files])
        again = migrate(self.conninfo)
        self.assertEqual(again, MigrationResult(applied=(), current=len(files)))
        verify_schema(self.runtime_conninfo)

    def test_core_tables_exist_and_no_instance_row_is_created(self) -> None:
        migrate(self.conninfo)
        for table in (
            "prks.instance", "prks.users", "prks.libraries", "prks.library_memberships",
            "prks.sessions", "prks.login_attempts", "prks.login_device_tokens", "prks.jobs", "prks.devices", "prks.entity_revisions",
            "prks.sync_operations",
        ):
            with self.subTest(table):
                self.assertEqual(self.query("SELECT to_regclass(%s) IS NOT NULL", (table,)), [(True,)])
        self.assertEqual(self.query("SELECT count(*) FROM prks.instance"), [(0,)])
        columns = self.query(
            "SELECT column_name, is_nullable FROM information_schema.columns "
            "WHERE table_schema = 'prks' AND table_name = 'instance' "
            "AND column_name IN ('start_generation', 'start_token', 'prev_start_token') "
            "ORDER BY column_name"
        )
        self.assertEqual(
            columns, [("prev_start_token", "YES"), ("start_generation", "NO"), ("start_token", "YES")]
        )

    def test_concurrent_runs_apply_each_file_once(self) -> None:
        files = load_schema_files()
        runners = 6
        barrier = threading.Barrier(runners)
        results: list[MigrationResult] = []
        errors: list[BaseException] = []
        lock = threading.Lock()

        def run() -> None:
            try:
                barrier.wait(10)
                result = migrate(self.conninfo)
                with lock:
                    results.append(result)
            except BaseException as exc:  # noqa: BLE001 - reported below
                with lock:
                    errors.append(exc)

        threads = [threading.Thread(target=run) for _ in range(runners)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(60)
        self.assertEqual(errors, [])
        self.assertEqual(len(results), runners)
        applied = [name for result in results for name in result.applied]
        self.assertEqual(sorted(applied), sorted(f.filename for f in files))
        self.assertEqual(sum(1 for r in results if r.applied), 1)
        self.assertEqual(len(self.ledger()), len(files))

    def test_a_second_run_waits_for_the_lock_holder(self) -> None:
        entered = threading.Event()
        release = threading.Event()
        first: list[MigrationResult] = []
        second: list[MigrationResult] = []

        def hold(schema_file: SchemaFile) -> None:
            if schema_file.version == 0:
                entered.set()
                release.wait(30)

        t1 = threading.Thread(target=lambda: first.append(migrate(self.conninfo, before_apply=hold)))
        t1.start()
        self.assertTrue(entered.wait(30))
        t2 = threading.Thread(target=lambda: second.append(migrate(self.conninfo)))
        t2.start()
        # The second runner is blocked on the advisory lock, not failing.
        waiting: list[tuple[object, ...]] = []
        for _ in range(200):
            waiting = self.query(
                "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted "
                "AND database = (SELECT oid FROM pg_database WHERE datname = current_database())"
            )
            if waiting == [(1,)]:
                break
            threading.Event().wait(0.05)
        self.assertEqual(waiting, [(1,)])
        self.assertEqual(second, [])
        release.set()
        t1.join(30)
        t2.join(30)
        self.assertEqual(len(first[0].applied), len(load_schema_files()))
        self.assertEqual(second, [MigrationResult(applied=(), current=len(load_schema_files()))])

    def test_lock_wait_is_bounded(self) -> None:
        with psycopg.connect(self.conninfo, autocommit=True) as holder:
            holder.execute("SELECT pg_advisory_lock(%s)", (MIGRATION_LOCK_KEY,))
            self.assert_refused("lock_timeout", migrate, self.conninfo, lock_timeout_ms=200)
        self.assertEqual(self.query("SELECT to_regnamespace('prks') IS NULL"), [(True,)])

    def test_inherited_statement_timeout_does_not_cut_the_lock_wait(self) -> None:
        # A role/database statement_timeout shorter than the lock wait is
        # neutralized; lock_timeout alone bounds the wait.
        conninfo = make_conninfo(self.conninfo, options="-c statement_timeout=200")
        with psycopg.connect(self.conninfo, autocommit=True) as holder:
            holder.execute("SELECT pg_advisory_lock(%s)", (MIGRATION_LOCK_KEY,))
            started = time.monotonic()
            self.assert_refused("lock_timeout", migrate, conninfo, lock_timeout_ms=1500)
            self.assertGreaterEqual(time.monotonic() - started, 1.2)
        self.assertEqual(migrate(conninfo).current, 0)

    def test_terminated_lock_wait_is_a_mapped_error(self) -> None:
        errors: list[BaseException] = []
        with psycopg.connect(self.conninfo, autocommit=True) as holder:
            holder.execute("SELECT pg_advisory_lock(%s)", (MIGRATION_LOCK_KEY,))

            def run() -> None:
                try:
                    migrate(self.conninfo, lock_timeout_ms=30_000)
                except BaseException as exc:  # noqa: BLE001 - asserted below
                    errors.append(exc)

            thread = threading.Thread(target=run)
            thread.start()
            pid = None
            for _ in range(200):
                row = holder.execute(
                    "SELECT pid FROM pg_stat_activity WHERE application_name = 'prks-migrate' "
                    "AND wait_event_type = 'Lock' AND datname = current_database()"
                ).fetchone()
                if row is not None:
                    pid = row[0]
                    break
                time.sleep(0.05)
            self.assertIsNotNone(pid)
            holder.execute("SELECT pg_terminate_backend(%s)", (pid,))
            thread.join(30)
        self.assertEqual(len(errors), 1)
        error = errors[0]
        self.assertIsInstance(error, MigrationError)
        assert isinstance(error, MigrationError)
        self.assertEqual(error.reason, "database_unavailable")

    def test_newer_schema_database_is_refused(self) -> None:
        migrate(self.conninfo)
        self.query("INSERT INTO prks.schema_migrations (version, name, sha256) VALUES (999, 'future', %s)", ("0" * 64,))
        error = self.assert_refused("newer_schema", migrate, self.conninfo)
        self.assertIn("999", error.message)
        self.assertIn("restore the copy that you made before the upgrade", error.message)
        self.assert_refused("newer_schema", verify_schema, self.runtime_conninfo)

    def test_changed_applied_file_is_refused_with_the_recreate_message(self) -> None:
        directory = self.schema_copy()
        migrate(self.conninfo, directory=directory)
        with open(os.path.join(directory, "010_instance.sql"), "a", encoding="utf-8") as handle:
            handle.write("\n-- an in-place edit after this database applied the file\n")
        for fn, conninfo in ((migrate, self.conninfo), (verify_schema, self.runtime_conninfo)):
            with self.subTest(fn.__name__):
                error = self.assert_refused("schema_file_changed", fn, conninfo, directory=directory)
                self.assertIn("010_instance.sql", error.message)
                self.assertIn("recreate this instance", error.message)

    def test_renamed_applied_file_is_refused(self) -> None:
        directory = self.schema_copy()
        migrate(self.conninfo, directory=directory)
        os.rename(os.path.join(directory, "030_jobs.sql"), os.path.join(directory, "030_job_queue.sql"))
        self.assert_refused("schema_file_changed", migrate, self.conninfo, directory=directory)

    def test_removed_applied_file_is_refused(self) -> None:
        directory = self.schema_copy()
        migrate(self.conninfo, directory=directory)
        os.remove(os.path.join(directory, "020_identity.sql"))
        self.assert_refused("unknown_schema_file", migrate, self.conninfo, directory=directory)

    def test_new_file_sorting_before_applied_files_is_refused(self) -> None:
        directory = self.schema_copy()
        migrate(self.conninfo, directory=directory)
        self.write(directory, "015_late.sql", "CREATE TABLE prks.late (id int);\n")
        self.assert_refused("out_of_order", migrate, self.conninfo, directory=directory)
        self.assertEqual(self.query("SELECT to_regclass('prks.late') IS NULL"), [(True,)])

    def test_new_file_after_applied_files_is_applied(self) -> None:
        directory = self.schema_copy()
        migrate(self.conninfo, directory=directory)
        self.write(directory, "900_extra.sql", "CREATE TABLE prks.extra (id int);\n")
        self.assert_refused("pending", verify_schema, self.runtime_conninfo, directory=directory)
        result = migrate(self.conninfo, directory=directory)
        self.assertEqual(result.applied, ("900_extra.sql",))
        verify_schema(self.runtime_conninfo, directory=directory)

    def test_failing_file_rolls_back_whole_and_stops(self) -> None:
        directory = self.schema_copy()
        self.write(
            directory,
            "900_broken.sql",
            "CREATE TABLE prks.half (id int);\nCREATE TABLE prks.half (id int);\n",
        )
        self.write(directory, "910_after.sql", "CREATE TABLE prks.after (id int);\n")
        error = self.assert_refused("schema_file_failed", migrate, self.conninfo, directory=directory)
        self.assertIn("900_broken.sql", error.message)
        self.assertIn("42P07", error.message)
        self.assertEqual(self.query("SELECT to_regclass('prks.half') IS NULL"), [(True,)])
        self.assertEqual(self.query("SELECT to_regclass('prks.after') IS NULL"), [(True,)])
        baseline = max(f.version for f in load_schema_files())
        self.assertEqual(self.query("SELECT max(version) FROM prks.schema_migrations"), [(baseline,)])
        self.write(directory, "900_broken.sql", "CREATE TABLE prks.half (id int);\n")
        self.assertEqual(
            migrate(self.conninfo, directory=directory).applied, ("900_broken.sql", "910_after.sql")
        )

    def test_failure_message_carries_no_server_text(self) -> None:
        # An invalid cast quotes its input in the server message; library
        # content must never reach the error (logging privacy).
        directory = self.schema_copy()
        self.write(directory, "900_cast.sql", "SELECT 'private-title-text'::integer;\n")
        error = self.assert_refused("schema_file_failed", migrate, self.conninfo, directory=directory)
        self.assertNotIn("private-title-text", error.message)
        self.assertNotIn("private-title-text", str(error))
        self.assertIsNone(error.__cause__)
        self.assertIn("22P02", error.message)

    def test_unqualified_names_fail_instead_of_landing_in_public(self) -> None:
        directory = self.schema_copy()
        self.write(directory, "900_unqualified.sql", "CREATE TABLE stray (id int);\n")
        self.assert_refused("schema_file_failed", migrate, self.conninfo, directory=directory)
        self.assertEqual(self.query("SELECT to_regclass('public.stray') IS NULL"), [(True,)])

    def test_non_empty_databases_are_refused_untouched(self) -> None:
        for setup, cleanup in (
            ("CREATE SCHEMA prks", "DROP SCHEMA prks"),
            ("CREATE SCHEMA derived", "DROP SCHEMA derived"),
            ("CREATE SCHEMA library_data", "DROP SCHEMA library_data"),
            ("CREATE TABLE public.precious (v text)", "DROP TABLE public.precious"),
            ("CREATE FUNCTION public.f() RETURNS int LANGUAGE sql AS 'SELECT 1'", "DROP FUNCTION public.f()"),
            ("CREATE TYPE public.mood AS ENUM ('ok')", "DROP TYPE public.mood"),
            ("CREATE EXTENSION pg_trgm SCHEMA public", "DROP EXTENSION pg_trgm"),
            # Objects outside pg_class, pg_proc and pg_type.
            (
                "CREATE COLLATION public.foreign (provider = builtin, locale = 'C.UTF-8')",
                "DROP COLLATION public.foreign",
            ),
            (
                "CREATE OPERATOR public.=== (FUNCTION = int4eq, LEFTARG = int4, RIGHTARG = int4)",
                "DROP OPERATOR public.=== (int4, int4)",
            ),
            (
                "CREATE TEXT SEARCH CONFIGURATION public.ts (COPY = pg_catalog.simple)",
                "DROP TEXT SEARCH CONFIGURATION public.ts",
            ),
            ("CREATE PUBLICATION everything", "DROP PUBLICATION everything"),
            ("SELECT lo_create(0)", "SELECT lo_unlink(oid) FROM pg_largeobject_metadata"),
            # pg_subscription is shared; the row carries this database's oid.
            (
                "CREATE SUBSCRIPTION foreign_sub CONNECTION 'dbname=none' PUBLICATION p "
                "WITH (connect = false)",
                "ALTER SUBSCRIPTION foreign_sub SET (slot_name = NONE); DROP SUBSCRIPTION foreign_sub",
            ),
        ):
            # Only a superuser may create a subscription.
            run = self.admin_query if setup.startswith("CREATE SUBSCRIPTION") else self.query
            with self.subTest(setup):
                run(setup)
                try:
                    self.assert_refused("foreign_schema", migrate, self.conninfo)
                    self.assertEqual(
                        self.query("SELECT to_regclass('prks.schema_migrations') IS NULL"), [(True,)]
                    )
                finally:
                    run(cleanup)
        self.assertEqual(len(migrate(self.conninfo).applied), len(load_schema_files()))

    def test_empty_database_without_public_or_with_old_temp_namespaces_is_initialized(self) -> None:
        # Dropping public is a hardening step; a session that used a temporary
        # table leaves its pg_temp_N namespace behind. Neither is an object.
        with psycopg.connect(self.conninfo, autocommit=True) as conn:
            conn.execute("CREATE TEMP TABLE scratch (v int)")
        self.assertNotEqual(
            self.query("SELECT count(*) FROM pg_namespace WHERE nspname LIKE 'pg\\_temp\\_%'"),
            [(0,)],
        )
        self.query("DROP SCHEMA public")
        self.assertEqual(len(migrate(self.conninfo).applied), len(load_schema_files()))

    def test_a_role_or_session_that_skips_library_isolation_is_refused(self) -> None:
        bypass = f"prks_bypass_{secrets.token_hex(4)}"
        password = secrets.token_hex(16)
        self.admin_query(
            sql.SQL("CREATE ROLE {} LOGIN NOSUPERUSER BYPASSRLS PASSWORD {}")
            .format(sql.Identifier(bypass), sql.Literal(password))
            .as_string()
        )
        self.addCleanup(self.admin_query, sql.SQL("DROP ROLE {}").format(sql.Identifier(bypass)).as_string())
        self.admin_query(sql.SQL("GRANT CONNECT ON DATABASE {} TO {}").format(
            sql.Identifier(self.name), sql.Identifier(bypass)).as_string())
        self.addCleanup(self.admin_query, sql.SQL("REVOKE CONNECT ON DATABASE {} FROM {}").format(
            sql.Identifier(self.name), sql.Identifier(bypass)).as_string())
        for label, conninfo in (
            ("superuser", self.harness.admin_conninfo(self.name)),
            ("bypassrls", make_conninfo(self.conninfo, user=bypass, password=password)),
            ("scope", make_conninfo(self.conninfo, options="-c prks.scope=instance")),
            ("library", make_conninfo(self.conninfo, options="-c prks.library_id=LIB-x")),
        ):
            with self.subTest(label):
                self.assert_refused("privileged_role", migrate, conninfo)
                self.assert_refused("privileged_role", verify_schema, conninfo)
        self.assertEqual(self.query("SELECT to_regclass('prks.schema_migrations') IS NULL"), [(True,)])

    def test_non_superuser_database_owner_initializes_and_is_refused_like_anyone(self) -> None:
        # createuser prks; createdb -O prks prks: the owner cannot read
        # pg_user_mapping, and the baseline's extensions are trusted.
        role = f"prks_owner_{secrets.token_hex(4)}"
        password = secrets.token_hex(16)
        self.admin_query(
            sql.SQL("CREATE ROLE {} LOGIN NOSUPERUSER PASSWORD {}")
            .format(sql.Identifier(role), sql.Literal(password))
            .as_string()
        )

        def drop_role() -> None:
            ident = sql.Identifier(role)
            self.admin_query(sql.SQL("REASSIGN OWNED BY {} TO CURRENT_USER").format(ident).as_string())
            self.admin_query(sql.SQL("DROP OWNED BY {}").format(ident).as_string())
            self.admin_query(sql.SQL("DROP ROLE {}").format(ident).as_string())

        self.addCleanup(drop_role)
        self.admin_query(
            sql.SQL("ALTER DATABASE {} OWNER TO {}")
            .format(sql.Identifier(self.name), sql.Identifier(role))
            .as_string()
        )
        owner = make_conninfo(self.conninfo, user=role, password=password)

        self.admin_query("CREATE COLLATION public.foreign (provider = builtin, locale = 'C.UTF-8')")
        self.assert_refused("foreign_schema", migrate, owner)
        self.admin_query("DROP COLLATION public.foreign")

        self.assertEqual(len(migrate(owner).applied), len(load_schema_files()))
        self.assert_refused("privileged_role", verify_schema, owner)
        verify_schema(self.runtime_conninfo)

    def test_only_the_owner_migrates_and_only_a_runtime_role_verifies(self) -> None:
        self.assert_refused("privileged_role", migrate, self.runtime_conninfo)
        self.assertEqual(self.query("SELECT to_regnamespace('prks') IS NULL"), [(True,)])
        migrate(self.conninfo)
        self.assert_refused("privileged_role", verify_schema, self.conninfo)
        verify_schema(self.runtime_conninfo)

    def test_a_schema_check_refused_for_privilege_is_one_control_refusal_on_every_start_path(self) -> None:
        from unittest import mock

        import prks_app
        from backend.db.config import DatabaseConfig
        from backend.db.database import Database
        from backend.domain.identity import admin
        from backend.jobs import worker
        from backend.runtime import security_events
        from backend.runtime.security_events import Event, Outcome

        migrate(self.conninfo)
        db = Database(DatabaseConfig(conninfo=self.runtime_conninfo, role="worker", pool_min=0))
        self.addCleanup(db.close)
        web_db = Database(DatabaseConfig(conninfo=self.runtime_conninfo, role="web", pool_min=0))
        starts = (
            ("admin", lambda: admin._open_database({"PRKS_DATABASE_URL": self.runtime_conninfo}), MigrationError),
            ("worker", lambda: worker._check_schema(db, SCHEMA_DIR), worker.StartRefused),
            ("web", lambda: prks_app.schema_on_start(web_db, None), SystemExit),
        )
        from backend.db import migrate as migrate_module

        # Each statement of the check in order: the session's role, the ledger, the password expiry.
        # The counts are the calls of the ledger read and the expiry read that the refused stage reaches.
        stages = (
            ("role", "SELECT ON pg_catalog.pg_roles", "PUBLIC", (0, 0)),
            ("ledger", "SELECT ON prks.schema_migrations", "prks_runtime", (1, 0)),
            ("expiry", "EXECUTE ON FUNCTION pg_catalog.isfinite(timestamptz)", "PUBLIC", (1, 1)),
        )
        for stage, privilege, grantee, reached in stages:
            self.admin_query(f"REVOKE {privilege} FROM {grantee}")
            try:
                for name, start, refused in starts:
                    with self.subTest(stage=stage, start=name):
                        with mock.patch.object(security_events, "record") as record, \
                                mock.patch.object(migrate_module, "_applied", wraps=migrate_module._applied) as ledger, \
                                mock.patch.object(migrate_module, "read_role_expiries",
                                                  wraps=migrate_module.read_role_expiries) as expiry, \
                                self.assertRaises(refused) as caught, contextlib.redirect_stderr(io.StringIO()):
                            start()
                        self.assertEqual((ledger.call_count, expiry.call_count), reached)
                        record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED,
                                                       reason="database_privilege", actor=None, library=None)
                        if isinstance(caught.exception, worker.StartRefused):
                            self.assertEqual((caught.exception.reason, caught.exception.retryable),
                                             ("database_unavailable", True))
                        elif isinstance(caught.exception, MigrationError):
                            self.assertEqual(caught.exception.reason, "database_unavailable")
            finally:
                self.admin_query(f"GRANT {privilege} TO {grantee}")

    def test_a_refused_ledger_read_of_a_testing_start_migration_is_one_control_refusal(self) -> None:
        from unittest import mock

        import prks_app
        from backend.db.config import DatabaseConfig
        from backend.db.database import Database
        from backend.runtime import security_events
        from backend.runtime.security_events import Event, Outcome

        migrate(self.conninfo)
        web_db = Database(DatabaseConfig(conninfo=self.runtime_conninfo, role="web", pool_min=0))
        self.addCleanup(web_db.close)
        (owner,) = self.query("SELECT current_user")[0]
        self.admin_query(f'REVOKE SELECT ON prks.schema_migrations FROM "{owner}"')
        self.addCleanup(self.admin_query, f'GRANT SELECT ON prks.schema_migrations TO "{owner}"')
        with mock.patch.object(security_events, "record") as record, \
                self.assertRaises(SystemExit) as caught, contextlib.redirect_stderr(io.StringIO()) as err:
            prks_app.schema_on_start(web_db, self.conninfo, testing=True)
        self.assertEqual(caught.exception.code, 2)
        self.assertIn("Creating prks.schema_migrations failed.", err.getvalue())
        record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED,
                                       reason="database_privilege", actor=None, library=None)

    def test_migrate_refuses_until_the_runtime_group_exists(self) -> None:
        from unittest import mock

        with mock.patch("backend.db.library_isolation.RUNTIME_GROUP", f"prks_absent_{secrets.token_hex(4)}"):
            error = self.assert_refused("privileged_role", migrate, self.conninfo)
        self.assertIn("does not exist", error.message)
        self.assertEqual(self.query("SELECT to_regnamespace('prks') IS NULL"), [(True,)])

    def test_verify_refuses_a_role_outside_the_runtime_group(self) -> None:
        migrate(self.conninfo)
        role = f"prks_stray_{secrets.token_hex(4)}"
        password = secrets.token_hex(16)
        self.admin_query(sql.SQL("CREATE ROLE {} LOGIN PASSWORD {}").format(
            sql.Identifier(role), sql.Literal(password)).as_string())
        self.addCleanup(self.admin_query, sql.SQL("DROP ROLE {}").format(sql.Identifier(role)).as_string())
        self.admin_query(sql.SQL("GRANT CONNECT ON DATABASE {} TO {}").format(
            sql.Identifier(self.name), sql.Identifier(role)).as_string())
        self.addCleanup(self.admin_query, sql.SQL("REVOKE CONNECT ON DATABASE {} FROM {}").format(
            sql.Identifier(self.name), sql.Identifier(role)).as_string())
        error = self.assert_refused(
            "privileged_role", verify_schema, make_conninfo(self.conninfo, user=role, password=password))
        self.assertIn("prks_runtime", error.message)

    def test_verify_refuses_a_runtime_role_with_grants_beyond_data_access(self) -> None:
        migrate(self.conninfo)
        verify_schema(self.runtime_conninfo)
        runtime = conninfo_to_dict(self.runtime_conninfo)["user"]
        role = sql.Identifier(str(runtime))

        def as_owner(statement: sql.Composed) -> None:
            with psycopg.connect(self.conninfo, autocommit=True) as conn:
                conn.execute(statement)

        def as_admin(statement: sql.Composed) -> None:
            self.admin_query(statement.as_string())

        cases: list[tuple[str, Callable[[], None], Callable[[], None]]] = [
            ("schema CREATE",
             lambda: as_owner(sql.SQL("GRANT CREATE ON SCHEMA prks TO {}").format(role)),
             lambda: as_owner(sql.SQL("REVOKE CREATE ON SCHEMA prks FROM {}").format(role))),
            ("ledger write",
             lambda: as_owner(sql.SQL("GRANT INSERT ON prks.schema_migrations TO {}").format(role)),
             lambda: as_owner(sql.SQL("REVOKE INSERT ON prks.schema_migrations FROM {}").format(role))),
            ("ledger column write",
             lambda: as_owner(sql.SQL("GRANT UPDATE (sha256) ON prks.schema_migrations TO {}").format(role)),
             lambda: as_owner(sql.SQL("REVOKE UPDATE (sha256) ON prks.schema_migrations FROM {}").format(role))),
            ("TRUNCATE",
             lambda: as_owner(sql.SQL("GRANT TRUNCATE ON prks.works TO {}").format(role)),
             lambda: as_owner(sql.SQL("REVOKE TRUNCATE ON prks.works FROM {}").format(role))),
            ("REFERENCES",
             lambda: as_owner(sql.SQL("GRANT REFERENCES ON prks.works TO {}").format(role)),
             lambda: as_owner(sql.SQL("REVOKE REFERENCES ON prks.works FROM {}").format(role))),
            ("TRIGGER",
             lambda: as_owner(sql.SQL("GRANT TRIGGER ON prks.works TO {}").format(role)),
             lambda: as_owner(sql.SQL("REVOKE TRIGGER ON prks.works FROM {}").format(role))),
            ("MAINTAIN",
             lambda: as_owner(sql.SQL("GRANT MAINTAIN ON prks.works TO {}").format(role)),
             lambda: as_owner(sql.SQL("REVOKE MAINTAIN ON prks.works FROM {}").format(role))),
            ("column REFERENCES",
             lambda: as_owner(sql.SQL("GRANT REFERENCES (id) ON prks.works TO {}").format(role)),
             lambda: as_owner(sql.SQL("REVOKE REFERENCES (id) ON prks.works FROM {}").format(role))),
            ("predefined pg_maintain",
             lambda: as_admin(sql.SQL("GRANT pg_maintain TO {}").format(role)),
             lambda: as_admin(sql.SQL("REVOKE pg_maintain FROM {}").format(role))),
            ("predefined pg_write_all_data",
             lambda: as_admin(sql.SQL("GRANT pg_write_all_data TO {}").format(role)),
             lambda: as_admin(sql.SQL("REVOKE pg_write_all_data FROM {}").format(role))),
        ]
        for name, grant, revoke in cases:
            with self.subTest(grant=name):
                grant()
                try:
                    error = self.assert_refused("privileged_role", verify_schema, self.runtime_conninfo)
                    self.assertIn("more than data access", error.message)
                finally:
                    revoke()
        database = sql.Identifier(str(conninfo_to_dict(self.conninfo)["dbname"]))
        as_owner(sql.SQL("GRANT CREATE ON DATABASE {} TO {}").format(database, role))
        try:
            error = self.assert_refused("privileged_role", verify_schema, self.runtime_conninfo)
            self.assertIn("can create schemas", error.message)
        finally:
            as_owner(sql.SQL("REVOKE CREATE ON DATABASE {} FROM {}").format(database, role))
        # A direct DML grant stays within the contract.
        as_owner(sql.SQL("GRANT SELECT ON prks.works TO {}").format(role))
        verify_schema(self.runtime_conninfo)

    def test_verify_checks_every_role_the_login_can_switch_to(self) -> None:
        migrate(self.conninfo)
        runtime = sql.Identifier(str(conninfo_to_dict(self.runtime_conninfo)["user"]))
        owner = sql.Identifier(str(conninfo_to_dict(self.conninfo)["user"]))
        side = f"prks_side_{secrets.token_hex(4)}"
        self.admin_query(sql.SQL("CREATE ROLE {} NOLOGIN").format(sql.Identifier(side)).as_string())
        self.addCleanup(self.admin_query, sql.SQL("DROP ROLE {}").format(sql.Identifier(side)).as_string())

        def as_owner(statement: sql.Composed) -> None:
            with psycopg.connect(self.conninfo, autocommit=True) as conn:
                conn.execute(statement)

        as_owner(sql.SQL("GRANT CREATE ON SCHEMA prks TO {}").format(sql.Identifier(side)))
        self.addCleanup(as_owner, sql.SQL("REVOKE CREATE ON SCHEMA prks FROM {}").format(sql.Identifier(side)))
        bypass = f"prks_bypass_{secrets.token_hex(4)}"
        self.admin_query(sql.SQL("CREATE ROLE {} NOLOGIN BYPASSRLS").format(sql.Identifier(bypass)).as_string())
        self.addCleanup(self.admin_query, sql.SQL("DROP ROLE {}").format(sql.Identifier(bypass)).as_string())
        cases = (
            ("selectable role with CREATE", sql.Identifier(side), "more than data access"),
            ("selectable owner role", owner, "owns"),
            ("selectable predefined pg_maintain", sql.Identifier("pg_maintain"), "more than data access"),
            ("selectable BYPASSRLS role", sql.Identifier(bypass), "BYPASSRLS"),
        )
        for name, granted, message in cases:
            with self.subTest(name):
                self.admin_query(sql.SQL("GRANT {} TO {} WITH INHERIT FALSE, SET TRUE").format(
                    granted, runtime).as_string())
                try:
                    error = self.assert_refused("privileged_role", verify_schema, self.runtime_conninfo)
                    self.assertIn(message, error.message)
                finally:
                    self.admin_query(sql.SQL("REVOKE {} FROM {}").format(granted, runtime).as_string())
        # A role the login administers is one it can grant itself.
        self.admin_query(sql.SQL("GRANT {} TO {} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE").format(
            sql.Identifier(bypass), runtime).as_string())
        try:
            error = self.assert_refused("privileged_role", verify_schema, self.runtime_conninfo)
            self.assertIn("BYPASSRLS", error.message)
        finally:
            self.admin_query(sql.SQL("REVOKE {} FROM {}").format(sql.Identifier(bypass), runtime).as_string())
        # A membership with neither INHERIT, SET nor ADMIN conveys no privilege.
        side_role = sql.Identifier(side)
        self.admin_query(sql.SQL("GRANT {} TO {} WITH INHERIT FALSE, SET FALSE").format(side_role, runtime).as_string())
        self.addCleanup(self.admin_query, sql.SQL("REVOKE {} FROM {}").format(side_role, runtime).as_string())
        verify_schema(self.runtime_conninfo)

    def test_verify_refuses_a_privileged_login_behind_a_runtime_active_role(self) -> None:
        migrate(self.conninfo)
        runtime = str(conninfo_to_dict(self.runtime_conninfo)["user"])
        login = f"prks_login_{secrets.token_hex(4)}"
        password = secrets.token_hex(16)
        self.admin_query(sql.SQL("CREATE ROLE {} LOGIN BYPASSRLS PASSWORD {} IN ROLE {}").format(
            sql.Identifier(login), sql.Literal(password), sql.Identifier(runtime)).as_string())
        self.addCleanup(self.admin_query, sql.SQL("DROP ROLE {}").format(sql.Identifier(login)).as_string())
        switched = make_conninfo(self.runtime_conninfo, user=login, password=password, options=f"-c role={runtime}")
        with psycopg.connect(switched) as conn:
            self.assertEqual(conn.execute("SELECT current_user").fetchone(), (runtime,))
        error = self.assert_refused("privileged_role", verify_schema, switched)
        self.assertIn("BYPASSRLS", error.message)
        self.admin_query(sql.SQL("ALTER ROLE {} NOBYPASSRLS").format(sql.Identifier(login)).as_string())
        error = self.assert_refused("privileged_role", verify_schema, switched)
        self.assertIn("another role than its login", error.message)

    def test_verify_refuses_an_empty_or_partial_database(self) -> None:
        self.assert_refused("not_migrated", verify_schema, self.runtime_conninfo)
        directory = self.schema_copy()
        last = load_schema_files()[-1].filename
        os.remove(os.path.join(directory, last))
        migrate(self.conninfo, directory=directory)
        error = self.assert_refused("pending", verify_schema, self.runtime_conninfo)
        self.assertIn(last, error.message)


class SchemaFileLoadingTests(unittest.TestCase):
    def directory(self, *files: str) -> str:
        directory = tempfile.mkdtemp(prefix="prks-schema-")
        self.addCleanup(shutil.rmtree, directory, True)
        for name in files:
            with open(os.path.join(directory, name), "w", encoding="utf-8") as handle:
                handle.write("SELECT 1;\n")
        return directory

    def test_malformed_directories_are_refused(self) -> None:
        for files in (
            ("000_a.sql", "000_b.sql"),
            ("1_short.sql",),
            ("000_Upper.sql",),
            ("000-dash.sql",),
            (),
        ):
            with self.subTest(files=files):
                with self.assertRaises(MigrationError) as caught:
                    load_schema_files(self.directory(*files))
                self.assertEqual(caught.exception.reason, "invalid_schema_file")

    def test_non_sql_files_are_ignored_and_order_is_numeric(self) -> None:
        directory = self.directory("100_b.sql", "020_a.sql", "snapshot.json")
        self.assertEqual([f.filename for f in load_schema_files(directory)], ["020_a.sql", "100_b.sql"])

    def test_checked_in_files_are_the_baseline(self) -> None:
        self.assertEqual(
            [f.filename for f in load_schema_files()],
            ["000_extensions.sql", "010_instance.sql", "020_identity.sql", "030_jobs.sql", "035_outbound.sql",
             "040_sync.sql",
             "100_works.sql", "110_people.sql", "120_organization.sql", "130_research.sql",
             "140_annotations.sql", "145_page_labels.sql", "146_more_files.sql", "147_reading_places.sql", "148_pins.sql", "149_recordings.sql",
             "150_objects.sql", "151_pictures.sql",
             "160_processing.sql", "170_backup.sql", "180_research_projects.sql", "190_passages.sql",
             "195_passage_evidence.sql", "196_recent_activity.sql", "200_derived_search.sql", "210_notes.sql",
             "220_note_templates.sql", "221_dictionaries.sql",
             "800_library_isolation.sql", "850_runtime_privileges.sql"],
        )


# Run as a child process: records any filesystem access under the root named
# by argv[1] (exit 3 if there was one) while it runs the migration runner, or
# the module named by argv[2] as ``python -m``.
_AUDITED_MIGRATE = r"""
import os, runpy, sys
root = os.path.realpath(sys.argv[1])
touched = []
def under(path):
    try:
        path = os.fsdecode(path)
    except TypeError:
        return False
    return os.path.realpath(path) == root or os.path.realpath(path).startswith(root + os.sep)
def hook(event, args):
    if event in ("open", "os.mkdir", "os.listdir", "os.scandir", "os.remove", "os.rename",
                 "os.rmdir", "os.chmod", "os.utime", "os.truncate", "os.link", "os.symlink",
                 "shutil.copyfile", "shutil.rmtree", "os.walk"):
        if args and isinstance(args[0], (str, bytes, os.PathLike)) and under(args[0]):
            touched.append(event)
sys.addaudithook(hook)
module = sys.argv[2]
sys.argv = [module]
try:
    if module == "migrate":
        from backend.db.config import load_database_config
        from backend.db.migrate import migrate
        print(*migrate(load_database_config(role="web").conninfo).applied, sep="\n")
    else:
        runpy.run_module(module, run_name="__main__", alter_sys=True)
except SystemExit as exc:
    code = exc.code
else:
    code = 0
if touched:
    sys.stderr.write("root touched: %s\n" % sorted(set(touched)))
    sys.exit(3)
sys.exit(code)
"""


class RunnerNeverTouchesTheDataRootTests(EmptyDatabaseTestCase):
    """§11.1, #624 post-merge correction: root claim and bump belong to L-ID-1."""

    def run_migrate(
        self, root: str, module: str = "migrate", **extra_env: str
    ) -> subprocess.CompletedProcess[str]:
        env = {
            key: value
            for key, value in os.environ.items()
            if not key.startswith("PRKS_")
        }
        env.update(
            PRKS_DATABASE_URL=self.conninfo,
            PRKS_STORAGE=root,
            PRKS_STORAGE_ROOT=root,
            PRKS_DATA_ROOT=root,
        )
        env.update(extra_env)
        return subprocess.run(
            [sys.executable, "-c", _AUDITED_MIGRATE, root, module],
            cwd=REPO_ROOT,
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )

    def test_absent_root_stays_absent(self) -> None:
        parent = tempfile.mkdtemp(prefix="prks-root-")
        self.addCleanup(shutil.rmtree, parent, True)
        root = os.path.join(parent, "absent")
        done = self.run_migrate(root)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("040_sync.sql", done.stdout.splitlines())
        self.assertFalse(os.path.exists(root))
        self.assertEqual(os.listdir(parent), [])

    def test_read_only_root_is_neither_read_nor_written(self) -> None:
        root = tempfile.mkdtemp(prefix="prks-root-")
        self.addCleanup(shutil.rmtree, root, True)
        marker = os.path.join(root, "prks-root.json")
        with open(marker, "w", encoding="utf-8") as handle:
            handle.write('{"format": 1}\n')
        os.chmod(root, 0o500)
        self.addCleanup(os.chmod, root, 0o700)
        before = (sorted(os.listdir(root)), os.stat(marker).st_mtime_ns)
        done = self.run_migrate(root)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual((sorted(os.listdir(root)), os.stat(marker).st_mtime_ns), before)
        self.assertEqual(self.query("SELECT count(*) FROM prks.instance"), [(0,)])

    def test_the_audit_detects_root_access(self) -> None:
        # Guards the guard: a module that lists the root is caught.
        root = tempfile.mkdtemp(prefix="prks-root-")
        self.addCleanup(shutil.rmtree, root, True)
        probe_dir = tempfile.mkdtemp(prefix="prks-probe-")
        self.addCleanup(shutil.rmtree, probe_dir, True)
        with open(os.path.join(probe_dir, "prks_root_probe.py"), "w", encoding="utf-8") as handle:
            handle.write("import os\nos.listdir(os.environ['PRKS_STORAGE'])\n")
        done = self.run_migrate(root, module="prks_root_probe", PYTHONPATH=probe_dir)
        self.assertEqual(done.returncode, 3, done.stderr)
        self.assertIn("os.listdir", done.stderr)

    def test_runner_module_imports_nothing_from_storage(self) -> None:
        with open(os.path.join(REPO_ROOT, "backend", "db", "migrate.py"), encoding="utf-8") as handle:
            tree = ast.parse(handle.read())
        imported: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.update(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module)
        self.assertEqual(sorted(m for m in imported if m.startswith("backend.") and not m.startswith("backend.db")), [])


if __name__ == "__main__":
    unittest.main()
