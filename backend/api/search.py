"""Search HTTP controller (PG-C3 #642).

``GET /api/search``: ``?q=`` keyword search, ``?tag=`` the Tag filter,
``?author=``, ``?publisher=``, ``?copy_kind=`` and ``?copy_place=`` filters, and ``?any=1`` to OR one term
across them and add the Works whose PDF text matches ``q``. The answer is a
JSON array of Work summaries (``200``, no ETag), each with ``matches``: the
fields other than title and credits that hold a word of ``q``.

A ``q`` past a limit of ``queries.split_query`` is ``400`` with
``QUERY_TOO_LONG`` or ``QUERY_TOO_COMPLEX``.

The call goes to ``backend/domain/search/search_commands`` for the admitted
request's context on the served Library's database, so authorization stays in
``library_query``.

``GET /api/search/notes`` finds free Notes and notes of files with the same
``q``.

``POST /api/works/reindex-pdf-text`` queues the text rebuild (``force`` is
accepted and asks for nothing more: a rebuild re-extracts only what has no
current row).
"""

from __future__ import annotations

from backend.api_contract.boundary import dump_response
from backend.api_contract.notes import FoundNotes
from backend.api_contract.operation import Operation, Param, body, error, ok
from backend.api_contract.works import SearchResult, TextRebuildQueued, TextRebuildRequest
from backend.web.http import Request, Response, json_response
from backend.web.routing import Cost, Outcome, route

PATH = "/api/search"

_ANY_ON = ("1", "true", "yes")


def search(req: Request) -> Response:
    from backend.domain.search import queries, search_commands

    try:
        data = search_commands.search(
            *req.actor,
            q=req.query_value("q"),
            tag=req.query_value("tag"),
            filters=search_commands.Filters(author=req.query_value("author"), publisher=req.query_value("publisher"),
                                            copy_kind=req.query_value("copy_kind"),
                                            copy_place=req.query_value("copy_place")),
            any_mode=req.query_value("any") in _ANY_ON,
        )
    except queries.QueryRefused as refused:
        return json_response(req, 400, {"error": str(refused), "code": refused.code})
    return json_response(req, 200, data)


def found_notes(req: Request) -> Response:
    from backend.domain.search import found_notes, queries

    kind = req.query_value("kind")
    if kind not in ("", "note"):
        return json_response(req, 400, {"error": "The kind is not valid.", "code": "INVALID_FILTER"})
    try:
        data = found_notes.found_notes(
            *req.actor, req.query_value("q"), req.query_value("any") in _ANY_ON, free=kind == "note",
            limit=req.query_number("limit", found_notes.DEFAULT_LIMIT, 1, found_notes.MAX_LIMIT),
            offset=req.query_number("offset", 0, 0))
    except queries.QueryRefused as refused:
        return json_response(req, 400, {"error": str(refused), "code": refused.code})
    except ValueError as refused:
        return json_response(req, 400, {"error": str(refused), "code": "INVALID_FILTER"})
    return json_response(req, 200, dump_response(FoundNotes, data))


def reindex_pdf_text(req: Request) -> Response:
    from backend.domain.search import search_commands

    summary = search_commands.queue_text_rebuild(*req.actor)
    return json_response(req, 200, {"status": "ok", **summary})


def _filter(name: str, description: str) -> Param:
    return Param(name, description=description)


ROUTES = (
    route("GET", PATH, search, cost=Cost.SEARCH, contract=Operation(
        "searchWorks", "Search the Works by keywords, Tag, author or publisher", "works",
        {200: ok(list[SearchResult], "The matching Work summaries (no ETag)."),
         400: error("The search is longer than 500 characters (QUERY_TOO_LONG), or has more than 100 words or a "
                    "word of more than 50 parts, or more than 12 bangs (QUERY_TOO_COMPLEX).")},
        params=(_filter("q", "Keywords: at most 500 characters, 100 words split at spaces, ``-`` and ``_``, and "
                             "50 parts split at punctuation in one word. Words in quotation marks (``\"…\"``, "
                             "``“…”``, ``„…“``, ``«…»``) are found only as this phrase. A bang limits the "
                             "search to the text after it, up to the next bang: ``!a`` author, ``!y`` year or span, "
                             "``!j`` journal, ``!t`` tag, ``!n`` notes, ``!h`` highlights and their comments, ``!pdf`` text of the PDF, ``!s`` status, "
                             "``!type`` document type."), _filter("tag", "A Tag name."),
                _filter("author", "An author name."), _filter("publisher", "A publisher name."),
                _filter("copy_kind", "``paper``: only the Works with a copy on paper."),
                _filter("copy_place", "Where the paper copy is. Ignored without ``copy_kind``."),
                Param("any", schema={"type": "string"},
                      description="``1``, ``true`` or ``yes``: OR one term across the filters and add "
                                  "the Works whose PDF text matches ``q`` and the "
                                  "filters. Ignored with ``tag``: the Tag filter wins.")))),
    route("GET", "/api/search/notes", found_notes, cost=Cost.SEARCH, contract=Operation(
        "searchNotes", "Search the free Notes and the notes of files", "notes",
        {200: ok(FoundNotes, "A part of them, the one changed last first, and how many there are."),
         400: error("The search is past a limit of ``/api/search`` (QUERY_TOO_LONG, QUERY_TOO_COMPLEX), or an unknown "
                    "kind or a number out of its range (INVALID_FILTER).")},
        params=(_filter("q", "The text of a search with its bangs, as for ``/api/search``. The notes hold the words of "
                             "``!n``, else those of the text. The other parts limit the files, and leave the free "
                             "Notes out."), _filter("any", "The mode of the search, as for ``/api/search``."),
                _filter("kind", "``note``: only free Notes."),
                Param("limit", schema={"type": "integer", "minimum": 1, "maximum": 200, "default": 50}),
                Param("offset", schema={"type": "integer", "minimum": 0, "default": 0})))),
    route("POST", "/api/works/reindex-pdf-text", reindex_pdf_text, outcome=Outcome.UNPROTECTED, contract=Operation(
        "queuePdfTextRebuild", "Queue the rebuild of the PDF text index", "works",
        {200: ok(TextRebuildQueued, "Queued, or one already was; the counters are zero.")},
        request=body(TextRebuildRequest, required=False))),
)
