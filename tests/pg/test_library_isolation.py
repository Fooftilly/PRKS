"""Library isolation by row-level security (#1601; §9.4).

A statement in a Library scope reads and writes only that Library's rows,
even with a predicate that does not filter on the Library; with no Library
and no instance scope it reads nothing; instance scope is entered only
through ``enter_instance_scope``, from the modules and for the reasons listed
here.
"""

from __future__ import annotations

import ast
import os
import unittest
from typing import Any

import psycopg
from psycopg import sql

from backend.db.config import DatabaseConfig
from backend.db.database import Database, Transaction
from backend.db.errors import DatabaseError
from backend.db.library_isolation import InstanceScope, enter_instance_scope, enter_library
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, instance_command, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from tests.pg.harness import PostgresTestCase
from tests.pg.scope_fixtures import ScopeTestCase

EDIT = Capability.EDIT_LIBRARY
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

POLICY = (
    "((library_id = ( SELECT current_setting('prks.library_id'::text, true) AS current_setting)) "
    "OR (( SELECT current_setting('prks.scope'::text, true) AS current_setting) = 'instance'::text))"
)

LIBRARY_TABLES_SQL = """
SELECT c.oid::regclass::text AS name, c.relrowsecurity, c.relforcerowsecurity
  FROM pg_class c
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'library_id' AND NOT a.attisdropped
 WHERE c.relkind IN ('r', 'p') AND c.relnamespace::regnamespace::text IN ('prks', 'derived')
 ORDER BY 1
"""

POLICIES_SQL = """
SELECT p.polname, p.polcmd, p.polpermissive, p.polroles = '{0}'::oid[] AS public,
       pg_get_expr(p.polqual, p.polrelid) AS using_expr,
       pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
  FROM pg_policy p WHERE p.polrelid = %s::regclass
"""

# Every module that enters instance scope, with the reasons it gives. A new
# caller or reason is a reviewed change to this list (§9.4).
INSTANCE_SCOPE_CALLERS: dict[str, set[InstanceScope]] = {
    "backend/domain/dictionaries/library.py": {InstanceScope.DICTIONARIES},
    "backend/domain/identity/authorization.py": {InstanceScope.JOB_QUEUE},
    "backend/domain/identity/account_factors.py": {InstanceScope.SESSION},
    "backend/domain/identity/credentials.py": {InstanceScope.SESSION},
    "backend/domain/identity/library_scope.py": {InstanceScope.IDENTITY_ADMIN},
    "backend/domain/identity/login.py": {InstanceScope.SESSION},
    "backend/domain/identity/members.py": {InstanceScope.MEMBERSHIP, InstanceScope.IDENTITY_ADMIN},
    "backend/domain/identity/request_context.py": {InstanceScope.JOB_QUEUE},
    "backend/domain/identity/root_pairing.py": {InstanceScope.IDENTITY_ADMIN},
    "backend/domain/identity/sessions.py": {InstanceScope.SESSION},
    "backend/domain/identity/setup_codes.py": {InstanceScope.SESSION},
    "backend/domain/identity/web_start.py": {InstanceScope.SESSION},
    "backend/domain/maintenance/jobs.py": {InstanceScope.BACKUP},
    "backend/domain/maintenance/restore.py": {InstanceScope.RESTORE},
    "backend/domain/maintenance/staging.py": {InstanceScope.RESTORE},
    "backend/domain/objects/jobs.py": {InstanceScope.OBJECT_LIFECYCLE},
    "backend/domain/objects/lifecycle.py": {InstanceScope.OBJECT_LIFECYCLE},
    "backend/domain/objects/status.py": {InstanceScope.OBJECT_LIFECYCLE},
    "backend/domain/works/lifecycle.py": {InstanceScope.RETIRED_IDS},
    "backend/jobs/diagnostics.py": {InstanceScope.JOB_QUEUE},
    "backend/jobs/prune.py": {InstanceScope.JOB_QUEUE},
    "backend/jobs/queue.py": {InstanceScope.JOB_QUEUE},
    "backend/jobs/runner.py": {InstanceScope.JOB_QUEUE},
    "backend/sync/protocol.py": {InstanceScope.SYNC_OP_IDS},
}
# ``LibraryScope.instance_scope`` passes its caller's reason on.
FORWARDERS = {"backend/domain/identity/library_scope.py"}
# Host work bound to one Library outside the Library helpers.
ENTER_LIBRARY_CALLERS = {
    "backend/domain/identity/credentials.py",
    "backend/domain/identity/library_scope.py",
    "backend/domain/maintenance/backup.py",
    "backend/domain/maintenance/consistency.py",
    "backend/domain/search/rebuild.py",
}


def _scope_calls(tree: ast.AST) -> tuple[set[str], int, int]:
    """(reasons named, calls with another argument, ``enter_library`` calls) in one module."""
    reasons: set[str] = set()
    other = libraries = 0
    aliases = {
        alias.asname: alias.name
        for node in ast.walk(tree) if isinstance(node, ast.ImportFrom)
        for alias in node.names if alias.asname
    }
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        name = func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else ""
        name = aliases.get(name, name)
        if name == "enter_library":
            libraries += 1
        if name not in ("enter_instance_scope", "instance_scope"):
            continue
        for arg in node.args:
            if (isinstance(arg, ast.Attribute) and isinstance(arg.value, ast.Name)
                    and arg.value.id == "InstanceScope"):
                reasons.add(arg.attr)
                break
        else:
            other += 1
    return reasons, other, libraries


class InstanceScopeCallersTests(unittest.TestCase):
    def test_only_listed_modules_enter_instance_scope_for_their_listed_reasons(self) -> None:
        found: dict[str, set[InstanceScope]] = {}
        forwarders: set[str] = set()
        library_callers: set[str] = set()
        for directory, _dirs, files in os.walk(os.path.join(ROOT, "backend")):
            for filename in files:
                if not filename.endswith(".py"):
                    continue
                path = os.path.join(directory, filename)
                relpath = os.path.relpath(path, ROOT).replace(os.sep, "/")
                if relpath == "backend/db/library_isolation.py":
                    continue
                with open(path, encoding="utf-8") as handle:
                    reasons, other, libraries = _scope_calls(ast.parse(handle.read(), relpath))
                if reasons:
                    found[relpath] = {InstanceScope[name] for name in reasons}
                if other:
                    forwarders.add(relpath)
                if libraries:
                    library_callers.add(relpath)
        self.assertEqual(found, INSTANCE_SCOPE_CALLERS)
        self.assertEqual(forwarders, FORWARDERS)
        self.assertEqual(library_callers, ENTER_LIBRARY_CALLERS)
        used = set().union(*INSTANCE_SCOPE_CALLERS.values())
        self.assertEqual(used, set(InstanceScope), "every reason names a reviewed use")


    def test_an_aliased_helper_is_still_counted(self) -> None:
        source = (
            "from backend.db.library_isolation import enter_instance_scope as scope, enter_library as bind\n"
            "scope(tx, InstanceScope.BACKUP)\n"
            "bind(tx, 'L-a')\n"
        )
        self.assertEqual(_scope_calls(ast.parse(source)), ({"BACKUP"}, 0, 1))


class PolicySchemaTests(PostgresTestCase):
    def test_every_library_table_has_the_forced_isolation_policy(self) -> None:
        with self.connect() as conn:
            tables = conn.execute(LIBRARY_TABLES_SQL).fetchall()
            self.assertGreaterEqual(len(tables), 57)
            for name, enabled, forced in tables:
                with self.subTest(table=name):
                    self.assertTrue(enabled, "row-level security is off")
                    self.assertTrue(forced, "the owner would skip the policy")
                    policies = conn.execute(POLICIES_SQL, (name,)).fetchall()
                    self.assertEqual(
                        policies, [("library_isolation", "*", True, True, POLICY, POLICY)])

    def test_the_policies_bind_the_runtime_role_and_the_owner(self) -> None:
        # FORCE binds the owner; the runtime role owns nothing (#1789).
        with psycopg.connect(self.harness.conninfo(self.database_name)) as conn:
            row = conn.execute(
                "SELECT r.rolsuper, r.rolbypassrls, c.relowner = r.oid, o.rolsuper, o.rolbypassrls "
                "FROM pg_roles r, pg_class c JOIN pg_roles o ON o.oid = c.relowner "
                "WHERE r.rolname = current_user AND c.oid = 'prks.works'::regclass").fetchone()
        self.assertEqual(row, (False, False, False, False, False))


class LibraryIsolationTests(ScopeTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.ctx_a = self.ctx(self.member("Editor", "editor"))
        self.instance_job = self.run_sql(
            "INSERT INTO prks.jobs (kind) VALUES ('test.instance') RETURNING id")[0]["id"]

    def all_revisions(self) -> dict[tuple[str, str], int]:
        return self.revisions()  # read in instance scope by the fixture

    def test_a_predicate_that_ignores_the_library_reads_only_this_library(self) -> None:
        def read(scope: LibraryScope) -> list[tuple[str, str]]:
            rows = scope.execute(
                "SELECT library_id, scope_id FROM prks.entity_revisions "
                "WHERE %(library_id)s::text IS NOT NULL ORDER BY scope_id").fetchall()
            return [(row["library_id"], row["scope_id"]) for row in rows]

        expected = [(self.lib_a, "a1"), (self.lib_a, "a2")]
        self.assertEqual(library_query(self.db, self.ctx_a, read), expected)
        self.assertEqual(library_command(self.db, self.ctx_a, EDIT, read), expected)

    def test_a_predicate_that_ignores_the_library_changes_only_this_library(self) -> None:
        before = self.all_revisions()

        def update(scope: LibraryScope) -> int:
            return scope.execute(
                "UPDATE prks.entity_revisions SET revision = 99 WHERE %(library_id)s::text IS NOT NULL"
            ).rowcount

        def delete(scope: LibraryScope) -> int:
            return scope.execute(
                "DELETE FROM prks.entity_revisions WHERE %(library_id)s = %(library_id)s").rowcount

        self.assertEqual(library_command(self.db, self.ctx_a, EDIT, update), 2)
        self.assertEqual(self.all_revisions()[(self.lib_b, "b1")], before[(self.lib_b, "b1")])
        self.assertEqual(library_command(self.db, self.ctx_a, EDIT, delete), 2)
        self.assertEqual(self.all_revisions(), {(self.lib_b, "b1"): before[(self.lib_b, "b1")]})

    def test_a_library_scope_cannot_write_another_librarys_rows(self) -> None:
        before = self.all_revisions()
        insert = (
            "INSERT INTO prks.entity_revisions (library_id, scope_type, scope_id, revision) "
            "SELECT %(other)s, 'work', 'planted', 1 WHERE %(library_id)s::text IS NOT NULL"
        )
        move = (
            "UPDATE prks.entity_revisions SET library_id = %(other)s "
            "WHERE library_id = %(library_id)s AND scope_id = 'a1'"
        )
        for statement in (insert, move):
            with self.subTest(statement=statement.split()[0]), self.assertRaises(DatabaseError):
                library_command(self.db, self.ctx_a, EDIT,
                                lambda scope, s=statement: scope.execute(s, {"other": self.lib_b}))
        self.assertEqual(self.all_revisions(), before)

    def test_a_library_scope_never_sees_instance_rows(self) -> None:
        def jobs(scope: LibraryScope) -> list[Any]:
            return scope.execute(
                "SELECT id FROM prks.jobs WHERE %(library_id)s::text IS NOT NULL").fetchall()

        self.assertEqual(library_query(self.db, self.ctx_a, jobs), [])

    def test_no_library_and_no_instance_scope_reads_and_writes_nothing(self) -> None:
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            tables = [row[0] for row in conn.execute(LIBRARY_TABLES_SQL).fetchall()]
            for table in tables:
                with self.subTest(table=table):
                    schema, name = table.split(".")
                    query = sql.SQL("SELECT count(*) FROM {}").format(sql.Identifier(schema, name))
                    self.assertEqual(conn.execute(query).fetchone(), (0,))
            conn.rollback()
            with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                conn.execute(
                    "INSERT INTO prks.entity_revisions (library_id, scope_type, scope_id, revision) "
                    "VALUES (%s, 'work', 'planted', 1)", (self.lib_a,))
            conn.rollback()
            self.assertEqual(conn.execute(
                "UPDATE prks.entity_revisions SET revision = 0").rowcount, 0)
        populated = self.run_sql(
            "SELECT (SELECT count(*) FROM prks.entity_revisions) AS revisions, "
            "(SELECT count(*) FROM prks.jobs) AS jobs, (SELECT count(*) FROM prks.sessions) AS sessions")
        self.assertEqual(populated[0], {"revisions": 3, "jobs": 1, "sessions": 1})


class InstanceScopeTests(ScopeTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.ctx_a = self.ctx(self.member("Editor", "editor"))
        self.db_one = Database(DatabaseConfig(
            conninfo=self.harness.conninfo(self.name), role="test", pool_min=0, pool_max=1))
        self.addCleanup(self.db_one.close)

    @staticmethod
    def count(tx: Transaction) -> int:
        row = tx.execute("SELECT count(*) AS n FROM prks.entity_revisions").fetchone()
        return int(row["n"]) if row is not None else -1

    def test_instance_scope_sees_every_library_until_the_block_ends(self) -> None:
        def run(tx: Transaction) -> tuple[int, int, int]:
            before = self.count(tx)
            with enter_instance_scope(tx, InstanceScope.RESTORE):
                inside = self.count(tx)
            return before, inside, self.count(tx)

        self.assertEqual(self.db_one.command(run), (0, 3, 0))
        self.assertEqual(self.db_one.query(self.count), 0)  # same pooled connection

    def test_a_library_command_returns_to_its_library_after_the_block(self) -> None:
        def run(scope: LibraryScope) -> tuple[int, int]:
            statement = "SELECT count(*) AS n FROM prks.entity_revisions WHERE %(library_id)s::text IS NOT NULL"
            with scope.instance_scope(InstanceScope.OBJECT_LIFECYCLE):
                inside = scope.execute(statement).fetchone()
            after = scope.execute(statement).fetchone()
            assert inside is not None and after is not None
            return int(inside["n"]), int(after["n"])

        self.assertEqual(library_command(self.db, self.ctx_a, EDIT, run), (3, 2))

    def test_an_instance_command_sees_every_library(self) -> None:
        self.assertEqual(instance_command(self.db, RequestContext.for_admin(), self.count), 3)

    def test_a_library_bound_transaction_sees_only_that_library(self) -> None:
        def run(tx: Transaction) -> int:
            enter_library(tx, self.lib_b)
            return self.count(tx)

        self.assertEqual(self.db_one.command(run), 1)

    def test_instance_scope_needs_a_named_reason_and_a_transaction(self) -> None:
        def unnamed(tx: Transaction) -> None:
            with enter_instance_scope(tx, "restore"):  # type: ignore[arg-type]
                pass

        with self.assertRaises(TypeError):
            self.db_one.command(unnamed)
        with psycopg.connect(self.harness.conninfo(self.name), autocommit=True) as conn:
            with self.assertRaises(RuntimeError), enter_instance_scope(conn, InstanceScope.RESTORE):
                pass
            with self.assertRaises(RuntimeError):
                enter_library(conn, self.lib_a)

    def test_a_raw_connection_in_a_transaction_can_enter_instance_scope(self) -> None:
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute("SELECT 1")
            with enter_instance_scope(conn, InstanceScope.RESTORE):
                row = conn.execute("SELECT count(*) FROM prks.entity_revisions").fetchone()
            self.assertEqual(row, (3,))
            self.assertEqual(conn.execute("SELECT count(*) FROM prks.entity_revisions").fetchone(), (0,))
