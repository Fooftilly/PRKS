"""PDF page labels over HTTP on the PostgreSQL Library (#446).

``GET`` and ``PUT /api/works/{id}/page-labels``: the mapping, its revision,
the refusals with their codes, and ``keep_page_labels`` on a replacement.
Every answer is checked against the route's contract by the fixture.
"""

from __future__ import annotations

import base64
from typing import Any
from unittest import mock

from backend.domain.page_labels import materialize
from backend.runtime import restricted_process
from tests.pg.server_api_fixtures import ServerApiTestCase
from tests.pg.test_page_labels import BODY, ROMAN, native, pdf, rule


class PageLabelHttpTests(ServerApiTestCase):
    def pdf_work(self, data: bytes) -> str:
        return self.create_pdf_work("Book", "", "book.pdf", data=data, status="Planned")["id"]

    def labels(self, work_id: str) -> dict[str, Any]:
        return self.ok(self.get(f"/api/works/{work_id}/page-labels"))

    def put(self, work_id: str, body: dict[str, Any]):
        """``PUT`` ``body`` for the document the Work holds now."""
        read = self.get(f"/api/works/{work_id}/page-labels")
        document = self.ok(read)["document_version"] if read.status == 200 else "0" * 16
        return self.send("PUT", f"/api/works/{work_id}/page-labels", {"base_document_version": document, **body})

    def test_the_files_labels_are_read_and_a_mapping_is_saved_at_its_revision(self) -> None:
        work_id = self.pdf_work(pdf(7, native((0, "r", "", 1), (3, "D", "", 1))))
        first = self.labels(work_id)
        self.assertEqual((first["source"], first["ranges"], first["page_count"], first["revision"]),
                         ("pdf", [ROMAN, BODY], 7, 0))
        saved = self.ok(self.put(work_id, {"base_revision": 0, "ranges": [rule(4)]}))
        self.assertEqual((saved["source"], saved["ranges"], saved["revision"], saved["native_ranges"]),
                         ("custom", [rule(4)], 1, [ROMAN, BODY]))
        self.assertEqual(self.labels(work_id), saved)
        reset = self.ok(self.put(work_id, {"base_revision": 1, "ranges": None}))
        self.assertEqual((reset["source"], reset["ranges"], reset["revision"]), ("pdf", [ROMAN, BODY], 2))

    def test_refusals_carry_their_codes(self) -> None:
        work_id = self.pdf_work(pdf(4))
        self.ok(self.put(work_id, {"base_revision": 0, "ranges": [rule(1)]}))
        stale = self.refused(self.put(work_id, {"base_revision": 0, "ranges": []}), 409)
        self.assertEqual(stale.get("code"), "PAGE_LABELS_STALE")
        for body in ({"base_revision": 1, "ranges": [rule(9)]},
                     {"base_revision": 1, "ranges": [rule(1, "greek")]},
                     {"base_revision": 1},
                     {"ranges": []}):
            with self.subTest(body=body):
                self.assertEqual(self.refused(self.put(work_id, body), 400).get("code"), "PAGE_LABELS_INVALID")
        self.assertEqual(self.labels(work_id)["ranges"], [rule(1)])
        other = self.refused(self.put(work_id, {"base_revision": 1, "ranges": [],
                                                "base_document_version": "f" * 16}), 409)
        self.assertEqual(other.get("code"), "PAGE_LABELS_STALE")

    def test_a_missing_work_and_a_work_without_a_pdf_are_404(self) -> None:
        plain = self.create_work("No file", status="Planned")["id"]
        for work_id in ("W-" + "0" * 32, plain):
            self.refused(self.get(f"/api/works/{work_id}/page-labels"), 404)
            self.refused(self.put(work_id, {"base_revision": 0, "ranges": []}), 404)

    def test_a_file_that_is_not_a_pdf_is_refused_as_unreadable(self) -> None:
        work_id = self.pdf_work(b"%PDF-1.4\nnot really a document")
        self.assertIsNone(self.labels(work_id)["page_count"])
        refused = self.refused(self.put(work_id, {"base_revision": 0, "ranges": []}), 400)
        self.assertEqual(refused.get("code"), "PAGE_LABELS_UNREADABLE")

    def test_an_unreadable_file_starts_one_child_however_many_requests_ask(self) -> None:
        work_id = self.pdf_work(b"%PDF-1.4\nnot really a document")
        for cache in (materialize._READS, materialize._UNREADABLE, materialize._LARGE):
            cache.clear()
        with mock.patch.object(materialize.pdf_page_labels, "read",
                               wraps=materialize.pdf_page_labels.read) as read:
            for _ in range(3):
                self.assertIsNone(self.labels(work_id)["page_count"])
        self.assertEqual(read.call_count, 1)

    def test_a_replacement_keeps_the_mapping_only_when_asked(self) -> None:
        work_id = self.pdf_work(pdf(6))
        self.ok(self.put(work_id, {"base_revision": 0, "ranges": [rule(2)]}))
        other = pdf(5, text="second")
        self.ok(self.send("POST", f"/api/works/{work_id}/pdf?keep_page_labels=true", other))
        self.assertEqual(self.sql("SELECT custom_ranges FROM prks.asset_page_labels")[0]["custom_ranges"],
                         [rule(2)])
        for flag in ("yes", "1", "", "true&keep_page_labels=true"):
            with self.subTest(keep_page_labels=flag):
                self.refused(self.send("POST", f"/api/works/{work_id}/pdf?keep_page_labels={flag}", other), 400)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.asset_page_labels")[0]["n"], 1)
        self.ok(self.send("POST", f"/api/works/{work_id}/pdf", other))
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.asset_page_labels")[0]["n"], 0)
        self.assertEqual(self.labels(work_id)["source"], "none")

    def test_a_mapping_is_not_kept_for_a_file_that_is_not_a_pdf(self) -> None:
        work_id = self.pdf_work(pdf(6))
        self.ok(self.put(work_id, {"base_revision": 0, "ranges": [rule(2)]}))
        broken = b"%PDF-1.4\nnot really a document"
        refused = self.refused(self.send("POST", f"/api/works/{work_id}/pdf?keep_page_labels=true", broken), 400)
        self.assertEqual(refused.get("code"), "PAGE_LABELS_UNREADABLE")
        self.assertEqual(self.labels(work_id)["ranges"], [rule(2)])

    def test_a_host_that_cannot_read_documents_answers_503_and_changes_nothing(self) -> None:
        work_id = self.pdf_work(pdf(6))
        self.ok(self.put(work_id, {"base_revision": 0, "ranges": [rule(2)]}))
        unread = self.pdf_work(pdf(3, text="unread"))
        self.sql("DELETE FROM prks.asset_page_labels WHERE asset_id = (SELECT id FROM prks.assets WHERE work_id = %s)",
                 (unread,))
        before = (self.labels(work_id), self.sql("SELECT storage_locator FROM prks.assets WHERE work_id = %s",
                                                  (work_id,)))
        materialize._READS.clear()
        with mock.patch.object(restricted_process.platform, "system", return_value="Windows"):
            answers = [self.send("POST", f"/api/works/{work_id}/pdf?keep_page_labels=true", pdf(5, text="second")),
                       self.get(f"/api/works/{unread}/page-labels")]
        for res in answers:
            with self.subTest(status=res.status):
                self.assertEqual(self.refused(res, 503).get("code"), "DOCUMENT_PROCESSING_UNAVAILABLE")
        self.assertEqual((self.labels(work_id), self.sql("SELECT storage_locator FROM prks.assets WHERE work_id = %s",
                                                          (work_id,))), before)
