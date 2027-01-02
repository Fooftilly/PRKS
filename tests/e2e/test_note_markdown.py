"""Tasks, footnotes, formulas and marked words in the preview of Research Notes (#2380, #2381)."""
import os
import sys
import unittest
from itertools import product
from pathlib import Path

import psycopg

from tests.e2e.fixtures import seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for
from tests.narrowing import require

MAC = sys.platform == "darwin"
LEVEL_KEYS = "Control+Meta+" if MAC else "Alt+Shift+"
REPO = Path(__file__).resolve().parents[2]
TASKS = "- [x] Read chapter 2\n- [ ] Check page 214\n    - [ ] Ask the library\n\nEnd"
# The contrast of a text with the first background behind it that is not transparent.
CONTRAST = """el => {
    const ink = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const light = colours => {
        ink.clearRect(0, 0, 1, 1);
        for (const colour of colours) { ink.fillStyle = colour; ink.fillRect(0, 0, 1, 1); }
        const [r, g, b] = [...ink.getImageData(0, 0, 1, 1).data].map(v => v / 255)
            .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const behind = [];
    for (let at = el; at; at = at.parentElement) behind.unshift(getComputedStyle(at).backgroundColor);
    const [low, high] = [light(behind), light([...behind, getComputedStyle(el).color])].sort((a, b) => a - b);
    return (high + 0.05) / (low + 0.05);
}"""
FORMS = (
    "A claim[^1] costs $5 and $10, but $\\Box(P \\to Q)$ is a ==key word==.\n\n"
    "$$\\sum_{i=1}^{n} i$$\n\nA broken $\\frac{1$ one.[^1]\n\n[^1]: The note of the claim.\n"
)
VALUE = "() => prksGetFocusedTabContext().getResource('workNotes').editor.value()"
PREVIEW = ".editor-preview-active"


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class NoteMarkdownTests(unittest.TestCase):
    def start(self, note, service_workers="block"):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        self.write_server_note(server, note)
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers=service_workers)
        self.addCleanup(context.close)
        if service_workers == "allow":
            page.wait_for_function("() => !!navigator.serviceWorker.controller")
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        self.requests = []
        page.on("request", lambda request: self.requests.append(request.url))
        self.open_work(page, server)
        return server, page

    def open_work(self, page, server):
        page.evaluate("h => { prksNavigate(h); }", "#/works/" + server.ids["work_a"])
        page.wait_for_selector(".cm-editor")

    def write_server_note(self, server, text):
        from backend.domain.works import notes

        library_for(server).command(
            lambda scope: notes.set_note(scope, server.ids["work_a"], notes.RESEARCH, text))

    def server_note(self, server):
        from backend.domain.works import work_commands

        return require(library_for(server).run(work_commands.detail, server.ids["work_a"]))["text_content"]

    def preview(self, page):
        page.locator(".editor-toolbar button.preview").click()
        return page.locator(PREVIEW)

    def box(self, page, name):
        return page.locator(PREVIEW).get_by_role("checkbox", name=name, exact=True)

    def test_a_click_or_a_key_changes_one_task_and_the_note_is_saved(self):
        server, page = self.start(TASKS)
        preview = self.preview(page)
        self.assertTrue(self.box(page, "Read chapter 2").is_checked())
        self.assertFalse(self.box(page, "Check page 214").is_checked())
        self.assertEqual(preview.locator(".note-tasks .note-tasks input").count(), 1)

        self.box(page, "Check page 214").click()
        done = TASKS.replace("[ ] Check", "[x] Check")
        self.assertEqual(page.evaluate(VALUE), done)
        self.assertTrue(self.box(page, "Check page 214").is_checked())

        page.keyboard.press("Tab")
        self.assertTrue(self.box(page, "Ask the library").evaluate("el => el === document.activeElement"))
        page.keyboard.press("Space")
        both = done.replace("[ ] Ask", "[x] Ask")
        self.assertEqual(page.evaluate(VALUE), both)
        self.assertTrue(self.box(page, "Ask the library").evaluate("el => el === document.activeElement"))

        page.locator(".editor-toolbar button.preview").click()
        page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.focus()")
        page.keyboard.press("Meta+Z" if MAC else "Control+Z")
        self.assertEqual(page.evaluate(VALUE), done)
        page.evaluate("() => prksFlushPendingWorkResearchNotes(prksGetFocusedTabContext())")
        wait_for_async(
            page, "([id, text]) => fetch('/api/works/' + id).then(r => r.json()).then(w => w.text_content === text)",
            arg=[server.ids["work_a"], done], timeout=20000, message="the note was not saved")
        self.assertEqual(self.server_note(server), done)

    def test_a_box_finds_its_line_after_the_note_changed(self):
        _server, page = self.start(TASKS)
        self.preview(page)
        page.evaluate("""() => {
            const cm = prksGetFocusedTabContext().getResource('workNotes').editor.codemirror;
            cm.replaceRange('A new line\\n\\n', { line: 0, ch: 0 });
        }""")
        self.box(page, "Check page 214").click()
        self.assertEqual(page.evaluate(VALUE), "A new line\n\n" + TASKS.replace("[ ] Check", "[x] Check"))

    def test_the_editor_continues_a_list_of_tasks_and_the_toolbar_makes_one(self):
        _server, page = self.start("Read")
        page.evaluate("""() => {
            const cm = prksGetFocusedTabContext().getResource('workNotes').editor.codemirror;
            cm.focus();
            cm.setCursor({ line: 0, ch: 4 });
        }""")
        page.locator(".editor-toolbar button.prks-task-list").evaluate("el => el.click()")
        self.assertEqual(page.evaluate(VALUE), "- [ ] Read")
        page.keyboard.press("End")
        page.keyboard.press("Enter")
        page.keyboard.type("Write")
        self.assertEqual(page.evaluate(VALUE), "- [ ] Read\n- [ ] Write")
        page.keyboard.press("Enter")
        page.keyboard.press("Enter")
        self.assertEqual(page.evaluate(VALUE).rstrip("\n"), "- [ ] Read\n- [ ] Write")

    def test_a_list_item_changes_its_level_with_buttons_and_keys(self):
        _server, page = self.start("1. First\n2. Second\n\nText")
        toolbar = page.locator(".editor-toolbar")
        deeper, back = (toolbar.locator("button.prks-" + name) for name in ("indent", "outdent"))
        put = "([line, ch]) => { const cm = prksGetFocusedTabContext().getResource('workNotes').editor.codemirror; cm.focus(); cm.setCursor({ line, ch }); }"
        page.evaluate(put, [3, 1])
        self.assertTrue(deeper.is_disabled() and back.is_disabled())
        page.evaluate(put, [1, 9])
        self.assertTrue(deeper.is_enabled() and back.is_disabled())
        self.assertIn("⌃⌘→" if MAC else "Alt+Shift+→", deeper.get_attribute("title"))

        deeper.evaluate("el => el.click()")
        nested = "1. First\n   1. Second\n\nText"
        self.assertEqual(page.evaluate(VALUE), nested)
        self.assertTrue(page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.hasFocus()"))
        page.keyboard.press(LEVEL_KEYS + "ArrowLeft")
        self.assertEqual(page.evaluate(VALUE), "1. First\n2. Second\n\nText")
        page.keyboard.press(LEVEL_KEYS + "ArrowRight")
        page.keyboard.press(LEVEL_KEYS + "ArrowRight")
        self.assertEqual(page.evaluate(VALUE), nested)
        self.assertEqual(self.preview(page).locator("ol ol li").inner_text(), "Second")

    def caret(self, page, line, ch):
        page.evaluate("""([line, ch]) => {
            const { codemirror } = prksGetFocusedTabContext().getResource('workNotes').editor;
            codemirror.focus();
            codemirror.setCursor({ line, ch });
        }""", [line, ch])

    def test_live_hides_the_marks_until_the_caret_comes_and_writes_the_same_markdown(self):
        server, page = self.start("# Tides\n\nThe **moon** pulls.\n\n- one\n- two")
        line = page.locator(".cm-line").nth(2)
        bullet = page.locator(".cm-line").nth(4)
        self.assertEqual(page.locator(".cm-line").first.inner_text(), "Tides")
        self.assertEqual(line.inner_text(), "The moon pulls.")
        before = [page.locator(".cm-line").nth(at).bounding_box() for at in range(6)]
        self.caret(page, 2, 3)
        page.keyboard.press("ArrowRight")
        self.assertEqual(line.inner_text(), "The **moon** pulls.")
        self.caret(page, 4, 2)
        self.assertEqual(bullet.inner_text(), "•one")
        page.keyboard.press("ArrowLeft")
        self.assertEqual(bullet.inner_text(), "- one")
        self.assertEqual([page.locator(".cm-line").nth(at).bounding_box() for at in range(6)], before)
        self.caret(page, 2, 10)
        page.keyboard.type("light")
        self.assertEqual(line.inner_text(), "The **moonlight** pulls.")
        page.keyboard.press("End")
        self.assertEqual(line.inner_text(), "The moonlight pulls.")
        page.evaluate("() => prksFlushPendingWorkResearchNotes(prksGetFocusedTabContext())")
        wait_for_async(
            page, "(id) => fetch('/api/works/' + id).then(r => r.json()).then(w => w.text_content.includes('moonlight'))",
            arg=server.ids["work_a"], timeout=20000, message="the note was not saved")
        self.assertEqual(self.server_note(server), "# Tides\n\nThe **moonlight** pulls.\n\n- one\n- two")

    def test_the_words_of_an_item_stay_where_they_are_when_its_mark_is_written(self):
        _server, page = self.start("- one\n  - two\n    more\n      - deep\n- [ ] task\n  - [x] inner\n\n10. ten\n    11. more\n\n12. [x] done\n\nend")
        words = """(line) => {
            const row = document.querySelectorAll('.cm-line')[line];
            const texts = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
            let last;
            while (texts.nextNode()) last = texts.currentNode;
            const range = document.createRange();
            range.selectNodeContents(last);
            const { left, top } = range.getBoundingClientRect();
            return [last.data, Math.round(left), Math.round(top)];
        }"""
        places = ((0, 1), (1, 1), (1, 3), (2, 2), (3, 7), (4, 3), (5, 4), (7, 1), (8, 5), (10, 3), (10, 5))
        for font, (line, ch) in product(("inter", "serif", "mono"), places):
            with self.subTest(font=font, line=line, ch=ch):
                page.locator(".work-notes-pane").evaluate("(pane, font) => { pane.dataset.notesFont = font; }", font)
                self.caret(page, 12, 0)
                before = page.evaluate(words, line)
                self.caret(page, line, ch)
                self.assertEqual(page.evaluate("line => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.getLine(line)", line),
                                 page.locator(".cm-line").nth(line).evaluate("row => row.textContent"))
                self.assertEqual(page.evaluate(words, line), before)

    def test_a_wide_formula_in_live_scrolls_in_its_own_box(self):
        _server, page = self.start("words\n\n$$" + " + ".join(f"a_{{{number}}}" for number in range(80)) + "$$\n\nend")
        formula = page.locator(".note-live .note-math--block")
        formula.locator(".katex-html").wait_for(timeout=15000)
        self.assertTrue(formula.evaluate("box => box.scrollWidth > box.clientWidth"))
        self.assertTrue(page.locator(".note-live .cm-scroller").evaluate("box => box.scrollWidth <= box.clientWidth"))

    def test_a_heading_with_a_line_under_it_moves_nothing_when_its_mark_is_shown(self):
        _server, page = self.start("Title\n=====\n\nSmaller\n---\n\nend")
        tops = "() => [...document.querySelectorAll('.cm-line')].map((row) => Math.round(row.getBoundingClientRect().top))"
        self.caret(page, 6, 0)
        before = page.evaluate(tops)
        for line, mark in ((0, "====="), (1, "====="), (3, "---")):
            with self.subTest(line=line):
                self.caret(page, line, 0)
                self.assertEqual(page.locator(".cm-line").nth(line if line == 1 else line + 1).text_content(), mark)
                self.assertEqual(page.evaluate(tops), before)

    def test_a_picture_from_another_site_shows_when_the_note_that_names_it_is_saved(self):
        _server, page = self.start("words\n\nend")
        asked = []

        def answer(route):
            asked.append(route.request.url)
            if len(asked) == 1:
                route.fulfill(status=404, body="")
            else:
                route.fulfill(content_type="image/svg+xml", body='<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"/>')

        page.route("**/api/remote-images**", answer)
        page.evaluate("""() => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror
            .replaceRange('![kelp](https://kelp.example/a.png)', { line: 1, ch: 0 })""")
        picture = page.locator(".note-live__piece img")
        picture.wait_for(state="attached")
        page.wait_for_function("() => document.querySelector('.note-live__piece img').naturalWidth === 40", timeout=15000)
        self.assertEqual(len(asked), 2)

    def test_a_picture_that_fails_only_after_the_save_shows_too(self):
        _server, page = self.start("words\n\nend")
        asked = []

        def answer(route):
            asked.append(route)
            if len(asked) > 1:
                route.fulfill(content_type="image/svg+xml", body='<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"/>')

        page.route("**/api/remote-images**", answer)
        page.evaluate("""() => {
            window.noteSaved = new Promise((resolve) => prksSync.subscribe((event) => { if (event?.acknowledged) resolve(); }));
            prksGetFocusedTabContext().getResource('workNotes').editor.codemirror
                .replaceRange('![kelp](https://kelp.example/a.png)', { line: 1, ch: 0 });
        }""")
        page.locator(".note-live__piece img").wait_for(state="attached")
        page.evaluate("() => window.noteSaved")
        self.assertEqual(len(asked), 1)
        asked[0].fulfill(status=404, body="")
        page.wait_for_function("() => document.querySelector('.note-live__piece img').naturalWidth === 40", timeout=15000)
        self.assertEqual(len(asked), 2)

    def test_an_older_save_does_not_use_up_the_second_try_of_a_picture(self):
        _server, page = self.start("words\n\nend")
        held = []
        saves = []

        def save(route):
            saves.append(route.request.post_data)
            if len(saves) == 1:
                held.append(route)
            else:
                route.continue_()

        def answer(route):
            if any("kelp.example" in text for text in saves):
                route.fulfill(content_type="image/svg+xml", body='<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"/>')
            else:
                route.fulfill(status=404, body="")

        page.route("**/api/sync/operations", save)
        page.route("**/api/remote-images**", answer)
        write = """(text) => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror
            .replaceRange(text, { line: 1, ch: 0 })"""
        with page.expect_request("**/api/sync/operations"):
            page.evaluate(write, "first ")
        with page.expect_response("**/api/remote-images**"):
            page.evaluate(write, "![kelp](https://kelp.example/a.png)")
        self.assertEqual(len(saves), 1)
        held[0].continue_()
        page.wait_for_function("() => document.querySelector('.note-live__piece img')?.naturalWidth === 40", timeout=15000)

    def test_live_moves_nothing_under_a_pressed_pointer(self):
        _server, page = self.start("The **moon** pulls the sea")
        line = page.locator(".cm-line").first
        bold = page.locator(".cm-line .cm-strong").bounding_box()
        x, y = bold["x"] + bold["width"] - 1, bold["y"] + bold["height"] / 2
        page.mouse.move(x, y)
        page.mouse.down()
        page.locator(".cm-editor.cm-focused").wait_for()
        self.assertEqual(line.inner_text(), "The moon pulls the sea")
        page.mouse.up()
        page.wait_for_function("() => document.querySelector('.cm-line').innerText === 'The **moon** pulls the sea'")
        page.keyboard.type("s")
        self.assertEqual(page.evaluate(VALUE), "The **moons** pulls the sea")

    def test_a_click_on_a_formula_in_live_shows_how_it_is_written(self):
        wide = "$$" + " + ".join(f"x_{{{n}}}" for n in range(60)) + "$$"
        _server, page = self.start(f"first\n\n$$x^2$$\n\nin $a+b$ line\n\n{wide}\n\nend")
        pieces = page.locator(".note-live__piece")
        page.locator(".note-live__piece .katex").nth(2).wait_for()
        self.assertEqual(pieces.count(), 3)
        lines = page.locator(".cm-line")
        for at, line, written in ((0, 2, "$$x^2$$"), (1, 4, "in $a+b$ line"), (2, 6, wide)):
            with self.subTest(line=line):
                lines.first.click()
                page.wait_for_function("() => document.querySelectorAll('.note-live__piece').length === 3")
                pieces.nth(at).click()
                page.wait_for_function("([at, text]) => document.querySelectorAll('.cm-line')[at].innerText === text", arg=[line, written])
                self.assertEqual(page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.getCursor().line"), line)

    def test_live_opens_a_link_ticks_a_task_and_keeps_the_chosen_mode(self):
        server, page = self.start(TASKS)
        link = "[[work:%s|The other file]]" % server.ids["work_b"]
        box = page.locator(".cm-content").get_by_role("checkbox", name="Check page 214", exact=True)
        box.click()
        done = TASKS.replace("[ ] Check", "[x] Check")
        self.assertEqual(page.evaluate(VALUE), done)
        page.evaluate("link => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.replaceRange(link, { line: 4, ch: 3 })", " " + link)
        page.evaluate("() => prksFlushPendingWorkResearchNotes(prksGetFocusedTabContext())")
        wait_for_async(
            page, "([id, text]) => fetch('/api/works/' + id).then(r => r.json()).then(w => w.text_content === text)",
            arg=[server.ids["work_a"], done + " " + link], timeout=20000, message="the note was not saved")
        self.assertEqual(page.locator(".cm-content a").get_attribute("tabindex"), "-1")
        page.locator(".cm-content a").click()
        page.wait_for_url("**/works/" + server.ids["work_b"])

        for mode, seen in (("source", "- [x] Read chapter 2"), ("live", "Read chapter 2")):
            page.locator(".editor-toolbar button." + mode).click()
            page.reload()
            self.open_work(page, server)
            page.wait_for_function("seen => document.querySelector('.cm-line')?.innerText === seen", arg=seen)
        self.preview(page)
        page.reload()
        self.open_work(page, server)
        self.box(page, "Check page 214").wait_for()
        self.assertEqual(self.server_note(server), done + " " + link)

    def test_side_by_side_covers_the_page_beside_it(self):
        _server, page = self.start("one")
        page.locator(".prks-pdf-toolbar").wait_for()
        page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.toggleSideBySide()")
        outside = page.evaluate("""() => {
            const found = [];
            for (let x = 5; x < innerWidth; x += 20) for (let y = 5; y < innerHeight; y += 20) {
                const at = document.elementFromPoint(x, y);
                if (!at.closest('.note-editor')) found.push([x, y, at.className]);
            }
            return found;
        }""")
        self.assertEqual(outside, [])

    def test_find_shows_a_place_that_live_hides(self):
        _server, page = self.start("See [the survey](https://example.org/kelp) now")
        self.assertEqual(page.locator(".cm-line").first.inner_text(), "See the survey now")
        page.locator("[data-notes-find-open]").click()
        page.get_by_role("searchbox").or_(page.locator(".work-notes-find input")).first.fill("kelp")
        page.locator(".cm-line .notes-find-hit").wait_for()
        self.assertEqual(page.locator(".notes-find-hit").inner_text(), "kelp")

    def test_an_input_method_writes_into_formatted_text(self):
        _server, page = self.start("**one** two")
        self.caret(page, 0, 5)
        keys = page.context.new_cdp_session(page)
        for typed in ("に", "にほ"):
            keys.send("Input.imeSetComposition", {"text": typed, "selectionStart": len(typed), "selectionEnd": len(typed)})
        keys.send("Input.insertText", {"text": "日本"})
        page.wait_for_function(f"() => ({VALUE})() === '**one日本** two'")
        page.keyboard.press("End")
        page.wait_for_function("() => document.querySelector('.cm-line').innerText === 'one日本 two'")

    def test_links_and_quotes_of_the_source_can_be_read_in_both_themes(self):
        _server, page = self.start("See [words](https://example.org)\n\n> A quote")
        page.locator(".editor-toolbar button.source").click()
        for theme in ("light", "dark"):
            page.evaluate("theme => { document.documentElement.dataset.theme = theme; }", theme)
            for part in (".cm-link", ".cm-url", ".cm-quote"):
                with self.subTest(theme=theme, part=part):
                    self.assertGreaterEqual(page.locator(f".cm-line {part}").first.evaluate(CONTRAST), 4.5)

    def test_a_paste_changes_nothing_under_the_preview(self):
        _server, page = self.start("one")
        page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.focus()")
        page.keyboard.press("Meta+P" if MAC else "Control+P")
        page.locator(PREVIEW).wait_for()
        paste = """() => {
            const data = new DataTransfer();
            data.setData('text/html', '<b>bold</b>');
            data.setData('text/plain', 'bold');
            document.querySelector('.cm-content').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        }"""
        page.evaluate(paste)
        self.assertEqual(page.evaluate(VALUE), "one")
        page.keyboard.press("Meta+P" if MAC else "Control+P")
        page.evaluate(paste)
        self.assertIn("**bold**", page.evaluate(VALUE))

    def test_an_input_method_writes_a_word_once_and_undo_takes_it_back(self):
        _server, page = self.start("- one")
        page.evaluate("""() => {
            const { codemirror } = prksGetFocusedTabContext().getResource('workNotes').editor;
            codemirror.focus();
            codemirror.setCursor({ line: 0, ch: 5 });
        }""")
        keys = page.context.new_cdp_session(page)
        for typed in ("に", "にほ", "にほん"):
            keys.send("Input.imeSetComposition", {"text": typed, "selectionStart": len(typed), "selectionEnd": len(typed)})
        keys.send("Input.insertText", {"text": "日本"})
        page.wait_for_function(f"() => ({VALUE})() === '- one日本'")
        page.keyboard.press("Enter")
        self.assertEqual(page.evaluate(VALUE), "- one日本\n- ")
        page.keyboard.press("Control+Z" if not MAC else "Meta+Z")
        page.keyboard.press("Control+Z" if not MAC else "Meta+Z")
        self.assertEqual(page.evaluate(VALUE), "- one")

    def test_typing_changes_nothing_under_the_preview(self):
        _server, page = self.start("one")
        page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.focus()")
        page.keyboard.press("Meta+P" if MAC else "Control+P")
        page.locator(".editor-preview-active").wait_for()
        page.keyboard.type("x")
        page.keyboard.press("Enter")
        page.keyboard.press("Delete")
        self.assertEqual(page.evaluate(VALUE), "one")
        page.keyboard.press("Meta+P" if MAC else "Control+P")
        page.keyboard.type("x")
        page.wait_for_function(f"() => ({VALUE})().length === 4")

    def test_text_from_right_to_left_begins_at_the_right(self):
        from backend.domain.works import work_commands

        server, page = self.start("# مقدمة\n\nفقرة قصيرة.\n\nAn English paragraph.\n\n- كتاب\n\n> اقتباس\n>\n> It is.")
        editor = "() => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.getDirection()"
        self.assertEqual(page.evaluate(editor), "rtl")
        # The space on each side of the text of a block, and the side of its quote line.
        places = self.preview(page).evaluate("""(preview) => [...preview.querySelectorAll(':scope > *, blockquote p')].map((block) => {
            const range = document.createRange();
            const texts = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, (text) =>
                text.data.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP);
            range.selectNodeContents(texts.nextNode());
            const text = range.getBoundingClientRect(), pane = preview.getBoundingClientRect();
            return [block.tagName, text.left - pane.left > pane.right - text.right ? 'right' : 'left'];
        })""")
        self.assertEqual(places, [["H1", "right"], ["P", "right"], ["P", "left"], ["UL", "right"], ["BLOCKQUOTE", "right"],
                                  ["P", "right"], ["P", "left"]])
        page.locator(".editor-toolbar button.preview").click()

        page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.setValue('An English note that names مقدمة once')")
        page.wait_for_function("() => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.getDirection() === 'ltr'")

        library_for(server).run(work_commands.update_metadata, server.ids["work_b"], {
            "title": "Ibn Khaldun, مقدمة, 1377", "author_text": "ابن خلدون", "year": "1377"})
        page.reload(wait_until="domcontentloaded")
        page.evaluate("h => { prksNavigate(h); }", "#/search?q=1377")
        meta = page.locator(".work-card__meta", has_text="1377").first
        meta.wait_for()
        left = """(el) => ['خلدون', '1377'].map((word) => {
            const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
            const range = document.createRange(), at = text.data.indexOf(word);
            range.setStart(text, at);
            range.setEnd(text, at + word.length);
            return range.getBoundingClientRect().left;
        })"""
        name, year = meta.evaluate(left)
        self.assertLess(name, year)

    def test_the_forms_are_shown_and_can_be_read_aloud(self):
        _server, page = self.start(FORMS)
        preview = self.preview(page)
        preview.locator(".katex").nth(1).wait_for()
        self.assertEqual(preview.locator(".katex math").count(), 2)
        self.assertEqual(preview.locator(".katex-display").count(), 1)
        self.assertIn("costs $5 and $10, but", preview.inner_text())
        self.assertEqual(preview.locator("mark").inner_text(), "key word")
        self.assertIn("\\frac{1", preview.locator(".note-math--error").inner_text())
        self.assertGreater(preview.locator(".katex-display .katex-html").bounding_box()["height"], 30)

        there = preview.get_by_role("button", name="Footnote 1", exact=True).first
        there.focus()
        page.keyboard.press("Enter")
        self.assertEqual(page.evaluate("() => document.activeElement.getAttribute('data-prks-footnote-text')"), "1")
        preview.locator(".note-footnote-back").click()
        self.assertTrue(there.evaluate("el => el === document.activeElement"))
        self.assertEqual(preview.locator("[id]").count(), 0)
        again = preview.locator(".note-footnote-ref").nth(1)
        again.click()
        preview.locator(".note-footnote-back").click()
        self.assertTrue(again.evaluate("el => el === document.activeElement"))
        for theme in ("light", "dark"):
            page.emulate_media(color_scheme=theme)
            for part in ("mark", ".note-math--error", ".note-footnote-ref", ".note-footnote-back"):
                self.assertGreaterEqual(preview.locator(part).first.evaluate(CONTRAST), 4.5, (theme, part))

    def test_a_note_without_a_formula_loads_no_formula_program(self):
        _server, page = self.start("It costs $5 and $10.\n\n" + TASKS)
        self.preview(page).locator(".note-task").first.wait_for()
        self.assertEqual([url for url in self.requests if "/katex/" in url], [])

    def test_all_fonts_for_formulas_are_kept_for_offline_use(self):
        _server, page = self.start("$x$", service_workers="allow")
        self.preview(page).locator(".katex").wait_for()
        fonts = sorted(path.name for path in (REPO / "frontend/vendor/katex/fonts").glob("*.woff2"))
        self.assertGreater(len(fonts), 10)
        wait_for_async(
            page, """async (names) => {
                const files = ['katex.min.js', 'katex.min.css', ...names.map((name) => 'fonts/' + name)];
                return (await Promise.all(files.map((file) => caches.match('/vendor/katex/' + file)))).every(Boolean);
            }""", arg=fonts, timeout=20000, message="a file for formulas is not in the cache")

    def test_the_same_note_in_two_panes_keeps_its_own_footnotes(self):
        server, page = self.start(FORMS)
        page.evaluate("h => { prksNavigate(h, { target: 'tile' }); }", "#/works/" + server.ids["work_a"])
        page.wait_for_function("() => document.querySelectorAll('.editor-toolbar button.preview').length === 2")
        previews = page.locator(PREVIEW)
        for button in page.locator(".editor-toolbar button.preview").all():
            button.evaluate("el => el.click()")
        for at in (1, 0):
            pane = previews.nth(at)
            pane.locator(".katex").nth(1).wait_for(state="attached")
            pane.locator(".note-footnote-ref").first.evaluate("el => el.click()")
            self.assertTrue(pane.evaluate("el => el.contains(document.activeElement)"))
            self.assertEqual(page.evaluate("() => document.activeElement.className"), "")
            pane.locator(".note-footnote-back").evaluate("el => el.click()")
            self.assertTrue(pane.locator(".note-footnote-ref").first.evaluate("el => el === document.activeElement"))

    def test_paper_shows_boxes_and_formulas(self):
        _server, page = self.start("Nothing yet")
        page.evaluate("text => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.setValue(text)", FORMS + "\n" + TASKS)
        page.wait_for_function("() => !!window.katex")
        page.evaluate("() => window.dispatchEvent(new Event('beforeprint'))")
        paper = page.locator(".work-print")
        self.assertEqual(paper.locator("input[type=checkbox]").count(), 3)
        self.assertEqual(paper.locator(".katex").count(), 2)
        page.evaluate("() => window.dispatchEvent(new Event('afterprint'))")

    def test_a_reader_sees_the_boxes_and_cannot_change_them(self):
        server, page = self.start(TASKS)
        library = require(server.library)
        with psycopg.connect(library.fixture_conninfo, autocommit=True) as conn:
            conn.execute("UPDATE prks.library_memberships SET role = 'reader' WHERE library_id = %s", (library.library_id,))
        page.reload(wait_until="domcontentloaded")
        page.locator(PREVIEW + " .note-task").first.wait_for()
        boxes = page.locator(PREVIEW + " input[type=checkbox]")
        self.assertEqual(boxes.evaluate_all("all => all.map((el) => el.disabled)"), [True, True, True])
        for mode in ("live", "source", "preview"):
            self.assertFalse(page.locator(f".editor-toolbar .{mode}").is_visible(), mode)


if __name__ == "__main__":
    unittest.main()
