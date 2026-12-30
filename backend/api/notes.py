"""Notes HTTP controller (#2346).

``/api/notes`` (the list, ``?q=`` searches it), ``/api/notes/{id}`` and
``/api/notes/{id}/note-mentions``. Notes are written through ``/api/sync``.

The commands are imported when a route runs: the served app loads no
PostgreSQL module at import time (``tests/test_e2e_policy.py``).
"""

from __future__ import annotations

from urllib.parse import unquote

from backend.api.common import revalidated
from backend.api_contract.notes import NoteDetail, NoteSummary
from backend.api_contract.operation import Param, error
from backend.api_contract.operation import revalidated as revalidated_read
from backend.api_contract.research import NoteMentions
from backend.web.http import Request, Response, json_response
from backend.web.routing import Cost, route


def _id(req: Request) -> str:
    return unquote(req.params["note_id"])


def listing(req: Request) -> Response:
    from backend.domain.notes import commands
    from backend.domain.search.queries import QueryRefused

    try:
        found = commands.listing(*req.actor, req.query_value("q") or "")
    except QueryRefused as refused:
        return json_response(req, 400, {"error": str(refused), "code": refused.code})
    return revalidated(req, "notes", found)


def detail(req: Request) -> Response:
    from backend.domain.notes import commands

    return revalidated(req, "note", commands.detail(*req.actor, _id(req)), "Note not found")


def note_mentions(req: Request) -> Response:
    from backend.domain.research import note_links

    return revalidated(req, "note-mentions", note_links.note_mentions(*req.actor, "note", _id(req)))


_TAG = "Notes"
_ID = "/api/notes/{note_id}"

ROUTES = (
    route("GET", "/api/notes", listing, cost=Cost.SEARCH, contract=revalidated_read(
        "listNotes", "The Notes, or the ones a search finds", _TAG, list[NoteSummary],
        "The Note changed last comes first. With ``q``, a title that holds every word comes before a text that does.",
        {400: error("The search is longer than 500 characters (QUERY_TOO_LONG), or has more than 100 words or a "
                    "word of more than 50 parts (QUERY_TOO_COMPLEX).")},
        params=(Param("q", description="Words that the title or the text must hold."),))),
    route("GET", _ID, detail, contract=revalidated_read(
        "getNote", "One Note", _TAG, NoteDetail, "The Note with the revision of its title and of its text.",
        {404: error("No such Note.")})),
    route("GET", _ID + "/note-mentions", note_mentions, contract=revalidated_read(
        "getNoteNoteMentions", "The notes that link to a Note", _TAG, NoteMentions,
        "The notes with each link. Empty when none links to the Note, also when there is no such Note.")),
)
