"""What a PostgreSQL operation family is made of (``docs/postgresql-architecture.md`` §7.3).

Kept apart from :mod:`backend.sync.protocol`, which registers the handlers,
so a handler module can import these without importing the registry.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable, Optional, Protocol

from backend.db.database import Database, Isolation
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.identity.request_context import RequestContext
from backend.storage.objects import StorageBackend

Result = tuple[int, dict[str, Any]]
#: What an edit of a record answers when it is gone or its base revision is not the current one.
STALE = frozenset({"ENTITY_NOT_FOUND", "REVISION_CONFLICT", "FUTURE_REVISION"})


class WorkFiling(Protocol):
    """Where ``CREATE_WORK`` files a new Work: its folder, playlist and roles.

    Those rows belong to the Organization and People lanes (L-O-1, L-P-1).
    The default is the Organization lane's
    :class:`backend.sync.handlers.folder.FolderFiling`, which checks and
    files the folder and the playlist and delegates the roles to the People
    half, :class:`backend.sync.handlers.work_role.RoleFiling`.
    """

    def prepare(self, scope: LibraryScope, work_id: str,
                fields: dict[str, Any]) -> dict[str, Any] | Result:
        """Check and resolve the filing before the Work exists.

        Returns the result fields to report (``folder_id``, ``playlist_id``,
        ``role_count``), or the terminal refusal (``FOLDER_NOT_FOUND``, …).
        """
        ...

    def file(self, scope: LibraryScope, work_id: str, fields: dict[str, Any],
             prepared: dict[str, Any]) -> dict[str, Any]:
        """File the Work just created; returns further result fields."""
        ...

    def filed(self, scope: LibraryScope, work_id: str) -> dict[str, Any]:
        """The result fields of ``prepare`` for a Work that exists, from where it is now."""
        ...


def default_filing() -> WorkFiling:
    # Imported here: the handler modules import this one.
    from backend.sync.handlers.folder import FolderFiling

    return FolderFiling()


@dataclass(frozen=True)
class Environment:
    """What a handler takes from outside the database."""

    filing: WorkFiling = field(default_factory=default_filing)
    #: The Library's managed objects; None where no family that reads a file runs.
    storage: Optional[StorageBackend] = None
    #: What the handler's ``read`` answered for this attempt.
    reading: Any = None


class Reread(Exception):
    """What ``read`` answered is not what the transaction holds under its locks.

    The operation runs again with a new read. ``status`` and ``result`` answer
    it, unledgered, when every read was overtaken.
    """

    def __init__(self, status: int, result: dict[str, Any]) -> None:
        super().__init__(result.get("code"))
        self.status = status
        self.result = result


class Handler(Protocol):
    """One operation family on PostgreSQL."""

    @property
    def isolation(self) -> Isolation:
        """The isolation of the transaction that applies it (§7.1)."""
        ...

    def validate(self, op: dict[str, Any]) -> None:
        """Raise ``ValueError(code)`` for what the family forbids (its rule module)."""
        ...

    def read(self, database: Database, ctx: RequestContext, op: dict[str, Any], env: Environment) -> Any:
        """What the family reads before its transaction, where a read can open a file.

        ``apply`` finds the answer in ``env.reading`` and raises
        :class:`Reread` when its locks show another state.
        """
        ...

    def apply(self, scope: LibraryScope, op: dict[str, Any], received_at: datetime,
              env: Environment) -> Result:
        """Apply the operation in the claimant's transaction."""
        ...

    def ledgered(self, op: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
        """The part of ``result`` the ledger keeps for replay."""
        ...

    @property
    def refusals(self) -> frozenset[str]:
        """The codes ``apply`` may refuse with, besides ``WORK_MERGED`` and ``PERSON_MERGED``.

        The page tries an answer it does not know again for ever, so
        ``tests/test_frontend_sync_operations.py`` sends it each of these.
        """
        ...

    @property
    def retry_constraints(self) -> frozenset[str]:
        """Constraints whose violation reruns the operation once (§7.1).

        A unique index or foreign key that is the arbiter of a race refuses
        the loser with ``23505``/``23503``, which aborts its transaction, so
        the domain refusal cannot be ledgered there. The rerun decides again
        with the winner committed and visible, and ledgers the refusal (or
        the convergence) that its own reads now find.
        """
        ...


@dataclass(frozen=True)
class FamilyHandler:
    """A handler from its parts; ``ledgered`` defaults to the whole result."""

    validate_fn: Callable[[dict[str, Any]], None]
    apply_fn: Callable[[LibraryScope, dict[str, Any], datetime, Environment], Result]
    isolation: Isolation = Isolation.READ_COMMITTED
    ledger_fn: Optional[Callable[[dict[str, Any], dict[str, Any]], dict[str, Any]]] = None
    retry_constraints: frozenset[str] = frozenset()
    read_fn: Optional[Callable[[Database, RequestContext, dict[str, Any], Environment], Any]] = None
    refusals: frozenset[str] = frozenset()

    def validate(self, op: dict[str, Any]) -> None:
        self.validate_fn(op)

    def read(self, database: Database, ctx: RequestContext, op: dict[str, Any], env: Environment) -> Any:
        return None if self.read_fn is None else self.read_fn(database, ctx, op, env)

    def apply(self, scope: LibraryScope, op: dict[str, Any], received_at: datetime,
              env: Environment) -> Result:
        return self.apply_fn(scope, op, received_at, env)

    def ledgered(self, op: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
        return result if self.ledger_fn is None else self.ledger_fn(op, result)
