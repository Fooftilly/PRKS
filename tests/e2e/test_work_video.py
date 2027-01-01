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
            body: JSON.stringify({work_ids: [id], format: 'csl-json'})})).json()).items[0].type"""
        self.assertEqual(page.evaluate(cited, work), "speech")
        page.locator("#panel-content").get_by_role("button", name="Edit metadata", exact=True).click()
        page.locator("#meta-doc-type-trigger").click()
        page.locator("#meta-doc-type-listbox [data-value=film]").click()
        page.locator("#save-work-metadata-btn").click()
        page.locator("[data-prks-role='work-header-doc-type']", has_text="Film").wait_for()
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        self.assertEqual(page.evaluate(cited, work), "motion_picture")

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
_ITEM = {
    "identifier": "harbour", "url": _PAGE, "medium": "book", "rights": "public", "lend_only": False, "pages": 214,
    "fields": {"title": "Harbour books", "doc_type": "book", "author_text": "Ada Harbour", "year": "1892", "publisher": "Coast Press"},
    "pdfs": [{"name": "harbour books.pdf", "title": "", "size": 50331648}], "recordings": [],
    "picture_url": "https://archive.org/services/img/harbour", "picture": _PICTURE,
}


class InternetArchiveTests(unittest.TestCase):
    """An item of the Internet Archive (#2368): its PDF, its player, or only the entry."""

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

    def _choose(self, item, url=_PAGE):
        self.page.route("**/api/works/archive-item", lambda route: route.fulfill(json=item))
        self.page.locator("#prks-ribbon-new-file").click()
        self.page.locator("#work-source-address").fill(url)
        self.page.locator("[data-look-up-source]").click()
        self.page.locator("[data-prks-archive-details]", has_text=item["fields"]["title"]).wait_for()

    def test_a_download_that_failed_is_repeated_and_gives_one_file_with_its_pdf(self):
        from playwright.sync_api import expect

        page = self.page
        keys = []

        def take(route):
            headers = {name: value for name, value in route.request.headers.items() if name != "content-length"}
            keys.append((headers["idempotency-key"], route.request.post_data_json))
            if len(keys) == 1:
                route.fulfill(status=502, json={"error": "ARCHIVE_UNAVAILABLE", "code": "ARCHIVE_UNAVAILABLE", "message": "No.", "item": None})
            else:
                route.continue_(url=f"{self.server.origin}/api/processing-items", post_data=MINIMAL_PDF.read_bytes(), headers={
                    **headers, "content-type": "application/pdf", "prks-filename": "harbour%20books.pdf"})

        page.route("**/api/processing-items/from-archive", take)
        self._choose(_ITEM)
        expect(page.locator("#upload-selected-file")).to_contain_text("Ada Harbour \u00b7 1892 \u00b7 214 pages \u00b7 Public domain")
        expect(page.get_by_role("radio", name="Save the PDF in PRKS")).to_be_checked()
        expect(page.locator(".new-file-archive__choice--chosen")).to_contain_text("48 MB")
        expect(page.locator("#work-title")).to_have_value("Harbour books")
        expect(page.locator("#work-doc-type")).to_have_value("book")
        # Left from a PDF that was chosen before: this source does not show the field.
        page.locator("#work-thumb-page").evaluate("input => { input.value = '7' }")
        page.locator("#save-work-btn").click()
        expect(page.locator("#upload-status-msg")).to_contain_text("The Internet Archive did not send the PDF.")
        page.locator("#save-work-btn").click()
        page.locator(".work-pdf-pane").wait_for()
        self.assertEqual([key for key, _body in keys], [keys[0][0]] * 2)
        self.assertEqual(keys[1][1], {"identifier": "harbour", "file": "harbour books.pdf"})
        work = page.evaluate("() => prksFocusedEntity('work')")
        self.assertEqual([work[name] for name in ("title", "doc_type", "source_kind", "source_url", "publisher", "thumb_page")],
                         ["Harbour books", "book", "pdf", _PAGE, "Coast Press", None])
        self.assertEqual(self.asked, [])

    def test_a_book_is_read_at_the_archive_only_after_it_is_opened(self):
        from playwright.sync_api import expect

        page = self.page
        self._choose({**_ITEM, "lend_only": True, "pdfs": []})
        expect(page.get_by_role("radio", name="Save the PDF in PRKS")).to_have_count(0)
        expect(page.locator(".new-file-archive")).to_contain_text("only lends this book")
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

    def test_without_a_connection_the_entry_with_the_link_is_kept(self):
        from playwright.sync_api import expect

        page = self.page
        page.locator("#prks-ribbon-new-file").click()
        page.locator("#work-source-address").wait_for()
        self.context.set_offline(True)
        page.evaluate("() => prksOfflineNoteRequestFailure()")
        page.locator("#work-source-address").fill(_PAGE)
        page.locator("[data-look-up-source]").click()
        expect(page.locator("[data-archive-problem]")).to_contain_text("The Internet Archive does not answer.")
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
