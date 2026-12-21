"""Accounts and Library membership (#1791; ``docs/login-security.md`` "Accounts and members").

The one owner of every change to who may use a Library: create an account,
change a member's role, remove a member, disable and re-enable an account.
Two callers reach it:

- the Library owner, through ``/api/members`` (:mod:`backend.api.members`):
  each command is an ``ADMIN_LIBRARY`` :func:`library_command` of the
  Library the owner's session serves, epoch-fenced, and acts only on that
  Library's members. Its statements run under that Library's row-level
  security; only the check for another membership reads across Libraries;
- the host operator, through ``prks admin`` (:mod:`backend.domain.identity.admin`):
  one transaction in instance scope, as every host admin command, for
  recovery (promote an owner, add an existing account to a Library,
  re-enable an account).

**Rules.**

- A Library keeps at least one owner who can sign in: enabled, with a
  password. Demoting, removing or disabling the last one is refused
  (``last_owner``). An owner who has not set a password yet does not count.
- An owner acts only on members of their own Library. Any other account id
  is ``not_found``, the same answer as an id that exists nowhere.
- An account belongs to one person across every Library, so the owner of
  one Library does not disable, re-enable or issue a password code for an
  account that also belongs to another Library (``account_shared``); the
  host operator does. An owner never disables their own account
  (``own_account``).
- An account the owner creates has no password. The owner gets a one-time
  setup code for it (:mod:`setup_codes`) and hands it over; only the holder
  chooses the password. The owner can replace an unused code. A code is
  never stored in the request ledger: a replayed request answers without it.
- A member who forgot their password gets a new code the same way. Issuing
  it changes nothing else: the current password, sessions and login devices
  stay valid until the holder spends the code. The owner never issues a code
  for their own account.
- Adding an account to another Library deletes its setup code: a code one
  Library's owner holds never opens another Library.

**Access shrinks in the same transaction.** A demotion revokes the member's
sessions in this Library; a removal deletes the membership, and with it its
sessions (the foreign key cascades); a disable revokes every session of the
account and forgets its login devices and its setup code. When a removal
leaves the account with no Library, its login devices and setup code go
too. Re-enabling an account revives nothing: earlier sessions stay revoked.
Authorization reads the role, the membership and the account in each
transaction (:mod:`authorization`), so a request that runs after the commit
is refused, and one that holds its locks makes the change wait for it.

**Lock order.** Every command locks the Library row (``FOR NO KEY UPDATE``)
first, then, in one id-ordered set, the asking session and the target
account's unrevoked sessions in that Library, then the target's membership
row, then authorizes, then locks the user row, the login devices and the
setup code row: the order a password write, a sign-in and a code spend
take. The membership comes before authorization, because authorization
locks the asker's user row and a sign-in locks the membership before the
user row. A sign-in and a password change take the membership
``FOR KEY SHARE`` to add a session, so a locked membership closes the
session set of its Library: right after that lock a command checks that
no session was added since it locked them, and starts again if one was.
The operator's disable locks the row of every Library the account belongs
to, then all its sessions, then the user row; a session or membership
added before the user row lock makes it start again. Writers that end sessions across the
instance lock them in id order too, so the asking session is never locked
after a target session. The Library row lock makes membership changes of
one Library run one at a time: two owners demoting each other never
deadlock, and the last-owner count cannot race. Content commands share the
Library row, so they wait only for this short transaction. A role change
and a removal take a share lock on the user row, the lock authorization
takes for the acting owner, so owners of two Libraries acting on each other
never wait on each other's account. Two removals of one account lock its
login devices and setup code, which the last of them deletes. A change that
reaches the account itself (disable, enable, a setup code, a new
membership) takes the user row for update, so the account's roles and
memberships stay as they are. An owner's such change first refuses a
shared account under the share lock, and takes the user row for update
only for an account of this Library alone.

Nothing here logs. Security events go through :mod:`backend.runtime.security_events`
after the transaction: the outcome, the fixed reason, and only the ids the
command found.
"""

from __future__ import annotations

import secrets
from collections.abc import Callable, Collection, Mapping
from contextlib import AbstractContextManager, nullcontext
from dataclasses import dataclass
from typing import Any, LiteralString, Optional, TypeVar

import psycopg
from psycopg.rows import DictRow

from backend.db.database import Database, Transaction
from backend.db.errors import DatabaseError
from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.domain.identity import account_notices, login_names, sessions, setup_codes
from backend.domain.identity.account_notices import Notice
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import (
    LibraryScope,
    library_command,
    library_query,
)
from backend.domain.identity.request_context import RequestContext
from backend.domain.identity.setup_codes import IssuedCode
from backend.domain.request_outcomes import RequestKey, keyed
from backend.runtime import security_events
from backend.runtime.security_events import Event, Outcome

ROLES = ("owner", "editor", "reader")
_RANK = {"reader": 0, "editor": 1, "owner": 2}
MAX_NAME_CHARS = 200
# A membership command starts again when the account joined a Library or gained a session meanwhile.
_ATTEMPTS = 3

T = TypeVar("T")
Run = Callable[..., psycopg.Cursor[DictRow]]


class MemberRefused(Exception):
    """A refused change; nothing was written."""

    def __init__(self, code: str, status: int, field: Optional[str] = None) -> None:
        super().__init__(code)
        self.code = code
        self.status = status
        self.field = field


def _invalid(field: str) -> MemberRefused:
    return MemberRefused("invalid_request", 400, field)


NOT_FOUND = "not_found"
NO_LIBRARY = "no_library"
LOGIN_TAKEN = "login_taken"
LAST_OWNER = "last_owner"
OWN_ACCOUNT = "own_account"
ACCOUNT_SHARED = "account_shared"
ACCOUNT_DISABLED = "account_disabled"
MEMBERSHIP_CHANGED = "membership_changed"
# A loopback-owner testing instance acts as its one owner and refuses to start with several.
ONE_OWNER = "one_owner"


def _refused(code: str) -> MemberRefused:
    return MemberRefused(code, 404 if code in (NOT_FOUND, NO_LIBRARY) else 409)


def _name(value: object, field: str, *, required: bool) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise _invalid(field)
    text = value.strip()
    if (required and not text) or len(text) > MAX_NAME_CHARS or "\x00" in text:
        raise _invalid(field)
    return text


def _role(value: object, *, one_owner: bool = False) -> str:
    if value not in ROLES:
        raise _invalid("role")
    assert isinstance(value, str)
    if one_owner and value == "owner":
        raise _refused(ONE_OWNER)
    return value


# --- the audit record ---------------------------------------------------------------------


@dataclass
class _Audit:
    """What a command found: only these ids reach its security event."""

    target: Optional[str] = None
    library: Optional[str] = None
    reason: Optional[str] = None  # of a success


def _audited(event: Event, actor: Optional[str], audit: _Audit, fn: Callable[[], T], *,
             quiet: Callable[[], bool] = lambda: False) -> T:
    """``fn()``, with one event for its outcome; ``quiet()`` true records none (a replayed request)."""

    def record(outcome: Outcome, reason: Optional[str] = None) -> None:
        security_events.record(event, outcome, reason=reason, actor=actor, target=audit.target,
                               library=audit.library)

    try:
        result = fn()
    except MemberRefused as exc:
        record(Outcome.REFUSED, exc.code)
        raise
    except DatabaseError:
        record(Outcome.FAILURE, "unavailable")
        raise
    if not quiet():
        record(Outcome.SUCCESS, audit.reason)
    return result


# --- the rows -----------------------------------------------------------------------------


InLibrary = Callable[[LiteralString, Mapping[str, Any], str], psycopg.Cursor[DictRow]]


@dataclass(frozen=True)
class _Rows:
    """How a command reaches the rows.

    ``in_library(query, params, library_id)`` runs a statement on a
    Library-scoped table with ``%(library_id)s`` bound to that Library; the
    owner's binds only the Library the owner serves. ``run`` is for tables
    without a Library column; ``across()`` widens ``run`` to every Library
    for one block.
    """

    in_library: InLibrary
    run: Run
    across: Callable[[], AbstractContextManager[Any]]


_LOCK_LIBRARY_SQL: LiteralString = "SELECT 1 FROM prks.libraries WHERE id = %(library_id)s FOR NO KEY UPDATE"
_LOCK_SESSIONS_SQL: LiteralString = (
    "SELECT id FROM prks.sessions WHERE user_id = %s AND revoked_at IS NULL ORDER BY id FOR NO KEY UPDATE"
)
_LIVE_SESSIONS_SQL: LiteralString = "SELECT id FROM prks.sessions WHERE user_id = %s AND revoked_at IS NULL"
_MEMBER_SQL: LiteralString = """
SELECT m.role, u.disabled_at IS NOT NULL AS disabled, u.password_hash IS NULL AS setup_pending
  FROM prks.library_memberships m JOIN prks.users u ON u.id = m.user_id
 WHERE m.library_id = %(library_id)s AND m.user_id = %(user_id)s
"""
# A share lock on the user row lets the account's requests in other Libraries
# go on; a change that can reach the account itself takes it for update.
_FOR_MEMBERSHIP: LiteralString = " FOR SHARE OF u"
_LOCK_USER_SQL: LiteralString = """
SELECT disabled_at IS NOT NULL AS disabled, password_hash IS NULL AS setup_pending
  FROM prks.users WHERE id = %s FOR UPDATE
"""
_OTHER_LIBRARIES_SQL: LiteralString = (
    "SELECT library_id FROM prks.library_memberships WHERE user_id = %s AND library_id <> %s ORDER BY library_id"
)
_MEMBER_OF_SQL: LiteralString = (
    "SELECT library_id FROM prks.library_memberships WHERE user_id = %s ORDER BY library_id"
)
_OWNED_SQL: LiteralString = (
    "SELECT library_id FROM prks.library_memberships WHERE user_id = %s AND role = 'owner' ORDER BY library_id"
)
_OTHER_OWNERS_WHO_SIGN_IN_SQL: LiteralString = """
SELECT count(*) AS n
  FROM prks.library_memberships m JOIN prks.users u ON u.id = m.user_id
 WHERE m.library_id = %(library_id)s AND m.role = 'owner' AND m.user_id <> %(user_id)s
   AND u.disabled_at IS NULL AND u.password_hash IS NOT NULL
   AND EXISTS (SELECT 1 FROM prks.passkeys p WHERE p.user_id = u.id)
"""
_REVOKE_LIBRARY_SESSIONS_SQL: LiteralString = (
    "UPDATE prks.sessions SET revoked_at = now() "
    "WHERE user_id = %(user_id)s AND library_id = %(library_id)s AND revoked_at IS NULL"
)
_REVOKE_SESSIONS_SQL: LiteralString = (
    "UPDATE prks.sessions SET revoked_at = now() WHERE user_id = %s AND revoked_at IS NULL"
)
_FORGET_DEVICES_SQL: LiteralString = "DELETE FROM prks.login_device_tokens WHERE user_id = %s"
_LOCK_DEVICES_SQL: LiteralString = (
    "SELECT 1 FROM prks.login_device_tokens WHERE user_id = %s ORDER BY token_sha256 FOR UPDATE"
)
_LOCK_CODE_SQL: LiteralString = "SELECT 1 FROM prks.account_setup_codes WHERE user_id = %s FOR UPDATE"


@dataclass(frozen=True)
class _Member:
    role: str
    disabled: bool
    setup_pending: bool


class _LocksOutgrown(Exception):
    """The account joined a Library or gained a session this transaction did not lock; start again."""


def _until_locks_hold(fn: Callable[[], T]) -> T:
    for _attempt in range(_ATTEMPTS):
        try:
            return fn()
        except _LocksOutgrown:
            pass
    raise _refused(MEMBERSHIP_CHANGED)


def _lock_target_sessions(run: InLibrary, library_id: str, user_id: str) -> set[Any]:
    """Lock the account's unrevoked sessions in ``library_id``; their ids."""
    return {row["id"] for row in run(sessions.LOCK_LIBRARY_SESSIONS_SQL, {"user_id": user_id}, library_id)}


def _lock_membership(run: InLibrary, library_id: str, user_id: str, locked_sessions: set[Any]) -> bool:
    """Lock the membership; ``_LocksOutgrown`` when a session was added after ``locked_sessions`` were locked.

    A sign-in and a password change take the membership ``FOR KEY SHARE`` to
    add a session, so under this lock the session set is closed. The check
    comes before any wait on another session or the user row.
    """
    who = {"user_id": user_id}
    if run(sessions.LOCK_MEMBERSHIP_SQL, who, library_id).fetchone() is None:
        return False
    if not {row["id"] for row in run(sessions.LIVE_LIBRARY_SESSIONS_SQL, who, library_id)} <= locked_sessions:
        raise _LocksOutgrown()
    return True


def _lock_member(rows: _Rows, library_id: str, user_id: str, audit: _Audit) -> _Member:
    """Lock the Library row, the account's sessions there, its membership and (shared) its user row."""
    rows.in_library(_LOCK_LIBRARY_SQL, {}, library_id)
    locked = _lock_target_sessions(rows.in_library, library_id, user_id)
    if not _lock_membership(rows.in_library, library_id, user_id, locked):
        raise _refused(NOT_FOUND)
    row = rows.in_library(_MEMBER_SQL + _FOR_MEMBERSHIP, {"user_id": user_id}, library_id).fetchone()
    if row is None:
        raise _refused(NOT_FOUND)
    audit.target = user_id
    return _Member(row["role"], bool(row["disabled"]), bool(row["setup_pending"]))


def _lock_sole_account(rows: _Rows, library_id: str, user_id: str, audit: _Audit) -> _Member:
    """``_lock_member``, then the user row for update when the account belongs to this Library only.

    The shared lock is enough to refuse a shared account: two owners who
    target each other's shared accounts then never wait on each other.
    """
    member = _lock_member(rows, library_id, user_id, audit)
    if _other_libraries(rows, library_id, user_id):
        raise _refused(ACCOUNT_SHARED)
    rows.run(_LOCK_USER_SQL, (user_id,))
    return member


def _signs_in(member: _Member) -> bool:
    return not member.disabled and not member.setup_pending


def _check_keeps_owner(rows: _Rows, library_id: str, user_id: str, member: _Member) -> None:
    if member.role != "owner" or not _signs_in(member):
        return
    row = rows.in_library(_OTHER_OWNERS_WHO_SIGN_IN_SQL, {"user_id": user_id}, library_id).fetchone()
    if row is None or int(row["n"]) == 0:
        raise _refused(LAST_OWNER)


def _other_libraries(rows: _Rows, library_id: str, user_id: str) -> list[str]:
    with rows.across():
        return [row["library_id"] for row in rows.run(_OTHER_LIBRARIES_SQL, (user_id, library_id)).fetchall()]


def _change_role(rows: _Rows, library_id: str, user_id: str, role: str, audit: _Audit, *,
                 one_owner: bool = False) -> bool:
    """``one_owner`` refuses to make another owner (``ONE_OWNER``)."""
    member = _lock_member(rows, library_id, user_id, audit)
    if member.role == role:
        return False
    if one_owner and role == "owner":
        raise _refused(ONE_OWNER)
    who = {"user_id": user_id}
    if _RANK[role] < _RANK[member.role]:
        _check_keeps_owner(rows, library_id, user_id, member)
        rows.in_library(_REVOKE_LIBRARY_SESSIONS_SQL, who, library_id)
    rows.in_library("UPDATE prks.library_memberships SET role = %(role)s "
                    "WHERE library_id = %(library_id)s AND user_id = %(user_id)s", {**who, "role": role}, library_id)
    return True


def _remove(rows: _Rows, library_id: str, user_id: str, audit: _Audit) -> None:
    member = _lock_member(rows, library_id, user_id, audit)
    _check_keeps_owner(rows, library_id, user_id, member)
    # Two removals of one account from two Libraries each see the other membership until it commits.
    # Locking what the last removal forgets makes them run one at a time without a user-row lock
    # that conflicts with the acting owners' authorization.
    rows.run(_LOCK_DEVICES_SQL, (user_id,))
    rows.run(_LOCK_CODE_SQL, (user_id,))
    # The membership's sessions go with it (ON DELETE CASCADE).
    rows.in_library("DELETE FROM prks.library_memberships WHERE library_id = %(library_id)s AND user_id = %(user_id)s",
                    {"user_id": user_id}, library_id)
    if not _other_libraries(rows, library_id, user_id):
        rows.run(_FORGET_DEVICES_SQL, (user_id,))
        setup_codes.revoke(rows.run, user_id)


def _disable(rows: _Rows, user_id: str, locked: Collection[str], *, sole: Optional[tuple[str, str]] = None,
             locked_sessions: Collection[Any] = ()) -> bool:
    """Disable ``user_id``; ``locked`` are the Library rows and ``locked_sessions`` the sessions this transaction holds.

    ``sole`` is ``(library_id, role)`` when the account belongs to that
    Library alone (an owner's request): the change stays inside it.
    """
    row = rows.run(_LOCK_USER_SQL, (user_id,)).fetchone()
    if row is None:
        raise _refused(NOT_FOUND)
    if row["disabled"]:
        return False
    if sole is None:
        # Under the user row lock the account's roles, memberships and sessions stay as they are:
        # a sign-in and a password change take it before they add a session.
        with rows.across():
            libraries = [r["library_id"] for r in rows.run(_MEMBER_OF_SQL, (user_id,)).fetchall()]
            owned = [r["library_id"] for r in rows.run(_OWNED_SQL, (user_id,)).fetchall()]
            live = {r["id"] for r in rows.run(_LIVE_SESSIONS_SQL, (user_id,)).fetchall()}
        if not set(libraries) <= set(locked) or not live <= set(locked_sessions):
            raise _LocksOutgrown()
    else:
        owned = [sole[0]] if sole[1] == "owner" else []
    target = _Member("owner", False, bool(row["setup_pending"]))
    for library_id in owned:
        _check_keeps_owner(rows, library_id, user_id, target)
    rows.run("UPDATE prks.users SET disabled_at = now() WHERE id = %s", (user_id,))
    if sole is None:
        rows.run(_REVOKE_SESSIONS_SQL, (user_id,))
    else:
        rows.in_library(_REVOKE_LIBRARY_SESSIONS_SQL, {"user_id": user_id}, sole[0])
    rows.run(_FORGET_DEVICES_SQL, (user_id,))
    setup_codes.revoke(rows.run, user_id)
    return True


def _enable(run: Run, user_id: str) -> bool:
    row = run("UPDATE prks.users SET disabled_at = NULL WHERE id = %s AND disabled_at IS NOT NULL RETURNING id",
              (user_id,)).fetchone()
    return row is not None


# --- the Library owner (``/api/members``) -------------------------------------------------

_MEMBERS_SQL: LiteralString = """
SELECT m.user_id, u.login_name, u.display_name, m.role, u.created_at,
       u.disabled_at IS NOT NULL AS disabled,
       u.password_hash IS NULL AS setup_pending,
       c.expires_at AS setup_code_expires_at
  FROM prks.library_memberships m
  JOIN prks.users u ON u.id = m.user_id
  LEFT JOIN prks.account_setup_codes c ON c.user_id = m.user_id AND c.expires_at > now()
 WHERE m.library_id = %(library_id)s
"""


def _iso(moment: Any) -> Optional[str]:
    return None if moment is None else moment.isoformat()


def _summary(row: Mapping[str, Any], ctx: RequestContext) -> dict[str, Any]:
    return {
        "user_id": row["user_id"],
        "login": row["login_name"],
        "display_name": row["display_name"],
        "role": row["role"],
        "disabled": bool(row["disabled"]),
        "setup_pending": bool(row["setup_pending"]),
        "setup_code_expires_at": _iso(row["setup_code_expires_at"]),
        "created_at": _iso(row["created_at"]),
        "you": row["user_id"] == ctx.user_id,
    }


def _one(scope: LibraryScope, ctx: RequestContext, user_id: str) -> dict[str, Any]:
    row = scope.execute(_MEMBERS_SQL + " AND m.user_id = %(user_id)s", {"user_id": user_id}).fetchone()
    if row is None:
        raise _refused(NOT_FOUND)
    return _summary(row, ctx)


def list_members(db: Database, ctx: RequestContext) -> list[dict[str, Any]]:
    """The Library's members, by login."""

    def read(scope: LibraryScope) -> list[dict[str, Any]]:
        return [_summary(row, ctx) for row in scope.execute(_MEMBERS_SQL + " ORDER BY u.login_key, m.user_id")]

    return library_query(db, ctx, read, capability=Capability.ADMIN_LIBRARY)


def _owner_rows(scope: LibraryScope) -> _Rows:
    def in_library(query: LiteralString, params: Mapping[str, Any], library_id: str) -> psycopg.Cursor[DictRow]:
        if library_id != scope.library_id:
            raise ValueError("an owner command acts on its own Library only")
        return scope.execute(query, params)

    return _Rows(in_library, scope.execute_unscoped, lambda: scope.instance_scope(InstanceScope.MEMBERSHIP))


def _command(db: Database, ctx: RequestContext, fn: Callable[[LibraryScope, _Rows], T], *,
             target: Optional[str] = None) -> T:
    """``fn`` as an owner command; ``target`` locks that account's sessions here before authorization.

    Authorization locks the asking session. Writers that end sessions across
    the instance lock them in id order, so the asking session and the
    target's sessions are locked together, in that order, first.
    """
    library_id, asking = ctx.library_id, ctx.session_id

    def lock_first(tx: Transaction) -> None:
        if target is None or library_id is None:  # authorization refuses a request without a Library
            return

        def run(query: LiteralString, params: Mapping[str, Any], library: str) -> psycopg.Cursor[DictRow]:
            return tx.execute(query, {**params, "library_id": library})

        locked = sessions.lock_library_sessions(tx, target, library_id, asking=asking)
        # Before authorization takes the asker's user row: a sign-in locks the
        # membership, then the user row, so a change to one's own membership
        # must hold the membership first.
        _lock_membership(run, library_id, target, locked)

    return _until_locks_hold(lambda: library_command(
        db, ctx, Capability.ADMIN_LIBRARY, lambda scope: fn(scope, _owner_rows(scope)),
        updates_library=True, lock_first=None if target is None else lock_first))


def _owner_audited(event: Event, ctx: RequestContext, fn: Callable[[_Audit], T], *,
                   quiet: Callable[[], bool] = lambda: False) -> T:
    audit = _Audit(library=ctx.library_id)
    return _audited(event, ctx.user_id, audit, lambda: fn(audit), quiet=quiet)


def _new_user_id() -> str:
    return "U-" + secrets.token_hex(16).upper()


@dataclass(frozen=True)
class Issued:
    """A keyed answer the request ledger records, and the code, shown once; no code for a replay."""

    answer: dict[str, Any]
    code: Optional[IssuedCode]


def _new_account(data: object) -> tuple[str, str, str]:
    if not isinstance(data, Mapping):
        raise _invalid("body")
    login = _name(data.get("login"), "login", required=True)
    if login_names.login_key(login) is None:
        raise _invalid("login")
    display_name = _name(data.get("display_name"), "display_name", required=False) or login
    return login, display_name, _role(data.get("role"))


def create_account(db: Database, ctx: RequestContext, data: object, key: RequestKey, *,
                   one_owner: bool = False) -> Issued:
    """Create an account with no password as a member of this Library, and its setup code.

    A replay of the same request answers the recorded account without a code.
    ``one_owner`` refuses the owner role (``ONE_OWNER``).
    """
    issued: list[IssuedCode] = []

    def attempt(audit: _Audit) -> dict[str, Any]:
        login, display_name, role = _new_account(data)
        _role(role, one_owner=one_owner)

        def effect(scope: LibraryScope, rows: _Rows) -> dict[str, Any]:
            def make(keyed_scope: LibraryScope) -> dict[str, Any]:
                user_id = _new_user_id()
                inserted = rows.run(
                    "INSERT INTO prks.users (id, login_name, display_name) VALUES (%s, %s, %s) "
                    "ON CONFLICT (login_key) DO NOTHING RETURNING id",
                    (user_id, login, display_name),
                ).fetchone()
                if inserted is None:
                    raise _refused(LOGIN_TAKEN)
                audit.target = user_id
                keyed_scope.execute(
                    "INSERT INTO prks.library_memberships (library_id, user_id, role) "
                    "VALUES (%(library_id)s, %(user_id)s, %(role)s)", {"user_id": user_id, "role": role})
                issued[:] = [setup_codes.issue(rows.run, user_id)]
                return {"member": _one(keyed_scope, ctx, user_id)}

            return keyed(scope, ctx, key, make)

        return _command(db, ctx, effect)

    answer = _owner_audited(Event.ACCOUNT_CREATE, ctx, attempt, quiet=lambda: key.replayed)
    return Issued(answer, None if key.replayed else issued[0])


def new_setup_code(db: Database, ctx: RequestContext, user_id: str, key: RequestKey) -> Issued:
    """Issue a member a new one-time code to choose a password, for a first password or a forgotten one.

    The answer the ledger records is the code's expiry; a replay of the same
    request answers it without a code and changes nothing.
    """
    issued: list[IssuedCode] = []

    def attempt(audit: _Audit) -> dict[str, Any]:
        def effect(scope: LibraryScope, rows: _Rows) -> dict[str, Any]:
            def make(_keyed_scope: LibraryScope) -> dict[str, Any]:
                if user_id == ctx.user_id:
                    audit.target = user_id
                    raise _refused(OWN_ACCOUNT)
                member = _lock_sole_account(rows, scope.library_id, user_id, audit)
                if member.disabled:
                    raise _refused(ACCOUNT_DISABLED)
                audit.reason = None if member.setup_pending else "reset"
                issued[:] = [setup_codes.issue(rows.run, user_id)]
                return {"expires_at": issued[0].expires_at.isoformat()}

            return keyed(scope, ctx, key, make)

        return _command(db, ctx, effect, target=user_id)

    answer = _owner_audited(Event.SETUP_CODE_ISSUE, ctx, attempt, quiet=lambda: key.replayed)
    return Issued(answer, None if key.replayed else issued[0])


def set_role(db: Database, ctx: RequestContext, user_id: str, data: object, *,
             one_owner: bool = False) -> dict[str, Any]:
    """Give a member another role; a lower one ends their sessions in this Library.

    ``one_owner`` refuses the owner role (``ONE_OWNER``).
    """

    def attempt(audit: _Audit) -> dict[str, Any]:
        role = _role(data.get("role") if isinstance(data, Mapping) else None)

        def effect(scope: LibraryScope, rows: _Rows) -> dict[str, Any]:
            _change_role(rows, scope.library_id, user_id, role, audit, one_owner=one_owner)
            return _one(scope, ctx, user_id)

        return _command(db, ctx, effect, target=user_id)

    return _owner_audited(Event.MEMBER_ROLE, ctx, attempt)


def remove_member(db: Database, ctx: RequestContext, user_id: str) -> None:
    """Remove a member from this Library; their sessions here end with the membership."""
    _owner_audited(Event.MEMBER_REMOVE, ctx, lambda audit: _command(
        db, ctx, lambda scope, rows: _remove(rows, scope.library_id, user_id, audit), target=user_id))


def set_disabled(db: Database, ctx: RequestContext, user_id: str, disabled: bool, *,
                 one_owner: bool = False) -> dict[str, Any]:
    """Disable or re-enable a member's account, when it belongs to this Library only.

    ``one_owner`` refuses to re-enable another owner (``ONE_OWNER``).
    """

    def attempt(audit: _Audit) -> dict[str, Any]:
        def effect(scope: LibraryScope, rows: _Rows) -> dict[str, Any]:
            if disabled and user_id == ctx.user_id:
                audit.target = user_id
                raise _refused(OWN_ACCOUNT)
            member = _lock_sole_account(rows, scope.library_id, user_id, audit)
            if disabled:
                _disable(rows, user_id, [scope.library_id], sole=(scope.library_id, member.role))
            elif member.disabled and one_owner and member.role == "owner":
                raise _refused(ONE_OWNER)
            else:
                _enable(rows.run, user_id)
            return _one(scope, ctx, user_id)

        return _command(db, ctx, effect, target=user_id)

    return _owner_audited(Event.ACCOUNT_DISABLE if disabled else Event.ACCOUNT_ENABLE, ctx, attempt)


# --- the host operator (``prks admin``) ---------------------------------------------------

_ACCOUNT_SQL: LiteralString = "SELECT id FROM prks.users WHERE login_key = prks.identity_key(%s)"
_IS_MEMBER_SQL: LiteralString = "SELECT 1 FROM prks.library_memberships WHERE library_id = %s AND user_id = %s"


def _account_id(tx: Transaction, login: str, audit: _Audit) -> str:
    if login_names.login_key(login) is None:
        raise _refused(NOT_FOUND)
    row = tx.execute(_ACCOUNT_SQL, (login,)).fetchone()
    if row is None:
        raise _refused(NOT_FOUND)
    audit.target = str(row["id"])
    return audit.target


def _library(tx: Transaction, library_id: str, audit: _Audit) -> None:
    if tx.execute(_LOCK_LIBRARY_SQL, {"library_id": library_id}).fetchone() is None:
        raise _refused(NO_LIBRARY)
    audit.library = library_id


def _operator_rows(tx: Transaction) -> _Rows:
    def in_library(query: LiteralString, params: Mapping[str, Any], library_id: str) -> psycopg.Cursor[DictRow]:
        return tx.execute(query, {**params, "library_id": library_id})

    return _Rows(in_library, tx.execute, nullcontext)


def _operator(db: Database, event: Event, fn: Callable[[Transaction, _Audit], T]) -> T:
    """``fn`` in one instance-scope transaction, with its security event."""
    audit = _Audit()

    def run(tx: Transaction) -> T:
        with enter_instance_scope(tx, InstanceScope.IDENTITY_ADMIN):
            return fn(tx, audit)

    return _audited(event, None, audit, lambda: _until_locks_hold(lambda: db.command(run)))


def operator_add_member(db: Database, login: str, library_id: str, role: str) -> bool:
    """``prks admin add-member``: make an existing account a member; False when it already is one."""

    def run(tx: Transaction, audit: _Audit) -> bool:
        checked = _role(role)
        _library(tx, library_id, audit)
        user_id = _account_id(tx, login, audit)
        tx.execute(_LOCK_USER_SQL, (user_id,))
        if tx.execute(_IS_MEMBER_SQL, (library_id, user_id)).fetchone() is not None:
            return False
        setup_codes.revoke(tx.execute, user_id)
        tx.execute("INSERT INTO prks.library_memberships (library_id, user_id, role) VALUES (%s, %s, %s)",
                   (library_id, user_id, checked))
        return True

    return _operator(db, Event.MEMBER_ADD, run)


def operator_set_role(db: Database, login: str, library_id: str, role: str) -> bool:
    """``prks admin set-role``; False when the member already has that role."""

    def run(tx: Transaction, audit: _Audit) -> bool:
        checked = _role(role)
        _library(tx, library_id, audit)
        user_id = _account_id(tx, login, audit)
        return _change_role(_operator_rows(tx), library_id, user_id, checked, audit)

    return _operator(db, Event.MEMBER_ROLE, run)


def operator_remove_member(db: Database, login: str, library_id: str) -> None:
    """``prks admin remove-member``."""

    def run(tx: Transaction, audit: _Audit) -> None:
        _library(tx, library_id, audit)
        _remove(_operator_rows(tx), library_id, _account_id(tx, login, audit), audit)

    _operator(db, Event.MEMBER_REMOVE, run)


def operator_issue_code(db: Database, login: str) -> IssuedCode:
    """``prks admin reset-password``: a one-time code with which the account's holder chooses a new password."""

    def run(tx: Transaction, audit: _Audit) -> IssuedCode:
        user_id = _account_id(tx, login, audit)
        tx.execute(_LOCK_SESSIONS_SQL, (user_id,))
        row = tx.execute(_LOCK_USER_SQL, (user_id,)).fetchone()
        if row is not None and row["disabled"]:
            raise _refused(ACCOUNT_DISABLED)
        audit.reason = "operator"
        return setup_codes.issue(tx.execute, user_id)

    return _operator(db, Event.SETUP_CODE_ISSUE, run)


def operator_reset_passkeys(db: Database, login: str) -> IssuedCode:
    """``prks admin reset-passkeys``: forget every passkey and recovery code of the account.

    The account is signed out everywhere, its login devices and waiting
    sign-ins end, and its holder gets a one-time code to register a new
    passkey (and choose a password). Only the operator can do this: an owner
    who could would take over the account with the code.
    """

    def run(tx: Transaction, audit: _Audit) -> IssuedCode:
        user_id = _account_id(tx, login, audit)
        locked = {row["id"] for row in tx.execute(_LOCK_SESSIONS_SQL, (user_id,))}
        row = tx.execute(_LOCK_USER_SQL, (user_id,)).fetchone()
        if row is not None and row["disabled"]:
            raise _refused(ACCOUNT_DISABLED)
        # A sign-in adds its session under the user row lock: the set is closed now.
        if not {r["id"] for r in tx.execute(_LIVE_SESSIONS_SQL, (user_id,))} <= locked:
            raise _LocksOutgrown()
        audit.reason = "passkeys_reset"
        tx.execute("DELETE FROM prks.passkeys WHERE user_id = %s", (user_id,))
        tx.execute("DELETE FROM prks.recovery_codes WHERE user_id = %s", (user_id,))
        tx.execute(_REVOKE_SESSIONS_SQL, (user_id,))
        tx.execute(_FORGET_DEVICES_SQL, (user_id,))
        issued = setup_codes.issue(tx.execute, user_id)
        # The waits end with the reset; one past its time was a missed second step before it.
        tx.execute(
            "WITH gone AS (DELETE FROM prks.pending_sign_ins WHERE user_id = %s RETURNING user_id, expires_at),"
            " missed AS (SELECT user_id, expires_at FROM gone WHERE expires_at <= clock_timestamp()),"
            " noticed AS (" + account_notices.MISSED_SECOND_STEPS_SQL + ") SELECT 1",
            (user_id,),
        )
        account_notices.add(tx, user_id, Notice.PASSKEYS_RESET)
        return issued

    return _operator(db, Event.SETUP_CODE_ISSUE, run)


def operator_set_disabled(db: Database, login: str, disabled: bool) -> bool:
    """``prks admin disable-account`` / ``enable-account``; False when nothing changed."""

    def run(tx: Transaction, audit: _Audit) -> bool:
        user_id = _account_id(tx, login, audit)
        if not disabled:
            return _enable(tx.execute, user_id)
        libraries = sorted(row["library_id"] for row in tx.execute(_MEMBER_OF_SQL, (user_id,)))
        for library_id in libraries:  # the Library rows first, in id order, as every membership command
            tx.execute(_LOCK_LIBRARY_SQL, {"library_id": library_id})
        locked_sessions = [row["id"] for row in tx.execute(_LOCK_SESSIONS_SQL, (user_id,))]
        return _disable(_operator_rows(tx), user_id, libraries, locked_sessions=locked_sessions)

    return _operator(db, Event.ACCOUNT_DISABLE if disabled else Event.ACCOUNT_ENABLE, run)
