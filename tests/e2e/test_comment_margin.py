"""The comments of a PDF beside its pages (#2324)."""
from __future__ import annotations

import os
import unittest

from tests.e2e import test_app as app
from tests.e2e import test_offline as offline
from tests.e2e.fixtures import WORK_A_TITLE, WORK_B_TITLE, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.pdf_readiness import _wait_pdf_viewer


def load_tests(loader, standard_tests, pattern):
    if os.environ.get("PRKS_E2E") != "1":
        return unittest.TestSuite()
    return standard_tests


_PW = None
_BROWSER = None


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    global _PW, _BROWSER
    try:
        if _BROWSER is not None:
            _BROWSER.close()
    finally:
        if _PW is not None:
            _PW.stop()
        _PW = None
        _BROWSER = None


# A card starts this much above its text, so that its line rises to it.
_LIFT = 28

# Where each comment stands, and where its highlight stands, from the top of the window.
_PLACES = """() => {
    const area = document.querySelector('.prks-pdf-viewport').getBoundingClientRect();
    const viewer = prksGetFocusedTabContext().getResource('pdf').viewer;
    const lines = {};
    const stop = viewer.onCommentPlaces(({ places }) => {
        for (const place of places) lines[place.annotation.comment] = area.top + place.top;
    });
    stop();
    return [...document.querySelectorAll('.work-comments__list > li')].map((card) => {
        const text = (card.querySelector('.work-comment__text') || {}).textContent || '';
        const box = card.getBoundingClientRect();
        return { text, top: box.top, bottom: box.bottom, line: lines[text] };
    });
}"""

# The points where the line of each comment ends on the pages and goes on beside them, and where it meets its card.
_LINES = """() => {
    const point = (path, at) => {
        const { x, y } = path.getPointAtLength(at).matrixTransform(path.getScreenCTM());
        return [x, y];
    };
    const pages = document.querySelector('.prks-pdf-viewport').getBoundingClientRect();
    const cards = [...document.querySelectorAll('.work-comments__list > li')];
    const onPages = [...document.querySelectorAll('.prks-pdf-comment-lines path')];
    return [...document.querySelectorAll('.work-comments__lines path')].map((path, index) => {
        const card = cards[index].getBoundingClientRect();
        const end = point(path, path.getTotalLength());
        return {
            leaves: point(onPages[index], 1e6)[1], goesOn: point(path, 0)[1], starts: point(path, 0)[0] - pages.right,
            meets: end[0] - card.left, inCard: end[1] > card.top && end[1] < card.bottom,
        };
    });
}"""

# How many dark points of letters stand on the lines over the pages, from the pixels that the pages show.
_STRUCK = """() => {
    const lines = [...document.querySelectorAll('.prks-pdf-comment-lines path')].flatMap((path) => {
        const toWindow = path.getScreenCTM();
        return Array.from({ length: 3000 }, (_, at) => path.getPointAtLength(2 + at / 2).matrixTransform(toWindow));
    });
    let struck = 0;
    for (const page of document.querySelectorAll('.prks-pdf-page canvas, .prks-pdf-page img')) {
        const box = page.getBoundingClientRect();
        const copy = new OffscreenCanvas(box.width * 2, box.height * 2);
        const ink = copy.getContext('2d', { willReadFrequently: true });
        ink.drawImage(page, 0, 0, copy.width, copy.height);
        const pixels = ink.getImageData(0, 0, copy.width, copy.height).data;
        for (const { x, y } of lines) {
            const [column, row] = [Math.floor((x - box.left) * 2), Math.floor((y - box.top) * 2)];
            // The edge of a page is no letter.
            if (column < 4 || column >= copy.width - 4 || row < 4 || row >= copy.height - 4) continue;
            const [red, green, blue, alpha] = pixels.subarray((row * copy.width + column) * 4);
            if (alpha > 128 && red + green + blue < 200) struck += 1;
        }
    }
    return struck;
}"""

# The largest distance between a comment and its page while the pages move for 30 frames.
_DRIFT = """(step) => new Promise((resolve) => {
    const viewer = prksGetFocusedTabContext().getResource('pdf').viewer;
    const apart = () => document.querySelector('.work-comments__list > li').getBoundingClientRect().top
        - document.querySelector('.prks-pdf-page').getBoundingClientRect().top;
    let start;
    let column;
    let most = 0;
    let frames = 0;
    const next = () => {
        // A save line above the comments comes or goes between two frames. They follow before the next paint.
        const top = document.querySelector('.work-comments').getBoundingClientRect().top;
        const settled = top === column;
        column = top;
        if (settled) {
            start ??= apart();
            most = Math.max(most, Math.abs(apart() - start));
            if (++frames > 30) return resolve(most);
            viewer.scrollBy(0, step);
        }
        requestAnimationFrame(() => setTimeout(next));
    };
    next();
})"""


class CommentMarginTests(unittest.TestCase):
    def setUp(self):
        self.server = AppServer(seed_fn=seed_library)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.work_id = self.server.ids["work_a"]
        self.page, self.context, self.collector = open_app_page(
            _BROWSER, self.server.origin, service_workers="allow")
        self.addCleanup(self.context.close)
        offline._wait_sw_active(self.page)
        self.page.set_viewport_size({"width": 1440, "height": 900})
        app._open_work_from_home(self.page, WORK_A_TITLE)
        self._ready()

    def _ready(self):
        _wait_pdf_viewer(self.page)
        app._wait_pdf_annotation_durable(self.page)

    def _select(self, word):
        page = self.page
        band = app._pdf_text_band_fractions(word, word)
        geo = app._pdf_selection_geometry(page, {**band, "fx0": band["fx0"] + 0.002, "fx1": band["fx1"] - 0.045})
        page.mouse.move(geo["ex"], geo["ey"])
        page.mouse.down()
        page.mouse.move(geo["sx"], geo["sy"], steps=12)
        page.mouse.up()
        page.locator(".prks-pdf-selection-popup").wait_for(state="visible")

    def _mark(self, word, digit):
        self._select(word)
        self.page.keyboard.press(digit)

    def _box(self):
        return self.page.locator('.work-comments [data-prks-role="pdf-annotation-popup"]')

    def _write(self, text):
        """Writes into the comment box that has the focus, then closes it."""
        page = self.page
        page.wait_for_function(
            "() => document.activeElement?.matches('.work-comments [data-prks-role=\"pdf-annotation-popup-text\"]')")
        page.keyboard.press("Control+a")
        page.keyboard.type(text)
        page.keyboard.press("Control+Enter")
        page.wait_for_function(
            "(text) => prksGetFocusedTabContext().getResource('pdf').viewer.getAnnotations().some((a) => a.comment === text)",
            arg=text)
        app._wait_pdf_annotation_durable(page)
        page.keyboard.press("Escape")
        self._box().wait_for(state="detached")

    def _comments(self):
        self.page.get_by_role("button", name="Comments", exact=True).click()

    def _cards(self, *texts):
        self.page.wait_for_function(
            "(texts) => JSON.stringify([...document.querySelectorAll('.work-comment__text')].map((el) => el.textContent)) === JSON.stringify(texts)",
            arg=list(texts))
        return self.page.evaluate(_PLACES)

    def test_comments_stand_beside_their_text_and_move_with_the_pages(self):
        page = self.page
        self._comments()
        page.get_by_text("No comments on these pages.").wait_for()
        self._mark(0, "1")
        self._write("First thought")
        app._wait_pdf_marks_saved(page, self.work_id)
        self._mark(1, "4")
        self._write("Second thought")

        first, second = self._cards("First thought", "Second thought")
        self.assertAlmostEqual(first["top"], first["line"] - _LIFT, delta=1.5)
        self.assertGreaterEqual(second["top"], first["bottom"], "comments of one line must not cover each other")
        lines = page.evaluate(_LINES)
        for line in lines:
            self.assertAlmostEqual(line["leaves"], line["goesOn"], delta=1)
            self.assertAlmostEqual(line["starts"], 0, delta=1)
            self.assertAlmostEqual(line["meets"], 0, delta=1)
            self.assertTrue(line["inCard"])
        self.assertGreater(lines[1]["leaves"] - lines[0]["leaves"], 5, "lines of one text line must not lie on each other")
        card = page.locator(".work-comment").first
        self.assertEqual(card.locator(".work-comment__name").inner_text(), "Claim")
        page.wait_for_function("() => document.querySelector('.work-comment').innerText.includes('Hello')")
        self.assertRegex(card.inner_text(), r"(?s)^Marked text: Hello.*Claim.*First thought$")

        # The save line goes when the file is stored, and a stored file can bring a new viewer.
        app._wait_pdf_materialized(page, self.work_id)
        page.get_by_text("Materialization pending").first.wait_for(state="hidden")
        app._wait_pdf_annotation_durable(page)
        self.assertLess(page.evaluate(_DRIFT, 4), 1)
        self.assertLess(page.evaluate(_DRIFT, -4), 1)
        before = page.locator(".prks-pdf-page").first.bounding_box()["y"]
        page.locator(".work-comments").hover(position={"x": 40, "y": 20})
        page.mouse.wheel(0, 60)
        page.wait_for_function(
            "(y) => document.querySelector('.prks-pdf-page').getBoundingClientRect().top < y - 30", arg=before)
        page.evaluate("() => prksGetFocusedTabContext().getResource('pdf').viewer.zoomIn()")
        page.wait_for_function(
            "() => { const [card] = (%s)(); return Math.abs(card.top - card.line + %d) < 1.5; }" % (_PLACES, _LIFT))

        app._wait_pdf_marks_saved(page, self.work_id)
        # This mark ends in the middle of the letters. Its line still runs below them.
        page.evaluate("""() => {
            const viewer = prksGetFocusedTabContext().getResource('pdf').viewer;
            const { raw } = viewer.getAnnotations().find((a) => a.comment === 'Second thought');
            const { origin, size } = raw.segmentRects[0];
            const half = { origin: { x: origin.x + 1, y: origin.y }, size: { width: size.width, height: size.height / 2 } };
            return viewer.createAnnotation(0, { id: crypto.randomUUID(), type: 9, rect: half, segmentRects: [half], color: '#ffcd45', contents: 'Half a row' });
        }""")
        self._cards("First thought", "Second thought", "Half a row")
        self.assertEqual(page.evaluate(_STRUCK), 0)
        self.collector.assert_clean()

    def test_a_comment_and_its_text_open_each_other_and_the_keyboard_edits(self):
        page = self.page
        self._comments()
        self._mark(0, "1")
        self._write("First thought")
        app._wait_pdf_marks_saved(page, self.work_id)
        self._mark(1, "4")
        self._write("Second thought")
        self._cards("First thought", "Second thought")

        # The notes are hidden, so Find looks in the pages.
        page.get_by_role("button", name="Second thought").focus()
        page.keyboard.press("ControlOrMeta+f")
        page.locator(".prks-pdf-search input").first.wait_for()
        self.assertEqual(page.locator("[data-notes-find]").count(), 0)
        page.keyboard.press("Escape")

        page.get_by_role("button", name="Second thought").focus()
        page.keyboard.press("Enter")
        self._box().wait_for()
        first, box = page.evaluate(_PLACES)
        line = page.locator('[data-prks-role="pdf-annotation-anchor"]').bounding_box()
        self.assertAlmostEqual(box["top"], line["y"] - _LIFT, delta=2, msg="the comment in focus stands beside its text")
        self.assertLessEqual(first["bottom"], box["top"])
        self._write("Second thought, longer")
        self._cards("First thought", "Second thought, longer")
        page.wait_for_function("() => document.activeElement?.textContent.includes('Second thought, longer')")

        # From one comment to the other, the box goes along.
        page.locator(".work-comment").nth(1).click()
        self._box().wait_for()
        page.locator(".work-comment").first.click()
        page.wait_for_function(
            "() => document.querySelector('.work-comments textarea')?.value === 'First thought'")
        # A comment that is not saved asks before it goes.
        self._box().get_by_role("textbox").fill("Not saved yet")
        page.locator(".work-comment").first.click()
        asks = page.get_by_role("alertdialog")
        asks.get_by_role("button", name="Keep editing").click()
        asks.wait_for(state="detached")
        self.assertEqual(self._box().get_by_role("textbox").input_value(), "Not saved yet")
        page.locator(".work-comment").first.click()
        asks.get_by_role("button", name="Discard changes").click()
        page.wait_for_function(
            "() => document.querySelector('.work-comments textarea')?.value === 'Second thought, longer'")
        page.keyboard.press("Escape")

        # A press on the text opens its comment.
        mark = page.locator(".prks-pdf-page").first.bounding_box()
        band = app._pdf_text_band_fractions(0, 0)
        page.mouse.click(mark["x"] + mark["width"] * (band["fx0"] + 0.02), mark["y"] + mark["height"] * band["fy"])
        page.wait_for_function(
            "() => document.querySelector('.work-comments textarea')?.value === 'First thought'")

    def test_a_line_runs_between_the_rows_of_the_page_beside_its_own(self):
        page = self.page
        page.set_viewport_size({"width": 2300, "height": 1000})
        self._comments()
        page.evaluate("() => prksGetFocusedTabContext().getResource('pdf').viewer.setSpread('two')")
        page.wait_for_function("""() => {
            const [one, two] = [...document.querySelectorAll('.prks-pdf-page')].map((el) => el.getBoundingClientRect());
            return !!two && two.left > one.right - 1 && Math.abs(two.top - one.top) < 1;
        }""")
        # The mark ends at the height of the middle of the letters, right of the text of its own page.
        band = app._pdf_text_band_fractions(0, 0)
        page.evaluate("""async (middle) => {
            const viewer = prksGetFocusedTabContext().getResource('pdf').viewer;
            const page = document.querySelector('.prks-pdf-page').getBoundingClientRect();
            const height = 612 * page.height / page.width;
            const mark = { origin: { x: 480, y: height * middle - 12 }, size: { width: 60, height: 12 } };
            await viewer.createAnnotation(0, { id: crypto.randomUUID(), type: 9, rect: mark, segmentRects: [mark], color: '#ffcd45', contents: 'Left page' });
        }""", band["fy"])
        self._cards("Left page")
        page.wait_for_function("() => (%s)() === 0" % _STRUCK)

    def test_many_comments_of_one_place_can_all_be_read(self):
        page = self.page
        self._comments()
        page.evaluate("""() => {
            const box = (y) => ({ origin: { x: 60, y }, size: { width: 80, height: 5 } });
            const viewer = prksGetFocusedTabContext().getResource('pdf').viewer;
            return Promise.all(Array.from({ length: 14 }, (_, at) => viewer.createAnnotation(0, {
                id: crypto.randomUUID(), type: 9, rect: box(60 + at * 8), segmentRects: [box(60 + at * 8)], color: '#E44234', contents: 'Comment ' + (at + 1) })));
        }""")
        self._cards(*["Comment %d" % (at + 1) for at in range(14)])
        below = """() => document.querySelector('.work-comments__list > li:last-child').getBoundingClientRect().bottom
            - document.querySelector('.work-comments').getBoundingClientRect().bottom"""
        hidden = page.evaluate(below)
        self.assertGreater(hidden, 50)
        at = page.locator(".prks-pdf-page").first.bounding_box()["y"]
        page.locator(".work-comments").hover(position={"x": 40, "y": 300})
        page.mouse.wheel(0, hidden)
        page.wait_for_function("() => (%s)() <= 1" % below)
        self.assertAlmostEqual(page.locator(".prks-pdf-page").first.bounding_box()["y"], at, delta=1)
        page.mouse.wheel(0, 60)
        page.wait_for_function("(y) => document.querySelector('.prks-pdf-page').getBoundingClientRect().top < y - 30", arg=at)

        # With the last one open, the cards above it move out of the column. The keyboard still reaches them.
        page.evaluate("() => prksGetFocusedTabContext().getResource('pdf').viewer.scrollBy(0, -2000)")
        page.locator(".work-comment").last.click()
        box = page.locator(".work-comments textarea")
        box.fill("A draft")
        inside = """(selector) => {
            const column = document.querySelector('.work-comments').getBoundingClientRect();
            const found = selector ? document.querySelector(selector) : document.activeElement;
            const { top, bottom } = found.getBoundingClientRect();
            return top >= column.top - 1 && bottom <= column.bottom + 1;
        }"""
        first = page.locator(".work-comment").first
        self.assertFalse(page.evaluate(inside, ".work-comment"))
        page.locator(".work-comments li").nth(12).locator("button").focus()
        for _ in range(12):
            page.keyboard.press("Shift+Tab")
        self.assertTrue(first.evaluate("card => card === document.activeElement"))
        self.assertTrue(page.evaluate(inside, None))
        box.focus()
        self.assertTrue(page.evaluate(inside, ".work-comments textarea"))
        self.assertEqual(box.input_value(), "A draft")

    def test_a_comment_that_prks_cannot_edit_is_shown(self):
        page = self.page
        self._comments()
        page.evaluate("""() => {
            const box = (x, y, width, height) => ({ origin: { x, y }, size: { width, height } });
            const viewer = prksGetFocusedTabContext().getResource('pdf').viewer;
            return Promise.all([
                viewer.createAnnotation(0, { id: crypto.randomUUID(), type: 5, rect: box(60, 60, 80, 40), color: '#E44234', contents: 'On a square' }),
                viewer.createAnnotation(0, { id: crypto.randomUUID(), type: 11, rect: box(60, 160, 80, 12), segmentRects: [box(60, 160, 80, 12)], color: '#E44234', contents: 'On a squiggle' }),
            ]);
        }""")
        self._cards("On a square", "On a squiggle")
        page.locator(".work-comment").nth(1).click()
        page.locator('.work-comment[aria-current="true"]').wait_for()
        self.assertEqual(self._box().count(), 0)

    def test_notes_and_a_comment_being_written_survive_the_switch(self):
        page = self.page
        page.locator(".work-notes-pane .cm-editor").click()
        page.keyboard.press("Control+End")
        page.keyboard.type(" Not lost.")
        self._comments()
        self.assertEqual(page.locator(".work-notes-pane .cm-editor").count(), 1)
        self.assertFalse(page.locator(".work-notes-pane .cm-editor").is_visible())
        # A comment needs no connection.
        self._select(0)
        wait_for_async(
            page, "async (path) => !!(await (await caches.open(await prksBrowserScope.dbName('pdf'))).match(path))",
            arg=self.server.ids["pdf_path"], message="the PDF was never cached")
        self.context.set_offline(True)
        page.keyboard.press("1")
        self._box().get_by_role("textbox").fill("Half a comment")

        page.get_by_role("button", name="Notes", exact=True).click()
        self.assertIn("Not lost.", page.locator(".work-notes-pane .cm-content").inner_text())
        over = page.locator('.work-pdf-pane [data-prks-role="pdf-annotation-popup-text"]')
        over.wait_for()
        self.assertEqual(over.input_value(), "Half a comment")
        self._comments()
        self.assertEqual(self._box().get_by_role("textbox").input_value(), "Half a comment")

        self._box().get_by_role("textbox").focus()
        self._write("A whole comment")
        self.context.set_offline(False)
        # The choice stays on the device.
        app._wait_pdf_annotation_ops_drained(page, self.work_id)
        page.reload(wait_until="domcontentloaded")
        self._ready()
        self._cards("A whole comment")

    def test_a_link_to_a_place_in_the_note_shows_the_notes_and_keeps_the_choice(self):
        page = self.page
        lines = "\n\n".join(f"Line {number}" for number in range(80))
        page.locator(".work-notes-pane .cm-editor").evaluate(
            "(box, text) => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.setValue(text)", f"{lines}\n\nSee [[{WORK_B_TITLE}|the reply]].\n\n{lines}")
        page.evaluate("() => prksFlushPendingWorkResearchNotes(prksGetFocusedTabContext())")
        wait_for_async(
            page, "async () => (await prksDurableOperationsOrNone()).every((op) => op.status === 'acknowledged')",
            message="the note was never saved")
        self._comments()
        page.locator(".work-comments").wait_for()

        page.evaluate("(id) => { prksNavigate('#/works/' + id); }", self.server.ids["work_b"])
        page.locator("#right-panel [data-prks-note-mentions] a", has_text=WORK_A_TITLE).click()
        hit = page.locator(".cm-editor .notes-find-hit").first
        hit.wait_for(state="visible")
        page.wait_for_function("""() => {
            const box = document.querySelector('.notes-find-hit').getBoundingClientRect();
            const view = document.querySelector('.work-notes-pane .cm-editor').getBoundingClientRect();
            return box.top >= view.top && box.bottom <= view.bottom && document.activeElement.closest('.cm-editor');
        }""")
        self._ready()
        self.assertTrue(hit.is_visible())
        self.assertEqual(page.evaluate("() => localStorage.getItem('prks.ui.workNotesView')"), "comments")
        self._comments()
        page.locator(".work-comments").wait_for()

    def test_the_note_stays_in_place_while_the_pdf_opens(self):
        page = self.page
        page.add_init_script("""
            window.noteTops = [];
            const watch = () => {
                const editor = document.querySelector('.work-notes-editor-wrap .cm-editor');
                const top = editor && Math.round(editor.getBoundingClientRect().top);
                if (top && top !== window.noteTops.at(-1)) window.noteTops.push(top);
                requestAnimationFrame(watch);
            };
            watch();
        """)
        page.reload()
        self._ready()
        page.wait_for_function("() => !document.querySelector('.work-notes-pane-header button:disabled')")
        self.assertEqual(len(page.evaluate("() => window.noteTops")), 1, page.evaluate("() => window.noteTops"))

    def test_a_narrow_window_keeps_the_present_way(self):
        page = self.page
        self._comments()
        self._mark(0, "1")
        self._write("First thought")
        self._cards("First thought")
        for width, height in ((820, 1180), (390, 844)):
            with self.subTest(width=width):
                page.set_viewport_size({"width": width, "height": height})
                page.wait_for_function("() => !document.querySelector('.work-workspace--side')")
                page.locator(".work-comments").wait_for(state="detached")
                self.assertEqual(page.get_by_role("button", name="Comments", exact=True).count(), 0)
                self.assertEqual(page.evaluate("() => document.querySelector('.prks-pdf-comment-lines').childElementCount"), 0)
        page.set_viewport_size({"width": 1440, "height": 900})
        self._cards("First thought")
