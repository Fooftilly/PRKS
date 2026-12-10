"""Password change and reset (#1781; ``docs/login-security.md`` "Changing and resetting a password").

Both set a new password through :func:`password_policy.check_new_password`
and :func:`_replace`, which in one transaction writes the hash and ends
every way back in with the old password: every session of the user is
revoked, every login device is forgotten and the account-wide limiter row
is deleted.

- :func:`change_password` is ``POST /api/account/password``. The signed-in
  user gives the current password; the attempt is counted under the
  account and address keys of the login limiter before the Argon2 check,
  as a login is; a correct one clears the account count. On success the caller gets a new session for the same
  Library, so the browser that changed the password stays signed in on a
  fresh token and every other session ends.
- :func:`reset_password` is ``prks admin reset-password``: the host
  operator's recovery for a forgotten password. It needs no old password.

Nothing here logs; no result, exception or ``repr`` carries a password,
hash or token.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Any, Optional

from argon2 import PasswordHasher

from backend.db.database import Database, Transaction
from backend.db.errors import DatabaseError
from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.domain.identity import login_limiter, password_policy, passwords
from backend.domain.identity.login import revoke_device_tokens
from backend.domain.identity.login_limiter import ClientAddress, LoginLimits
from backend.domain.identity.password_policy import PasswordRefused
from backend.domain.identity.sessions import (
    DEFAULT_LIFETIME,
    NewSession,
    SessionLifetime,
    ValidSession,
    create_session,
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


def _replace(tx: Transaction, account: _Account, *, expected_hash: Optional[str], new_hash: str) -> bool:
    """Write ``new_hash`` and end every session, login device and account limit; False if the hash moved."""
    current = tx.execute(
        "SELECT password_hash FROM prks.users WHERE id = %s AND disabled_at IS NULL FOR UPDATE",
        (account.user_id,),
    ).fetchone()
    if current is None or current["password_hash"] != expected_hash:
        return False
    tx.execute("UPDATE prks.users SET password_hash = %s WHERE id = %s", (new_hash, account.user_id))
    revoke_user_sessions(tx, account.user_id)
    revoke_device_tokens(tx, account.user_id)
    login_limiter.reset(tx, login_limiter.account_key(account.login_key))
    return True


class ChangeOutcome(Enum):
    CHANGED = "changed"
    NOT_AUTHENTICATED = "not_authenticated"  # the session's user is gone or disabled
    CURRENT_PASSWORD_INVALID = "current_password_invalid"
    PASSWORD_REFUSED = "password_refused"  # the policy refused the new password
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


def change_password(
    db: Database,
    session: ValidSession,
    current_password: object,
    new_password: object,
    *,
    client: ClientAddress,
    limits: Optional[LoginLimits] = None,
    lifetime: SessionLifetime = DEFAULT_LIFETIME,
    hasher: Optional[PasswordHasher] = None,
) -> ChangeResult:
    """Change the password of ``session``'s user, who proves the current one."""
    hasher = hasher or passwords.default_hasher()

    def read(tx: Transaction) -> Optional[_Account]:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            return _account(tx, user_id=session.user_id)

    try:
        account = db.query(read)
        if account is None or account.password_hash is None:
            return ChangeResult(ChangeOutcome.NOT_AUTHENTICATED)
        throttled = login_limiter.count_attempt(
            db, [login_limiter.account_key(account.login_key), client.key], limits or LoginLimits()
        )
    except DatabaseError:
        return ChangeResult(ChangeOutcome.UNAVAILABLE)
    if throttled is not None:
        return ChangeResult(ChangeOutcome.THROTTLED, retry_after_seconds=throttled.retry_after_seconds)
    stored = account.password_hash
    try:
        matches = passwords.usable_password(current_password) and passwords.verify_password(
            stored, current_password, hasher=hasher
        )
    except passwords.PasswordHashInvalid:
        matches = False
    if not matches:
        return ChangeResult(ChangeOutcome.CURRENT_PASSWORD_INVALID)
    try:
        # A correct current password clears the account count, as a login does.
        db.command(lambda tx: login_limiter.reset(tx, login_limiter.account_key(account.login_key)))
    except DatabaseError:
        return ChangeResult(ChangeOutcome.UNAVAILABLE)
    try:
        password_policy.check_new_password(new_password, context=account.context)
    except PasswordRefused as exc:
        return ChangeResult(ChangeOutcome.PASSWORD_REFUSED, refusal=exc.reason)
    assert isinstance(new_password, str)
    new_hash = passwords.hash_password(new_password, hasher=hasher)

    def write(tx: Transaction) -> Any:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            if not _replace(tx, account, expected_hash=stored, new_hash=new_hash):
                return None
            return create_session(tx, user_id=account.user_id, library_id=session.library_id, lifetime=lifetime)

    try:
        created = db.command(write)
    except DatabaseError:
        return ChangeResult(ChangeOutcome.UNAVAILABLE)
    if created is None:
        return ChangeResult(ChangeOutcome.CONFLICT)
    return ChangeResult(ChangeOutcome.CHANGED, session=created)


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
    hasher = hasher or passwords.default_hasher()
    context = reset_context(db, login_name)
    if context is None:
        return None
    password_policy.check_new_password(new_password, context=context)
    new_hash = passwords.hash_password(new_password, hasher=hasher)

    def write(tx: Transaction) -> Optional[int]:
        with enter_instance_scope(tx, InstanceScope.IDENTITY_ADMIN):
            account = _account(tx, login_name=login_name)
            if account is None:
                return None
            ended = tx.execute(
                "SELECT count(*) AS n FROM prks.sessions "
                "WHERE user_id = %s AND revoked_at IS NULL AND expires_at > now()",
                (account.user_id,),
            ).fetchone()
            if not _replace(tx, account, expected_hash=account.password_hash, new_hash=new_hash):
                return None
            return int(ended["n"]) if ended else 0

    return db.command(write)
