"""Dictionaries HTTP controller: ``/api/dictionaries`` (#2349).

- ``GET /api/dictionaries``: every dictionary PRKS can download, with its size and its state in this Library.
- ``PUT /api/dictionaries/:language``: starts the download, or uses the copy the installation already has.
- ``DELETE /api/dictionaries/:language``: removes it from the Library; both answer the list.
- ``GET /api/dictionaries/word?text=``: the entries of a word or short phrase, from this server's database only.

Adding and removing are Library administration (``backend/api/session.py``).
"""

from __future__ import annotations

from backend.api_contract.dictionaries import DictionaryList, LookedUpWord
from backend.api_contract.operation import Operation, Param, error, ok
from backend.web.http import Request, Response, json_response
from backend.web.routing import Body, Cost, Outcome, route


def list_dictionaries(req: Request) -> Response:
    from backend.domain.dictionaries import library as dictionaries

    return json_response(req, 200, {"dictionaries": dictionaries.listed(*req.actor)})


def add(req: Request) -> Response:
    from backend.domain.dictionaries import library as dictionaries

    try:
        listed = dictionaries.added(*req.actor, req.params["language"])
    except dictionaries.DictionaryRefused as refused:
        return json_response(req, 404, {"error": str(refused)})
    return json_response(req, 200, {"dictionaries": listed})


def remove(req: Request) -> Response:
    from backend.domain.dictionaries import library as dictionaries

    try:
        listed = dictionaries.removed(*req.actor, req.params["language"])
    except dictionaries.DictionaryRefused as refused:
        return json_response(req, 404, {"error": str(refused)})
    return json_response(req, 200, {"dictionaries": listed})


def look_up(req: Request) -> Response:
    from backend.domain.dictionaries import library as dictionaries

    try:
        found = dictionaries.looked_up(
            *req.actor, req.query_value("text"), work_id=req.query_value("work"), app_language=req.query_value("app"))
    except dictionaries.DictionaryRefused as refused:
        return json_response(req, 400, {"error": str(refused)})
    return json_response(req, 200, found)


_TAG = "dictionaries"
_NOT_FOUND = error("PRKS has no dictionary of that language.")

ROUTES = (
    route("GET", "/api/dictionaries", list_dictionaries, contract=Operation(
        "listDictionaries", "The dictionaries for looking up a word", _TAG,
        {200: ok(DictionaryList, "Every dictionary, with its state in this Library.")})),
    route("GET", "/api/dictionaries/word", look_up, cost=Cost.SEARCH, contract=Operation(
        "lookUpWord", "Look up a word", _TAG,
        {200: ok(LookedUpWord, "Its entries, the nearest words when it has none, and the number of Files with it."),
         400: error("The text is no word or short phrase.")},
        params=(Param("text", description="The selected text, in any inflected form, in Latin or Cyrillic."),
                Param("work", description="The File it stands in: the dictionary of its language is read first."),
                Param("app", description="The language of the app, as a BCP 47 tag: read next.")),
        description="Reads the database of this server only.")),
    route("PUT", "/api/dictionaries/{language}", add, Body.NONE, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "addDictionary", "Download a dictionary", _TAG,
        {200: ok(DictionaryList, "A job downloads it, or it is there already."), 404: _NOT_FOUND},
        description="Needs the Library owner.")),
    route("DELETE", "/api/dictionaries/{language}", remove, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "removeDictionary", "Remove a dictionary", _TAG,
        {200: ok(DictionaryList, "Removed. The entries go when no other Library uses them."), 404: _NOT_FOUND},
        description="Needs the Library owner.")),
)
