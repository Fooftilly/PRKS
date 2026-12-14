"""Accounts and Library membership (#1791; ``docs/login-security.md`` "Accounts and members").

The one owner of every change to who may use a Library: create an account,
change a member's role, remove a member, disable and re-enable an account.
Two callers reach it:

- the Library owner, through ``/api/members`` (:mod:`backend.api.members`):
  each command is an ``ADMIN_LIBRARY`` :func:`library_command` of the
  Library the owner's session serves, epoch-fenced, and acts only on that
  Library's members;
- the host operator, through ``prks admin`` (:mod:`backend.domain.identity.admin`):
  :func:`instance_command` with ``ADMIN_INSTANCE``, for recovery (promote
  an owner, add an existing account to a Library, re-enable an account).

**Rules.**

- A Library keeps at least one owner whose account is enabled. Demoting,
  removing or disabling the last one is refused (``last_owner``).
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
  never stored in the request ledger: a replayed create answers without it.
- A member who forgot their password gets a new code the same way. Issuing
  it changes nothing else: the current password, sessions and login devices
  stay valid until the holder spends the code. The owner never issues a code
  for their own account. Adding an account to another Library deletes its
  outstanding code, so a code issued by one Library's owner never sets the
  password of an account that a second Library shares.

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
first, then the target account's unrevoked sessions in id order, then its
membership rows, then its user row, then its password code row, the order
a code spend takes (:mod:`setup_codes`). The Library row lock makes membership
changes of one Library run one at a time: two owners demoting each other
never deadlock, and the last-owner count cannot race. Content commands share
the Library row, so they wait only for this short transaction.

Nothing here logs. Security events go through :mod:`backend.runtime.security_events`
after the commit.
"""

from __future__ import annotations

import secrets
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, LiteralString, Optional

import psycopg
from psycopg.rows import DictRow

from backend.db.database import Database, Transaction
from backend.db.library_isolation import InstanceScope
from backend.domain.identity import login_names, setup_codes
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import (
    LibraryScope,
    instance_command,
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
LOGIN_TAKEN = "login_taken"
LAST_OWNER = "last_owner"
OWN_ACCOUNT = "own_account"
ACCOUNT_SHARED = "account_shared"
ACCOUNT_DISABLED = "account_disabled"


def _refused(code: str) -> MemberRefused:
    return MemberRefused(code, 404 if code == NOT_FOUND else 409)


def _name(value: object, field: str, *, required: bool) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise _invalid(field)
    text = value.strip()
    if (required and not text) or len(text) > MAX_NAME_CHARS or "\x00" in text:
        raise _invalid(field)
    return text


def _role(value: object) -> str:
    if value not in ROLES:
        raise _invalid("role")
    assert isinstance(value, str)
    return value


# --- the rows -----------------------------------------------------------------------------

_LOCK_LIBRARY_SQL: LiteralString = "SELECT 1 FROM prks.libraries WHERE id = %s FOR NO KEY UPDATE"
_LOCK_SESSIONS_SQL: LiteralString = (
    "SELECT 1 FROM prks.sessions WHERE user_id = %s AND revoked_at IS NULL ORDER BY id FOR NO KEY UPDATE"
)
_MEMBER_SQL: LiteralString = """
SELECT m.role, u.disabled_at IS NOT NULL AS disabled, u.password_hash IS NULL AS setup_pending
  FROM prks.library_memberships m JOIN prks.users u ON u.id = m.user_id
 WHERE m.library_id = %s AND m.user_id = %s
   FOR UPDATE OF m, u
"""
_OTHER_LIBRARIES_SQL: LiteralString = (
    "SELECT library_id FROM prks.library_memberships WHERE user_id = %s AND library_id <> %s ORDER BY library_id"
)
_OTHER_ENABLED_OWNERS_SQL: LiteralString = """
SELECT count(*) AS n
  FROM prks.library_memberships m JOIN prks.users u ON u.id = m.user_id
 WHERE m.library_id = %s AND m.role = 'owner' AND m.user_id <> %s AND u.disabled_at IS NULL
"""
_REVOKE_LIBRARY_SESSIONS_SQL: LiteralString = (
    "UPDATE prks.sessions SET revoked_at = now() WHERE user_id = %s AND library_id = %s AND revoked_at IS NULL"
)
_REVOKE_SESSIONS_SQL: LiteralString = (
    "UPDATE prks.sessions SET revoked_at = now() WHERE user_id = %s AND revoked_at IS NULL"
)
_FORGET_DEVICES_SQL: LiteralString = "DELETE FROM prks.login_device_tokens WHERE user_id = %s"


@dataclass(frozen=True)
class _Member:
    role: str
    disabled: bool
    setup_pending: bool


def _lock_member(run: Run, library_id: str, user_id: str) -> _Member:
    """Lock the Library row, the account's sessions, its membership and its user row, in that order."""
    run(_LOCK_LIBRARY_SQL, (library_id,))
    run(_LOCK_SESSIONS_SQL, (user_id,))
    row = run(_MEMBER_SQL, (library_id, user_id)).fetchone()
    if row is None:
        raise _refused(NOT_FOUND)
    return _Member(row["role"], bool(row["disabled"]), bool(row["setup_pending"]))


def _check_keeps_owner(run: Run, library_id: str, user_id: str, member: _Member) -> None:
    if member.role != "owner" or member.disabled:
        return
    row = run(_OTHER_ENABLED_OWNERS_SQL, (library_id, user_id)).fetchone()
    if row is None or int(row["n"]) == 0:
        raise _refused(LAST_OWNER)


def _other_libraries(run: Run, library_id: str, user_id: str) -> list[str]:
    return [row["library_id"] for row in run(_OTHER_LIBRARIES_SQL, (user_id, library_id)).fetchall()]


def _change_role(run: Run, library_id: str, user_id: str, role: str) -> bool:
    member = _lock_member(run, library_id, user_id)
    if member.role == role:
        return False
    if _RANK[role] < _RANK[member.role]:
        _check_keeps_owner(run, library_id, user_id, member)
        run(_REVOKE_LIBRARY_SESSIONS_SQL, (user_id, library_id))
    run("UPDATE prks.library_memberships SET role = %s WHERE library_id = %s AND user_id = %s",
        (role, library_id, user_id))
    return True


def _remove(run: Run, library_id: str, user_id: str) -> None:
    member = _lock_member(run, library_id, user_id)
    _check_keeps_owner(run, library_id, user_id, member)
    # The membership's sessions go with it (ON DELETE CASCADE).
    run("DELETE FROM prks.library_memberships WHERE library_id = %s AND user_id = %s", (library_id, user_id))
    if not _other_libraries(run, library_id, user_id):
        run(_FORGET_DEVICES_SQL, (user_id,))
        setup_codes.revoke(run, user_id)


def _disable(run: Run, user_id: str, owned: list[str]) -> bool:
    """Disable ``user_id``; ``owned`` are the Libraries it is an owner of, already locked."""
    row = run("SELECT disabled_at IS NOT NULL AS disabled FROM prks.users WHERE id = %s FOR UPDATE",
              (user_id,)).fetchone()
    if row is None:
        raise _refused(NOT_FOUND)
    if row["disabled"]:
        return False
    for library_id in owned:
        _check_keeps_owner(run, library_id, user_id, _Member("owner", False, False))
    run("UPDATE prks.users SET disabled_at = now() WHERE id = %s", (user_id,))
    run(_REVOKE_SESSIONS_SQL, (user_id,))
    run(_FORGET_DEVICES_SQL, (user_id,))
    setup_codes.revoke(run, user_id)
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
  LEFT JOIN prks.password_setup_codes c ON c.user_id = m.user_id AND c.expires_at > now()
 WHERE m.library_id = %(library_id)s
 ORDER BY u.login_key, m.user_id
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


def _listed(scope: LibraryScope, ctx: RequestContext, user_id: Optional[str] = None) -> list[dict[str, Any]]:
    rows = scope.execute(_MEMBERS_SQL).fetchall()
    return [_summary(row, ctx) for row in rows if user_id is None or row["user_id"] == user_id]


def _one(scope: LibraryScope, ctx: RequestContext, user_id: str) -> dict[str, Any]:
    found = _listed(scope, ctx, user_id)
    if not found:
        raise _refused(NOT_FOUND)
    return found[0]


def list_members(db: Database, ctx: RequestContext) -> list[dict[str, Any]]:
    """The Library's members, by login."""
    return library_query(db, ctx, lambda scope: _listed(scope, ctx), capability=Capability.ADMIN_LIBRARY)


def _command(db: Database, ctx: RequestContext, fn: Callable[[LibraryScope, Run], Any]) -> Any:
    def run(scope: LibraryScope) -> Any:
        with scope.instance_scope(InstanceScope.MEMBERSHIP):
            return fn(scope, scope.execute_unscoped)

    return library_command(db, ctx, Capability.ADMIN_LIBRARY, run, updates_library=True)


def _record(event: Event, ctx: RequestContext, target: Optional[str], *, reason: Optional[str] = None,
            outcome: Outcome = Outcome.SUCCESS) -> None:
    security_events.record(event, outcome, reason=reason, actor=ctx.user_id, target=target, library=ctx.library_id)


def _recorded(event: Event, ctx: RequestContext, target: Optional[str], fn: Callable[[], Any]) -> Any:
    try:
        result = fn()
    except MemberRefused as exc:
        _record(event, ctx, target, reason=exc.code, outcome=Outcome.REFUSED)
        raise
    _record(event, ctx, target)
    return result


def _new_user_id() -> str:
    return "U-" + secrets.token_hex(16).upper()


@dataclass(frozen=True)
class Created:
    """A created account: the answer the request ledger records, and the code, shown once."""

    answer: dict[str, Any]
    code: Optional[IssuedCode]


def create_account(db: Database, ctx: RequestContext, data: object, key: RequestKey) -> Created:
    """Create an account with no password as a member of this Library, and its setup code.

    A replay of the same request answers the recorded account without a code.
    """
    if not isinstance(data, Mapping):
        raise _invalid("body")
    login = _name(data.get("login"), "login", required=True)
    if login_names.login_key(login) is None:
        raise _invalid("login")
    display_name = _name(data.get("display_name"), "display_name", required=False) or login
    role = _role(data.get("role"))
    issued: list[IssuedCode] = []
    created: list[str] = []

    def effect(scope: LibraryScope, run: Run) -> dict[str, Any]:
        def make(keyed_scope: LibraryScope) -> dict[str, Any]:
            user_id = _new_user_id()
            inserted = run(
                "INSERT INTO prks.users (id, login_name, display_name) VALUES (%s, %s, %s) "
                "ON CONFLICT (login_key) DO NOTHING RETURNING id",
                (user_id, login, display_name),
            ).fetchone()
            if inserted is None:
                raise _refused(LOGIN_TAKEN)
            keyed_scope.execute(
                "INSERT INTO prks.library_memberships (library_id, user_id, role) "
                "VALUES (%(library_id)s, %(user_id)s, %(role)s)", {"user_id": user_id, "role": role})
            issued[:] = [setup_codes.issue(run, user_id)]
            created[:] = [user_id]
            return {"member": _one(keyed_scope, ctx, user_id)}

        return keyed(scope, ctx, key, make)

    try:
        answer = _command(db, ctx, effect)
    except MemberRefused as exc:
        _record(Event.ACCOUNT_CREATE, ctx, None, reason=exc.code, outcome=Outcome.REFUSED)
        raise
    if key.replayed:
        return Created(answer, None)
    _record(Event.ACCOUNT_CREATE, ctx, created[0] if created else None)
    return Created(answer, issued[0])



def new_setup_code(db: Database, ctx: RequestContext, user_id: str) -> IssuedCode:
    """Issue a member a new one-time code to choose a password, for a first password or a forgotten one."""

    def effect(scope: LibraryScope, run: Run) -> IssuedCode:
        if user_id == ctx.user_id:
            raise _refused(OWN_ACCOUNT)
        member = _lock_member(run, scope.library_id, user_id)
        if _other_libraries(run, scope.library_id, user_id):
            raise _refused(ACCOUNT_SHARED)
        if member.disabled:
            raise _refused(ACCOUNT_DISABLED)
        reason[:] = [] if member.setup_pending else ["reset"]
        return setup_codes.issue(run, user_id)

    reason: list[str] = []
    try:
        issued = _command(db, ctx, effect)
    except MemberRefused as exc:
        _record(Event.SETUP_CODE_ISSUE, ctx, user_id, reason=exc.code, outcome=Outcome.REFUSED)
        raise
    _record(Event.SETUP_CODE_ISSUE, ctx, user_id, reason=reason[0] if reason else None)
    return issued


def set_role(db: Database, ctx: RequestContext, user_id: str, data: object) -> dict[str, Any]:
    """Give a member another role; a lower one ends their sessions in this Library."""
    role = _role(data.get("role") if isinstance(data, Mapping) else None)

    def effect(scope: LibraryScope, run: Run) -> dict[str, Any]:
        _change_role(run, scope.library_id, user_id, role)
        return _one(scope, ctx, user_id)

    return _recorded(Event.MEMBER_ROLE, ctx, user_id, lambda: _command(db, ctx, effect))


def remove_member(db: Database, ctx: RequestContext, user_id: str) -> None:
    """Remove a member from this Library; their sessions here end with the membership."""
    _recorded(Event.MEMBER_REMOVE, ctx, user_id,
              lambda: _command(db, ctx, lambda scope, run: _remove(run, scope.library_id, user_id)))


def set_disabled(db: Database, ctx: RequestContext, user_id: str, disabled: bool) -> dict[str, Any]:
    """Disable or re-enable a member's account, when it belongs to this Library only."""

    def effect(scope: LibraryScope, run: Run) -> dict[str, Any]:
        if disabled and user_id == ctx.user_id:
            raise _refused(OWN_ACCOUNT)
        member = _lock_member(run, scope.library_id, user_id)
        if _other_libraries(run, scope.library_id, user_id):
            raise _refused(ACCOUNT_SHARED)
        if disabled:
            _disable(run, user_id, [scope.library_id] if member.role == "owner" else [])
        else:
            _enable(run, user_id)
        return _one(scope, ctx, user_id)

    event = Event.ACCOUNT_DISABLE if disabled else Event.ACCOUNT_ENABLE
    return _recorded(event, ctx, user_id, lambda: _command(db, ctx, effect))


# --- the host operator (``prks admin``) ---------------------------------------------------

_LOCK_USER_SQL: LiteralString = "SELECT disabled_at IS NOT NULL AS disabled FROM prks.users WHERE id = %s FOR UPDATE"
_IS_MEMBER_SQL: LiteralString = "SELECT 1 FROM prks.library_memberships WHERE library_id = %s AND user_id = %s"
_ACCOUNT_SQL: LiteralString = "SELECT id FROM prks.users WHERE login_key = prks.identity_key(%s)"
_OWNED_SQL: LiteralString = (
    "SELECT library_id FROM prks.library_memberships WHERE user_id = %s AND role = 'owner' ORDER BY library_id"
)


def _account_id(tx: Transaction, login: str) -> str:
    if login_names.login_key(login) is None:
        raise _refused(NOT_FOUND)
    row = tx.execute(_ACCOUNT_SQL, (login,)).fetchone()
    if row is None:
        raise _refused(NOT_FOUND)
    return str(row["id"])


def _library(tx: Transaction, library_id: str) -> None:
    if tx.execute(_LOCK_LIBRARY_SQL, (library_id,)).fetchone() is None:
        raise MemberRefused("no_library", 404)


def _operator(db: Database, event: Event, fn: Callable[[Transaction], tuple[Optional[str], Any]],
              *, library_id: Optional[str] = None, reason: Optional[str] = None) -> Any:
    target: list[Optional[str]] = [None]

    def run(tx: Transaction) -> Any:
        user_id, result = fn(tx)
        target[0] = user_id
        return result

    try:
        result = instance_command(db, RequestContext.for_admin(), run)
    except MemberRefused as exc:
        security_events.record(event, Outcome.REFUSED, reason=exc.code, library=library_id)
        raise
    security_events.record(event, Outcome.SUCCESS, reason=reason, target=target[0], library=library_id)
    return result


def operator_add_member(db: Database, login: str, library_id: str, role: str) -> bool:
    """``prks admin add-member``: make an existing account a member; False when it already is one."""
    role = _role(role)

    def run(tx: Transaction) -> tuple[Optional[str], bool]:
        _library(tx, library_id)
        user_id = _account_id(tx, login)
        if tx.execute(_IS_MEMBER_SQL, (library_id, user_id)).fetchone() is not None:
            return user_id, False
        tx.execute(_LOCK_USER_SQL, (user_id,))
        setup_codes.revoke(tx.execute, user_id)
        added = tx.execute(
            "INSERT INTO prks.library_memberships (library_id, user_id, role) VALUES (%s, %s, %s) "
            "ON CONFLICT DO NOTHING RETURNING user_id", (library_id, user_id, role)).fetchone()
        return user_id, added is not None

    return bool(_operator(db, Event.MEMBER_ADD, run, library_id=library_id))


def operator_set_role(db: Database, login: str, library_id: str, role: str) -> bool:
    """``prks admin set-role``; False when the member already has that role."""
    role = _role(role)

    def run(tx: Transaction) -> tuple[Optional[str], bool]:
        _library(tx, library_id)
        user_id = _account_id(tx, login)
        return user_id, _change_role(tx.execute, library_id, user_id, role)

    return bool(_operator(db, Event.MEMBER_ROLE, run, library_id=library_id))


def operator_remove_member(db: Database, login: str, library_id: str) -> None:
    """``prks admin remove-member``."""

    def run(tx: Transaction) -> tuple[Optional[str], None]:
        _library(tx, library_id)
        user_id = _account_id(tx, login)
        _remove(tx.execute, library_id, user_id)
        return user_id, None

    _operator(db, Event.MEMBER_REMOVE, run, library_id=library_id)


def operator_issue_code(db: Database, login: str) -> IssuedCode:
    """``prks admin reset-password``: a one-time code with which the account's holder chooses a new password."""

    def run(tx: Transaction) -> tuple[Optional[str], IssuedCode]:
        user_id = _account_id(tx, login)
        tx.execute(_LOCK_SESSIONS_SQL, (user_id,))
        row = tx.execute(_LOCK_USER_SQL, (user_id,)).fetchone()
        if row is not None and row["disabled"]:
            raise _refused(ACCOUNT_DISABLED)
        return user_id, setup_codes.issue(tx.execute, user_id)

    return _operator(db, Event.SETUP_CODE_ISSUE, run, reason="operator")


def operator_set_disabled(db: Database, login: str, disabled: bool) -> bool:
    """``prks admin disable-account`` / ``enable-account``; False when nothing changed."""

    def run(tx: Transaction) -> tuple[Optional[str], bool]:
        user_id = _account_id(tx, login)
        if not disabled:
            return user_id, _enable(tx.execute, user_id)
        owned = [row["library_id"] for row in tx.execute(_OWNED_SQL, (user_id,)).fetchall()]
        for library_id in owned:  # the Library rows first, in id order, as every membership command
            _library(tx, library_id)
        tx.execute(_LOCK_SESSIONS_SQL, (user_id,))
        owned = [row["library_id"] for row in tx.execute(_OWNED_SQL + " FOR UPDATE", (user_id,)).fetchall()]
        return user_id, _disable(tx.execute, user_id, owned)

    return bool(_operator(db, Event.ACCOUNT_DISABLE if disabled else Event.ACCOUNT_ENABLE, run))
