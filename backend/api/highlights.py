"""Highlights HTTP controller: ``GET /api/highlights`` (#2333), the marked texts of one scope."""

from __future__ import annotations

from typing import Optional

from backend.api_contract.annotations import HighlightList
from backend.api_contract.boundary import dump_response
from backend.api_contract.operation import Operation, Param, error, ok
from backend.web.http import Request, Response, json_response
from backend.web.routing import Cost, route

_SCOPES = ("work_id", "folder_id", "project_id")
_MAX_NUMBER_DIGITS = 9


def _whole(req: Request, name: str, missing: int, least: int, most: Optional[int] = None) -> int:
    raw = req.query_value(name)
    if not raw:
        return missing
    number = int(raw) if raw.isascii() and raw.isdigit() and len(raw) <= _MAX_NUMBER_DIGITS else -1
    if number < least or (most is not None and number > most):
        raise ValueError(f"{name} is not valid.")
    return number


def highlight_list(req: Request) -> Response:
    from backend.domain.annotations import highlights
    from backend.domain.search.queries import QueryRefused

    scopes = [(name, req.query_value(name)) for name in _SCOPES if req.query_value(name)]
    values = [value for _name, value in scopes] + [req.query_value(name) for name in ("q", "search", "meaning")]
    try:
        if len(scopes) > 1:
            raise ValueError("Name one of work_id, folder_id and project_id.")
        if req.query_value("q") and req.query_value("search"):
            raise ValueError("Name one of q and search.")
        if any("\x00" in value for value in values):
            raise ValueError("A filter is not valid.")
        found = highlights.highlights(
            *req.actor, where=scopes[0] if scopes else None, q=req.query_value("q"),
            search=req.query_value("search"), any_mode=_whole(req, "any", 0, 0, 1) == 1, meaning=req.query_value("meaning"), passages=_whole(req, "passages", 0, 0, 1) == 1,
            limit=_whole(req, "limit", highlights.DEFAULT_LIMIT, 1, highlights.MAX_LIMIT),
            offset=_whole(req, "offset", 0, 0))
    except QueryRefused as refused:
        return json_response(req, 400, {"error": str(refused), "code": refused.code})
    except ValueError as refused:
        return json_response(req, 400, {"error": str(refused), "code": "INVALID_FILTER"})
    return json_response(req, 200, dump_response(HighlightList, found))


ROUTES = (
    route("GET", "/api/highlights", highlight_list, cost=Cost.SEARCH, contract=Operation(
        "listHighlights", "The highlights of a file, a Folder, a Research Project or the Library", "annotations",
        {200: ok(HighlightList, "One part of them. An unknown record has none."),
         400: error("Two scopes, both ``q`` and ``search``, a number out of its range (INVALID_FILTER), or a search past a limit "
                    "(QUERY_TOO_LONG, QUERY_TOO_COMPLEX).")},
        params=(Param("work_id", description="Only this Work."),
                Param("folder_id", description="Only the Works in this Folder, without the Folders inside it."),
                Param("project_id", description="Only the Works this Research Project refers to, itself or by a "
                                                "Passage."),
                Param("q", description="Words that the marked text or the comment has, each anywhere in it."),
                Param("search", description="In place of ``q``: the text of a search with its bangs, as for ``/api/search``. "
                                            "The highlights hold the words of ``!h``, else those of the text. The other "
                                            "parts limit the Works."),
                Param("any", description="With ``search``: 1 is the mode ``any`` of ``/api/search``.",
                      schema={"type": "integer", "minimum": 0, "maximum": 1, "default": 0}),
                Param("meaning", description="The id of a meaning."),
                Param("passages", description="1 adds the saved Passages. The Passage of a found highlight goes with its "
                                                "highlight, and each other one is an entry of the type passage. "
                                                "A meaning leaves these out.",
                      schema={"type": "integer", "minimum": 0, "maximum": 1, "default": 0}),
                Param("limit", schema={"type": "integer", "minimum": 1, "maximum": 200, "default": 50}),
                Param("offset", schema={"type": "integer", "minimum": 0, "default": 0})),
        description="A highlight belongs to the file its Work shows. Without a scope the whole Library is read.")),
)
