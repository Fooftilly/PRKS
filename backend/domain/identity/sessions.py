"""Browser sessions (``docs/postgresql-architecture.md`` §6.2, §9.3; L-ID-1 #626).

A session is a row of ``prks.sessions`` for one user in one Library. The
session cookie holds a 256-bit token; the row holds only its SHA-256. A
session ends after an idle period (``PRKS_SESSION_IDLE_DAYS``, 7 by
default) and at the latest a maximum lifetime after its creation
(``PRKS_SESSION_MAX_DAYS``, 30 by default). Every use that is at least
:data:`RENEW_AFTER` after the last renewal moves ``expires_at`` to now plus
the idle period, never past the maximum. Lookup checks the maximum against
``created_at`` too, so a lower ``PRKS_SESSION_MAX_DAYS`` also ends older
sessions. Sign-out revokes the row; an expired or revoked session,
one whose user is disabled, and one whose membership is gone (the foreign
key deletes it) are refused.

What a session may do is decided per operation by
:mod:`~backend.domain.identity.authorization` (``authorize()`` reads the
membership row inside the operation's transaction) and, for Library
mutations, the epoch check of :mod:`~backend.domain.identity.library_scope`;
this module only answers who holds the cookie.
"""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Optional

from backend.db.database import Database, Transaction
from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.domain.identity.secret_tokens import SessionToken

IDLE_ENV = "PRKS_SESSION_IDLE_DAYS"
MAX_ENV = "PRKS_SESSION_MAX_DAYS"
# NIST SP 800-63B-4 AAL1: reauthenticate at least every 30 days.
LONGEST_DAYS = 30

# A session used again within this much of its last renewal is not written:
# sliding expiry costs at most one write per session per minute.
RENEW_AFTER = timedelta(seconds=60)


class SessionConfigError(ValueError):
    """A session lifetime setting is not usable; the process does not start."""


@dataclass(frozen=True)
class SessionLifetime:
    idle: timedelta
    maximum: timedelta

    def __post_init__(self) -> None:
        if not timedelta(0) < self.idle <= self.maximum:
            raise SessionConfigError(f"{IDLE_ENV} must not be longer than {MAX_ENV}.")


DEFAULT_LIFETIME = SessionLifetime(idle=timedelta(days=7), maximum=timedelta(days=30))


def _days(environ: Mapping[str, str], name: str, default: timedelta) -> timedelta:
    text = (environ.get(name) or "").strip()
    if not text:
        return default
    try:
        days = int(text, 10)
    except ValueError:
        raise SessionConfigError(f"{name} must be a whole number of days.") from None
    if not 1 <= days <= LONGEST_DAYS:
        raise SessionConfigError(f"{name} must be from 1 to {LONGEST_DAYS}.")
    return timedelta(days=days)


def lifetime_from_env(environ: Mapping[str, str]) -> SessionLifetime:
    return SessionLifetime(
        idle=_days(environ, IDLE_ENV, DEFAULT_LIFETIME.idle),
        maximum=_days(environ, MAX_ENV, DEFAULT_LIFETIME.maximum),
    )


@dataclass(frozen=True)
class NewSession:
    """A session just created; ``token`` goes into the cookie once."""

    session_id: uuid.UUID
    token: SessionToken
    user_id: str
    library_id: str
    expires_at: datetime


@dataclass(frozen=True)
class ValidSession:
    session_id: uuid.UUID
    user_id: str
    library_id: str
    expires_at: datetime


def create_session(
    tx: Transaction,
    *,
    user_id: str,
    library_id: str,
    lifetime: SessionLifetime = DEFAULT_LIFETIME,
) -> NewSession:
    """Insert a session for an existing membership, inside the caller's transaction."""
    token = SessionToken.new()
    with enter_instance_scope(tx, InstanceScope.SESSION):
        row = tx.execute(
            "INSERT INTO prks.sessions (token_sha256, user_id, library_id, expires_at) "
            "VALUES (%s, %s, %s, now() + make_interval(secs => %s)) RETURNING id, expires_at",
            (token.digest, user_id, library_id, lifetime.idle.total_seconds()),
        ).fetchone()
    if row is None:  # pragma: no cover - INSERT … RETURNING always returns the row
        raise RuntimeError("session insert returned no row")
    return NewSession(row["id"], token, user_id, library_id, row["expires_at"])


# Expiry is compared with ``clock_timestamp()`` (the time of the check), not
# the transaction-start ``now()``: see ``authorization`` for why it matters
# after a lock wait.
_LOOKUP_SQL = """
SELECT s.id, s.user_id, s.library_id,
       least(s.expires_at, s.created_at + make_interval(secs => %(maximum)s)) AS expires_at,
       s.last_used_at <= clock_timestamp() - %(renew_after)s
         OR s.expires_at > s.created_at + make_interval(secs => %(maximum)s) AS renew
  FROM prks.sessions s
  JOIN prks.users u ON u.id = s.user_id
 WHERE s.token_sha256 = %(digest)s
   AND s.revoked_at IS NULL
   AND s.expires_at > clock_timestamp()
   AND s.created_at + make_interval(secs => %(maximum)s) > clock_timestamp()
   AND u.disabled_at IS NULL
"""

# Renewal also stores a lowered maximum: authorization checks only the stored expiry.
# Renewal locks the row first and only then re-checks it, so a session that
# expired or was revoked while the renewal waited for the lock is never
# extended (a row that was only locked, not changed, is not re-read by an
# UPDATE that waited for it).
_LOCK_FOR_RENEWAL_SQL = """
SELECT least(expires_at, created_at + make_interval(secs => %(maximum)s)) AS expires_at
  FROM prks.sessions
 WHERE id = %(id)s AND revoked_at IS NULL
   FOR NO KEY UPDATE
"""

_RENEW_SQL = """
UPDATE prks.sessions
   SET last_used_at = clock_timestamp(),
       expires_at = least(
         clock_timestamp() + make_interval(secs => %(idle)s),
         created_at + make_interval(secs => %(maximum)s)
       )
 WHERE id = %(id)s
RETURNING expires_at
"""


def resolve_session(
    db: Database,
    cookie: object,
    *,
    lifetime: SessionLifetime = DEFAULT_LIFETIME,
    library_id: Optional[str] = None,
) -> Optional[ValidSession]:
    """The live session a cookie value names, renewed if due; ``None`` otherwise.

    A malformed, unknown, expired or revoked token, and the token of a
    disabled user, all return ``None``: the caller answers 401 the same way.
    With ``library_id``, a session for any other Library is ``None`` too, and
    is not renewed.
    """
    token = SessionToken.parse(cookie)
    if token is None:
        return None

    def run(tx: Transaction) -> Optional[ValidSession]:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            return _resolve(tx)

    def _resolve(tx: Transaction) -> Optional[ValidSession]:
        row = tx.execute(
            _LOOKUP_SQL,
            {"digest": token.digest, "renew_after": RENEW_AFTER, "maximum": lifetime.maximum.total_seconds()},
        ).fetchone()
        if row is None or (library_id is not None and row["library_id"] != library_id):
            return None
        expires_at = row["expires_at"]
        if row["renew"]:
            locked = tx.execute(
                _LOCK_FOR_RENEWAL_SQL, {"id": row["id"], "maximum": lifetime.maximum.total_seconds()}
            ).fetchone()
            # A separate statement, so the clock is read after the lock wait.
            live = locked is not None and tx.execute(
                "SELECT %s > clock_timestamp() AS live", (locked["expires_at"],)
            ).fetchone()
            if not live or not live["live"]:  # revoked or expired since the lookup
                return None
            renewed = tx.execute(
                _RENEW_SQL,
                {"idle": lifetime.idle.total_seconds(), "maximum": lifetime.maximum.total_seconds(), "id": row["id"]},
            ).fetchone()
            if renewed is None:  # pragma: no cover - the row is locked by this transaction
                return None
            expires_at = renewed["expires_at"]
        return ValidSession(row["id"], row["user_id"], row["library_id"], expires_at)

    return db.command(run)


def revoke_session(db: Database, cookie: object) -> bool:
    """Sign out: revoke the session a cookie value names. True if a live one was revoked."""
    token = SessionToken.parse(cookie)
    if token is None:
        return False
    def run(tx: Transaction) -> Any:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            return tx.execute(
                "UPDATE prks.sessions SET revoked_at = now() "
                "WHERE token_sha256 = %s AND revoked_at IS NULL RETURNING id",
                (token.digest,),
            ).fetchone()

    return db.command(run) is not None


def revoke_user_sessions(tx: Transaction, user_id: str) -> int:
    """Revoke every live session of ``user_id`` (a password change, a disabled account)."""
    with enter_instance_scope(tx, InstanceScope.SESSION):
        cursor = tx.execute(
            "UPDATE prks.sessions SET revoked_at = now() WHERE user_id = %s AND revoked_at IS NULL",
            (user_id,),
        )
    return cursor.rowcount


@dataclass(frozen=True)
class SessionInfo:
    """A live session as its user sees it in Settings > Account."""

    session_id: uuid.UUID
    created_at: datetime
    last_used_at: datetime
    expires_at: datetime


_USER_SESSIONS_SQL = """
SELECT id, created_at, last_used_at,
       least(expires_at, created_at + make_interval(secs => %(maximum)s)) AS expires_at
  FROM prks.sessions
 WHERE user_id = %(user_id)s
   AND revoked_at IS NULL
   AND expires_at > clock_timestamp()
   AND created_at + make_interval(secs => %(maximum)s) > clock_timestamp()
 ORDER BY last_used_at DESC, id
"""


def list_user_sessions(
    db: Database, user_id: str, *, lifetime: SessionLifetime = DEFAULT_LIFETIME
) -> list[SessionInfo]:
    """The live sessions of ``user_id``, in every Library, most recently used first."""

    def run(tx: Transaction) -> list[SessionInfo]:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            rows = tx.execute(
                _USER_SESSIONS_SQL, {"user_id": user_id, "maximum": lifetime.maximum.total_seconds()}
            ).fetchall()
        return [SessionInfo(r["id"], r["created_at"], r["last_used_at"], r["expires_at"]) for r in rows]

    return db.query(run)


def end_sessions(db: Database, login_name: Optional[str]) -> Optional[int]:
    """Revoke the live sessions of one account, or of all with ``None`` (``prks admin end-sessions``).

    Returns ``None`` when no account has that login, otherwise the number of
    sessions it ended.
    """

    def run(tx: Transaction) -> Optional[int]:
        if login_name is None:
            with enter_instance_scope(tx, InstanceScope.SESSION):
                return tx.execute(
                    "UPDATE prks.sessions SET revoked_at = now() WHERE revoked_at IS NULL"
                ).rowcount
        user = tx.execute(
            "SELECT id FROM prks.users WHERE login_key = prks.identity_key(%s)", (login_name,)
        ).fetchone()
        return None if user is None else revoke_user_sessions(tx, user["id"])

    return db.command(run)


def prune_sessions(tx: Transaction) -> int:
    """Delete expired and revoked sessions (the ``sessions.prune`` job)."""
    with enter_instance_scope(tx, InstanceScope.SESSION):
        cursor = tx.execute(
            "DELETE FROM prks.sessions WHERE expires_at <= now() OR revoked_at IS NOT NULL"
        )
    return cursor.rowcount
