"""Proof that a ``--testing`` process was given a testing database (PG-C2 #641).

A testing process applies the schema on start and, on a fresh database,
bootstraps an owner itself. Neither may ever happen to a real Library, so
before a ``--testing`` process writes anything it proves, with read-only
statements, that its database is a testing resource
(``docs/postgresql-architecture.md`` §13.1, R11):

- The database carries a testing mark in ``COMMENT ON DATABASE``:
  :data:`TESTING_MARK`, which ``scripts/dev-postgres`` sets, or the test
  harness's ``prks-test-harness:<run>`` ownership mark
  (``tests/pg/harness.py``). A database created any other way has neither,
  so a URL that names a real Library by mistake is refused even before its
  instance row exists.
- If the database already holds an instance, every row says ``testing``.
  The start check refuses the mismatch too (``root_pairing``), but only
  after the schema step; this check runs before it.

A database someone created by hand only for testing is marked with
``COMMENT ON DATABASE <name> IS 'prks-testing'``. Nothing here marks a
database: a process never decides on its own that a database is disposable.
"""

from __future__ import annotations

import secrets
from dataclasses import dataclass, field
from typing import Any

import psycopg
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from backend.db import tls_check

TESTING_MARK = "prks-testing"
HARNESS_MARK_PREFIX = "prks-test-harness:"

_APPLICATION_NAME = "prks-testing-guard"


class TestingDatabaseRefused(Exception):
    """The database is not proven to be a testing database; ``message`` says why and what to do."""

    __test__ = False  # not a unittest/pytest test class

    def __init__(self, reason: str, message: str, *, sqlstate: str | None = None) -> None:
        super().__init__(message)
        self.reason = reason
        self.message = message
        # The driver error is dropped; its SQLSTATE stays for the caller's control event.
        self.sqlstate = sqlstate


def is_testing_mark(comment: object) -> bool:
    """Whether a ``COMMENT ON DATABASE`` value marks a testing database."""
    if not isinstance(comment, str):
        return False
    return comment == TESTING_MARK or (
        comment.startswith(HARNESS_MARK_PREFIX) and len(comment) > len(HARNESS_MARK_PREFIX)
    )


def prove_testing_database(conninfo: str) -> str:
    """``conninfo`` pinned to the server its proof reached, when that is a testing database.

    Raises :class:`TestingDatabaseRefused` otherwise. Runs read-only
    statements on one short connection and writes nothing.
    """
    with _read_only(conninfo) as conn:
        try:
            prove_testing_connection(conn)
        except psycopg.Error as exc:
            raise TestingDatabaseRefused(
                "database_unavailable", "Could not check that the database is a testing database.",
                sqlstate=exc.sqlstate,
            ) from None
        return pinned(conninfo, conn)


_TARGET_SQL = (
    "SELECT (SELECT system_identifier FROM pg_catalog.pg_control_system()), d.oid, current_user "
    "FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()"
)


@dataclass(frozen=True)
class TestingTarget:
    """The proven owner and runtime URLs, each pinned to the server its proof reached."""

    runtime_conninfo: str = field(repr=False)
    owner_conninfo: str = field(repr=False)


def prove_testing_pair(runtime_conninfo: str, owner_conninfo: str) -> TestingTarget:
    """:func:`prove_testing_database` for a ``--testing`` process that applies the schema itself.

    Before the schema step or a reset writes anything, both connections must
    reach one running database, as two different roles that pass the start
    role checks: the owner and a runtime role (``backend.db.library_isolation``).
    The owner runs the testing proof: a runtime role cannot read
    ``prks.instance`` until the schema grants it, so its proof would refuse a
    migration that stopped part way. The returned URLs name only the server
    each proof reached, so a host list or a name with several addresses
    cannot move a later connection to another server. Each write session
    still proves itself again (:func:`prove_owner_session`). Raises
    :class:`TestingDatabaseRefused`; writes nothing.
    """
    with _read_only(owner_conninfo) as owner:
        runtime_pinned = prove_owner_session(owner, runtime_conninfo)
        return TestingTarget(runtime_conninfo=runtime_pinned, owner_conninfo=pinned(owner_conninfo, owner))


def prove_owner_session(owner: psycopg.Connection[Any], runtime_conninfo: str) -> str:
    """Prove that the open ``owner`` session and a runtime session reach one testing database.

    ``owner`` is the session that writes next (the schema step or the reset's
    drop), so the proof cannot go stale between the check and the write.
    Returns ``runtime_conninfo`` pinned to the server it reached. Raises
    :class:`TestingDatabaseRefused`; writes nothing.
    """
    from backend.db.library_isolation import (
        PrivilegedRoleError,
        refuse_privileged_role,
        refuse_schema_owner,
        require_schema_owner,
    )

    with _read_only(runtime_conninfo) as runtime:
        try:
            owner_target = owner.execute(_TARGET_SQL).fetchone()
            runtime_target = runtime.execute(_TARGET_SQL).fetchone()
            if owner_target is None or runtime_target is None or owner_target[:2] != runtime_target[:2]:
                raise TestingDatabaseRefused(
                    "different_databases",
                    "PRKS_TESTING_OWNER_DATABASE_URL and PRKS_DATABASE_URL name different databases. "
                    "Both must name the same testing database. Nothing was changed.",
                )
            if not _same_live_database(owner, runtime):
                raise TestingDatabaseRefused(
                    "different_databases",
                    "PRKS_TESTING_OWNER_DATABASE_URL and PRKS_DATABASE_URL reach two databases with "
                    "the same identity, such as a database and its copy. Both must name the same "
                    "running testing database. Nothing was changed.",
                )
            if owner_target[2] == runtime_target[2]:
                raise TestingDatabaseRefused(
                    "roles_not_separated",
                    "PRKS_TESTING_OWNER_DATABASE_URL and PRKS_DATABASE_URL connect as the same role. "
                    "The owner URL names the database owner; the database URL names a runtime role.",
                )
            prove_testing_connection(owner)
            refuse_privileged_role(owner)
            require_schema_owner(owner)
            refuse_privileged_role(runtime)
            refuse_schema_owner(runtime)
        except PrivilegedRoleError as exc:
            raise TestingDatabaseRefused("roles_not_separated", f"{exc} Nothing was changed.") from None
        except psycopg.Error as exc:
            raise TestingDatabaseRefused(
                "database_unavailable", "Could not check that the database is a testing database.",
                sqlstate=exc.sqlstate,
            ) from None
        return pinned(runtime_conninfo, runtime)


def pinned(conninfo: str, conn: psycopg.Connection[Any]) -> str:
    """``conninfo`` reduced to the one host, address and port that ``conn`` reached."""
    params = conninfo_to_dict(conninfo)
    params.pop("hostaddr", None)
    params.pop("load_balance_hosts", None)
    params["host"] = conn.info.host
    params["port"] = str(conn.info.port)
    if conn.info.hostaddr:
        params["hostaddr"] = conn.info.hostaddr
    return make_conninfo("", **params)


def _same_live_database(owner: psycopg.Connection[Any], runtime: psycopg.Connection[Any]) -> bool:
    """Whether both sessions reach one running database.

    A physical copy keeps the system identifier and the database oid, but
    advisory locks belong to one running database: a lock the owner session
    holds stops the runtime session only when they share it. The lock is a
    session lock because the owner session may run in autocommit.
    """
    key = secrets.randbits(63)
    owner.execute("SELECT pg_catalog.pg_advisory_lock(%s)", (key,))
    try:
        row = runtime.execute("SELECT pg_catalog.pg_try_advisory_xact_lock(%s)", (key,)).fetchone()
    finally:
        owner.execute("SELECT pg_catalog.pg_advisory_unlock(%s)", (key,))
    return row is not None and row[0] is False


class _read_only:
    """One read-only connection for a proof, rolled back and closed on exit."""

    def __init__(self, conninfo: str) -> None:
        self.conninfo = conninfo
        self.conn: psycopg.Connection[Any] | None = None

    def __enter__(self) -> psycopg.Connection[Any]:
        try:
            self.conn = tls_check.connect(self.conninfo, application_name=_APPLICATION_NAME)
        except psycopg.Error as exc:
            raise TestingDatabaseRefused(
                "database_unavailable",
                "Cannot connect to the database. For --testing, start the local database with "
                "scripts/dev-postgres, or set PRKS_DATABASE_URL to a database marked for testing.",
                sqlstate=exc.sqlstate,
            ) from None
        self.conn.read_only = True
        return self.conn

    def __exit__(self, *exc: object) -> None:
        if self.conn is not None:
            try:
                self.conn.rollback()
            except psycopg.Error:
                pass
            self.conn.close()


def prove_testing_connection(conn: psycopg.Connection[Any]) -> None:
    """:func:`prove_testing_database` on an open connection, inside the caller's transaction.

    Reads only. A caller about to write (``backend.runtime.testing_reset``) runs it in
    the same transaction as the write, so the proof cannot go stale between
    the check and the change. ``psycopg.Error`` is left to the caller.
    """
    row = conn.execute(
        "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()"
    ).fetchone()
    if not is_testing_mark(row[0] if row else None):
        raise TestingDatabaseRefused(
            "not_a_testing_database",
            "--testing only uses a database marked for testing, and this one is not. "
            "Start the local testing database with scripts/dev-postgres, or, for a database "
            "you created only for testing, run "
            f"COMMENT ON DATABASE <name> IS '{TESTING_MARK}'. "
            "Never mark a database that holds a real Library.",
        )
    has_instance = conn.execute("SELECT to_regclass('prks.instance') IS NOT NULL").fetchone()
    if has_instance and has_instance[0]:
        row = conn.execute(
            "SELECT count(*) FILTER (WHERE NOT testing) FROM prks.instance"
        ).fetchone()
        if row and row[0]:
            raise TestingDatabaseRefused(
                "testing_mismatch",
                "The database is marked for testing but holds a non-testing PRKS instance; "
                "--testing never serves it. Use another database.",
            )
