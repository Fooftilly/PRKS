"""One-time password setup codes (#1791; ``docs/login-security.md`` "Accounts and members").

A code lets its holder choose the password of one account, once, before it
expires. The Library owner gets one for each account they create, and one
for a member who forgot their password
(:mod:`backend.domain.identity.members`), and hands it to the account's
holder; only the holder chooses the password, with
``POST /api/account/setup`` (:func:`set_password`). Until then the
account's current password, sessions and login devices stay valid.

A code is 256 random bits. The database keeps only its SHA-256, one row per
account (``prks.account_setup_codes``), so a new code replaces the old one.
Setting the password deletes the row in the same transaction that writes the
hash, ends every session and login device of the account and clears its
limiter rows. Every other password write (a change, the operator's reset),
disabling the account, adding it to another Library and removing its last
membership delete the row too, each under the account's user row lock, so
a code never outlives a password set another way.

An unknown, expired or replaced code, and a code of a disabled account, are
one refusal (``setup_code_invalid``). That check costs one indexed read and
no password hash, so a guessed code costs the server nothing more than a
wrong one. Nothing here logs or returns a code, a hash or a password.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from enum import Enum
from typing import Any, Optional

from argon2 import PasswordHasher

from backend.db.database import Database, Transaction
from backend.db.errors import DatabaseError
from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.domain.identity import login_limiter, password_policy, passwords
from backend.domain.identity.login import revoke_device_tokens
from backend.domain.identity.password_policy import PasswordRefused
from backend.domain.identity.secret_tokens import SecretToken
from backend.domain.identity.sessions import live_user_sessions, lock_user_sessions, revoke_user_sessions
from backend.runtime import security_events
from backend.runtime.security_events import Event, Outcome

SETUP_CODE_LIFETIME = timedelta(hours=72)


class SetupCode(SecretToken):
    """A password setup code."""

    __slots__ = ()


@dataclass(frozen=True)
class IssuedCode:
    code: SetupCode
    expires_at: datetime


Execute = Callable[..., Any]

# The caller holds the account's sessions and user row locked.
_ISSUE_SQL = """
INSERT INTO prks.account_setup_codes (user_id, token_sha256, expires_at)
VALUES (%(user_id)s, %(digest)s, now() + make_interval(secs => %(seconds)s))
ON CONFLICT (user_id) DO UPDATE
   SET token_sha256 = EXCLUDED.token_sha256, created_at = now(), expires_at = EXCLUDED.expires_at
RETURNING expires_at
"""


def issue(execute: Execute, user_id: str, *, lifetime: timedelta = SETUP_CODE_LIFETIME) -> IssuedCode:
    """Store a new code for ``user_id`` with ``execute`` (a transaction's or a scope's), replacing any earlier one."""
    code = SetupCode.new()
    row = execute(_ISSUE_SQL, {"user_id": user_id, "digest": code.digest,
                                  "seconds": lifetime.total_seconds()}).fetchone()
    assert row is not None
    return IssuedCode(code, row["expires_at"])


def revoke(execute: Execute, user_id: str) -> int:
    """Delete the outstanding code of ``user_id``, if any."""
    return execute("DELETE FROM prks.account_setup_codes WHERE user_id = %s", (user_id,)).rowcount


class SetOutcome(Enum):
    SET = "password_set"
    CODE_INVALID = "setup_code_invalid"
    PASSWORD_REFUSED = "password_refused"
    UNAVAILABLE = "unavailable"


_STATUS = {
    SetOutcome.SET: 200,
    SetOutcome.CODE_INVALID: 403,
    SetOutcome.PASSWORD_REFUSED: 400,
    SetOutcome.UNAVAILABLE: 503,
}


@dataclass(frozen=True)
class SetResult:
    outcome: SetOutcome
    refusal: Optional[str] = None  # the password policy code

    @property
    def http_status(self) -> int:
        return _STATUS[self.outcome]


# The account's context words come with the code, so the policy runs before
# the hash, and the hash only for a code that exists.
_HOLDER_SQL = """
SELECT u.id, u.login_name, u.login_key, u.display_name, u.password_hash,
       coalesce(array_agg(l.name ORDER BY l.id) FILTER (WHERE l.id IS NOT NULL), '{}') AS library_names
  FROM prks.account_setup_codes c
  JOIN prks.users u ON u.id = c.user_id
  LEFT JOIN prks.library_memberships m ON m.user_id = u.id
  LEFT JOIN prks.libraries l ON l.id = m.library_id
 WHERE c.token_sha256 = %s AND c.expires_at > clock_timestamp() AND u.disabled_at IS NULL
 GROUP BY u.id
"""

# The account's sessions, then its user row, then its code row: the order of
# every password write and membership command. The clock is read after the waits.
_LOCK_USER_SQL = "SELECT 1 FROM prks.users WHERE id = %s AND disabled_at IS NULL FOR UPDATE"
_LOCK_CODE_SQL = "SELECT expires_at FROM prks.account_setup_codes WHERE user_id = %s AND token_sha256 = %s FOR UPDATE"


@dataclass(frozen=True)
class _Holder:
    user_id: str
    login_key: str
    context: tuple[str, ...]
    password_hash: Optional[str]


def _holder(db: Database, code: SetupCode) -> Optional[_Holder]:
    def read(tx: Transaction) -> Any:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            return tx.execute(_HOLDER_SQL, (code.digest,)).fetchone()

    row = db.query(read)
    if row is None:
        return None
    context = password_policy.context_words(row["login_name"], row["display_name"], *row["library_names"])
    return _Holder(row["id"], row["login_key"], context, row["password_hash"])


def set_password(
    db: Database, raw_code: object, new_password: object, *, hasher: Optional[PasswordHasher] = None
) -> SetResult:
    """Spend the setup code ``raw_code`` on ``new_password`` (``POST /api/account/setup``)."""
    result, user_id = _set_password(db, raw_code, new_password, hasher=hasher or passwords.default_hasher())
    if result.outcome is SetOutcome.SET:
        security_events.record(Event.PASSWORD_SETUP, Outcome.SUCCESS, actor=user_id)
    elif result.outcome is SetOutcome.PASSWORD_REFUSED:
        security_events.record(Event.PASSWORD_SETUP, Outcome.REFUSED, reason=result.refusal, actor=user_id)
    else:
        security_events.record(Event.PASSWORD_SETUP, Outcome.FAILURE, reason=result.outcome.value, actor=user_id)
    return result


_SESSION_SET_ATTEMPTS = 3


class _SessionsOutgrown(Exception):
    """The account gained a session after its sessions were locked; start again."""


def _set_password(
    db: Database, raw_code: object, new_password: object, *, hasher: PasswordHasher
) -> tuple[SetResult, Optional[str]]:
    code = SetupCode.parse(raw_code)
    if code is None:
        return SetResult(SetOutcome.CODE_INVALID), None
    try:
        holder = _holder(db, code)
    except DatabaseError:
        return SetResult(SetOutcome.UNAVAILABLE), None
    if holder is None:
        return SetResult(SetOutcome.CODE_INVALID), None
    try:
        accepted = password_policy.check_new_password(new_password, context=holder.context)
    except PasswordRefused as exc:
        return SetResult(SetOutcome.PASSWORD_REFUSED, refusal=exc.reason), holder.user_id
    # The current password is accepted: a refusal would tell the code holder, who may
    # be the owner, what the member's password is.
    new_hash = password_policy.hash_new_password(accepted, hasher=hasher)

    def write(tx: Transaction) -> SetOutcome:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            locked = lock_user_sessions(tx, holder.user_id)
            if tx.execute(_LOCK_USER_SQL, (holder.user_id,)).fetchone() is None:
                return SetOutcome.CODE_INVALID
            # A sign-in adds its session under the user row lock, so the set is closed now. A
            # session added before it is not locked, and waiting on it could deadlock.
            if not live_user_sessions(tx, holder.user_id) <= locked:
                raise _SessionsOutgrown()
            # Every password change deletes the code, so a code still here means the
            # password checked above is still current; a sign-in may only rehash it.
            locked = tx.execute(_LOCK_CODE_SQL, (holder.user_id, code.digest)).fetchone()
            if locked is None:
                return SetOutcome.CODE_INVALID
            live = tx.execute("SELECT %s > clock_timestamp() AS live", (locked["expires_at"],)).fetchone()
            if live is None or not live["live"]:
                return SetOutcome.CODE_INVALID
            revoke(tx.execute, holder.user_id)
            tx.execute("UPDATE prks.users SET password_hash = %s WHERE id = %s", (new_hash, holder.user_id))
            revoke_user_sessions(tx, holder.user_id)
            revoke_device_tokens(tx, holder.user_id)
            login_limiter.reset(tx, login_limiter.account_key(holder.login_key))
            login_limiter.reset(tx, login_limiter.reauth_key(holder.user_id))
            return SetOutcome.SET

    for _attempt in range(_SESSION_SET_ATTEMPTS):
        try:
            return SetResult(db.command(write)), holder.user_id
        except _SessionsOutgrown:
            continue
        except DatabaseError:
            break
    return SetResult(SetOutcome.UNAVAILABLE), holder.user_id
