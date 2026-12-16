"""The password expiry (``VALID UNTIL``) of the role a PRKS session signed in as.

PostgreSQL refuses a login once the role's ``VALID UNTIL`` time has passed,
and tells the client only that the password failed. So PRKS reads the time
while it still can sign in, and reports it (``backend.runtime.credential_expiry``).
``pg_roles`` shows ``rolvaliduntil`` to every role.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Any, Optional

import psycopg

if TYPE_CHECKING:
    from backend.db.database import Transaction

# PostgreSQL gives an expired role the same answer as a wrong password.
LOGIN_REFUSED = (
    "PostgreSQL refused the login after it got the password: the password is wrong, the "
    "role's VALID UNTIL time has passed, or the role may not use this database. "
    "Rotate the password with a new VALID UNTIL time (\"Rotating secrets\" in the "
    "configuration guide)."
)

_SQL = (
    "SELECT r.rolname, NULLIF(r.rolvaliduntil, 'infinity'), pg_catalog.now() "
    "FROM pg_catalog.pg_roles r WHERE r.rolname = session_user"
)


@dataclass(frozen=True)
class RoleExpiry:
    role: str
    # None: no VALID UNTIL, or 'infinity'.
    valid_until: Optional[datetime]
    # The server's clock, which decides the expiry.
    now: datetime

    @property
    def seconds_left(self) -> Optional[float]:
        if self.valid_until is None:
            return None
        return (self.valid_until - self.now).total_seconds()


def read_role_expiry(conn: Transaction | psycopg.Connection[Any]) -> RoleExpiry:
    """The expiry of ``session_user``; raises ``psycopg.Error`` when it cannot be read."""
    row = conn.execute(_SQL).fetchone()
    if row is None:
        raise psycopg.DataError("the session's role is not in pg_roles")
    values = tuple(row.values()) if isinstance(row, dict) else tuple(row)
    role, valid_until, now = values
    return RoleExpiry(role=str(role), valid_until=valid_until, now=now)


def refused_after_password(exc: psycopg.OperationalError) -> bool:
    """True when the server refused a connection after libpq sent it the password."""
    pgconn = getattr(exc, "pgconn", None)
    return bool(pgconn is not None and pgconn.used_password)


def login_refused(conninfo: str, *, timeout: int = 5) -> bool:
    """One connection attempt: True when the server refused it after the password."""
    try:
        psycopg.connect(conninfo, connect_timeout=timeout).close()
    except psycopg.OperationalError as exc:
        return refused_after_password(exc)
    except psycopg.Error:
        return False
    return False
