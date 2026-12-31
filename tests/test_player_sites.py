"""How PRKS learns the player of a video site (#2367), against scripted answers: no test leaves this host."""

from __future__ import annotations

import json
import unittest
from email.message import Message
from pathlib import Path
from typing import Optional
from unittest import mock

from backend.domain.works import player_sites
from backend.domain.works.player_sites import SiteRefused, frame_page, learn, learn_forms, player_address, video_at
from backend.runtime import outbound

PRKS = "https://prks.example.org"
ADDRESSES = json.loads((Path(__file__).parent / "fixtures" / "player_site_addresses.json").read_text(encoding="utf-8"))
SHORT = "9kVMkL2hUmJvE7xYcT4bNq"


def answer(url: str, body: str = "", status: int = 200, headers: Optional[dict[str, str]] = None) -> outbound.Visit:
    head = Message()
    for name, value in (headers or {}).items():
        head[name] = value
    return outbound.Visit(url, status, head, body.encode())


class Web:
    """Answers by address; every other address does not answer."""

    def __init__(self, *answers: outbound.Visit) -> None:
        self.answers = {one.url: one for one in answers}
        self.asked: list[tuple[str, str]] = []

    def __call__(self, _service: outbound.Service, url: str, *, types: tuple[str, ...], own_network: str = "") -> outbound.Visit:
        self.asked.append((url, own_network))
        if url not in self.answers:
            raise OSError("no answer")
        return self.answers[url]


def discovery(oembed: str) -> str:
    return f'<html><head><link rel="alternate" type="application/json+oembed" href="{oembed}"></head></html>'


def told(player: str, **more: object) -> str:
    return json.dumps({"type": "video", "html": f'<script>x()</script><iframe src="{player}" onload="x()"></iframe>', **more})


class LearnTests(unittest.TestCase):
    def ask(self, web: Web, url: str, *, own_network: bool = False, origin: str = PRKS) -> player_sites.Learned:
        with mock.patch.object(outbound, "visit", web):
            return learn(url, own_network=own_network, origin=origin)

    def refused(self, web: Web, url: str, code: str) -> None:
        with self.assertRaises(SiteRefused) as caught:
            self.ask(web, url)
        self.assertEqual(caught.exception.code, code)

    def peertube(self, headers: Optional[dict[str, str]] = None) -> Web:
        page = f"https://tube.example.org/w/{SHORT}"
        return Web(answer(page, discovery("/services/oembed?url=x&amp;format=json")),
                   answer("https://tube.example.org/services/oembed?url=x&format=json",
                          told("https://tube.example.org/videos/embed/8f0f0c1e-4c3a-4ad0-9f43-3a1b8f2f6f10?title=0")),
                   answer("https://tube.example.org/videos/embed/8f0f0c1e-4c3a-4ad0-9f43-3a1b8f2f6f10?title=0", headers=headers))

    def test_a_peertube_server_is_learned_from_one_video(self) -> None:
        site = self.ask(self.peertube(), f"https://tube.example.org/w/{SHORT}")
        self.assertEqual((site.page_host, site.page_form, site.player_form, site.player_host),
                         ("tube.example.org", "/w/{id}", "https://tube.example.org/videos/embed/{id}", "tube.example.org"))

    def test_a_page_can_name_its_player_without_oembed(self) -> None:
        page = "https://media.example.org/Viewer.aspx?id=abc-1"
        player = "https://media.example.org/Embed.aspx?id=abc-1&autoplay=false"
        for meta in (f'<meta name="twitter:player" content="{player.replace("&", "&amp;")}">',
                     '<meta property="og:video:type" content="text/html"/>'
                     f'<meta property="og:video:url" content="{player.replace("&", "&amp;")}"/>'):
            with self.subTest(meta=meta):
                site = self.ask(Web(answer(page, meta), answer(player)), page)
                self.assertEqual((site.page_form, site.player_form), (
                    "/Viewer.aspx?id={id}", "https://media.example.org/Embed.aspx?id={id}&autoplay=false"))

    def test_a_file_is_not_a_player(self) -> None:
        page = "https://media.example.org/v/clock"
        self.refused(Web(answer(page, '<meta property="og:video:type" content="video/mp4">'
                                      '<meta property="og:video" content="https://media.example.org/clock.mp4">')),
                     page, "PLAYER_SITE_NO_PLAYER")

    def test_a_site_that_forbids_frames_is_named(self) -> None:
        for headers in ({"X-Frame-Options": "SAMEORIGIN"}, {"X-Frame-Options": "deny"},
                        {"Content-Security-Policy": "default-src 'self'; frame-ancestors 'self' https://uni.example"},
                        {"Content-Security-Policy": "frame-ancestors https://uni.example:*"},
                        {"Content-Security-Policy": "frame-ancestors 'none'"}):
            with self.subTest(headers=headers):
                self.refused(self.peertube(headers), f"https://tube.example.org/w/{SHORT}", "PLAYER_SITE_FORBIDS")
        for headers in ({"Content-Security-Policy": "frame-ancestors *", "X-Frame-Options": "DENY"},
                        {"Content-Security-Policy": "frame-ancestors https:"},
                        {"Content-Security-Policy": "frame-ancestors https://*.example.org"},
                        {"Content-Security-Policy": "frame-ancestors https://prks.example.org:*"},
                        {"Content-Security-Policy": "frame-ancestors prks.example.org"}):
            with self.subTest(headers=headers):
                self.ask(self.peertube(headers), f"https://tube.example.org/w/{SHORT}")

    def test_what_cannot_be_used_is_refused_by_its_reason(self) -> None:
        nothing = Web()
        for url in ("", "https://media.example.org/" + "é" * 400, "http://media.example.org/v/1", "https://10.0.0.1/v/1", "javascript:alert(1)"):
            self.refused(nothing, url, "PLAYER_SITE_ADDRESS")
        self.refused(nothing, "https://vimeo.com/12", "PLAYER_SITE_KNOWN")
        self.refused(nothing, "https://archive.org/details/harbour", "PLAYER_SITE_KNOWN")
        self.refused(nothing, "https://media.example.org/v/1", "PLAYER_SITE_UNREACHABLE")
        self.assertEqual([url for url, _own in nothing.asked], ["https://media.example.org/v/1"])

    def test_a_player_that_moves_to_another_host_is_learned_there(self) -> None:
        page, named = "https://media.example.org/v/clock", "https://media.example.org/embed/clock"

        def moved(to: str) -> Web:
            web = Web(answer(page, f'<meta name="twitter:player" content="{named}">'))
            web.answers[named] = answer(to)
            return web

        site = self.ask(moved("https://play.example.net/e/clock"), page)
        self.assertEqual((site.player, site.player_form, site.player_host),
                         ("https://play.example.net/e/clock", "https://play.example.net/e/{id}", "play.example.net"))
        self.assertIn("frame-src https://play.example.net;", frame_page(site.player).policy)
        self.assertEqual(self.ask(moved("https://media.example.org/embed/clock/"), page).player, named)
        self.refused(moved("https://play.example.net/start"), page, "PLAYER_SITE_NO_PLAYER")
        self.refused(moved(PRKS + "/e/clock"), page, "PLAYER_SITE_ADDRESS")

    def test_a_short_link_is_refused_because_other_ones_would_not_play(self) -> None:
        short, page = "https://media.example.org/share/x7", "https://media.example.org/watch/clock"
        player = "https://media.example.org/embed/clock"
        web = Web(answer(player))
        web.answers[short] = answer(page, f'<meta name="twitter:player" content="{player}">')
        self.refused(web, short, "PLAYER_SITE_SHORT_LINK")
        web.answers[page] = web.answers[short]
        self.assertEqual(self.ask(web, page).page_form, "/watch/{id}")

    def test_prks_itself_is_never_a_player(self) -> None:
        page = "https://media.example.org/v/clock"
        web = Web(answer(page, f'<meta name="twitter:player" content="{PRKS}/api/works/clock">'))
        self.refused(web, page, "PLAYER_SITE_ADDRESS")
        self.refused(web, PRKS + "/v/clock", "PLAYER_SITE_UNREACHABLE")

    def test_a_private_network_is_asked_only_on_the_word_of_the_owner(self) -> None:
        with mock.patch.object(outbound, "visit", side_effect=outbound.NotPublic("private")):
            with self.assertRaises(SiteRefused) as caught:
                learn("https://tube.home.example/w/abc", own_network=False, origin=PRKS)
        self.assertEqual(caught.exception.code, "PLAYER_SITE_PRIVATE")
        web = self.peertube()
        self.ask(web, f"https://tube.example.org/w/{SHORT}", own_network=True)
        self.assertEqual({own for _url, own in web.asked}, {"tube.example.org"})


class FormTests(unittest.TestCase):
    def test_the_shared_part_names_the_video(self) -> None:
        for page, player, forms in (
            ("https://m.example/media/Clock+talk/1_ab", "https://cdn.example/p/1/embed?entry_id=1_ab&w=1",
             ("/media/*/{id}", "https://cdn.example/p/1/embed?entry_id={id}&w=1")),
            ("https://m.example/view?m=Xy9&t=2", "https://m.example/embed?m=Xy9", ("/view?m={id}", "https://m.example/embed?m={id}")),
            ("https://m.example/v/media.example", "https://media.example/embed/media.example",
             ("/v/{id}", "https://media.example/embed/{id}")),
            ("https://m.example/abc12", "https://m.example/e/abc12", ("/{id}", "https://m.example/e/{id}")),
            # A shared word such as "videos" names no video, and part of a longer name is not the name.
            ("https://m.example/videos/abc", "https://m.example/videos/embed/xyz", None),
            ("https://m.example/v/12", "https://m.example/embed/123", None),
            # An option that both addresses have is not the video and not of the other videos.
            ("https://m.example/watch/abc?lang=english", "https://m.example/embed/abc?lang=english&x=1",
             ("/watch/{id}", "https://m.example/embed/{id}?x=1")),
            ("https://m.example/watch?v=ab1&list=PL12345", "https://m.example/embed/ab1?list=PL12345",
             ("/watch?v={id}", "https://m.example/embed/{id}")),
            # Two names are shared, and nothing says which one is the video.
            ("https://m.example/v/12/clock-talk", "https://m.example/embed/12/clock-talk", None),
        ):
            with self.subTest(page=page):
                self.assertEqual(learn_forms(page, player), forms)

    def test_a_site_keeps_its_own_page_form_with_a_player_like_the_one_of_peertube(self) -> None:
        player = "https://m.example/videos/embed/{id}"
        self.assertEqual(learn_forms("https://m.example/watch/abc", player.format(id="abc")), ("/watch/{id}", player))
        self.assertEqual(player_sites._page_forms("/watch/{id}", player), ("/watch/{id}",))
        self.assertEqual(player_sites._page_forms("/w/{id}", player), ("/w/{id}", "/videos/watch/{id}"))

    def test_a_name_never_leaves_its_place_in_the_address(self) -> None:
        form = "https://m.example/embed/{id}?x=1"
        self.assertEqual(player_address(form, "ab-1"), "https://m.example/embed/ab-1?x=1")
        for name in ("", ".", "..", "a/b", "a?b", "a#b", "a%2fb", 'a"b', "a b", "a" * 201):
            with self.subTest(name=name[:9]):
                self.assertIsNone(player_address(form, name))
        self.assertEqual(player_address("https://t.example/videos/embed/{id}", "ab", autoplay=True),
                         "https://t.example/videos/embed/ab?autoplay=1")


class VideoAddressTests(unittest.TestCase):
    def test_the_server_reads_an_address_as_the_page_does(self) -> None:
        for address, form, video in ADDRESSES:
            with self.subTest(address=address, form=form):
                self.assertEqual(video_at(address, form), video)


class FrameTests(unittest.TestCase):
    def test_the_page_may_load_one_host_and_nothing_else(self) -> None:
        page = frame_page("https://tube.example.org/e/1?a=1&b=\"><script>x()</script>")
        text = page.body.decode()
        self.assertNotIn("<script", text)
        self.assertIn('src="https://tube.example.org/e/1?a=1&amp;b=%22%3E%3Cscript%3Ex()%3C/script%3E"', text)
        self.assertIn("default-src 'none'", page.policy)
        self.assertIn("frame-src https://tube.example.org;", page.policy)
        self.assertIn("frame-ancestors 'self'", page.policy)
        sandbox = text.split('sandbox="')[1].split('"')[0].split()
        self.assertNotIn("allow-top-navigation", " ".join(sandbox))
        for address in ("https://tube.example.org; script-src */", "http://tube.example.org/", "data:text/html,x", ""):
            with self.subTest(address=address), self.assertRaises(ValueError):
                frame_page(address)


if __name__ == "__main__":
    unittest.main()
