"""Library isolation by row-level security (#1601; ``docs/postgresql-architecture.md`` §9.4).

Every table with a ``library_id`` column has the ``library_isolation``
policy (``backend/db/schema/800_library_isolation.sql``) with ``FORCE ROW
LEVEL SECURITY``. A statement sees and writes only the rows of the Library
its transaction entered (``prks.library_id``, set by
``backend.domain.identity.library_scope``), or every row in **instance
scope**. With neither, it reads nothing and every write is refused.

:func:`enter_instance_scope` is the one way into instance scope: it sets the
transaction-local ``prks.scope`` to ``instance`` for a named
:class:`InstanceScope` reason. ``tests/pg/test_library_isolation.py`` lists
the modules allowed to call it and the reasons each may give, and
``scripts/check_invariants.py`` refuses ``prks.scope`` anywhere else.

PostgreSQL never applies row-level security to a superuser or a role with
``BYPASSRLS``, so :func:`refuse_privileged_role` refuses such a role, and a
session that already carries either setting, before PRKS uses a database.

The owner of a table can turn its row-level security off, so only the
schema runner connects as the owner (:func:`require_schema_owner`). Web,
worker and the admin commands connect as a member of :data:`RUNTIME_GROUP`,
which owns nothing and creates no schema (:func:`refuse_schema_owner`).
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from enum import Enum
from typing import Any, NamedTuple

import psycopg

from backend.db.database import Transaction


class InstanceScope(Enum):
    """Why a transaction reads or writes across Libraries, or before it knows its Library."""

    SESSION = "session"  # resolve, create, renew or end a sign-in session
    IDENTITY_ADMIN = "identity_admin"  # bootstrap, setup and the host admin commands
    MEMBERSHIP = "membership"  # an owner's account and membership change: the account's rows in every Library
    JOB_QUEUE = "job_queue"  # claim, lease, finish, reap and prune jobs of every Library
    OBJECT_LIFECYCLE = "object_lifecycle"  # object references and cleanup claims of every Library
    RETIRED_IDS = "retired_ids"  # a Work id merged away in any Library is never created again
    SYNC_OP_IDS = "sync_op_ids"  # an op_id another Library used answers OP_ID_REUSE
    DICTIONARIES = "dictionaries"  # whether another Library still uses a dictionary
    BACKUP = "backup"  # backup runs of every Library (archive pruning)
    RESTORE = "restore"  # staging, the R4 replace and restore recovery


_ENTER_SQL = (
    "SELECT COALESCE(current_setting('prks.scope', true), '') AS before, "
    "set_config('prks.scope', 'instance', true)"
)
_LEAVE_SQL = "SELECT set_config('prks.scope', %s, true)"
_LIBRARY_SQL = "SELECT set_config('prks.library_id', %s, true)"


RUNTIME_GROUP = "prks_runtime"


class PrivilegedRoleError(Exception):
    """The database role would bypass row-level security, or the session already carries a scope."""


@contextmanager
def enter_instance_scope(
    tx: Transaction | psycopg.Connection[Any], reason: InstanceScope
) -> Iterator[None]:
    """Run the block in instance scope, inside the current transaction.

    ``tx`` is a :class:`Transaction` or a connection inside an explicit
    transaction; outside one the setting would last a single statement. The
    scope ends with the block, so a Library command that enqueues an
    instance job stays in its Library afterwards.
    """
    if not isinstance(reason, InstanceScope):
        raise TypeError("enter_instance_scope needs an InstanceScope reason")
    _require_transaction(tx)
    row = tx.execute(_ENTER_SQL).fetchone()
    before = "" if row is None else (row["before"] if isinstance(row, dict) else row[0])
    try:
        yield
    finally:
        # A failed transaction can only roll back, and the setting with it.
        if _status(tx) == psycopg.pq.TransactionStatus.INTRANS:
            tx.execute(_LEAVE_SQL, (before,))


def enter_library(tx: Transaction | psycopg.Connection[Any], library_id: str) -> None:
    """Bind the rest of the current transaction to ``library_id`` (``prks.library_id``)."""
    _require_transaction(tx)
    tx.execute(_LIBRARY_SQL, (library_id,))


def _status(tx: Transaction | psycopg.Connection[Any]) -> psycopg.pq.TransactionStatus:
    return tx.transaction_status if isinstance(tx, Transaction) else tx.info.transaction_status


def _require_transaction(tx: Transaction | psycopg.Connection[Any]) -> None:
    if _status(tx) != psycopg.pq.TransactionStatus.INTRANS:
        raise RuntimeError("a Library or instance scope is entered inside an open transaction")


# The login holds the privileges of each role it inherits, can SET ROLE to
# each role it may select, and can grant itself any role it administers
# (ADMIN option), so every check covers all three. A membership with none of
# them conveys nothing.
_REACHABLE = (
    "SELECT r.oid FROM pg_catalog.pg_roles r "
    "WHERE pg_catalog.pg_has_role(session_user, r.oid, 'USAGE') "
    "OR pg_catalog.pg_has_role(session_user, r.oid, 'SET') "
    "OR pg_catalog.pg_has_role(session_user, r.oid, 'MEMBER WITH ADMIN OPTION')"
)

_ROLE_SQL = (
    "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.oid IN (" + _REACHABLE + ") "
    "AND (r.rolsuper OR r.rolbypassrls)) AS privileged, "
    "session_user <> current_user AS switched, "
    "COALESCE(current_setting('prks.scope', true), '') <> '' "
    "OR COALESCE(current_setting('prks.library_id', true), '') <> '' AS scoped"
)


def refuse_privileged_role(conn: psycopg.Connection[Any]) -> None:
    """Raise :class:`PrivilegedRoleError` unless row-level security binds this session.

    Run outside a transaction, where a session-level ``prks.scope`` or
    ``prks.library_id`` (from the URL, the role or the database) shows.
    """
    row = conn.execute(_ROLE_SQL).fetchone()
    if row is None:
        raise PrivilegedRoleError("PRKS cannot read its database role.")
    privileged, switched, scoped = (
        (row["privileged"], row["switched"], row["scoped"]) if isinstance(row, dict) else row
    )
    if privileged:
        raise PrivilegedRoleError(
            "The database login is, or can switch to, a superuser or a role with BYPASSRLS, which "
            "skips Library isolation. Connect as a login that is a member of neither."
        )
    if switched:
        raise PrivilegedRoleError(
            "The database session runs as another role than its login. Remove the role setting "
            "from the connection string, the login and the database."
        )
    if scoped:
        raise PrivilegedRoleError(
            "The database session already sets prks.scope or prks.library_id. Remove the "
            "setting from the connection string, the role and the database."
        )


_OWNERSHIP_SQL = """
WITH reachable AS (""" + _REACHABLE + """)
SELECT pg_catalog.pg_has_role(current_user, d.datdba, 'MEMBER') AS active_owner,
       d.datdba IN (SELECT oid FROM reachable) AS database_owner,
       EXISTS (SELECT 1 FROM reachable r
                WHERE pg_catalog.has_database_privilege(r.oid, d.oid, 'CREATE')) AS creates_schemas,
       EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n
                WHERE n.nspname IN ('prks', 'derived', 'ext')
                  AND (n.nspowner IN (SELECT oid FROM reachable)
                       OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c
                                   WHERE c.relnamespace = n.oid AND c.relowner IN (SELECT oid FROM reachable))
                       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                                   WHERE p.pronamespace = n.oid AND p.proowner IN (SELECT oid FROM reachable))))
         AS schema_owner,
       EXISTS (SELECT 1 FROM pg_catalog.pg_roles g
                WHERE g.rolname = %(group)s
                  AND pg_catalog.pg_has_role(current_user, g.oid, 'USAGE')) AS runtime_member,
       EXISTS (SELECT 1 FROM reachable r, pg_catalog.pg_namespace n
                WHERE n.nspname IN ('prks', 'derived', 'ext')
                  AND pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')) AS creates_objects,
       EXISTS (SELECT 1 FROM reachable r, pg_catalog.pg_class c
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'prks' AND c.relname = 'schema_migrations'
                  AND (pg_catalog.has_table_privilege(r.oid, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')
                       OR pg_catalog.has_any_column_privilege(r.oid, c.oid, 'INSERT, UPDATE')))
         AS writes_ledger,
       EXISTS (SELECT 1 FROM reachable r, pg_catalog.pg_class c
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname IN ('prks', 'derived', 'ext') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                  AND (pg_catalog.has_table_privilege(r.oid, c.oid, 'TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
                       OR pg_catalog.has_any_column_privilege(r.oid, c.oid, 'REFERENCES')))
         AS beyond_dml
  FROM pg_catalog.pg_database d
 WHERE d.datname = pg_catalog.current_database()
"""


class _Role(NamedTuple):
    active_owner: bool
    database_owner: bool
    creates_schemas: bool
    schema_owner: bool
    runtime_member: bool
    creates_objects: bool
    writes_ledger: bool
    beyond_dml: bool


def _role(conn: psycopg.Connection[Any]) -> _Role:
    row = conn.execute(_OWNERSHIP_SQL, {"group": RUNTIME_GROUP}).fetchone()
    if row is None:
        raise PrivilegedRoleError("PRKS cannot read its database role.")
    values = tuple(row.values()) if isinstance(row, dict) else tuple(row)
    return _Role(*(bool(v) for v in values))


def refuse_schema_owner(conn: psycopg.Connection[Any]) -> None:
    """Raise :class:`PrivilegedRoleError` unless this is a runtime role.

    A runtime role is a member of :data:`RUNTIME_GROUP`. No role its login
    inherits or can select with ``SET ROLE`` owns the database or any PRKS
    schema object or can create schemas. Grants beside ownership count too,
    from any source: no such role can create objects in a PRKS schema, write
    the migration ledger (a column grant counts), or hold more than DML on a
    PRKS table. Restore staging schemas are not PRKS schemas.
    """
    role = _role(conn)
    if role.database_owner or role.schema_owner or role.creates_schemas:
        raise PrivilegedRoleError(
            "The database login owns, or can switch to a role that owns, the database or the PRKS "
            "schema, or can create schemas, so it could turn off Library isolation. Web, worker "
            f"and admin commands connect as a member of {RUNTIME_GROUP}; only migrate connects "
            "as the owner."
        )
    if not role.runtime_member:
        raise PrivilegedRoleError(f"The database role is not a member of {RUNTIME_GROUP}.")
    if role.creates_objects or role.writes_ledger or role.beyond_dml:
        raise PrivilegedRoleError(
            "The database login, or a role it can switch to, holds more than data access: CREATE "
            "on a PRKS schema, a write on prks.schema_migrations, or TRUNCATE, REFERENCES, "
            "TRIGGER or MAINTAIN on a PRKS table. Revoke the extra grants."
        )


def require_schema_owner(conn: psycopg.Connection[Any]) -> None:
    """Raise :class:`PrivilegedRoleError` unless this role owns the database and the group exists."""
    if not _role(conn).active_owner:
        raise PrivilegedRoleError(
            "migrate connects as the owner of the database. Web, worker and admin commands "
            f"connect as a member of {RUNTIME_GROUP}."
        )
    row = conn.execute("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = %s", (RUNTIME_GROUP,)).fetchone()
    if row is None:
        raise PrivilegedRoleError(
            f"The role {RUNTIME_GROUP} does not exist. Create it (NOLOGIN) before migrate."
        )
