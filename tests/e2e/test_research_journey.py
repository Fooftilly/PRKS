"""The research journey end to end, and its failure paths (#1599).

The happy path walks one PDF through the real UI: upload to Processing,
import, file in a Folder, tag, open, highlight and comment, a Research Note
that links the annotation, search, citation copy and a .bib download.

The failure paths repeat the save at the heart of the journey (the Research
Note that links an annotation) under a server refusal, an offline edit and
reconnect, a tab closed while its save is in flight, and a conflicting edit
from a second tab. Each one checks the save claims the page made against the
server acknowledgements the page received: a claim ("All changes saved", or
"Saved" on the annotation status) only ever follows an acknowledgement of
exactly what the page shows.
"""
from __future__ import annotations

import re
import os
import time
import unittest

from backend.domain.works import work_commands
from backend.storage.config import StorageConfig
from tests.acting_context import current_context
from tests.e2e import test_offline as o
from tests.e2e.fixtures import MINIMAL_PDF, open_library, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for
from tests.e2e.pdf_readiness import _wait_pdf_viewer
from tests.e2e.test_app import (
    _commit_pdf_highlight,
    _open_annotation_popup,
    _open_details_drawer_if_tiled,
    _only_viewer_annotation_id,
    _wait_pdf_annotation_durable,
    _wait_pdf_annotation_ops_drained,
    _wait_pdf_materialized,
    _wait_server_comment,
)
from tests.narrowing import require


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


FOLDER_TITLE = "Journey Reading Folder"
TAG_NAME = "Journey Tag"
IMPORTED_TITLE = "Journey Imported Paper"
# One word no seeded Work holds, so a search for it finds only the journey's note.
NOTE_WORD = "heliotropism"

NOTE_STATUS = '[data-prks-role="editor-status"]'


def seed_journey_library(storage_root: str) -> dict:
    from backend.domain.organization import folder_commands, tag_commands
    ids = seed_library(storage_root)
    db = open_library(StorageConfig.for_testing(storage_root))
    ids["folder"] = folder_commands.create(db.database, current_context(), FOLDER_TITLE, "", None)
    ids["tag"] = tag_commands.create(db.database, current_context(), TAG_NAME)["id"]
    return ids


# Recorded from the first script on every page of the context: each save claim
# a status shows, and each acknowledgement the sync runtime reports. Both go to
# one ordered log, so a claim can be checked against what preceded it. A status
# is keyed by its owner, its text and the state it speaks for (the note body, or
# the annotations and their comments), never by its element: the annotation
# status is rebuilt on every repaint, and a repaint of the same state is not a
# new claim, while a label that stays put over changed state is.
_PDF_WRITE = re.compile(r".*/api/works/[^/]+/pdf(\?.*)?$")

_RECORD_CLAIMS = """
(() => {
    const log = [];
    window.__journeyLog = log;
    const seen = new Map();
    function focused() {
        try {
            const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
            return ctx && ctx.root ? ctx : null;
        } catch (_) { return null; }
    }
    function annotationState(ctx) {
        const pdf = ctx.getResource && ctx.getResource('pdf');
        const viewer = pdf && pdf.viewer;
        if (!viewer || typeof viewer.getAnnotations !== 'function') return null;
        return (viewer.getAnnotations() || []).map((a) => {
            const raw = a && a.raw ? a.raw : a;
            return String(a.id) + '=' + String(raw && raw.contents != null ? raw.contents : '');
        }).sort().join('\\n');
    }
    window.__journeyAnnotationState = () => {
        const ctx = focused();
        return ctx ? annotationState(ctx) : null;
    };
    function scan() {
        const ctx = focused();
        document.querySelectorAll('[data-prks-role="editor-status"], .work-annotation-sync-status__label')
            .forEach((el) => {
                const family = el.matches('[data-prks-role="editor-status"]') ? 'note' : 'pdf';
                const text = (el.innerText || el.textContent || '').trim();
                const mine = !!ctx && ctx.root.contains(el);
                const notes = mine && ctx.getResource && ctx.getResource('workNotes');
                const work = mine && ctx.getEntity && ctx.getEntity('work');
                const workId = notes && notes.workId != null ? notes.workId : (work && work.id);
                const owner = mine ? { tab: String(ctx.tabId), work: workId != null ? String(workId) : null } : null;
                const shown = family === 'note' && notes && notes.editor ? notes.editor.value() : null;
                const state = family === 'pdf' && mine ? annotationState(ctx) : null;
                const slot = family + ':' + (owner ? owner.tab : 'unowned');
                const key = JSON.stringify([text, owner, shown, state]);
                if (seen.get(slot) === key) return;
                seen.set(slot, key);
                log.push({ kind: 'status', family, text, owner, shown, state });
            });
    }
    // Editor edits mutate the editor's DOM too, so a body change alone rescans.
    new MutationObserver(scan).observe(document, { childList: true, subtree: true, characterData: true });
    const subscribe = setInterval(() => {
        if (!window.prksSync || typeof window.prksSync.subscribe !== 'function') return;
        clearInterval(subscribe);
        window.prksSync.subscribe((event) => {
            // A relayed ACK is the server's answer, passed on by the tab that sent the row.
            const ack = event && (event.acknowledged ? event : event.relayed);
            const op = ack && ack.op;
            if (!op) return;
            if (op.operation === 'SET_WORK_RESEARCH_NOTE') {
                log.push({ kind: 'ack', family: 'note', work: String(op.entity_id),
                           text: op.payload && op.payload.text });
            } else if (/_PDF_ANNOTATION$/.test(op.operation || '')) {
                log.push({ kind: 'ack', family: 'pdf' });
            }
        });
    }, 20);
})();
"""


def _is_claim(entry):
    text = entry["text"]
    if entry["family"] == "note":
        return text == "All changes saved"
    return text == "Saved" or text.startswith("Saved ·") or text.startswith("PDF annotations saved")


class _JourneyPage(unittest.TestCase):
    def start(self, *, service_workers="block"):
        server = AppServer(seed_fn=seed_journey_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers=service_workers)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        context.add_init_script(_RECORD_CLAIMS)
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector(".prks-folder-library")
        return server, page, context

    # ---- the claim contract -------------------------------------------------

    def mark(self, page, label, *, pdf=False):
        """A local edit is about to start. For an annotation edit (``pdf``) the
        mark keeps the annotations as they are now: a claim on that state is
        still true, and a claim on any other state needs an acknowledgement
        made after the mark."""
        page.evaluate(
            """([label, pdf]) => window.__journeyLog.push(
                { kind: 'mark', label, pdf, state: pdf ? window.__journeyAnnotationState() : null })""",
            [label, pdf])

    def since(self, log, label):
        return next(i for i, entry in enumerate(log) if entry["kind"] == "mark" and entry["label"] == label)

    def log(self, page):
        return page.evaluate("() => window.__journeyLog.slice()")

    def assert_no_unproven_claim(self, log):
        """Every note claim follows an ACK of exactly the text the editor showed;
        every annotation claim after a local edit follows an annotation ACK."""
        note_acks = set()
        pdf_acked_since_mark = True
        marked_state = None
        for index, entry in enumerate(log):
            if entry["kind"] == "mark":
                if entry["pdf"]:
                    pdf_acked_since_mark = False
                    marked_state = entry["state"]
            elif entry["kind"] == "ack" and entry["family"] == "note":
                note_acks.add((entry["work"], entry["text"]))
            elif entry["kind"] == "ack":
                pdf_acked_since_mark = True
            elif _is_claim(entry) and entry["family"] == "note":
                # A claim on a status this page cannot tie to a Work and a body proves nothing.
                self.assertIsNotNone(entry["owner"], "a saved claim with no owner: %r" % log[:index + 1])
                self.assertIn((entry["owner"]["work"], entry["shown"]), note_acks,
                              "saved was claimed for a note the server never acknowledged: %r" % log[:index + 1])
            elif _is_claim(entry):
                self.assertTrue(pdf_acked_since_mark or entry["state"] == marked_state,
                                "the annotation was claimed saved before the server acknowledged it: %r"
                                % log[:index + 1])

    def edited_claims(self, log, label):
        """Annotation claims after the mark on a state other than the marked one."""
        start = self.since(log, label)
        return [entry for entry in self.claims(log[start:], "pdf") if entry["state"] != log[start]["state"]]

    def claims(self, log, family):
        return [entry for entry in log if entry["kind"] == "status" and entry["family"] == family
                and _is_claim(entry)]

    # ---- shared journey steps -----------------------------------------------

    def open_work(self, page, work_id):
        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", work_id)
        page.wait_for_selector(".cm-editor")
        _wait_pdf_viewer(page)
        page.wait_for_function("() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")

    def highlight(self, page, work_id):
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        return ann_id

    def repaint_annotation_status(self, page):
        """Every sync event repaints the annotation status into a new label element."""
        page.evaluate("""() => {
            const label = prksGetFocusedTabContext().root.querySelector('.work-annotation-sync-status__label');
            label.dataset.journeyPainted = 'before';
            prksSync.changed();
        }""")
        page.wait_for_function("""() => {
            const label = prksGetFocusedTabContext().root.querySelector('.work-annotation-sync-status__label');
            return !!label && label.dataset.journeyPainted !== 'before';
        }""")

    def comment(self, page, ann_id, text):
        popup = _open_annotation_popup(page, ann_id)
        popup.locator('[data-prks-role="pdf-annotation-popup-text"]').fill(text)
        popup.get_by_role("button", name="Save comment").click()

    def write_note(self, page, text):
        """Replace the note body as one edit and send it without the debounce."""
        page.evaluate(
            "text => prksGetFocusedTabContext().getResource('workNotes').editor.value(text)", text)
        page.locator(NOTE_STATUS, has_text="Drafting").wait_for()
        page.evaluate("() => prksFlushPendingWorkResearchNotes(prksGetFocusedTabContext())")

    def note_rows(self, page):
        return page.evaluate("""() => prksSync.store.listOperations().then(rows => rows
            .filter(r => r.operation === 'SET_WORK_RESEARCH_NOTE')
            .map(r => ({ text: r.payload.text, status: r.status, code: r.server_result && r.server_result.code })))""")

    def server_note(self, server, work_id):
        return require(library_for(server).run(work_commands.detail, work_id))["text_content"]

    def wait_server_note(self, page, work_id, text):
        wait_for_async(
            page,
            """([id, text]) => fetch('/api/works/' + encodeURIComponent(id), { cache: 'no-store' })
                .then(r => r.json()).then(w => w.text_content === text)""",
            arg=[work_id, text], timeout=30000, message="the server never held the note")

    def linked_note(self, ann_id, words):
        return "%s See [[pdf:%s|the highlighted passage]]." % (words, ann_id)


class ResearchJourneyTests(_JourneyPage):
    def test_upload_import_file_tag_annotate_note_search_cite_and_export(self):
        from backend.domain.identity.library_scope import library_query
        from backend.domain.organization import links
        server, page, context = self.start()
        context.grant_permissions(["clipboard-read", "clipboard-write"], origin=server.origin)

        # Upload to Processing; the bytes differ from the seeded PDFs, so no duplicate.
        page.evaluate("h => prksNavigate(h)", "#/processing-files")
        page.locator("[data-prks-processing-queue] [data-processing-empty]").wait_for()
        page.locator("[data-processing-picker]").set_input_files(
            {"name": "journey.pdf", "mimeType": "application/pdf",
             "buffer": MINIMAL_PDF.read_bytes() + b"\n% journey\n"})
        card = page.locator("[data-processing-item-id]", has_text="journey.pdf")
        card.wait_for()
        card.locator('[data-field="title"]').fill(IMPORTED_TITLE)
        card.locator('[data-field="year"]').fill("2024")
        card.locator("[data-processing-save]").click()
        card.locator("[data-processing-save-status]", has_text="Draft saved.").wait_for()

        # Import, then open the new Work from the import result.
        card.locator("[data-processing-import]").click()
        imported = page.locator("[data-processing-imported] a", has_text=IMPORTED_TITLE)
        imported.wait_for()
        work_id = imported.get_attribute("href").rsplit("/", 1)[-1]
        imported.click()
        page.wait_for_function("id => decodeURIComponent(location.hash) === '#/works/' + id", arg=work_id)
        page.wait_for_selector(".cm-editor")
        _wait_pdf_viewer(page)
        page.wait_for_function("() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")

        # File it in a Folder from the Work's own panel.
        _open_details_drawer_if_tiled(page)
        page.locator("#prks-work-folder-edit-btn").click()
        # The picker answers typing only once it has read the folder catalogue.
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        page.locator("#prks-work-folder-search").fill(FOLDER_TITLE)
        page.locator("#prks-work-folder-results .result-item", has_text=FOLDER_TITLE).dispatch_event("mousedown")
        page.locator("#prks-work-folder-set-btn").click()
        # Set closes the editor after its Work refresh. The panel still names
        # the Folder once the filing is acknowledged.
        page.wait_for_function("() => !document.getElementById('prks-work-folder-search')")
        wait_for_async(page, "() => prksSync.store.listOperations()"
                       ".then(rows => rows.every(op => op.operation !== 'SET_WORK_FOLDER'"
                       " || op.status === 'acknowledged'))")
        page.wait_for_function(
            "title => document.getElementById('panel-content').innerText.includes(title)", arg=FOLDER_TITLE)

        # Tag it.
        page.locator("#panel-content").get_by_role("button", name="Add tag", exact=True).click()
        page.wait_for_function("() => { const i = document.getElementById('work-tag-search'); return i && !i.disabled; }")
        page.locator("#work-tag-search").fill(TAG_NAME)
        page.locator("#work-tag-search-results .result-item").filter(has_text=TAG_NAME).last.click()
        page.locator("#work-tags-list .work-tag-chip", has_text=TAG_NAME).wait_for()

        # Highlight and comment.
        ann_id = self.highlight(page, work_id)
        _wait_pdf_annotation_durable(page)
        self.mark(page, "comment", pdf=True)
        # A repaint before the edit restates the saved state; it is not a new claim.
        self.repaint_annotation_status(page)
        # While the comment is still being written locally, the label must not say Saved.
        # The highlight can still have a write of its own to make: only the comment's is held.
        page.evaluate("""(comment) => {
            const store = window.prksSync.store;
            const real = store.savePdfAnnotation;
            store.savePdfAnnotation = function (workId, desired) {
                const ann = desired && desired.annotation;
                const text = ann && ((ann.custom && ann.custom.prksComment) || ann.contents);
                if (text !== comment) return real.apply(store, arguments);
                store.savePdfAnnotation = real;
                const args = arguments;
                return new Promise((resolve) => { window.__journeyReleaseWrite = resolve; })
                    .then(() => real.apply(store, args));
            };
        }""", "A passage worth citing.")
        self.comment(page, ann_id, "A passage worth citing.")
        page.wait_for_function("() => typeof window.__journeyReleaseWrite === 'function'")
        status = page.locator(".prks-tile--main .work-annotation-sync-status__label")
        status.filter(has_text="Saving…").wait_for()
        held = self.log(page)
        self.assertEqual(self.edited_claims(held, "comment"), [],
                         "the comment was shown as saved while it was still being written")
        page.evaluate("() => window.__journeyReleaseWrite()")
        _wait_server_comment(page, work_id, ann_id, "A passage worth citing.")
        _wait_pdf_annotation_ops_drained(page, work_id)

        # A Research Note that links the annotation, through the [[pdf: completion.
        page.locator(".cm-editor").click()
        page.keyboard.type("Notes on %s. " % NOTE_WORD)
        page.keyboard.type("[[pdf:")
        hint = page.locator(".cm-tooltip-autocomplete [role=option]").first
        hint.wait_for(timeout=8000)
        hint.click()
        page.wait_for_function("() => !document.querySelector('.cm-tooltip-autocomplete')")
        note = page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.value()")
        self.assertIn("[[pdf:%s" % ann_id, note)
        page.locator(NOTE_STATUS, has_text="All changes saved").wait_for(timeout=30000)
        self.assertEqual(self.server_note(server, work_id), note)

        # The link opens the annotation it names.
        page.locator(".work-notes-editor-wrap .editor-toolbar button.preview").click()
        page.locator(".editor-preview-active a.wiki-link-pdf-ann[data-pdf-ann-id='%s']" % ann_id).click()
        page.locator('[data-prks-role="pdf-annotation-popup"][data-prks-annotation-id="%s"]' % ann_id).wait_for()

        # The server holds every step.
        db = library_for(server)
        rows = db.query(postgres="SELECT folder_id FROM prks.folder_files WHERE work_id = %s", params=(work_id,))
        self.assertEqual([r["folder_id"] for r in rows], [server.ids["folder"]])
        tagged = db.run(library_query, lambda scope: links.tags_of(scope, links.WORK, work_id))
        self.assertEqual([t["id"] for t in tagged], [server.ids["tag"]])

        # Find it by search on a word of the note.
        page.evaluate("() => prksNavigate('#/search')")
        query = page.locator(".prks-tile--main #search-q-input")
        query.fill(NOTE_WORD)
        query.press("Enter")
        result = page.locator(".prks-tile--main [data-prks-search-view] .project-card--work-card[data-work-id='%s']"
                              % work_id)
        result.wait_for()
        self.assertEqual(
            page.locator(".prks-tile--main [data-prks-search-view] .project-card--work-card").count(), 1)
        search_hash = page.evaluate("() => location.hash")

        # Copy its citation from the Work.
        result.locator(".card-title").click()
        page.wait_for_function("id => decodeURIComponent(location.hash) === '#/works/' + id", arg=work_id)
        page.wait_for_selector("#right-panel details.work-details-metadata")
        page.locator("#right-panel details.work-details-metadata > summary").click()
        copy = page.locator("#right-panel [data-prks-role='work-citation-copy']")
        page.locator("#right-panel [data-prks-role='work-citation-text']", has_text=IMPORTED_TITLE).wait_for()
        copy.click()
        page.wait_for_function(
            "() => (document.querySelector(\"#right-panel [data-prks-role='work-citation-copy']\")"
            " || {}).textContent?.trim() === 'Copied'")
        self.assertIn(IMPORTED_TITLE, page.evaluate("() => navigator.clipboard.readText()"))

        # Export BibTeX for it from the search results.
        page.evaluate("h => prksNavigate(h)", search_hash)
        result.wait_for()
        page.locator(".prks-tile--main .prks-work-select-btn").click()
        result.locator(".work-card__checkbox").check()
        page.locator('[data-bulk-open="cite"]').first.click()
        with page.expect_download() as download:
            page.locator('#prks-bulk-sheet [data-bulk-cite="bib-file"]').click()
        page.locator("#prks-bulk-sheet .prks-bulk-sheet__confirm", has_text="Downloaded citations for 1 file.").wait_for()
        self.assertEqual(download.value.suggested_filename, "prks-citations.bib")
        with open(download.value.path(), encoding="utf-8") as handle:
            bib = handle.read()
        self.assertRegex(bib, r"^@\w+\{")
        self.assertIn(IMPORTED_TITLE, bib)
        self.assertIn("2024", bib)

        self.assert_no_unproven_claim(self.log(page))


class ResearchJourneyFailureTests(_JourneyPage):
    """The journey's note save when the server, the network or the tab fails it."""

    def start_on_work(self, **kwargs):
        server, page, context = self.start(**kwargs)
        work_id = server.ids["work_a"]
        self.open_work(page, work_id)
        ann_id = self.highlight(page, work_id)
        return server, page, context, work_id, ann_id

    def test_a_note_the_server_refuses_is_never_shown_as_saved(self):
        server, page, context, work_id, ann_id = self.start_on_work()
        # First an accepted note, so the saved label is showing when the refused edit starts.
        accepted = self.linked_note(ann_id, "An accepted reading.")
        self.write_note(page, accepted)
        page.locator(NOTE_STATUS, has_text="All changes saved").wait_for(timeout=30000)
        self.assertEqual(self.server_note(server, work_id), accepted)

        # A control character: the server's own note validation refuses it.
        refused = self.linked_note(ann_id, "Pasted with a bell\x07 in it.")
        self.mark(page, "refused note")
        self.write_note(page, refused)
        page.locator(NOTE_STATUS, has_text="Not saved: the server refused this note.").wait_for(timeout=30000)
        rows = self.note_rows(page)
        self.assertEqual([(r["text"], r["status"]) for r in rows], [(refused, "conflict")])
        self.assertNotIn(rows[0]["code"], (None, "ACKNOWLEDGED"))
        self.assertEqual(self.server_note(server, work_id), accepted)
        log = self.log(page)
        self.assertEqual(self.claims(log[self.since(log, "refused note"):], "note"), [])
        self.assert_no_unproven_claim(log)

    def test_an_offline_edit_is_claimed_saved_only_after_reconnect(self):
        server, page, context, work_id, ann_id = self.start_on_work(service_workers="allow")
        o._wait_sw_active(page)
        o._wait_entity_cached(page, "work", work_id)
        # Offline markup needs the PDF bytes in the page's cache; the
        # highlight's export seeds them under the Work's new path.
        _wait_pdf_materialized(page, work_id)
        wait_for_async(page,
            """() => {
                const pdf = prksGetFocusedTabContext().getResource('pdf');
                if (!pdf || !pdf.filePath || pdf._annotationMaterializing) return false;
                return prksOfflinePdfCacheName()
                    .then(name => name ? caches.open(name) : null)
                    .then(cache => cache ? cache.match(pdf.filePath) : null)
                    .then(match => !!match);
            }""")
        before = self.server_note(server, work_id)
        context.set_offline(True)
        page.evaluate("() => prksOfflineNoteRequestFailure()")
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")

        self.mark(page, "offline edits", pdf=True)
        note = self.linked_note(ann_id, "Written on the train.")
        self.write_note(page, note)
        page.locator(NOTE_STATUS, has_text="Offline · saved locally").wait_for(timeout=15000)
        _wait_pdf_annotation_durable(page)
        self.comment(page, ann_id, "Commented offline.")
        page.locator(".work-annotation-sync-status__label", has_text="Saved locally").wait_for(timeout=15000)
        self.assertEqual(self.server_note(server, work_id), before)
        offline_log = self.log(page)
        since = self.since(offline_log, "offline edits")
        self.assertEqual(self.claims(offline_log[since:], "note"), [])
        self.assertEqual(self.edited_claims(offline_log, "offline edits"), [])

        context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'")
        self.wait_server_note(page, work_id, note)
        _wait_server_comment(page, work_id, ann_id, "Commented offline.")
        page.locator(NOTE_STATUS, has_text="All changes saved").wait_for(timeout=30000)
        page.wait_for_function(
            """() => {
                const el = prksGetFocusedTabContext().root.querySelector('.work-annotation-sync-status__label');
                const text = el ? el.textContent : '';
                return text === 'PDF annotations saved' || text.startsWith('Saved · PDF updated ');
            }""",
            timeout=30000)
        log = self.log(page)
        self.assertTrue(self.claims(log[since:], "note"), "the reconnected note was never shown as saved")
        commented = [i for i, entry in enumerate(log) if i > since and entry["kind"] == "status"
                     and entry["family"] == "pdf" and _is_claim(entry)
                     and "=Commented offline." in (entry["state"] or "")]
        self.assertTrue(commented, "the reconnected comment was never shown as saved")
        self.assertTrue(any(entry["kind"] == "ack" and entry["family"] == "pdf" for entry in log[since:commented[0]]),
                        "the comment was shown as saved before its acknowledgement")
        self.assert_no_unproven_claim(log)

        # Negative control: the saved label stays showing while the body under it
        # changes to text the server never acknowledged. The recorder logs that as
        # a claim on the new body, and the check rejects it.
        forged = self.linked_note(ann_id, "Never sent anywhere.")
        last_note = [e for e in self.log(page) if e["kind"] == "status" and e["family"] == "note"][-1]
        self.assertEqual((last_note["text"], last_note["shown"]), ("All changes saved", note))
        page.evaluate(
            """(text) => {
                const ctx = prksGetFocusedTabContext();
                ctx.getResource('workNotes').editor.value(text);
                ctx.query('[data-prks-role="editor-status"]').innerText = 'All changes saved';
            }""",
            forged)
        page.wait_for_function(
            "text => window.__journeyLog.some(e => e.kind === 'status' && e.family === 'note'"
            " && e.text === 'All changes saved' && e.shown === text)",
            arg=forged)
        with self.assertRaisesRegex(AssertionError, "never acknowledged"):
            self.assert_no_unproven_claim(self.log(page))

    def test_a_tab_closed_while_its_save_is_in_flight_never_showed_it_saved(self):
        server, page, context, work_id, ann_id = self.start_on_work()
        note = self.linked_note(ann_id, "Sent just before the tab closed.")
        # The save reaches the server, which applies it; its answer never comes back.
        reached = []

        def deliver_and_drop_answer(route):
            if route.request.method != "POST" or "SET_WORK_RESEARCH_NOTE" not in (route.request.post_data or ""):
                route.fallback()
                return
            reached.append(route.fetch().status)

        page.route("**/api/sync/operations", deliver_and_drop_answer)
        self.mark(page, "in-flight note")
        self.write_note(page, note)
        page.locator(NOTE_STATUS, has_text="Saving...").wait_for()
        deadline = time.monotonic() + 30
        while not reached and time.monotonic() < deadline:  # each round trip lets Playwright run the pending route handler
            page.evaluate("() => 0")
        self.assertEqual(reached, [200], "the in-flight save never reached the server")
        self.assertEqual(self.server_note(server, work_id), note)
        closed_log = self.log(page)
        self.assertEqual([r["status"] for r in self.note_rows(page)], ["syncing"])
        # A leave prompt for the unanswered save is answered as a user closing the tab would.
        page.on("dialog", lambda dialog: dialog.accept())
        with page.expect_event("close"):
            page.close(run_before_unload=True)
        self.assertTrue(page.is_closed())
        self.assertEqual(context.pages, [], "the closed tab is still open")
        since = self.since(closed_log, "in-flight note")
        self.assertEqual(self.claims(closed_log[since:], "note"), [],
                         "the closed tab claimed a save it never saw answered")
        self.assert_no_unproven_claim(closed_log)

        # The next tab resends the same operation; the server's ledger answers it once.
        tab = context.new_page()
        tab.goto(server.origin + "/#/works/" + work_id, wait_until="domcontentloaded")
        tab.wait_for_selector(".cm-editor")
        wait_for_async(tab, "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
                       timeout=30000, message="the interrupted save was never settled")
        self.assertEqual(tab.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.value()"), note)
        ledger = library_for(server).query(
            postgres="SELECT status FROM prks.sync_operations WHERE operation_type = 'SET_WORK_RESEARCH_NOTE'")
        self.assertEqual([r["status"] for r in ledger], ["ACKNOWLEDGED"])
        self.assert_no_unproven_claim(self.log(tab))

    def test_a_work_whose_pdf_is_saved_late_stays_available_offline(self):
        server, page, context = self.start(service_workers="allow")
        work_id = server.ids["work_a"]
        o._wait_sw_active(page)
        held = []
        page.route(_PDF_WRITE,
                   lambda route: held.append(route) if route.request.method == "POST" else route.fallback())
        self.open_work(page, work_id)
        with page.expect_request(lambda r: r.method == "POST" and _PDF_WRITE.match(r.url), timeout=30000):
            self.highlight(page, work_id)
            o._wait_entity_cached(page, "work", work_id)
        page.evaluate("() => 0")
        require(held, "the PDF save was never held")
        cached_at = o._cached_entity(page, "work", work_id)["cachedAt"]
        with page.expect_response(lambda r: r.request.method == "POST" and _PDF_WRITE.match(r.url)):
            for route in held:
                route.fallback()
        page.unroute(_PDF_WRITE)
        wait_for_async(
            page,
            """([id, before]) => createPrksOfflineStore().getEntity('work', id)
                .then(row => !!row && row.cachedAt > before)""",
            arg=[work_id, cached_at], timeout=15000,
            message="the Work this page shows was dropped after its PDF save and never read again")

    def test_a_note_another_tab_sends_is_shown_saved_in_the_tab_that_wrote_it(self):
        server, page, context, work_id, ann_id = self.start_on_work()
        other = context.new_page()
        other.goto(page.url, wait_until="domcontentloaded")
        other.wait_for_selector(".cm-editor")
        # The writing tab never gets the sync lock, so only the other tab can send its row.
        page.evaluate("""() => {
            const locks = navigator.locks;
            window.__journeyLockRequest = locks.request;
            locks.request = function (name, options, callback) {
                return name === 'prks-sync' ? Promise.resolve(callback(null))
                    : window.__journeyLockRequest.apply(locks, arguments);
            };
            window.__journeyNoteEvents = [];
            prksSync.subscribe(event => {
                const type = event.acknowledged ? 'acknowledged' : event.relayed ? 'relayed' : null;
                const op = type && (event.acknowledged ? event.op : event.relayed.op);
                if (op && op.operation === 'SET_WORK_RESEARCH_NOTE') {
                    window.__journeyNoteEvents.push({ type, op_id: op.op_id, text: op.payload.text });
                }
            });
        }""")

        note = self.linked_note(ann_id, "Written here, sent from the other tab.")
        self.mark(page, "note sent elsewhere")
        self.write_note(page, note)
        page.locator(NOTE_STATUS, has_text="Waiting to sync").wait_for(timeout=10000)
        other.evaluate("() => prksSync.wake()")
        self.wait_server_note(other, work_id, note)
        page.locator(NOTE_STATUS, has_text="All changes saved").wait_for(timeout=30000)
        events = page.evaluate("() => window.__journeyNoteEvents")
        self.assertEqual([e["type"] for e in events if e["text"] == note], ["relayed"],
                         "the writing tab heard its row acknowledged only through the other tab")
        log = self.log(page)
        self.assertTrue(self.claims(log[self.since(log, "note sent elsewhere"):], "note"))
        self.assert_no_unproven_claim(log)
        page.evaluate("() => { navigator.locks.request = window.__journeyLockRequest; }")

        # The next edit builds on the revision the other tab's ACK named: it is not refused as stale.
        other.close()
        later = self.linked_note(ann_id, "Then revised in the tab that wrote it.")
        self.write_note(page, later)
        page.locator(NOTE_STATUS, has_text="All changes saved").wait_for(timeout=30000)
        self.assertEqual(self.server_note(server, work_id), later)
        self.assert_no_unproven_claim(self.log(page))

    def test_a_conflicting_edit_from_a_second_tab_is_never_shown_as_saved(self):
        server, page, context, work_id, ann_id = self.start_on_work()
        other = context.new_page()
        other.goto(page.url, wait_until="domcontentloaded")
        other.wait_for_selector(".cm-editor")
        other.wait_for_function("() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        # A tab that hears of the newer note takes it, so this one must not hear of it.
        other.route("**/notes-state", lambda route: route.abort())

        first = self.linked_note(ann_id, "The first tab's reading.")
        self.mark(page, "first tab")
        self.write_note(page, first)
        page.locator(NOTE_STATUS, has_text="All changes saved").wait_for(timeout=30000)
        self.assertEqual(self.server_note(server, work_id), first)

        second = self.linked_note(ann_id, "The second tab's older reading.")
        self.mark(other, "second tab")
        self.write_note(other, second)
        other.locator(NOTE_STATUS, has_text="Not saved: this note changed elsewhere.").wait_for(timeout=30000)
        self.assertEqual(self.server_note(server, work_id), first)
        log = self.log(other)
        since = self.since(log, "second tab")
        self.assertEqual(self.claims(log[since:], "note"), [])
        self.assert_no_unproven_claim(log)
        self.assert_no_unproven_claim(self.log(page))


class ResearchNoteReadingTests(_JourneyPage):
    """A note is read, linked and printed as a text (#2319, #2234, #2327)."""

    def preview(self, page):
        page.locator(".work-notes-editor-wrap .editor-toolbar button.preview").click()
        return page.locator(".work-notes-editor-wrap .editor-preview-active")

    def test_a_link_picked_from_the_list_follows_a_new_title(self):
        server, page, _context = self.start()
        work_id, target = server.ids["work_a"], server.ids["work_b"]
        title = server.ids["work_b_title"]
        self.open_work(page, work_id)
        self.write_note(page, "")
        page.locator(".cm-editor").click()
        page.keyboard.type("Compare [[" + title[:8].lower())
        page.locator(".cm-tooltip-autocomplete [role=option]", has_text=title).click()
        note = page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.value()")
        self.assertEqual(note.strip(), "Compare [[work:%s|%s]]" % (target, title))
        page.evaluate("() => prksFlushPendingWorkResearchNotes(prksGetFocusedTabContext())")
        self.wait_server_note(page, work_id, note)

        library_for(server).run(work_commands.update_metadata, target, {"title": "A title given later"})
        page.reload(wait_until="domcontentloaded")
        self.open_work(page, work_id)
        link = self.preview(page).get_by_role("link", name="A title given later")
        link.click()
        page.wait_for_function("id => decodeURIComponent(location.hash) === '#/works/' + id", arg=target)

    def printed(self, page):
        import pymupdf

        with pymupdf.open(stream=page.pdf(format="A4", print_background=True), filetype="pdf") as paper:
            corner = paper[0].get_pixmap().pixel(5, 5)
            return paper.page_count, "\n".join(str(sheet.get_text()) for sheet in paper), corner

    def test_paper_gets_the_whole_note_and_nothing_of_the_app(self):
        server, page, _context = self.start()
        page.emulate_media(color_scheme="dark")
        self.open_work(page, server.ids["work_a"])
        self.write_note(page, "# Reading\n\n" + "\n\n".join("Paragraph %d of the note." % n for n in range(1, 121)))
        sheets, text, corner = self.printed(page)
        self.assertGreater(sheets, 2)
        self.assertIn("Paragraph 1 of", text)
        self.assertIn("Paragraph 120 of", text)
        self.assertTrue(text.startswith(server.ids["work_a_title"]), text[:80])
        self.assertEqual([word for word in ("Folders", "Reminders", "New File", "Settings") if word in text], [])
        self.assertEqual(corner, (255, 255, 255))
        # The page is the reader's again.
        self.assertEqual(page.locator(".work-print").count(), 0)
        self.assertTrue(page.locator(".cm-editor").is_visible())

    def test_paper_gets_the_note_before_its_editor_started(self):
        server, page, _context = self.start()
        self.open_work(page, server.ids["work_a"])
        self.write_note(page, "Kept **on the server**.")
        page.evaluate("() => prksFlushPendingWorkResearchNotes(prksGetFocusedTabContext())")
        self.wait_server_note(page, server.ids["work_a"], "Kept **on the server**.")
        # The editor waits for the People list.
        page.route("**/api/persons*", lambda _route: None)
        page.reload(wait_until="domcontentloaded")
        page.locator(".work-detail").wait_for()
        text = self.printed(page)[1]
        self.assertEqual(page.locator(".cm-editor").count(), 0)
        self.assertIn("Kept on the server.", text)

    def test_paper_gets_only_the_focused_one_of_three_panes(self):
        server, page, _context = self.start()
        page.set_viewport_size({"width": 1700, "height": 900})
        page.evaluate("id => { prksNavigate('#/works/' + id); }", server.ids["work_a"])
        page.wait_for_selector(".cm-editor")
        for number, target in enumerate(("#/people/" + server.ids["person"], "#/folders/" + server.ids["folder"]), 1):
            page.evaluate("h => { prksNavigate(h, { target: 'tile' }); }", target)
            page.wait_for_function("n => document.querySelectorAll('.prks-workspace-canvas .prks-tile').length === n",
                                   arg=number + 1)
        page.locator(".prks-tile--focused h1, .prks-tile--focused h2", has_text=FOLDER_TITLE).first.wait_for()
        _sheets, text, _corner = self.printed(page)
        self.assertTrue(text.startswith(FOLDER_TITLE), text[:80])
        self.assertNotIn(server.ids["work_a_title"], text)
        self.assertNotIn("About", text)

    def test_the_look_of_the_preview_applies_at_once_and_stays_on_the_device(self):
        server, page, _context = self.start()
        self.open_work(page, server.ids["work_a"])
        self.write_note(page, "Čitanje. Љубав и њен ђак.")
        style = "e => { const s = getComputedStyle(e); return [parseFloat(s.fontSize), s.fontFamily.split(',')[0]]; }"
        before = self.preview(page).evaluate(style)
        look = page.locator(".prks-notes-look")
        if not look.is_visible():
            page.locator(".prks-notes-more").click()
        look.click()
        menu = page.get_by_role("group", name="Text of Live and the preview")
        menu.get_by_role("radio", name="Serif").check()
        menu.get_by_role("radio", name="Large").check()
        after = page.locator(".editor-preview-active").evaluate(style)
        self.assertEqual(after[1], "Georgia")
        self.assertGreater(after[0], before[0] * 1.1)
        self.assertEqual(page.locator(".editor-preview-side").evaluate(style), after)
        page.keyboard.press("Escape")
        self.assertFalse(menu.is_visible())

        page.reload(wait_until="domcontentloaded")
        self.open_work(page, server.ids["work_a"])
        self.assertEqual(page.locator(".editor-preview-active").evaluate(style), after)
        page.locator(".editor-toolbar button.live").click()
        self.assertEqual(page.locator(".note-live .cm-content").evaluate(style), after)


if __name__ == "__main__":
    unittest.main()
