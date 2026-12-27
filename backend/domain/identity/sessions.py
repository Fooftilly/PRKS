"""Browser sessions (``docs/postgresql-architecture.md`` §6.2, §9.3; L-ID-1 #626).

A session is a row of ``prks.sessions`` for one user in one Library. The
session cookie holds a 256-bit token; the row holds only its SHA-256. A
session ends after an idle period (``PRKS_SESSION_IDLE_MINUTES``, 60 by
default) and at the latest a maximum lifetime after its creation
(``PRKS_SESSION_MAX_HOURS``, 24 by default). Every use that is at least
:attr:`SessionLifetime.renew_after` after the last renewal moves ``expires_at`` to now plus
the idle period, never past the maximum. Lookup checks the maximum against
``created_at`` too, so a lower ``PRKS_SESSION_MAX_HOURS`` also ends older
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
from typing import Any, LiteralString, Optional

from backend.db.database import Database, Transaction
from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.domain.identity.secret_tokens import SessionToken
from backend.domain.identity.session_device import UNKNOWN_DEVICE, SessionDevice

IDLE_ENV = "PRKS_SESSION_IDLE_MINUTES"
MAX_ENV = "PRKS_SESSION_MAX_HOURS"
# NIST SP 800-63B-4 AAL2: at most 1 hour idle, reauthenticate at least every 24 hours.
LONGEST_IDLE_MINUTES = 60
LONGEST_MAX_HOURS = 24

# A session used again within this much of its last renewal is not written:
# sliding expiry costs at most one write per session per minute.
RENEW_AFTER = timedelta(seconds=60)

# How long a proof of a passkey or recovery code admits the routes that need a step-up.
STEP_UP_WINDOW = timedelta(minutes=5)


class SessionConfigError(ValueError):
    """A session lifetime setting is not usable; the process does not start."""


@dataclass(frozen=True)
class SessionLifetime:
    idle: timedelta
    maximum: timedelta

    def __post_init__(self) -> None:
        if not timedelta(0) < self.idle <= self.maximum:
            raise SessionConfigError(f"{IDLE_ENV} must not be longer than {MAX_ENV}.")

    @property
    def renew_after(self) -> timedelta:
        """Well inside the idle period, so a session in use is renewed before it ends."""
        return min(RENEW_AFTER, self.idle / 2)


DEFAULT_LIFETIME = SessionLifetime(idle=timedelta(minutes=LONGEST_IDLE_MINUTES),
                                   maximum=timedelta(hours=LONGEST_MAX_HOURS))


def _setting(environ: Mapping[str, str], name: str, unit: str, longest: int) -> timedelta:
    text = (environ.get(name) or "").strip()
    if not text:
        return timedelta(**{unit: longest})
    try:
        count = int(text, 10)
    except ValueError:
        raise SessionConfigError(f"{name} must be a whole number of {unit}.") from None
    if not 1 <= count <= longest:
        raise SessionConfigError(f"{name} must be from 1 to {longest}.")
    return timedelta(**{unit: count})


def lifetime_from_env(environ: Mapping[str, str]) -> SessionLifetime:
    return SessionLifetime(
        idle=_setting(environ, IDLE_ENV, "minutes", LONGEST_IDLE_MINUTES),
        maximum=_setting(environ, MAX_ENV, "hours", LONGEST_MAX_HOURS),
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
class RevokedSession:
    user_id: str
    library_id: str
    live: bool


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
    stepped_up: bool = False,
    device: SessionDevice = UNKNOWN_DEVICE,
) -> NewSession:
    """Insert a session for an existing membership, inside the caller's transaction.

    ``stepped_up`` when the caller just checked a passkey or recovery code.
    """
    token = SessionToken.new()
    with enter_instance_scope(tx, InstanceScope.SESSION):
        row = tx.execute(
            "INSERT INTO prks.sessions (token_sha256, user_id, library_id, expires_at, stepped_up_at,"
            " browser, system, trusted, device_name, device_sha256) "
            "VALUES (%s, %s, %s, now() + make_interval(secs => %s), CASE WHEN %s THEN clock_timestamp() END,"
            " %s, %s, %s, %s, %s) "
            "RETURNING id, expires_at",
            (token.digest, user_id, library_id, lifetime.idle.total_seconds(), stepped_up,
             device.browser, device.system, device.trusted, device.name, device.token_digest),
        ).fetchone()
    if row is None:  # pragma: no cover - INSERT … RETURNING always returns the row
        raise RuntimeError("session insert returned no row")
    return NewSession(row["id"], token, user_id, library_id, row["expires_at"])


# The effective deadline of a session row under this process's limits. Every
# reader and writer uses it: another web process may have created or renewed
# the session under other limits, so the stored expiry alone can be later.
DEADLINE_SQL = (
    "least(expires_at, last_used_at + make_interval(secs => %(idle)s), "
    "created_at + make_interval(secs => %(maximum)s))"
)


def limit_params(lifetime: SessionLifetime) -> dict[str, float]:
    """The ``idle`` and ``maximum`` parameters of ``DEADLINE_SQL``."""
    return {"idle": lifetime.idle.total_seconds(), "maximum": lifetime.maximum.total_seconds()}


# Expiry is compared with ``clock_timestamp()`` (the time of the check), not
# the transaction-start ``now()``: see ``authorization`` for why it matters
# after a lock wait.
_LOOKUP_SQL = f"""
SELECT s.id, s.user_id, s.library_id, s.deadline AS expires_at,
       s.last_used_at <= clock_timestamp() - %(renew_after)s OR s.expires_at > s.deadline AS renew
  FROM (SELECT id, user_id, library_id, expires_at, last_used_at, {DEADLINE_SQL} AS deadline
          FROM prks.sessions
         WHERE token_sha256 = %(digest)s AND revoked_at IS NULL AND expires_at > clock_timestamp()) AS s
  JOIN prks.users u ON u.id = s.user_id
 WHERE u.disabled_at IS NULL
"""

# Renewal also stores a lowered deadline: authorization checks only the stored expiry.
# Renewal locks the row first and only then re-checks it, so a session that
# expired or was revoked while the renewal waited for the lock is never
# extended (a row that was only locked, not changed, is not re-read by an
# UPDATE that waited for it).
_LOCK_FOR_RENEWAL_SQL = f"""
SELECT {DEADLINE_SQL} AS expires_at
  FROM prks.sessions
 WHERE id = %(id)s AND revoked_at IS NULL
   FOR NO KEY UPDATE
"""

# One clock reading for both columns: a later second reading would leave the
# expiry past ``last_used_at + idle``, and the lookup would renew again at once.
_RENEW_SQL = """
UPDATE prks.sessions
   SET last_used_at = used.at,
       expires_at = least(
         used.at + make_interval(secs => %(idle)s),
         created_at + make_interval(secs => %(maximum)s)
       )
  FROM (SELECT clock_timestamp() AS at) AS used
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
            {"digest": token.digest, "renew_after": lifetime.renew_after, **limit_params(lifetime)},
        ).fetchone()
        if row is None or (library_id is not None and row["library_id"] != library_id):
            return None
        expires_at = row["expires_at"]
        if row["renew"]:
            locked = tx.execute(
                _LOCK_FOR_RENEWAL_SQL,
                {"id": row["id"], **limit_params(lifetime)},
            ).fetchone()
            # A separate statement, so the clock is read after the lock wait.
            live = locked is not None and tx.execute(
                "SELECT %s > clock_timestamp() AS live", (locked["expires_at"],)
            ).fetchone()
            if not live or not live["live"]:  # revoked, or past a configured limit
                if locked is not None:
                    # Stored, so a later, longer limit cannot bring the session back.
                    tx.execute(
                        "UPDATE prks.sessions SET expires_at = %(cap)s WHERE id = %(id)s AND expires_at > %(cap)s",
                        {"cap": locked["expires_at"], "id": row["id"]},
                    )
                return None
            renewed = tx.execute(
                _RENEW_SQL,
                {"id": row["id"], **limit_params(lifetime)},
            ).fetchone()
            if renewed is None:  # pragma: no cover - the row is locked by this transaction
                return None
            expires_at = renewed["expires_at"]
        return ValidSession(row["id"], row["user_id"], row["library_id"], expires_at)

    return db.command(run)


def apply_lifetime(db: Database, lifetime: SessionLifetime) -> int:
    """Store the configured limits in every live session's expiry; the number of sessions shortened.

    A web process runs this at start. Authorization checks only the stored
    expiry, and a later, longer setting must not revive a session that a
    shorter one ended.
    """

    def run(tx: Transaction) -> int:
        lock_unrevoked_sessions(tx, None)
        with enter_instance_scope(tx, InstanceScope.SESSION):
            return tx.execute(
                f"UPDATE prks.sessions SET expires_at = {DEADLINE_SQL}"
                f" WHERE revoked_at IS NULL AND expires_at > {DEADLINE_SQL}",
                limit_params(lifetime),
            ).rowcount

    return db.command(run)


def revoke_session(
    db: Database, cookie: object, *, lifetime: SessionLifetime = DEFAULT_LIFETIME
) -> Optional[RevokedSession]:
    """Sign out: revoke the session a cookie value names. ``None`` when no unrevoked row has it.

    A past-deadline row is revoked too, so it cannot come back under a later,
    longer limit; ``live`` tells the caller whether a usable session ended.
    """
    token = SessionToken.parse(cookie)
    if token is None:
        return None

    def run(tx: Transaction) -> Optional[RevokedSession]:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            row = tx.execute(
                "SELECT s.id, s.user_id, s.library_id, s.deadline, u.disabled_at IS NULL AS enabled"
                f" FROM (SELECT id, user_id, library_id, {DEADLINE_SQL} AS deadline FROM prks.sessions"
                "        WHERE token_sha256 = %(digest)s AND revoked_at IS NULL FOR NO KEY UPDATE) AS s"
                " JOIN prks.users u ON u.id = s.user_id",
                {"digest": token.digest, **limit_params(lifetime)},
            ).fetchone()
            if row is None:
                return None
            # A separate statement, so the clock is read after the lock wait.
            live = tx.execute("SELECT %s > clock_timestamp() AS live", (row["deadline"],)).fetchone()
            tx.execute("UPDATE prks.sessions SET revoked_at = now() WHERE id = %s", (row["id"],))
        return RevokedSession(row["user_id"], row["library_id"], bool(live and live["live"] and row["enabled"]))

    return db.command(run)


def lock_presented_session(tx: Transaction, cookie: object) -> Optional[uuid.UUID]:
    """The id of the unrevoked session a cookie value names, locked for :func:`revoke_session_id`."""
    token = SessionToken.parse(cookie)
    if token is None:
        return None
    with enter_instance_scope(tx, InstanceScope.SESSION):
        row = tx.execute(
            "SELECT id FROM prks.sessions WHERE token_sha256 = %s AND revoked_at IS NULL FOR NO KEY UPDATE",
            (token.digest,),
        ).fetchone()
    return None if row is None else row["id"]


def revoke_session_id(tx: Transaction, session_id: uuid.UUID) -> None:
    """Revoke one session, inside the caller's transaction."""
    with enter_instance_scope(tx, InstanceScope.SESSION):
        tx.execute("UPDATE prks.sessions SET revoked_at = now() WHERE id = %s AND revoked_at IS NULL", (session_id,))


def revoke_user_sessions(tx: Transaction, user_id: str) -> int:
    """Revoke every live session of ``user_id`` (a password change, a disabled account)."""
    with enter_instance_scope(tx, InstanceScope.SESSION):
        cursor = tx.execute(
            "UPDATE prks.sessions SET revoked_at = now() WHERE user_id = %s AND revoked_at IS NULL",
            (user_id,),
        )
    return cursor.rowcount


def device_of_session(tx: Transaction, session_id: uuid.UUID) -> SessionDevice:
    """The device of a session, for the session that takes its place in the same browser."""
    with enter_instance_scope(tx, InstanceScope.SESSION):
        row = tx.execute(
            "SELECT browser, system, trusted, device_name, device_sha256 FROM prks.sessions WHERE id = %s",
            (session_id,),
        ).fetchone()
    if row is None:
        return UNKNOWN_DEVICE
    digest = row["device_sha256"]
    return SessionDevice(row["browser"], row["system"], row["trusted"], row["device_name"],
                         None if digest is None else bytes(digest))


@dataclass(frozen=True)
class SessionInfo:
    """A live session as Settings lists it. ``device.name`` is only for the session's own user."""

    session_id: uuid.UUID
    created_at: datetime
    last_used_at: datetime
    expires_at: datetime
    device: SessionDevice


def session_info(row: Mapping[str, Any]) -> SessionInfo:
    return SessionInfo(row["id"], row["created_at"], row["last_used_at"], row["expires_at"],
                       SessionDevice(row["browser"], row["system"], row["trusted"], row.get("device_name")))


_USER_SESSIONS_SQL = f"""
SELECT id, created_at, last_used_at, deadline AS expires_at, browser, system, trusted, device_name
  FROM (SELECT id, created_at, last_used_at, browser, system, trusted, device_name, {DEADLINE_SQL} AS deadline
          FROM prks.sessions
         WHERE user_id = %(user_id)s AND revoked_at IS NULL) AS listed
 WHERE deadline > clock_timestamp()
 ORDER BY last_used_at DESC, id
"""


def list_user_sessions(
    db: Database, user_id: str, *, lifetime: SessionLifetime = DEFAULT_LIFETIME
) -> list[SessionInfo]:
    """The live sessions of ``user_id``, in every Library, most recently used first."""

    def run(tx: Transaction) -> list[SessionInfo]:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            rows = tx.execute(
                _USER_SESSIONS_SQL,
                {"user_id": user_id, **limit_params(lifetime)},
            ).fetchall()
        return [session_info(row) for row in rows]

    return db.query(run)


_NAME_SESSION_SQL = f"""
UPDATE prks.sessions SET device_name = %(name)s
 WHERE id = %(id)s AND user_id = %(user_id)s AND revoked_at IS NULL AND {DEADLINE_SQL} > clock_timestamp()
RETURNING id, created_at, last_used_at, {DEADLINE_SQL} AS expires_at, browser, system, trusted, device_name,
          device_sha256
"""


def name_session_device(
    db: Database, user_id: str, session_id: uuid.UUID, name: Optional[str], *,
    lifetime: SessionLifetime = DEFAULT_LIFETIME,
) -> Optional[SessionInfo]:
    """Name the device of one of the user's live sessions, or remove its name; ``None`` when there is no such session.

    The login device keeps the name, so the next sign-in from it has the name too.
    """

    def run(tx: Transaction) -> Optional[SessionInfo]:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            row = tx.execute(_NAME_SESSION_SQL, {"name": name, "id": session_id, "user_id": user_id,
                                                 **limit_params(lifetime)}).fetchone()
        if row is None:
            return None
        if row["device_sha256"] is not None:
            tx.execute("UPDATE prks.login_device_tokens SET name = %s WHERE token_sha256 = %s AND user_id = %s",
                       (name, row["device_sha256"], user_id))
        return session_info(row)

    return db.command(run)


def lock_unrevoked_sessions(tx: Transaction, user_id: Optional[str]) -> None:
    """Lock the unrevoked sessions of ``user_id``, or of every user with ``None``, in id order.

    Every writer that ends or replaces sessions takes these locks first, in
    one order, and reads the sessions again in a later statement: that
    statement sees a session that a writer it waited for inserted.
    """
    if user_id is not None:
        lock_user_sessions(tx, user_id)
        return
    with enter_instance_scope(tx, InstanceScope.SESSION):
        tx.execute("SELECT 1 FROM prks.sessions WHERE revoked_at IS NULL ORDER BY id FOR NO KEY UPDATE")


def lock_user_sessions(tx: Transaction, user_id: str) -> set[uuid.UUID]:
    """``lock_unrevoked_sessions`` for one user; the ids it locked."""
    with enter_instance_scope(tx, InstanceScope.SESSION):
        rows = tx.execute(
            "SELECT id FROM prks.sessions WHERE user_id = %s AND revoked_at IS NULL ORDER BY id FOR NO KEY UPDATE",
            (user_id,),
        )
        return {row["id"] for row in rows}


def live_user_sessions(tx: Transaction, user_id: str) -> set[uuid.UUID]:
    """The ids of the user's unrevoked sessions, read now."""
    with enter_instance_scope(tx, InstanceScope.SESSION):
        rows = tx.execute("SELECT id FROM prks.sessions WHERE user_id = %s AND revoked_at IS NULL", (user_id,))
        return {row["id"] for row in rows}


LOCK_LIBRARY_SESSIONS_SQL: LiteralString = (
    "SELECT id FROM prks.sessions WHERE user_id = %(user_id)s AND library_id = %(library_id)s"
    " AND revoked_at IS NULL ORDER BY id FOR NO KEY UPDATE"
)


LOCK_MEMBERSHIP_SQL: LiteralString = (
    "SELECT 1 FROM prks.library_memberships WHERE library_id = %(library_id)s AND user_id = %(user_id)s FOR UPDATE"
)
LIVE_LIBRARY_SESSIONS_SQL: LiteralString = (
    "SELECT id FROM prks.sessions WHERE user_id = %(user_id)s AND library_id = %(library_id)s AND revoked_at IS NULL"
)


def lock_library_sessions(tx: Transaction, user_id: str, library_id: str, *,
                          asking: Optional[uuid.UUID] = None) -> set[uuid.UUID]:
    """Lock the unrevoked sessions of ``user_id`` in ``library_id``, with the ``asking`` session, in id order.

    Returns the ids of the locked sessions of ``user_id``.

    A subset of ``lock_unrevoked_sessions`` in the same order, so the two never
    deadlock. Callers that act inside one Library use it to leave other
    Libraries' sessions unlocked. A command that authorizes after it locks
    passes its own session, so authorization never locks it out of order.
    """
    rows = tx.execute(
        "SELECT id, user_id FROM prks.sessions WHERE library_id = %s AND revoked_at IS NULL"
        " AND (user_id = %s OR id = %s) ORDER BY id FOR NO KEY UPDATE",
        (library_id, user_id, asking),
    )
    return {row["id"] for row in rows if row["user_id"] == user_id}


@dataclass(frozen=True)
class EndedSessions:
    """What ``end_sessions`` did: the account (``None`` for all) and the live sessions it ended."""

    user_id: Optional[str]
    count: int


def end_sessions(db: Database, login_name: Optional[str]) -> Optional[EndedSessions]:
    """Revoke the live sessions of one account, or of all with ``None`` (``prks admin end-sessions``).

    Returns ``None`` when no account has that login.
    """

    def run(tx: Transaction) -> Optional[EndedSessions]:
        user_id = None
        if login_name is not None:
            user = tx.execute(
                "SELECT id FROM prks.users WHERE login_key = prks.identity_key(%s)", (login_name,)
            ).fetchone()
            if user is None:
                return None
            user_id = user["id"]
        lock_unrevoked_sessions(tx, user_id)
        with enter_instance_scope(tx, InstanceScope.SESSION):
            # Expired rows are revoked too, but only live sessions are counted.
            row = tx.execute(
                "WITH ended AS (UPDATE prks.sessions SET revoked_at = now()"
                " WHERE revoked_at IS NULL AND (%(user)s::text IS NULL OR user_id = %(user)s)"
                " RETURNING expires_at)"
                " SELECT count(*) FILTER (WHERE expires_at > clock_timestamp()) AS n FROM ended",
                {"user": user_id},
            ).fetchone()
        return EndedSessions(user_id, int(row["n"]) if row else 0)

    return db.command(run)


def prune_sessions(tx: Transaction, batch: int) -> tuple[int, int]:
    """Delete up to ``batch`` expired or revoked sessions (the ``sessions.prune`` job).

    Returns the candidates read and the rows deleted.
    """
    with enter_instance_scope(tx, InstanceScope.SESSION):
        candidates = [row["id"] for row in tx.execute(
            "SELECT id FROM prks.sessions WHERE expires_at <= now() OR revoked_at IS NOT NULL"
            " ORDER BY id LIMIT %s", (batch,),
        ).fetchall()]
        if not candidates:
            return 0, 0
        # In id order, like ``lock_unrevoked_sessions``, so it cannot deadlock with a session writer.
        # The lock rechecks a candidate a concurrent renewal kept alive.
        ids = [row["id"] for row in tx.execute(
            "SELECT id FROM prks.sessions WHERE id = ANY(%s) AND (expires_at <= now() OR revoked_at IS NOT NULL)"
            " ORDER BY id FOR UPDATE", (candidates,),
        ).fetchall()]
        if ids:
            tx.execute("DELETE FROM prks.sessions WHERE id = ANY(%s)", (ids,))
    return len(candidates), len(ids)
