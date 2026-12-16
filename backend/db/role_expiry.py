"""The password expiry (``VALID UNTIL``) of the role a PRKS session signed in as.

PostgreSQL refuses a login once the role's ``VALID UNTIL`` time has passed,
and tells the client only that the password failed. So PRKS reads the time
while it still can sign in, and reports it (``backend.runtime.credential_expiry``).
``pg_roles`` shows ``rolvaliduntil`` to every role.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Optional

import psycopg
from psycopg.conninfo import conninfo_attempts, conninfo_to_dict

if TYPE_CHECKING:
    from backend.db.database import Transaction

# PostgreSQL gives an expired role the same answer as a wrong password, and
# libpq also reports a password as used when the server closes the session
# afterwards for another reason (a connection limit). So these texts name
# expiry as one possible cause and never as the cause.
LOGIN_REFUSED = (
    "PostgreSQL closed the connection after it got the password. The password may be wrong, "
    "the role's VALID UNTIL time may have passed, the role may not be allowed to use this "
    "database, or the server may have no free connection for it. If the role expired, rotate "
    "its password with a new VALID UNTIL time (\"Rotating secrets\" in the configuration guide)."
)
# psycopg keeps only the last attempt's libpq state when it tries several
# addresses, so a failure there cannot tell which server refused the password.
NO_ADDRESS_ACCEPTED = (
    "No database address in the connection string accepted the connection. A server may have "
    "refused the password: it may be wrong, or the role's VALID UNTIL time may have passed. A "
    "server may also be unreachable, refuse the role this database, or have no free connection. "
    "If the role expired, rotate its password with a new VALID UNTIL time (\"Rotating secrets\" "
    "in the configuration guide)."
)
LOGIN_HINTS = frozenset((LOGIN_REFUSED, NO_ADDRESS_ACCEPTED))

# PostgreSQL computes both values: a finite deadline can lie beyond Python's
# datetime range (year 10000 in a positive-offset session time zone).
_SQL = (
    "SELECT r.rolname AS role, "
    "CASE WHEN pg_catalog.isfinite(r.rolvaliduntil) "
    "THEN pg_catalog.to_char(r.rolvaliduntil AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC' "
    "WHEN r.rolvaliduntil = '-infinity' THEN '-infinity' END AS valid_until, "
    "CASE WHEN r.rolvaliduntil <> 'infinity' "
    "THEN EXTRACT(EPOCH FROM r.rolvaliduntil - pg_catalog.now())::float8 END AS seconds_left "
    "FROM pg_catalog.pg_roles r WHERE r.rolname = session_user"
)


@dataclass(frozen=True)
class RoleExpiry:
    role: str
    # The deadline as UTC text; None: no VALID UNTIL, or 'infinity'.
    valid_until: Optional[str]
    # By the server's clock, which decides the expiry; None with valid_until.
    seconds_left: Optional[float]


def read_role_expiry(conn: Transaction | psycopg.Connection[Any]) -> RoleExpiry:
    """The expiry of ``session_user``; raises ``psycopg.Error`` when it cannot be read."""
    row = conn.execute(_SQL).fetchone()
    if row is None:
        raise psycopg.DataError("the session's role is not in pg_roles")
    if isinstance(row, dict):
        role, valid_until, seconds_left = row["role"], row["valid_until"], row["seconds_left"]
    else:
        role, valid_until, seconds_left = row
    if valid_until is None or seconds_left is None:
        return RoleExpiry(role=str(role), valid_until=None, seconds_left=None)
    return RoleExpiry(role=str(role), valid_until=str(valid_until), seconds_left=float(seconds_left))


def _attempts(conninfo: str) -> int:
    """How many connection attempts psycopg makes for ``conninfo``: one per host and address."""
    try:
        params = conninfo_to_dict(conninfo)
    except psycopg.Error:
        return 1
    try:
        return len(conninfo_attempts(params))
    except psycopg.Error:
        # No host name resolved: count the hosts the string names.
        return max(1, len(str(params.get("host") or params.get("hostaddr") or "").split(",")))


def refusal(exc: psycopg.OperationalError, conninfo: str) -> Optional[str]:
    """The text for a failed connection that may be a refused login; None when it is not one."""
    if _attempts(conninfo) > 1:
        return NO_ADDRESS_ACCEPTED
    pgconn = getattr(exc, "pgconn", None)
    return LOGIN_REFUSED if pgconn is not None and pgconn.used_password else None


def login_refusal(conninfo: str, *, timeout: int = 5) -> Optional[str]:
    """Connect once more, after a pool got no connection: :func:`refusal` of that attempt."""
    try:
        psycopg.connect(conninfo, connect_timeout=timeout).close()
    except psycopg.OperationalError as exc:
        return refusal(exc, conninfo)
    except psycopg.Error:
        return None
    return None
