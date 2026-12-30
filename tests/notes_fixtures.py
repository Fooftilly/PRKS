"""Notes a test arranges a Library with."""

from __future__ import annotations

from backend.db.database import Database
from backend.domain.entity_ids import generate
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import library_command
from backend.domain.identity.request_context import RequestContext
from backend.domain.notes import notes


def add_note(database: Database, ctx: RequestContext, title: str, text: str = "") -> str:
    """A new Note's id."""
    note_id = generate("N")
    library_command(database, ctx, Capability.EDIT_LIBRARY,
                    lambda scope: notes.create(scope, note_id, {"title": title, "text": text}))
    return note_id
