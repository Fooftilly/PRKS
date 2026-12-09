"""Passages HTTP controller (#50).

``/api/works/{work_id}/passages`` (the Passages on a Work's files),
``/api/works/{work_id}/passage-ids`` (their ids, for a delete confirmation),
``/api/assets/{asset_id}/pages`` (the document a capture names),
``/api/passages`` (capture) and ``/api/passages/{id}`` (read, edit the
title, delete). The wire shapes are ``backend/api_contract/passages.py``; a
``PassageError`` is its own status with the common envelope. A capture is
keyed; an edit names the revision it opened on.

The commands are imported when a route runs: the served app loads no
PostgreSQL module at import time (``tests/test_e2e_policy.py``).
"""

from __future__ import annotations

from typing import Any
from urllib.parse import unquote

from pydantic import BaseModel

from backend.api.common import objects
from backend.api_contract.boundary import dump_response, parse_request
from backend.api_contract.errors import research_error_envelope
from backend.api_contract.operation import Operation, body, error, ok
from backend.api_contract.passages import (
    AssetPages,
    Passage,
    PassageCreateRequest,
    PassageDeleted,
    PassageUpdateRequest,
    WorkPassageIds,
)
from backend.domain.passages.rules import PassageError
from backend.web.http import Request, Response, json_response
from backend.web.routing import Outcome, route


def _param(req: Request, name: str) -> str:
    return unquote(req.params[name])


def _refused(req: Request, exc: PassageError) -> Response:
    return json_response(req, exc.http_status, research_error_envelope(message=str(exc), code=exc.code))


def _missing(req: Request, message: str) -> Response:
    return json_response(req, 404, research_error_envelope(message=message, code="not_found"))


def _fields(req: Request, model: type[BaseModel]) -> tuple[dict[str, Any] | None, Response | None]:
    """The fields the body sends, after the contract's shape check."""
    parsed, err = parse_request(model, req.data)
    if err is not None or parsed is None:
        return None, json_response(req, 400, err)
    return {name: req.data[name] for name in model.model_fields if name in req.data}, None


def of_work(req: Request) -> Response:
    from backend.domain.passages import commands

    found = commands.of_work(*req.actor, objects(req), _param(req, "work_id"))
    if found is None:
        return _missing(req, "Work not found.")
    return json_response(req, 200, dump_response(Passage, found))


def ids_of_work(req: Request) -> Response:
    from backend.domain.passages import commands

    found = commands.ids_of_work(*req.actor, _param(req, "work_id"))
    if found is None:
        return _missing(req, "Work not found.")
    return json_response(req, 200, dump_response(WorkPassageIds, {"ids": found}))


def detail(req: Request) -> Response:
    from backend.domain.passages import commands

    item = commands.detail(*req.actor, objects(req), _param(req, "passage_id"))
    if item is None:
        return _missing(req, "Passage not found.")
    return json_response(req, 200, dump_response(Passage, item))


def pages(req: Request) -> Response:
    from backend.domain.passages import commands

    try:
        found = commands.pages(*req.actor, objects(req), _param(req, "asset_id"))
    except PassageError as e:
        return _refused(req, e)
    if found is None:
        return _missing(req, "File not found.")
    return json_response(req, 200, dump_response(AssetPages, found))


def create(req: Request) -> Response:
    from backend.domain.passages import commands

    fields, refused = _fields(req, PassageCreateRequest)
    if fields is None:
        return refused  # type: ignore[return-value]
    try:
        item = commands.create(*req.actor, objects(req), fields, req.keyed)
    except PassageError as e:
        return _refused(req, e)
    return json_response(req, 201, item)


def update(req: Request) -> Response:
    from backend.domain.passages import commands

    fields, refused = _fields(req, PassageUpdateRequest)
    if fields is None:
        return refused  # type: ignore[return-value]
    base = fields.pop("base_revision")
    try:
        item = commands.update(*req.actor, objects(req), _param(req, "passage_id"), base, fields)
    except PassageError as e:
        return _refused(req, e)
    return json_response(req, 200, item)


def delete(req: Request) -> Response:
    from backend.domain.passages import commands

    try:
        commands.delete(*req.actor, _param(req, "passage_id"))
    except PassageError as e:
        return _refused(req, e)
    return json_response(req, 200, dump_response(PassageDeleted, {"status": "deleted"}))


_TAG = "Passages"
_ID = "/api/passages/{passage_id}"
_NOT_FOUND = error("No such Passage.")
_REFUSED = error("A field is malformed, too long or not allowed.")

ROUTES = (
    route("GET", "/api/works/{work_id}/passages", of_work, contract=Operation(
        "listWorkPassages", "The Passages on a Work's files", _TAG,
        {200: ok(list[Passage], "By file, then by first page."), 404: error("No such Work.")})),
    route("GET", "/api/works/{work_id}/passage-ids", ids_of_work, contract=Operation(
        "listWorkPassageIds", "The ids of the Passages on a Work's files", _TAG,
        {200: ok(WorkPassageIds, "By id."), 404: error("No such Work.")})),
    route("GET", "/api/assets/{asset_id}/pages", pages, contract=Operation(
        "readAssetPages", "The document and the page labels of a PDF file", _TAG,
        {200: ok(AssetPages, "What the file holds now."), 404: error("No such file."),
         409: error("The file cannot be read as a PDF (`source_unreadable`).")})),
    route("POST", "/api/passages", create, outcome=Outcome.KEYED, contract=Operation(
        "createPassage", "Capture a Passage on a PDF file", _TAG,
        {201: ok(Passage, "Captured."),
         200: ok(Passage, "The same request key and body again: the recorded Passage; nothing changed."),
         400: _REFUSED,
         404: error("No such file (`source_not_found`), no such Passage to correct on that file "
                    "(`corrected_passage_not_found`), or no such annotation on that file (`annotation_not_found`)."),
         409: error("The file is in the trash or not stored by PRKS (`source_unavailable`), it cannot be read as a PDF "
                    "(`source_unreadable`), it has the maximum number of Passages (`too_many_passages`), or it "
                    "holds another document than `base_document_version` names or its page labels kept "
                    "changing during the capture (`source_changed`).")},
        request=body(PassageCreateRequest),
        description="The quote, its context and the pages are stored as sent. Each geometry coordinate is "
                    "rounded to three decimal places, and each rectangle must have x0 < x1 and y0 < y1 after rounding. "
                    "None of them change later. "
                    "PRKS does not compare the quote with the file's text.")),
    route("GET", _ID, detail, contract=Operation(
        "getPassage", "Read one Passage", _TAG, {200: ok(Passage, "The Passage."), 404: _NOT_FOUND})),
    route("PATCH", _ID, update, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "updatePassage", "Edit a Passage's title", _TAG,
        {200: ok(Passage, "The Passage after the edit."), 400: _REFUSED, 404: _NOT_FOUND,
         409: error("Stale `base_revision` (`revision_conflict`).")},
        request=body(PassageUpdateRequest))),
    route("DELETE", _ID, delete, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deletePassage", "Delete a Passage", _TAG,
        {200: ok(PassageDeleted, "Deleted."), 404: _NOT_FOUND},
        description="Never deletes the file, an annotation, or a Passage that corrects this one.")),
)
