"""The PDF a user takes away: ``GET /api/works/{id}/pdf-copy`` and ``/pdf-original`` (#2247)."""

from __future__ import annotations

from typing import Any
from urllib.parse import unquote

import pymupdf

from backend.domain.page_labels import materialize
from backend.jobs import queue
from backend.jobs.handlers import REGISTRY
from backend.jobs.runner import run_job
from backend.storage.objects import LocalFilesystemStorage
from tests.narrowing import require
from tests.pg.jobs_fixtures import LEASE
from tests.pg.server_api_fixtures import ServerApiTestCase
from tests.pg.test_page_labels import pdf, rule


class PdfCopyTests(ServerApiTestCase):
    def pdf_work(self, data: bytes, title: str = "Плима: и/или \"осека\"", **fields: Any) -> str:
        return self.create_pdf_work(title, "", "scan0012.pdf", data=data, status="Planned", **fields)["id"]

    def copy(self, work_id: str, query: str = "") -> pymupdf.Document:
        answer = self.get(f"/api/works/{work_id}/pdf-copy{query}")
        self.assertEqual((answer.status, answer.header("Content-Type")), (200, ["application/pdf"]))
        doc = pymupdf.open(stream=answer.raw, filetype="pdf")
        self.addCleanup(doc.close)
        return doc

    def write_labels(self) -> None:
        registry = REGISTRY.copy()
        materialize.attach(registry, LocalFilesystemStorage.for_config(require(self.storage)))
        while (job := queue.claim(self.db, "test-worker", lease=LEASE)) is not None:
            run_job(self.db, job, registry=registry, lease=LEASE)

    def stored(self, work_id: str) -> bytes:
        return self.get(self.ok(self.get(f"/api/works/{work_id}"))["file_path"]).raw

    def test_the_copy_says_what_the_work_says_and_the_stored_file_stays(self) -> None:
        data = pdf(3)
        work_id = self.pdf_work(data)
        self.ok(self.send("PATCH", f"/api/works/{work_id}", {
            "year": "2019", "abstract": "What the paper says", "private_notes": "For me only", "doi": "10.1000/182"}))
        for first, last in (("Ива", "Марић"), ("Élodie", "Gârdé")):
            person = self.ok(self.send("POST", "/api/persons", {"first_name": first, "last_name": last}))["id"]
            self.ok(self.send("POST", "/api/roles", {"person_id": person, "work_id": work_id, "role_type": "Author"}))
        tag = self.ok(self.send("POST", "/api/tags", {"name": "private plan"}))["id"]
        self.ok(self.send("POST", f"/api/works/{work_id}/tags", {"tag_id": tag}))
        before = self.stored(work_id)

        answer = self.get(f"/api/works/{work_id}/pdf-copy")
        self.assertEqual(unquote(answer.header("Content-Disposition")[0].split("filename*=UTF-8''")[1]),
                         "Марић et al. 2019 - Плима и или осека.pdf")
        plain = self.copy(work_id)
        said = plain.metadata
        assert said is not None
        self.assertEqual((said["title"], said["author"], said["subject"], said["keywords"]),
                         ("Плима: и/или \"осека\"", "Ива Марић; Élodie Gârdé", "What the paper says", ""))
        self.assertTrue(said["producer"].startswith("PRKS "))
        self.assertIn("10.1000/182", plain.get_xml_metadata())
        for private in ("private plan", "For me only"):
            self.assertNotIn(private.encode(), answer.raw)
        tagged = self.copy(work_id, "?tags=include").metadata
        assert tagged is not None
        self.assertEqual(tagged["keywords"], "private plan")
        self.assertEqual(self.stored(work_id), before)

    def test_the_details_are_the_ones_that_the_copy_carries(self) -> None:
        work_id = self.pdf_work(pdf(1), title="Dues")
        details = lambda: self.ok(self.get(f"/api/works/{work_id}/pdf-details"))
        for year, doi, shown in (("c. 1890", "see publisher", ("", "")), ("1998-1999", "https://doi.org/10.1000/182", ("1998", "10.1000/182"))):
            with self.subTest(year=year):
                self.ok(self.send("PATCH", f"/api/works/{work_id}", {"year": year, "doi": doi}))
                self.assertEqual((details()["date"], details()["doi"]), shown)
                written = self.copy(work_id).get_xml_metadata()
                self.assertEqual(("dc:date" in written, "prism:doi" in written), (bool(shown[0]), bool(shown[1])))
        self.ok(self.send("PATCH", f"/api/works/{work_id}", {"journal": "Tides", "issue": "4", "abstract": "Why"}))
        tag = self.ok(self.send("POST", "/api/tags", {"name": "marsh"}))["id"]
        self.ok(self.send("POST", f"/api/works/{work_id}/tags", {"tag_id": tag}))
        said = details()
        self.assertEqual([said[key] for key in ("title", "journal", "issue", "abstract", "tags", "authors")],
                         ["Dues", "Tides", "4", "Why", ["marsh"], []])

    def test_the_original_is_the_upload_after_prks_rewrote_the_file(self) -> None:
        data = pdf(3)
        work_id = self.pdf_work(data)
        document = self.ok(self.get(f"/api/works/{work_id}/page-labels"))["document_version"]
        self.ok(self.send("PUT", f"/api/works/{work_id}/page-labels", {
            "base_revision": 0, "base_document_version": document,
            "ranges": [rule(0, "roman_lower")]}))
        self.write_labels()
        self.assertNotEqual(self.stored(work_id), data)
        self.assertEqual(self.get(f"/api/works/{work_id}/pdf-original").raw, data)
        self.assertEqual(self.copy(work_id)[0].get_label(), "i")

    def test_signed_and_protected_files_are_refused_with_a_reason(self) -> None:
        signed = pymupdf.open(stream=pdf(1), filetype="pdf")
        signed.update_object(signed.get_new_xref(), "<</Type/Sig/ByteRange[0 1 2 3]/Contents<00>>>")
        locked = pymupdf.open(stream=pdf(1), filetype="pdf")
        for data, code in ((signed.tobytes(), "PDF_COPY_SIGNED"),
                           (locked.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256, owner_pw="o", user_pw=""),
                            "PDF_COPY_PROTECTED"),
                           (b"%PDF-1.4\nnot really a document", "PDF_COPY_UNREADABLE")):
            with self.subTest(code=code):
                work_id = self.pdf_work(data)
                refused = self.refused(self.get(f"/api/works/{work_id}/pdf-copy"), 409)
                self.assertEqual(refused.get("code"), code)
                self.assertEqual(self.get(f"/api/works/{work_id}/pdf-original").raw, data)

    def test_a_missing_work_and_a_work_without_a_pdf_are_404(self) -> None:
        plain = self.create_work("No file", status="Planned")["id"]
        for work_id in ("W-" + "0" * 32, plain):
            for path in ("pdf-copy", "pdf-details", "pdf-original"):
                self.refused(self.get(f"/api/works/{work_id}/{path}"), 404)
