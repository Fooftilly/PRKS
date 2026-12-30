"""Capabilities and ``authorize()`` (``docs/postgresql-architecture.md`` §9.4; L-ID-1 #626).

``authorize(tx, ctx, capability)`` runs inside the transaction of the
operation it protects and decides from the database as it is now: the
session row, the user row and the ``library_memberships`` row for a browser,
the ``prks.jobs`` row for a worker. A role cached anywhere else, or anything a
client sent, never grants a capability.

Row-level security (§9.4) shows those rows only in the Library the caller's
transaction entered (``library_command``, ``library_query``), so a context
for any other Library is not authenticated there. An instance job's row has
no Library and is read in instance scope.

In a read-write transaction the session, membership and user rows (a job's
row for a worker), and the device a browser claims, are locked ``FOR SHARE``
until commit, so a sign-out, a demotion, a removed membership, a disabled
account, or a device removed or moved to another user either commits before
the check (and the check sees it) or waits until the protected write has
committed. A read-only snapshot cannot lock; it sees the state of its
snapshot.

Expiry (a session's ``expires_at``, a job's ``locked_until``) is compared
with ``clock_timestamp()``, the time of the check, not ``now()``, which is
fixed when the transaction began. The comparison runs again as the last step,
after every lock wait, because a row that was only locked (not changed) by
the transaction it waited for is not re-read: a session or lease that
expired while authorization waited never authorizes.

Refusals are :class:`AccessRefused` with a stable :class:`Refusal`. Their
messages are fixed text that names no user, Library, session or device, so a
refusal never tells whether another Library exists or what it holds. Nothing
here logs.
"""

from __future__ import annotations

from collections.abc import Generator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime
from enum import Enum
from types import MappingProxyType
from typing import LiteralString, Optional

from backend.db.database import Transaction
from backend.db.errors import privilege_refused
from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.domain.identity.request_context import RequestContext, Source
from backend.domain.identity.sessions import STEP_UP_WINDOW
from backend.runtime import security_events
from backend.runtime.security_events import Event, Outcome


class Capability(Enum):
    READ_LIBRARY = "read_library"
    KEEP_OWN_STATE = "keep_own_state"  # rows of the actor alone, such as where they stopped reading
    EDIT_LIBRARY = "edit_library"
    ADMIN_LIBRARY = "admin_library"  # backup, restore, Library settings and members
    ADMIN_INSTANCE = "admin_instance"  # instance-wide administration


LIBRARY_CAPABILITIES = frozenset(
    {Capability.READ_LIBRARY, Capability.KEEP_OWN_STATE, Capability.EDIT_LIBRARY, Capability.ADMIN_LIBRARY}
)

# What a Library mutation may require; READ_LIBRARY never authorizes a write.
MUTATION_CAPABILITIES = frozenset({Capability.KEEP_OWN_STATE, Capability.EDIT_LIBRARY, Capability.ADMIN_LIBRARY})

# Role -> capabilities (§9.4). No role grants ADMIN_INSTANCE: in 0.8 only the
# host admin CLI has it.
ROLE_CAPABILITIES: Mapping[str, frozenset[Capability]] = MappingProxyType(
    {
        "owner": LIBRARY_CAPABILITIES,
        "editor": frozenset({Capability.READ_LIBRARY, Capability.KEEP_OWN_STATE, Capability.EDIT_LIBRARY}),
        "reader": frozenset({Capability.READ_LIBRARY, Capability.KEEP_OWN_STATE}),
    }
)

# The role of an enabled member, for a delegated job that rechecks the
# authority of the user who asked for it (8.3.3). The shared row locks make a
# role change or a disable wait until the caller's transaction ends.
ORIGINATOR_ROLE_SQL: LiteralString = """
SELECT m.role FROM prks.library_memberships m JOIN prks.users u ON u.id = m.user_id
 WHERE m.library_id = %s AND m.user_id = %s AND u.disabled_at IS NULL
   FOR SHARE OF m, u
"""


def role_grants(role: Optional[str], capability: Capability) -> bool:
    """``role`` (None for no enabled membership) holds ``capability``."""
    return role is not None and capability in ROLE_CAPABILITIES.get(role, frozenset())


# A job acts on its own Library's content (derived rows, follow-up writes),
# never on its administration.
WORKER_CAPABILITIES = frozenset({Capability.READ_LIBRARY, Capability.EDIT_LIBRARY})

ADMIN_CAPABILITIES = LIBRARY_CAPABILITIES | {Capability.ADMIN_INSTANCE}


class Refusal(Enum):
    """A stable refusal: (code, the HTTP status ``backend.api.session`` answers with, fixed message)."""

    NOT_AUTHENTICATED = ("not_authenticated", 401, "Sign in again.")
    FORBIDDEN = ("forbidden", 403, "You do not have permission to do that.")
    # The route needs a passkey or recovery code proved within ``sessions.STEP_UP_WINDOW``.
    STEP_UP_REQUIRED = ("step_up_required", 403, "Confirm it is you with your passkey, then try again.")
    LIBRARY_EPOCH_REQUIRED = (
        "LIBRARY_EPOCH_REQUIRED",
        400,
        "This change does not say which version of the Library it was made for.",
    )
    LIBRARY_EPOCH_CHANGED = (
        "LIBRARY_EPOCH_CHANGED",
        409,
        "The Library was restored since this change was prepared; reload it.",
    )
    MAINTENANCE = ("MAINTENANCE", 503, "The Library is under maintenance; try again shortly.")

    @property
    def code(self) -> str:
        return self.value[0]

    @property
    def http_status(self) -> int:
        return self.value[1]

    @property
    def message(self) -> str:
        return self.value[2]


class AccessRefused(Exception):
    """An operation was refused before it changed anything."""

    def __init__(self, refusal: Refusal) -> None:
        super().__init__(refusal.message)
        self.refusal = refusal


_EVENT_REFUSALS = frozenset((Refusal.FORBIDDEN, Refusal.NOT_AUTHENTICATED, Refusal.STEP_UP_REQUIRED))


def record_grant(capability: Capability, user_id: Optional[str], library_id: Optional[str]) -> None:
    """An authorization a request passed is an ``access.granted`` event (ASVS 16.3.2)."""
    security_events.note_request_actor(user_id, library_id)
    security_events.record(Event.ACCESS_GRANTED, Outcome.SUCCESS, reason=capability.value,
                           actor=user_id, library=library_id)


def record_refusal(refusal: Refusal, user_id: Optional[str], library_id: Optional[str]) -> None:
    """An authorization refusal of a signed-in user is an ``access.refused`` event; epoch and maintenance answers are not."""
    if refusal in _EVENT_REFUSALS:
        security_events.record(Event.ACCESS_REFUSED, Outcome.REFUSED, reason=refusal.code,
                               actor=user_id, library=library_id)


_RECORDED_IN_WAIT: ContextVar[Optional[set[tuple[Optional[str], Optional[str]]]]] = ContextVar(
    "prks_privilege_refusals_in_wait", default=None
)


@contextmanager
def privilege_refusals_once(recorded: set[tuple[Optional[str], Optional[str]]]) -> Generator[None, None, None]:
    """Record a privilege refusal once per actor and Library while ``recorded`` is the same set.

    A start wait polls the same refusal; stderr keeps every event, so each poll must not add one.
    """
    token = _RECORDED_IN_WAIT.set(recorded)
    try:
        yield
    finally:
        _RECORDED_IN_WAIT.reset(token)


def record_privilege_refusal(exc: BaseException, user_id: Optional[str], library_id: Optional[str]) -> None:
    """A statement PostgreSQL refused for a grant or a row policy is a ``control.refused`` event."""
    if privilege_refused(exc):
        recorded = _RECORDED_IN_WAIT.get()
        if recorded is not None:
            if (user_id, library_id) in recorded:
                return
            recorded.add((user_id, library_id))
        security_events.record(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="database_privilege",
                               actor=user_id, library=library_id)


_BROWSER_SQL = """
SELECT m.role, s.expires_at, s.stepped_up_at
  FROM prks.sessions s
  JOIN prks.users u ON u.id = s.user_id
  JOIN prks.library_memberships m ON m.library_id = s.library_id AND m.user_id = s.user_id
 WHERE s.id = %(session_id)s
   AND s.user_id = %(user_id)s
   AND s.library_id = %(library_id)s
   AND s.revoked_at IS NULL
   AND s.expires_at > clock_timestamp()
   AND u.disabled_at IS NULL
"""

_WORKER_SQL = """
SELECT locked_until
  FROM prks.jobs
 WHERE id = %(job_id)s
   AND lease_id = %(lease_id)s
   AND state = 'running'
   AND locked_until > clock_timestamp()
   AND library_id IS NOT DISTINCT FROM %(library_id)s
"""


_DEVICE_SQL: LiteralString = "SELECT 1 FROM prks.devices WHERE id = %s AND user_id = %s"


def _locking(tx: Transaction, query: LiteralString, lock: LiteralString) -> LiteralString:
    return query if tx.read_only else query + lock


def _still_unexpired(tx: Transaction, deadline: datetime) -> bool:
    """``deadline`` is still ahead now, after the lock waits (see the module docs)."""
    row = tx.execute("SELECT %s > clock_timestamp() AS live", (deadline,)).fetchone()
    return row is not None and bool(row["live"])


def _proved_recently(tx: Transaction, stepped_up_at: Optional[datetime]) -> bool:
    """A passkey or recovery code was proved within ``STEP_UP_WINDOW``, now, after the lock waits."""
    if stepped_up_at is None:
        return False
    return _still_unexpired(tx, stepped_up_at + STEP_UP_WINDOW)


def _browser_capabilities(tx: Transaction, ctx: RequestContext, capability: Capability) -> frozenset[Capability]:
    if ctx.session_id is None or ctx.user_id is None or ctx.library_id is None:
        raise AccessRefused(Refusal.NOT_AUTHENTICATED)
    row = tx.execute(
        _locking(tx, _BROWSER_SQL, " FOR SHARE OF s, m, u"),
        {"session_id": ctx.session_id, "user_id": ctx.user_id, "library_id": ctx.library_id},
    ).fetchone()
    if row is None:
        # Signed out, expired, disabled, deleted, or no longer a member.
        raise AccessRefused(Refusal.NOT_AUTHENTICATED)
    if ctx.device_id is not None:
        device = tx.execute(
            _locking(tx, _DEVICE_SQL, " FOR SHARE"), (ctx.device_id, ctx.user_id)
        ).fetchone()
        if device is None:
            raise AccessRefused(Refusal.FORBIDDEN)
    if not _still_unexpired(tx, row["expires_at"]):
        raise AccessRefused(Refusal.NOT_AUTHENTICATED)
    granted = ROLE_CAPABILITIES.get(row["role"], frozenset())
    # After the capability, so a member without it learns nothing about step-up.
    if capability in granted and ctx.step_up and not _proved_recently(tx, row["stepped_up_at"]):
        raise AccessRefused(Refusal.STEP_UP_REQUIRED)
    return granted


def _worker_capabilities(tx: Transaction, ctx: RequestContext) -> frozenset[Capability]:
    if ctx.job_id is None or ctx.lease_id is None:
        raise AccessRefused(Refusal.NOT_AUTHENTICATED)
    params = {"job_id": ctx.job_id, "lease_id": ctx.lease_id, "library_id": ctx.library_id}
    if ctx.library_id is None:
        # An instance job's row has no Library; the caller's Library, if any, never shows it.
        with enter_instance_scope(tx, InstanceScope.JOB_QUEUE):
            row = tx.execute(_locking(tx, _WORKER_SQL, " FOR SHARE"), params).fetchone()
    else:
        row = tx.execute(_locking(tx, _WORKER_SQL, " FOR SHARE"), params).fetchone()
    if row is None:
        # Reclaimed, expired, cancelled (a restore cancels the Library's jobs) or finished.
        raise AccessRefused(Refusal.NOT_AUTHENTICATED)
    if not _still_unexpired(tx, row["locked_until"]):
        raise AccessRefused(Refusal.NOT_AUTHENTICATED)
    return WORKER_CAPABILITIES if ctx.library_id is not None else frozenset()


def _admin_capabilities(tx: Transaction, ctx: RequestContext) -> frozenset[Capability]:
    if ctx.library_id is None:
        return frozenset({Capability.ADMIN_INSTANCE})
    exists = tx.execute(
        _locking(tx, "SELECT 1 FROM prks.libraries WHERE id = %s", " FOR SHARE"), (ctx.library_id,)
    ).fetchone()
    return ADMIN_CAPABILITIES if exists is not None else frozenset({Capability.ADMIN_INSTANCE})


def authorize(tx: Transaction, ctx: RequestContext, capability: Capability) -> None:
    """Refuse unless ``ctx`` holds ``capability`` now; call it before any write or read.

    Raises :class:`AccessRefused`: ``NOT_AUTHENTICATED`` when the session, the
    user, the membership or the job lease is gone, and ``FORBIDDEN`` when the
    actor is who it says but lacks the capability (or claims a device that is
    not its own). Library capabilities apply to ``ctx.library_id`` only.
    """
    if ctx.source is Source.BROWSER:
        granted = _browser_capabilities(tx, ctx, capability)
    elif ctx.source is Source.WORKER:
        granted = _worker_capabilities(tx, ctx)
    else:
        granted = _admin_capabilities(tx, ctx)
    if capability not in granted:
        raise AccessRefused(Refusal.FORBIDDEN)
