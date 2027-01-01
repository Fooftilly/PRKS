"""The video sites of a Library: ``/api/player-sites`` (#2367).

- ``GET /api/player-sites``: ``{"off": [provider], "added": [site]}``.
- ``POST /api/player-sites/check`` with the address of a video: PRKS asks the
  site for its player and answers it. Nothing is stored.
- ``POST /api/player-sites``: asks again and allows the site. ``409`` when its
  player is now on another host than the one the Owner saw.
- ``PATCH`` and ``DELETE /api/player-sites/{site_id}``: switch a site, remove an added one.
- ``GET /api/player-sites/{site_id}/frame`` and ``…/test-frame``: the page
  that holds one player, with a content security policy of its own.

Every change, the check and the test are Library administration
(``backend/api/session.py`` admits only ``ADMIN_LIBRARY``).
"""

from __future__ import annotations

import logging

from backend.api.common import typed_body
from backend.api_contract.operation import Operation, Param, Reply, body, error, ok
from backend.api_contract.player_sites import (
    PlayerSiteAddRequest,
    PlayerSiteCheck,
    PlayerSiteCheckRequest,
    PlayerSiteRemoved,
    PlayerSites,
    PlayerSiteSwitchRequest,
)
from backend.web.http import Request, Response, json_response
from backend.web.routing import Cost, Outcome, route

LOGGER = logging.getLogger("prks.server")

_REFUSED = {
    "PLAYER_SITE_ADDRESS": (400, "Give the https address of a video on another site."),
    "PLAYER_SITE_KNOWN": (400, "PRKS knows this site already."),
    "PLAYER_SITE_PRIVATE": (409, "The site is in a private network."),
    "PLAYER_SITE_UNREACHABLE": (502, "The site does not answer."),
    "PLAYER_SITE_NO_PLAYER": (422, "The site names no player that PRKS can use."),
    "PLAYER_SITE_SHORT_LINK": (422, "The address leads to the page of the video. Send the address of that page."),
    "PLAYER_SITE_FORBIDS": (422, "The site does not let other sites show its player."),
    "PLAYER_SITE_CHANGED": (409, "The site now names another player."),
    "PLAYER_SITE_LIMIT": (409, "The library holds the most sites."),
}


def _refused(req: Request, code: str) -> Response:
    LOGGER.info("player_site_refused code=%s", code)
    status, message = _REFUSED[code]
    return json_response(req, status, {"error": message, "code": code})


def _not_found(req: Request) -> Response:
    return json_response(req, 404, {"error": "Player site not found."})


def _origin(req: Request) -> str:
    """The origin of the page that asks: admission checked the ``Origin`` header."""
    assert req.host is not None
    host, port = req.host
    return req.headers.get("Origin") or f"{req.scheme}://{host}" + (f":{port}" if port else "")


def list_sites(req: Request) -> Response:
    from backend.domain.works import player_sites

    return json_response(req, 200, player_sites.listed(*req.actor))


def check(req: Request) -> Response:
    from backend.domain.works import player_sites

    sent, refusal = typed_body(req, PlayerSiteCheckRequest)
    if refusal is not None:
        return refusal
    try:
        site = player_sites.learn(sent["url"], own_network=sent.get("own_network", False), origin=_origin(req))
    except player_sites.SiteRefused as refused:
        return _refused(req, refused.code)
    return json_response(req, 200, {"host": site.page_host, "player_host": site.player_host, "player": site.player})


def add(req: Request) -> Response:
    from backend.domain.works import player_sites

    sent, refusal = typed_body(req, PlayerSiteAddRequest)
    if refusal is not None:
        return refusal
    try:
        site = player_sites.learn(sent["url"], own_network=sent.get("own_network", False), origin=_origin(req))
        if site.player_host != sent["player_host"]:
            return _refused(req, "PLAYER_SITE_CHANGED")
        player_sites.added(*req.actor, site)
    except player_sites.SiteRefused as refused:
        return _refused(req, refused.code)
    return list_sites(req)


def switch(req: Request) -> Response:
    from backend.domain.works import player_sites

    sent, refusal = typed_body(req, PlayerSiteSwitchRequest)
    if refusal is not None:
        return refusal
    if not player_sites.switched(*req.actor, req.params["site_id"], sent["enabled"]):
        return _not_found(req)
    return list_sites(req)


def remove(req: Request) -> Response:
    from backend.domain.works import player_sites

    site_id = req.params["site_id"]
    if not player_sites.removed(*req.actor, site_id):
        return _not_found(req)
    return json_response(req, 200, {"deleted": site_id})


def _framed(body: bytes, policy: str) -> Response:
    return Response(200, [("Content-Type", "text/html; charset=utf-8"), ("Content-Length", str(len(body)))], body,
                    framed_policy=policy)


def frame(req: Request) -> Response:
    from backend.domain.works import player_sites

    page = player_sites.frame(*req.actor, req.params["site_id"], req.query_value("video"),
                              autoplay=req.query_value("autoplay") == "1")
    return _not_found(req) if page is None else _framed(page.body, page.policy)


def test_frame(req: Request) -> Response:
    from backend.domain.works import player_sites

    # Only Settings may show an address that is not allowed yet: a link from elsewhere could dress up any page as PRKS.
    if not req.same_origin_fetch():
        return json_response(req, 403, {"error": "origin_not_allowed"})
    try:
        page = player_sites.frame_page(req.query_value("player"))
    except ValueError:
        return _refused(req, "PLAYER_SITE_ADDRESS")
    return _framed(page.body, page.policy)


_TAG = "settings"
_OWNER = "Needs the Library owner."
_NOT_FOUND = error("No such site.")
_PAGE = Reply("The page that holds the player. Its ``frame-src`` names one host.", {"type": "string"}, media_type="text/html")
_CHECK_REFUSALS = {
    400: error("Not the https address of a video on another site (PLAYER_SITE_ADDRESS), or a site PRKS knows "
               "(PLAYER_SITE_KNOWN)."),
    409: error("The site is in a private network and ``own_network`` is not set (PLAYER_SITE_PRIVATE)."),
    422: error("No player PRKS can use (PLAYER_SITE_NO_PLAYER), a short link to the page (PLAYER_SITE_SHORT_LINK), or the site forbids it (PLAYER_SITE_FORBIDS)."),
    502: error("The site does not answer (PLAYER_SITE_UNREACHABLE)."),
}

ROUTES = (
    route("GET", "/api/player-sites", list_sites, contract=Operation(
        "listPlayerSites", "The video sites of the Library", _TAG,
        {200: ok(PlayerSites, "The known sites that are off, and the added ones by host.")})),
    route("POST", "/api/player-sites", add, outcome=Outcome.IDEMPOTENT, cost=Cost.LOOKUP, fetches=True, contract=Operation(
        "addPlayerSite", "Allow the players of a site", _TAG,
        {**_CHECK_REFUSALS, 200: ok(PlayerSites, "Allowed: the sites of the Library."),
         409: error("As for the check, or the player is on another host than ``player_host`` (PLAYER_SITE_CHANGED), or "
                    "the Library holds the most sites (PLAYER_SITE_LIMIT).")},
        request=body(PlayerSiteAddRequest), description=_OWNER)),
    route("POST", "/api/player-sites/check", check, outcome=Outcome.NO_EFFECT, cost=Cost.LOOKUP, fetches=True,
          contract=Operation(
              "checkPlayerSite", "Ask a site for its player", _TAG,
              {200: ok(PlayerSiteCheck, "The player the site names."), **_CHECK_REFUSALS},
              request=body(PlayerSiteCheckRequest), description=_OWNER)),
    route("GET", "/api/player-sites/test-frame", test_frame, contract=Operation(
        "testPlayerSite", "A player that is not allowed yet, in a frame", _TAG,
        {200: _PAGE, 400: error("No address of a site (PLAYER_SITE_ADDRESS)."),
         403: error("Not asked for by a page of PRKS (origin_not_allowed).")},
        params=(Param("player", required=True, description="The ``player`` of the check."),), description=_OWNER)),
    route("PATCH", "/api/player-sites/{site_id}", switch, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "switchPlayerSite", "Switch a site on or off", _TAG,
        {200: ok(PlayerSites, "The sites of the Library."), 404: _NOT_FOUND},
        request=body(PlayerSiteSwitchRequest),
        description="``site_id`` is the ``provider`` of a known site, or the id of an added one. " + _OWNER)),
    route("DELETE", "/api/player-sites/{site_id}", remove, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "removePlayerSite", "Remove an added site", _TAG,
        {200: ok(PlayerSiteRemoved, "Removed: its videos are links now."), 404: _NOT_FOUND}, description=_OWNER)),
    route("GET", "/api/player-sites/{site_id}/frame", frame, contract=Operation(
        "getPlayerFrame", "The player of one video on an added site, in a frame", _TAG,
        {200: _PAGE, 404: _NOT_FOUND},
        params=(Param("video", required=True, description="The name of the video, as ``page_forms`` reads it."),
               Param("autoplay", description="``1`` starts the video where the site can.")))),
)
