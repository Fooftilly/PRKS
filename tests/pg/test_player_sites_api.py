"""The video sites of a Library over HTTP (#2367): what the Owner allows, and the page that holds a player."""

from __future__ import annotations

from dataclasses import replace
from typing import Any
from unittest import mock

from backend.domain.works import player_sites
from backend.domain.works.player_sites import Learned, SiteRefused
from backend.runtime import outbound, security_events
from backend.runtime.security_events import Event
from tests.pg.facade_context import provision_actor
from tests.pg.http_fixtures import NOT_PAGE_OR_USER_FETCHES
from tests.pg.server_api_fixtures import ServerApiTestCase

HOST = "tube.example.org"
TUBE = Learned(HOST, "/w/{id}", f"https://{HOST}/videos/embed/{{id}}", f"https://{HOST}/videos/embed/abc")
OWN = replace(TUBE, own_host=HOST)
PAGE = f"https://{HOST}/w/abc"


class PlayerSiteRouteTests(ServerApiTestCase):
    def learning(self, answer: Any) -> Any:
        side: dict[str, Any] = {"side_effect": answer} if isinstance(answer, Exception) else {"return_value": answer}
        return mock.patch.object(player_sites, "learn", **side)

    def allow(self, site: Learned = TUBE, **sent: Any) -> dict[str, Any]:
        with self.learning(site):
            return self.ok(self.send("POST", "/api/player-sites", {"url": PAGE, "player_host": site.player_host, **sent}))

    def test_a_check_stores_nothing_and_a_site_that_is_allowed_is_listed_once(self) -> None:
        with self.learning(TUBE) as learn:
            found = self.ok(self.send("POST", "/api/player-sites/check", {"url": PAGE}))
            learn.assert_called_once_with(PAGE, own_network=False, origin=self.origin)
        self.assertEqual(found, {"host": HOST, "player_host": HOST, "player": TUBE.player})
        self.assertEqual(self.ok(self.get("/api/player-sites")), {"off": [], "added": []})
        first = self.allow()
        self.assertEqual(first["added"], [{
            "id": first["added"][0]["id"], "host": HOST, "player_host": HOST, "peertube": True, "own_network": False,
            "page_forms": ["/w/{id}", "/videos/watch/{id}"], "enabled": True}])
        again = self.allow(OWN, own_network=True)
        self.assertEqual([(site["id"], site["own_network"]) for site in again["added"]], [(first["added"][0]["id"], True)])
        self.assertEqual(self.ok(self.get("/api/player-sites")), again)

    def test_the_owner_allows_only_the_player_that_was_shown(self) -> None:
        with self.learning(TUBE):
            refused = self.send("POST", "/api/player-sites", {"url": PAGE, "player_host": "other.example"})
        self.assertEqual((refused.status, refused.body["code"]), (409, "PLAYER_SITE_CHANGED"))
        self.assertEqual(self.ok(self.get("/api/player-sites"))["added"], [])

    def test_every_refusal_has_its_status(self) -> None:
        from backend.api.player_sites import _REFUSED

        for code, (status, _message) in _REFUSED.items():
            with self.subTest(code=code), self.learning(SiteRefused(code)):
                answer = self.send("POST", "/api/player-sites/check", {"url": PAGE})
                self.assertEqual((answer.status, answer.body["code"]), (status, code))

    def test_a_library_holds_a_bounded_number_of_sites(self) -> None:
        with mock.patch.object(player_sites, "MAX_SITES", 1):
            self.allow()
            self.allow()
            with self.learning(Learned("b.example", "/{id}", "https://b.example/e/{id}", "https://b.example/e/1")):
                full = self.send("POST", "/api/player-sites", {"url": "https://b.example/1", "player_host": "b.example"})
        self.assertEqual((full.status, full.body["code"]), (409, "PLAYER_SITE_LIMIT"))

    def test_the_frame_follows_every_change_at_once(self) -> None:
        site = self.allow()["added"][0]["id"]
        frame = f"/api/player-sites/{site}/frame?video=abc&autoplay=1"
        page = self.get(frame)
        self.assertEqual(page.status, 200)
        policy = page.header("Content-Security-Policy")[0]
        self.assertIn(f"frame-src https://{HOST};", policy + ";")
        self.assertIn("frame-ancestors 'self'", policy)
        self.assertNotIn("script-src", policy)
        self.assertEqual(page.header("X-Frame-Options")[0], "SAMEORIGIN")
        self.assertIn(f'src="https://{HOST}/videos/embed/abc?autoplay=1"'.encode(), page.raw)
        for wrong in ("", "..", "a%2Fb", "a%22b"):
            self.refused(self.get(f"/api/player-sites/{site}/frame?video={wrong}"), 404)
        self.ok(self.send("PATCH", f"/api/player-sites/{site}", {"enabled": False}))
        self.refused(self.get(frame), 404)
        self.ok(self.send("PATCH", f"/api/player-sites/{site}", {"enabled": True}))
        self.assertEqual(self.get(frame).status, 200)
        self.assertEqual(self.ok(self.send("DELETE", f"/api/player-sites/{site}")), {"deleted": site})
        self.refused(self.get(frame), 404)
        self.refused(self.send("DELETE", f"/api/player-sites/{site}"), 404)

    def test_every_other_answer_still_refuses_a_frame(self) -> None:
        for path in ("/", "/api/player-sites", "/api/player-sites/none/frame?video=a"):
            answer = self.get(path)
            self.assertEqual(answer.header("X-Frame-Options")[0], "DENY", path)
            self.assertIn("frame-ancestors 'none'", answer.header("Content-Security-Policy")[0])

    def test_only_a_page_of_prks_shows_a_player_that_is_not_allowed(self) -> None:
        path = f"/api/player-sites/test-frame?player=https%3A%2F%2F{HOST}%2Fe%2F1"
        for elsewhere in NOT_PAGE_OR_USER_FETCHES + ([("Sec-Fetch-Site", "none")],):
            self.refused(self.call("GET", path, cookies=self.cookies, headers=elsewhere), 403)
        page = self.get(path)
        self.assertEqual((page.status, page.header("X-Frame-Options")[0]), (200, "SAMEORIGIN"))
        self.refused(self.get("/api/player-sites/test-frame?player=javascript%3Ax"), 400)

    def test_a_known_site_can_be_switched_off_and_on(self) -> None:
        for _twice in range(2):
            self.assertEqual(self.ok(self.send("PATCH", "/api/player-sites/ted", {"enabled": False}))["off"], ["ted"])
        self.assertEqual(self.ok(self.send("PATCH", "/api/player-sites/ted", {"enabled": True}))["off"], [])
        self.refused(self.send("PATCH", "/api/player-sites/other", {"enabled": False}), 404)
        self.refused(self.send("DELETE", "/api/player-sites/ted"), 404)

    def test_a_reader_sees_the_sites_and_plays_but_changes_nothing(self) -> None:
        site = self.allow()["added"][0]["id"]
        self.user("Reader", library=self.lib, role="reader")
        cookies = self.session_cookie("Reader")
        self.assertEqual(len(self.ok(self.call("GET", "/api/player-sites", cookies=cookies))["added"]), 1)
        self.assertEqual(self.call("GET", f"/api/player-sites/{site}/frame?video=a", cookies=cookies).status, 200)
        with mock.patch.object(outbound, "visit", side_effect=AssertionError("asked a site")):
            for method, path, body in (
                ("POST", "/api/player-sites", {"url": PAGE, "player_host": HOST}),
                ("POST", "/api/player-sites/check", {"url": PAGE}),
                ("PATCH", f"/api/player-sites/{site}", {"enabled": False}),
                ("DELETE", f"/api/player-sites/{site}", None),
            ):
                self.refused(self.call(method, path, body=body, cookies=cookies, epoch=self.library_epoch()), 403)

    def test_a_change_is_a_security_event_without_the_name_of_the_site(self) -> None:
        with mock.patch.object(security_events, "record") as record:
            site = self.allow()["added"][0]["id"]
            self.ok(self.send("PATCH", f"/api/player-sites/{site}", {"enabled": False}))
            self.ok(self.send("PATCH", "/api/player-sites/ted", {"enabled": False}))
            self.ok(self.send("DELETE", f"/api/player-sites/{site}"))
        told = [(call.kwargs["reason"], call.kwargs["target"]) for call in record.call_args_list
                if call.args[0] is Event.CONFIG_CHANGE]
        self.assertEqual(told, [("player_site_allowed", site), ("player_site_off", site), ("player_site_off", "ted"),
                                ("player_site_removed", site)])
        self.assertNotIn(HOST, str(record.call_args_list))

    def test_the_title_of_a_video_is_asked_only_of_an_allowed_site(self) -> None:
        def visit(_service: Any, url: str, *, types: Any, own_network: str = "") -> outbound.Visit:
            head = '<link type="application/json+oembed" href="/oembed">'
            told = '{"title": "Clocks", "author_name": "Ada", "duration": 61}'
            return outbound.Visit(url, 200, mock.Mock(), (told if url.endswith("/oembed") else head).encode())

        with mock.patch.object(outbound, "visit", side_effect=visit) as asked:
            refused = self.send("POST", "/api/works/video-details", {"url": PAGE})
            self.assertEqual((refused.status, refused.body["code"]), (400, "VIDEO_URL_INVALID"))
            asked.assert_not_called()
            site = self.allow(OWN, own_network=True)["added"][0]["id"]
            answer = self.ok(self.send("POST", "/api/works/video-details", {"url": PAGE}))
            self.assertEqual((answer["title"], answer["author"], answer["seconds"]), ("Clocks", "Ada", 61))
            self.assertEqual({call.kwargs["own_network"] for call in asked.call_args_list}, {HOST})
            asked.reset_mock()
            for other in ("/", "/about", "/w/abc/edit", "/api/v1/config"):
                self.refused(self.send("POST", "/api/works/video-details", {"url": f"https://{HOST}{other}"}), 400)
            asked.assert_not_called()
            # The Owner's word was for this host, and another spelling can be another server.
            asked.reset_mock()
            self.ok(self.send("POST", "/api/works/video-details", {"url": PAGE.replace("//", "//www.")}))
            self.assertEqual({call.kwargs["own_network"] for call in asked.call_args_list}, {""})
            self.ok(self.send("PATCH", f"/api/player-sites/{site}", {"enabled": False}))
            asked.reset_mock()
            self.refused(self.send("POST", "/api/works/video-details", {"url": PAGE}), 400)
            asked.assert_not_called()

    def test_the_sites_of_another_library_are_neither_used_nor_changed(self) -> None:
        other = provision_actor(self.db, name="Other").context
        player_sites.added(self.db, other, OWN)
        player_sites.switched(self.db, other, "ted", False)
        theirs = player_sites.listed(self.db, other)
        with mock.patch.object(outbound, "visit", side_effect=AssertionError("asked a site")):
            self.refused(self.send("POST", "/api/works/video-details", {"url": PAGE}), 400)
        self.allow(replace(TUBE, player_form="https://cdn.example.org/e/{id}", player="https://cdn.example.org/e/abc"))
        for enabled in (True, False, True):
            self.ok(self.send("PATCH", "/api/player-sites/ted", {"enabled": enabled}))
        self.assertEqual(player_sites.listed(self.db, other), theirs)
