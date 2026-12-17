"""One-time password setup codes (#1791, #1782; ``docs/login-security.md`` "Accounts and members").

A code lets its holder choose the password of one account, once, before it
expires, and register the account's first passkey: an account without a
passkey cannot sign in, and nothing else adds its first one. The Library owner gets one for each account they create, and one
for a member who forgot their password
(:mod:`backend.domain.identity.members`), and hands it to the account's
holder; only the holder chooses the password, with
``POST /api/account/setup`` (:func:`set_password`). Until then the
account's current password, sessions and login devices stay valid.

A code is 256 random bits. The database keeps only its SHA-256, one row per
account (``prks.account_setup_codes``), so a new code replaces the old one.
Setting the password deletes the row in the same transaction that writes the
hash, ends every session and login device of the account and clears its
limiter rows. For an account without a passkey, the same transaction checks
the passkey answer against the challenge :func:`passkey_options` stored on
the row, stores the passkey and a new set of recovery codes; a refused
answer clears the challenge and keeps the code. An account that has a
passkey keeps it: a code resets only the password. A password change by the signed-in holder,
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
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from enum import Enum
from typing import Any, Optional, Union

from argon2 import PasswordHasher

from backend.db.database import Database, Transaction
from backend.db.errors import DatabaseError
from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.domain.identity import account_notices, login_limiter, passkeys, password_policy, passwords, recovery_codes
from backend.domain.identity.account_notices import Notice
from backend.domain.identity.authorization import record_privilege_refusal
from backend.domain.identity.login import revoke_device_tokens
from backend.domain.identity.passkeys import PasskeyRefused, RelyingParty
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
   SET token_sha256 = EXCLUDED.token_sha256, created_at = now(), expires_at = EXCLUDED.expires_at,
       passkey_challenge = NULL
RETURNING expires_at
"""


def issue(execute: Execute, user_id: str, *, lifetime: timedelta = SETUP_CODE_LIFETIME) -> IssuedCode:
    """Store a new code for ``user_id`` with ``execute`` (a transaction's or a scope's), replacing any earlier one."""
    code = SetupCode.new()
    row = execute(_ISSUE_SQL, {"user_id": user_id, "digest": code.digest,
                                  "seconds": lifetime.total_seconds()}).fetchone()
    assert row is not None
    return IssuedCode(code, row["expires_at"])


def issue_for_new_owner(db: Database, user_id: str) -> IssuedCode:
    """The first code of an owner that setup just created (web setup, ``admin bootstrap complete``).

    The account has no session yet; the user row lock is the order every code writer keeps.
    """

    def run(tx: Transaction) -> IssuedCode:
        tx.execute("SELECT 1 FROM prks.users WHERE id = %s FOR UPDATE", (user_id,))
        return issue(tx.execute, user_id)

    try:
        return db.command(run)
    except DatabaseError as exc:
        # Both callers answer the failure themselves.
        record_privilege_refusal(exc, user_id, None)
        raise


def revoke(execute: Execute, user_id: str) -> int:
    """Delete the outstanding code of ``user_id``, if any."""
    return execute("DELETE FROM prks.account_setup_codes WHERE user_id = %s", (user_id,)).rowcount


class SetOutcome(Enum):
    SET = "password_set"
    CODE_INVALID = "setup_code_invalid"
    PASSWORD_REFUSED = "password_refused"
    PASSKEY_REQUIRED = "passkey_required"  # the account has no passkey and the request registers none
    PASSKEY_REFUSED = "passkey_refused"  # the answer does not register a passkey for the stored challenge
    UNAVAILABLE = "unavailable"


_STATUS = {
    SetOutcome.SET: 200,
    SetOutcome.CODE_INVALID: 403,
    SetOutcome.PASSWORD_REFUSED: 400,
    SetOutcome.PASSKEY_REQUIRED: 400,
    SetOutcome.PASSKEY_REFUSED: 400,
    SetOutcome.UNAVAILABLE: 503,
}


@dataclass(frozen=True)
class SetResult:
    outcome: SetOutcome
    refusal: Optional[str] = None  # the password policy code
    # Shown once, when the spend registered the account's first passkey.
    recovery_codes: Optional[tuple[str, ...]] = field(default=None, repr=False)

    @property
    def http_status(self) -> int:
        return _STATUS[self.outcome]


# The account's context words come with the code, so the policy runs before
# the hash, and the hash only for a code that exists.
_HOLDER_SQL = """
SELECT u.id, u.login_name, u.login_key, u.display_name,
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
_LOCK_USER_SQL = (
    "SELECT password_hash IS NOT NULL AS had_password FROM prks.users WHERE id = %s AND disabled_at IS NULL FOR UPDATE"
)
_LOCK_CODE_SQL = (
    "SELECT expires_at, passkey_challenge FROM prks.account_setup_codes"
    " WHERE user_id = %s AND token_sha256 = %s FOR UPDATE"
)


@dataclass(frozen=True)
class _Holder:
    user_id: str
    login_key: str
    context: tuple[str, ...]


def _holder(db: Database, code: SetupCode) -> Optional[_Holder]:
    def read(tx: Transaction) -> Any:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            return tx.execute(_HOLDER_SQL, (code.digest,)).fetchone()

    row = db.query(read)
    if row is None:
        return None
    context = password_policy.context_words(row["login_name"], row["display_name"], *row["library_names"])
    return _Holder(row["id"], row["login_key"], context)


class OptionsOutcome(Enum):
    OPTIONS = "options"  # register a passkey with ``options``
    NOT_NEEDED = "not_needed"  # the account has a passkey: the code resets only the password
    CODE_INVALID = "setup_code_invalid"
    PASSWORD_REFUSED = "password_refused"
    UNAVAILABLE = "unavailable"


@dataclass(frozen=True)
class OptionsResult:
    outcome: OptionsOutcome
    options: Optional[dict[str, Any]] = field(default=None, repr=False)
    refusal: Optional[str] = None  # the password policy code


_OPTIONS_SQL = """
UPDATE prks.account_setup_codes c
   SET passkey_challenge = %(challenge)s
  FROM prks.users u
 WHERE c.token_sha256 = %(digest)s AND c.expires_at > clock_timestamp()
   AND u.id = c.user_id AND u.disabled_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM prks.passkeys p WHERE p.user_id = u.id)
RETURNING u.id, u.login_name, u.display_name
"""


def passkey_options(db: Database, raw_code: object, new_password: object, rp: RelyingParty) -> OptionsResult:
    """Start the passkey registration of a code spend: store a new challenge on the code.

    The password policy runs first, so a refused password never costs the
    holder a passkey on their authenticator. A new request replaces the
    stored challenge. The check costs what the spend's own code check costs,
    so it tells a guessed code nothing more.
    """
    code = SetupCode.parse(raw_code)
    if code is None:
        return OptionsResult(OptionsOutcome.CODE_INVALID)
    try:
        holder = _holder(db, code)
    except DatabaseError as exc:
        record_privilege_refusal(exc, None, None)
        return OptionsResult(OptionsOutcome.UNAVAILABLE)
    if holder is None:
        return OptionsResult(OptionsOutcome.CODE_INVALID)
    try:
        password_policy.check_new_password(new_password, context=holder.context)
    except PasswordRefused as exc:
        security_events.record(Event.PASSWORD_SETUP, Outcome.REFUSED, reason=exc.reason, actor=holder.user_id)
        return OptionsResult(OptionsOutcome.PASSWORD_REFUSED, refusal=exc.reason)
    challenge = passkeys.new_challenge()

    def run(tx: Transaction) -> OptionsResult:
        row = tx.execute(_OPTIONS_SQL, {"challenge": challenge, "digest": code.digest}).fetchone()
        if row is None:
            # The account has a passkey, or the code went since the read: the spend tells which.
            return OptionsResult(OptionsOutcome.NOT_NEEDED)
        return OptionsResult(OptionsOutcome.OPTIONS, passkeys.registration_options(
            rp, user_id=row["id"], login=row["login_name"], display_name=row["display_name"],
            challenge=challenge,
        ))

    try:
        return db.command(run)
    except DatabaseError as exc:
        record_privilege_refusal(exc, holder.user_id, None)
        return OptionsResult(OptionsOutcome.UNAVAILABLE)


def set_password(
    db: Database, raw_code: object, new_password: object, *, rp: Optional[RelyingParty] = None,
    passkey: object = None, passkey_name: object = None, hasher: Optional[PasswordHasher] = None,
) -> SetResult:
    """Spend the setup code ``raw_code`` on ``new_password`` (``POST /api/account/setup``).

    ``passkey`` is the ``navigator.credentials.create`` answer to
    :func:`passkey_options`; an account without a passkey needs it.
    """
    result, user_id = _set_password(db, raw_code, new_password, rp=rp, answer=passkey,
                                    name=_passkey_name(passkey_name), hasher=hasher or passwords.default_hasher())
    if result.outcome is SetOutcome.SET:
        security_events.record(Event.PASSWORD_SETUP, Outcome.SUCCESS, actor=user_id,
                               reason=None if result.recovery_codes is None else "passkey_added")
    elif result.outcome is SetOutcome.PASSWORD_REFUSED:
        security_events.record(Event.PASSWORD_SETUP, Outcome.REFUSED, reason=result.refusal, actor=user_id)
    else:
        security_events.record(Event.PASSWORD_SETUP, Outcome.FAILURE, reason=result.outcome.value, actor=user_id)
    return result


_SESSION_SET_ATTEMPTS = 3


class _SessionsOutgrown(Exception):
    """The account gained a session after its sessions were locked; start again."""


def _passkey_name(value: object) -> str:
    if not isinstance(value, str):
        return passkeys.DEFAULT_NAME
    name = " ".join(value.split())
    if not name or len(name) > passkeys.MAX_NAME_CHARS or not name.isprintable():
        return passkeys.DEFAULT_NAME
    return name


def _register(
    tx: Transaction, user_id: str, challenge: Optional[bytes], rp: Optional[RelyingParty], answer: object, name: str,
) -> Union[SetOutcome, tuple[str, ...], None]:
    """The first passkey of a code spend, under the code row lock.

    ``None`` when the account has a passkey already; the recovery codes when
    this registered the first one; a refusal otherwise.
    """
    if tx.execute("SELECT 1 FROM prks.passkeys WHERE user_id = %s LIMIT 1", (user_id,)).fetchone() is not None:
        return None
    if answer is None:
        return SetOutcome.PASSKEY_REQUIRED
    if challenge is None or rp is None:
        return SetOutcome.PASSKEY_REFUSED
    try:
        new = passkeys.verify_registration(rp, challenge, answer)
    except PasskeyRefused:
        return SetOutcome.PASSKEY_REFUSED
    taken = tx.execute("SELECT 1 FROM prks.passkeys WHERE credential_id = %s", (new.credential_id,)).fetchone()
    if taken is not None:
        return SetOutcome.PASSKEY_REFUSED
    tx.execute(
        "INSERT INTO prks.passkeys (user_id, credential_id, public_key, sign_count, name)"
        " VALUES (%s, %s, %s, %s, %s)",
        (user_id, new.credential_id, new.public_key, new.sign_count, name),
    )
    return tuple(recovery_codes.replace(tx, user_id))


def _set_password(
    db: Database, raw_code: object, new_password: object, *, rp: Optional[RelyingParty], answer: object,
    name: str, hasher: PasswordHasher,
) -> tuple[SetResult, Optional[str]]:
    code = SetupCode.parse(raw_code)
    if code is None:
        return SetResult(SetOutcome.CODE_INVALID), None
    try:
        holder = _holder(db, code)
    except DatabaseError as exc:
        record_privilege_refusal(exc, None, None)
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

    def write(tx: Transaction) -> SetResult:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            locked = lock_user_sessions(tx, holder.user_id)
            user = tx.execute(_LOCK_USER_SQL, (holder.user_id,)).fetchone()
            if user is None:
                return SetResult(SetOutcome.CODE_INVALID)
            # A sign-in adds its session under the user row lock, so the set is closed now. A
            # session added before it is not locked, and waiting on it could deadlock.
            if not live_user_sessions(tx, holder.user_id) <= locked:
                raise _SessionsOutgrown()
            # Every password change deletes the code, so a code still here means the
            # password checked above is still current; a sign-in may only rehash it.
            locked = tx.execute(_LOCK_CODE_SQL, (holder.user_id, code.digest)).fetchone()
            if locked is None:
                return SetResult(SetOutcome.CODE_INVALID)
            live = tx.execute("SELECT %s > clock_timestamp() AS live", (locked["expires_at"],)).fetchone()
            if live is None or not live["live"]:
                return SetResult(SetOutcome.CODE_INVALID)
            challenge = locked["passkey_challenge"]
            registered = _register(tx, holder.user_id, None if challenge is None else bytes(challenge), rp, answer,
                                   name)
            if isinstance(registered, SetOutcome):
                # One answer per challenge; the code itself stays.
                tx.execute("UPDATE prks.account_setup_codes SET passkey_challenge = NULL WHERE user_id = %s",
                           (holder.user_id,))
                return SetResult(registered)
            revoke(tx.execute, holder.user_id)
            tx.execute("UPDATE prks.users SET password_hash = %s WHERE id = %s", (new_hash, holder.user_id))
            revoke_user_sessions(tx, holder.user_id)
            revoke_device_tokens(tx, holder.user_id)
            login_limiter.reset(tx, login_limiter.account_key(holder.login_key))
            login_limiter.reset(tx, login_limiter.reauth_key(holder.user_id))
            if user["had_password"]:  # a new account's first password is no reset
                account_notices.add(tx, holder.user_id, Notice.PASSWORD_RESET)
            return SetResult(SetOutcome.SET, recovery_codes=registered)

    for _attempt in range(_SESSION_SET_ATTEMPTS):
        try:
            return db.command(write), holder.user_id
        except _SessionsOutgrown:
            continue
        except DatabaseError as exc:
            record_privilege_refusal(exc, holder.user_id, None)
            break
    return SetResult(SetOutcome.UNAVAILABLE), holder.user_id
