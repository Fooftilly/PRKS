"""PG-C1 (#640) browser flows on the PostgreSQL Library.

Every server serves its Library through the facade and runs its embedded
worker. They are deterministic: each waits on an observable state
(an answer, a stored row, a rendered element), never on a sleep.

- Restore recovery: Settings backs the Library up (the worker writes the
  archive) and downloads it; a later rename and a change still queued in the
  browser are then undone by restoring that file through Settings. After the
  reload the page binds the new epoch, the rename is gone, and the queued
  change was never applied: it waits for review.
- Processing queue: upload by the picker and by drop, a duplicate warning,
  the preview frame, a draft edit at its revision, a single import that
  opens its Work, a batch import, and remove.
- PDF replacement: bytes that are not the viewer's own export remount the
  viewer from their key on the same page (ordinary saves keep it mounted).
- Research-ACK fence: a Research Note's ACK carries ``research_refs`` and
  fences the cached Research Graph; the Concept the note now names lists the
  Work once the worker's ``research.reindex_work`` has run.
- Work merge: after a merge through the API, from Work detail, or from an
  imported upload's duplicate warning, opening the merged-away id moves the
  route to the Work it was merged into.
- Metadata import (#1597): a small .bib file is previewed on the Processing
  page, its duplicate shown and kept out, and the chosen entries imported; a
  DOI lookup in the Work editor is reviewed, copied and saved. The lookup's
  answer is the server's recorded Crossref answer, served to the page, so no
  run reaches Crossref.
"""
from __future__ import annotations

import re
import json
import os
import shutil
import subprocess
import tempfile
import unittest
import zipfile

import psycopg

from tests.e2e import test_app as a
from tests.e2e import test_offline as o
from tests.e2e.fixtures import (
    CONCEPT_UNVISITED_NAME,
    MINIMAL_PDF,
    WORK_A_TITLE,
    open_library,
    seed_concepts_library,
    seed_library,
)
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from backend.storage.config import StorageConfig
from tests.acting_context import current_context
from tests.narrowing import require

GRAPH_CORE = "research-graph-core"


def load_tests(loader, standard_tests, pattern):
    if os.environ.get("PRKS_E2E") != "1":
        return unittest.TestSuite()
    return standard_tests


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


QUEUE_FOLDER_TITLE = "E2E Queue Folder"


def seed_queue_library(storage_root: str) -> dict:
    """seed_library plus one folder the queue can file an import into."""
    from backend.domain.organization import folder_commands
    ids = seed_library(storage_root)
    db = open_library(StorageConfig.for_testing(storage_root))
    ids["folder"] = folder_commands.create(db.database, current_context(), QUEUE_FOLDER_TITLE, "Imported Works land here.", None)
    return ids


def seed_marsh_folders(storage_root: str) -> dict:
    """seed_queue_library plus seven folders, two of them a "Marsh" under different parents."""
    from backend.domain.organization import folder_commands
    ids = seed_queue_library(storage_root)
    db = open_library(StorageConfig.for_testing(storage_root))

    def create(title, parent=None):
        return folder_commands.create(db.database, current_context(), title, "", parent)

    north, south = create("North"), create("South")
    ids["north_marsh"] = create("Marsh", north)
    ids["south_marsh"] = create("Marsh", south)
    for title in ("Archive", "Drafts", "Letters"):
        create(title)
    return ids


def _start(test, seed_fn, service_workers="block", extra_env=None):
    server = AppServer(seed_fn=seed_fn, extra_env=extra_env)
    test.addCleanup(server.stop_later)
    server.start()
    page, context, collector = open_app_page(_BROWSER, server.origin, service_workers=service_workers)
    test.addCleanup(context.close)
    test.addCleanup(lambda: test.assertEqual(collector.pageerrors, []))
    return server, page, context


_API = """
    async ({ method, path, body }) => {
        const headers = { 'Content-Type': 'application/json' };
        if (method !== 'GET') {
            Object.assign(headers, await prksLibraryEpochHeaders(), { 'PRKS-Request-Key': crypto.randomUUID() });
        }
        const res = await fetch(path, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
        let data = null;
        try { data = await res.json(); } catch (_) {}
        return { status: res.status, body: data };
    }
"""


def _api(page, method, path, body=None):
    return page.evaluate(_API, {"method": method, "path": path, "body": body})


class RestoreRecoveryTests(unittest.TestCase):
    QUEUED = "Typed after the backup"
    RENAMED = "Renamed after the backup"

    def open_settings_backup(self, page):
        page.locator("button.settings-btn").click()
        page.locator("#prks-settings-tab-backup").click()
        page.locator("#prks-backup-download-btn").wait_for()

    def test_a_deleted_file_comes_back_from_a_backup_and_newer_work_stays(self):
        server, page, _context = _start(self, seed_queue_library)
        work, kept, folder = server.ids["work_a"], server.ids["work_b"], server.ids["folder"]
        page.wait_for_function("() => !!window.prksSync && !!window.prksBrowserScope")
        page.evaluate("() => prksBrowserScope.resolve()")
        filed = _api(page, "POST", f"/api/folders/{folder}/works", {"work_id": work})
        self.assertEqual(filed["status"], 200, filed)
        self.open_settings_backup(page)
        with page.expect_download(timeout=120000) as download_info:
            page.locator("#prks-backup-download-btn").click()
        archive = os.path.join(server.storage_root, os.pardir, "downloaded.prks-backup")
        download_info.value.save_as(archive)
        page.keyboard.press("Escape")

        # The file is deleted here while another device shows it, and other work goes on.
        other, other_context, _collector = open_app_page(_BROWSER, server.origin, service_workers="block")
        self.addCleanup(other_context.close)
        other.evaluate("(hash) => { void prksNavigate(hash); }", f"#/folders/{folder}")
        other.get_by_role("link", name=WORK_A_TITLE).first.wait_for()
        page.evaluate("(id) => prksDeleteWorkDurably(id)", work)
        wait_for_async(page, "async (id) => (await fetch('/api/works/' + id)).status === 404", arg=work,
                       message="the file was never deleted")
        self.assertEqual(_api(page, "PATCH", f"/api/works/{kept}", {"title": self.RENAMED})["status"], 200)
        page.evaluate("(hash) => { void prksNavigate(hash); }", f"#/folders/{folder}")
        page.get_by_role("heading", name=QUEUE_FOLDER_TITLE).first.wait_for()
        self.assertEqual(page.get_by_role("link", name=WORK_A_TITLE).count(), 0)

        self.open_settings_backup(page)
        page.locator("#prks-backup-file-input").set_input_files(archive)
        page.locator("#prks-backup-verify-btn").click()
        page.locator("#prks-backup-open-btn").click(timeout=60000)
        dialog = page.get_by_role("dialog", name="Bring back from this backup")
        page.wait_for_function("() => document.activeElement?.id === 'prks-bring-back-search'")
        dialog.get_by_role("radio", name="Missing (1)").wait_for()
        dialog.get_by_role("radio", name="Everything").check()
        dialog.locator("[data-entry-state='older']", has_text="In your library, changed since").first.wait_for()
        dialog.get_by_role("radio", name="Missing (1)").check()
        page.keyboard.press("Tab")
        dialog.get_by_role("checkbox", name=WORK_A_TITLE).press("Space")
        dialog.get_by_text("Comes back: 1 file.").wait_for()
        dialog.get_by_role("button", name="Bring back", exact=True).press("Enter")
        dialog.get_by_text("Back in your library: 1 file.").wait_for(timeout=60000)
        page.wait_for_function("() => !!document.activeElement.closest('#prks-bring-back-modal')")
        page.keyboard.press("Escape")

        # The open page shows it again by itself, and the other device does on its next read.
        page.get_by_role("link", name=WORK_A_TITLE).first.wait_for(state="attached")
        other.reload()
        other.get_by_role("link", name=WORK_A_TITLE).first.wait_for()
        other.evaluate("(hash) => { void prksNavigate(hash); }", f"#/works/{work}")
        other.wait_for_function("(id) => prksGetFocusedTabContext()?.getEntity('work')?.id === id", arg=work)
        self.assertEqual(_api(page, "GET", f"/api/works/{kept}")["body"]["title"], self.RENAMED)

    def test_a_restore_through_settings_undoes_later_changes_and_holds_queued_ones(self):
        server, page, context = _start(self, seed_queue_library)
        work_id = server.ids["work_a"]
        page.wait_for_function("() => !!window.prksSync && !!window.prksBrowserScope")
        page.evaluate("() => prksBrowserScope.resolve()")
        self.assertEqual(page.evaluate("() => prksBrowserScope.pageEpoch()"), "1")

        # Back up through Settings: the worker writes and verifies the archive.
        self.open_settings_backup(page)
        with page.expect_download(timeout=120000) as download_info:
            page.locator("#prks-backup-download-btn").click()
        # The file is named after the Library and the time here, and the page says when it was made.
        self.assertRegex(download_info.value.suggested_filename, r"^.*\S \d{4}-\d{2}-\d{2} \d{4}\.prks-backup$")
        page.locator("#prks-backup-download-status", has_text="Your browser downloads it now").wait_for()
        page.locator("#prks-backup-last", has_text="Last backup: ").wait_for()
        archive = os.path.join(server.storage_root, os.pardir, "downloaded.prks-backup")
        download_info.value.save_as(archive)
        self.assertGreater(os.path.getsize(archive), 0)
        page.keyboard.press("Escape")

        # After the backup: a rename the server applies, and a change still queued.
        renamed = _api(page, "PATCH", "/api/works/%s" % work_id, {"title": self.RENAMED})
        self.assertEqual(renamed["status"], 200, renamed)
        page.route("**/api/sync/operations",
                   lambda route: route.fulfill(status=503, content_type="application/json", body="{}"))
        queued = page.evaluate(
            """async ({ workId, text }) => {
                const op = await prksSync.store.saveWorkNote(workId, 'SET_WORK_PRIVATE_NOTE', text, { value: '', revision: 0 });
                prksSync.changed();
                return op.op_id;
            }""",
            {"workId": work_id, "text": self.QUEUED},
        )
        wait_for_async(
            page,
            "async (id) => (await prksSync.store.listOperations()).some((r) => r.op_id === id && r.attempt_count >= 1)",
            arg=queued, message="the queued change was never attempted")

        # Restore the downloaded file through Settings. The page reloads itself.
        self.open_settings_backup(page)
        page.locator("#prks-backup-file-input").set_input_files(archive)
        page.locator("#prks-backup-verify-btn").click()
        page.locator("#prks-backup-verified-panel:not(.hidden)").wait_for(timeout=60000)
        self.assertIn("Backup verified", page.locator("#prks-backup-restore-status").inner_text())
        page.locator("#prks-backup-restore-btn").click()
        page.locator("#prks-restore-confirm-modal:not(.hidden)").wait_for()
        # Both libraries stand side by side, and what the restore undoes is named.
        compared = page.locator("#prks-restore-compare dd")
        compared.first.wait_for()
        now, backup = compared.all_inner_texts()
        self.assertIn("Last change: ", now)
        self.assertIn("Made: ", backup)
        self.assertEqual(now.split(". ")[0], backup.split(". ")[0], "the same records in both")
        self.assertIn("Everything changed after ", page.locator("#prks-restore-loss").inner_text())
        with page.expect_download(timeout=120000) as second:
            page.locator("#prks-restore-backup-download-btn").click()
        second.value.delete()
        page.locator("#prks-restore-confirm-input").fill("RESTORE")
        with page.expect_navigation(timeout=120000):
            page.locator("#prks-restore-confirm-submit:not([disabled])").click()

        # The new page names the backup in a dialog, which a screen reader announces.
        done = page.get_by_role("alertdialog", name="Library restored")
        done.wait_for()
        self.assertRegex(done.inner_text(), r"in the backup from .*\d{4}")
        self.assertIn(backup.split(". ")[0], done.inner_text())
        page.wait_for_function("() => document.activeElement?.id === 'prks-modal-confirm-ok'")
        done.get_by_role("button", name="OK").click()
        done.wait_for(state="hidden")
        self.assertIsNone(page.evaluate("() => sessionStorage.getItem('prks.restoreResult.v1')"))

        # The reloaded page binds the restored Library's epoch.
        page.wait_for_function("() => !!window.prksSync && !!window.prksBrowserScope")
        page.evaluate("() => prksBrowserScope.resolve()")
        self.assertEqual(page.evaluate("() => prksBrowserScope.pageEpoch()"), "2")
        # Sync stays held until the page has bound the new epoch: a retry
        # before the restore could otherwise deliver the queued change.
        page.unroute("**/api/sync/operations")
        work = _api(page, "GET", "/api/works/%s" % work_id)
        self.assertEqual(work["status"], 200, work)
        self.assertEqual(work["body"]["title"], WORK_A_TITLE, "the rename after the backup is gone")

        # The change queued before the restore is never sent: it waits for review.
        wait_for_async(
            page,
            """async (id) => {
                await prksSync.wake();
                const queued = await prksSync.store.listOperations();
                const restored = await prksSync.store.listRestored();
                return queued.length === 0 && restored.some((r) => r.op_id === id);
            }""",
            arg=queued, timeout=30000, message="the change from before the restore never reached review")
        notes = _api(page, "GET", "/api/works/%s" % work_id)["body"].get("private_notes")
        self.assertNotEqual(notes, self.QUEUED, "the queued change was applied to the restored Library")

        # Its text is offered in the review-only list in Settings -> Diagnostics.
        page.locator("button.settings-btn").click()
        page.locator("#prks-settings-tab-diagnostics").click()
        panel = page.locator("#prks-settings-panel-diagnostics")
        panel.locator("#prks-offline-cache-refresh-btn").click()
        row = panel.locator('[data-prks-role="restored-change"]')
        row.wait_for(timeout=20000)
        self.assertIn(self.QUEUED, row.inner_text())
        self.assertIn("before this library was restored",
                      panel.locator('[data-prks-role="restored-changes-heading"]').inner_text())
        row.get_by_role("button", name="Copy text", exact=True).wait_for()


class ProcessingQueueTests(unittest.TestCase):
    def open_queue(self, page):
        page.evaluate("h => prksNavigate(h)", "#/processing-files")
        page.locator("[data-prks-processing-queue]").wait_for()
        page.locator("[data-processing-list]").wait_for()

    def card(self, page, filename):
        return page.locator("[data-processing-item-id]", has_text=filename)

    def review(self, page, filename):
        card = self.card(page, filename).first
        card.wait_for(state="attached")
        if not card.is_visible():
            page.locator("[data-processing-row] .prks-btn", has_text=filename).first.click()
        card.wait_for()
        return card

    def drop(self, page, filename, data):
        page.evaluate(
            """({ name, bytes }) => {
                const transfer = new DataTransfer();
                transfer.items.add(new File([new Uint8Array(bytes)], name, { type: 'application/pdf' }));
                const zone = document.querySelector('[data-prks-processing-queue]');
                zone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }));
                zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
            }""",
            {"name": filename, "bytes": list(data)},
        )

    def test_narrow_processing_header(self):
        _server, page, _context = _start(self, seed_queue_library)
        page.set_viewport_size({"width": 320, "height": 720})
        self.open_queue(page)
        page.locator("[data-processing-empty]").wait_for()
        header = page.locator(".prks-processing-head")

        def check_layout(compact):
            layout = header.evaluate("""head => {
                const title = head.querySelector('h1').getBoundingClientRect();
                const buttons = [...head.querySelectorAll('button')];
                return {
                    titleWidth: title.width,
                    overflow: head.scrollWidth - head.clientWidth,
                    besideTitle: buttons.every(b => b.getBoundingClientRect().top < title.bottom),
                    usable: buttons.length === 2 && buttons.every(b =>
                        b.offsetHeight >= 44 && b.offsetWidth >= 44 && b.scrollWidth <= b.clientWidth),
                };
            }""")
            self.assertGreaterEqual(layout["titleWidth"], 160, layout)
            self.assertEqual(layout["overflow"], 0, layout)
            self.assertEqual(layout["besideTitle"], compact, layout)
            self.assertTrue(layout["usable"], layout)

        header.locator("[data-processing-refresh] svg").wait_for()
        header.locator("[data-processing-upload] svg").wait_for()
        check_layout(compact=True)

        page.evaluate("() => window.prksI18n.setPreference('en-XA')")
        header.locator("h1", has_text="⟦").wait_for()
        header.locator(".prks-btn__icon").evaluate_all("icons => icons.forEach(icon => icon.replaceChildren())")
        with self.subTest(state="missing icons"):
            check_layout(compact=False)

        # Hold both real requests so the two expanded busy labels coexist.
        held = []
        page.route("**/api/processing-items*", lambda route: held.append(route))
        try:
            header.locator("[data-processing-refresh]").click()
            page.locator("[data-processing-picker]").set_input_files(
                {"name": "archive.pdf", "mimeType": "application/pdf", "buffer": MINIMAL_PDF.read_bytes()})
            header.locator('[data-processing-refresh][aria-busy="true"]').wait_for()
            header.locator('[data-processing-upload][aria-busy="true"]').wait_for()
            with self.subTest(state="refreshing and uploading"):
                check_layout(compact=False)
        finally:
            page.unroute("**/api/processing-items*")
            for route in held:
                route.continue_()
        self.review(page, "archive.pdf")

    def test_upload_preview_edit_import_and_remove(self):
        from playwright.sync_api import expect

        server, page, context = _start(self, seed_queue_library)
        pdf = MINIMAL_PDF.read_bytes()
        # Distinct bytes per file, so only the one the test means is a duplicate.
        first = pdf
        second = pdf + b"\n% second\n"
        third = pdf + b"\n% third\n"
        self.open_queue(page)
        page.locator("[data-processing-empty]").wait_for()

        # Upload by the picker: two files, one request each.
        page.locator("[data-processing-picker]").set_input_files([
            {"name": "queue-one.pdf", "mimeType": "application/pdf", "buffer": first},
            {"name": "queue-two.pdf", "mimeType": "application/pdf", "buffer": second},
        ])
        self.review(page, "queue-one.pdf")
        self.review(page, "queue-two.pdf")
        uploads = page.locator("[data-processing-uploads]")
        self.assertEqual(uploads.locator("li", has_text="Added to the queue.").count(), 2)

        # Upload by drop: the same bytes as queue-one.pdf are warned about, not refused.
        self.drop(page, "queue-three.pdf", third)
        self.review(page, "queue-three.pdf")
        self.drop(page, "queue-one-again.pdf", first)
        uploads.locator('li[data-processing-upload-state="done"]', has_text="queue-one-again.pdf").wait_for()
        self.assertIn("queue-one.pdf", uploads.inner_text())
        self.review(page, "queue-one-again.pdf")

        # A failed upload shows its message and never an item.
        page.route("**/api/processing-items", lambda route: route.fulfill(
            status=415, content_type="application/json",
            body=json.dumps({"error": "PROCESSING_NOT_A_PDF", "code": "PROCESSING_NOT_A_PDF",
                             "message": "The upload is not a PDF."}))
            if route.request.method == "POST" else route.fallback())
        page.locator("[data-processing-picker]").set_input_files(
            {"name": "queue-refused.pdf", "mimeType": "application/pdf", "buffer": pdf + b"\n% refused\n"})
        uploads.locator('li[data-processing-upload-state="failed"]', has_text="The upload is not a PDF.").wait_for()
        page.unroute("**/api/processing-items")
        self.assertEqual(self.card(page, "queue-refused.pdf").count(), 0)

        # Progress: a held upload shows its bar before the item appears.
        release = []
        page.route("**/api/processing-items", lambda route: release.append(route)
                   if route.request.method == "POST" else route.fallback())
        page.locator("[data-processing-picker]").set_input_files(
            {"name": "queue-progress.pdf", "mimeType": "application/pdf", "buffer": pdf + b"\n% progress\n"})
        uploads.locator('li[data-processing-upload-state="sending"] [data-processing-upload-progress]').wait_for()
        self.assertEqual(self.card(page, "queue-progress.pdf").count(), 0, "an item showed before the upload ended")
        for _ in range(200):  # each round trip lets Playwright run the pending route handler
            if release:
                break
            page.evaluate("() => 0")
        self.assertEqual(len(release), 1, "the upload never reached the held route")
        release[0].continue_()
        page.unroute("**/api/processing-items")
        self.review(page, "queue-progress.pdf")
        self.card(page, "queue-progress.pdf").locator("[data-processing-remove]").click()
        page.get_by_role("button", name="Delete queued file", exact=True).click()
        self.card(page, "queue-progress.pdf").wait_for(state="detached")

        # The PDF opens by itself beside the form: read-only, from the uploaded bytes.
        with page.expect_response(lambda r: "/api/processing-items/" in r.url and r.url.endswith("/pdf")) as preview:
            one = self.review(page, "queue-one.pdf")
        self.assertIn(preview.value.status, (200, 206))
        one.locator('[data-processing-preview-host] .prks-pdf-page').first.wait_for(timeout=30000)
        self.assertEqual(one.locator("[data-processing-preview-error]").count(), 0)

        # Draft edit at its revision, kept across a reload.
        drafted = next(item for item in _api(page, "GET", "/api/processing-items")["body"]["items"]
                       if item["original_filename"] == "queue-one.pdf")
        one.locator('[data-field="title"]').fill("Queue One Title")
        one.locator('[data-field="year"]').fill("2001")
        one.locator('[data-field="target_folder_id"]').click()
        one.locator(f'[data-folder-option="{server.ids["folder"]}"]').click()
        status = one.locator("[data-processing-save-status]")
        self.assertIn("Unsaved changes", status.inner_text())
        with page.expect_response(lambda r: r.request.method == "PATCH" and "/api/processing-items/" in r.url) as saved:
            one.locator("[data-processing-save]").click()
        status.filter(has_text="Draft saved.").wait_for()
        self.assertEqual(saved.value.status, 200)
        self.assertEqual(saved.value.json()["revision"], drafted["revision"] + 1)
        self.assertEqual(saved.value.json()["draft"]["target_folder_id"], server.ids["folder"])
        page.reload()
        self.open_queue(page)
        one = self.review(page, "queue-one.pdf")
        one.wait_for()
        self.assertEqual(one.locator('[data-field="title"]').input_value(), "Queue One Title")

        # Single import: its row says so with a link to the Work, and the next file opens for its title.
        one.locator("[data-processing-import]").click()
        page.locator('[data-field="title"]:focus').wait_for()
        gone = page.locator("[data-processing-departure]", has_text="Imported “Queue One Title”.")
        expect(gone).to_be_in_viewport()
        link = gone.get_by_role("link")
        expect(page.locator("[data-processing-activity-status]")).to_contain_text("Imported “Queue One Title”.")
        self.assertEqual(self.card(page, "queue-one.pdf").count(), 0)
        work_id = link.get_attribute("href").rsplit("/", 1)[-1]
        work = _api(page, "GET", "/api/works/%s" % work_id)
        self.assertEqual((work["status"], work["body"]["title"], work["body"]["year"]), (200, "Queue One Title", "2001"))

        # Batch import: two selected items without a title, a result each under the name the card showed.
        for name in ("queue-two.pdf", "queue-three.pdf"):
            queued = self.review(page, name)
            expect(queued).to_contain_text("“%s”" % name.removesuffix(".pdf"))
            page.locator("[data-processing-row]", has_text=name).get_by_role("checkbox").check()
        page.locator("[data-processing-import-selected]").click()
        page.locator("[data-processing-departure]", has_text="Imported 2 files").wait_for()
        page.locator('[data-field="title"]:focus').wait_for()
        page.locator("[data-activity-imported]").click()
        for title in ("queue-three", "queue-two"):
            page.locator("[data-processing-imported] a", has_text="Imported “%s”." % title).wait_for()
        self.assertEqual(self.card(page, "queue-two.pdf").count(), 0)

        # Remove the duplicate: it is gone from the queue, also after a reload.
        self.card(page, "queue-one-again.pdf").locator("[data-processing-remove]").click()
        page.get_by_role("button", name="Delete queued file", exact=True).click()
        self.card(page, "queue-one-again.pdf").wait_for(state="detached")
        page.reload()
        self.open_queue(page)
        page.locator("[data-processing-empty]").wait_for()
        listed = _api(page, "GET", "/api/processing-items")
        self.assertEqual((listed["status"], listed["body"]["items"]), (200, []))


    def test_a_dirty_card_warns_before_the_page_unloads(self):
        """#621: a reload or tab close dropped unsaved card edits without a warning."""
        server, page, context = _start(self, seed_queue_library)
        page.set_viewport_size({"width": 320, "height": 720})
        self.open_queue(page)
        page.locator("[data-processing-picker]").set_input_files([
            {"name": "queue-guard.pdf", "mimeType": "application/pdf", "buffer": MINIMAL_PDF.read_bytes()},
        ])
        card = self.card(page, "queue-guard.pdf")
        card.wait_for()
        title = card.locator('[data-field="title"]')
        painted = title.input_value()
        title.fill("Typed, not saved")
        card.locator("[data-processing-save-status]").filter(has_text="Unsaved changes").wait_for()
        # Keep every action within reach even with the longer Save and import label.
        actions = card.locator(".prks-processing-card__actions")
        self.assertEqual(actions.get_by_role("button").count(), 3)
        self.assertTrue(actions.evaluate("""row => {
            const box = row.getBoundingClientRect();
            return [...row.querySelectorAll('button')].every(button => {
                const r = button.getBoundingClientRect();
                return r.left >= box.left && r.right <= box.right && r.top === box.top
                    && r.width >= 44 && r.height >= 44;
            });
        }"""))
        with page.expect_event("dialog", timeout=10000) as prompt:
            page.close(run_before_unload=True)
        self.assertEqual(prompt.value.type, "beforeunload")
        prompt.value.dismiss()
        self.assertFalse(page.is_closed())
        self.assertEqual(title.input_value(), "Typed, not saved")

        # Typed back to the saved draft, the card is clean and the page closes without asking.
        title.fill(painted)
        card.locator("[data-processing-save-status]").filter(has_text="Unsaved changes").wait_for(state="detached")
        dialogs = []
        page.on("dialog", lambda dialog: (dialogs.append(dialog.type), dialog.dismiss()))
        with page.expect_event("close", timeout=10000):
            page.close(run_before_unload=True)
        self.assertEqual(dialogs, [])

    def test_folder_find_names_equal_titles_apart_and_keeps_save_in_place(self):
        server, page, _context = _start(self, seed_marsh_folders)
        page.set_viewport_size({"width": 390, "height": 1600})
        self.open_queue(page)
        pdf = MINIMAL_PDF.read_bytes()
        page.locator("[data-processing-picker]").set_input_files([
            {"name": "marsh-one.pdf", "mimeType": "application/pdf", "buffer": pdf},
            {"name": "marsh-two.pdf", "mimeType": "application/pdf", "buffer": pdf + b"\n% two\n"},
        ])
        one = self.review(page, "marsh-one.pdf")
        folder = one.locator('[data-field="target_folder_id"]')
        find = one.locator("[data-processing-folder-query]")
        matches = one.locator("[data-folder-option]")

        folder.click()
        find.fill("south")
        self.assertEqual(matches.all_inner_texts(), ["South", "Marsh\nSouth"])
        matches.first.click(button="right")
        self.assertEqual(folder.get_attribute("value"), "", "a secondary click picked a folder")
        self.assertTrue(find.evaluate("element => element === document.activeElement"))
        page.keyboard.press("Escape")
        find.wait_for(state="detached")
        self.assertTrue(folder.evaluate("element => element === document.activeElement"))

        folder.click()
        find.fill("marsh")
        self.assertEqual(matches.all_inner_texts(), ["Marsh\nNorth", "Marsh\nSouth"])
        find.press("ArrowDown")
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Enter")
        self.assertEqual(folder.inner_text().split(), ["Marsh", "South"])
        self.assertTrue(folder.evaluate("element => element === document.activeElement"))

        # One real click on Save while the matches are open saves the draft. The
        # tall window keeps the page unscrolled, so scroll anchoring cannot hide a shift.
        folder.click()
        find.fill("ar")
        matches.first.wait_for()
        status = one.locator("[data-processing-save-status]")
        self.assertIn("Unsaved changes", status.inner_text())
        with page.expect_response(lambda r: r.request.method == "PATCH" and "/api/processing-items/" in r.url) as saved:
            one.locator("[data-processing-save]").click()
        status.filter(has_text="Draft saved.").wait_for()
        self.assertEqual(saved.value.json()["draft"]["target_folder_id"], server.ids["south_marsh"])

        two = self.review(page, "marsh-two.pdf")
        two.get_by_role("button", name="Use Marsh again South").click()
        self.assertEqual(two.locator('[data-field="target_folder_id"]').get_attribute("value"), server.ids["south_marsh"])

    def test_ctrl_f_opens_find_in_the_preview(self):
        server, page, context = _start(self, seed_queue_library)
        self.open_queue(page)
        page.locator("[data-processing-picker]").set_input_files([
            {"name": "queue-find.pdf", "mimeType": "application/pdf", "buffer": MINIMAL_PDF.read_bytes()},
        ])
        card = self.card(page, "queue-find.pdf")
        card.wait_for()
        host = card.locator("[data-processing-preview-host]")
        host.locator(".prks-pdf-page").first.wait_for(timeout=30000)
        query = host.locator('[data-prks-role="pdf-search-query"]')

        host.locator('[aria-label="Page number"]').focus()
        page.keyboard.press("Control+f")
        page.evaluate("() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))")
        self.assertFalse(query.is_visible())

        host.locator(".prks-pdf-page").first.click(position={"x": 20, "y": 20})
        page.keyboard.press("Control+f")
        query.wait_for(state="visible")
        self.assertTrue(query.evaluate("(el) => el === document.activeElement"))
        query.press("Escape")
        host.locator('[data-prks-role="pdf-search"]').wait_for(state="hidden")


def _described_pdf(title, author, lines=()):
    """A PDF with real text and document information."""
    import pymupdf

    with pymupdf.open() as doc:
        page = doc.new_page()
        for at, line in enumerate(lines):
            page.insert_text((72, 120 + 60 * at), line, fontsize=24)
        doc.set_metadata({"title": title, "author": author})
        return doc.tobytes()


class PdfDetailsTests(unittest.TestCase):
    """What a PDF says about itself fills the empty fields (#430, #2246)."""

    def test_a_file_is_reviewed_beside_its_pdf(self):
        from playwright.sync_api import expect

        _server, page, _context = _start(self, seed_queue_library)
        page.set_viewport_size({"width": 1280, "height": 800})
        page.evaluate("h => prksNavigate(h)", "#/processing-files")
        page.locator("[data-processing-picker]").set_input_files([
            {"name": "scan_1.pdf", "mimeType": "application/pdf",
             "buffer": _described_pdf("", "", ["Harbour records", "Ana Marin"])},
            {"name": "scan_2.pdf", "mimeType": "application/pdf",
             "buffer": _described_pdf("The tide tables", "Boris Kovac", ["Other words"])},
        ])
        rows = page.locator("[data-processing-row]")
        expect(rows.filter(has_text="scan_1.pdf")).to_contain_text("Harbour records")
        expect(rows.filter(has_text="scan_2.pdf")).to_contain_text("The tide tables")
        wait_for_async(page, """async () => [...document.querySelectorAll('[data-processing-picture] img')]
            .filter(img => img.complete && img.naturalWidth > 0).length === 2""")

        rows.filter(has_text="scan_1.pdf").locator(".prks-btn").click()
        card = page.locator("[data-processing-item-id]", has_text="scan_1.pdf")
        host = card.locator("[data-processing-preview-host]")
        host.locator(".prks-pdf-page").first.wait_for(timeout=30000)
        for action in ("import", "save", "remove"):
            expect(card.locator(f"[data-processing-{action}]")).to_be_in_viewport(ratio=1)

        # Mark the first line in the PDF and send it to the title.
        page_box = host.locator(".prks-pdf-page").first.bounding_box()
        scale = page_box["width"] / 595
        use = host.get_by_role("button", name="Use as title", exact=True)
        host.locator(".prks-pdf-page").first.dblclick(position={"x": 100 * scale, "y": 112 * scale})
        use.click()
        expect(card.locator('[data-field="title"]')).to_have_value("Harbour")

        # The keyboard takes a whole sentence, and Escape leaves that mode.
        reader = host.locator(".prks-pdf-viewport")
        reader.focus()
        page.keyboard.press("s")
        band = host.locator(".prks-pdf-sentence").first
        expect(band).to_be_visible()
        expect(use).to_have_count(0)
        page.keyboard.press("Enter")
        expect(use).to_be_focused()
        page.keyboard.press("Escape")
        expect(use).to_have_count(0)
        expect(band).to_be_visible()
        page.keyboard.press("Escape")
        expect(band).to_have_count(0)
        expect(use).to_have_count(0)

        card.locator("[data-processing-import]").click()
        after = page.locator("[data-processing-item-id]", has_text="scan_2.pdf")
        expect(after.locator('[data-field="title"]')).to_be_focused()
        expect(after.locator('[data-field="title"]')).to_have_value("The tide tables")
        expect(after.locator('[data-field="author_text"]')).to_have_value("Boris Kovac")
        after.locator("[data-processing-preview-host] .prks-pdf-page").first.wait_for(timeout=30000)
        expect(page.locator("[data-processing-departure]")).to_contain_text("Imported “Harbour”.")

        # Without room beside it the PDF is a tab, and the form keeps its text.
        page.set_viewport_size({"width": 390, "height": 844})
        after.locator('[data-field="title"]').fill("Typed")
        after.get_by_role("tab", name="PDF").click()
        after.locator("[data-processing-preview-host] .prks-pdf-page").first.wait_for(timeout=30000)
        after.locator("[data-processing-save]").click()
        expect(after.locator("[data-processing-save-status]")).to_have_text("Draft saved.")
        for action in ("import", "save", "remove"):
            expect(after.locator(f"[data-processing-{action}]")).to_be_in_viewport(ratio=1)
        after.get_by_role("tab", name="Details").click()
        expect(after.locator('[data-field="title"]')).to_have_value("Typed")
        expect(after.locator("[data-processing-import]")).to_be_in_viewport(ratio=1)

    def test_new_file_takes_the_details_from_the_pdf(self):
        from playwright.sync_api import expect

        _server, page, _context = _start(self, seed_queue_library)
        page.evaluate("() => window.openModal('work-modal')")
        title = page.locator("#work-title")

        def choose(name, *described):
            page.locator("#work-file").set_input_files(
                {"name": name, "mimeType": "application/pdf", "buffer": _described_pdf(*described)})

        choose("untitled1.pdf", "Microsoft Word - untitled1.doc", "")
        expect(title).to_have_value("untitled1")
        page.locator("#upload-pdf-change-btn").click()
        wait_for_async(page, """async () => {
            const res = await fetch('/api/processing-items');
            return (await res.json()).items.length === 0;
        }""")
        expect(title).to_have_value("")
        choose("scan_2.pdf", "The tide tables", "Boris Kovac")
        expect(title).to_have_value("The tide tables")
        expect(page.locator("#work-title-from-pdf")).to_have_text("Taken from the PDF. Check it.")
        expect(page.locator("#upload-roles-list")).to_contain_text("Boris Kovac")
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => location.hash.startsWith('#/works/')")
        work = _api(page, "GET", "/api/works/" + page.evaluate("() => location.hash.split('/').pop()"))["body"]
        self.assertEqual(work["title"], "The tide tables")
        self.assertEqual([role["last_name"] for role in work["roles"]], ["Kovac"])
        self.assertEqual(_api(page, "GET", "/api/processing-items")["body"]["items"], [])


class AlreadyHereTests(unittest.TestCase):
    """PRKS says that a file is in the library already, and the merge tells the two apart (#2245, #2261)."""

    PDF = _described_pdf("The tide tables", "Boris Kovac", ["Harbour records"])

    def _add(self, page, name="tide.pdf"):
        page.evaluate("() => window.openModal('work-modal')")
        page.locator("#work-modal[data-prks-dialog-ready]").wait_for()
        page.locator("#work-file").set_input_files({"name": name, "mimeType": "application/pdf", "buffer": self.PDF})

    def _create(self, page, before=""):
        page.locator("#save-work-btn").click()
        page.wait_for_function("was => location.hash.startsWith('#/works/') && !location.hash.endsWith(was || '#')", arg=before)
        return page.evaluate("() => location.hash.split('/').pop()")

    def test_the_same_pdf_is_named_before_create_and_merged_after_it(self):
        from playwright.sync_api import expect

        server, page, context = _start(self, seed_queue_library)
        self._add(page)
        expect(page.locator("#upload-roles-list")).to_contain_text("Boris Kovac")
        first = self._create(page)
        self._add(page, "again.pdf")
        same_file = page.locator('.prks-create-section--source [data-alike-match="file"]')
        expect(same_file).to_contain_text("This PDF is already in your library: The tide tables · Boris Kovac")
        with context.expect_page() as opened:
            same_file.get_by_role("link").click()
        self.assertTrue(opened.value.url.endswith("#/works/" + first), opened.value.url)
        opened.value.close()
        expect(page.locator("#work-title")).to_have_value("The tide tables")
        second = self._create(page, first)

        # The new file is the one that goes, until Swap.
        page.locator(f'[data-prks-added-anyway] [data-alike-merge="{first}"]').click()
        side = {name: page.locator(f'#work-merge-modal [data-merge-side="{name}"]') for name in ("target", "source")}
        expect(side["target"]).to_contain_text("ID: " + first)
        expect(side["source"]).to_contain_text("no notes · no highlights")
        here = page.locator("#work-merge-modal dt", has=page.locator("[data-merge-here]"))
        expect(here).to_contain_text("Remove")
        page.locator("[data-merge-swap]").click()
        expect(side["target"]).to_contain_text("ID: " + second)
        expect(here).to_contain_text("Keep")
        for decision in page.locator("#work-merge-modal fieldset[data-merge-choice]").all():
            decision.locator('input[value="source"]').check()
        page.locator("#work-merge-confirm-btn:not([disabled])").click()
        page.locator("#work-merge-modal.hidden").wait_for(state="attached")
        self.assertEqual(page.evaluate("() => location.hash"), "#/works/" + second)
        expect(page.locator("[data-prks-added-anyway]")).to_have_count(0)
        self.assertEqual(_api(page, "GET", "/api/works/" + first)["body"]["id"], second)

    def test_a_spelling_mistake_still_names_the_file_and_offline_the_form_stays_quiet(self):
        from playwright.sync_api import expect

        _server, page, context = _start(self, seed_queue_library)
        self._add(page)
        expect(page.locator("#upload-roles-list")).to_contain_text("Boris Kovac")
        self._create(page)
        page.evaluate("h => prksNavigate(h)", "#/processing-files")
        page.locator("[data-processing-picker]").set_input_files(
            {"name": "other.pdf", "mimeType": "application/pdf", "buffer": _described_pdf("", "", ["Another scan"])})
        card = page.locator("[data-processing-item-id]", has_text="other.pdf")
        card.locator('[data-field="author_text"]').fill("KOVÁC, Boris")
        card.locator('[data-field="title"]').fill("The tide tabels")
        note = card.locator('[data-alike-match="similar"]')
        expect(note).to_contain_text("Similar to a file you have: The tide tables")
        card.locator('[data-field="title"]').fill("The tide tables, part 2")
        expect(note).to_have_count(0)
        context.set_offline(True)
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")
        asked = []
        page.on("request", lambda request: request.url.endswith("/api/works/alike") and asked.append(request.url))
        card.locator('[data-field="title"]').fill("The tide tables")
        expect(card.locator("[data-alike-match]")).to_have_count(0)
        expect(card.locator("[data-processing-error]")).to_have_count(0)
        context.set_offline(False)
        expect(card.locator('[data-alike-match="same"]')).to_contain_text("The tide tables")
        self.assertEqual(len(asked), 1)


class WorkMergeRedirectTests(unittest.TestCase):
    def test_the_old_link_of_a_merged_work_opens_the_work_it_was_merged_into(self):
        server, page, context = _start(self, seed_library)
        source, target = server.ids["work_b"], server.ids["work_a"]
        page.wait_for_function("() => typeof prksMergedWorkTarget === 'function' && !!window.prksSync")
        preview = _api(page, "POST", "/api/works/%s/merge-preview" % source, {"target_work_id": target})
        self.assertEqual(preview["status"], 200, preview)
        merged = _api(page, "POST", "/api/works/%s/merge" % source, {
            "target_work_id": target, "plan_token": preview["body"]["plan_token"],
            "choices": {name: "target" for name in preview["body"]["choices"]}})
        self.assertEqual(merged["status"], 200, merged)

        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", source)
        page.wait_for_function("id => location.hash === '#/works/' + encodeURIComponent(id)", arg=target)
        page.wait_for_function("""id => {
            const projection = prksGetFocusedTabContext().getResource('workRouteProjection');
            return !!projection && projection.workId === id && projection.availability === 'ready';
        }""", arg=target)
        page.wait_for_function("""t => {
            const root = prksGetFocusedTabContext().root;
            const text = root ? root.innerText : '';
            return text.trim() !== '' && text.indexOf(t) !== -1;
        }""", arg=WORK_A_TITLE)

    def test_a_merge_from_work_detail_previews_confirms_and_the_old_link_opens_the_kept_file(self):
        server, page, context = _start(self, seed_library)
        source, target = server.ids["work_b"], server.ids["work_a"]
        page.wait_for_function("() => typeof window.prksOpenWorkMerge === 'function'")
        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", source)
        a._open_details_drawer_if_tiled(page)
        advanced = page.locator(".work-details-advanced")
        if advanced.get_attribute("open") is None:
            advanced.locator("summary").click()
        page.locator(".merge-work-btn").click()
        page.wait_for_selector("#work-merge-modal:not(.hidden)[data-prks-dialog-ready]")
        page.locator("#work-merge-target-search").fill(WORK_A_TITLE[:8])
        page.locator('#work-merge-target-results [data-work-id="%s"]' % target).click()
        summary = page.locator('[data-prks-role="work-merge-summary"]')
        summary.wait_for()
        self.assertIn(WORK_A_TITLE, summary.inner_text())
        for decision in page.locator("#work-merge-modal fieldset[data-merge-choice]").all():
            decision.locator('input[value="target"]').check()
        page.locator("#work-merge-confirm-btn:not([disabled])").click()
        page.wait_for_function("id => location.hash === '#/works/' + encodeURIComponent(id)", arg=target)
        page.wait_for_function("() => document.getElementById('work-merge-modal').classList.contains('hidden')")

        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", source)
        page.wait_for_function("id => location.hash === '#/works/' + encodeURIComponent(id)", arg=target)
        page.wait_for_function("""t => {
            const root = prksGetFocusedTabContext().root;
            const text = root ? root.innerText : '';
            return text.trim() !== '' && text.indexOf(t) !== -1;
        }""", arg=WORK_A_TITLE)


    def test_a_merge_from_a_duplicate_warning_keeps_the_listed_work_and_the_old_link_opens_it(self):
        server, page, context = _start(self, seed_library)
        target = server.ids["work_a"]
        page.wait_for_function("() => typeof window.prksOpenWorkMerge === 'function'")
        page.evaluate("h => prksNavigate(h)", "#/processing-files")
        page.locator("[data-processing-list]").wait_for()
        page.locator("[data-processing-picker]").set_input_files(
            [{"name": "dup-upload.pdf", "mimeType": "application/pdf", "buffer": MINIMAL_PDF.read_bytes()}])
        note = page.locator('[data-processing-uploads] li[data-processing-upload-state="done"]', has_text="dup-upload.pdf")
        note.locator('a[href="#/works/%s"]' % target).wait_for()
        self.assertEqual(note.locator("[data-processing-merge-into]").count(), 0)

        page.locator("[data-processing-item-id]", has_text="dup-upload.pdf").locator("[data-processing-import]").click()
        imported = page.locator("[data-processing-imported] a", has_text="Imported “dup-upload”.")
        imported.wait_for()
        source = imported.get_attribute("href").rsplit("/", 1)[-1]
        page.locator('[data-processing-alike="%s"] [data-processing-merge-into="%s"]' % (source, target)).click()
        page.wait_for_selector("#work-merge-modal:not(.hidden)[data-prks-dialog-ready]")
        summary = page.locator('[data-prks-role="work-merge-summary"]')
        summary.wait_for()
        self.assertIn(WORK_A_TITLE, summary.inner_text())
        self.assertEqual(page.locator("#work-merge-target-search").input_value(), WORK_A_TITLE)
        for decision in page.locator("#work-merge-modal fieldset[data-merge-choice]").all():
            decision.locator('input[value="target"]').check()
        page.locator("#work-merge-confirm-btn:not([disabled])").click()
        page.wait_for_function("id => location.hash === '#/works/' + encodeURIComponent(id)", arg=target)
        page.wait_for_function("() => document.getElementById('work-merge-modal').classList.contains('hidden')")

        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", source)
        page.wait_for_function("id => location.hash === '#/works/' + encodeURIComponent(id)", arg=target)
        page.wait_for_function("""t => {
            const root = prksGetFocusedTabContext().root;
            const text = root ? root.innerText : '';
            return text.trim() !== '' && text.indexOf(t) !== -1;
        }""", arg=WORK_A_TITLE)

    def test_a_merge_dialog_whose_tab_shows_another_work_sends_nothing(self):
        server, page, context = _start(self, seed_library)
        source, target = server.ids["work_b"], server.ids["work_a"]
        page.wait_for_function("() => typeof window.prksOpenWorkMerge === 'function'")
        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", target)
        page.wait_for_function("id => location.hash === '#/works/' + encodeURIComponent(id)", arg=target)
        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", source)
        page.wait_for_function("id => location.hash === '#/works/' + encodeURIComponent(id)", arg=source)
        a._open_details_drawer_if_tiled(page)
        advanced = page.locator(".work-details-advanced")
        if advanced.get_attribute("open") is None:
            advanced.locator("summary").click()
        page.locator(".merge-work-btn").click()
        page.wait_for_selector("#work-merge-modal:not(.hidden)[data-prks-dialog-ready]")
        sent = []
        page.on("request", lambda request: sent.append(request.url) if "/merge" in request.url else None)

        page.evaluate("id => { location.hash = '#/works/' + encodeURIComponent(id); }", target)
        page.wait_for_function("""id => {
            const ctx = prksGetFocusedTabContext();
            const work = ctx && ctx.getEntity('work');
            return location.hash === '#/works/' + encodeURIComponent(id) && !!work && work.id === id;
        }""", arg=target)
        page.evaluate("""id => {
            const row = document.querySelector('#work-merge-target-results [data-work-id="' + id + '"]');
            row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        }""", target)
        page.wait_for_function("() => document.getElementById('work-merge-modal').classList.contains('hidden')")
        self.assertEqual(sent, [])
        status = _api(page, "GET", "/api/works/%s" % source)
        self.assertEqual((status["status"], status["body"]["id"]), (200, source))


    def test_a_long_note_refused_because_its_file_was_merged_stays_recoverable(self):
        server, page, context = _start(self, seed_library)
        source, target = server.ids["work_b"], server.ids["work_a"]
        page.wait_for_function("() => typeof prksMergedWorkTarget === 'function' && !!window.prksSync")
        preview = _api(page, "POST", "/api/works/%s/merge-preview" % source, {"target_work_id": target})
        merged = _api(page, "POST", "/api/works/%s/merge" % source, {
            "target_work_id": target, "plan_token": preview["body"]["plan_token"],
            "choices": {name: "target" for name in preview["body"]["choices"]}})
        self.assertEqual(merged["status"], 200, merged)

        typed = "Offline reminder. " + "x" * 600 + " The end."
        op_id = page.evaluate("""async ({ workId, text }) => {
            await prksBrowserScope.resolve();
            const op = await prksSync.store.saveWorkNote(workId, 'SET_WORK_PRIVATE_NOTE', text, { value: '', revision: 0 });
            prksSync.changed();
            return op.op_id;
        }""", {"workId": source, "text": typed})
        wait_for_async(page, """async (id) => {
            await prksSync.wake();
            const row = (await prksSync.store.listOperations()).find((r) => r.op_id === id);
            return !!row && row.status === 'conflict' && row.server_result.code === 'WORK_MERGED';
        }""", arg=op_id, timeout=30000)

        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", source)
        page.wait_for_function("id => location.hash === '#/works/' + encodeURIComponent(id)", arg=target)

        page.locator("button.settings-btn").click()
        page.locator("#prks-settings-tab-diagnostics").click()
        panel = page.locator("#prks-settings-panel-diagnostics")
        panel.locator("#prks-offline-cache-refresh-btn").click()
        row = panel.locator('[data-prks-role="merged-change"]')
        row.wait_for(timeout=20000)
        self.assertEqual(row.get_by_role("link").count(), 1)
        self.assertNotIn(source, row.inner_text())
        self.assertEqual(row.locator('[data-prks-role="merged-change-target"]').get_attribute("href"),
                         "#/works/" + target)
        context.grant_permissions(["clipboard-read", "clipboard-write"], origin=server.origin)
        row.get_by_role("button", name="Copy text", exact=True).click()
        row.get_by_role("button", name="Copied", exact=True).wait_for()
        self.assertEqual(page.evaluate("() => navigator.clipboard.readText()"), typed)
        # Never on one click: the row is the only full copy of what was typed.
        row.get_by_role("button", name="Discard local change", exact=True).click()
        page.locator("#prks-modal-confirm:not(.hidden)", has_text="Discard this change?").wait_for()
        page.locator("#prks-modal-confirm-cancel").click()
        self.assertEqual(panel.locator('[data-prks-role="merged-change"]').count(), 1)
        # The kept file is already active. Even a same-route click must reveal it.
        row.locator('[data-prks-role="merged-change-target"]').click()
        page.locator('#settings-modal').wait_for(state='hidden')
        self.assertEqual(page.evaluate('location.hash'), '#/works/' + target)


class ResearchAckFenceTests(unittest.TestCase):
    """The ACK says the references are pending while the reindex is held (§8.4).

    The test holds the Work's reindex key (the advisory lock
    ``research.reindex_work`` takes first) in its own transaction, so the job
    cannot finish before the ACK is read; it then releases the key. No sleep
    decides anything.
    """

    def hold_reindex(self, server, work_id):
        conn = psycopg.connect(server.library.fixture_conninfo)
        conn.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended("
            "'prks.research_reindex:' || %s || ':' || %s, 0))",
            (str(server.library.library_id), str(work_id)),
        )
        self.addCleanup(conn.close)
        return conn

    def test_a_research_note_ack_is_pending_until_the_reindex_completes(self):
        server, page, context = _start(self, seed_concepts_library, service_workers="allow")
        ids = server.ids
        work_id = ids["work_a"]
        o._wait_sw_active(page)

        # Warm the cached Research Graph core snapshot.
        page.evaluate("h => prksNavigate(h)", "#/graph")
        page.wait_for_function("() => { const d = prksGetResearchGraphDebug(); return !!(d && d.cy); }")
        o._wait_entity_cached(page, GRAPH_CORE, "snapshot")
        before = o._domain_generation(page, GRAPH_CORE)

        acks = []

        def on_response(response):
            request = response.request
            if request.method == "POST" and request.url.endswith("/api/sync/operations") and response.status == 200:
                try:
                    body = response.json()
                except Exception:  # an unreadable answer is not an ACK
                    return
                if isinstance(body, dict) and isinstance(body.get("research_refs"), dict):
                    acks.append(body)

        page.on("response", on_response)

        # Name the Concept that no note mentioned yet, while its reindex is held.
        o._open_work_from_home(page, WORK_A_TITLE)
        held = self.hold_reindex(server, work_id)
        page.locator(".work-notes-editor-wrap .CodeMirror").first.click()
        page.keyboard.press("Control+A")
        page.keyboard.insert_text("Fenced research note.\n\n[[concept:%s]]\n" % CONCEPT_UNVISITED_NAME)
        page.evaluate("() => window.prksFlushPendingWorkResearchNotes(window.prksGetFocusedTabContext())")
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message="the Research Note was never acknowledged")
        page.locator('[data-prks-role="editor-status"]', has_text="All changes saved").wait_for()

        # The ACK: references pending, and the cached graph is fenced.
        self.assertEqual(len(acks), 1, acks)
        self.assertIs(acks[0]["research_refs"]["pending"], True, acks[0])
        page.wait_for_function("x => prksOfflineDomainGeneration(x[0]) > x[1]", arg=[GRAPH_CORE, before])
        o._wait_entity_uncached(page, GRAPH_CORE, "snapshot")
        held_refs = _api(page, "GET", "/api/works/%s" % work_id)["body"]["research_refs"]
        self.assertIs(held_refs["pending"], True, "the reindex finished while its key was held")

        # Release the reindex: the references settle and name the new Concept.
        held.commit()
        wait_for_async(
            page,
            """async (workId) => {
                const res = await fetch('/api/works/' + encodeURIComponent(workId));
                if (!res.ok) return false;
                const refs = (await res.json()).research_refs;
                return !!refs && refs.pending === false;
            }""",
            arg=work_id, timeout=60000, message="the references stayed pending after the reindex was released")
        refs = _api(page, "GET", "/api/works/%s" % work_id)["body"]["research_refs"]
        self.assertIn(ids["concept_unvisited"], json.dumps(refs["concepts"]), refs)
        self.assertNotIn(ids["concept_child"], json.dumps(refs["concepts"]), "the old mention stayed")

        # The Concept the note now names lists the Work.
        page.evaluate("h => prksNavigate(h)", "#/concepts/%s" % ids["concept_unvisited"])
        page.locator('a[href="#/works/%s"]' % work_id).first.wait_for()


class AddByIdentifierTests(unittest.TestCase):
    """A file known by its DOI or ISBN, without a PDF (#2344)."""

    FOUND = {
        "service": {"name": "Crossref", "host": "api.crossref.org"},
        "fields": {"title": "What the harbour remembers", "doc_type": "article", "author_text": "Marin, Ana; Kovac, Boris",
                   "journal": "The Coastal Review", "volume": "83", "issue": "4", "pages": "435", "year": "1974"},
    }

    def _lookups(self, page):
        asked = []

        def answer(route):
            body = json.loads(route.request.post_data or "{}")
            asked.append(body)
            route.fulfill(status=200, content_type="application/json", body=json.dumps({**self.FOUND, **body}))

        page.route("**/api/works/lookup", answer)
        return asked

    def _stored(self, page, count):
        wait_for_async(
            page,
            """async (count) => {
                await prksSync.wake();
                const works = await (await fetch('/api/works')).json();
                return works.filter(work => work.title === 'What the harbour remembers').length === count;
            }""",
            arg=count, timeout=30000, message="the file was not stored")

    def test_search_or_jump_adds_a_doi_once_and_opens_its_metadata(self):
        _server, page, _context = _start(self, seed_library)
        asked = self._lookups(page)

        def search(text):
            page.evaluate("() => { prksOpenCommandPalette(); }")
            page.locator("#prks-command-palette-input").fill(text)

        options = page.locator("#prks-command-palette-results [role=option]")
        search("https://doi.org/10.1000/tide")
        options.first.get_by_text("Look up this DOI").wait_for()
        self.assertEqual(asked, [])
        page.keyboard.press("Enter")
        options.first.get_by_text("Ana Marin, Boris Kovac · 1974 · The Coastal Review 83 (4), 435").wait_for()
        self.assertEqual(asked, [{"kind": "doi", "value": "10.1000/tide"}])
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Enter")
        page.wait_for_function(
            "() => { const f = document.getElementById('meta-journal'); return f && !f.disabled && f.value === 'The Coastal Review'; }",
            timeout=30000)
        self.assertEqual(page.locator("#meta-doi").input_value(), "10.1000/tide")
        self._stored(page, 1)
        work = page.url

        page.evaluate("h => { prksNavigate(h); }", "#/folders")
        page.locator(".prks-folder-library").wait_for()
        search("doi:10.1000/TIDE")
        page.locator("#prks-command-palette").get_by_text("In your library already", exact=True).first.wait_for()
        page.keyboard.press("Enter")
        page.wait_for_url(work)
        self.assertEqual(len(asked), 1)
        people = _api(page, "GET", "/api/persons")["body"]
        self.assertEqual(sum(person["last_name"] in ("Marin", "Kovac") for person in people), 2)

    def test_new_file_takes_an_isbn_and_creates_the_file_without_a_connection(self):
        _server, page, context = _start(self, seed_library)
        asked = self._lookups(page)
        page.evaluate("() => { openModal('work-modal'); }")
        page.locator("#work-source-address").fill("0-19-511789-1")
        page.locator("#work-source-address").press("Enter")
        page.locator("[data-identifier-found]").wait_for()
        self.assertEqual(asked, [{"kind": "isbn", "value": "9780195117899"}])
        self.assertEqual(page.locator("#work-title").input_value(), "What the harbour remembers")
        context.set_offline(True)
        page.locator("#save-work-btn").click()
        page.locator("h1", has_text="What the harbour remembers").wait_for()
        context.set_offline(False)
        self._stored(page, 1)

    def test_a_missing_connection_and_an_unknown_doi_say_different_things(self):
        _server, page, _context = _start(self, seed_library)
        page.route("**/api/works/lookup", lambda route: route.fulfill(
            status=404, content_type="application/json", body=json.dumps({"error": "no", "code": "LOOKUP_NOT_FOUND"})))
        page.evaluate("() => { prksOpenCommandPalette(); }")
        page.locator("#prks-command-palette-input").fill("10.1000/unknown")
        page.keyboard.press("Enter")
        palette = page.locator("#prks-command-palette-results")
        palette.get_by_text("Crossref does not know this DOI.").wait_for()
        page.keyboard.press("Enter")
        page.locator("#work-modal:not(.hidden) #work-identifier").wait_for()
        self.assertEqual(page.locator("#work-identifier").input_value(), "10.1000/unknown")
        page.unroute("**/api/works/lookup")
        page.route("**/api/works/lookup", lambda route: route.abort())
        page.locator("[data-identifier-look-up]").click()
        page.locator("[data-identifier-failure]", has_text="PRKS has no connection").wait_for()

    def test_a_reader_is_offered_no_look_up(self):
        _server, page, _context = _start(self, seed_library)
        page.evaluate("() => { window.prksLibraryReadOnly = () => true; prksOpenCommandPalette(); }")
        page.locator("#prks-command-palette-input").fill("10.1000/tide")
        page.locator("#prks-command-palette-results [role=option]").first.wait_for()
        self.assertEqual(page.locator("#prks-command-palette").get_by_text("Look up this DOI").count(), 0)


class BookOnPaperTests(unittest.TestCase):
    """A file that has only a paper copy (#2345)."""

    ISBN = "9780195117899"
    TITLE = "The harbour on paper"
    # A camera that shows the barcode of a book.
    CAMERA = """(isbn) => {
        const L = ['0001101','0011001','0010011','0111101','0100011','0110001','0101111','0111011','0110111','0001011'];
        const flip = bits => bits.replace(/./g, bit => bit === '1' ? '0' : '1');
        const PARITY = ['LLLLLL','LLGLGG','LLGGLG','LLGGGL','LGLLGG','LGGLLG','LGGGLL','LGLGLG','LGLGGL','LGGLGL'];
        const right = digit => flip(L[digit]);
        const even = digit => [...right(digit)].reverse().join('');
        const sides = PARITY[isbn[0]];
        const bits = '101' + [...isbn.slice(1, 7)].map((d, i) => sides[i] === 'L' ? L[d] : even(d)).join('')
            + '01010' + [...isbn.slice(7)].map(right).join('') + '101';
        navigator.mediaDevices.getUserMedia = async (wanted) => {
            window.__camera = { wanted, stopped: false };
            const canvas = document.createElement('canvas');
            canvas.width = 1280; canvas.height = 720;
            const draw = canvas.getContext('2d');
            const paint = () => {
                draw.fillStyle = '#fff'; draw.fillRect(0, 0, 1280, 720); draw.fillStyle = '#000';
                [...bits].forEach((bit, i) => { if (bit === '1') draw.fillRect(355 + i * 6, 210, 6, 300); });
            };
            paint();
            const timer = setInterval(paint, 100);
            const stream = canvas.captureStream(10);
            const track = stream.getVideoTracks()[0];
            const stop = track.stop.bind(track);
            track.stop = () => { clearInterval(timer); window.__camera.stopped = true; stop(); };
            return stream;
        };
    }"""

    def _new_book(self, page):
        page.locator("#prks-ribbon-create [aria-haspopup='menu']").click()
        page.locator("#prks-create-menu [data-create-id='new-book']").click()
        page.locator("#work-modal:not(.hidden) #work-copy-place").wait_for()

    def _stored(self, page, **fields):
        wait_for_async(
            page,
            """async ([title, fields]) => {
                await prksSync.wake();
                const works = await (await fetch('/api/works')).json();
                const row = works.find(work => work.title === title);
                if (!row) return false;
                const work = await (await fetch('/api/works/' + row.id)).json();
                return Object.entries(fields).every(([name, value]) => work[name] === value);
            }""",
            arg=[self.TITLE, fields], timeout=30000, message="the paper copy was not stored")

    def test_a_scanned_book_is_added_found_by_its_place_and_changed(self):
        import pymupdf
        from playwright.sync_api import expect

        server, page, _context = _start(self, seed_library)
        page.evaluate(self.CAMERA, self.ISBN)
        asked, outside, vendored = [], [], []

        def answer(route):
            body = json.loads(route.request.post_data or "{}")
            asked.append(body)
            route.fulfill(status=200, content_type="application/json", body=json.dumps({
                **body, "service": {"name": "Open Library", "host": "openlibrary.org"},
                "fields": {"title": self.TITLE, "doc_type": "book", "author_text": "Marin, Ana", "year": "1974"}}))

        def note(request):
            if request.url.startswith("http") and not request.url.startswith(server.origin):
                outside.append(request.url)
            if "/vendor/barcode-detector/" in request.url:
                vendored.append(request.url.rsplit("/", 1)[1].split("?")[0])

        page.on("request", note)
        page.route("**/api/works/lookup", answer)
        self._new_book(page)
        self.assertEqual(vendored, [])
        page.get_by_role("button", name="Scan the barcode").click()
        expect(page.locator("#work-title")).to_have_value(self.TITLE)
        self.assertEqual(asked, [{"kind": "isbn", "value": self.ISBN}])
        expect(page.locator("[data-isbn-scanner]")).to_have_count(0)
        self.assertEqual(page.evaluate("() => [window.__camera.stopped, !!window.__camera.wanted.audio]"), [True, False])
        self.assertEqual((outside, sorted(vendored)), ([], ["barcode-detector.js", "zxing_reader.wasm"]))

        page.locator("#work-copy-place").fill("Office, top shelf")
        page.locator("#work-borrowed-until").fill("31.02.2030")
        page.locator("#save-work-btn").click()
        expect(page.locator("#work-borrowed-until-error")).to_be_visible()
        page.locator("#work-borrowed-until").fill("28.02.2030")
        page.locator("#save-work-btn").click()
        expect(page.locator("[data-prks-work-pdf-empty]")).to_contain_text("On paper · Office, top shelf")
        self._stored(page, copy_kind="paper", copy_place="Office, top shelf", borrowed_until="2030-02-28", doc_type="book")
        expect(page.locator("#panel-content")).to_contain_text("Ana Marin")
        expect(page.locator("#panel-content .prks-work-folder-card")).to_contain_text("Uncategorized")

        page.evaluate("h => { prksNavigate(h); }", "#/search?copy_kind=paper&copy_place=OFFICE")
        page.locator(".prks-main-surface, main").get_by_text(self.TITLE).first.click()
        empty = page.locator("[data-prks-work-pdf-empty]")
        expect(empty).to_contain_text("Office, top shelf")
        with pymupdf.open() as doc:
            doc.new_page()
            scan = doc.tobytes()
        empty.locator("input[type='file']").set_input_files(
            {"name": "scan.pdf", "mimeType": "application/pdf", "buffer": scan})
        a._wait_pdf_viewer(page)
        self._stored(page, copy_kind="paper", copy_place="Office, top shelf")
        a._open_details_drawer_if_tiled(page)
        page.locator("#panel-content button", has_text="Edit metadata").click()
        page.locator("#meta-copy-kind").uncheck()
        expect(page.locator("#meta-copy-place")).to_have_count(0)
        page.locator("#save-work-metadata-btn").click()
        self._stored(page, copy_kind="", copy_place="", borrowed_until="")

    def test_without_a_camera_the_number_is_typed(self):
        from playwright.sync_api import expect

        _server, page, _context = _start(self, seed_library)
        page.evaluate("() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('no', 'NotAllowedError'); }; }")
        self._new_book(page)
        page.get_by_role("button", name="Scan the barcode").click()
        expect(page.locator("[data-scan-problem='denied']")).to_contain_text("Type the number")
        page.locator("[data-isbn-scanner] button").press("Escape")
        expect(page.locator("[data-isbn-scanner]")).to_have_count(0)
        expect(page.locator("#work-modal")).to_be_visible()
        expect(page.locator("#work-identifier")).to_be_visible()


class MetadataImportTests(unittest.TestCase):
    DOI = "10.1000/e2e-owned"
    BIB = (
        "@article{owned, title = {Owned twice}, doi = {10.1000/E2E-OWNED}}\n"
        "@article{fresh, title = {A Fresh {DNA} Paper}, author = {Doe, Jane and Roe, Rick},\n"
        "  journal = {Nature}, year = 2021, month = may}\n"
        "@book{bookish, title = {A Book}, publisher = {Pub}, isbn = {978-0-306-40615-7}}\n"
        "@misc{broken, title = {Never closed\n"
    )

    def test_a_small_bib_file_is_previewed_and_its_chosen_entries_imported(self):
        server, page, _context = _start(self, seed_queue_library)
        work_a = server.ids["work_a"]
        page.wait_for_function("() => !!window.prksLibraryEpochHeaders")
        owned = _api(page, "PATCH", "/api/works/%s" % work_a, {"doi": self.DOI})
        self.assertEqual(owned["status"], 200, owned)
        page.evaluate("h => prksNavigate(h)", "#/processing-files")
        page.locator("[data-citation-import]").wait_for()

        page.locator("[data-citation-import-picker]").set_input_files(
            {"name": "refs.bib", "mimeType": "text/plain", "buffer": self.BIB.encode()})
        review = page.locator("[data-citation-import-review]")
        review.wait_for()
        self.assertIn("refs.bib: 3 entries, 1 not readable", review.inner_text())
        self.assertIn("Entry 4 (broken), line 5:", review.locator("[data-citation-import-failures]").inner_text())
        duplicate = review.locator('[data-citation-import-entry="1"]')
        self.assertTrue(duplicate.locator("input").is_disabled())
        self.assertEqual(duplicate.locator("[data-citation-import-duplicate] a").get_attribute("href"),
                         "#/works/%s" % work_a)
        self.assertIn("Not imported: month", review.locator('[data-citation-import-entry="2"]').inner_text())

        review.locator('[data-citation-import-entry="3"] input').uncheck()
        review.get_by_role("button", name="Import 1 entry").click()
        created = page.locator("[data-citation-import-created] a", has_text="A Fresh DNA Paper")
        created.wait_for()
        work_id = created.get_attribute("href").rsplit("/", 1)[1]
        work = _api(page, "GET", "/api/works/%s" % work_id)["body"]
        self.assertEqual((work["title"], work["author_text"], work["journal"], work["year"]),
                         ("A Fresh DNA Paper", "Doe, Jane; Roe, Rick", "Nature", "2021"))
        self.assertEqual(page.locator("[data-citation-import-review]").count(), 0)

        created.click()
        page.locator("#panel-content .card-title", has_text="A Fresh DNA Paper").wait_for()

        page.evaluate("h => { prksNavigate(h); }", "#/processing-files")
        page.locator("[data-citation-import-picker]").set_input_files(
            {"name": "refs.bib", "mimeType": "text/plain", "buffer": self.BIB.encode()})
        review.get_by_text("1 already in this Library, 1 probably, 1 new.", exact=True).wait_for()
        again = review.locator('[data-citation-import-entry="2"]')
        self.assertIn("Probably already in this Library: A Fresh DNA Paper", again.inner_text())
        self.assertFalse(again.locator("input").is_checked())
        self.assertTrue(again.locator("input").is_enabled())
        review.get_by_label("Show only new entries").check()
        self.assertEqual(review.locator("[data-citation-import-entry]").count(), 1)
        review.get_by_role("button", name="Discard").click()

    def test_an_import_files_tags_and_links_all_its_entries_at_once(self):
        server, page, _context = _start(self, seed_queue_library)
        self.assertTrue(server.ids)
        page.wait_for_function("() => !!window.prksLibraryEpochHeaders")
        person = _api(page, "POST", "/api/persons", {"first_name": "Dušan", "last_name": "Marin"})["body"]["id"]
        tag = _api(page, "POST", "/api/tags", {"name": "ports"})["body"]["id"]
        page.evaluate("h => { prksNavigate(h); }", "#/processing-files")
        bib = ("@article{a, title = {Ports and customs}, author = {Marin, Dusan and New, Author}, keywords = {port, customs}}\n"
               "@book{b, title = {A town and its salt}, author = {New, Author}, keywords = {salt}}\n")
        page.locator("[data-citation-import-picker]").set_input_files(
            {"name": "new.bib", "mimeType": "text/plain", "buffer": bib.encode()})
        review = page.locator("[data-citation-import-review]")
        first = review.locator('[data-citation-import-entry="1"] [data-citation-import-gets]')
        first.wait_for()
        self.assertIn("Links Dušan Marin", first.inner_text())
        self.assertIn("Author New (not in People)", first.inner_text())
        review.locator("[data-field=target_folder_id]").click()
        page.keyboard.type("Harbours")
        review.locator("[data-processing-folder-create]").click()
        known_tags = page.evaluate("() => prksOfflineDomainGeneration('tags')")
        review.locator("[data-citation-import-run]").click()
        folder = page.locator("[data-citation-import-folder]", has_text="Harbours")
        folder.wait_for()
        self.assertNotEqual(page.evaluate("() => prksOfflineDomainGeneration('tags')"), known_tags)
        works = [page.locator("[data-citation-import-created] li a", has_text=title).get_attribute("href").rsplit("/", 1)[1]
                 for title in ("Ports and customs", "A town and its salt")]
        shelf = folder.get_attribute("href").rsplit("/", 1)[1]
        first_work, second_work = (_api(page, "GET", "/api/works/%s" % work)["body"] for work in works)
        self.assertEqual({first_work["folder_id"], second_work["folder_id"]}, {shelf})
        self.assertIn(tag, [one["id"] for one in first_work["tags"]])
        self.assertEqual([one["id"] for one in first_work["roles"]], [person])
        self.assertEqual(second_work["roles"], [])
        folder.click()
        card = page.locator(".project-card--work-card", has_text="Ports and customs").first
        card.wait_for()
        self.assertIn("Dušan Marin, Author New", card.inner_text())

    def test_a_doi_lookup_is_reviewed_copied_and_saved(self):
        server, page, _context = _start(self, seed_library)
        work_id = server.ids["work_a"]
        answer = json.dumps({
            "kind": "doi",
            "service": {"name": "Crossref", "host": "api.crossref.org"},
            "fields": {"title": "Measured measurement", "doc_type": "article", "author_text": "Aspelmeyer, Markus",
                       "journal": "Nature Physics", "volume": "5", "issue": "1", "pages": "11-12", "year": "2009"},
        })
        lookups = []

        def recorded(route):
            lookups.append(json.loads(route.request.post_data or "{}"))
            route.fulfill(status=200, content_type="application/json", body=answer)

        page.route("**/api/works/lookup", recorded)
        a._open_work_from_home(page, WORK_A_TITLE)
        page.locator("#panel-content button", has_text="Edit metadata").click()
        page.wait_for_function(
            "() => { const b = document.getElementById('save-work-metadata-btn'); return b && !b.disabled; }")
        page.fill("#meta-doi", "10.1038/nphys1170")
        page.locator('[data-metadata-lookup-run="doi"]').click()
        review = page.locator("[data-metadata-lookup-review]")
        review.wait_for()
        self.assertEqual(lookups, [{"kind": "doi", "value": "10.1038/nphys1170"}])
        # Nothing changes before Copy, and a filled field is not chosen.
        self.assertEqual(page.locator("#meta-journal").input_value(), "")
        title = review.locator('[data-metadata-lookup-field="title"]')
        check = title.get_by_role("checkbox", name="Title Measured measurement", exact=True)
        self.assertFalse(check.is_checked())
        title.locator(".prks-metadata-lookup__found").click()
        self.assertTrue(check.is_checked())
        title.locator(".prks-metadata-lookup__current").click()
        self.assertFalse(check.is_checked())
        review.locator("[data-metadata-lookup-apply]").click()
        page.locator('[data-metadata-lookup-run="doi"]:focus').wait_for()
        self.assertEqual(page.locator("#meta-journal").input_value(), "Nature Physics")
        self.assertEqual(page.locator("#meta-title").input_value(), WORK_A_TITLE)

        page.locator("#save-work-metadata-btn").click()
        wait_for_async(
            page,
            """async (id) => {
                await prksSync.wake();
                const res = await fetch('/api/works/' + encodeURIComponent(id));
                const work = await res.json();
                return work.journal === 'Nature Physics' && work.pages === '11-12' && work.doi === '10.1038/nphys1170';
            }""",
            arg=work_id, timeout=30000, message="the copied fields were never saved")
        self.assertEqual(len(lookups), 1)


if __name__ == "__main__":
    unittest.main()


class OwnSummaryTests(unittest.TestCase):
    def test_summaries_reach_the_annotated_bibliography_and_the_clipboard(self) -> None:
        server, page, context = _start(self, seed_library)
        context.grant_permissions(["clipboard-read", "clipboard-write"], origin=server.origin)
        person = _api(page, "POST", "/api/persons", {"first_name": "Jane", "last_name": "Okafor"})["body"]["id"]
        folder = _api(page, "POST", "/api/folders", {"title": "Marsh readings"})["body"]["id"]
        works = []
        for title, year in (("Second of the two", "2011"), ("First of the two", "2004")):
            work = _api(page, "POST", "/api/works", {"title": title, "status": "Not Started", "doc_type": "book",
                                                     "year": year, "folder_id": folder})["body"]["id"]
            _api(page, "POST", "/api/roles", {"person_id": person, "work_id": work, "role_type": "Author"})
            works.append(work)
        page.evaluate("(id) => { prksNavigate(`#/works/${id}`); }", works[0])

        page.locator('[data-prks-cite="bibtex"]').click()
        page.locator('[data-prks-cite="bibtex"]', has_text="Copied").wait_for()
        self.assertIn("@book{Okafor2011", page.evaluate("() => navigator.clipboard.readText()"))

        for query, label, copied in (("bibtex", "Copy BibTeX", "@book{Okafor2011"), ("cite", "Copy citation", "Okafor, J. (2011)")):
            page.evaluate("() => navigator.clipboard.writeText('')")
            page.keyboard.press("Control+k")
            page.locator("#prks-command-palette-input").fill(query)
            page.locator(".prks-command-palette__option-label").get_by_text(label, exact=True).click()
            wait_for_async(page, "async (text) => (await navigator.clipboard.readText()).includes(text)", copied)

        page.locator('[data-prks-role="work-my-summary"] button').click()
        field = page.locator("#meta-my-summary")
        field.wait_for()
        page.wait_for_function("() => document.activeElement?.id === 'meta-my-summary'")
        field.fill("Why the marsh matters.")
        page.locator("#save-work-metadata-btn").click()
        page.locator("#panel-content").get_by_role("button", name="Close", exact=True).click()
        page.locator('[data-prks-role="work-my-summary"]', has_text="Why the marsh matters.").wait_for()
        wait_for_async(
            page, "async (id) => (await (await fetch(`/api/works/${id}`)).json()).my_summary === 'Why the marsh matters.'", works[0])

        page.evaluate("(id) => { prksNavigate(`#/folders/${id}`); }", folder)
        page.locator('[data-prks-role="folder-annotated-bibliography"]').click()
        dialog = page.locator("#annotated-bibliography-modal")
        dialog.locator("[data-annotated-without] a", has_text="First of the two").wait_for()
        paper = dialog.locator(".annotated__paper").inner_text()
        self.assertLess(paper.index("First of the two"), paper.index("Second of the two"))
        self.assertLess(paper.index("Second of the two"), paper.index("Why the marsh matters."))
        dialog.locator("[data-annotated-copy]").click()
        dialog.get_by_text("Copied with its formatting.").wait_for()
        html = page.evaluate("async () => (await (await navigator.clipboard.read())[0].getType('text/html')).text()")
        self.assertRegex(html, r"text-indent: ?-36pt")
        self.assertRegex(html, r"<i[^>]*>Second of the two</i>")
        with page.expect_download() as download:
            dialog.locator('button[type="submit"]').click()
        self.assertEqual(download.value.suggested_filename, "Marsh readings.docx")
        with zipfile.ZipFile(download.value.path()) as document:
            self.assertIn("Why the marsh matters.", document.read("word/document.xml").decode())

        dialog.locator("[data-annotated-without] a", has_text="First of the two").click()
        dialog.wait_for(state="hidden")
        page.wait_for_function("(id) => location.hash === `#/works/${id}`", arg=works[1])


class PdfDownloadTests(unittest.TestCase):
    def test_details_and_the_toolbar_download_a_copy_with_the_details_also_for_a_reader(self) -> None:
        import pymupdf

        server, page, _context = _start(self, seed_library)
        work_id = server.ids["work_a"]
        library = require(server.library)
        _api(page, "PATCH", f"/api/works/{work_id}", {"title": "Плима и осека", "year": "2019"})
        with psycopg.connect(library.fixture_conninfo) as conn:
            conn.execute("UPDATE prks.library_memberships SET role = 'reader'")
        page.goto(f"{server.origin}/#/works/{work_id}")
        page.reload()
        a._wait_pdf_viewer(page)
        page.locator("[data-prks-read-only]").first.wait_for()

        def download() -> str:
            dialog = page.locator("#pdf-download-modal")
            dialog.locator("dd", has_text="Плима и осека").wait_for()
            with page.expect_download() as got:
                dialog.locator('button[type="submit"]').click()
            dialog.wait_for(state="hidden")
            self.assertEqual(got.value.suggested_filename, "Author 2019 - Плима и осека.pdf")
            return str(got.value.path())

        advanced = page.locator(".work-details-advanced")
        advanced.locator("summary").click()
        advanced.locator(".delete-work-btn").wait_for(state="hidden")
        advanced.locator(".download-pdf-btn").click()
        with pymupdf.open(download(), filetype="pdf") as copy:
            said = copy.metadata or {}
            self.assertEqual(said["title"], "Плима и осека")
            self.assertTrue(said["producer"].startswith("PRKS "))
        page.wait_for_function("() => document.activeElement?.classList.contains('download-pdf-btn')")

        page.set_viewport_size({"width": 390, "height": 844})
        page.reload()
        a._wait_pdf_viewer(page)
        bar = page.locator(".prks-pdf-toolbar")
        bar.locator('button[aria-label="Download PDF"]').click()
        download()
        self.assertLessEqual(*bar.evaluate("(bar) => [bar.scrollWidth, bar.clientWidth]"))

        with psycopg.connect(library.fixture_conninfo) as conn:
            conn.execute("UPDATE prks.library_memberships SET role = 'owner'")
        page.reload()
        a._wait_pdf_viewer(page)
        more = bar.locator('button[title="More tools"]')
        more.click()
        bar.locator('[role="menu"] button[aria-label="Download PDF"]').click()
        download()
        page.wait_for_function("() => document.activeElement?.title === 'More tools'")


class PdfReplacedBytesTests(unittest.TestCase):
    """Annotation saves keep the viewer; bytes that are not its export remount it.

    PostgreSQL stores every PDF write under a new key and names the uploaded
    export's SHA-256 (``export_sha256``). Only bytes that are not this
    viewer's export are a different document, so only those remount, on the
    same page.
    """

    def _open(self):
        server, page, _context = _start(self, seed_library)
        work_id = server.ids["work_a"]
        a._open_work_from_home(page, WORK_A_TITLE)
        a._wait_pdf_viewer(page)
        a._wait_pdf_annotation_durable(page)
        return server, page, work_id

    # Stands in for qpdf on the server's PATH: a "linearized" copy is the
    # input plus one trailing comment, so the stored working file is the same
    # document under different bytes, as with the real qpdf in the image. It
    # is a native program because the confined child may execute only that
    # one file: no shell, no second program.
    LINEARIZED_MARK = b"% prks-e2e-linearized\n"
    _FAKE_QPDF = r"""
#include <stdio.h>
#include <string.h>
int main(int argc, char **argv) {
    if (argc != 4 || strcmp(argv[1], "--linearize") != 0) return 2;
    FILE *in = fopen(argv[2], "rb"), *out = fopen(argv[3], "wb");
    if (!in || !out) return 2;
    char buf[65536];
    size_t n;
    while ((n = fread(buf, 1, sizeof buf, in)) > 0)
        if (fwrite(buf, 1, n, out) != n) return 2;
    if (ferror(in) || fputs("% prks-e2e-linearized\n", out) < 0) return 2;
    return fclose(out) == 0 ? 0 : 2;
}
"""

    def _linearizing_env(self):
        bin_dir = tempfile.mkdtemp(prefix="prks-e2e-qpdf-")
        self.addCleanup(shutil.rmtree, bin_dir, True)
        source = os.path.join(bin_dir, "fake_qpdf.c")
        with open(source, "w", encoding="ascii") as handle:
            handle.write(self._FAKE_QPDF)
        compiler = shutil.which("cc") or shutil.which("gcc")
        self.assertIsNotNone(compiler, "a C compiler builds the stand-in qpdf")
        subprocess.run([str(compiler), "-O2", "-o", os.path.join(bin_dir, "qpdf"), source],
                       check=True, timeout=120)
        return {"PATH": bin_dir + os.pathsep + os.environ.get("PATH", ""), "PRKS_PDF_LINEARIZE": "1"}

    def test_a_linearized_save_caches_the_stored_bytes_and_reopens_them_offline(self):
        """The whole-file cache for the new key holds that key's bytes.

        Linearization rewrites the stored working file, so it is not the
        export the viewer uploaded. The viewer stays mounted (same document),
        and the scoped cache for the new key holds the stored bytes, hashing
        to the Asset's ``content_sha256``; offline reopen serves them.
        """
        server, page, context = _start(self, seed_library, service_workers="allow",
                                       extra_env=self._linearizing_env())
        work_id = server.ids["work_a"]
        o._wait_sw_active(page)
        a._open_work_from_home(page, WORK_A_TITLE)
        a._wait_pdf_viewer(page)
        a._wait_pdf_annotation_durable(page)
        page.evaluate("() => { window.__prksViewerBeforeSave = (%s).viewer; }" % a._FOCUSED_PDF)
        before = page.evaluate("() => String((%s).filePath || '')" % a._FOCUSED_PDF)

        a._commit_pdf_highlight(page)
        a._wait_pdf_annotation_ops_drained(page, work_id)
        a._wait_pdf_materialized(page, work_id)
        # The server's revision can be read before this tab has applied the
        # response; wait for the tab to move to the new key.
        page.wait_for_function(
            "(was) => String((%s).filePath || '') !== was" % a._FOCUSED_PDF,
            arg=before, timeout=30000)
        canonical = page.evaluate("() => String((%s).filePath || '')" % a._FOCUSED_PDF)
        self.assertNotEqual(canonical, before)
        # A new content version of the same Asset (#1427).
        self.assertEqual(canonical.split("?")[0], before.split("?")[0])
        # Same document: no reload.
        self.assertTrue(page.evaluate("() => (%s).viewer === window.__prksViewerBeforeSave" % a._FOCUSED_PDF))

        assert server.library is not None
        with psycopg.connect(server.library.fixture_conninfo) as conn:
            row = conn.execute(
                "SELECT content_sha256 FROM prks.assets WHERE library_id = %s AND id = %s",
                (str(server.library.library_id), canonical.split("/")[3]),
            ).fetchone()
        assert row is not None, canonical
        content_sha256 = str(row[0])

        cached_js = """async (path) => {
            const cache = await caches.open(await prksOfflinePdfCacheName());
            const match = await cache.match(path);
            if (!match) return null;
            const bytes = new Uint8Array(await match.arrayBuffer());
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
            const tail = new TextDecoder().decode(bytes.slice(Math.max(0, bytes.length - 64)));
            return { sha256: Array.from(digest, b => b.toString(16).padStart(2, '0')).join(''), tail };
        }"""
        o._wait_pdf_whole_file_cached(page, canonical)
        cached = page.evaluate(cached_js, canonical)
        self.assertEqual(cached["sha256"], content_sha256, "the cache holds the key's own bytes")
        self.assertTrue(cached["tail"].endswith(self.LINEARIZED_MARK.decode("ascii")), cached["tail"])

        # Offline reopen reads the key's bytes from the cache.
        warmed = page.evaluate(
            """async (id) => {
                const result = await prksOfflineReadEntity('work', id, '/api/works/' + encodeURIComponent(id));
                return !!(result && result.value && result.value.id === id);
            }""",
            work_id,
        )
        self.assertTrue(warmed)
        o._wait_entity_cached(page, "work", work_id)
        context.set_offline(True)
        page.reload(wait_until="domcontentloaded")
        a._wait_pdf_viewer(page)
        served = page.evaluate(
            """async (path) => {
                const res = await fetch(path);
                if (!res.ok) return { status: res.status, sha256: '' };
                const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await res.arrayBuffer()));
                return { status: res.status, sha256: Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') };
            }""",
            canonical,
        )
        self.assertEqual(served, {"status": 200, "sha256": content_sha256})
        reopened = page.evaluate("() => String((%s).viewerFilePath || '')" % a._FOCUSED_PDF)
        self.assertEqual(reopened, canonical)
        page.wait_for_function(
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                const v = pdf && pdf.viewer;
                return !!(v && v.getAnnotations && v.getAnnotations().length >= 1);
            }""",
            timeout=20000,
        )

    def test_stored_bytes_that_are_not_this_export_remount_on_the_same_page(self):
        server, page, work_id = self._open()
        a._commit_pdf_highlight(page)
        ann_id = a._only_viewer_annotation_id(page)
        a._wait_pdf_annotation_ops_drained(page, work_id)
        a._wait_pdf_materialized(page, work_id)
        page_number = page.evaluate(a._MARK_MOUNTED_VIEWER_JS)
        tampered = []

        def report_other_bytes(route):
            # The server answers for different bytes than the viewer sent:
            # the open document is no longer what that key holds.
            if route.request.method != "POST" or tampered:
                route.fallback()
                return
            response = route.fetch()
            body = response.json()
            self.assertIn("export_sha256", body)
            body["export_sha256"] = "0" * 64
            tampered.append(body["file_path"])
            route.fulfill(response=response, json=body)

        pattern = re.compile(r".*/api/works/%s/pdf(\?.*)?$" % re.escape(work_id))
        page.route(pattern, report_other_bytes)
        try:
            a._wait_pdf_annotation_durable(page)
            a._save_annotation_comment(page, ann_id, "after replacement")
            a._wait_server_comment(page, work_id, ann_id, "after replacement")
            page.wait_for_function(
                """() => {
                    const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                    const was = window.__prksMountedViewer;
                    return !!(pdf && pdf.viewer && was && pdf.viewer !== was.viewer);
                }""",
                timeout=30000,
            )
        finally:
            page.unroute(pattern, report_other_bytes)
        self.assertEqual(len(tampered), 1)
        a._wait_pdf_viewer(page)
        a._wait_pdf_annotation_durable(page)
        state = page.evaluate(
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return {
                    page: pdf.viewer.getCurrentPage ? pdf.viewer.getCurrentPage() : null,
                    filePath: String(pdf.filePath || ''),
                    viewerFilePath: String(pdf.viewerFilePath || ''),
                };
            }"""
        )
        # The remount loaded the stored bytes from their key and kept the page.
        self.assertEqual(state["viewerFilePath"], tampered[0])
        self.assertEqual(state["filePath"], tampered[0])
        self.assertEqual(state["page"], page_number)
        self.assertEqual(a._popup_comment(page, ann_id), "after replacement")
