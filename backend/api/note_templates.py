"""Note template HTTP controller (#2386): the templates of the signed-in user.

The domain module is imported when a route runs: the served app loads no
PostgreSQL module at import time (``tests/test_e2e_policy.py``).
"""

from __future__ import annotations

import logging
from typing import Any, Callable
from urllib.parse import unquote

from backend.api_contract.boundary import dump_response
from backend.api_contract.note_templates import (
    NoteTemplate,
    NoteTemplateCreateRequest,
    NoteTemplateDeleted,
    NoteTemplateUpdateRequest,
)
from backend.api_contract.operation import Operation, body, error, ok
from backend.web.http import Request, Response, json_response
from backend.web.routing import Outcome, route

LOGGER = logging.getLogger("prks.api.note_templates")


def _write(req: Request, event: str, status: int, run: Callable[[], Any]) -> Response:
    from backend.domain.notes.templates import TemplateRefused

    try:
        answer = run()
    except TemplateRefused as refused:
        said = {"error": str(refused), **({"code": refused.code} if refused.code else {})}
        return json_response(req, refused.http_status, said)
    LOGGER.info(event)
    return json_response(req, status, answer)


def listing(req: Request) -> Response:
    from backend.domain.notes import templates

    return json_response(req, 200, dump_response(NoteTemplate, templates.listing(*req.actor)))


def create(req: Request) -> Response:
    from backend.domain.notes import templates

    return _write(req, "note_template_created", 201, lambda: templates.create(
        *req.actor, req.data.get("name"), req.data.get("body"), req.keyed))


def update(req: Request) -> Response:
    from backend.domain.notes import templates

    data = req.data
    return _write(req, "note_template_updated", 200, lambda: templates.update(
        *req.actor, unquote(req.params["template_id"]), data.get("base_revision"), data.get("name"), data.get("body")))


def delete(req: Request) -> Response:
    from backend.domain.notes import templates

    def run() -> dict[str, str]:
        templates.delete(*req.actor, unquote(req.params["template_id"]))
        return {"status": "deleted"}

    return _write(req, "note_template_deleted", 200, run)


_TAG = "Notes"
_ID = "/api/note-templates/{template_id}"
_NOT_FOUND = error("The signed-in user has no such template.")

ROUTES = (
    route("GET", "/api/note-templates", listing, contract=Operation(
        "listNoteTemplates", "List the note templates of the signed-in user", _TAG,
        {200: ok(list[NoteTemplate], "Ordered by name, with their texts.")})),
    route("POST", "/api/note-templates", create, outcome=Outcome.KEYED, contract=Operation(
        "createNoteTemplate", "Save a note template", _TAG,
        {201: ok(NoteTemplate, "Created."),
         200: ok(NoteTemplate, "The same request key and body again: the recorded template; nothing changed."),
         400: error("Missing or invalid PRKS-Request-Key, or a refused name or text."),
         409: error("Request key already used for another request (REQUEST_KEY_REUSED), or the user has the "
                    "maximum number of templates.")},
        request=body(NoteTemplateCreateRequest))),
    route("PATCH", _ID, update, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "updateNoteTemplate", "Change the name and the text of a note template", _TAG,
        {200: ok(NoteTemplate, "Updated."), 400: error("A refused name or text."), 404: _NOT_FOUND,
         409: error("The template changed since `base_revision` (code `revision_conflict`).")},
        request=body(NoteTemplateUpdateRequest))),
    route("DELETE", _ID, delete, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deleteNoteTemplate", "Delete a note template", _TAG,
        {200: ok(NoteTemplateDeleted, "Deleted."), 404: _NOT_FOUND},
        description="Notes that started from the template do not change.")),
)
