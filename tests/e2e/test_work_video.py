"""The page of a video: the shape of the player, Notes under it, and the way to YouTube."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import seed_playlists_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium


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
