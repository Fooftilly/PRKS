"""Disposable PostgreSQL databases for tests (``docs/postgresql-architecture.md`` §13.1).

``PRKS_TEST_DATABASE_URL`` names a disposable PostgreSQL 18 server through its
``postgres`` maintenance database (``scripts/test-postgres`` provides one).
The harness never runs anything in that database except catalog reads and
``CREATE``/``COMMENT ON``/``GRANT``/``DROP`` of its own databases and roles. Tests only ever receive
connection strings for databases this harness created in this run.

Ownership is marked with ``COMMENT ON DATABASE`` (``prks-test-harness:<run>``).
``instance.testing`` cannot carry it: the instance row exists only after
bootstrap claims a data root (§9.2, L-ID-1), and a migrated database has none.
The harness refuses:

- a maintenance URL whose database is not ``postgres``, or one equal to
  ``PRKS_DATABASE_URL``;
- a server older than PostgreSQL 18;
- any database name that already exists (it never adopts or reuses one);
- handing out, cloning or dropping a database whose marker is not this run's.

Each run creates two ``NOSUPERUSER NOBYPASSRLS`` login roles, as a deployment
has (§9.4): an owner that owns every database of the run and applies the
schema (:meth:`PostgresHarness.owner_conninfo`), and a runtime role, a member
of the shared ``NOLOGIN`` group ``prks_runtime``, that tests and the code
under test connect as (:meth:`PostgresHarness.conninfo`). Row-level security
binds both. Only the two roles get ``CONNECT`` on the run's databases. The
roles are dropped with the run's databases; the group stays for other runs.

Every database uses the builtin ``PG_UNICODE_FAST`` locale (§8.2). Each run
creates ``prks_test_<run>_template`` once, migrated from
``backend/db/schema/`` by the PRKS runner, and every test class gets its own
``CREATE DATABASE … TEMPLATE`` clone, dropped when the class finishes. Tests of
the runner itself ask for an empty database instead (``empty=True``).
"""

from __future__ import annotations

import atexit
import os
import re
import secrets
import threading
import unittest
from typing import Any, LiteralString

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from backend.db.library_isolation import RUNTIME_GROUP

ENV_TEST_DATABASE_URL = "PRKS_TEST_DATABASE_URL"
MAINTENANCE_DATABASE = "postgres"
MARKER_PREFIX = "prks-test-harness:"
MIN_SERVER_VERSION_NUM = 180000
DATABASE_PREFIX = "prks_test_"

_NAME_RE = re.compile(r"^prks_test_[0-9a-f]{12}_[a-z0-9_]{1,30}$")


# Raise a SQLSTATE on demand (constant statements, one per code the tests inject).
INJECT: dict[str, LiteralString] = {
    "40001": "DO $$ BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '40001'; END $$",
    "40P01": "DO $$ BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '40P01'; END $$",
}


def fetch_one(cursor: psycopg.Cursor[Any]) -> Any:
    """The cursor's next row; a missing row fails the test."""
    row = cursor.fetchone()
    if row is None:
        raise AssertionError("expected a row")
    return row


def instance_scope(conn: Any) -> None:
    """Fixture setup or inspection across Libraries: the open transaction of ``conn`` (or a
    ``Transaction``) skips Library isolation until it ends."""
    conn.execute("SELECT set_config('prks.scope', 'instance', true)")


def fixture_rows(db: Any, query: Any, params: Any = None) -> list[Any]:
    """The rows of a fixture query through ``db`` (a ``Database``), in instance scope."""
    def run(tx: Any) -> list[Any]:
        instance_scope(tx)
        cursor = tx.execute(query, params)
        return cursor.fetchall() if cursor.description is not None else []

    return db.command(run)


def owner_execute(harness: "PostgresHarness", name: str, statement: Any) -> None:
    """Run fixture DDL in ``name`` as its owner, in instance scope (the runtime role cannot)."""
    with psycopg.connect(harness.fixture_conninfo(name), autocommit=True) as conn:
        conn.execute(statement)


def compose(*parts: sql.Composable) -> sql.Composed:
    """One statement from SQL keywords and psycopg-quoted identifiers/literals."""
    return sql.Composed(list(parts))


class HarnessRefusal(RuntimeError):
    """The harness refuses to touch a database it cannot prove it owns."""


def _conninfo_dbname(conninfo: str) -> str | None:
    value = conninfo_to_dict(conninfo).get("dbname")
    return None if value is None else str(value)


class PostgresHarness:
    """Creates, hands out and drops the databases of one test run."""

    def __init__(self, admin_conninfo: str, *, run_id: str | None = None) -> None:
        dbname = _conninfo_dbname(admin_conninfo)
        if dbname != MAINTENANCE_DATABASE:
            raise HarnessRefusal(
                f"{ENV_TEST_DATABASE_URL} must name the '{MAINTENANCE_DATABASE}' "
                "maintenance database of a disposable server"
            )
        live_url = os.environ.get("PRKS_DATABASE_URL", "").strip()
        if live_url and live_url == admin_conninfo.strip():
            raise HarnessRefusal(f"{ENV_TEST_DATABASE_URL} must not equal PRKS_DATABASE_URL")
        self._admin_conninfo = admin_conninfo
        self.run_id = run_id or secrets.token_hex(6)
        if not re.fullmatch(r"[0-9a-f]{12}", self.run_id):
            raise ValueError("run_id must be 12 lowercase hex digits")
        self.marker = f"{MARKER_PREFIX}{self.run_id}"
        self._lock = threading.Lock()
        self._counter = 0
        self._created: set[str] = set()
        self._template: str | None = None
        self.owner = f"{DATABASE_PREFIX}{self.run_id}_owner"
        self._owner_password = secrets.token_hex(16)
        self.runtime = f"{DATABASE_PREFIX}{self.run_id}_app"
        self._runtime_password = secrets.token_hex(16)
        self._owner_created = False
        with self._admin() as conn:
            row = conn.execute("SELECT current_setting('server_version_num')::int").fetchone()
            if row is None or int(row[0]) < MIN_SERVER_VERSION_NUM:
                raise HarnessRefusal("the test server must be PostgreSQL 18 or newer")

    def _ensure_owner(self) -> None:
        with self._lock:
            if self._owner_created:
                return
            with self._admin() as conn:
                for role in (self.owner, self.runtime):
                    if conn.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)).fetchone():
                        raise HarnessRefusal("refusing to use a pre-existing role")
                # Parallel runs share the group; concurrent CREATE ROLE races on pg_authid.
                with conn.transaction():
                    conn.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (RUNTIME_GROUP,))
                    if not conn.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (RUNTIME_GROUP,)).fetchone():
                        conn.execute(compose(sql.SQL("CREATE ROLE "), sql.Identifier(RUNTIME_GROUP), sql.SQL(" NOLOGIN")))
                conn.execute(
                    compose(
                        sql.SQL("CREATE ROLE "), sql.Identifier(self.owner),
                        sql.SQL(" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD "),
                        sql.Literal(self._owner_password),
                    )
                )
                conn.execute(
                    compose(
                        sql.SQL("CREATE ROLE "), sql.Identifier(self.runtime),
                        sql.SQL(" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE IN ROLE "),
                        sql.Identifier(RUNTIME_GROUP), sql.SQL(" PASSWORD "),
                        sql.Literal(self._runtime_password),
                    )
                )
            self._owner_created = True

    def admin_conninfo(self, name: str) -> str:
        """A superuser connection string for a database this run owns (setup no PRKS role could do)."""
        self.verify_owned(name)
        return make_conninfo(self._admin_conninfo, dbname=name)

    # -- admin connection ---------------------------------------------------

    def _admin(self) -> psycopg.Connection[Any]:
        return psycopg.connect(
            self._admin_conninfo, autocommit=True, application_name="prks-test-harness"
        )

    # -- names and markers --------------------------------------------------

    def _new_name(self, label: str) -> str:
        with self._lock:
            self._counter += 1
            name = f"{DATABASE_PREFIX}{self.run_id}_{label}{self._counter}"
        if not _NAME_RE.match(name):
            raise ValueError("invalid test database label")
        return name

    def marker_of(self, name: str) -> str | None:
        """The database's comment, or ``None`` when it has none or does not exist."""
        with self._admin() as conn:
            row = conn.execute(
                "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = %s",
                (name,),
            ).fetchone()
        return None if row is None else row[0]

    def exists(self, name: str) -> bool:
        with self._admin() as conn:
            row = conn.execute("SELECT 1 FROM pg_database WHERE datname = %s", (name,)).fetchone()
        return row is not None

    def verify_owned(self, name: str) -> None:
        """Refuse unless ``name`` was created by this harness in this run."""
        if name not in self._created or self.marker_of(name) != self.marker:
            raise HarnessRefusal("the database was not created by this test run")

    # -- lifecycle -----------------------------------------------------------

    def _create(self, name: str, template: str) -> None:
        self._ensure_owner()
        with self._admin() as conn:
            if conn.execute("SELECT 1 FROM pg_database WHERE datname = %s", (name,)).fetchone():
                raise HarnessRefusal("refusing to use a pre-existing database")
            create = compose(
                sql.SQL("CREATE DATABASE "), sql.Identifier(name),
                sql.SQL(" TEMPLATE "), sql.Identifier(template),
                sql.SQL(" OWNER "), sql.Identifier(self.owner),
            )
            if template == "template0":
                create = compose(
                    sql.SQL("CREATE DATABASE "), sql.Identifier(name),
                    sql.SQL(
                        " TEMPLATE template0 ENCODING 'UTF8' "
                        "LOCALE_PROVIDER builtin BUILTIN_LOCALE 'PG_UNICODE_FAST' OWNER "
                    ),
                    sql.Identifier(self.owner),
                )
            try:
                conn.execute(create)
            except psycopg.errors.DuplicateDatabase:
                raise HarnessRefusal("refusing to use a pre-existing database") from None
            self._created.add(name)
            conn.execute(
                compose(
                    sql.SQL("COMMENT ON DATABASE "), sql.Identifier(name),
                    sql.SQL(" IS "), sql.Literal(self.marker),
                )
            )
            conn.execute(compose(sql.SQL("REVOKE CONNECT, TEMPORARY ON DATABASE "), sql.Identifier(name),
                                 sql.SQL(" FROM PUBLIC")))
            conn.execute(compose(sql.SQL("GRANT CONNECT, TEMPORARY ON DATABASE "), sql.Identifier(name),
                                 sql.SQL(" TO "), sql.Identifier(self.runtime)))

    def template(self) -> str:
        """The run's template database, created on first use."""
        with self._lock:
            existing = self._template
        if existing is not None:
            return existing
        name = self._new_name("template")
        self._create(name, "template0")
        from backend.db.migrate import migrate

        migrate(self.owner_conninfo(name))
        with self._lock:
            self._template = name
        return name

    def create_database(self, label: str = "c", *, empty: bool = False) -> str:
        """A fresh database: a clone of the migrated template, or ``empty``."""
        name = self._new_name(label)
        if empty:
            self._create(name, "template0")
            return name
        template = self.template()
        self.verify_owned(template)
        self._create(name, template)
        return name

    def clone_database(self, source: str, label: str = "copy") -> str:
        """A copy of ``source`` (a database this run owns), as a cluster copy would be.

        ``CREATE DATABASE … TEMPLATE`` needs every other session on ``source``
        closed first.
        """
        self.verify_owned(source)
        name = self._new_name(label)
        self._create(name, source)
        return name

    def conninfo(self, name: str) -> str:
        """Connection string for a database this run owns, as the run's runtime role."""
        self.verify_owned(name)
        return make_conninfo(
            self._admin_conninfo, dbname=name, user=self.runtime, password=self._runtime_password
        )

    def owner_conninfo(self, name: str) -> str:
        """As :meth:`conninfo`, as the run's owner role: the schema runner's connection."""
        self.verify_owned(name)
        return make_conninfo(
            self._admin_conninfo, dbname=name, user=self.owner, password=self._owner_password
        )

    def fixture_conninfo(self, name: str) -> str:
        """As :meth:`owner_conninfo`, in instance scope for the whole session: fixture setup
        (fault triggers, ledger edits) and inspection only, never a connection the code
        under test uses."""
        return make_conninfo(self.owner_conninfo(name), options="-c prks.scope=instance")

    def drop_database(self, name: str) -> None:
        self.verify_owned(name)
        with self._admin() as conn:
            conn.execute(
                compose(
                    sql.SQL("DROP DATABASE IF EXISTS "), sql.Identifier(name), sql.SQL(" WITH (FORCE)")
                )
            )
        self._created.discard(name)
        with self._lock:
            if self._template == name:
                self._template = None

    def drop_all(self) -> None:
        """Drop every database of this run (clones first, the template last)."""
        with self._lock:
            template = self._template
        for name in sorted(set(self._created) - {template} if template else set(self._created)):
            if not self.exists(name):
                self._created.discard(name)
                continue
            try:
                self.drop_database(name)
            except HarnessRefusal:
                # An E2E teardown still running after its exit drain may drop
                # (and forget) it between exists() and the ownership check.
                # Gone is the goal; anything else still refuses.
                if self.exists(name):
                    raise
                self._created.discard(name)
        if template is not None and template in self._created:
            self.drop_database(template)
        with self._lock:
            owner_created, self._owner_created = self._owner_created, False
        if owner_created and not self._created:
            with self._admin() as conn:
                for role in (self.runtime, self.owner):
                    conn.execute(compose(sql.SQL("DROP ROLE IF EXISTS "), sql.Identifier(role)))


_HARNESS: PostgresHarness | None = None
_HARNESS_LOCK = threading.Lock()
RUN_ID: str | None = None
"""Run id of the process-wide harness; a parent that must find a crashed process's databases sets it."""


def admin_conninfo_from_env() -> str | None:
    value = os.environ.get(ENV_TEST_DATABASE_URL, "").strip()
    return value or None


def get_harness() -> PostgresHarness:
    """The process-wide harness; its databases are dropped at exit."""
    global _HARNESS
    with _HARNESS_LOCK:
        if _HARNESS is None:
            url = admin_conninfo_from_env()
            if url is None:
                raise unittest.SkipTest(f"{ENV_TEST_DATABASE_URL} is not set")
            _HARNESS = PostgresHarness(url, run_id=RUN_ID)
            atexit.register(_HARNESS.drop_all)
        return _HARNESS


class PostgresTestCase(unittest.TestCase):
    """Gives each test class its own harness-created database.

    ``cls.harness``, ``cls.database_name`` and ``cls.database_conninfo`` are
    set in ``setUpClass``; the database is dropped after the class.
    """

    harness: PostgresHarness
    database_name: str
    database_conninfo: str

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        cls.harness = get_harness()
        cls.database_name = cls.harness.create_database()
        cls.addClassCleanup(cls.harness.drop_database, cls.database_name)
        cls.database_conninfo = cls.harness.conninfo(cls.database_name)

    def connect(self, **kwargs: Any) -> psycopg.Connection[Any]:
        """A direct fixture connection to this class's database, in instance scope, closed after
        the test."""
        conn = psycopg.connect(self.harness.fixture_conninfo(self.database_name), **kwargs)
        self.addCleanup(conn.close)
        return conn
