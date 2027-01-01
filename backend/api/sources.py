"""``POST /api/sources/describe``: what an outside source says about one item (``docs/sources.md``)."""

from __future__ import annotations

import logging
import math

from backend.api.common import picture_preview, typed_body
from backend.api_contract.operation import Operation, body, error, ok
from backend.api_contract.sources import SourceItem, SourceItemRequest
from backend.domain.sources import registry
from backend.domain.sources.interface import Unavailable, Wait
from backend.web.http import Request, Response, json_response
from backend.web.routing import Cost, Outcome, route

LOGGER = logging.getLogger("prks.server")


def retry_header(wait: Wait) -> tuple[tuple[str, str], ...]:
    return (("Retry-After", str(max(1, math.ceil(wait.seconds)))),)


def describe(req: Request) -> Response:
    """Admitted like an edit, so only someone who may add the item makes PRKS send a request."""
    sent, refusal = typed_body(req, SourceItemRequest)
    if refusal is not None:
        return refusal
    source = registry.SOURCES.get(sent["source"])
    if source is None or not source.is_id(sent["id"]):
        return json_response(req, 400, {"error": "No item of a source PRKS knows.", "code": "SOURCE_ITEM_INVALID"})
    try:
        found = registry.describe(source, sent["id"])
    except Wait as wait:
        LOGGER.info("source_described source=%s outcome=wait", source.id)
        return json_response(req, 503, {"error": "The source asks to wait.", "code": "SOURCE_BUSY"}, headers=retry_header(wait))
    except Unavailable:
        LOGGER.info("source_described source=%s outcome=unavailable", source.id)
        return json_response(req, 502, {"error": "The source did not answer.", "code": "SOURCE_UNAVAILABLE"})
    LOGGER.info("source_described source=%s outcome=%s", source.id, "found" if found else "none")
    if found is None:
        return json_response(req, 404, {"error": "The source has no such public item.", "code": "SOURCE_ITEM_NOT_FOUND"})
    return json_response(req, 200, {
        "source": source.id, "id": found.id, "url": source.page_of(found.id), "medium": found.medium,
        "fields": found.fields, "rights": found.rights, "version": found.version, "pages": found.pages,
        "parts": [{"id": one.id, "name": one.name, "title": one.title, "seconds": one.seconds} for one in found.parts],
        "pdfs": [{"name": one.name, "title": one.title, "size": one.size} for one in found.pdfs],
        "saving": found.saving, "why_not": found.why_not, "view": found.view, "playable": found.playable and source.player is not None,
        "picture_url": found.picture_url, "picture": picture_preview(found.picture_url),
    })


ROUTES = (
    route("POST", "/api/sources/describe", describe, outcome=Outcome.NO_EFFECT, fetches=True, cost=Cost.LOOKUP, contract=Operation(
        "describeSourceItem", "What an outside source says about one item", "sources",
        {200: ok(SourceItem, "The record, the rights, the PDFs and the parts. Nothing was saved."),
         400: error("Another source, or no identifier of it (SOURCE_ITEM_INVALID)."),
         404: error("The source has no such public item (SOURCE_ITEM_NOT_FOUND)."),
         502: error("The source did not answer (SOURCE_UNAVAILABLE)."),
         503: error("The source or its limit asks to wait (SOURCE_BUSY); ``Retry-After`` says how long.")},
        request=body(SourceItemRequest),
        description="Sends requests from the server to the source, and one for the picture. Needs the right to edit.")),
)
