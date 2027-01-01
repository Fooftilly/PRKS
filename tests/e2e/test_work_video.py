"""The page of a video: the shape of the player, Notes under it, and the way to YouTube."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import MINIMAL_PDF, seed_playlists_library
from tests.e2e.harness import AppServer, choose_video, describe_videos, open_app_page, require_chromium, wait_for_async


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

    def test_the_type_of_a_video_is_chosen_and_all_videos_are_two_clicks_away(self):
        from playwright.sync_api import expect

        page = self.page
        describe_videos(page, "Clocks", "Ada", _PICTURE)
        page.locator("#prks-ribbon-new-file").click()
        choose_video(page, "https://vimeo.com/76979871")
        expect(page.locator("#work-title")).to_have_value("Clocks")
        expect(page.locator("#work-doc-type")).to_have_value("online")
        page.locator("#work-doc-type-trigger").click()
        self.assertEqual(page.locator("#work-doc-type-listbox [role=option]").evaluate_all("all => all.slice(0, 4).map((one) => one.dataset.value)"),
                         ["online", "lecture", "film", "interview"])
        page.locator("#work-doc-type-listbox [data-value=lecture]").click()
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => location.hash.startsWith('#/works/')")
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        work = page.evaluate("() => location.hash.split('/').pop()")

        cited = """async (id) => (await (await fetch('/api/citations', {method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({work_ids: [id], format: 'csl-json'})})).json()).items[0]"""
        self.assertEqual(page.evaluate(cited, work)["type"], "speech")
        page.locator("#panel-content").get_by_role("button", name="Edit metadata", exact=True).click()
        page.locator("#meta-date").fill("2019-04-02")
        page.locator("#meta-location").fill("Kotor")
        page.locator("#meta-doc-type-trigger").click()
        page.locator("#meta-doc-type-listbox [data-value=film]").click()
        page.locator("#save-work-metadata-btn").click()
        page.locator("[data-prks-role='work-header-doc-type']", has_text="Film").wait_for()
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        item = page.evaluate(cited, work)
        self.assertEqual((item["type"], item["issued"], item["publisher-place"]), ("motion_picture", {"date-parts": [[2019, 4, 2]]}, "Kotor"))

        page.get_by_role("link", name="File Types", exact=True).first.click()
        formats = page.locator(".types-page__format-card .types-page__list-stats")
        kinds = page.locator(".types-page__list-item .types-page__list-stats")
        formats.first.wait_for()
        numbers = [sum(int(one.split()[0]) for one in group.all_inner_texts()) for group in (formats, kinds)]
        self.assertEqual(numbers[0], numbers[1])
        page.locator(".types-page").get_by_role("link", name="Video").click()
        expect(page.locator(".prks-tile--main .project-card--work-card")).to_have_count(3)
        page.get_by_role("link", name="Refine in Search").click()
        expect(page.locator("#page-content [data-prks-role=format-filter]")).to_have_value("video")
        page.locator("#page-content [data-prks-role=type-filter]").select_option("film")
        page.locator("#search-run-btn").click()
        expect(page.locator(".prks-tile--main .card-title")).to_have_text(["Clocks"])
        page.locator("#page-content .search-advanced__mode").get_by_role("button", name="All fields").click()
        expect(page.locator("#page-content [data-prks-role=type-filter]")).to_have_value("film")
        page.locator("#page-content [data-prks-role=type-filter]").select_option("lecture")
        page.locator("#search-run-btn").click()
        page.wait_for_function("() => location.hash.includes('any=1') && location.hash.includes('lecture')")
        expect(page.locator(".prks-tile--main .card-title")).to_have_count(0)
        page.go_back()
        expect(page.locator(".prks-tile--main .card-title")).to_have_text(["Clocks"])
        page.locator("#prks-save-view-btn").click()
        page.locator("#saved-view-name").fill("Films")
        page.locator("#save-saved-view-btn").click()
        page.wait_for_function("() => location.hash.startsWith('#/views/')")
        expect(page.locator(".prks-tile--main .card-title")).to_have_text(["Clocks"])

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


_PAGE = "https://archive.org/details/harbour"
_PREPRINT = {
    "source": "arxiv", "id": "hep-th/9901001v2", "url": "https://arxiv.org/abs/hep-th/9901001v2", "medium": "other",
    "rights": "CC BY 4.0", "version": "2", "pages": 0,
    "fields": {"title": "A small preprint", "doc_type": "unpublished", "author_text": "Ada Harbour", "year": "1999", "publisher": "arXiv",
               "doi": "10.1143/PTP.101.1155"},
    "pdfs": [{"name": "hep-th-9901001v2.pdf", "title": "", "size": 440320}], "parts": [],
    "saving": "automatic", "why_not": "", "playable": False, "picture_url": "", "picture": None,
}
_ISSUE = {
    "source": "gallica", "id": "bpt6k285007b", "url": "https://gallica.bnf.fr/ark:/12148/bpt6k285007b", "medium": "other",
    "rights": "public", "version": "", "pages": None,
    "fields": {"title": "Harbour paper, 1 January 1900", "doc_type": "misc", "publisher": "Coast Press", "year": "1900", "published_date": "1900-01-01"},
    "pdfs": [], "parts": [], "saving": "by_hand", "why_not": "not_by_program", "playable": False, "picture_url": "", "picture": None,
}
# The seeded library has the file without the last line.
_PDF = MINIMAL_PDF.read_bytes() + b"%harbour\n"
_ITEM = {
    "source": "archive", "id": "harbour", "url": _PAGE, "medium": "book", "rights": "public", "version": "", "pages": 214,
    "fields": {"title": "Harbour books", "doc_type": "book", "author_text": "Ada Harbour", "year": "1892", "publisher": "Coast Press"},
    "pdfs": [{"name": "harbour books.pdf", "title": "", "size": 50331648}], "parts": [],
    "saving": "automatic", "why_not": "", "playable": True,
    "picture_url": "https://archive.org/services/img/harbour", "picture": _PICTURE,
}


class OutsideSourceTests(unittest.TestCase):
    """An item of an outside source (#2368, docs/sources.md): its PDF, its player, or only the entry."""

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
            route.fulfill(content_type="text/html", body="<p>book</p>")

        self.context.route("https://archive.org/**", answer)
        self.context.route("https://*.arxiv.org/**", answer)
        self.context.route("https://arxiv.org/**", answer)

    def _choose(self, item, url=_PAGE):
        self._describe(item)
        self.page.locator("#prks-ribbon-new-file").click()
        self.page.locator("#work-source-address").fill(url)
        self.page.locator("[data-look-up-source]").click()
        self.page.locator("[data-prks-source-details]", has_text=item["fields"]["title"]).wait_for()

    def _describe(self, item):
        self.page.route("**/api/sources/describe", lambda route: route.fulfill(json=item))

    def _serve_pdf(self, failures=0):
        """The archive is replaced: after ``failures`` the server stores the PDF as an upload under the same key."""
        taken = []

        def take(route):
            headers = {name: value for name, value in route.request.headers.items() if name != "content-length"}
            taken.append((headers["idempotency-key"], route.request.post_data_json))
            if len(taken) <= failures:
                route.fulfill(status=502, json={"error": "SOURCE_UNAVAILABLE", "code": "SOURCE_UNAVAILABLE", "message": "No.", "item": None})
            else:
                route.continue_(url=f"{self.server.origin}/api/processing-items", post_data=_PDF, headers={
                    **headers, "content-type": "application/pdf", "prks-filename": "harbour%20books.pdf"})

        self.page.route("**/api/processing-items/from-source", take)
        return taken

    def _keep_entry(self):
        """A Work of the item without its PDF, with a note of its own."""
        page = self.page
        page.get_by_role("radio", name="Only the entry").check()
        page.locator("#work-upload-more-details > summary").click()
        page.locator("#work-private-notes").fill("Ask Ada about page 9")
        page.locator("#save-work-btn").click()
        page.locator("[data-prks-save-copy-open]").wait_for()
        return page.evaluate("() => prksFocusedEntity('work').id")

    def _work(self, *names):
        work = self.page.evaluate("() => prksFocusedEntity('work')")
        return [work[name] for name in names]

    def test_a_preprint_is_read_by_its_identifier_and_saved_in_its_exact_version(self):
        from playwright.sync_api import expect

        page = self.page
        taken = self._serve_pdf()
        with page.expect_request("**/api/sources/describe") as asked:
            self._choose(_PREPRINT, "arXiv:hep-th/9901001v2")
        self.assertEqual(asked.value.post_data_json, {"source": "arxiv", "id": "hep-th/9901001v2"})
        expect(page.locator("#upload-selected-file")).to_contain_text("Ada Harbour \u00b7 1999 \u00b7 Version 2 \u00b7 CC BY 4.0")
        expect(page.get_by_role("radio", name="Save the PDF in PRKS")).to_be_checked()
        expect(page.get_by_role("radio")).to_have_count(2)
        expect(page.locator("#work-doi")).to_have_value("10.1143/PTP.101.1155")
        expect(page.locator("#work-doc-type")).to_have_value("unpublished")
        page.locator("#save-work-btn").click()
        page.locator(".work-pdf-pane").wait_for()
        [(_key, body)] = taken
        self.assertEqual((body["source"], body["id"]), ("arxiv", "hep-th/9901001v2"))
        self.assertEqual(self._work("title", "source_url", "doi"), [
            "A small preprint", "https://arxiv.org/abs/hep-th/9901001v2", "10.1143/PTP.101.1155"])
        self.assertEqual(self.asked, [])

    def test_a_download_that_failed_is_repeated_and_gives_one_file_with_its_pdf(self):
        from playwright.sync_api import expect

        page = self.page
        taken = self._serve_pdf(failures=1)
        self._choose(_ITEM)
        expect(page.locator("#upload-selected-file")).to_contain_text("Ada Harbour \u00b7 1892 \u00b7 214 pages \u00b7 Public domain")
        expect(page.get_by_role("radio", name="Save the PDF in PRKS")).to_be_checked()
        expect(page.locator(".new-file-item__choice--chosen")).to_contain_text("48 MB")
        expect(page.locator("#work-title")).to_have_value("Harbour books")
        expect(page.locator("#work-doc-type")).to_have_value("book")
        # Left from a PDF that was chosen before: this source does not show the field.
        page.locator("#work-thumb-page").evaluate("input => { input.value = '7' }")
        page.locator("#save-work-btn").click()
        expect(page.locator("#upload-status-msg")).to_contain_text("The PDF did not come from the Internet Archive.")
        page.locator("#save-work-btn").click()
        page.locator(".work-pdf-pane").wait_for()
        self.assertEqual([key for key, _body in taken], [taken[0][0]] * 2)
        self.assertEqual(taken[1][1], {"source": "archive", "id": "harbour", "file": "harbour books.pdf"})
        self.assertEqual(self._work("title", "doc_type", "source_kind", "source_url", "publisher", "thumb_page"),
                         ["Harbour books", "book", "pdf", _PAGE, "Coast Press", None])

        # The same file again: the form says so once, and the person decides.
        page.goto(f"{self.server.origin}/#/folders")
        self._choose(_ITEM)
        page.locator("#save-work-btn").click()
        expect(page.locator("#upload-status-msg")).to_contain_text("This Library has the same PDF already.")
        expect(page.locator("[data-prks-alike] [data-alike-match='file']")).to_have_count(1)
        page.locator("#save-work-btn").click()
        page.locator("#work-modal").wait_for(state="hidden")
        # The second press uses the PDF that the first one brought.
        self.assertEqual(len(taken), 3)
        self.assertEqual(self.asked, [])

        # Without the second press the PDF leaves Files for Processing.
        page.goto(f"{self.server.origin}/#/folders")
        self._choose(_ITEM)
        page.locator("#save-work-btn").click()
        expect(page.locator("#upload-status-msg")).to_contain_text("This Library has the same PDF already.")
        with page.expect_response(lambda got: got.request.method == "DELETE") as dropped:
            page.keyboard.press("Escape")
            page.get_by_role("button", name="Discard").click()
        self.assertEqual(dropped.value.status, 200)
        waiting = page.evaluate("async () => (await (await fetch('/api/processing-items')).json()).items.filter(one => one.status === 'ready').length")
        self.assertEqual(waiting, 0)

    def test_an_entry_gets_the_pdf_later_and_keeps_its_notes(self):
        from playwright.sync_api import expect

        page = self.page
        taken = self._serve_pdf(failures=1)
        self._choose(_ITEM)
        work_id = self._keep_entry()
        page.locator("[data-prks-save-copy-open]").click()
        copy = page.locator("[data-prks-save-copy]")
        expect(copy).to_contain_text("Harbour books \u00b7 Public domain")
        self.assertEqual(taken, [])
        page.get_by_role("button", name="Save the PDF (48 MB)").click()
        expect(copy).to_contain_text("The PDF did not come from the Internet Archive.")
        page.get_by_role("button", name="Save the PDF (48 MB)").click()
        page.locator("[data-prks-role='pdf-viewer']").wait_for()
        page.wait_for_function("() => !!prksFocusedEntity('work')?.file_path")
        self.assertEqual(taken[0][0], taken[1][0])
        self.assertEqual(self._work("id", "source_url", "private_notes", "publisher"), [work_id, _PAGE, "Ask Ada about page 9", "Coast Press"])

    def test_the_pdf_takes_the_place_of_the_player(self):
        page = self.page
        self._serve_pdf()
        self._choose(_ITEM)
        page.get_by_role("radio", name="Read it at archive.org, inside PRKS").check()
        page.locator("#save-work-btn").click()
        page.get_by_role("button", name="Open from archive.org").wait_for()
        # The routed upload names no source, and the server gives a PDF only to the player of the same item.
        imported = []

        def give(route):
            imported.append(route.request.post_data_json)
            route.fulfill(status=409, json={"error": "WORK_HAS_FILE", "code": "WORK_HAS_FILE", "message": "It has one.", "item": None})

        page.route("**/api/processing-items/*/import", give)
        page.locator("[data-prks-save-copy-open]").click()
        page.locator("[data-prks-save-copy-now]").click()
        page.locator("[data-prks-save-copy-error]").wait_for()
        self.assertEqual(imported, [{"work_id": self._work("id")[0], "revision": 0}])

    def test_a_pdf_that_only_a_person_may_download_is_dropped_into_the_same_form(self):
        from playwright.sync_api import expect

        page = self.page
        self._choose(_ISSUE, "ark:/12148/bpt6k285007b/f1.item")
        expect(page.locator("[data-source-why]")).to_contain_text("No program may download this PDF")
        page.get_by_role("radio", name="Save a PDF that you download yourself").check()
        expect(page.get_by_role("link", name="Open the page at gallica.bnf.fr")).to_have_attribute("href", _ISSUE["url"])
        page.locator("#save-work-btn").click()
        expect(page.locator("#new-file-item-file-error")).to_contain_text("Choose the PDF that you downloaded")
        page.locator("[data-source-file] input[type=file]").set_input_files({"name": "mine.pdf", "mimeType": "application/pdf", "buffer": _PDF})
        expect(page.locator("[data-source-file]")).to_contain_text("mine.pdf")
        expect(page.locator("#work-title")).to_have_value("Harbour paper, 1 January 1900")
        page.locator("#save-work-btn").click()
        page.locator("[data-prks-role='pdf-viewer']").wait_for()
        title, publisher, address, origin = self._work("title", "publisher", "source_url", "saved_from")
        self.assertEqual((title, publisher, address), ("Harbour paper, 1 January 1900", "Coast Press", _ISSUE["url"]))
        self.assertEqual({name: origin[name] for name in ("source", "id", "url", "rights")}, {
            "source": "gallica", "id": "bpt6k285007b", "url": _ISSUE["url"], "rights": "public"})

    def test_a_periodical_asks_for_one_issue_and_can_be_an_entry(self):
        from playwright.sync_api import expect

        title = {**_ISSUE, "id": "cb34355551z/date", "url": "https://gallica.bnf.fr/ark:/12148/cb34355551z/date", "rights": "",
                 "fields": {"title": "Harbour paper", "doc_type": "misc"}, "saving": "none", "why_not": "issue"}
        self._choose(title, title["url"])
        expect(self.page.locator("[data-source-why]")).to_contain_text("a whole periodical, not one document")
        expect(self.page.locator(".new-file-item input[type=radio]")).to_have_count(1)
        self.page.locator("#save-work-btn").click()
        self.page.wait_for_function("() => prksFocusedEntity('work')?.title === 'Harbour paper'")
        self.assertEqual(self._work("source_url"), [title["url"]])

    def test_a_book_is_read_at_the_archive_only_after_it_is_opened(self):
        from playwright.sync_api import expect

        page = self.page
        self._choose({**_ITEM, "saving": "none", "why_not": "lent", "pdfs": []})
        expect(page.get_by_role("radio", name="Save the PDF in PRKS")).to_have_count(0)
        expect(page.locator(".new-file-item")).to_contain_text("only lent by the Internet Archive")
        read = page.get_by_role("radio", name="Read it at archive.org, inside PRKS")
        read.focus()
        page.keyboard.press("ArrowDown")
        expect(page.get_by_role("radio", name="Only the entry")).to_be_checked()
        page.keyboard.press("ArrowUp")
        expect(read).to_be_checked()
        page.locator("#save-work-btn").click()
        page.get_by_role("button", name="Open from archive.org").wait_for()
        self.assertEqual(self.asked, [])
        page.get_by_role("button", name="Open from archive.org").click()
        frame = page.locator(".work-video-pane iframe")
        expect(frame).to_have_attribute("src", "https://archive.org/embed/harbour?playlist=1&autoplay=1")
        # A book needs the height of the pane, not the shape of a film.
        self.assertTrue(page.evaluate("""() => {
            const pane = document.querySelector('.work-video-pane').getBoundingClientRect();
            return document.querySelector('.work-video-pane iframe').getBoundingClientRect().height > pane.height * 0.8;
        }"""))
        expect(page.get_by_role("link", name="Open on Internet Archive")).to_have_attribute("href", _PAGE)

        page.goto(f"{self.server.origin}/#/folders")
        self._choose(_ITEM)
        expect(page.locator("[data-prks-alike] [data-alike-match='same']")).to_have_count(1)

    def test_the_details_of_a_book_in_the_player_can_be_corrected(self):
        from playwright.sync_api import expect

        page = self.page
        self._choose({**_ITEM, "saving": "none", "why_not": "lent", "pdfs": []})
        page.locator("#save-work-btn").click()
        page.get_by_role("button", name="Open from archive.org").wait_for()
        work_id = self._work("id")[0]
        page.evaluate("id => prksWaitForWorkOnServer(id)", work_id)
        page.get_by_role("button", name="Edit metadata").first.click()
        expect(page.locator("#meta-publisher")).to_have_value("Coast Press")
        expect(page.locator("#meta-video-url")).to_have_value(_PAGE)
        page.locator("#meta-publisher").fill("Harbour Press")
        page.locator("#meta-doc-type-trigger").click()
        page.locator("#meta-doc-type-listbox").get_by_role("option", name="Manual").click()
        page.locator("#save-work-metadata-btn").click()
        wait_for_async(page, """async id => {
            const work = await (await fetch('/api/works/' + id)).json();
            return work.publisher === 'Harbour Press' && work.doc_type === 'manual';
        }""", arg=work_id)

    def test_without_a_connection_the_entry_with_the_link_is_kept(self):
        from playwright.sync_api import expect

        page = self.page
        page.locator("#prks-ribbon-new-file").click()
        page.locator("#work-source-address").wait_for()
        self.context.set_offline(True)
        page.evaluate("() => prksOfflineNoteRequestFailure()")
        page.locator("#work-source-address").fill(_PAGE)
        page.locator("[data-look-up-source]").click()
        expect(page.locator("[data-source-problem]")).to_contain_text("No answer from the Internet Archive.")
        page.locator("#work-title").fill("Harbour books")
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => prksFocusedEntity('work')?.title === 'Harbour books'")
        self.assertEqual(page.evaluate("() => prksFocusedEntity('work').source_url"), _PAGE)


_TUBE = "https://tube.example.org/w/kLm4NoPqRsTuVwXy"


class PlayerSiteTests(unittest.TestCase):
    """Players of other sites (#2367): the Owner decides, and a change needs no reload of the page."""

    def setUp(self):
        self.server = AppServer(seed_fn=seed_playlists_library)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.page, self.context, collector = open_app_page(_BROWSER, self.server.origin, service_workers="allow")
        self.addCleanup(self.context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        self.context.route("https://*.example.org/**", lambda route: route.fulfill(
            content_type="text/html", body=f"<p>{route.request.url}</p><script>try{{top.document.title}}catch{{document.body.append('kept apart')}}</script>"))

    def _allow(self):
        """What the server stores once it has asked the site, which a test cannot reach."""
        from backend.domain.works import player_sites
        from tests.e2e.library_store import library_for

        store = library_for(self.server)
        site = player_sites.Learned("tube.example.org", "/w/{id}", "https://tube.example.org/videos/embed/{id}",
                                    "https://tube.example.org/videos/embed/kLm4NoPqRsTuVwXy")
        store.run(player_sites.added, site)
        return store.run(player_sites.listed)

    def _settings(self):
        page = self.page
        page.locator("button.settings-btn").click()
        page.locator("#prks-settings-tab-players").click()
        page.locator("[data-prks-player-site='youtube']").wait_for()

    def _add_entry(self, title="Clocks"):
        page = self.page
        page.locator("#prks-ribbon-new-file").click()
        page.locator("#work-source-address").fill(_TUBE)
        page.locator("[data-look-up-source]").click()
        page.locator("[data-prks-plays-here]").wait_for()
        page.locator("#work-title").fill(title)
        page.locator("#save-work-btn").click()

    def test_a_site_plays_after_its_test_and_is_a_link_after_its_removal(self):
        from playwright.sync_api import expect

        page = self.page
        answer = {"host": "tube.example.org", "player_host": "tube.example.org",
                  "player": "https://tube.example.org/videos/embed/kLm4NoPqRsTuVwXy"}
        page.route("**/api/player-sites/check", lambda route: route.fulfill(json=answer))
        page.route("**/api/player-sites", lambda route: route.fulfill(json=self._allow())
                   if route.request.method == "POST" else route.continue_())
        self._settings()
        page.locator("#prks-player-address").fill(_TUBE)
        page.keyboard.press("Enter")
        test = page.locator("[data-prks-player-test]")
        expect(test).to_be_focused()
        player = test.locator("iframe").content_frame.locator("iframe").content_frame
        expect(player.locator("body")).to_contain_text("https://tube.example.org/videos/embed/kLm4NoPqRsTuVwXy")
        expect(player.locator("body")).to_contain_text("kept apart")
        page.locator("[data-prks-player-allow]").click()
        site = page.locator("[data-prks-player-site^='site-']")
        expect(site).to_contain_text("PeerTube")
        page.keyboard.press("Escape")

        self._add_entry()
        page.get_by_role("button", name="Play from tube.example.org").click()
        inner = page.locator(".work-video-pane iframe").content_frame.locator("iframe").content_frame
        expect(inner.locator("body")).to_contain_text("https://tube.example.org/videos/embed/kLm4NoPqRsTuVwXy?autoplay=1")
        expect(page.get_by_role("link", name="Open on tube.example.org")).to_have_attribute("href", _TUBE)

        self._settings()
        site.get_by_role("button", name="Remove tube.example.org").click()
        page.locator("#prks-modal-confirm-ok").click()
        expect(site).to_have_count(0)
        page.keyboard.press("Escape")
        expect(page.locator(".work-video-pane iframe")).to_have_count(0)
        expect(page.get_by_role("link", name="Open the web page")).to_have_attribute("href", _TUBE)
        self.assertEqual(page.evaluate("() => prksFocusedEntity('work').doc_type"), "online")

    def test_notes_stand_open_beside_such_a_video_on_a_phone(self):
        self._allow()
        self._add_entry()
        self.page.get_by_role("button", name="Play from tube.example.org").wait_for()
        work = self.page.evaluate("() => prksFocusedEntity('work').id")
        wait_for_async(self.page, "async () => !(await prksSync.store.listOperations()).length")
        phone = _BROWSER.new_context(viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
        self.addCleanup(phone.close)
        page = phone.new_page()
        page.goto(f"{self.server.origin}/#/works/{work}")
        page.get_by_role("button", name="Play from tube.example.org").wait_for()
        page.locator(".work-workspace:not(.work-workspace--notes-collapsed)").wait_for()
        self.assertEqual(page.locator('[data-prks-role="work-notes-collapse-btn"]').get_attribute("aria-expanded"), "true")

    def test_a_reader_sees_which_sites_play_and_changes_nothing(self):
        from playwright.sync_api import expect

        from tests.e2e.library_store import library_for

        self._allow()
        library_for(self.server).execute("UPDATE prks.library_memberships SET role = 'reader'")
        self.page.reload()
        self.page.locator(".prks-folder-library").wait_for()
        self._settings()
        panel = self.page.locator(".prks-players")
        expect(panel.locator("[data-prks-player-site^='site-']")).to_contain_text("tube.example.org")
        expect(panel.get_by_role("switch")).to_have_count(1)
        expect(panel.locator("form")).to_have_count(0)
        self.assertEqual(self.page.evaluate("""async () => (await prksRequest('/api/player-sites/youtube', {
            method: 'PATCH', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({enabled: false})})).status"""), 403)
