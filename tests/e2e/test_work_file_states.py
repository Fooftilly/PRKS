"""A Work without a file gets its PDF, and a locked or damaged PDF says what it needs (#2202, #2312)."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.test_app import _commit_pdf_highlight, _wait_pdf_materialized

_PW = None
_BROWSER = None
_PASSWORD = "sesame"


def load_tests(loader, standard_tests, pattern):
    if os.environ.get("PRKS_E2E") != "1":
        return unittest.TestSuite()
    return standard_tests


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    if _BROWSER is not None:
        _BROWSER.close()
    if _PW is not None:
        _PW.stop()


def _pdf(pages=12, **save) -> bytes:
    import pymupdf

    document = pymupdf.open()
    for number in range(1, pages + 1):
        page = document.new_page()
        for line in range(30):
            page.insert_text((72, 100 + line * 20), "Page %d, line %d of the test" % (number, line))
    return document.tobytes(**save)


def _locked_pdf() -> bytes:
    import pymupdf

    return _pdf(encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw=_PASSWORD, owner_pw="owner")


def _upload(name, data):
    return {"name": name, "mimeType": "application/pdf", "buffer": data}


class WorkFileStateTests(unittest.TestCase):
    def setUp(self):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        self.page, context, _collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.page.wait_for_selector("#sidebar")

    def _go(self, hash_):
        self.page.evaluate("h => { prksNavigate(h); }", hash_)

    def _shows_pages(self, count):
        from playwright.sync_api import expect

        expect(self.page.locator("[data-prks-role='pdf-viewer'] .prks-pdf-toolbar")).to_contain_text("/%d" % count)

    def _import_queued(self, name, data):
        """Upload to Files for Processing, import, and open the new Work."""
        self._go("#/processing-files")
        self.page.locator("[data-processing-picker]").set_input_files(_upload(name, data))
        self.page.locator("[data-processing-import]:visible").wait_for()

    def test_an_entry_without_a_file_takes_a_pdf_and_keeps_its_details(self):
        from playwright.sync_api import expect

        page = self.page
        self._go("#/processing-files")
        page.locator("[data-citation-import-picker]").set_input_files({
            "name": "one.bib", "mimeType": "text/plain",
            "buffer": b"@article{a, title={The entry}, author={Arendt, Hannah}, year={1958}}",
        })
        page.locator("[data-citation-import-review]").get_by_role("button", name="Import").click()
        page.locator("[data-citation-import-created] a", has_text="The entry").click()
        empty = page.locator("[data-prks-work-pdf-empty]")
        expect(empty.get_by_role("heading", name="No PDF yet")).to_be_visible()

        empty.locator("input[type='file']").set_input_files(_upload("saved-page.pdf", b"<html>not a PDF</html>"))
        expect(empty.locator("[data-prks-pdf-file-error]")).to_have_text("This file is not a PDF. The entry is unchanged.")

        dropped = page.evaluate_handle("""bytes => {
            const files = new DataTransfer();
            files.items.add(new File([new Uint8Array(bytes)], 'paper.pdf', { type: 'application/pdf' }));
            return files;
        }""", list(_pdf(3)))
        empty.dispatch_event("drop", {"dataTransfer": dropped})
        self._shows_pages(3)
        work = page.evaluate("async id => (await fetch('/api/works/' + id)).json()", page.url.rsplit("/", 1)[1])
        self.assertEqual((work["title"], work["author_text"], work["year"]), ("The entry", "Arendt, Hannah", "1958"))

    def test_an_entry_without_a_file_takes_a_waiting_pdf(self):
        from playwright.sync_api import expect

        page = self.page
        self._import_queued("waiting-article.pdf", _pdf(4))
        page.locator("[data-citation-import-picker]").set_input_files({
            "name": "one.bib", "mimeType": "text/plain", "buffer": b"@book{a, title={The entry}, year={1958}}",
        })
        page.locator("[data-citation-import-review]").get_by_role("button", name="Import").click()
        page.locator("[data-citation-import-created] a", has_text="The entry").click()
        page.locator("[data-prks-queued-pdf]").click()
        page.locator("[data-prks-queued-pdfs]").get_by_role("button", name="waiting-article").click()
        self._shows_pages(4)
        self._go("#/processing-files")
        expect(page.locator("[data-processing-empty]")).to_be_visible()

    def test_a_repair_whose_answer_is_lost_shows_the_copy(self):
        from playwright.sync_api import expect

        page = self.page
        whole = _pdf()
        self._import_queued("damaged-article.pdf", whole[:len(whole) // 2])
        page.locator("[data-processing-import]:visible").click()
        page.get_by_role("link", name="damaged-article").first.click()

        def lose_the_answer(route):
            route.fetch()
            route.abort()

        page.route("**/pdf/repair", lose_the_answer)
        damaged = page.locator("[data-prks-pdf-problem='damaged']")
        damaged.get_by_role("button", name="Try to repair it").click()
        expect(page.locator("[data-prks-role='pdf-viewer'] .prks-pdf-toolbar")).to_be_visible()
        expect(damaged).to_have_count(0)

    def test_a_locked_pdf_asks_for_its_password_and_opens(self):
        from playwright.sync_api import expect

        page = self.page
        requests = []
        page.on("request", lambda request: requests.append((request.url, request.post_data_buffer or b"")))
        page.evaluate("() => { openModal('work-modal'); }")
        page.locator("#work-file").set_input_files(_upload("locked-article.pdf", _locked_pdf()))
        expect(page.locator("#work-modal [data-prks-pdf-notice='locked']")).to_contain_text("This PDF needs a password.")
        page.locator("#work-modal").get_by_role("button", name="Create File").click()
        locked = page.locator("[data-prks-pdf-problem='locked']")
        field = locked.get_by_label("PDF password")
        field.fill("guess")
        field.press("Enter")
        expect(locked).to_contain_text("This password is wrong. Try again.")
        expect(field).to_have_value("guess")
        # The notes beside it stay usable.
        notes = page.locator("[data-prks-role='work-notes-editor-region'] .CodeMirror")
        notes.click()
        page.keyboard.type("Ask the author for the password.")
        expect(notes).to_contain_text("Ask the author")
        field.fill(_PASSWORD)
        field.press("Enter")
        self._shows_pages(12)
        expect(locked).to_have_count(0)
        self.assertFalse([url for url, body in requests if _PASSWORD in url or _PASSWORD.encode() in body])
        self.assertNotIn(_PASSWORD, page.evaluate("JSON.stringify([{...localStorage}, {...sessionStorage}])"))

    def test_a_highlight_in_a_locked_pdf_is_saved_into_the_file(self):
        import pymupdf

        page = self.page
        document = pymupdf.open(stream=_pdf(2))
        older = document[1].add_underline_annot(document[1].search_for("Page 2, line 1 of the test"))
        document.xref_set_key(older.xref, "NM", "null")
        for name, data, marks in (
            ("locked-plain", _locked_pdf(), ["Highlight"]),
            ("locked-marked", document.tobytes(
                encryption=pymupdf.PDF_ENCRYPT_AES_128, user_pw=_PASSWORD, owner_pw="owner"), ["Highlight", "Underline"]),
        ):
            with self.subTest(name):
                self._import_queued(name + ".pdf", data)
                page.locator("[data-processing-import]:visible").click()
                page.get_by_role("link", name=name).first.click()
                field = page.locator("[data-prks-pdf-problem='locked']").get_by_label("PDF password")
                field.fill(_PASSWORD)
                field.press("Enter")
                work_id = page.url.rsplit("/", 1)[1]
                if "Underline" in marks:
                    _wait_pdf_materialized(page, work_id)
                before = page.evaluate(
                    "id => fetch('/api/works/' + id + '/pdf-materialization').then(r => r.json())", work_id)
                _commit_pdf_highlight(page, {"fx0": 0.125, "fx1": 0.3, "fy": 397 / 842})
                wait_for_async(page, """([id, revision]) => fetch('/api/works/' + id + '/pdf-materialization',
                    { cache: 'no-store' }).then(r => r.json())
                    .then(m => m.stale === false && m.canonical_annotation_set_revision > revision)""",
                               arg=[work_id, before["canonical_annotation_set_revision"]], timeout=30000)
                stored = page.evaluate("""async id => {
                    const work = await (await fetch('/api/works/' + id, { cache: 'no-store' })).json();
                    const bytes = new Uint8Array(await (await fetch(work.file_path, { cache: 'no-store' })).arrayBuffer());
                    return Array.from(bytes);
                }""", work_id)
                with pymupdf.open(stream=bytes(stored)) as saved:
                    self.assertTrue(saved.needs_pass)
                    self.assertTrue(saved.authenticate(_PASSWORD))
                    held = [(mark.type[1], bool(mark.info["id"])) for sheet in saved for mark in sheet.annots()]
                self.assertEqual(sorted(held), [(kind, True) for kind in marks])

    def test_a_damaged_pdf_can_be_repaired(self):
        from playwright.sync_api import expect

        page = self.page
        whole = _pdf()
        self._import_queued("damaged-article.pdf", whole[:len(whole) // 2])
        expect(page.locator("[data-prks-pdf-notice='damaged']")).to_contain_text("This PDF is damaged.")
        page.locator("[data-processing-import]:visible").click()
        page.get_by_role("link", name="damaged-article").first.click()
        damaged = page.locator("[data-prks-pdf-problem='damaged']")
        expect(damaged.get_by_role("heading", name="This PDF is damaged")).to_be_visible()
        with page.expect_download() as download:
            damaged.get_by_role("link", name="Download the file as it is").click()
        self.assertEqual(download.value.path().read_bytes(), whole[:len(whole) // 2])
        damaged.get_by_role("button", name="Try to repair it").click()
        expect(damaged).to_contain_text("pages were recovered.")
        damaged.get_by_role("button", name="Show the PDF").click()
        expect(page.locator("[data-prks-role='pdf-viewer'] .prks-pdf-toolbar")).to_be_visible()
        expect(damaged).to_have_count(0)


if __name__ == "__main__":
    unittest.main()
