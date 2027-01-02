"""An own video file as a source (#2369): adding it, playing it, subtitles, and pictures in the notes."""
from __future__ import annotations

import os
import unittest
from pathlib import Path

from tests.e2e.fixtures import seed_playlists_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async

# 20 seconds with sound: a dark picture, and from 8 seconds on an orange one.
FILM = Path(__file__).parents[1] / "browser" / "assets" / "film.webm"
SUBTITLES = """1
00:00:01,000 --> 00:00:03,000
What needs explaining?

2
00:00:10,000 --> 00:00:14,000
Who counted the lighthouses?
"""


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class VideoFileTests(unittest.TestCase):
    def test_a_video_is_added_played_and_quoted_in_the_notes(self):
        from playwright.sync_api import expect

        server = AppServer(seed_fn=seed_playlists_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))

        page.locator("#prks-ribbon-new-file").click()
        with page.expect_file_chooser() as chooser:
            page.locator("#work-modal").get_by_role("button", name="choose").click()
        chooser.value.set_files({"name": "Harbour_film.webm", "mimeType": "video/webm", "buffer": FILM.read_bytes()})
        expect(page.locator("#work-title")).to_have_value("Harbour film")
        page.locator("#save-work-btn").click()
        screen = page.locator("[data-video-screen]")
        expect(page.locator("#page-content")).to_contain_text("0:20 · WebM")
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        work = page.evaluate("() => String(prksFocusedEntity('work').id)")

        subtitles = page.get_by_role("region", name="Subtitles", exact=True)
        subtitles.locator("input[type=file]").set_input_files(
            {"name": "film.en.srt", "mimeType": "application/x-subrip", "buffer": SUBTITLES.encode()})
        subtitles.get_by_text("Who counted").wait_for()
        screen.focus()
        page.keyboard.press("ArrowRight")
        page.keyboard.press("ArrowRight")
        position = page.get_by_role("slider", name="Position in the video")
        expect(position).to_have_attribute("aria-valuetext", "0:10 of 0:20")
        page.wait_for_function("() => document.querySelector('[data-video-screen]').textTracks[0].activeCues?.[0]?.text.startsWith('Who')")
        page.keyboard.press("c")
        self.assertEqual(screen.evaluate("video => video.textTracks[0].mode"), "hidden")
        page.keyboard.press("Space")
        page.wait_for_function("() => document.querySelector('[data-video-screen]').currentTime > 10.2")
        page.keyboard.press("Space")
        page.keyboard.press("f")
        page.wait_for_function("() => document.fullscreenElement?.contains(document.querySelector('[data-sound-play]'))")
        page.keyboard.press("f")
        page.wait_for_function("() => !document.fullscreenElement")

        page.get_by_role("button", name="Insert picture").click()
        page.wait_for_function("""(link) => {
          const note = prksGetFocusedTabContext().getResource('workNotes')?.editor.codemirror.getValue() ?? ''
          return note.includes(link) && note.includes('![0:10](https://pasted.prks.invalid/')
        }""", arg=f"[[work:{work}#t=10|0:10]]")
        orange = page.evaluate("""async () => {
          const url = /https:..pasted.prks.invalid.\\w+/.exec(prksGetFocusedTabContext().getResource("workNotes").editor.codemirror.getValue())[0]
          const picture = await createImageBitmap(await (await prksRequest(`/api/remote-images?url=${encodeURIComponent(url)}`)).blob())
          const canvas = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d')
          canvas.drawImage(picture, 0, 0, 1, 1)
          const [red, , blue] = canvas.getImageData(0, 0, 1, 1).data
          return red > 180 && blue < 80
        }""")
        self.assertTrue(orange)
        page.get_by_role("button", name="Use as cover").click()
        expect(page.locator(".change-message__text")).to_have_text("The picture is the cover of this video now.")

        page.reload()
        page.wait_for_function("id => String(prksFocusedEntity('work')?.id) === id", arg=work)
        expect(position).to_have_attribute("aria-valuetext", "0:10 of 0:20")
        page.evaluate("() => { prksNavigate('#/recent'); }")
        expect(page.locator(".project-card--work-card", has_text="Harbour film").locator("img")).to_be_visible()
        wait_for_async(page, "async () => (await window.prksRequest('/api/search?any=1&q=lighthouses').then(r => r.json())).length === 1")
