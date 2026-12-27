"""A signed-in user's passkeys, recovery codes and step-up (#1782; ``docs/login-security.md`` "Passkeys").

- :func:`factors` lists the passkeys, how many recovery codes are left and
  how long the session's step-up still holds.
- :func:`begin_step_up` and :func:`step_up` are a passkey ceremony that
  marks the session stepped up (``prks.sessions.stepped_up_at``). The second
  step of a sign-in marks it too. Routes with ``step_up`` (backup download,
  restore, membership changes) and the changes below need a step-up within
  :data:`sessions.STEP_UP_WINDOW`.
- :func:`begin_add_passkey` and :func:`add_passkey` register another
  passkey; :func:`remove_passkey` deletes one, never the last;
  :func:`new_recovery_codes` replaces every recovery code. Each needs a
  step-up, checked again under the session row lock.
- :func:`rename_passkey` needs only a live session.

A ceremony's challenge is stored per session (``prks.session_ceremonies``)
and deleted, in its own transaction, by the first answer, so it is answered
at most once. Every write locks the session row, then the user row, then
the passkeys, the order of a sign-in and a password change. Nothing here
logs; results carry no challenge, key or code except the new recovery codes,
shown once.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime
from enum import Enum
from typing import Any, Callable, Optional, TypeVar, Union

from backend.db.database import Database, Transaction
from backend.db.errors import DatabaseError
from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.domain.identity import account_notices, passkeys, recovery_codes, sessions
from backend.domain.identity.account_notices import Notice
from backend.domain.identity.authorization import Refusal, record_privilege_refusal, record_refusal
from backend.domain.identity.login import stored_passkeys
from backend.domain.identity.passkeys import CEREMONY_TIMEOUT, PasskeyRefused, RelyingParty
from backend.domain.identity.sessions import DEFAULT_LIFETIME, STEP_UP_WINDOW, SessionLifetime, ValidSession
from backend.runtime import security_events
from backend.runtime.security_events import Event, Outcome

# A bound on stored keys per account; a person needs a few.
MAX_PASSKEYS = 20

STEP_UP = "step_up"
ADD_PASSKEY = "add_passkey"


class FactorOutcome(Enum):
    DONE = "done"
    NOT_AUTHENTICATED = "not_authenticated"  # the session ended, or its user is disabled
    STEP_UP_REQUIRED = "step_up_required"
    CEREMONY_EXPIRED = "ceremony_expired"  # no open ceremony of that kind, or it timed out; start again
    PASSKEY_REFUSED = "passkey_refused"
    NO_PASSKEY = "no_passkey"  # the account has no passkey to step up with
    NOT_FOUND = "not_found"  # no passkey of the user has that id
    LAST_PASSKEY = "last_passkey"
    TOO_MANY_PASSKEYS = "too_many_passkeys"
    INVALID_NAME = "invalid_name"
    RECOVERY_CODES_CHANGED = "recovery_codes_changed"  # not the set the request names: replaced already
    UNAVAILABLE = "unavailable"


_STATUS = {
    FactorOutcome.DONE: 200,
    FactorOutcome.NOT_AUTHENTICATED: 401,
    FactorOutcome.STEP_UP_REQUIRED: 403,
    FactorOutcome.CEREMONY_EXPIRED: 409,
    FactorOutcome.PASSKEY_REFUSED: 403,
    FactorOutcome.NO_PASSKEY: 409,
    FactorOutcome.NOT_FOUND: 404,
    FactorOutcome.LAST_PASSKEY: 409,
    FactorOutcome.TOO_MANY_PASSKEYS: 409,
    FactorOutcome.INVALID_NAME: 400,
    FactorOutcome.RECOVERY_CODES_CHANGED: 409,
    FactorOutcome.UNAVAILABLE: 503,
}


@dataclass(frozen=True)
class PasskeyInfo:
    passkey_id: uuid.UUID
    name: str
    created_at: datetime
    last_used_at: Optional[datetime]


@dataclass(frozen=True)
class Factors:
    passkeys: list[PasskeyInfo]
    recovery_codes_left: int
    recovery_codes_set: Optional[uuid.UUID]
    step_up_seconds_left: int


@dataclass(frozen=True)
class FactorResult:
    outcome: FactorOutcome
    options: Optional[dict[str, Any]] = None  # a ceremony's options for the browser
    passkey: Optional[PasskeyInfo] = None  # the added or renamed passkey
    recovery_codes: Optional[tuple[str, ...]] = None  # a new set, shown once
    recovery_codes_set: Optional[uuid.UUID] = None  # the id of that set
    login: Optional[str] = None  # whose set it is, for the copy the user saves
    step_up_seconds_left: Optional[int] = None

    @property
    def http_status(self) -> int:
        return _STATUS[self.outcome]


class _Refused(Exception):
    def __init__(self, outcome: FactorOutcome) -> None:
        super().__init__(outcome.value)
        self.outcome = outcome


def _seconds_left(stepped_up_at: Optional[datetime], now: datetime) -> int:
    if stepped_up_at is None:
        return 0
    return max(0, int((stepped_up_at + STEP_UP_WINDOW - now).total_seconds()))


_LOCK_SESSION_SQL = (
    f"SELECT {sessions.DEADLINE_SQL} AS deadline, stepped_up_at FROM prks.sessions "
    "WHERE id = %(id)s AND user_id = %(user_id)s AND library_id = %(library_id)s AND revoked_at IS NULL"
    " FOR NO KEY UPDATE"
)


def _session_params(session: ValidSession, lifetime: SessionLifetime) -> dict[str, Any]:
    return {"id": session.session_id, "user_id": session.user_id, "library_id": session.library_id,
            **sessions.limit_params(lifetime)}


def _lock(tx: Transaction, session: ValidSession, lifetime: SessionLifetime, *, step_up: bool) -> dict[str, Any]:
    """Lock the session row, then the user row; the user row. Raises :class:`_Refused`."""
    params = _session_params(session, lifetime)
    with enter_instance_scope(tx, InstanceScope.SESSION):
        locked = tx.execute(_LOCK_SESSION_SQL, params).fetchone()
    if locked is None:
        raise _Refused(FactorOutcome.NOT_AUTHENTICATED)
    user = tx.execute(
        "SELECT login_name, display_name FROM prks.users WHERE id = %s AND disabled_at IS NULL FOR UPDATE",
        (session.user_id,),
    ).fetchone()
    if user is None:
        raise _Refused(FactorOutcome.NOT_AUTHENTICATED)
    # A separate statement, so the clock is read after both lock waits.
    clock = tx.execute("SELECT clock_timestamp() AS now").fetchone()
    assert clock is not None
    if locked["deadline"] <= clock["now"]:
        raise _Refused(FactorOutcome.NOT_AUTHENTICATED)
    stepped_up_at = locked["stepped_up_at"]
    if step_up and (stepped_up_at is None or stepped_up_at + STEP_UP_WINDOW <= clock["now"]):
        raise _Refused(FactorOutcome.STEP_UP_REQUIRED)
    return dict(user)


T = TypeVar("T")


def _run(db: Database, session: ValidSession, fn: Callable[[Transaction], T]) -> Union[T, FactorResult]:
    try:
        return db.command(fn)
    except _Refused as exc:
        return FactorResult(exc.outcome)
    except DatabaseError as exc:
        return _unavailable(exc, session)


def _unavailable(exc: DatabaseError, session: ValidSession) -> FactorResult:
    record_privilege_refusal(exc, session.user_id, session.library_id)
    return FactorResult(FactorOutcome.UNAVAILABLE)


_FACTORS_SQL = """
SELECT id, name, created_at, last_used_at FROM prks.passkeys WHERE user_id = %s ORDER BY created_at, id
"""


def _info(row: Any) -> PasskeyInfo:
    return PasskeyInfo(row["id"], row["name"], row["created_at"], row["last_used_at"])


def factors(db: Database, session: ValidSession, *, lifetime: SessionLifetime = DEFAULT_LIFETIME) -> Optional[Factors]:
    """The user's passkeys and recovery codes left; ``None`` when the session is no longer live."""
    params = _session_params(session, lifetime)

    def read(tx: Transaction) -> Optional[Factors]:
        with enter_instance_scope(tx, InstanceScope.SESSION):
            row = tx.execute(
                f"SELECT {sessions.DEADLINE_SQL} > clock_timestamp() AS live, stepped_up_at, clock_timestamp() AS now"
                " FROM prks.sessions WHERE id = %(id)s AND user_id = %(user_id)s AND library_id = %(library_id)s"
                " AND revoked_at IS NULL", params,
            ).fetchone()
        if row is None or not row["live"]:
            return None
        keys = [_info(key) for key in tx.execute(_FACTORS_SQL, (session.user_id,))]
        return Factors(keys, recovery_codes.count(tx, session.user_id), recovery_codes.current_set(tx, session.user_id),
                       _seconds_left(row["stepped_up_at"], row["now"]))

    return db.query(read)


_STORE_CEREMONY_SQL = """
INSERT INTO prks.session_ceremonies (session_id, purpose, challenge, expires_at)
VALUES (%s, %s, %s, now() + make_interval(secs => %s))
ON CONFLICT (session_id) DO UPDATE
   SET purpose = EXCLUDED.purpose, challenge = EXCLUDED.challenge,
       created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at
"""


def _store_ceremony(tx: Transaction, session: ValidSession, purpose: str) -> bytes:
    challenge = passkeys.new_challenge()
    tx.execute(_STORE_CEREMONY_SQL, (session.session_id, purpose, challenge, CEREMONY_TIMEOUT.total_seconds()))
    return challenge


_TAKE_CEREMONY_SQL = """
DELETE FROM prks.session_ceremonies WHERE session_id = %s
RETURNING purpose, challenge, expires_at > clock_timestamp() AS live
"""


def _take_ceremony(db: Database, session: ValidSession, purpose: str) -> Optional[bytes]:
    """Delete the session's open ceremony, in its own transaction; its challenge when it is live and of ``purpose``."""
    row = db.command(lambda tx: tx.execute(_TAKE_CEREMONY_SQL, (session.session_id,)).fetchone())
    if row is None or not row["live"] or row["purpose"] != purpose:
        return None
    return bytes(row["challenge"])


def _credential_ids(tx: Transaction, user_id: str) -> list[bytes]:
    return [bytes(row["credential_id"]) for row in
            tx.execute("SELECT credential_id FROM prks.passkeys WHERE user_id = %s ORDER BY id", (user_id,))]


def _record(event: Event, result: FactorResult, session: ValidSession, *, target: object = None) -> FactorResult:
    if result.outcome is FactorOutcome.DONE:
        security_events.record(event, Outcome.SUCCESS, actor=session.user_id, target=target,
                               library=session.library_id)
    else:
        refused = result.outcome in (FactorOutcome.STEP_UP_REQUIRED, FactorOutcome.LAST_PASSKEY,
                                     FactorOutcome.TOO_MANY_PASSKEYS, FactorOutcome.RECOVERY_CODES_CHANGED)
        security_events.record(event, Outcome.REFUSED if refused else Outcome.FAILURE, reason=result.outcome.value,
                               actor=session.user_id, target=target, library=session.library_id)
    return result


_ACCESS_REFUSALS = {
    FactorOutcome.NOT_AUTHENTICATED: Refusal.NOT_AUTHENTICATED,
    FactorOutcome.STEP_UP_REQUIRED: Refusal.STEP_UP_REQUIRED,
}


def _record_access(result: FactorResult, session: ValidSession) -> FactorResult:
    """``access.refused`` for an operation that records no ``auth.*`` event of its own."""
    refusal = _ACCESS_REFUSALS.get(result.outcome)
    if refusal is not None:
        record_refusal(refusal, session.user_id, session.library_id)
    return result


def begin_step_up(db: Database, session: ValidSession, rp: RelyingParty, *,
                  lifetime: SessionLifetime = DEFAULT_LIFETIME) -> FactorResult:
    """The request options of a step-up for ``navigator.credentials.get``."""

    def write(tx: Transaction) -> FactorResult:
        _lock(tx, session, lifetime, step_up=False)
        ids = _credential_ids(tx, session.user_id)
        if not ids:
            return FactorResult(FactorOutcome.NO_PASSKEY)
        challenge = _store_ceremony(tx, session, STEP_UP)
        return FactorResult(FactorOutcome.DONE, options=passkeys.assertion_options(rp, challenge=challenge,
                                                                                   credential_ids=ids))

    return _record_access(_run(db, session, write), session)


def step_up(db: Database, session: ValidSession, rp: RelyingParty, answer: object, *,
            lifetime: SessionLifetime = DEFAULT_LIFETIME) -> FactorResult:
    """Check the passkey answer to the open step-up; a success marks the session stepped up."""
    return _record(Event.STEP_UP, _step_up(db, session, rp, answer, lifetime), session)


def _step_up(db: Database, session: ValidSession, rp: RelyingParty, answer: object,
             lifetime: SessionLifetime) -> FactorResult:
    try:
        challenge = _take_ceremony(db, session, STEP_UP)
    except DatabaseError as exc:
        return _unavailable(exc, session)
    if challenge is None:
        return FactorResult(FactorOutcome.CEREMONY_EXPIRED)

    def write(tx: Transaction) -> FactorResult:
        _lock(tx, session, lifetime, step_up=False)
        try:
            used = passkeys.verify_assertion(rp, challenge, session.user_id, stored_passkeys(tx, session.user_id),
                                             answer)
        except PasskeyRefused:
            return FactorResult(FactorOutcome.PASSKEY_REFUSED)
        tx.execute("UPDATE prks.passkeys SET sign_count = %s, last_used_at = now() WHERE id = %s",
                   (used.sign_count, used.passkey_id))
        with enter_instance_scope(tx, InstanceScope.SESSION):
            tx.execute("UPDATE prks.sessions SET stepped_up_at = clock_timestamp() WHERE id = %s AND library_id = %s",
                       (session.session_id, session.library_id))
        return FactorResult(FactorOutcome.DONE, step_up_seconds_left=int(STEP_UP_WINDOW.total_seconds()))

    return _run(db, session, write)


def begin_add_passkey(db: Database, session: ValidSession, rp: RelyingParty, name: object = None, *,
                      lifetime: SessionLifetime = DEFAULT_LIFETIME) -> FactorResult:
    """The creation options of another passkey for ``navigator.credentials.create``; needs a step-up.

    ``name`` is checked here too, so a refused name stops the registration
    before the authenticator makes a credential.
    """
    if _name(name) is None:
        return FactorResult(FactorOutcome.INVALID_NAME)

    def write(tx: Transaction) -> FactorResult:
        user = _lock(tx, session, lifetime, step_up=True)
        ids = _credential_ids(tx, session.user_id)
        if len(ids) >= MAX_PASSKEYS:
            return FactorResult(FactorOutcome.TOO_MANY_PASSKEYS)
        challenge = _store_ceremony(tx, session, ADD_PASSKEY)
        return FactorResult(FactorOutcome.DONE, options=passkeys.registration_options(
            rp, user_id=session.user_id, login=user["login_name"], display_name=user["display_name"],
            challenge=challenge, existing=ids,
        ))

    # The ceremony that follows records auth.passkey_add; a refusal here ends before it.
    return _record_access(_run(db, session, write), session)


def _name(raw: object) -> Optional[str]:
    """The trimmed name, :data:`passkeys.DEFAULT_NAME` for none, or ``None`` when it is refused."""
    if raw is None:
        return passkeys.DEFAULT_NAME
    if not isinstance(raw, str):
        return None
    name = raw.strip()
    if not name:
        return passkeys.DEFAULT_NAME
    if len(name) > passkeys.MAX_NAME_CHARS or not name.isprintable():
        return None
    return name


def add_passkey(db: Database, session: ValidSession, rp: RelyingParty, answer: object, name: object = None, *,
                lifetime: SessionLifetime = DEFAULT_LIFETIME) -> FactorResult:
    """Register the passkey of the answer to the open ceremony; needs a step-up."""
    result = _add_passkey(db, session, rp, answer, name, lifetime)
    return _record(Event.PASSKEY_ADD, result, session,
                   target=None if result.passkey is None else result.passkey.passkey_id)


def _add_passkey(db: Database, session: ValidSession, rp: RelyingParty, answer: object, raw_name: object,
                 lifetime: SessionLifetime) -> FactorResult:
    try:
        challenge = _take_ceremony(db, session, ADD_PASSKEY)
    except DatabaseError as exc:
        return _unavailable(exc, session)
    if challenge is None:
        return FactorResult(FactorOutcome.CEREMONY_EXPIRED)
    name = _name(raw_name)
    if name is None:
        return FactorResult(FactorOutcome.INVALID_NAME)

    def write(tx: Transaction) -> FactorResult:
        _lock(tx, session, lifetime, step_up=True)
        if len(stored_passkeys(tx, session.user_id)) >= MAX_PASSKEYS:
            return FactorResult(FactorOutcome.TOO_MANY_PASSKEYS)
        try:
            new = passkeys.verify_registration(rp, challenge, answer)
        except PasskeyRefused:
            return FactorResult(FactorOutcome.PASSKEY_REFUSED)
        if tx.execute("SELECT 1 FROM prks.passkeys WHERE credential_id = %s", (new.credential_id,)).fetchone():
            return FactorResult(FactorOutcome.PASSKEY_REFUSED)
        row = tx.execute(
            "INSERT INTO prks.passkeys (user_id, credential_id, public_key, sign_count, name)"
            " VALUES (%s, %s, %s, %s, %s) RETURNING id, name, created_at, last_used_at",
            (session.user_id, new.credential_id, new.public_key, new.sign_count, name),
        ).fetchone()
        account_notices.add(tx, session.user_id, Notice.PASSKEY_ADDED)
        return FactorResult(FactorOutcome.DONE, passkey=_info(row))

    return _run(db, session, write)


def rename_passkey(db: Database, session: ValidSession, passkey_id: uuid.UUID, name: object, *,
                   lifetime: SessionLifetime = DEFAULT_LIFETIME) -> FactorResult:
    """Give one of the user's passkeys another name."""
    new_name = _name(name) if isinstance(name, str) and name.strip() else None
    if new_name is None:
        return FactorResult(FactorOutcome.INVALID_NAME)

    def write(tx: Transaction) -> FactorResult:
        _lock(tx, session, lifetime, step_up=False)
        row = tx.execute(
            "UPDATE prks.passkeys SET name = %s WHERE id = %s AND user_id = %s"
            " RETURNING id, name, created_at, last_used_at",
            (new_name, passkey_id, session.user_id),
        ).fetchone()
        if row is None:
            return FactorResult(FactorOutcome.NOT_FOUND)
        return FactorResult(FactorOutcome.DONE, passkey=_info(row))

    return _record_access(_run(db, session, write), session)


def remove_passkey(db: Database, session: ValidSession, passkey_id: uuid.UUID, *,
                   lifetime: SessionLifetime = DEFAULT_LIFETIME) -> FactorResult:
    """Delete one of the user's passkeys, never the last one; needs a step-up."""

    def write(tx: Transaction) -> FactorResult:
        _lock(tx, session, lifetime, step_up=True)
        held = stored_passkeys(tx, session.user_id)
        if not any(key.passkey_id == passkey_id for key in held):
            return FactorResult(FactorOutcome.NOT_FOUND)
        if len(held) == 1:
            return FactorResult(FactorOutcome.LAST_PASSKEY)
        tx.execute("DELETE FROM prks.passkeys WHERE id = %s", (passkey_id,))
        account_notices.add(tx, session.user_id, Notice.PASSKEY_REMOVED)
        return FactorResult(FactorOutcome.DONE)

    return _record(Event.PASSKEY_REMOVE, _run(db, session, write), session, target=passkey_id)


def new_recovery_codes(db: Database, session: ValidSession, replaces: Optional[uuid.UUID], *,
                       lifetime: SessionLifetime = DEFAULT_LIFETIME) -> FactorResult:
    """Replace the set ``replaces`` (``None``: no code is left); the new set, shown once. Needs a step-up.

    Another current set refuses with ``RECOVERY_CODES_CHANGED``, so a repeated
    request never replaces the set its first delivery made.
    """

    def write(tx: Transaction) -> FactorResult:
        user = _lock(tx, session, lifetime, step_up=True)
        if recovery_codes.current_set(tx, session.user_id) != replaces:
            return FactorResult(FactorOutcome.RECOVERY_CODES_CHANGED)
        codes = tuple(recovery_codes.replace(tx, session.user_id))
        replaced = recovery_codes.current_set(tx, session.user_id)
        account_notices.add(tx, session.user_id, Notice.RECOVERY_CODES_REPLACED)
        return FactorResult(FactorOutcome.DONE, recovery_codes=codes, recovery_codes_set=replaced,
                            login=user["login_name"])

    return _record(Event.RECOVERY_CODES, _run(db, session, write), session)
