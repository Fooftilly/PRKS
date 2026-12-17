"""``--testing`` proves its database is a testing one before it writes (PG-C2 #641).

``backend.db.testing_guard`` accepts only a database marked for testing
(``prks-testing``, set by ``scripts/dev-postgres``, or the harness's own
mark) whose instance, if any, says ``testing``. A ``--testing`` web, migrate
or worker process given any other database exits 2 before the schema step:
nothing is created in it.
"""

from __future__ import annotations

import io
import os
import subprocess
import sys
import tempfile
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from types import SimpleNamespace
from typing import Any
from unittest import mock

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

import prks_app
from backend.db import migrate as migrate_module
from backend.db import testing_guard
from backend.db.migrate import migrate
from backend.runtime import process_roles
from backend.db.testing_guard import (
    TESTING_MARK,
    TestingDatabaseRefused,
    is_testing_mark,
    prove_testing_database,
    prove_testing_pair,
)
from tests.pg.harness import fetch_one, get_harness

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class MarkTests(unittest.TestCase):
    def test_only_the_two_testing_marks_count(self) -> None:
        self.assertTrue(is_testing_mark("prks-testing"))
        self.assertTrue(is_testing_mark("prks-test-harness:run1"))
        for comment in (None, "", "prks-test-harness:", "prks-testing ", "PRKS-TESTING", "production", 1):
            with self.subTest(comment=comment):
                self.assertFalse(is_testing_mark(comment))


class GuardTests(unittest.TestCase):
    def setUp(self) -> None:
        self.harness = get_harness()
        self.name = self.harness.create_database("guard", empty=True)
        self.addCleanup(self.harness.drop_database, self.name)
        # Kept: once the mark changes the harness no longer hands it out.
        self.conninfo = self.harness.owner_conninfo(self.name)
        self.marker = self.harness.marker_of(self.name)

    def comment(self, value: Any) -> None:
        with psycopg.connect(self.conninfo, autocommit=True) as conn:
            conn.execute(sql.SQL("COMMENT ON DATABASE {} IS {}").format(sql.Identifier(self.name), sql.Literal(value)))

    @contextmanager
    def marked(self, value: Any) -> Iterator[None]:
        self.comment(value)
        try:
            yield
        finally:
            self.comment(self.marker)

    def refused(self, reason: str) -> TestingDatabaseRefused:
        with self.assertRaises(TestingDatabaseRefused) as caught:
            prove_testing_database(self.conninfo)
        self.assertEqual(caught.exception.reason, reason, caught.exception.message)
        return caught.exception

    def schemas(self) -> list[str]:
        with psycopg.connect(self.conninfo) as conn:
            return [row[0] for row in conn.execute(
                "SELECT nspname FROM pg_namespace WHERE nspname = 'prks'").fetchall()]

    def test_a_harness_or_dev_postgres_database_is_accepted(self) -> None:
        proven = conninfo_to_dict(prove_testing_database(self.conninfo))
        self.assertEqual(proven["dbname"], self.name)
        self.assertIn("host", proven)
        with self.marked(TESTING_MARK):
            prove_testing_database(self.conninfo)

    def test_an_unmarked_database_is_refused_with_the_fix(self) -> None:
        for comment in (None, "the team's Library", "prks-testing-ish"):
            with self.subTest(comment=comment), self.marked(comment):
                message = self.refused("not_a_testing_database").message
                self.assertIn("scripts/dev-postgres", message)
                self.assertIn(f"COMMENT ON DATABASE <name> IS '{TESTING_MARK}'", message)
                self.assertNotIn(self.name, message)

    def test_a_marked_database_with_a_real_instance_is_refused(self) -> None:
        migrate(self.conninfo)
        with psycopg.connect(self.conninfo, autocommit=True) as conn:
            conn.execute(
                "INSERT INTO prks.instance (id, storage_root_id, setup_state, testing, start_generation, "
                "start_token) VALUES ('IN-' || repeat('A', 32), 'SR-' || repeat('a', 32), 'ready', false, 1, 'token')"
            )
        self.refused("testing_mismatch")

    def test_a_refused_check_statement_is_one_control_refusal_on_the_web_start_path(self) -> None:
        import contextlib

        from backend.runtime import security_events
        from backend.runtime.security_events import Event, Outcome

        migrate(self.conninfo)
        runtime = self.harness.conninfo(self.name)
        with psycopg.connect(self.harness.admin_conninfo(self.name), autocommit=True) as conn:
            conn.execute("REVOKE SELECT ON prks.instance FROM prks_runtime")
            conn.execute(sql.SQL("REVOKE SELECT ON prks.instance FROM {}").format(
                sql.Identifier(str(conninfo_to_dict(self.conninfo)["user"]))))
        starts = (("database", lambda: prks_app.refuse_untested_database(runtime)),
                  ("pair", lambda: prks_app.refuse_untested_pair(runtime, self.conninfo)))
        for label, start in starts:
            with self.subTest(label), mock.patch.object(security_events, "record") as record, \
                    contextlib.redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit) as caught:
                start()
            self.assertEqual(caught.exception.code, 2)
            self.assertIn("Could not check that the database is a testing database.", err.getvalue())
            record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED,
                                           reason="database_privilege", actor=None, library=None)
        with mock.patch.object(security_events, "record") as record, self.marked(None), \
                contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            prks_app.refuse_untested_database(self.conninfo)
        record.assert_not_called()

    def test_a_refused_check_on_the_migration_connection_is_one_control_refusal(self) -> None:
        import contextlib

        from backend.runtime import security_events
        from backend.runtime.security_events import Event, Outcome

        migrate(self.conninfo)
        runtime = self.harness.conninfo(self.name)
        db = SimpleNamespace(config=SimpleNamespace(conninfo=runtime), close=lambda: None)
        owner = str(conninfo_to_dict(self.conninfo)["user"])
        prove = testing_guard.prove_owner_session

        def revoked_then_prove(conn: psycopg.Connection[Any], runtime_conninfo: str) -> str:
            with psycopg.connect(self.harness.admin_conninfo(self.name), autocommit=True) as admin:
                admin.execute(sql.SQL("REVOKE SELECT ON prks.instance FROM {}").format(sql.Identifier(owner)))
            return prove(conn, runtime_conninfo)

        with mock.patch.object(testing_guard, "prove_owner_session", revoked_then_prove), \
                mock.patch.object(security_events, "record") as record, \
                contextlib.redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit) as caught:
            prks_app.schema_on_start(db, self.conninfo, testing=True)
        self.assertEqual(caught.exception.code, 2)
        self.assertIn("Could not check that the database is a testing database.", err.getvalue())
        record.assert_called_once_with(Event.CONTROL_REFUSED, Outcome.REFUSED,
                                       reason="database_privilege", actor=None, library=None)
        with psycopg.connect(self.harness.admin_conninfo(self.name), autocommit=True) as admin:
            admin.execute(sql.SQL("GRANT SELECT ON prks.instance TO {}").format(sql.Identifier(owner)))
        with mock.patch.object(security_events, "record") as record, self.marked(None), \
                contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            prks_app.schema_on_start(db, self.conninfo, testing=True)
        record.assert_not_called()

    def test_an_unreachable_server_is_refused(self) -> None:
        with self.assertRaises(TestingDatabaseRefused) as caught:
            prove_testing_database("postgresql://nobody@127.0.0.1:1/none?connect_timeout=2")
        self.assertEqual(caught.exception.reason, "database_unavailable")
        self.assertIn("scripts/dev-postgres", caught.exception.message)

    def test_the_proof_writes_nothing(self) -> None:
        prove_testing_database(self.conninfo)
        self.assertEqual(self.schemas(), [])

    def test_a_pair_that_reaches_a_copy_is_refused(self) -> None:
        # A physical copy reports the same system identifier and database oid;
        # the constant identity stands in for one.
        copy = self.harness.create_database("copy", empty=True)
        self.addCleanup(self.harness.drop_database, copy)
        same_identity = "SELECT 1::bigint, 1::oid, current_user"
        with mock.patch.object(testing_guard, "_TARGET_SQL", same_identity), \
                self.assertRaises(TestingDatabaseRefused) as caught:
            prove_testing_pair(self.harness.conninfo(self.name), self.harness.owner_conninfo(copy))
        self.assertEqual(caught.exception.reason, "different_databases")
        self.assertIn("its copy", caught.exception.message)

    def test_the_pair_names_only_the_server_its_proof_reached(self) -> None:
        runtime = self.harness.conninfo(self.name)
        with psycopg.connect(runtime) as conn:
            reached = conn.info.host
        host_list = make_conninfo(runtime, host="/nonexistent-prks-socket," + reached)
        target = prove_testing_pair(host_list, self.conninfo)
        self.assertEqual(conninfo_to_dict(target.runtime_conninfo)["host"], reached)
        self.assertEqual(conninfo_to_dict(target.owner_conninfo)["host"], reached)

    def test_a_migration_session_that_reaches_another_database_writes_nothing(self) -> None:
        # The preflight proves this database; the migration's own session then
        # reaches another marked one, as after a failover between host-list entries.
        twin = self.harness.create_database("twin", empty=True)
        self.addCleanup(self.harness.drop_database, twin)
        twin_owner = self.harness.owner_conninfo(twin)
        target = prove_testing_pair(self.harness.conninfo(self.name), self.conninfo)
        real_connect = migrate_module._connect

        def elsewhere(conninfo: str, *args: Any, **kwargs: Any) -> psycopg.Connection[Any]:
            return real_connect(make_conninfo(conninfo, dbname=twin), *args, **kwargs)

        with mock.patch.object(migrate_module, "_connect", elsewhere):
            with self.subTest("serve"), mock.patch("sys.stderr", new_callable=io.StringIO) as err:
                db = SimpleNamespace(config=SimpleNamespace(conninfo=target.runtime_conninfo), close=lambda: None)
                with self.assertRaises(SystemExit) as caught:
                    prks_app.schema_on_start(db, target.owner_conninfo, testing=True)
                self.assertEqual(caught.exception.code, 2)
                self.assertIn("name different databases", err.getvalue())
            with self.subTest("migrate"), tempfile.TemporaryDirectory(prefix="prks-guard-") as root:
                err = io.StringIO()
                code = process_roles.run_migrate(
                    root=root, testing=True, environ={"PRKS_DATABASE_URL": target.owner_conninfo},
                    testing_runtime_conninfo=target.runtime_conninfo, stdout=io.StringIO(), stderr=err,
                )
                self.assertEqual(code, process_roles.EXIT_REFUSED, err.getvalue())
                self.assertIn("name different databases", err.getvalue())
        self.assertEqual(self.schemas(), [])
        with psycopg.connect(twin_owner) as conn:
            self.assertIsNone(fetch_one(conn.execute("SELECT to_regnamespace('prks')"))[0])

    def test_a_single_url_migration_session_that_reaches_an_unmarked_database_writes_nothing(self) -> None:
        twin = self.harness.create_database("twin", empty=True)
        self.addCleanup(self.harness.drop_database, twin)
        admin = self.harness.admin_conninfo(twin)

        def comment(value: Any) -> None:
            with psycopg.connect(admin, autocommit=True) as conn:
                conn.execute(sql.SQL("COMMENT ON DATABASE {} IS {}").format(sql.Identifier(twin), sql.Literal(value)))

        with psycopg.connect(admin) as conn:
            mark = fetch_one(conn.execute(
                "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()"))[0]
        comment("the team's Library")
        self.addCleanup(comment, mark)
        real_connect = migrate_module._connect

        def elsewhere(conninfo: str, *args: Any, **kwargs: Any) -> psycopg.Connection[Any]:
            return real_connect(make_conninfo(conninfo, dbname=twin), *args, **kwargs)

        with mock.patch.object(migrate_module, "_connect", elsewhere), \
                tempfile.TemporaryDirectory(prefix="prks-guard-") as root:
            err = io.StringIO()
            code = process_roles.run_migrate(
                root=root, testing=True, environ={"PRKS_DATABASE_URL": self.conninfo},
                stdout=io.StringIO(), stderr=err,
            )
        self.assertEqual(code, process_roles.EXIT_REFUSED, err.getvalue())
        self.assertIn("marked for testing", err.getvalue())
        self.assertNotIn(twin, err.getvalue())
        with psycopg.connect(admin) as conn:
            self.assertIsNone(fetch_one(conn.execute("SELECT to_regnamespace('prks')"))[0])

    def test_a_database_error_during_the_single_url_proof_is_a_typed_refusal(self) -> None:
        twin = self.harness.create_database("twin", empty=True)
        self.addCleanup(self.harness.drop_database, twin)
        admin = self.harness.admin_conninfo(twin)
        with psycopg.connect(self.harness.admin_conninfo(self.name)) as conn:
            mark = fetch_one(conn.execute(
                "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()"))[0]
        with psycopg.connect(admin, autocommit=True) as conn:
            conn.execute(sql.SQL("COMMENT ON DATABASE {} IS {}").format(sql.Identifier(twin), sql.Literal(mark)))
        real_connect = migrate_module._connect
        real_prove = process_roles.prove_testing_connection

        def elsewhere(conninfo: str, *args: Any, **kwargs: Any) -> psycopg.Connection[Any]:
            return real_connect(make_conninfo(conninfo, dbname=twin), *args, **kwargs)

        def disconnected(conn: psycopg.Connection[Any]) -> None:
            with psycopg.connect(admin, autocommit=True) as killer:
                killer.execute("SELECT pg_terminate_backend(%s)", (conn.info.backend_pid,))
            real_prove(conn)

        with mock.patch.object(migrate_module, "_connect", elsewhere), \
                mock.patch.object(process_roles, "prove_testing_connection", disconnected), \
                tempfile.TemporaryDirectory(prefix="prks-guard-") as root:
            err = io.StringIO()
            code = process_roles.run_migrate(
                root=root, testing=True, environ={"PRKS_DATABASE_URL": self.conninfo},
                stdout=io.StringIO(), stderr=err,
            )
        self.assertEqual(code, process_roles.EXIT_REFUSED, err.getvalue())
        self.assertEqual(err.getvalue(), "migrate: Could not check that the migration targets the right database.\n")
        with psycopg.connect(admin) as conn:
            self.assertIsNone(fetch_one(conn.execute("SELECT to_regnamespace('prks')"))[0])

    def run_app(self, *args: str) -> subprocess.CompletedProcess[str]:
        env = {k: v for k, v in os.environ.items() if not k.startswith("PRKS_")}
        env["PRKS_DATABASE_URL"] = self.conninfo
        with tempfile.TemporaryDirectory(prefix="prks-guard-") as root:
            return subprocess.run(
                [sys.executable, "prks_app.py", *args, "--testing", "--storage-root", root],
                cwd=_PROJECT_DIR, env=env, capture_output=True, text=True, timeout=120,
            )

    def test_testing_processes_refuse_an_unmarked_database_before_the_schema_step(self) -> None:
        with self.marked(None):
            for role in ([], ["migrate"], ["worker"]):
                with self.subTest(role=role):
                    done = self.run_app(*role)
                    self.assertEqual(done.returncode, 2, done.stderr)
                    self.assertIn("--testing only uses a database marked for testing", done.stderr)
                    self.assertEqual(self.schemas(), [], "nothing was created in the database")


if __name__ == "__main__":
    unittest.main()
