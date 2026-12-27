"""Password login (``docs/postgresql-architecture.md`` §9.3; L-ID-1 #626).

:func:`login` is the whole domain side of ``POST /api/login``
(:mod:`backend.api.session`). In order:

1. A login name or password that no account could have is refused at once
   (bootstrap refuses the same ones: :mod:`login_names`,
   :func:`passwords.usable_password`). That decision never reads the
   database, so it says nothing about which accounts exist.
2. A ``prks_login_device`` token is looked up. It counts as a known device
   only when it is younger than :data:`DEVICE_TOKEN_LIFETIME` and belongs to
   the account the login names; a stale, unknown, malformed or other
   account's token is ignored and the login is counted as any other.
3. The attempt is counted (:func:`login_limiter.count_attempt`): under
   ``dev:`` for a known device, otherwise under ``acct:`` and ``ip:``. Each
   upsert commits on its own, so an attempt over a limit is refused
   (``THROTTLED``) before any Argon2 work.
4. Exactly one Argon2id verification runs. An unknown login, a disabled
   account, an account without a password and a stored hash that is not a
   valid Argon2id hash all verify the password against a dummy hash made
   with the same parameters, so every refused login costs the same.
5. A correct password signs nobody in yet. One transaction rewrites the
   hash when its parameters are out of date and stores a waiting sign-in
   (``prks.pending_sign_ins``, :data:`passkeys.CEREMONY_TIMEOUT`, one use) with a new
   passkey challenge. The answer is ``PASSKEY_REQUIRED`` and the
   ``prks_sign_in`` cookie. An account without a passkey is refused
   (``PASSKEY_MISSING``): only a one-time code adds the first passkey. When
   there is no Library to sign in to nothing is stored (``NO_LIBRARY``,
   publicly ``invalid_credentials``). It re-reads the account under a row
   lock first: an account disabled since step 4 is refused, and when the hash
   changed (a concurrent login rehashed it, or the password was changed) the
   password is checked again against the new hash, outside the lock, before
   retrying.
6. :func:`finish` takes the waiting sign-in (deleted first, in its own
   transaction, so a refused answer cannot be replayed; that transaction
   also marks its login device used, so the ``sessions.prune`` job keeps the
   device while the answer is checked) and checks a passkey assertion or
   spends a recovery code. Under the account's row lock the stored hash must
   still be the one the password matched. A success raises
   the passkey's signature counter, resets the key that gated the attempt,
   replaces the presented device token, creates the session, revokes the
   browser's earlier session and reads what the answer shows, all in one
   transaction: a failure leaves the recovery code unspent. A refused second
   step keeps the attempt counted.

Results are stable codes (:class:`LoginOutcome`); :attr:`LoginResult.public_reason`
maps the ones that must look alike to callers (an invalid stored hash looks
like a wrong password, and so does a correct password that cannot sign in). Nothing here logs; no result, exception or ``repr``
carries a password, hash or token.
"""

from __future__ import annotations

import functools
import secrets
import threading
from dataclasses import dataclass, field, replace
from datetime import timedelta
from enum import Enum
from typing import Any, Optional, Union

from argon2 import PasswordHasher

from backend.db.database import Database, Transaction
from backend.db.errors import DatabaseError
from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.domain.identity import account_notices, login_limiter, login_names, passkeys, passwords, recovery_codes
from backend.domain.identity.account_notices import Notice, Notices
from backend.domain.identity.authorization import record_privilege_refusal
from backend.domain.identity.login_limiter import ClientAddress, LoginLimits
from backend.domain.identity.passkeys import PasskeyRefused, RelyingParty, StoredPasskey
from backend.domain.identity.secret_tokens import LoginDeviceToken, SignInToken
from backend.runtime import security_events
from backend.runtime.security_events import Event, Outcome
from backend.domain.identity.session_device import UNKNOWN_DEVICE, SessionDevice
from backend.domain.identity.sessions import (
    DEFAULT_LIFETIME,
    NewSession,
    SessionLifetime,
    create_session,
    lock_presented_session,
    revoke_session_id,
)

# The prks_login_device cookie lives one year; its row is valid as long.
DEVICE_TOKEN_LIFETIME = timedelta(days=365)


class LoginOutcome(Enum):
    SUCCEEDED = "succeeded"
    # Password correct: the sign-in waits for a passkey or a recovery code (:func:`finish`).
    PASSKEY_REQUIRED = "passkey_required"
    # Password correct, but the account has no passkey: only a one-time code adds one.
    PASSKEY_MISSING = "passkey_missing"
    SIGN_IN_EXPIRED = "sign_in_expired"  # no waiting sign-in for the cookie, or it timed out
    PASSKEY_REFUSED = "passkey_refused"  # the answer proves no passkey of the account; start again
    RECOVERY_CODE_INVALID = "recovery_code_invalid"  # not an unused recovery code; start again
    INVALID_CREDENTIALS = "invalid_credentials"  # unknown, disabled, no password, wrong password
    STORED_HASH_INVALID = "stored_hash_invalid"  # the account's hash cannot be verified
    THROTTLED = "throttled"  # over a limiter key; no password check ran
    NO_LIBRARY = "no_library"  # password correct, no Library to sign in to; nothing committed
    # Password correct, but the device token that gated the attempt was
    # consumed by a concurrent login or revoked before the commit; nothing committed.
    DEVICE_REPLACED = "device_replaced"
    UNAVAILABLE = "unavailable"  # the database failed; nothing of the login was committed


# What a caller outside the process may learn. Everything that could tell an
# existing account from a missing one collapses into ``invalid_credentials``.
_PUBLIC = {
    LoginOutcome.SUCCEEDED: ("signed_in", 200),
    LoginOutcome.PASSKEY_REQUIRED: ("passkey_required", 200),
    LoginOutcome.PASSKEY_MISSING: ("passkey_setup_required", 403),
    LoginOutcome.SIGN_IN_EXPIRED: ("sign_in_expired", 401),
    LoginOutcome.PASSKEY_REFUSED: ("passkey_refused", 401),
    LoginOutcome.RECOVERY_CODE_INVALID: ("recovery_code_invalid", 401),
    LoginOutcome.INVALID_CREDENTIALS: ("invalid_credentials", 401),
    LoginOutcome.STORED_HASH_INVALID: ("invalid_credentials", 401),
    LoginOutcome.THROTTLED: ("too_many_attempts", 429),
    # Not a distinct answer: it would confirm the password without a session.
    LoginOutcome.NO_LIBRARY: ("invalid_credentials", 401),
    LoginOutcome.DEVICE_REPLACED: ("invalid_credentials", 401),
    LoginOutcome.UNAVAILABLE: ("unavailable", 503),
}


@dataclass(frozen=True)
class PendingSignIn:
    """A sign-in that passed the password: ``token`` goes into the ``prks_sign_in`` cookie once.

    ``challenge`` and ``credential_ids`` make the passkey request options.
    """

    token: SignInToken
    challenge: bytes = field(repr=False)
    credential_ids: tuple[bytes, ...] = field(repr=False)


@dataclass(frozen=True)
class SignedInView:
    """What the sign-in answer shows of the new session, read in the transaction that made it."""

    login: str
    display_name: str
    library_name: str
    role: str
    epoch: int


@dataclass(frozen=True)
class LoginResult:
    """The outcome of one login attempt.

    ``pending`` is set only on ``PASSKEY_REQUIRED``. ``session`` and
    ``device_token`` are set only on ``SUCCEEDED``; the HTTP layer sets the
    token as the new ``prks_login_device`` cookie, since the old one no
    longer works, and ``view`` is what the answer shows of the session.
    ``recovery_codes_left`` is set after a recovery code. ``notices`` is
    set on ``SUCCEEDED``: the account's notices before this sign-in.
    ``retry_after_seconds`` and ``throttled_kind`` are set only on ``THROTTLED``.
    """

    outcome: LoginOutcome
    session: Optional[NewSession] = None
    device_token: Optional[LoginDeviceToken] = None
    retry_after_seconds: Optional[int] = None
    throttled_kind: Optional[str] = None
    pending: Optional[PendingSignIn] = None
    recovery_codes_left: Optional[int] = None
    view: Optional[SignedInView] = None
    notices: Optional[Notices] = None

    @property
    def public_reason(self) -> str:
        return _PUBLIC[self.outcome][0]

    @property
    def http_status(self) -> int:
        return _PUBLIC[self.outcome][1]


# --- the dummy hash --------------------------------------------------------------------

_DUMMY_LOCK = threading.Lock()
_DUMMY_HASHES: dict[tuple[object, ...], str] = {}

# The dummy hash for passwords.PARAMETERS, made once from 32 random bytes
# that were then discarded, so the first failed login of a process does no
# extra Argon2 work for it (a test pins it to PARAMETERS). Any other
# parameter set is made on first use; ``warm_dummy_hash`` does that ahead
# of serving.
_DEFAULT_DUMMY_HASH = (
    "$argon2id$v=19$m=65536,t=3,p=4$JJoNNXGxf6UhdoUt9NBnSQ$WdVJw+ykKi/MISTNG5hJVk31on9msFQQmBZPhEWwupg"
)


def _hasher_key(hasher: PasswordHasher) -> tuple[object, ...]:
    return (
        hasher.type,
        hasher.time_cost,
        hasher.memory_cost,
        hasher.parallelism,
        hasher.hash_len,
        hasher.salt_len,
    )


_DUMMY_HASHES[_hasher_key(PasswordHasher.from_parameters(passwords.PARAMETERS))] = _DEFAULT_DUMMY_HASH


def warm_dummy_hash(hasher: Optional[PasswordHasher] = None) -> None:
    """Make the dummy hash for ``hasher`` now, before any login is served."""
    dummy_hash(hasher or passwords.default_hasher())


def dummy_hash(hasher: PasswordHasher) -> str:
    """A hash of a random secret with ``hasher``'s parameters, made once per parameter set.

    Verifying a password against it costs what verifying against a real
    account's hash costs, and it matches no password.
    """
    key = _hasher_key(hasher)
    with _DUMMY_LOCK:
        stored = _DUMMY_HASHES.get(key)
        if stored is None:
            stored = hasher.hash(secrets.token_bytes(32))
            _DUMMY_HASHES[key] = stored
        return stored


def _burn(password: str, hasher: PasswordHasher) -> None:
    passwords.verify_password(dummy_hash(hasher), password, hasher=hasher)


# --- device tokens ---------------------------------------------------------------------

_TOUCH_DEVICE_SQL = """
UPDATE prks.login_device_tokens d
   SET last_used_at = now()
  FROM prks.users u
 WHERE d.token_sha256 = %(digest)s
   AND u.id = d.user_id
   AND u.login_key = %(login_key)s
   AND d.created_at > now() - make_interval(secs => %(lifetime_seconds)s)
RETURNING d.user_id
"""


def _known_device(
    db: Database, cookie: object, login_key: str
) -> Optional[LoginDeviceToken]:
    """The presented device token when it is valid for the account named; else ``None``."""
    token = LoginDeviceToken.parse(cookie)
    if token is None:
        return None
    row = db.command(
        lambda tx: tx.execute(
            _TOUCH_DEVICE_SQL,
            {
                "digest": token.digest,
                "login_key": login_key,
                "lifetime_seconds": DEVICE_TOKEN_LIFETIME.total_seconds(),
            },
        ).fetchone()
    )
    return token if row is not None else None


def issue_device_token(
    tx: Transaction, user_id: str, *, replacing: Optional[bytes] = None
) -> Optional[LoginDeviceToken]:
    """Store a new device token for ``user_id``, consuming the token whose digest is ``replacing`` and keeping its name.

    ``None``, with nothing written, when ``replacing`` is no longer stored
    (a concurrent login consumed it, or it was revoked): a token is consumed
    at most once, so it never gets two successors.
    """
    name = None
    if replacing is not None:
        consumed = tx.execute(
            "DELETE FROM prks.login_device_tokens WHERE token_sha256 = %s AND user_id = %s RETURNING name",
            (replacing, user_id),
        ).fetchone()
        if consumed is None:
            return None
        name = consumed["name"]
    token = LoginDeviceToken.new()
    tx.execute(
        "INSERT INTO prks.login_device_tokens (token_sha256, user_id, name) VALUES (%s, %s, %s)",
        (token.digest, user_id, name),
    )
    return token


def _device_name(tx: Transaction, digest: bytes) -> Optional[str]:
    row = tx.execute("SELECT name FROM prks.login_device_tokens WHERE token_sha256 = %s", (digest,)).fetchone()
    return None if row is None else row["name"]


def revoke_device_tokens(tx: Transaction, user_id: str) -> int:
    """Forget every login device of ``user_id`` (a password reset, a disabled account)."""
    return tx.execute(
        "DELETE FROM prks.login_device_tokens WHERE user_id = %s", (user_id,)
    ).rowcount


def prune_device_tokens(tx: Transaction, batch: int) -> tuple[int, int]:
    """Delete up to ``batch`` device tokens past their lifetime (the ``sessions.prune`` job).

    A token that a waiting sign-in names, or that a sign-in used within one
    ceremony, stays: its answer still consumes it. Storing a waiting sign-in
    and taking its answer both touch the token's row, and the DELETE checks
    the last use again, so a prune that cannot see either yet keeps the token.
    Returns the candidates read and the rows deleted; a sign-in may spend a candidate first.
    """
    return login_limiter.prune_counts(
        tx,
        "WITH candidates AS (SELECT d.token_sha256 FROM prks.login_device_tokens d"
        " WHERE d.created_at <= now() - make_interval(secs => %(lifetime)s)"
        " AND d.last_used_at <= now() - make_interval(secs => %(ceremony)s)"
        " AND NOT EXISTS (SELECT 1 FROM prks.pending_sign_ins p WHERE p.device_sha256 = d.token_sha256)"
        " ORDER BY d.created_at LIMIT %(batch)s),"
        " gone AS (DELETE FROM prks.login_device_tokens"
        " WHERE token_sha256 IN (SELECT token_sha256 FROM candidates)"
        " AND last_used_at <= now() - make_interval(secs => %(ceremony)s) RETURNING 1)"
        " SELECT (SELECT count(*) FROM candidates) AS candidates, (SELECT count(*) FROM gone) AS deleted",
        {"lifetime": DEVICE_TOKEN_LIFETIME.total_seconds(), "batch": batch,
         "ceremony": passkeys.CEREMONY_TIMEOUT.total_seconds()},
    )


# --- login -----------------------------------------------------------------------------


@dataclass(frozen=True)
class _Account:
    user_id: str
    password_hash: Optional[str]
    disabled: bool
    libraries: tuple[str, ...]  # its memberships, read with the account

    def library(self, library_id: Optional[str]) -> Optional[str]:
        """The Library to sign in to: ``library_id`` if a member, else the only membership."""
        if library_id is not None:
            return library_id if library_id in self.libraries else None
        return self.libraries[0] if len(self.libraries) == 1 else None


# The memberships come in the same query as the account, so a correct
# password for an account with no Library to sign in to is refused after
# the same work as a wrong one: no extra round trip tells them apart.
_ACCOUNT_SQL = """
SELECT u.id, u.password_hash, u.disabled_at IS NOT NULL AS disabled,
       coalesce(array_agg(m.library_id ORDER BY m.library_id)
                FILTER (WHERE m.library_id IS NOT NULL), '{}') AS libraries
  FROM prks.users u
  LEFT JOIN prks.library_memberships m ON m.user_id = u.id
 WHERE u.login_key = %s
 GROUP BY u.id
"""


def _account(db: Database, login_key: str) -> Optional[_Account]:
    def read(tx: Transaction) -> Any:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            return tx.execute(_ACCOUNT_SQL, (login_key,)).fetchone()

    row = db.query(read)
    if row is None:
        return None
    return _Account(row["id"], row["password_hash"], row["disabled"], tuple(row["libraries"]))


def _throttled_account(db: Database, login_key: str) -> Optional[str]:
    """The account a throttled attempt named, for the security record only; the answer never depends on it."""
    try:
        account = _account(db, login_key)
    except DatabaseError as exc:
        record_privilege_refusal(exc, None, None)
        return None
    return None if account is None else account.user_id


def _library_of(tx: Transaction, user_id: str, library_id: Optional[str]) -> Optional[str]:
    """The Library to sign in to: ``library_id`` if a member, else the only membership.

    The membership stays locked against removal until the session that
    references it exists. Membership changes lock a membership before its
    user, so a login takes this lock before the user row too.
    """
    with enter_instance_scope(tx, InstanceScope.SESSION):
        return _membership(tx, user_id, library_id)


def _membership(tx: Transaction, user_id: str, library_id: Optional[str]) -> Optional[str]:
    if library_id is not None:
        row = tx.execute(
            "SELECT library_id FROM prks.library_memberships WHERE user_id = %s AND library_id = %s FOR KEY SHARE",
            (user_id, library_id),
        ).fetchone()
        return None if row is None else row["library_id"]
    rows = tx.execute(
        "SELECT library_id FROM prks.library_memberships WHERE user_id = %s ORDER BY library_id LIMIT 2"
        " FOR KEY SHARE",
        (user_id,),
    ).fetchall()
    return rows[0]["library_id"] if len(rows) == 1 else None


@dataclass(frozen=True)
class _HashChanged:
    """The account's hash is no longer the one the password was checked against."""

    current: str = field(repr=False)


# A hash that keeps changing under a login (each change needs one more
# Argon2 check) ends it as UNAVAILABLE after this many tries.
_SUCCESS_TRIES = 3


def _succeed(
    tx: Transaction,
    *,
    account: _Account,
    verified_hash: str,
    gating_key: str,
    device: Optional[LoginDeviceToken],
    new_hash: Optional[str],
    library_id: Optional[str],
) -> Union[LoginResult, _HashChanged]:
    library = _library_of(tx, account.user_id, library_id)
    current = tx.execute(
        "SELECT password_hash FROM prks.users WHERE id = %s AND disabled_at IS NULL FOR UPDATE",
        (account.user_id,),
    ).fetchone()
    if current is None or current["password_hash"] is None:
        # Disabled, deleted or without a password since the check.
        return LoginResult(LoginOutcome.INVALID_CREDENTIALS)
    if current["password_hash"] != verified_hash:
        # A concurrent login rehashed it, or the password was changed: the
        # caller checks the password against the new hash, outside this lock.
        return _HashChanged(current["password_hash"])
    if library is None:
        # No session, so nothing a correct password earns: the count stays,
        # no device token is issued, and callers see invalid_credentials.
        return LoginResult(LoginOutcome.NO_LIBRARY)
    credential_ids = tuple(
        bytes(row["credential_id"]) for row in tx.execute(
            "SELECT credential_id FROM prks.passkeys WHERE user_id = %s ORDER BY id", (account.user_id,)
        )
    )
    if not credential_ids:
        # The password never signs in alone, and never adds the first passkey.
        return LoginResult(LoginOutcome.PASSKEY_MISSING)
    stored = verified_hash
    if new_hash is not None:
        tx.execute("UPDATE prks.users SET password_hash = %s WHERE id = %s", (new_hash, account.user_id))
        stored = new_hash
    # The limiter count stays until the second step: a correct password earns nothing yet.
    token = SignInToken.new()
    challenge = passkeys.new_challenge()
    if device is not None:
        # A concurrent prune that has not seen the waiting sign-in rechecks this row and keeps it.
        tx.execute("UPDATE prks.login_device_tokens SET last_used_at = clock_timestamp() WHERE token_sha256 = %s",
                   (device.digest,))
    tx.execute(
        "WITH missed AS (DELETE FROM prks.pending_sign_ins WHERE user_id = %s AND expires_at <= clock_timestamp()"
        " RETURNING user_id, expires_at) " + account_notices.MISSED_SECOND_STEPS_SQL,
        (account.user_id,),
    )
    tx.execute(
        "INSERT INTO prks.pending_sign_ins"
        " (token_sha256, user_id, challenge, password_hash, gating_key, device_sha256, expires_at)"
        " VALUES (%s, %s, %s, %s, %s, %s, clock_timestamp() + make_interval(secs => %s))",
        (token.digest, account.user_id, challenge, stored, gating_key,
         None if device is None else device.digest, passkeys.CEREMONY_TIMEOUT.total_seconds()),
    )
    return LoginResult(LoginOutcome.PASSKEY_REQUIRED, pending=PendingSignIn(token, challenge, credential_ids))


@dataclass(frozen=True)
class _Gate:
    """A counted attempt: the presented device (if valid) and the key that gated it."""

    device: Optional[LoginDeviceToken]
    key: str


def _gate(
    db: Database, login_key: str, client: ClientAddress, device_cookie: object, limits: LoginLimits
) -> Union[_Gate, LoginResult]:
    """Count the attempt (step 2 and 3); a ``LoginResult`` when it is throttled."""
    device = _known_device(db, device_cookie, login_key)
    if device is not None:
        gate = _Gate(device, login_limiter.device_key(device.digest))
        keys = [gate.key]
    else:
        gate = _Gate(None, login_limiter.account_key(login_key))
        keys = [gate.key, client.key]
    throttled = login_limiter.count_attempt(db, keys, limits)
    if throttled is None:
        return gate
    return LoginResult(
        LoginOutcome.THROTTLED,
        retry_after_seconds=throttled.retry_after_seconds,
        throttled_kind=throttled.kind,
    )


def _refusal(stored: str, password: str, hasher: PasswordHasher) -> Optional[LoginResult]:
    """One Argon2id check of ``password``; ``None`` when it matches ``stored``."""
    try:
        if passwords.verify_password(stored, password, hasher=hasher):
            return None
    except passwords.PasswordHashInvalid:
        _burn(password, hasher)
        return LoginResult(LoginOutcome.STORED_HASH_INVALID)
    return LoginResult(LoginOutcome.INVALID_CREDENTIALS)


def _commit(
    db: Database,
    account: _Account,
    stored: str,
    password: str,
    hasher: PasswordHasher,
    gate: _Gate,
    library_id: Optional[str],
) -> LoginResult:
    """Step 5 for a password just verified against ``stored``; retried when the hash changes."""
    # Argon2 work (checks and rehashes) stays outside the transaction so the
    # account row is never locked for the length of an Argon2 call.
    for _ in range(_SUCCESS_TRIES):
        new_hash = (
            passwords.hash_password(password, hasher=hasher)
            if passwords.needs_rehash(stored, hasher=hasher)
            else None
        )
        try:
            outcome = db.command(
                functools.partial(
                    _succeed,
                    account=account,
                    verified_hash=stored,
                    gating_key=gate.key,
                    device=gate.device,
                    new_hash=new_hash,
                    library_id=library_id,
                )
            )
        except DatabaseError as exc:
            record_privilege_refusal(exc, account.user_id, library_id)
            return LoginResult(LoginOutcome.UNAVAILABLE)
        if isinstance(outcome, LoginResult):
            return outcome
        stored = outcome.current
        refused = _refusal(stored, password, hasher)
        if refused is not None:
            return refused
    return LoginResult(LoginOutcome.UNAVAILABLE)


def login(
    db: Database,
    login_name: object,
    password: object,
    *,
    client: ClientAddress,
    device_cookie: object = None,
    library_id: Optional[str] = None,
    limits: Optional[LoginLimits] = None,
    hasher: Optional[PasswordHasher] = None,
) -> LoginResult:
    """Check the password of one sign-in and, when it is right, start the passkey step (:func:`finish`).

    ``client`` is the resolved address (:meth:`ClientAddress.resolve`);
    ``device_cookie`` the raw ``prks_login_device`` cookie value, if any;
    ``library_id`` the Library asked for (default: the account's only one).
    A correct password never signs in alone: it ends in ``PASSKEY_REQUIRED``
    with a waiting sign-in, or ``PASSKEY_MISSING``.
    """
    result, actor = _attempt(db, login_name, password, client, device_cookie, library_id, limits,
                             hasher or passwords.default_hasher())
    if result.outcome is LoginOutcome.PASSKEY_REQUIRED:
        pass  # not signed in yet: :func:`finish` records the sign-in
    elif result.outcome is LoginOutcome.THROTTLED:
        security_events.record(Event.SIGN_IN, Outcome.REFUSED, reason=f"throttled_{result.throttled_kind}",
                               actor=actor)
    else:
        security_events.record(Event.SIGN_IN, Outcome.FAILURE, reason=result.outcome.value, actor=actor)
    return result


def _attempt(
    db: Database,
    login_name: object,
    password: object,
    client: ClientAddress,
    device_cookie: object,
    library_id: Optional[str],
    limits: Optional[LoginLimits],
    hasher: PasswordHasher,
) -> tuple[LoginResult, Optional[str]]:
    """:func:`login` and the account id it acted for, when the login name named one."""
    login_key = login_names.login_key(login_name)
    if login_key is None or not passwords.usable_password(password):
        return LoginResult(LoginOutcome.INVALID_CREDENTIALS), None
    try:
        gate = _gate(db, login_key, client, device_cookie, limits or LoginLimits())
        if isinstance(gate, LoginResult):
            return gate, _throttled_account(db, login_key)
        account = _account(db, login_key)
    except DatabaseError as exc:
        record_privilege_refusal(exc, None, library_id)
        return LoginResult(LoginOutcome.UNAVAILABLE), None

    if account is None or account.disabled or account.password_hash is None:
        _burn(password, hasher)
        _count_failure(db, login_key)
        return LoginResult(LoginOutcome.INVALID_CREDENTIALS), None if account is None else account.user_id
    stored = account.password_hash
    result = _refusal(stored, password, hasher)
    if result is None and account.library(library_id) is None:
        result = LoginResult(LoginOutcome.NO_LIBRARY)
    if result is None:
        result = _commit(db, account, stored, password, hasher, gate, library_id)
    if result.outcome in _PASSWORD_STEP_REFUSALS:
        _count_failure(db, login_key)
    return result, account.user_id


# The refusals at the password step, also those found again under the account lock.
_PASSWORD_STEP_REFUSALS = frozenset({
    LoginOutcome.INVALID_CREDENTIALS, LoginOutcome.STORED_HASH_INVALID, LoginOutcome.NO_LIBRARY,
    LoginOutcome.PASSKEY_MISSING,
})


def _count_failure(db: Database, login_key: str) -> None:
    """The holder's notice of a refused sign-in; a failure to store it never changes the answer.

    Every refusal at the password step writes it once, so a right password
    without a Library costs the same database work as a wrong one.
    """
    try:
        db.command(lambda tx: account_notices.add_failed_sign_in(tx, login_key))
    except DatabaseError as exc:
        record_privilege_refusal(exc, None, None)


# --- the second step ---------------------------------------------------------------------


@dataclass(frozen=True)
class _Pending:
    user_id: str
    challenge: bytes = field(repr=False)
    password_hash: str = field(repr=False)
    gating_key: str
    device_digest: Optional[bytes] = field(repr=False)


_TAKE_PENDING_SQL = """
DELETE FROM prks.pending_sign_ins
 WHERE token_sha256 = %s
RETURNING user_id, challenge, password_hash, gating_key, device_sha256, expires_at,
          expires_at > clock_timestamp() AS live
"""


_LOCK_PENDING_USER_SQL = (
    "SELECT 1 FROM prks.users u JOIN prks.pending_sign_ins p ON p.user_id = u.id"
    " WHERE p.token_sha256 = %s FOR KEY SHARE OF u"
)


def _take_pending(db: Database, token: SignInToken) -> Optional[_Pending]:
    """Delete the waiting sign-in ``token`` names, in its own transaction; it when it was still live.

    The deletion commits whatever the answer proves, so one challenge gets one answer.
    """
    def take(tx: Transaction) -> Any:
        # User row before waiting row: a sign-in holds the user row while it deletes expired waits.
        tx.execute(_LOCK_PENDING_USER_SQL, (token.digest,))
        row = tx.execute(_TAKE_PENDING_SQL, (token.digest,)).fetchone()
        if row is not None and row["live"] and row["device_sha256"] is not None:
            # The prune keeps a token used within one ceremony, so the answer can still consume it.
            tx.execute("UPDATE prks.login_device_tokens SET last_used_at = clock_timestamp() WHERE token_sha256 = %s",
                       (row["device_sha256"],))
        if row is not None and not row["live"]:
            account_notices.add(tx, row["user_id"], Notice.SECOND_STEP_MISSED, row["expires_at"])
        return row

    row = db.command(take)
    if row is None or not row["live"]:
        return None
    device = row["device_sha256"]
    return _Pending(row["user_id"], bytes(row["challenge"]), row["password_hash"], row["gating_key"],
                    None if device is None else bytes(device))


_PASSKEYS_SQL = (
    "SELECT id, credential_id, public_key, sign_count FROM prks.passkeys WHERE user_id = %s ORDER BY id FOR UPDATE"
)


def stored_passkeys(tx: Transaction, user_id: str) -> list[StoredPasskey]:
    """The passkeys of ``user_id``, locked against a concurrent counter update or removal."""
    return [
        StoredPasskey(row["id"], bytes(row["credential_id"]), bytes(row["public_key"]), row["sign_count"])
        for row in tx.execute(_PASSKEYS_SQL, (user_id,))
    ]


def _second_factor(
    tx: Transaction, pending: _Pending, *, rp: Optional[RelyingParty], answer: object,
    recovery_code: Optional[str],
) -> Union[LoginResult, int, None]:
    """Check the answer under the user row lock: a ``LoginResult`` refusal, recovery codes left, or ``None``."""
    if recovery_code is not None:
        left = recovery_codes.spend(tx, pending.user_id, recovery_code)
        return LoginResult(LoginOutcome.RECOVERY_CODE_INVALID) if left is None else left
    assert rp is not None
    try:
        used = passkeys.verify_assertion(rp, pending.challenge, pending.user_id,
                                         stored_passkeys(tx, pending.user_id), answer)
    except PasskeyRefused:
        return LoginResult(LoginOutcome.PASSKEY_REFUSED)
    tx.execute(
        "UPDATE prks.passkeys SET sign_count = %s, last_used_at = now() WHERE id = %s",
        (used.sign_count, used.passkey_id),
    )
    return None


_VIEW_SQL = (
    "SELECT u.login_name, u.display_name, l.name AS library_name, m.role, l.epoch FROM prks.library_memberships m"
    " JOIN prks.libraries l ON l.id = m.library_id JOIN prks.users u ON u.id = m.user_id"
    " WHERE m.library_id = %s AND m.user_id = %s"
)


def _finish(
    tx: Transaction, *, pending: _Pending, rp: Optional[RelyingParty], answer: object,
    recovery_code: Optional[str], library_id: Optional[str], lifetime: SessionLifetime,
    earlier_session: object, device: SessionDevice,
) -> LoginResult:
    # Sessions lock before the user row, as in a password change. The browser's earlier session ends only on success.
    earlier = lock_presented_session(tx, earlier_session)
    library = _library_of(tx, pending.user_id, library_id)
    current = tx.execute(
        "SELECT password_hash FROM prks.users WHERE id = %s AND disabled_at IS NULL FOR UPDATE",
        (pending.user_id,),
    ).fetchone()
    if current is None or current["password_hash"] != pending.password_hash:
        # Disabled, or the password changed since the first step.
        return LoginResult(LoginOutcome.INVALID_CREDENTIALS)
    if library is None:
        return LoginResult(LoginOutcome.NO_LIBRARY)
    checked = _second_factor(tx, pending, rp=rp, answer=answer, recovery_code=recovery_code)
    if isinstance(checked, LoginResult):
        account_notices.add(tx, pending.user_id, Notice.SECOND_STEP_MISSED)
        return checked
    # Read before this sign-in adds its own notice: the answer shows what happened since the last one.
    notices = account_notices.read(tx, pending.user_id)
    known_elsewhere = pending.device_digest is None and tx.execute(
        "SELECT 1 FROM prks.login_device_tokens WHERE user_id = %s"
        " AND created_at > now() - make_interval(secs => %s) LIMIT 1",
        (pending.user_id, DEVICE_TOKEN_LIFETIME.total_seconds()),
    ).fetchone() is not None
    token = issue_device_token(tx, pending.user_id, replacing=pending.device_digest)
    if token is None:
        # The device that gated the attempt is gone: undo the counter update or the spent code too.
        raise _DeviceGone()
    login_limiter.reset(tx, pending.gating_key)
    device = replace(device, name=_device_name(tx, token.digest), token_digest=token.digest)
    session = create_session(tx, user_id=pending.user_id, library_id=library, lifetime=lifetime, stepped_up=True,
                             device=device)
    if earlier is not None:
        revoke_session_id(tx, earlier)
    # Read here, so a failure rolls back the spent recovery code with the session it would have made.
    with enter_instance_scope(tx, InstanceScope.SESSION):
        row = tx.execute(_VIEW_SQL, (library, pending.user_id)).fetchone()
    if row is None:  # pragma: no cover - the membership and user rows are locked above
        raise RuntimeError("signed-in view lost its rows")
    view = SignedInView(row["login_name"], row["display_name"], row["library_name"], row["role"], row["epoch"])
    if known_elsewhere:
        # A first browser of a new account is no surprise; another browser of a used one may be.
        account_notices.add(tx, pending.user_id, Notice.NEW_DEVICE)
    return LoginResult(LoginOutcome.SUCCEEDED, session=session, device_token=token, recovery_codes_left=checked,
                       view=view, notices=notices)


class _DeviceGone(Exception):
    """The login device the first step presented was consumed or revoked since."""


def finish(
    db: Database,
    sign_in_cookie: object,
    *,
    rp: Optional[RelyingParty] = None,
    passkey_answer: object = None,
    recovery_code: Optional[object] = None,
    library_id: Optional[str] = None,
    lifetime: SessionLifetime = DEFAULT_LIFETIME,
    earlier_session: object = None,
    device: SessionDevice = UNKNOWN_DEVICE,
) -> LoginResult:
    """The second step of a sign-in: a passkey answer (with ``rp``) or a recovery code.

    ``earlier_session`` is this browser's session cookie: a success revokes it.

    The waiting sign-in ends at the first answer, right or wrong: a refused
    one starts again at the password, which the limiter counts. A right one
    commits what step 6 of the module notes describes, and a recovery code is spent.
    """
    result, actor = _finish_attempt(db, sign_in_cookie, rp, passkey_answer, recovery_code, library_id, lifetime,
                                    earlier_session, device)
    method = "recovery_code" if recovery_code is not None else "passkey"
    if result.outcome is LoginOutcome.SUCCEEDED:
        assert result.session is not None
        security_events.record(Event.SIGN_IN, Outcome.SUCCESS, reason=method, actor=actor,
                               library=result.session.library_id)
    else:
        security_events.record(Event.SIGN_IN, Outcome.FAILURE, reason=result.outcome.value, actor=actor)
    return result


def _finish_attempt(
    db: Database, sign_in_cookie: object, rp: Optional[RelyingParty], passkey_answer: object,
    recovery_code: Optional[object], library_id: Optional[str], lifetime: SessionLifetime,
    earlier_session: object, device: SessionDevice,
) -> tuple[LoginResult, Optional[str]]:
    token = SignInToken.parse(sign_in_cookie)
    if token is None:
        return LoginResult(LoginOutcome.SIGN_IN_EXPIRED), None
    if recovery_code is not None and not isinstance(recovery_code, str):
        recovery_code = ""
    try:
        pending = _take_pending(db, token)
    except DatabaseError as exc:
        record_privilege_refusal(exc, None, library_id)
        return LoginResult(LoginOutcome.UNAVAILABLE), None
    if pending is None:
        return LoginResult(LoginOutcome.SIGN_IN_EXPIRED), None
    try:
        return db.command(functools.partial(
            _finish, pending=pending, rp=rp, answer=passkey_answer, recovery_code=recovery_code,
            library_id=library_id, lifetime=lifetime, earlier_session=earlier_session, device=device,
        )), pending.user_id
    except _DeviceGone:
        return LoginResult(LoginOutcome.DEVICE_REPLACED), pending.user_id
    except DatabaseError as exc:
        record_privilege_refusal(exc, pending.user_id, library_id)
        return LoginResult(LoginOutcome.UNAVAILABLE), None


def prune_pending_sign_ins(tx: Transaction, batch: int) -> tuple[int, int]:
    """Delete up to ``batch`` waiting sign-ins past their time (the ``sessions.prune`` job).

    Each one deleted had the right password and no second step: its account
    gets a notice. Returns the candidates read and the rows deleted; a second
    step may end a candidate first. The user rows are locked before the
    deletion, in the order of a sign-in that holds its user row and deletes
    that user's expired waits.
    """
    return login_limiter.prune_counts(
        tx,
        "WITH candidates AS (SELECT p.token_sha256 FROM prks.pending_sign_ins p"
        " JOIN prks.users u ON u.id = p.user_id"
        " WHERE p.expires_at <= now() ORDER BY p.expires_at LIMIT %(batch)s FOR KEY SHARE OF u),"
        " missed AS (DELETE FROM prks.pending_sign_ins"
        " WHERE token_sha256 IN (SELECT token_sha256 FROM candidates) RETURNING user_id, expires_at),"
        " noticed AS (" + account_notices.MISSED_SECOND_STEPS_SQL + ")"
        " SELECT (SELECT count(*) FROM candidates) AS candidates, (SELECT count(*) FROM missed) AS deleted",
        {"batch": batch},
    )
