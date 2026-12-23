"""Saved remote images HTTP controller (#1351).

``GET /api/remote-images?url=<URL>`` serves the Library's saved copy
of a remote image its content names: a video File's thumbnail or a figure in
a note. A copy saved from an ``http`` URL is served; PRKS fetches only
``https``. The page loads every such image from here, never from the other
site (CSP ``img-src 'self'``).

On a miss an editor fetches the URL and saves the copy in one command, at
the epoch admission read (``backend.api.session``: an ``<img>`` sends none),
as the portrait route does. Only a request the PRKS page sent
(``Sec-Fetch-Site: same-origin``) saves: a GET from anywhere else changes
nothing. A miss fetches only for a request the browser marks as sent by the
PRKS page or the user (``same-origin`` or ``none``). A reader never writes
(§9.4): its miss, a ``none`` miss, and a fill a restore fenced, serve the
fetched bytes uncached. A URL the Library does not name, a miss PRKS never
fetches (not a public https URL), another sender's miss, and a fetch that
fails are ``404``. The commands are
``backend.domain.objects.remote_images``.
"""

from __future__ import annotations

import logging
from typing import Any, Mapping

from backend.api.common import objects
from backend.api.persons import image_response
from backend.runtime.log_safety import safe_log_id
from backend.media.person_image import fetch_and_prepare
from backend.api_contract.operation import ATTACHMENT, BINARY, IF_NONE_MATCH, Header, Operation, Param, Reply, error, ok
from backend.web.http import Request, Response, json_response, not_modified
from backend.web.routing import route

LOGGER = logging.getLogger("prks.server")

PATH = "/api/remote-images"


def _prepare(url: str) -> Any:
    from backend.domain.objects import remote_images

    # ``fetch_and_prepare`` is looked up when called, so a test's patch of
    # this module's binding is the one used.
    return fetch_and_prepare(url, remote_images.MAX_EDGE)


def _unavailable(req: Request) -> Response:
    """The route's own 404 (JSON), so an ``<img>`` error is told apart from an unknown path."""
    return json_response(req, 404, {"error": "Image not available", "code": "IMAGE_NOT_AVAILABLE"})


def _saved(req: Request, copy: Mapping[str, Any]) -> Response:
    """A saved copy, validated by its hash: a 304 when the client holds those bytes."""
    etag = '"%s"' % copy["sha256"]
    if req.if_none_match(etag):
        return not_modified(etag, vary=False)
    return image_response(copy["body"], copy["subtype"], etag=etag)


def remote_image(req: Request) -> Response:
    from backend.domain.identity.authorization import AccessRefused, Refusal, record_refusal
    from backend.domain.objects import remote_images

    values = req.query.get("url") or []
    url = remote_images.normalize_url(values[0]) if len(values) == 1 else None
    if url is None:
        return _unavailable(req)
    database, ctx = req.actor
    store = objects(req)
    cached = remote_images.saved(database, ctx, store, url)
    if cached is not None:
        return _saved(req, cached)
    if not remote_images.fetchable(url):
        return _unavailable(req)
    if not req.page_or_user_fetch():
        # Only the PRKS page or the user may make PRKS fetch, even uncached.
        return _unavailable(req)
    if req.same_origin_fetch():
        try:
            fresh = remote_images.save(database, ctx, store, url, _prepare)
        except AccessRefused as exc:
            # A reader may not save, and a restore since admission fences the
            # save: either way a URL the Library names is served uncached.
            if exc.refusal not in (Refusal.FORBIDDEN, Refusal.LIBRARY_EPOCH_CHANGED):
                raise
            record_refusal(exc.refusal, ctx.user_id, ctx.library_id)
        else:
            if fresh is None:
                LOGGER.info("remote_image_unavailable request_id=%s", safe_log_id(req.request_id))
                return _unavailable(req)
            if "sha256" in fresh:
                return _saved(req, fresh)
            return image_response(fresh["body"], fresh["subtype"])
    prepared = _prepare(url) if remote_images.is_named(database, ctx, url) else None
    if prepared is None:
        LOGGER.info("remote_image_unavailable request_id=%s", safe_log_id(req.request_id))
        return _unavailable(req)
    return image_response(prepared.body, prepared.subtype)


ROUTES = (
    route("GET", PATH, remote_image, fetches=True, contract=Operation(
        "getRemoteImage", "The Library's saved copy of a remote image it names", "remote-images",
        {200: ok(BINARY, "The image.", media_type=("image/jpeg", "image/webp"),
                 headers={**ATTACHMENT, "ETag": Header("The saved copy's SHA-256, when saved.")}),
         304: Reply("The client holds the saved copy's bytes.", headers={"ETag": Header("Its SHA-256.")}),
         404: error("A URL the Library does not name, a miss that is not a public https URL, a miss from "
                    "another sender, or a failed fetch (IMAGE_NOT_AVAILABLE).")},
        params=(Param("url", required=True, description="The image's URL as the Library names it: https, or http "
                      "for a copy saved from one."),
                IF_NONE_MATCH),
        description="A miss fetches only for a request from the PRKS page or the user (`Sec-Fetch-Site: "
                    "same-origin` or `none`); any other miss is a 404 and fetches nothing. An editor's same-origin "
                    "request saves the copy; a reader's request and the user's own navigation are served it "
                    "uncached.")),
)
