"""Password change and reset, and ending one's own sessions (#1781, #1783; ``docs/login-security.md``).

Both set a new password through :func:`password_policy.check_new_password`
and :func:`_replace`, which in one transaction writes the hash and ends
every way back in with the old password: every session of the user is
revoked, every login device is forgotten and the account's limiter rows
are deleted. Both refuse the password the account already has
(``password_unchanged``), so a success always ends the old credential.

- :func:`change_password` is ``POST /api/account/password``. The signed-in
  user gives the current password; the attempt is counted under the
  ``reauth:`` limiter key of the user before the Argon2 check, apart from
  sign-in attempts, so a sign-in lockout does not block it; a correct one
  clears that count. The write transaction checks again that the session is
  live. On success the caller gets a new session for the same Library, so
  the browser that changed the password stays signed in on a fresh token
  and every other session ends.
- :func:`end_own_sessions` is ``POST /api/account/sessions/end``: the
  signed-in user proves the current password the same way, then signs out
  one of their sessions or every other one.
- :func:`list_member_sessions` and :func:`end_member_sessions` are
  ``/api/members/:id/sessions`` and ``…/sessions/end``: the Library owner
  lists and, after proving the current password the same way, ends one or
  every session of a member in the owner's Library. The owner's own session
  is never ended there.
- :func:`reset_password` is ``prks admin reset-password``: the host
  operator's recovery for a forgotten password. It needs no old password.
  It still works when the stored hash is not usable.

Nothing here logs; no result, exception or ``repr`` carries a password,
hash or token.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from enum import Enum
from typing import Any, Optional

from argon2 import PasswordHasher

from backend.db.database import Database, Transaction
from backend.db.errors import DatabaseError
from backend.db.library_isolation import InstanceScope, enter_instance_scope, enter_library
from backend.domain.identity import login_limiter, password_policy, passwords, sessions, setup_codes
from backend.domain.identity.authorization import Capability, authorize
from backend.domain.identity.login import revoke_device_tokens
from backend.domain.identity.login_limiter import LoginLimits
from backend.domain.identity.password_policy import PasswordRefused
from backend.domain.identity.request_context import RequestContext
from backend.runtime import security_events
from backend.runtime.security_events import Event, Outcome
from backend.domain.identity.sessions import (
    DEFAULT_LIFETIME,
    NewSession,
    SessionLifetime,
    ValidSession,
    create_session,
    lock_unrevoked_sessions,
    revoke_user_sessions,
)

_ACCOUNT_SELECT = """
SELECT u.id, u.login_name, u.login_key, u.display_name, u.password_hash,
       coalesce(array_agg(l.name) FILTER (WHERE l.name IS NOT NULL), '{}') AS library_names
  FROM prks.users u
  LEFT JOIN prks.library_memberships m ON m.user_id = u.id
  LEFT JOIN prks.libraries l ON l.id = m.library_id
 WHERE u.disabled_at IS NULL AND """
_BY_ID_SQL = _ACCOUNT_SELECT + "u.id = %s GROUP BY u.id"
_BY_LOGIN_SQL = _ACCOUNT_SELECT + "u.login_key = prks.identity_key(%s) GROUP BY u.id"


@dataclass(frozen=True)
class _Account:
    user_id: str
    login_key: str
    password_hash: Optional[str]
    context: tuple[str, ...]


def _account(tx: Transaction, *, user_id: Optional[str] = None, login_name: Optional[str] = None) -> Optional[_Account]:
    if user_id is not None:
        row = tx.execute(_BY_ID_SQL, (user_id,)).fetchone()
    else:
        row = tx.execute(_BY_LOGIN_SQL, (login_name,)).fetchone()
    if row is None:
        return None
    context = password_policy.context_words(row["login_name"], row["display_name"], *row["library_names"])
    return _Account(row["id"], row["login_key"], row["password_hash"], context)


_LOCK_SESSION_SQL = (
    f"SELECT {sessions.DEADLINE_SQL} AS deadline "
    "FROM prks.sessions WHERE id = %(id)s AND user_id = %(user_id)s AND revoked_at IS NULL FOR NO KEY UPDATE"
)


def _session_still_live(tx: Transaction, session: ValidSession, *, lifetime: SessionLifetime) -> bool:
    """Lock the session row, then compare its idle and maximum deadline with the clock read after the lock wait."""
    params = {"id": session.session_id, "user_id": session.user_id, **sessions.limit_params(lifetime)}
    locked = tx.execute(_LOCK_SESSION_SQL, params).fetchone()
    if locked is None:
        return False
    # A blocker that only locked the row leaves the predicate unchecked after the wait.
    live = tx.execute("SELECT %s > clock_timestamp() AS live", (locked["deadline"],)).fetchone()
    return live is not None and bool(live["live"])


def _lock_sessions(tx: Transaction, user_id: str) -> None:
    """Lock every unrevoked session of the user, in id order, before the user row.

    Authorization locks a session before its user, and two browsers can end
    each other's sessions; one order keeps these writes from deadlocking.
    """
    lock_unrevoked_sessions(tx, user_id)


def _lock_account(tx: Transaction, account: _Account, *, expected_hash: Optional[str]) -> bool:
    """Lock the user row; False when the account is disabled or its hash moved since it was read."""
    current = tx.execute(
        "SELECT password_hash FROM prks.users WHERE id = %s AND disabled_at IS NULL FOR UPDATE",
        (account.user_id,),
    ).fetchone()
    return current is not None and current["password_hash"] == expected_hash


def _replace(tx: Transaction, account: _Account, new_hash: str) -> None:
    """Write ``new_hash``; end every session, login device, setup code and limiter row of the account."""
    tx.execute("UPDATE prks.users SET password_hash = %s WHERE id = %s", (new_hash, account.user_id))
    setup_codes.revoke(tx.execute, account.user_id)
    revoke_user_sessions(tx, account.user_id)
    revoke_device_tokens(tx, account.user_id)
    login_limiter.reset(tx, login_limiter.account_key(account.login_key))
    login_limiter.reset(tx, login_limiter.reauth_key(account.user_id))


class ChangeOutcome(Enum):
    CHANGED = "changed"
    NOT_AUTHENTICATED = "not_authenticated"  # the session ended, or its user is gone or disabled
    CURRENT_PASSWORD_INVALID = "current_password_invalid"
    PASSWORD_REFUSED = "password_refused"  # the policy refused the new password, or it is the current one
    THROTTLED = "too_many_attempts"
    # Another change committed between the check and the write; nothing was written.
    CONFLICT = "password_changed"
    UNAVAILABLE = "unavailable"


_STATUS = {
    ChangeOutcome.CHANGED: 200,
    ChangeOutcome.NOT_AUTHENTICATED: 401,
    ChangeOutcome.CURRENT_PASSWORD_INVALID: 403,
    ChangeOutcome.PASSWORD_REFUSED: 400,
    ChangeOutcome.THROTTLED: 429,
    ChangeOutcome.CONFLICT: 409,
    ChangeOutcome.UNAVAILABLE: 503,
}


@dataclass(frozen=True)
class ChangeResult:
    outcome: ChangeOutcome
    session: Optional[NewSession] = None  # on CHANGED: the browser's new session
    refusal: Optional[str] = None  # on PASSWORD_REFUSED: the policy reason
    retry_after_seconds: Optional[int] = None  # on THROTTLED

    @property
    def http_status(self) -> int:
        return _STATUS[self.outcome]


class _ReauthRefused(Exception):
    def __init__(self, outcome: str, retry_after_seconds: Optional[int] = None) -> None:
        super().__init__(outcome)
        self.outcome = outcome
        self.retry_after_seconds = retry_after_seconds


def _reauthenticate(
    db: Database,
    session: ValidSession,
    current_password: object,
    *,
    limits: Optional[LoginLimits],
    hasher: PasswordHasher,
) -> _Account:
    """The account of ``session`` once its user proved the current password; raises :class:`_ReauthRefused`.

    The attempt is counted under the user's ``reauth:`` key before the Argon2
    check; a correct password clears that count.
    """

    def read(tx: Transaction) -> Optional[_Account]:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            return _account(tx, user_id=session.user_id)

    try:
        account = db.query(read)
        if account is None or account.password_hash is None:
            raise _ReauthRefused("not_authenticated")
        key = login_limiter.reauth_key(account.user_id)
        throttled = login_limiter.count_attempt(db, [key], limits or LoginLimits())
    except DatabaseError:
        raise _ReauthRefused("unavailable") from None
    if throttled is not None:
        raise _ReauthRefused("too_many_attempts", throttled.retry_after_seconds)
    try:
        matches = passwords.usable_password(current_password) and passwords.verify_password(
            account.password_hash, current_password, hasher=hasher
        )
    except passwords.PasswordHashInvalid:
        matches = False
    if not matches:
        raise _ReauthRefused("current_password_invalid")
    try:
        db.command(lambda tx: login_limiter.reset(tx, key))
    except DatabaseError:
        raise _ReauthRefused("unavailable") from None
    return account


def change_password(
    db: Database,
    session: ValidSession,
    current_password: object,
    new_password: object,
    *,
    limits: Optional[LoginLimits] = None,
    lifetime: SessionLifetime = DEFAULT_LIFETIME,
    hasher: Optional[PasswordHasher] = None,
) -> ChangeResult:
    """Change the password of ``session``'s user, who proves the current one."""
    result = _change_password(db, session, current_password, new_password, limits=limits, lifetime=lifetime,
                              hasher=hasher or passwords.default_hasher())
    _record(Event.PASSWORD_CHANGE, result.outcome.value, session,
            reason=result.refusal if result.outcome is ChangeOutcome.PASSWORD_REFUSED else None)
    return result


_REFUSALS = frozenset({"too_many_attempts", "password_refused"})


def _record(event: Event, outcome: str, session: ValidSession, *, reason: Optional[str] = None) -> None:
    if outcome in ("changed", "ended"):
        security_events.record(event, Outcome.SUCCESS, actor=session.user_id, library=session.library_id)
    else:
        security_events.record(event, Outcome.REFUSED if outcome in _REFUSALS else Outcome.FAILURE,
                               reason=reason or outcome, actor=session.user_id, library=session.library_id)


def _change_password(
    db: Database,
    session: ValidSession,
    current_password: object,
    new_password: object,
    *,
    limits: Optional[LoginLimits],
    lifetime: SessionLifetime,
    hasher: PasswordHasher,
) -> ChangeResult:
    try:
        account = _reauthenticate(db, session, current_password, limits=limits, hasher=hasher)
    except _ReauthRefused as exc:
        return ChangeResult(ChangeOutcome(exc.outcome), retry_after_seconds=exc.retry_after_seconds)
    stored = account.password_hash
    try:
        accepted = password_policy.check_new_password(new_password, context=account.context)
    except PasswordRefused as exc:
        return ChangeResult(ChangeOutcome.PASSWORD_REFUSED, refusal=exc.reason)
    if accepted.text == current_password:
        return ChangeResult(ChangeOutcome.PASSWORD_REFUSED, refusal=password_policy.UNCHANGED)
    new_hash = password_policy.hash_new_password(accepted, hasher=hasher)

    def write(tx: Transaction) -> ChangeResult:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            _lock_sessions(tx, account.user_id)
            if not _lock_account(tx, account, expected_hash=stored):
                return ChangeResult(ChangeOutcome.CONFLICT)
            if not _session_still_live(tx, session, lifetime=lifetime):
                return ChangeResult(ChangeOutcome.NOT_AUTHENTICATED)
            _replace(tx, account, new_hash)
            created = create_session(tx, user_id=account.user_id, library_id=session.library_id, lifetime=lifetime)
            return ChangeResult(ChangeOutcome.CHANGED, session=created)

    try:
        return db.command(write)
    except DatabaseError:
        return ChangeResult(ChangeOutcome.UNAVAILABLE)


def reset_context(db: Database, login_name: str) -> Optional[tuple[str, ...]]:
    """The context words of the enabled account named ``login_name``; ``None`` when there is none."""

    def read(tx: Transaction) -> Optional[_Account]:
        with enter_instance_scope(tx, InstanceScope.IDENTITY_ADMIN):
            return _account(tx, login_name=login_name)

    account = db.query(read)
    return None if account is None else account.context


def reset_password(
    db: Database, login_name: str, new_password: str, *, hasher: Optional[PasswordHasher] = None
) -> Optional[int]:
    """Set the password of the enabled account ``login_name`` (operator recovery).

    Returns ``None`` when no enabled account has that login, otherwise the
    number of sessions it ended. Raises :class:`PasswordRefused`.
    """
    try:
        done = _reset_password(db, login_name, new_password, hasher=hasher or passwords.default_hasher())
    except PasswordRefused as exc:
        security_events.record(Event.PASSWORD_RESET, Outcome.REFUSED, reason=exc.reason)
        raise
    except DatabaseError:
        security_events.record(Event.PASSWORD_RESET, Outcome.FAILURE, reason="unavailable")
        raise
    if done is None:
        security_events.record(Event.PASSWORD_RESET, Outcome.FAILURE, reason="no_account")
        return None
    user_id, ended = done
    security_events.record(Event.PASSWORD_RESET, Outcome.SUCCESS, target=user_id)
    return ended


def _reset_password(
    db: Database, login_name: str, new_password: str, *, hasher: PasswordHasher
) -> Optional[tuple[str, int]]:
    context = reset_context(db, login_name)
    if context is None:
        return None
    accepted = password_policy.check_new_password(new_password, context=context)
    new_hash = password_policy.hash_new_password(accepted, hasher=hasher)

    def write(tx: Transaction) -> Optional[tuple[str, int]]:
        with enter_instance_scope(tx, InstanceScope.IDENTITY_ADMIN):
            account = _account(tx, login_name=login_name)
            if account is None:
                return None
            if password_policy.is_current(account.password_hash, accepted, hasher=hasher):
                raise PasswordRefused(password_policy.UNCHANGED)
            _lock_sessions(tx, account.user_id)
            ended = tx.execute(
                "SELECT count(*) AS n FROM prks.sessions "
                "WHERE user_id = %s AND revoked_at IS NULL AND expires_at > now()",
                (account.user_id,),
            ).fetchone()
            if not _lock_account(tx, account, expected_hash=account.password_hash):
                return None
            _replace(tx, account, new_hash)
            return account.user_id, int(ended["n"]) if ended else 0

    return db.command(write)


class EndOutcome(Enum):
    ENDED = "ended"
    NOT_AUTHENTICATED = "not_authenticated"
    CURRENT_PASSWORD_INVALID = "current_password_invalid"
    NOT_FOUND = "session_not_found"  # no live session of the user has that id
    MEMBER_NOT_FOUND = "not_found"  # the id is no member of the owner's Library
    MEMBERSHIP_CHANGED = "membership_changed"  # the member kept signing in; nothing ended
    THROTTLED = "too_many_attempts"
    UNAVAILABLE = "unavailable"


_END_STATUS = {
    EndOutcome.ENDED: 200,
    EndOutcome.NOT_AUTHENTICATED: 401,
    EndOutcome.CURRENT_PASSWORD_INVALID: 403,
    EndOutcome.NOT_FOUND: 404,
    EndOutcome.MEMBER_NOT_FOUND: 404,
    EndOutcome.MEMBERSHIP_CHANGED: 409,
    EndOutcome.THROTTLED: 429,
    EndOutcome.UNAVAILABLE: 503,
}


@dataclass(frozen=True)
class EndResult:
    outcome: EndOutcome
    ended: int = 0
    ended_current: bool = False  # the session that asked is among those ended
    retry_after_seconds: Optional[int] = None

    @property
    def http_status(self) -> int:
        return _END_STATUS[self.outcome]


def end_own_sessions(
    db: Database,
    session: ValidSession,
    current_password: object,
    *,
    target: Optional[uuid.UUID],
    limits: Optional[LoginLimits] = None,
    lifetime: SessionLifetime = DEFAULT_LIFETIME,
    hasher: Optional[PasswordHasher] = None,
) -> EndResult:
    """Sign out one session of ``session``'s user (``target``), or every other one (``None``).

    The user proves the current password first, as for a password change. The
    write rechecks that ``session`` is live; it never touches another user's
    sessions.
    """
    result = _end_own_sessions(db, session, current_password, target=target, limits=limits, lifetime=lifetime,
                               hasher=hasher or passwords.default_hasher())
    _record(Event.SESSIONS_END, result.outcome.value, session)
    return result


def _end_own_sessions(
    db: Database,
    session: ValidSession,
    current_password: object,
    *,
    target: Optional[uuid.UUID],
    limits: Optional[LoginLimits],
    lifetime: SessionLifetime,
    hasher: PasswordHasher,
) -> EndResult:
    try:
        account = _reauthenticate(db, session, current_password, limits=limits, hasher=hasher)
    except _ReauthRefused as exc:
        return EndResult(EndOutcome(exc.outcome), retry_after_seconds=exc.retry_after_seconds)

    def write(tx: Transaction) -> EndResult:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            _lock_sessions(tx, account.user_id)
            if not _session_still_live(tx, session, lifetime=lifetime):
                return EndResult(EndOutcome.NOT_AUTHENTICATED)
            # Ended sessions are revoked too, so a longer limit cannot revive them, but
            # only live ones count, and a target that already ended is not found.
            row = tx.execute(
                "WITH ended AS (UPDATE prks.sessions SET revoked_at = now()"
                " WHERE user_id = %(user_id)s AND revoked_at IS NULL"
                " AND (CASE WHEN %(target)s::uuid IS NULL THEN id <> %(own)s ELSE id = %(target)s END)"
                f" RETURNING {sessions.DEADLINE_SQL} > clock_timestamp() AS live)"
                " SELECT count(*) FILTER (WHERE live) AS n FROM ended",
                {"user_id": account.user_id, "target": target, "own": session.session_id,
                 **sessions.limit_params(lifetime)},
            ).fetchone()
            ended = int(row["n"]) if row else 0
            if target is None:
                return EndResult(EndOutcome.ENDED, ended=ended)
            if not ended:
                return EndResult(EndOutcome.NOT_FOUND)
            return EndResult(EndOutcome.ENDED, ended=1, ended_current=target == session.session_id)

    try:
        return db.command(write)
    except DatabaseError:
        return EndResult(EndOutcome.UNAVAILABLE)


# --- a member's sessions, for the Library owner (#1791, ASVS 7.4.5) ---------------------------

_MEMBER_SESSIONS_SQL = f"""
SELECT id, created_at, last_used_at, deadline AS expires_at
  FROM (SELECT id, created_at, last_used_at, {sessions.DEADLINE_SQL} AS deadline
          FROM prks.sessions
         WHERE user_id = %(user_id)s AND library_id = %(library_id)s AND revoked_at IS NULL) AS listed
 WHERE deadline > clock_timestamp()
 ORDER BY last_used_at DESC, id
"""
_IS_MEMBER_SQL = "SELECT 1 FROM prks.library_memberships WHERE library_id = %s AND user_id = %s"
_SESSION_SET_ATTEMPTS = 3


class _SessionsOutgrown(Exception):
    """The member gained a session after the write locked their sessions; start again."""


def _as_owner(tx: Transaction, session: ValidSession) -> None:
    """Enter the owner's Library and authorize ``ADMIN_LIBRARY`` there; raises ``AccessRefused``."""
    enter_library(tx, session.library_id)
    authorize(tx, RequestContext.for_session(session), Capability.ADMIN_LIBRARY)


def list_member_sessions(
    db: Database, session: ValidSession, member_id: str, *, lifetime: SessionLifetime = DEFAULT_LIFETIME
) -> Optional[list[sessions.SessionInfo]]:
    """The live sessions of ``member_id`` in the owner's Library; ``None`` when it has no such member.

    Raises ``AccessRefused`` when ``session`` is not an owner of its Library.
    """

    def read(tx: Transaction) -> Optional[list[sessions.SessionInfo]]:
        _as_owner(tx, session)
        if tx.execute(_IS_MEMBER_SQL, (session.library_id, member_id)).fetchone() is None:
            return None
        rows = tx.execute(_MEMBER_SESSIONS_SQL, {"user_id": member_id, "library_id": session.library_id,
                                                 **sessions.limit_params(lifetime)}).fetchall()
        return [sessions.SessionInfo(r["id"], r["created_at"], r["last_used_at"], r["expires_at"]) for r in rows]

    return db.query(read)


def end_member_sessions(
    db: Database,
    session: ValidSession,
    current_password: object,
    member_id: str,
    *,
    target: Optional[uuid.UUID],
    limits: Optional[LoginLimits] = None,
    lifetime: SessionLifetime = DEFAULT_LIFETIME,
    hasher: Optional[PasswordHasher] = None,
) -> EndResult:
    """The owner signs out one session (``target``) or every session of a member in the owner's Library.

    The owner proves the current password first, as for their own sessions.
    The owner's own session that asked is never ended. Raises ``AccessRefused``
    when ``session`` is not an owner of its Library; the write checks that again.
    """
    member: list[str] = []
    result = _end_member_sessions(db, session, current_password, member_id, member, target=target, limits=limits,
                                  lifetime=lifetime, hasher=hasher or passwords.default_hasher())
    # Only a member found in this Library is named; a refused path segment may be anything.
    named = member[0] if member else None
    if result.outcome is EndOutcome.ENDED:
        security_events.record(Event.SESSIONS_END, Outcome.SUCCESS, reason="member", actor=session.user_id,
                               target=named, library=session.library_id)
    else:
        security_events.record(Event.SESSIONS_END,
                               Outcome.REFUSED if result.outcome.value in _REFUSALS else Outcome.FAILURE,
                               reason=result.outcome.value, actor=session.user_id, target=named,
                               library=session.library_id)
    return result


def _end_member_sessions(
    db: Database,
    session: ValidSession,
    current_password: object,
    member_id: str,
    found: list[str],
    *,
    target: Optional[uuid.UUID],
    limits: Optional[LoginLimits],
    lifetime: SessionLifetime,
    hasher: PasswordHasher,
) -> EndResult:
    # Only an owner reaches the password check, so a reader cannot use this
    # route to test the password or to spend the owner's limiter window.
    try:
        db.query(lambda tx: _as_owner(tx, session))
    except DatabaseError:
        return EndResult(EndOutcome.UNAVAILABLE)
    try:
        _reauthenticate(db, session, current_password, limits=limits, hasher=hasher)
    except _ReauthRefused as exc:
        return EndResult(EndOutcome(exc.outcome), retry_after_seconds=exc.retry_after_seconds)

    def write(tx: Transaction) -> EndResult:
        # Membership changes lock in this order: the Library row, the asking session with the
        # member's sessions there (id order), the membership, then what authorization reads.
        # Locking only this Library's sessions keeps owners who sign each other out of two
        # Libraries from deadlocking.
        enter_library(tx, session.library_id)
        tx.execute("SELECT 1 FROM prks.libraries WHERE id = %s FOR NO KEY UPDATE", (session.library_id,))
        locked = sessions.lock_library_sessions(tx, member_id, session.library_id, asking=session.session_id)
        who = {"user_id": member_id, "library_id": session.library_id}
        # A sign-in takes the membership FOR KEY SHARE to add a session, so this lock closes
        # the session set; a session added before it was not locked above, and waiting on it
        # later could deadlock with a writer that locked it first.
        member = tx.execute(sessions.LOCK_MEMBERSHIP_SQL, who).fetchone()
        live = {row["id"] for row in tx.execute(sessions.LIVE_LIBRARY_SESSIONS_SQL, who)}
        if member is not None and not live <= locked:
            raise _SessionsOutgrown()
        _as_owner(tx, session)
        if member is None:
            return EndResult(EndOutcome.MEMBER_NOT_FOUND)
        found[:] = [member_id]
        row = tx.execute(
            "WITH ended AS (UPDATE prks.sessions SET revoked_at = now()"
            " WHERE user_id = %(user_id)s AND library_id = %(library_id)s AND revoked_at IS NULL"
            " AND id <> %(own)s AND (%(target)s::uuid IS NULL OR id = %(target)s)"
            f" RETURNING {sessions.DEADLINE_SQL} > clock_timestamp() AS live)"
            " SELECT count(*) FILTER (WHERE live) AS n FROM ended",
            {"user_id": member_id, "library_id": session.library_id, "target": target,
             "own": session.session_id, **sessions.limit_params(lifetime)},
        ).fetchone()
        ended = int(row["n"]) if row else 0
        if target is not None and not ended:
            return EndResult(EndOutcome.NOT_FOUND)
        return EndResult(EndOutcome.ENDED, ended=ended)

    for _attempt in range(_SESSION_SET_ATTEMPTS):
        try:
            return db.command(write)
        except _SessionsOutgrown:
            continue
        except DatabaseError:
            return EndResult(EndOutcome.UNAVAILABLE)
    return EndResult(EndOutcome.MEMBERSHIP_CHANGED)
