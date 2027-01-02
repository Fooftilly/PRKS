"""E-books (#2374) and texts (#2375): a file is added, read, marked and cited, and nothing in it runs or leaves PRKS."""
from __future__ import annotations

import os
import re
import unittest

from tests import epub_files
from tests.e2e.fixtures import seed_playlists_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async

SELECT = """(words) => {
  const root = document.querySelector('[data-book-text]').shadowRoot
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const at = node.data.indexOf(words)
    if (at >= 0) return void document.getSelection().setBaseAndExtent(node, at, node, at + words.length)
  }
  throw new Error('the book does not show ' + words)
}"""
PAINTED = """(name) => [...CSS.highlights.entries()].filter(([key]) => key.includes(name)).flatMap(([, ranges]) => [...ranges].map(String))"""

NOTES_HOLD = "words => prksGetFocusedTabContext().getResource('workNotes')?.editor.codemirror.getValue().includes(words)"


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class _Reader(unittest.TestCase):
    def open(self, service_workers: str = "block"):
        server = AppServer(seed_fn=seed_playlists_library)
        self.addCleanup(server.stop_later)
        server.start()
        self.page, context, self.collector = open_app_page(_BROWSER, server.origin, service_workers)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(self.collector.pageerrors, []))
        self.foreign: list[str] = []
        self.page.on("request", lambda one: None if one.url.startswith((server.origin, "blob:", "data:")) else self.foreign.append(one.url))
        self.text = self.page.locator("[data-book-text]")
        self.now = self.page.locator("[data-book-now]")
        return self.page

    def choose(self, name: str, data: bytes) -> None:
        page = self.page
        page.locator("#prks-ribbon-new-file").click()
        with page.expect_file_chooser() as chooser:
            page.locator("#work-modal").get_by_role("button", name="choose").click()
        chooser.value.set_files({"name": name, "mimeType": "", "buffer": data})
        page.locator("#upload-selected-file", has_text=name).wait_for()

    def add(self, data: bytes, title: str, name: str = "letters.epub") -> str:
        from playwright.sync_api import expect

        self.choose(name, data)
        expect(self.page.locator("#work-title")).to_have_value(title)
        self.page.locator("#save-work-btn").click()
        self.text.wait_for()
        wait_for_async(self.page, "async () => !(await prksSync.store.listOperations()).length")
        return self.page.evaluate("() => String(prksFocusedEntity('work').id)")

    def mark_words(self, words: str) -> None:
        self.page.wait_for_function("words => document.querySelector('[data-book-text]').shadowRoot.textContent.includes(words)", arg=words)
        self.page.evaluate(SELECT, words)
        self.page.locator("[data-book-selection]").wait_for()


class BookTests(_Reader):
    def test_a_book_is_added_with_its_details_and_read_with_the_keyboard(self):
        from playwright.sync_api import expect

        page = self.open()
        self.choose("letters.epub", epub_files.book(sections={
            "one": epub_files.FIRST, "two": epub_files.SECOND, "three": epub_files.HOSTILE}))
        expect(page.locator("#work-title")).to_have_value("The Marmalade Letters")
        expect(page.locator("#work-modal")).to_contain_text("Mira Kos")
        expect(page.locator("#work-year")).to_have_value("2019")
        self.assertEqual(page.locator("#work-doc-type").input_value(), "book")
        self.assertEqual(page.locator("#work-isbn").input_value(), "9780306406157")
        self.assertEqual(page.locator("#work-publisher").input_value(), "Harbour Press")
        page.locator("#save-work-btn").click()

        expect(self.text.get_by_role("heading", name="The Harbour")).to_be_visible()
        expect(self.now).to_contain_text("The Harbour")
        self.assertTrue(page.evaluate(
            "() => { const one = document.querySelector('[data-book-text]').shadowRoot.querySelector('img'); return one.complete && one.naturalWidth === 400 }"))

        self.text.get_by_role("link", name="1", exact=True).click()
        expect(self.text.get_by_text("The letter is lost.")).to_be_in_viewport()
        page.locator("[data-book-back]").click()
        expect(self.text.get_by_role("heading", name="The Harbour")).to_be_in_viewport()

        self.text.get_by_role("document").focus()
        page.keyboard.press("End")
        expect(self.text.get_by_role("heading", name="Hostile")).to_be_visible()
        expect(self.text.get_by_text("Plain words.")).to_be_visible()
        self.text.get_by_text("Plain words.").click()
        self.text.get_by_text("Click", exact=True).click()
        self.assertIsNone(page.evaluate("() => window.hurt ?? null"))
        self.assertEqual(self.text.locator("script, iframe, form, input, object").count(), 0)

        page.locator("[data-book-contents]").click()
        page.locator("[data-book-entry]", has_text="The Mountain").click()
        expect(self.text.get_by_role("heading", name="The Mountain")).to_be_visible()
        self.text.get_by_role("link", name="page 8").click()
        expect(self.now).to_contain_text("page 8")
        # A picture that arrives late makes the browser move the text, and its scroll event comes before the sizes are seen.
        self.text.get_by_role("heading", name="The Harbour").evaluate("""async heading => {
            heading.after(Object.assign(document.createElement('div'), { style: 'height: 900px' }))
            heading.getRootNode().querySelector('.scroller').scrollTop
            await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done))))
        }""")
        expect(self.now).to_contain_text("page 8", timeout=1000)
        page.locator("[data-book-contents]").click()
        page.get_by_label("Printed page").fill("7")
        page.keyboard.press("Enter")
        expect(self.now).to_contain_text("page 7")

        page.keyboard.press("Control+f")
        page.keyboard.type("mountain, paragraph 12")
        page.keyboard.press("Enter")
        page.locator("[data-book-hit]").click()
        expect(self.text.get_by_text("Mountain, paragraph 12.")).to_be_in_viewport()
        self.assertEqual(page.evaluate(PAINTED, "chosen"), ["Mountain, paragraph 12"])

        page.locator("[data-book-look]").click()
        for _ in range(3):
            page.get_by_role("button", name="Larger letters").click()
        page.get_by_role("radio", name="Pages").check()
        page.keyboard.press("Escape")
        expect(self.text.get_by_text("Mountain, paragraph 12.")).to_be_in_viewport()
        for size in ({"width": 390, "height": 844}, {"width": 1400, "height": 900}):
            page.set_viewport_size(size)
            expect(self.text.get_by_text("Mountain, paragraph 12.")).to_be_in_viewport()
        self.assertTrue(page.evaluate("() => document.documentElement.scrollWidth <= innerWidth"))
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        page.reload()
        expect(self.text.get_by_text("Mountain, paragraph 12.")).to_be_in_viewport()
        # A picture before the words that were asked for arrives late, and moves them to another page.
        page.locator("[data-book-search]").click()
        page.get_by_role("searchbox").fill("mountain, paragraph 12")
        page.locator("[data-book-hit]").click()
        self.text.get_by_role("heading", name="The Mountain").evaluate("""async heading => {
            const canvas = Object.assign(document.createElement('canvas'), { width: 400, height: 2000 })
            const image = document.createElement('img')
            heading.after(image)
            image.src = URL.createObjectURL(await new Promise(done => canvas.toBlob(done)))
            await new Promise((done, lost) => { image.onload = done; image.onerror = lost })
            await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
        }""")
        expect(self.text.get_by_text("Mountain, paragraph 12.")).to_be_in_viewport(timeout=1000)
        self.assertEqual(self.foreign, [])

    def test_the_words_that_were_opened_stay_in_view_through_every_size_of_the_window(self):
        from playwright.sync_api import expect

        page = self.open()
        self.add(epub_files.book(), "The Marmalade Letters")
        page.locator("[data-book-look]").click()
        page.get_by_role("radio", name="Pages").check()
        page.keyboard.press("Escape")
        for number in (4, 9, 14, 19):
            page.locator("[data-book-search]").click()
            words = f"Mountain, paragraph {number}."
            page.get_by_role("searchbox").fill(words)
            page.locator("[data-book-hit]", has_text=words).click()
            for width in (1100, 900, 390, 1400):
                page.set_viewport_size({"width": width, "height": 900})
                # The event of a move comes one frame later.
                page.evaluate("() => new Promise(done => { let left = 4; const next = () => (left -= 1) ? requestAnimationFrame(next) : done(); next() })")
                with self.subTest(number=number, width=width):
                    expect(self.text.get_by_text(words)).to_be_in_viewport(timeout=3000)

    def test_the_end_of_a_section_is_its_last_screen_and_the_styles_know_the_body(self):
        from playwright.sync_api import expect

        page = self.open()
        last = epub_files.page("The Mountain", f'{epub_files.SECOND}<p class="alternate">Another edition.</p><section class="notes" epub:type="endnotes"><ol><li epub:type="endnote">A far note.</li></ol></section><p class="sized"><img src="../images/map.jpg" alt="" width="24" height="16"/><img src="../images/map.jpg" alt="" height="16"/><img class="wide" src="../images/map.jpg" alt="" width="24"/></p><p>The very end.</p>\n\n  ')
        self.add(epub_files.book(files={
            "OEBPS/text/two.xhtml": last.replace("<body>", '<body class="edition book" style="padding: 3em !important">'),
            "OEBPS/style/book.css": (
                ".wide { width: 4em } aside, .notes { display: none !important } .notes li { visibility: hidden }"
                "body { margin: 9em; font-size: 40px } body.edition { margin: 7em !important; font-size: 30px !important }"
                " .edition .alternate { display: none !important } .edition.book .alternate { display: block }"
                " body.edition > p { font-style: italic }"),
        }), "The Marmalade Letters")
        end = self.text.get_by_text("The very end.")
        self.text.get_by_role("document").focus()
        page.keyboard.press("End")
        expect(end).to_be_in_viewport()
        expect(end).to_have_css("font-style", "italic")
        expect(self.text.get_by_text("Another edition.")).to_be_hidden()
        expect(self.text.get_by_text("A far note.")).to_be_visible()
        expect(self.text.get_by_text("A far note.")).to_have_css("display", "list-item")
        self.assertEqual(self.text.locator(".sized").evaluate("""one => {
            const letter = parseFloat(getComputedStyle(one).fontSize)
            const [width, height, styled] = [...one.querySelectorAll('img')].map(image => image.getBoundingClientRect())
            return [width.width / letter, height.height / letter, styled.width / letter].map(size => Math.round(size * 10) / 10)
        }"""), [1.5, 1, 4])
        # Only what the styles show is found.
        page.locator("[data-book-search]").click()
        field = page.get_by_role("searchbox")
        field.fill("very end")
        expect(page.locator("[data-book-hit]")).to_have_count(1)
        field.fill("another edition")
        expect(page.locator("[data-book-hit]")).to_have_count(0)
        expect(page.locator("[data-book-hits]")).to_have_text("No results found")
        page.keyboard.press("Escape")
        body = self.text.locator("body")
        self.assertEqual(body.evaluate("one => [getComputedStyle(one).margin, getComputedStyle(one).padding, one.offsetWidth === one.parentElement.offsetWidth]"),
                         ["0px", "0px", True])
        self.assertEqual(body.evaluate("one => getComputedStyle(one).fontSize === getComputedStyle(one.parentElement).fontSize"), True)

        page.locator("[data-book-look]").click()
        page.get_by_role("radio", name="Pages").check()
        page.keyboard.press("Escape")
        expect(end).to_be_in_viewport()
        self.text.get_by_role("document").focus()
        page.keyboard.press("Home")
        expect(self.text.get_by_role("heading", name="The Harbour")).to_be_in_viewport()
        self.text.get_by_role("link", name="1", exact=True).press("Enter")
        expect(self.text.get_by_text("The letter is lost.")).to_be_in_viewport()
        page.keyboard.press("End")
        expect(end).to_be_in_viewport()

    def test_search_finds_a_book_by_the_words_that_it_shows(self):
        from playwright.sync_api import expect

        page = self.open()
        work = self.add(epub_files.book(sections={
            "one": epub_files.FIRST,
            "two": '<h1>Gulls</h1><p>The white <span hidden="hidden">alternate </span><span style="display: none">omitted </span>gull sleeps.</p>'}),
            "The Marmalade Letters")
        wait_for_async(page, "async () => (await (await fetch('/api/search?any=1&q=gull')).json()).length === 1")
        for word in ("alternate", "omitted"):
            self.assertEqual(page.evaluate("async word => (await (await fetch('/api/search?any=1&q=' + word)).json()).length", word), 0)
        page.evaluate("() => { location.hash = '#/search?any=1&q=' + encodeURIComponent('\"white gull\"') }")
        page.locator(f".prks-tile--main [data-prks-search-results] [data-work-id='{work}'] a.work-card__link").click()
        expect(self.text.get_by_text("gull sleeps.")).to_be_in_viewport()
        expect(page.locator("[data-book-hit]")).to_have_count(1)

    def test_words_are_marked_commented_and_cited(self):
        from playwright.sync_api import expect

        page = self.open()
        work = self.add(epub_files.book(), "The Marmalade Letters")
        self.mark_words("wrote a letter")
        page.locator("[data-book-selection]").get_by_role("button", name="Evidence").click()
        page.wait_for_function(f"() => ({PAINTED})('color').join() === 'wrote a letter'")
        page.evaluate("() => document.getSelection().removeAllRanges()")
        self.text.get_by_text("The lighthouse keeper").evaluate("one => one.scrollIntoView()")
        box = page.evaluate("""() => { const [range] = [...CSS.highlights.entries()].find(([key]) => key.includes('color'))[1]
          const { x, y, width, height } = range.getBoundingClientRect(); return [x + width / 2, y + height / 2] }""")
        page.mouse.click(*box)
        popup = page.get_by_role("dialog", name="Comment")
        popup.get_by_role("textbox").fill("Which letter?")
        popup.get_by_role("button", name="Save comment").click()
        expect(popup).to_have_count(0)

        self.mark_words("paragraph 3. The harbour of the town was quiet")
        page.locator("[data-book-selection]").get_by_role("button", name="Passage").click()
        page.get_by_role("button", name="Insert in notes").click()
        page.wait_for_function(NOTES_HOLD, arg="Kos 2019, p. 7")
        passages = page.locator("[data-prks-work-passages]")
        expect(passages).to_contain_text("paragraph 3. The harbour of the town was quiet")
        expect(passages.get_by_role("button", name=re.compile("Page 7$"))).to_be_visible()
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")

        page.reload()
        self.text.wait_for()
        page.locator("[data-book-highlights]").click()
        drawer = page.locator("[data-prks-role='pdf-annotation-drawer']")
        expect(drawer).to_contain_text("wrote a letter")
        expect(drawer).to_contain_text("Which letter?")
        expect(drawer).to_contain_text("The Harbour")
        page.locator("[data-book-contents]").click()
        page.locator("[data-book-entry]", has_text="The Mountain").click()
        expect(self.text.get_by_role("heading", name="The Mountain")).to_be_visible()
        passages.get_by_role("button", name=re.compile("Page 7$")).click()
        expect(self.text.get_by_text("Harbour, paragraph 3.")).to_be_in_viewport()
        self.assertEqual(page.evaluate(PAINTED, "chosen"), ["paragraph 3. The harbour of the town was quiet"])

        # A pane beside it shows a highlight in the book that is open, and opens no second one.
        mark = page.evaluate("() => prksGetFocusedTabContext().getResource('book').highlights()[0].id")
        page.locator("[data-book-contents]").click()
        page.locator("[data-book-entry]", has_text="The Mountain").click()
        page.set_viewport_size({"width": 1900, "height": 1000})
        page.evaluate("""async (id) => { const works = await (await prksRequest('/api/works')).json();
          prksNavigate('#/works/' + works.find((one) => one.id !== id).id, { target: 'tile' }) }""", work)
        page.locator(".prks-tile").nth(1).wait_for()
        page.evaluate("""([id, workId]) => { const { mainTabId, secondaryTree } = prksWorkspaceSnapshot();
          const beside = [mainTabId, secondaryTree.tabId].map(prksGetTabContext).find((one) => !one.getResource('book'));
          return prksShowHighlightBeside({ id, workId, pageIndex: 0 }, beside) }""", [mark, work])
        expect(self.text).to_have_count(1)
        expect(self.text.get_by_text("The lighthouse keeper")).to_be_in_viewport()
        self.assertEqual(page.locator(".prks-tile").count(), 2)
        page.evaluate("() => { const { mainTabId } = prksWorkspaceSnapshot(); prksWorkspaceFocusTab(mainTabId) }")

        wait_for_async(page, "async () => (await window.prksRequest('/api/search?any=1&q=marmalade%20merchant').then(r => r.json())).length === 1")
        page.evaluate("() => { location.hash = '#/search?any=1&q=marmalade%20merchant' }")
        found = page.locator("#page-content")
        expect(found).to_contain_text("In the text of the e-book")
        found.get_by_role("link", name=re.compile("The Marmalade Letters")).first.click()
        page.wait_for_function("id => String(prksFocusedEntity('work')?.id) === id", arg=work)
        page.wait_for_function(f"() => ({PAINTED})('chosen').join() === 'marmalade merchant'")

    def test_a_book_without_pages_names_the_chapter_and_a_protected_or_damaged_one_says_so(self):
        from playwright.sync_api import expect

        page = self.open()
        self.add(epub_files.book(version=2, sections={"tides": "<h1>Tides</h1><p>Slow water climbs the wall.</p>"}, files={
            "OEBPS/style/book.css": "div { display: none } p { font-style: italic }"}), "The Marmalade Letters")
        # The style of the book reaches its own text, and not the parts of the reader around it.
        expect(self.text.get_by_text("Slow water climbs")).to_have_css("font-style", "italic")
        page.locator("[data-book-contents]").click()
        expect(page.get_by_text("This book has no printed page numbers.")).to_be_visible()
        self.mark_words("Slow water climbs")
        page.locator("[data-book-selection]").get_by_role("button", name="Passage").click()
        page.get_by_role("button", name="Insert in notes").click()
        page.wait_for_function(NOTES_HOLD, arg="Kos 2019, Tides")

        key = epub_files.PROTECTED % ("http://www.w3.org/2001/04/xmlenc#aes256-cbc", "OEBPS/text/one.xhtml")
        for name, data, form, reader in (
            ("shop.epub", epub_files.book(files={"META-INF/encryption.xml": key}), "protected by its shop", "The app of the shop can"),
            ("broken.epub", epub_files.book()[:3000], "This e-book is damaged", "This e-book is damaged, or it is no EPUB"),
        ):
            with self.subTest(name):
                self.choose(name, data)
                expect(page.locator("#work-modal")).to_contain_text(form)
                page.locator("#save-work-btn").click()
                expect(page.locator("[data-book-problem]")).to_contain_text(reader)

    def test_a_book_that_was_opened_is_read_and_marked_without_a_connection(self):
        from playwright.sync_api import expect

        page = self.open("allow")
        page.wait_for_function("() => navigator.serviceWorker.ready.then(() => true)")
        page.reload()
        page.wait_for_function("() => !!navigator.serviceWorker.controller")
        work = self.add(epub_files.book(), "The Marmalade Letters")
        page.reload()
        expect(self.text.get_by_role("heading", name="The Harbour")).to_be_visible()
        wait_for_async(page, "async () => (await Promise.all((await caches.keys()).map(async name => (await (await caches.open(name)).keys()).some(one => one.url.includes('/api/assets/'))))).includes(true)")
        page.evaluate("() => prksNavigate('#/recent')")
        page.context.set_offline(True)
        self.addCleanup(page.context.set_offline, False)
        page.evaluate("id => prksNavigate('#/works/' + id)", work)
        expect(self.text.get_by_role("heading", name="The Harbour")).to_be_visible()
        self.mark_words("wrote a letter")
        page.locator("[data-book-selection]").get_by_role("button", name="Claim").click()
        page.wait_for_function(f"() => ({PAINTED})('color').join() === 'wrote a letter'")
        page.context.set_offline(False)
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        self.assertEqual(page.evaluate("id => window.prksRequest('/api/works/' + id + '/annotations-snapshot').then(r => r.json()).then(all => JSON.stringify(all).includes('wrote a letter'))", work), True)


MARKDOWN = """# Tides

The *slow* water climbs [the wall](https://example.org/wall), see [Storm](#storm).

- [x] measured
- [ ] drawn

| Port | Height |
|------|--------|
| Kotor | 31 cm |

The height is $h^2$.

<script>window.hurt = 1</script><img src="https://evil.example/x.png" onerror="window.hurt = 1">

""" + "\n\n".join(f"Tides, paragraph {number}." for number in range(60)) + """

## Storm

The marmalade harbour was closed.
"""
OLD_TEXT = "\r\n".join(["Čovek je išao đačkom stazom.", "", "  Žuta ćuprija <b>je</b> daleko.", *(f"Red {number}." for number in range(4, 200))])


class TextFileTests(_Reader):
    def test_markdown_is_read_marked_found_and_copied_into_a_note(self):
        from playwright.sync_api import expect

        page = self.open()
        self.choose("tides.md", MARKDOWN.encode())
        expect(page.locator("#work-modal")).to_contain_text("Markdown file")
        expect(page.locator("#work-modal [data-text-preview]")).to_contain_text("| Kotor | 31 cm |")
        expect(page.locator("#work-title")).to_have_value("tides")
        page.locator("#save-work-btn").click()
        expect(self.text.get_by_role("heading", name="Tides")).to_be_visible()
        expect(self.text.get_by_role("cell", name="Kotor")).to_be_visible()
        expect(self.text.get_by_role("listitem").first).to_have_text(re.compile("☑ *measured"))
        expect(self.text.locator("math msup")).to_be_visible()
        self.assertEqual(self.text.locator("script, input, [onerror]").count(), 0)
        self.assertIsNone(page.evaluate("() => window.hurt ?? null"))
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        work = page.evaluate("() => String(prksFocusedEntity('work').id)")

        formula = self.text.locator("math").first
        formula.scroll_into_view_if_needed()
        box = formula.bounding_box()
        page.mouse.move(box["x"] + 1, box["y"] + box["height"] / 2)
        page.mouse.down()
        page.mouse.move(box["x"] + box["width"] - 1, box["y"] + box["height"] / 2, steps=4)
        page.mouse.up()
        page.locator("[data-book-selection]").get_by_role("button", name="Evidence").click()
        page.wait_for_function("""() => {
          const math = document.querySelector('[data-book-text]').shadowRoot.querySelector('math')
          const box = math.getBoundingClientRect()
          const shown = ([key, marked]) => key.startsWith('prks-book-color') && [...marked].some((range) => {
            const there = range.getBoundingClientRect()
            return range.intersectsNode(math) && there.left <= box.left + 1 && there.right >= box.right - 1
          })
          return [...CSS.highlights].some(shown)
        }""")

        self.text.get_by_role("link", name="Storm").click()
        expect(self.text.get_by_role("heading", name="Storm")).to_be_in_viewport()
        page.locator("[data-book-back]").click()
        page.locator("[data-book-contents]").click()
        page.locator("[data-book-entry]", has_text="Storm").click()
        self.mark_words("harbour was closed")
        page.locator("[data-book-selection]").get_by_role("button", name="Passage").click()
        passages = page.locator("[data-prks-work-passages]")
        expect(passages).to_contain_text("harbour was closed")
        expect(passages).to_contain_text("Storm")

        page.locator("[data-copy-into-note]").click()
        expect(page.get_by_role("link", name="Open note")).to_be_visible()
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        self.assertEqual(page.evaluate("""async () => {
          const [{ id, title }] = await window.prksRequest('/api/notes').then(r => r.json())
          return [title, (await window.prksRequest('/api/notes/' + id).then(r => r.json())).text]
        }"""), ["tides", MARKDOWN])

        wait_for_async(page, "async () => (await window.prksRequest('/api/search?any=1&q=marmalade%20harbour').then(r => r.json())).length > 0")
        page.evaluate("() => { location.hash = '#/search?any=1&q=marmalade%20harbour' }")
        found = page.locator("#page-content")
        expect(found).to_contain_text("In the text of the file")
        found.get_by_role("link", name=re.compile("tides")).first.click()
        page.wait_for_function("id => String(prksFocusedEntity('work')?.id) === id", arg=work)
        page.wait_for_function(f"() => ({PAINTED})('chosen').join() === 'marmalade harbour'")
        self.assertEqual(self.foreign, [])

    def test_an_old_text_shows_its_letters_and_lines_also_without_a_connection(self):
        from playwright.sync_api import expect

        page = self.open("allow")
        page.wait_for_function("() => navigator.serviceWorker.ready.then(() => true)")
        page.reload()
        page.wait_for_function("() => !!navigator.serviceWorker.controller")
        self.choose("put.txt", OLD_TEXT.encode("cp1250"))
        preview = page.locator("#work-modal [data-text-preview]")
        expect(preview).to_contain_text("Žuta ćuprija <b>je</b> daleko.")
        expect(preview.locator("[data-text-encoding]")).to_contain_text("Windows-1250")
        page.locator("#save-work-btn").click()
        expect(self.text.get_by_text("Čovek je išao đačkom stazom.")).to_be_visible()
        expect(self.text.get_by_text("  Žuta ćuprija <b>je</b> daleko.")).to_be_visible()
        expect(self.text).to_have_attribute("data-lines", "")
        page.locator("[data-book-look]").click()
        page.locator("[data-line-numbers]").uncheck()
        page.keyboard.press("Escape")
        expect(self.text).not_to_have_attribute("data-lines", "")

        self.text.get_by_text("Red 150.").scroll_into_view_if_needed()
        self.mark_words("Red 150.")
        page.locator("[data-book-selection]").get_by_role("button", name="Passage").click()
        expect(page.locator("[data-prks-work-passages]")).to_contain_text("line 150")
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        work = page.evaluate("() => String(prksFocusedEntity('work').id)")
        page.reload()
        self.text.wait_for()
        wait_for_async(page, "async () => (await Promise.all((await caches.keys()).map(async name => (await (await caches.open(name)).keys()).some(one => one.url.includes('/api/assets/'))))).includes(true)")
        page.evaluate("() => prksNavigate('#/recent')")
        page.context.set_offline(True)
        self.addCleanup(page.context.set_offline, False)
        page.evaluate("id => prksNavigate('#/works/' + id)", work)
        expect(self.text.get_by_text("Čovek je išao đačkom stazom.")).to_be_visible()


if __name__ == "__main__":
    unittest.main()
