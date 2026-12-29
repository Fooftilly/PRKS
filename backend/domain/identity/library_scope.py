"""Library-scoped commands and queries with epoch fencing (``docs/postgresql-architecture.md`` §5.2, §9.4, §11.4; L-ID-1 #626).

Every Library-scoped mutation goes through :func:`library_command`, which
runs the caller's function in **one** transaction. It takes every lock it
needs first, in one fixed order, and only then decides:

1. Enter ``ctx.library_id`` (``backend.db.library_isolation.enter_library``):
   from here on row-level security shows and accepts only this Library's
   rows (§9.4).
2. ``pg_try_advisory_xact_lock_shared`` on the Library maintenance key. A
   restore takes the same key exclusively (R3) before it commits its
   replacement and advances the epoch (R4); if it holds or waits for it
   now, the command will refuse ``MAINTENANCE`` instead of queueing behind
   it (step 5).
3. ``SELECT epoch, maintenance FROM prks.libraries … FOR SHARE`` (``FOR NO KEY
   UPDATE`` for a command that changes the Library row itself, below). It is
   skipped when step 2 did not get the lock, so a command never queues
   behind a restore that holds the row.
4. ``authorize(tx, ctx, capability)``, which locks the session, membership,
   user and claimed device rows ``FOR SHARE`` and then checks expiry against
   ``clock_timestamp()``, after every lock wait of steps 2–4. A command needs
   ``EDIT_LIBRARY`` or ``ADMIN_LIBRARY``, or ``KEEP_OWN_STATE`` when it
   writes only rows of the acting user; ``READ_LIBRARY`` never authorizes
   a write.
5. Only an authorized actor gets past step 4, so only an authorized actor
   learns the Library's state: a held restore lock or a committed
   maintenance flag refuses ``MAINTENANCE``, and an epoch other than
   ``ctx.epoch`` (older or newer) refuses ``LIBRARY_EPOCH_CHANGED``.
6. The caller's function, given a :class:`LibraryScope`.

**Refusal precedence.** An actor that is not signed in (or whose session,
membership, account or job lease is gone) gets ``NOT_AUTHENTICATED``; one
without the capability, or claiming a device that is not its own, gets
``FORBIDDEN``; only then can an authorized actor get ``MAINTENANCE`` or
``LIBRARY_EPOCH_CHANGED``. A missing or malformed epoch is refused
(``LIBRARY_EPOCH_REQUIRED``) before any of that, because it needs no
database: it says nothing about the Library.

Each refusal raises inside the transaction, so it rolls back with nothing
written. Once step 5 passes, the epoch cannot change before the command
commits, for two independent reasons: the shared advisory lock makes a
restore's exclusive lock (and so its epoch change) wait for this command, and
the Library row lock makes any ``UPDATE`` of the Library row wait for it as
well. A command prepared against an older epoch therefore never commits,
whether it comes from a browser, a durable operation or a job.

**Changing the Library row.** Content commands share the Library row
(``FOR SHARE``), so they run concurrently. A command that updates
``prks.libraries`` itself (settings, its name, or a job recording the
search folding of a completed rebuild, §8.6) must say so with
``updates_library=True``: it locks the row ``FOR NO KEY UPDATE`` at step 3
instead, so two such commands queue on the row rather than both holding a
share lock and deadlocking when each tries to upgrade it. It waits for
content commands in flight and holds new ones only for its own short
transaction. Without the flag, :class:`LibraryScope` refuses any statement
that names the ``libraries`` table together with an ``UPDATE``, ``DELETE``
or ``MERGE`` keyword (a broad textual check, so it also catches ``MERGE``,
odd spacing, quoting and ``FOR UPDATE``). Lock order everywhere: the
maintenance key, the Library row, then the identity rows.

**Scope lifetime.** A :class:`LibraryScope` (and the transaction handle and
cursors behind it) is valid only while the caller's function runs. It is
closed when the function returns or raises, on every attempt of a retried
SERIALIZABLE command, so a scope kept past that point cannot run SQL outside
the checks it was issued under.

A mutation without an acted-on epoch is refused (``LIBRARY_EPOCH_REQUIRED``)
before any database work. Identity and instance operations act on no Library
and take no epoch: bootstrap, login, sign-out and session renewal keep their
own transactions, and instance administration uses :func:`instance_command`.

:func:`library_query` runs a read in one ``REPEATABLE READ READ ONLY``
snapshot, authorized for ``READ_LIBRARY``, and gives the current epoch for
the response to carry. Reads are not fenced by epoch.

**Trust boundary.** These helpers enforce the authenticated actor, the
capability, the maintenance lock and the epoch. Row-level security
(``backend.db.library_isolation``, §9.4) enforces that a statement's rows
belong to the Library: a predicate that names ``%(library_id)s`` without
filtering on it, such as ``%(library_id)s::text IS NOT NULL AND id =
%(tag_id)s``, still reads and writes only this Library's rows.
:meth:`LibraryScope.execute` refuses a statement that does not mention
``%(library_id)s`` and binds that parameter from the context, a fast first
guard that keeps the predicate explicit. :meth:`LibraryScope.execute_unscoped`
skips that check, for statements on tables without a Library column.
:meth:`LibraryScope.instance_scope` is the reviewed way for one block of a
command to act across Libraries (an object held by another Library, an
instance job).
"""

from __future__ import annotations

import re
from collections.abc import Callable, Generator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, LiteralString, Optional, TypeVar

import psycopg
from psycopg.rows import DictRow

from backend.db.database import Database, Isolation, Transaction
from backend.db.library_isolation import InstanceScope, enter_instance_scope, enter_library
from backend.domain.identity.authorization import (
    LIBRARY_CAPABILITIES,
    MUTATION_CAPABILITIES,
    AccessRefused,
    Capability,
    Refusal,
    authorize,
)
from backend.domain.identity.request_context import RequestContext, Source

T = TypeVar("T")

# The Library maintenance lock key, ``lib_key(L)`` in §11.4: a 64-bit hash of
# the Library id. Restore and its recovery take it exclusively with this same
# expression.
LIBRARY_LOCK_KEY_SQL: LiteralString = "hashtextextended('prks.library:' || %s, 0)"

# The commands' shared try-lock on that key, written out in full (a test
# pins it to LIBRARY_LOCK_KEY_SQL).
_TRY_LOCK_SHARED_SQL: LiteralString = (
    "SELECT pg_try_advisory_xact_lock_shared(hashtextextended('prks.library:' || %s, 0)) AS locked"
)

_EPOCH_SQL: LiteralString = (
    "SELECT epoch, maintenance IS NOT NULL AS in_maintenance FROM prks.libraries WHERE id = %s"
)
_EPOCH_FOR_SHARE_SQL: LiteralString = (
    "SELECT epoch, maintenance IS NOT NULL AS in_maintenance FROM prks.libraries WHERE id = %s FOR SHARE"
)
_EPOCH_FOR_UPDATE_SQL: LiteralString = (
    "SELECT epoch, maintenance IS NOT NULL AS in_maintenance FROM prks.libraries WHERE id = %s "
    "FOR NO KEY UPDATE"
)

_SCOPE_PARAMETER = "%(library_id)s"

# A statement that may change or lock the Library row for update (textual, like
# the scope check, and deliberately broad): it names the ``libraries`` table
# anywhere and has an UPDATE, DELETE or MERGE keyword anywhere, so ``MERGE
# INTO``, ``prks . libraries``, quoted names and ``FOR [NO KEY] UPDATE`` are
# all caught. A content statement that only reads ``libraries`` inside an
# UPDATE is refused too; it has no reason to touch that table.
_LIBRARIES_TABLE = re.compile(r'(?<![\w$])"?libraries"?(?![\w$])', re.IGNORECASE)
_WRITE_OR_LOCK_KEYWORD = re.compile(r"\b(?:UPDATE|DELETE|MERGE)\b", re.IGNORECASE)


def _may_change_library_row(query: str) -> bool:
    return bool(_LIBRARIES_TABLE.search(query) and _WRITE_OR_LOCK_KEYWORD.search(query))


class ScopeClosed(RuntimeError):
    """A :class:`LibraryScope` was used after the function it was given to returned."""


@dataclass
class _Lifetime:
    open: bool = True


@dataclass(frozen=True)
class LibraryScope:
    """The transaction of an authorized, epoch-checked Library operation, while its function runs."""

    _tx: Transaction
    library_id: str
    epoch: int  # the Library's current epoch (equal to ctx.epoch in a command)
    _updates_library: bool = False
    _lifetime: _Lifetime = field(default_factory=_Lifetime, repr=False, compare=False)
    actor: Optional[str] = None  # the account the operation acts for; None for host work

    def execute(
        self, query: LiteralString, params: Mapping[str, Any] | None = None
    ) -> psycopg.Cursor[DictRow]:
        """Run a statement that mentions ``%(library_id)s``, with that parameter bound to this Library.

        The check is textual; row-level security keeps a predicate that does
        not filter on the parameter inside this Library.
        """
        self._check(query)
        if _SCOPE_PARAMETER not in query:
            raise ValueError("a Library-scoped statement must filter by %(library_id)s")
        if params is not None and "library_id" in params:
            raise ValueError("library_id comes from the request context, not the caller")
        return self._tx.execute(query, {**(params or {}), "library_id": self.library_id})

    def execute_unscoped(
        self, query: LiteralString, params: Mapping[str, Any] | tuple[Any, ...] | None = None
    ) -> psycopg.Cursor[DictRow]:
        """Run a statement without the textual Library check.

        For tables without a Library column (users, devices, instance). Row-level
        security still binds it to this Library.
        """
        self._check(query)
        return self._tx.execute(query, params)

    @contextmanager
    def instance_scope(self, reason: InstanceScope) -> Generator[None]:
        """Run the block across Libraries (``enter_instance_scope``); the scope ends with it."""
        self._check("")
        with enter_instance_scope(self._tx, reason):
            yield

    def _check(self, query: str) -> None:
        if not self._lifetime.open:
            raise ScopeClosed("this Library scope has ended")
        if not self._updates_library and _may_change_library_row(query):
            raise ValueError("a command that changes prks.libraries must pass updates_library=True")


def _within(tx: Transaction, library_id: str, epoch: int, updates_library: bool,
            fn: Callable[[LibraryScope], T], actor: Optional[str]) -> T:
    lifetime = _Lifetime()
    try:
        return fn(LibraryScope(tx, library_id, epoch, updates_library, lifetime, actor))
    finally:
        lifetime.open = False


def _take_maintenance_lock(tx: Transaction, library_id: str) -> bool:
    row = tx.execute(_TRY_LOCK_SHARED_SQL, (library_id,)).fetchone()
    return row is not None and bool(row["locked"])


def _current_epoch(tx: Transaction, library_id: str, *, lock: LiteralString) -> Optional[tuple[int, bool]]:
    row = tx.execute(lock, (library_id,)).fetchone()
    return None if row is None else (int(row["epoch"]), bool(row["in_maintenance"]))


def library_command(
    db: Database,
    ctx: RequestContext,
    capability: Capability,
    fn: Callable[[LibraryScope], T],
    *,
    isolation: Isolation = Isolation.READ_COMMITTED,
    updates_library: bool = False,
    lock_first: Optional[Callable[[Transaction], None]] = None,
) -> T:
    """Run the mutation ``fn`` for ``ctx`` after the lock, authorization and epoch checks.

    Raises :class:`AccessRefused` with nothing written when a check fails.
    ``fn`` may be called again when a SERIALIZABLE command is retried, each
    time with a new scope. ``updates_library=True`` (an ``ADMIN_LIBRARY``
    command, or a job recording derived state such as the search folding,
    that changes the ``prks.libraries`` row) locks that row for update
    before authorizing; see the module docs. ``lock_first`` takes row locks
    after the Library row and before authorization, for a command that
    must lock the asking session in one order with other rows.
    """
    if capability not in MUTATION_CAPABILITIES:
        raise ValueError("library_command takes KEEP_OWN_STATE, EDIT_LIBRARY or ADMIN_LIBRARY")
    if updates_library and capability is not Capability.ADMIN_LIBRARY and ctx.source is not Source.WORKER:
        raise ValueError("only an ADMIN_LIBRARY command or a job changes the Library row")
    row_lock = _EPOCH_FOR_UPDATE_SQL if updates_library else _EPOCH_FOR_SHARE_SQL
    library_id = ctx.library_id
    if library_id is None:
        raise AccessRefused(Refusal.FORBIDDEN)
    acted_on = ctx.epoch
    if acted_on is None:
        raise AccessRefused(Refusal.LIBRARY_EPOCH_REQUIRED)

    def run(tx: Transaction) -> T:
        enter_library(tx, library_id)
        locked = _take_maintenance_lock(tx, library_id)
        # Without the maintenance lock, a restore may hold the row: never wait for it.
        current = _current_epoch(tx, library_id, lock=row_lock) if locked else None
        if locked and lock_first is not None:
            lock_first(tx)
        authorize(tx, ctx, capability)
        if not locked:
            raise AccessRefused(Refusal.MAINTENANCE)
        if current is None:  # authorize() found the membership; only a trusted context gets here
            raise AccessRefused(Refusal.FORBIDDEN)
        epoch, in_maintenance = current
        if in_maintenance:
            raise AccessRefused(Refusal.MAINTENANCE)
        if epoch != acted_on:
            raise AccessRefused(Refusal.LIBRARY_EPOCH_CHANGED)
        return _within(tx, library_id, epoch, updates_library, fn, ctx.user_id)

    return db.command(run, isolation=isolation)


def library_query(
    db: Database,
    ctx: RequestContext,
    fn: Callable[[LibraryScope], T],
    *,
    capability: Capability = Capability.READ_LIBRARY,
) -> T:
    """Run the read ``fn`` for ``ctx`` in one snapshot, after authorization."""
    if capability not in LIBRARY_CAPABILITIES:
        raise ValueError("library_query takes a Library capability")
    library_id = ctx.library_id
    if library_id is None:
        raise AccessRefused(Refusal.FORBIDDEN)

    def run(tx: Transaction) -> T:
        enter_library(tx, library_id)
        authorize(tx, ctx, capability)
        current = _current_epoch(tx, library_id, lock=_EPOCH_SQL)
        if current is None:  # authorize() found the membership; only a trusted context gets here
            raise AccessRefused(Refusal.FORBIDDEN)
        return _within(tx, library_id, current[0], False, fn, ctx.user_id)

    return db.query(run)


def instance_command(db: Database, ctx: RequestContext, fn: Callable[[Transaction], T]) -> T:
    """Run an instance-wide administrative mutation (``ADMIN_INSTANCE``); no epoch.

    A context that names a Library is authorized in it, so an actor that
    lacks the capability is refused ``FORBIDDEN``, not ``NOT_AUTHENTICATED``.
    """

    def run(tx: Transaction) -> T:
        if ctx.library_id is not None:
            enter_library(tx, ctx.library_id)
        authorize(tx, ctx, Capability.ADMIN_INSTANCE)
        with enter_instance_scope(tx, InstanceScope.IDENTITY_ADMIN):
            return fn(tx)

    return db.command(run)
