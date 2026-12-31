"""The page of a video: the shape of the player, Notes under it, and the way to YouTube."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import seed_playlists_library
from tests.e2e.harness import AppServer, choose_video, describe_videos, open_app_page, require_chromium


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


_BOXES = """() => Object.fromEntries(Object.entries({
    space: '.work-workspace', pane: '.work-video-pane', player: '.work-video-pane iframe', notes: '.work-notes-pane',
}).map(([name, selector]) => {
    const box = document.querySelector(selector)?.getBoundingClientRect();
    return [name, box && { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height }];
}))"""


class WorkVideoTests(unittest.TestCase):
    def _start(self, seed=seed_playlists_library):
        server = AppServer(seed_fn=seed)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers="allow")
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        context.route(
            "https://www.youtube.com/**", lambda route: route.fulfill(content_type="text/html", body="<p>video</p>")
        )
        # A person who lets YouTube play has the player at once.
        page.evaluate("() => localStorage.setItem('prks.ui.allowedPlayers', '[\"youtube\"]')")
        page.reload()
        page.locator(".prks-folder-library").wait_for()
        return server, page, context

    def _open(self, page, work_id):
        page.evaluate("(id) => { void prksNavigate('#/works/' + id); }", work_id)
        page.locator(".work-video-pane").wait_for()
        page.locator(".work-notes-pane .CodeMirror").wait_for(state="visible")

    def _boxes(self, page):
        """The places once the split observer settled the layout."""
        page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
        return page.evaluate(_BOXES)

    def test_the_player_has_the_shape_of_a_video_and_notes_stand_beside_or_under_it(self):
        server, page, _context = self._start()
        for width, height, under in ((1440, 900, False), (820, 1180, True), (390, 844, True), (844, 390, False)):
            with self.subTest(width=width):
                page.set_viewport_size({"width": width, "height": height})
                page.evaluate("() => { void prksNavigate('#/playlists'); }")
                page.locator(".work-video-pane").wait_for(state="detached")
                self._open(page, server.ids["playlist_video_one"])
                boxes = self._boxes(page)
                player, notes, pane = boxes["player"], boxes["notes"], boxes["pane"]
                self.assertAlmostEqual(player["width"] / player["height"], 16 / 9, delta=0.02)
                self.assertGreater(player["width"], 0.9 * pane["width"])
                self.assertLessEqual(player["bottom"], pane["bottom"])
                self.assertLessEqual(notes["bottom"], boxes["space"]["bottom"] + 1)
                if under:
                    self.assertAlmostEqual(notes["top"], pane["bottom"], delta=1)
                    self.assertGreaterEqual(notes["height"], 160)
                else:
                    self.assertGreaterEqual(notes["left"], pane["right"])

    def test_a_low_window_keeps_the_player_inside_and_notes_can_cover_the_page(self):
        server, page, _context = self._start()
        page.set_viewport_size({"width": 390, "height": 500})
        self._open(page, server.ids["playlist_video_one"])
        boxes = self._boxes(page)
        self.assertLessEqual(boxes["player"]["bottom"], boxes["pane"]["bottom"] + 1)
        self.assertLessEqual(boxes["pane"]["bottom"], boxes["notes"]["top"] + 1)
        self.assertGreaterEqual(boxes["notes"]["height"], 160)

        page.set_viewport_size({"width": 390, "height": 330})
        boxes = self._boxes(page)
        self.assertLess(boxes["space"]["height"], 280)
        self.assertLessEqual(boxes["notes"]["bottom"], boxes["space"]["bottom"] + 1)
        self.assertGreaterEqual(boxes["notes"]["top"], boxes["space"]["top"] - 1)

        page.set_viewport_size({"width": 390, "height": 500})
        page.locator('[data-prks-role="work-notes-collapse-btn"]').click()
        page.locator(".work-notes-pane .CodeMirror").wait_for(state="hidden")
        page.reload()
        page.locator(".work-video-pane").wait_for()
        self.assertEqual(page.locator(".work-workspace--notes-collapsed").count(), 1)

    def test_back_on_a_phone_leaves_a_video_with_open_notes(self):
        server, page, _context = self._start()
        page.set_viewport_size({"width": 390, "height": 844})
        page.evaluate("() => { void prksNavigate('#/playlists'); }")
        page.wait_for_function("() => location.hash === '#/playlists'")
        self._open(page, server.ids["playlist_video_one"])
        page.go_back()
        page.locator(".work-video-pane").wait_for(state="detached")
        self.assertEqual(page.evaluate("() => location.hash"), "#/playlists")

    def test_the_way_to_youtube_and_notes_work_without_a_connection(self):
        from playwright.sync_api import expect

        server, page, context = self._start()
        self._open(page, server.ids["playlist_video_one"])
        link = page.get_by_role("link", name="Open on YouTube")
        self.assertEqual(link.get_attribute("href"), "https://www.youtube.com/watch?v=e2e0000001")
        with context.expect_page() as opened:
            link.focus()
            page.keyboard.press("Enter")
        self.assertIsNone(opened.value.evaluate("() => window.opener"))
        opened.value.close()

        context.set_offline(True)
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")
        self.assertEqual(page.locator(".work-video-pane iframe").count(), 1)
        page.evaluate("() => { void prksNavigate('#/playlists'); }")
        page.locator(".work-video-pane").wait_for(state="detached")
        self._open(page, server.ids["playlist_video_one"])
        expect(page.locator(".work-video-pane")).to_contain_text("Your notes still work")
        self.assertEqual(page.locator(".work-video-pane iframe").count(), 0)
        expect(link).to_be_visible()
        page.locator(".work-notes-pane .CodeMirror").click()
        page.keyboard.type("Written without a connection")
        expect(page.locator(".work-notes-pane .CodeMirror")).to_contain_text("Written without a connection")

        context.set_offline(False)
        page.locator(".work-video-pane iframe").wait_for()
        expect(page.locator(".work-notes-pane .CodeMirror")).to_contain_text("Written without a connection")

    def test_a_reader_can_open_the_video_on_youtube(self):
        import psycopg
        from tests.narrowing import require

        server, page, _context = self._start()
        with psycopg.connect(require(server.library).fixture_conninfo) as conn:
            conn.execute("UPDATE prks.library_memberships SET role = 'reader'")
        page.reload()
        page.wait_for_function("() => prksBrowserScope.readOnly()")
        page.evaluate("(id) => { void prksNavigate('#/works/' + id); }", server.ids["playlist_video_one"])
        page.locator(".work-video-pane iframe").wait_for()
        self.assertTrue(page.get_by_role("link", name="Open on YouTube").is_visible())


_PICTURE = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="


class VideoSiteTests(unittest.TestCase):
    """A video of another site (#2366): what it says, and nothing from it before Play."""

    def setUp(self):
        self.server = AppServer(seed_fn=seed_playlists_library)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.page, self.context, collector = open_app_page(_BROWSER, self.server.origin)
        self.addCleanup(self.context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        self.asked: list[str] = []

        def answer(route):
            self.asked.append(route.request.url)
            route.fulfill(content_type="text/html", body="<p>video</p>")

        for host in ("vimeo.com", "*.vimeo.com", "www.youtube.com"):
            self.context.route(f"https://{host}/**", answer)

    def _add(self, url, title="Clocks"):
        describe_videos(self.page, title, "Ada", _PICTURE)
        self.page.locator("#prks-ribbon-new-file").click()
        choose_video(self.page, url)
        self.page.locator("[data-prks-video-details]", has_text=title).wait_for()

    def test_an_unlisted_video_is_added_and_asks_its_site_only_after_play(self):
        from playwright.sync_api import expect

        page = self.page
        self._add("https://vimeo.com/123456789/0a1b2c3d4e?share=copy")
        chosen = page.locator("#upload-selected-file")
        expect(chosen).to_contain_text("Video from Vimeo. It can be played in PRKS.")
        expect(chosen.locator("img")).to_have_attribute("src", _PICTURE)
        expect(page.locator("#work-title")).to_have_value("Clocks")
        page.locator("#save-work-btn").click()
        play = page.get_by_role("button", name="Play from vimeo.com")
        play.wait_for()
        expect(page.get_by_role("link", name="Open on Vimeo")).to_have_attribute(
            "href", "https://vimeo.com/123456789/0a1b2c3d4e?share=copy")
        self.assertEqual(self.asked, [])
        play.focus()
        page.keyboard.press("Enter")
        frame = page.locator(".work-video-pane iframe")
        expect(frame).to_have_attribute("src", "https://player.vimeo.com/video/123456789?h=0a1b2c3d4e&autoplay=1")
        frame.content_frame.locator("p", has_text="video").wait_for()
        self.assertTrue(all(url.startswith("https://player.vimeo.com/video/123456789") for url in self.asked), self.asked)

        page.get_by_role("checkbox", name="Always play Vimeo here").check()
        page.reload()
        expect(frame).to_have_attribute("src", "https://player.vimeo.com/video/123456789?h=0a1b2c3d4e")

    def test_another_address_of_a_video_in_the_library_is_named(self):
        from playwright.sync_api import expect

        self._add("https://youtu.be/e2e0000001", title="Another title")
        expect(self.page.locator("[data-prks-alike] [data-alike-match='same']")).to_have_count(1)
        self.assertEqual(self.asked, [])
