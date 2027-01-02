"""Pictures as one source (#2371): adding them together, their order, the zoom, and the original."""
from __future__ import annotations

import io
import os
import re
import unittest
from typing import Any

from backend.domain.people import person_commands, role_commands
from tests.e2e.fixtures import seed_playlists_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


COLORS = {"red": (200, 30, 30), "green": (30, 160, 30), "blue": (30, 30, 200)}
#: The color in the middle of the viewer, by the nearest of COLORS.
_MIDDLE = """() => {
    const canvas = document.querySelector('.work-pictures__view canvas');
    if (!canvas || !canvas.width) return '';
    const [r, g, b, a] = canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data;
    return a < 255 ? '' : r > g && r > b ? 'red' : g > b ? 'green' : 'blue';
}"""


def _picture(color: str, size: tuple[int, int] = (1200, 1600), format: str = "JPEG", **options: Any) -> bytes:
    from PIL import Image

    out = io.BytesIO()
    Image.new("RGB", size, COLORS[color]).save(out, format=format, **options)
    return out.getvalue()


def _files(**colors: str) -> list[dict]:
    return [{"name": f"{name.replace('_', ' ')}.jpg", "mimeType": "image/jpeg", "buffer": _picture(color)} for name, color in colors.items()]


class PictureTests(unittest.TestCase):
    def setUp(self):
        self.server = AppServer(seed_fn=seed_playlists_library)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.page, self.context, collector = open_app_page(_BROWSER, self.server.origin)
        self.addCleanup(self.context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        self.now = self.page.locator("[data-page-now]")

    def shows(self, color: str) -> None:
        self.page.wait_for_function(f"color => ({_MIDDLE})() === color", arg=color)

    def choose(self, files: list[dict]) -> None:
        page = self.page
        page.locator("#prks-ribbon-new-file").click()
        with page.expect_file_chooser() as chooser:
            page.locator("#work-modal").get_by_role("button", name="choose").click()
        chooser.value.set_files(files)
        page.locator("#work-modal [data-page-strip]").wait_for()

    def create(self) -> str:
        self.page.locator("#save-work-btn").click()
        self.page.locator(".work-pictures").wait_for()
        return self.page.evaluate("() => String(prksFocusedEntity('work').id)")

    def pages(self, work: str) -> list[str]:
        return [row["name"] for row in library_for(self.server).query(
            "SELECT p.name, a.work_id FROM prks.picture_pages p JOIN prks.assets a ON a.id = p.asset_id ORDER BY p.position") if row["work_id"] == work]

    def menu(self, name: str) -> None:
        self.page.locator("[data-page-menu]").click()
        self.page.get_by_role("menuitem", name=name).click()

    def test_several_photos_become_one_source_in_the_right_order(self) -> None:
        page = self.page
        self.choose(_files(scan_10="blue", scan_1="red", scan_2="green"))
        form = page.locator("#work-modal")
        form.get_by_text("3 pictures as one source").wait_for()
        self.assertEqual(page.locator("#work-title").input_value(), "scan 1")
        self.assertEqual(form.locator("[data-page]").evaluate_all("all => all.map(one => one.title)"), ["scan 1.jpg", "scan 2.jpg", "scan 10.jpg"])
        form.locator("[data-picture-later]").click()
        work = self.create()
        self.assertEqual(self.pages(work), ["scan 2.jpg", "scan 1.jpg", "scan 10.jpg"])
        self.now.get_by_text("Page 1 of 3").wait_for()
        self.shows("green")
        page.locator("[data-picture-view]").focus()
        page.keyboard.press("PageDown")
        self.shows("red")
        # The viewer takes the focus of a click for a part of its own.
        page.locator("[data-picture-view]").click()
        page.keyboard.press("PageDown")
        self.shows("blue")
        page.keyboard.press("1")
        page.locator("[data-zoom]", has_text="100%").wait_for()
        page.keyboard.press("0")
        page.locator("[data-zoom]:not(:text-is('100%'))").wait_for()
        # The file opens again at the page where the reader stopped.
        page.reload()
        self.now.get_by_text("Page 3 of 3").wait_for()
        self.assertEqual(library_for(self.server).query("SELECT count(*) AS n FROM prks.processing_items WHERE status = 'ready'")[0]["n"], 0)

    def test_pages_are_added_ordered_turned_and_deleted(self) -> None:
        page = self.page
        self.choose(_files(a="red", b="green"))
        work = self.create()
        strip = page.locator(".work-pictures [data-page-strip]")
        with page.expect_file_chooser() as chooser:
            strip.get_by_role("button", name="Add pages").click()
        chooser.value.set_files(_files(c="blue"))
        self.now.get_by_text("Page 3 of 3").wait_for()
        self.shows("blue")
        # The last page is dragged before the first one.
        first, last = strip.locator("[data-page]").nth(0).bounding_box(), strip.locator("[data-page]").nth(2).bounding_box()
        with page.expect_response(lambda one: one.url.endswith("/pages") and one.ok):
            page.mouse.move(last["x"] + 20, last["y"] + 20)
            page.mouse.down()
            page.mouse.move(last["x"] - 20, last["y"] + 20, steps=4)
            page.mouse.move(first["x"] + 4, first["y"] + 20, steps=4)
            page.mouse.up()
        self.now.get_by_text("Page 1 of 3").wait_for()
        self.assertEqual(self.pages(work), ["c.jpg", "a.jpg", "b.jpg"])
        page.get_by_role("button", name="Turn right").click()
        page.wait_for_function("() => { const one = document.querySelector('[aria-current=page] img'); return one.naturalWidth > one.naturalHeight; }")
        self.menu("Move after the page on the right")
        self.now.get_by_text("Page 2 of 3").wait_for()
        self.menu("Delete page")
        page.locator("#prks-modal-confirm-ok").click()
        self.now.get_by_text("Page 2 of 2").wait_for()
        self.assertEqual(self.pages(work), ["a.jpg", "b.jpg"])
        self.shows("green")

    def test_the_original_is_downloaded_unchanged(self) -> None:
        page = self.page
        data = _picture("red", (40, 30), "TIFF")
        self.choose([{"name": "Pismo č.tif", "mimeType": "image/tiff", "buffer": data}])
        work = self.create()
        self.shows("red")
        with page.expect_download() as download:
            self.menu("Download the original")
        self.assertEqual(download.value.suggested_filename, "Pismo č.tif")
        with open(download.value.path(), "rb") as file:
            self.assertEqual(file.read(), data)
        # A link to the page, from the notes toolbar of the same file.
        page.evaluate("() => { location.hash = '#/recent'; }")
        page.locator(f".project-card--work-card[data-work-id='{work}'] .work-card__thumb img").wait_for()

    def test_a_picture_that_cannot_be_read_is_named_and_can_be_left_out(self) -> None:
        page = self.page
        broken = {"name": "b.jpg", "mimeType": "image/jpeg", "buffer": _picture("red")[:2000]}
        self.choose([*_files(a="red", c="blue"), broken])
        page.locator("#save-work-btn").click()
        page.locator("#upload-status-msg", has_text="“b.jpg”: PRKS cannot read this picture.").wait_for()
        page.locator("#work-modal [data-page]").nth(1).click()
        page.locator("[data-picture-remove]").click()
        self.assertEqual(self.pages(self.create()), ["a.jpg", "c.jpg"])

    def test_a_reader_looks_and_changes_nothing(self) -> None:
        page = self.page
        self.choose(_files(a="red", b="green"))
        self.create()
        self.shows("red")
        library_for(self.server).execute("UPDATE prks.library_memberships SET role = 'reader'")
        page.reload()
        self.shows("red")
        page.get_by_role("button", name="Next page").click()
        self.shows("green")
        self.assertEqual(page.locator(".work-pictures [data-prks-edit]:visible").count(), 0)

    def test_without_a_connection_it_says_so_and_comes_back(self) -> None:
        page = self.page
        self.choose(_files(a="red", b="green"))
        self.create()
        self.shows("red")
        self.context.set_offline(True)
        page.get_by_role("button", name="Next page").click()
        page.get_by_text("PRKS could not get the picture. Check the connection.").wait_for()
        self.context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        self.shows("green")

    def test_a_part_that_does_not_come_offers_retry(self) -> None:
        page = self.page
        self.choose(_files(a="red", b="green"))
        self.create()
        self.shows("red")
        tiles = re.compile(r"/picture/\d+/\d+/\d+")
        self.context.route(tiles, lambda route: route.fulfill(status=500))
        page.get_by_role("button", name="Next page").click()
        problem = page.locator(".work-pictures__problem")
        problem.wait_for()
        self.context.unroute(tiles)
        problem.get_by_role("button", name="Retry").click()
        self.shows("green")
        page.get_by_role("button", name="Previous page").click()
        page.get_by_role("button", name="Next page").click()
        page.get_by_role("button", name="Previous page").click()
        self.shows("red")
        self.assertEqual(problem.count(), 0)

    def test_a_note_leads_to_a_page(self) -> None:
        page = self.page
        self.choose(_files(a="red", b="green"))
        work = self.create()
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        page.goto(self.server.origin + f"/#/works/{work}")
        self.shows("red")
        page.evaluate("""work => {
            const link = document.createElement('a');
            link.href = '#/works/' + work; link.dataset.prksPlace = 'page=2'; link.textContent = 'page 2'; link.id = 'to-page';
            document.querySelector('.work-notes-pane').append(link);
        }""", work)
        page.locator("#to-page").click()
        self.shows("green")

    def drag(self, *across: tuple[float, float]) -> None:
        """Draws over the picture. The places are parts of the viewer."""
        box = self.page.locator("[data-picture-view]").bounding_box()
        places = [(box["x"] + box["width"] * x, box["y"] + box["height"] * y) for x, y in across]
        self.page.mouse.move(*places[0])
        self.page.mouse.down()
        for x, y in places[1:]:
            self.page.mouse.move(x, y, steps=4)
        self.page.mouse.up()

    def regions(self) -> list[dict]:
        return library_for(self.server).query("SELECT id, number, shape, name, comment, color, points FROM prks.picture_regions ORDER BY number")

    def test_a_part_is_marked_and_a_note_leads_back_to_it(self) -> None:
        page = self.page
        self.choose(_files(a="red", b="green"))
        self.create()
        self.shows("red")
        page.locator("[data-mark]").click()
        self.drag((.45, .45), (.55, .55))
        page.locator("[data-region-comment]").fill("The seal is broken.")
        page.locator("[data-picture-panel]").get_by_role("button", name="Save").click()
        page.get_by_role("button", name="Region 1: The seal is broken.").wait_for()

        page.locator("[data-mark]").click()
        page.get_by_role("radio", name="Free shape").check()
        self.drag((.46, .3), (.54, .3), (.5, .4), (.47, .35))
        page.locator("[data-region-comment]").wait_for()
        page.locator("[data-picture-panel]").get_by_role("button", name="Save").click()

        # The same with the keyboard alone.
        page.locator("[data-mark]").focus()
        page.keyboard.press("Enter")
        page.get_by_role("radio", name="Rectangle").check()
        page.locator("[data-picture-view]").focus()
        for key in ("ArrowRight", "ArrowDown", "Shift+ArrowRight", "Enter"):
            page.keyboard.press(key)
        page.locator("[data-region-comment]").wait_for()
        page.keyboard.press("Escape")
        first, free, third = self.regions()
        self.assertEqual((first["shape"], first["comment"]), ("rect", "The seal is broken."))
        self.assertEqual((free["shape"], third["shape"]), ("free", "rect"))

        page.locator("[data-region-insert]").first.click()
        page.locator(".editor-toolbar .preview").click()
        link = page.locator(".work-notes-pane .editor-preview .prks-place--region", has_text="page 1, region 1")
        self.assertEqual(link.get_attribute("data-prks-place"), f"page=1&region={first['id']}")
        page.get_by_role("button", name="Next page").click()
        self.shows("green")
        link.click()
        self.shows("red")
        page.locator(f"[data-region='{first['id']}'][aria-current=true]").wait_for()

        # A colleague deleted the region: the link still opens its page, and says why.
        page.locator("[data-region-delete]").first.click()
        page.locator("#prks-modal-confirm-ok").click()
        page.locator(f"[data-region='{first['id']}']").wait_for(state="detached")
        page.get_by_role("button", name="Next page").click()
        self.shows("green")
        link.click()
        page.get_by_text("Somebody deleted the mark").wait_for()

    def add_step(self, title: str, note: str = "") -> None:
        page = self.page
        page.locator("[data-tour-add]").click()
        page.keyboard.type(title)
        page.keyboard.press("Tab")
        page.keyboard.type(note)
        page.locator("[data-tour-form]").get_by_role("button", name="Save").click()
        page.locator("[data-step]", has_text=title).wait_for()

    def test_a_tour_is_made_shown_with_the_keyboard_and_opened_from_a_note(self) -> None:
        from playwright.sync_api import expect

        page = self.page
        self.choose(_files(a="red", b="green"))
        self.create()
        self.shows("red")
        page.locator("[data-panel]").click()
        page.locator("[data-tour-new]").click()
        page.keyboard.type("Two lists")
        page.keyboard.press("Enter")
        page.locator("[data-tour-add]").wait_for()
        self.add_step("The whole page")
        zoom = page.locator("[data-zoom]")
        whole_page = float(zoom.inner_text().rstrip("%"))
        page.locator("[data-zoom-in]").click()
        page.locator("[data-zoom-in]").click()
        # Each click zooms by 1.4; the percent on the button is rounded.
        page.wait_for_function("(least) => parseFloat(document.querySelector('[data-zoom]').innerText) >= least", arg=whole_page * 1.96 - 1.5)
        self.add_step("The seal", "It is broken.")
        page.get_by_role("button", name="Next page").click()
        self.shows("green")
        self.add_step("The second list")
        [row] = library_for(self.server).query("SELECT id, steps FROM prks.picture_tours")
        whole, part, _ = (step["box"] for step in row["steps"])
        self.assertEqual(whole, [0, 0, 1, 1])
        self.assertLess(part[3] - part[1], .9)

        page.locator("[data-tour-start]").focus()
        page.keyboard.press("Enter")
        now = page.locator("[data-tour-now]")
        expect(now).to_have_text("Step 1 of 3")
        self.shows("red")
        # The picture has more room without the panel, so the whole page is larger here than before.
        page.wait_for_function("(least) => parseFloat(document.querySelector('[data-zoom]').innerText) > least", arg=whole_page)
        whole_page = float(zoom.inner_text().rstrip("%"))
        page.keyboard.press("ArrowRight")
        expect(page.locator("[data-tour-card]")).to_contain_text("It is broken.")
        page.wait_for_function("(least) => parseFloat(document.querySelector('[data-zoom]').innerText) > least", arg=whole_page)
        page.keyboard.press("ArrowRight")
        self.shows("green")
        panel, before = page.locator("[data-picture-panel]"), page.viewport_size
        expect(panel).to_be_hidden()
        page.set_viewport_size({"width": 1900, "height": before["height"]})
        expect(panel).to_be_visible()
        page.set_viewport_size(before)
        expect(panel).to_be_hidden()
        page.locator("[data-tour-card]").focus()
        page.keyboard.press("Escape")
        expect(page.locator("[data-tour-start]")).to_be_focused()

        page.locator("[data-tour-insert]").click()
        page.locator(".editor-toolbar .preview").click()
        link = page.locator(".work-notes-pane .editor-preview .prks-place--tour", has_text="Two lists")
        self.assertEqual(link.get_attribute("data-prks-place"), f"tour={row['id']}")
        link.click()
        self.shows("red")
        expect(now).to_have_text("Step 1 of 3")
        page.get_by_role("button", name="Next page").click()
        self.shows("green")
        page.reload()
        self.shows("green")
        page.locator(".editor-toolbar .preview").click()
        link.click()
        self.shows("red")
        expect(now).to_have_text("Step 1 of 3")

    def test_two_pages_are_compared_with_a_line_and_side_by_side(self) -> None:
        from playwright.sync_api import expect

        page = self.page
        self.choose(_files(a="red", b="green"))
        self.create()
        self.shows("red")
        self.menu("Compare with another picture")
        # The color at a part of the width of the window that shows both, and how wide the picture is there.
        seen = """([side, x]) => {
            const canvas = document.querySelector(`[data-compare-side="${side}"] canvas`);
            if (!canvas || !canvas.width) return '';
            const [r, g] = canvas.getContext('2d').getImageData(canvas.width * x, canvas.height / 2, 1, 1).data;
            return r > 150 ? 'red' : g > 120 ? 'green' : '';
        }"""
        for side, color in ((0, "red"), (1, "green")):
            page.wait_for_function(f"([side, color]) => ({seen})([side, .5]) === color", arg=[side, color])
        extent = """side => {
            const canvas = document.querySelector(`[data-compare-side="${side}"] canvas`);
            const row = canvas.getContext('2d').getImageData(0, canvas.height / 2, canvas.width, 1).data;
            const filled = []; for (let x = 0; x < canvas.width; x++) if (row[4 * x + 3] === 255) filled.push(x);
            return [filled[0], filled.at(-1)];
        }"""
        same = f"() => {{ const one = {extent}; const [a, b] = [one(0), one(1)]; return Math.abs(a[0] - b[0]) < 3 && Math.abs(a[1] - b[1]) < 3; }}"
        page.wait_for_function(same)
        before = page.evaluate(extent, 0)
        page.keyboard.press("ArrowLeft")
        page.wait_for_function(f"was => {{ const one = ({extent})(0); return one[0] > was[0] + 20; }}", arg=before)
        page.wait_for_function(same)

        line = page.get_by_role("slider", name="Line between the pictures")
        line.focus()
        page.keyboard.press("Home")
        expect(line).to_have_attribute("aria-valuenow", "0")
        page.get_by_role("radio", name="Side by side").check()
        expect(line).to_have_count(0)
        page.wait_for_function(same)

        # The second picture gets other points: it lies on the first one half as large.
        page.locator("[data-align]").click()
        for side in (0, 1):
            page.locator(f"[data-compare-side='{side}'] .compare__view").focus()
            page.keyboard.press("0")
        # Each picture stands in the middle of its half, and is as large as that allows.
        fits = """side => {
            const canvas = document.querySelector(`[data-compare-side="${side}"] canvas`);
            const { width, height } = canvas;
            const filled = (...part) => { const row = canvas.getContext('2d').getImageData(...part).data; return row.filter((_, at) => at % 4 === 3 && row[at] === 255).length; };
            const [left, right] = [filled(0, height / 2, width / 2, 1), filled(width / 2, height / 2, width / 2, 1)];
            return Math.abs(left - right) < 3 && (left + right > width - 4 || filled(width / 2, 0, 1, height) > height - 4);
        }"""
        page.wait_for_function(f"() => [0, 1].every({fits})")
        for number, (x, side) in enumerate(((.47, 0), (.53, 0), (.44, 1), (.56, 1)), 1):
            box = page.locator(f"[data-compare-side='{side}'] .compare__view").bounding_box()
            assert box is not None
            page.mouse.click(box["x"] + box["width"] * x, box["y"] + box["height"] * .5)
            expect(page.locator("[data-align-pin]")).to_have_count(number)
        page.locator("[data-align-use]").click()
        page.wait_for_function(f"() => {{ const one = {extent}; const [a, b] = [one(0), one(1)]; const part = (b[1] - b[0]) / (a[1] - a[0]); return part > .4 && part < .6; }}")
        page.keyboard.press("Escape")
        expect(page.locator("[data-compare]")).to_have_count(0)
        expect(page.locator("[data-page-menu]")).to_be_focused()

    def test_search_finds_the_transcription_and_opens_its_page(self) -> None:
        page = self.page
        self.choose(_files(a="red", b="green"))
        self.create()
        self.shows("red")
        page.get_by_role("button", name="Next page").click()
        self.shows("green")
        page.locator("[data-write]").click()
        page.keyboard.type("The brigantine left the harbour.")
        page.locator("[data-picture-panel]").get_by_role("button", name="Save").click()
        page.locator("[data-transcription]").wait_for()
        page.get_by_role("button", name="Previous page").click()
        self.shows("red")
        wait_for_async(page, "async () => (await prksRequest('/api/search?any=1&q=brigantine').then(r => r.json())).length === 1")
        page.evaluate("() => { location.hash = '#/search?any=1&q=brigantine' }")
        page.get_by_text("In the transcription").wait_for()
        page.locator(".work-card__link, .work-card a").first.click()
        self.shows("green")
        page.locator("[data-transcription] mark", has_text="brigantine").wait_for()

    def test_a_reader_reads_regions_and_transcription(self) -> None:
        page = self.page
        self.choose(_files(a="red"))
        self.create()
        self.shows("red")
        page.locator("[data-mark]").click()
        self.drag((.45, .45), (.55, .55))
        page.locator("[data-region-comment]").fill("A seal")
        page.locator(".page-regions__form").get_by_role("button", name="Save").click()
        page.locator("[data-region]", has_text="A seal").wait_for()
        page.locator("[data-write]").click()
        page.locator(".page-text textarea").fill("Dear Sir")
        page.locator(".page-text").get_by_role("button", name="Save").click()
        page.locator("[data-transcription]").wait_for()
        library_for(self.server).execute("UPDATE prks.library_memberships SET role = 'reader'")
        page.reload()
        page.locator("[data-transcription]", has_text="Dear Sir").wait_for()
        page.locator("[data-region]", has_text="A seal").click()
        self.assertEqual(page.locator(".work-pictures [data-prks-edit]:visible").count(), 0)


    def add_place(self, name: str, at: tuple[float, float]) -> None:
        page = self.page
        page.locator("[data-add-place]").click()
        box = page.locator("[data-picture-view]").bounding_box()
        assert box is not None
        there = (box["x"] + box["width"] * at[0], box["y"] + box["height"] * at[1])
        page.mouse.click(*there)
        page.locator("[data-place-name]").wait_for()
        page.keyboard.type(name)
        page.locator("[data-picture-panel]").get_by_role("button", name="Save").click()
        page.locator(".page-regions strong", has_text=name).wait_for()

    def test_a_place_on_a_map_leads_to_a_person_and_back(self) -> None:
        page = self.page
        person = library_for(self.server).run(person_commands.create, {"first_name": "Luka", "last_name": "Horvat"})
        self.choose(_files(a="red", b="green"))
        self.create()
        self.shows("red")
        self.add_place("Customs Tower", (.5, .5))
        # The middle of the picture, whatever the marking row did to the height of the pane.
        x, y = self.regions()[0]["points"]
        self.assertAlmostEqual(x, .5, delta=.02)
        self.assertAlmostEqual(y, .5, delta=.02)

        # The same with the keyboard alone.
        page.locator("[data-add-place]").focus()
        page.keyboard.press("Enter")
        page.locator("[data-picture-view]").focus()
        for key in ("ArrowRight", "ArrowDown", "Enter"):
            page.keyboard.press(key)
        page.locator("[data-place-name]").wait_for()
        page.keyboard.type("Harbour")
        page.keyboard.press("Enter")
        page.get_by_role("button", name="Place 2, Harbour").wait_for()

        page.get_by_role("button", name="Place 1, Customs Tower").click()
        page.get_by_role("button", name="Link a record").click()
        page.locator(".prks-research-picker input:focus").wait_for()
        page.keyboard.type("Luka")
        page.keyboard.press("Enter")
        page.locator("[data-place-target]", has_text="Luka Horvat").wait_for()
        page.locator("[data-region-insert]").first.click()
        page.wait_for_function("() => prksGetFocusedTabContext().getResource('workNotes')?.editor.codemirror.getValue().includes('|Customs Tower]]')")
        page.get_by_role("button", name="Next page").click()
        self.shows("green")

        page.goto(f"{self.server.origin}/#/people/{person}")
        maps = page.locator("[data-prks-on-maps]:visible a")
        maps.wait_for()
        self.assertIn("Customs Tower", maps.inner_text())
        maps.click()
        self.shows("red")
        page.locator("[data-region][aria-current=true]", has_text="Customs Tower").wait_for()

        page.evaluate("() => { location.hash = '#/search?any=1&q=harbour' }")
        page.get_by_text("Place: Harbour").wait_for()

    def test_a_letter_is_cited_with_its_archive_and_leaves_without_its_place(self) -> None:
        from PIL import Image
        from playwright.sync_api import expect

        page = self.page
        exif = Image.Exif()
        exif.get_ifd(0x8825).update({1: "N", 2: (45.0, 19.0, 37.0), 3: "E", 4: (14.0, 26.0, 32.0)})
        self.choose([{"name": "letter.jpeg", "mimeType": "image/jpeg", "buffer": _picture("red", exif=exif)}])
        work = self.create()
        self.shows("red")
        library = library_for(self.server)
        for role, first, last in (("Author", "Milena", "Petrović"), ("Recipient", "Luka", "Horvat")):
            person = library.run(person_commands.create, {"first_name": first, "last_name": last})
            library.run(role_commands.add, person, work, role)
        page.reload()
        self.shows("red")
        with page.expect_download() as download:
            self.menu("Download without the place")
        self.assertEqual(download.value.suggested_filename, "picture.jpeg")
        with Image.open(download.value.path()) as copy:
            self.assertEqual((copy.size, dict(copy.getexif())), ((1200, 1600), {}))

        panel = page.locator("#panel-content")
        panel.get_by_role("button", name="Edit metadata", exact=True).click()
        page.locator("#meta-doc-type-trigger").click()
        panel.locator('.prks-doc-type-menu__option[data-value="archival"]').click()
        page.locator("#meta-date").fill("14/03/1891")
        for field, text in (("name", "State Archive"), ("collection", "Harbour Office Papers"), ("box", "4"), ("folder", "12")):
            page.locator(f"#meta-archive-{field}").fill(text)
        page.locator("#save-work-metadata-btn").click()
        # A group without a change says "All changes synced" all the time.
        expect(panel).not_to_contain_text(re.compile("Unsaved changes|Saving|Waiting to sync"))
        expect(panel).to_contain_text("All changes synced")
        panel.get_by_role("button", name="Close", exact=True).click()
        page.locator("details:has([data-prks-role='work-citation']) > summary").click()
        expect(page.locator('[data-prks-role="work-citation-text"]')).to_have_text(
            "Petrović, M. (1891, March 14). letter [Letter to Luka Horvat]. Harbour Office Papers (Box 4, Folder 12), State Archive.")
        wait_for_async(page, "async () => (await window.prksRequest('/api/search?any=1&q=harbour').then(r => r.json())).length === 1")

if __name__ == "__main__":
    unittest.main()
