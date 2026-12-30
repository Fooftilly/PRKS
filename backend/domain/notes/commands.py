"""The Note reads for one actor: what ``backend/api/notes.py`` calls.

Each is one snapshot authorized for ``READ_LIBRARY``. Every write is a sync
operation (:mod:`backend.sync.handlers.note`).
"""

from __future__ import annotations

from typing import Any, Optional

from backend.db.database import Database
from backend.domain.identity.library_scope import library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.notes import notes


def listing(db: Database, ctx: RequestContext, query: str) -> list[dict[str, Any]]:
    return library_query(db, ctx, lambda scope: notes.listing(scope, query))


def detail(db: Database, ctx: RequestContext, note_id: str) -> Optional[dict[str, Any]]:
    return library_query(db, ctx, lambda scope: notes.detail(scope, note_id))
