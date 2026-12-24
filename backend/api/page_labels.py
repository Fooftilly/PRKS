"""PDF page labels HTTP controller: ``/api/works/:id/page-labels`` (#446).

- ``GET``: the mapping the Work's PDF shows, the labels of the uploaded
  file, and whether the stored bytes hold them.
- ``PUT`` with ``{base_revision, base_document_version, ranges}``: store
  the user's mapping (``ranges: null`` goes back to the file's own labels)
  and queue its write into the stored PDF. ``409 PAGE_LABELS_STALE`` when
  ``base_revision`` is not the current revision or
  ``base_document_version`` does not name the Work's PDF (it was
  replaced); the client reads again.

The commands (``backend/domain/page_labels/commands``) are imported when a
route runs (no PostgreSQL module at import time).
"""

from __future__ import annotations

from backend.api.common import objects
from backend.api_contract.operation import Operation, body, error, ok
from backend.api_contract.page_labels import PageLabels, PageLabelsRefused, PageLabelsSaveRequest, PageLabelsStale
from backend.web.http import Request, Response, json_response
from backend.web.routing import Cost, Outcome, route


def _not_found(req: Request, which: str) -> Response:
    message = "Work has no managed PDF" if which == "work_pdf_not_found" else "Work not found"
    return json_response(req, 404, {"error": message})


def read(req: Request) -> Response:
    from backend.domain.page_labels import commands

    try:
        return json_response(req, 200, commands.read(*req.actor, objects(req), req.params["work_id"]))
    except commands.NotFound as e:
        return _not_found(req, str(e))


def save(req: Request) -> Response:
    from backend.domain.page_labels import commands
    from backend.domain.page_labels.rules import PageLabelsRefused as Refused

    try:
        return json_response(req, 200, commands.save(*req.actor, objects(req), req.params["work_id"], req.data))
    except commands.NotFound as e:
        return _not_found(req, str(e))
    except Refused as e:
        return json_response(req, 400, {"error": str(e), "code": e.code})
    except commands.Stale:
        return json_response(req, 409, {"error": "The page labels changed. Read them again.",
                                        "code": commands.STALE})


_TAG = "annotations"
_PATH = "/api/works/{work_id}/page-labels"
_NO_PDF = error("No such Work, or it has no managed PDF.")

ROUTES = (
    route("GET", _PATH, read, cost=Cost.RENDER, contract=Operation(
        "getPageLabels", "The page labels a Work's PDF shows", _TAG,
        {200: ok(PageLabels, "The mapping and its revision."), 404: _NO_PDF},
        description="A label is the identifier printed on a page. It never identifies a page: "
                    "navigation and annotations use the page index.")),
    route("PUT", _PATH, save, outcome=Outcome.IDEMPOTENT, cost=Cost.RENDER, contract=Operation(
        "savePageLabels", "Set a Work's PDF page labels", _TAG,
        {200: ok(PageLabels, "Stored; the new state."),
         400: ok(PageLabelsRefused, "A malformed mapping, or a file that cannot be read as a PDF."),
         404: _NO_PDF,
         409: ok(PageLabelsStale, "Not the current revision, or the PDF was replaced.")},
        request=body(PageLabelsSaveRequest),
        description="The labels are written into the stored PDF by a background job; "
                    "``pdf_current`` says when it has run.")),
)
