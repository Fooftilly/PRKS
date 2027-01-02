"""E-books (#2374): from the upload to the reader's bytes, the details, the search, highlights and Passages."""

from __future__ import annotations

import uuid
from typing import Any

from backend.domain.processing import facts
from backend.domain.search import text as search_text
from backend.jobs import queue
from backend.jobs.handlers import REGISTRY
from backend.jobs.runner import Outcome, run_job
from backend.storage.objects import LocalFilesystemStorage
from tests.epub_files import PROTECTED, book
from tests.narrowing import require
from tests.pg.jobs_fixtures import LEASE
from tests.pg.server_api_fixtures import ServerApiTestCase

EPUB = "application/epub+zip"
QUOTE = "a letter to the marmalade merchant"
MARK: dict[str, Any] = {
    "id": "book-mark-1", "type": 9, "contents": "Why marmalade?", "pageIndex": 0, "color": "#ffe066",
    "custom": {"place": {"start": 40, "end": 74, "cfi": "/6/2!/4/2/6,/1:28,/1:62"}, "quote": QUOTE, "prefix": "keeper wrote ", "suffix": "."}}


class EpubFileTests(ServerApiTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.data = book()
        self.work = self.create_pdf_work("Letters", "", "letters.epub", data=self.data, content_type=EPUB)["id"]
        self.asset = self.shown()["primary_asset_id"]

    def shown(self) -> dict[str, Any]:
        return self.ok(self.get(f"/api/works/{self.work}"))

    def run_jobs(self) -> list[Outcome]:
        registry = REGISTRY.copy()
        storage = LocalFilesystemStorage.for_config(require(self.storage))
        facts.attach(registry, storage)
        search_text.attach(registry, storage)
        outcomes = []
        while (job := queue.claim(self.db, "test-worker", lease=LEASE)) is not None:
            outcomes.append(run_job(self.db, job, registry=registry, lease=LEASE))
        return outcomes

    def pages(self) -> dict[str, Any]:
        return self.ok(self.get(f"/api/assets/{self.asset}/pages"))

    def capture(self, **more: Any) -> Any:
        body = {"asset_id": self.asset, "base_document_version": self.pages()["document_version"], "page_index_start": 0,
                "page_index_end": 0, "quote": QUOTE, "prefix": "wrote ", "suffix": ".", "geometry": [],
                "capture_method": "reader_text",
                "capture_detail": {"start": 40, "end": 74, "cfi": "/6/2!/4/2/6", "chapter": "The Harbour", "page_start": "7",
                                   "page_end": "7"}, **more}
        return self.send("POST", "/api/passages", body)

    def operation(self, name: str, payload: dict[str, Any], base: int | None = None) -> dict[str, Any]:
        queued = {"op_id": str(uuid.uuid4()), "device_id": str(uuid.uuid4()), "entity_type": "work", "entity_id": self.work, "operation": name,
                  "base_revision": base, "payload": payload, "depends_on": [],
                  "occurred_at": "2026-12-14T00:00:00Z", "created_at": "2026-12-14T00:00:00Z"}
        return self.ok(self.send("POST", "/api/sync/operations", queued))

    def test_a_book_is_a_source_of_its_own_kind(self) -> None:
        shown = self.shown()
        self.assertEqual((shown["source_kind"], shown["file_path"], shown["doc_type"], shown["pdf_without_text"]),
                         ("ebook", "", "book", False))
        self.assertEqual((shown["book"]["format"], shown["book"]["byte_size"]), ("epub", len(self.data)))
        answer = self.get(shown["book"]["url"])
        self.assertEqual((answer.status, answer.raw, answer.header("Content-Type")), (200, self.data, [EPUB]))
        self.assertEqual(answer.header("X-Content-Type-Options"), ["nosniff"])
        self.assertEqual([row["title"] for row in self.ok(self.get("/api/search?q=!format%20ebook"))], ["Letters"])
        used = {row["kind"]: row for row in self.ok(self.get("/api/storage-use"))["kinds"]}
        self.assertEqual((used["ebook"]["files"], used["ebook"]["bytes"]), (1, len(self.data)))

    def test_the_server_takes_a_book_only_as_a_zip_archive(self) -> None:
        refused = self.upload_pdf(b"%PDF-1.7 not a book", "a.epub", EPUB, status=415)
        self.assertEqual(refused["code"], "PROCESSING_NOT_THE_EBOOK")

    def test_the_card_shows_the_cover(self) -> None:
        answer = self.get(f"/api/works/{self.work}/thumbnail")
        self.assertEqual((answer.status, answer.header("Content-Type"), answer.raw[:4]), (200, ["image/webp"], b"RIFF"))
        self.assertEqual(self.get(f"/api/works/{self.work}/thumbnail").raw, answer.raw)

    def test_the_text_is_found_and_no_pdf_route_takes_the_book(self) -> None:
        self.run_jobs()
        for query in ("lighthouse&any=1", "!pdf%20lighthouse"):
            (found,) = self.ok(self.get(f"/api/search?q={query}"))
            self.assertEqual((found["title"], [one["field"] for one in found["matches"]]), ("Letters", ["book"]))
        self.assertEqual(self.get(f"/api/works/{self.work}/page-labels").status, 404)

    def test_a_queued_book_says_what_it_is(self) -> None:
        item = self.upload_pdf(self.data, "scan.epub", EPUB)
        protected = self.upload_pdf(
            book(files={"META-INF/encryption.xml": PROTECTED % ("http://www.w3.org/2001/04/xmlenc#aes128-cbc", "x")}),
            "closed.epub", EPUB)
        self.run_jobs()
        draft = self.ok(self.get(f"/api/processing-items/{item['id']}"))["draft"]
        self.assertEqual({name: draft[name] for name in ("title", "author_text", "year", "isbn", "publisher", "doc_type")},
                         {"title": "The Marmalade Letters", "author_text": "Mira Kos", "year": "2019",
                          "isbn": "9780306406157", "publisher": "Harbour Press", "doc_type": "book"})
        self.assertEqual(self.ok(self.get(f"/api/processing-items/{protected['id']}"))["pdf"]["state"], "protected")
        self.assertEqual(self.get(f"/api/processing-items/{item['id']}/thumbnail").status, 200)

    def test_highlights_stay_as_the_reader_wrote_them(self) -> None:
        named = {"annotation_id": MARK["id"], "asset_id": self.asset}
        made = self.operation("CREATE_PDF_ANNOTATION", {**named, "annotation": MARK})
        self.assertEqual((made["code"], made["changed"], made["main_file"]), ("ACKNOWLEDGED", True, True))
        kept = self.ok(self.get(f"/api/works/{self.work}/annotations-snapshot"))["items"][0]
        self.assertEqual((kept["custom"], kept["contents"], kept["pageIndex"]), (MARK["custom"], "Why marmalade?", 0))
        self.operation("DELETE_PDF_ANNOTATION", named, 0)
        self.assertEqual(self.ok(self.get(f"/api/works/{self.work}/annotations-snapshot"))["items"], [])

    def test_the_lists_of_highlights_and_their_search_have_the_marked_words(self) -> None:
        later = {**MARK, "id": "book-mark-2", "contents": "", "custom": {"place": {"start": 200, "end": 210, "cfi": ""}, "quote": "fresh snow", "chapter": "The Ice"}}
        for mark in (later, MARK):
            self.operation("CREATE_PDF_ANNOTATION", {"annotation_id": mark["id"], "asset_id": self.asset, "annotation": mark})
        shown = lambda query: [(row["text"], row["text_state"], row["page_label"], row["chapter"]) for row in self.ok(
            self.get(f"/api/highlights?{query}"))["highlights"]]
        first, second = (QUOTE, "read", "", ""), ("fresh snow", "read", "", "The Ice")
        self.assertEqual(shown(f"work_id={self.work}"), [first, second])
        for query, found in (("q=marmalade", [first]), ("q=why", [first]), ("q=%22fresh+snow%22", [second])):
            self.assertEqual(shown(query), found, query)
        self.operation("SET_PDF_ANNOTATION", {"annotation_id": MARK["id"], "asset_id": self.asset, "annotation": {**MARK, "contents": "Who?"}}, 0)
        self.assertEqual(shown("q=marmalade"), [first])
        self.ok(self.capture(annotation_id=MARK["id"]), 201)
        [row] = self.ok(self.get("/api/highlights?q=merchant&passages=1"))["highlights"]
        self.assertEqual((row["passage"]["chapter"], row["passage"]["page_label"], row["passage"]["text_state"]), ("The Harbour", "7", "read"))
        self.operation("DELETE_PDF_ANNOTATION", {"annotation_id": MARK["id"], "asset_id": self.asset}, 1)
        [row] = self.ok(self.get("/api/highlights?q=merchant&passages=1"))["highlights"]
        self.assertEqual((row["type"], row["chapter"], row["page_label"]), ("passage", "The Harbour", "7"))

    def test_a_passage_of_a_section_that_no_book_has_is_refused(self) -> None:
        for section in (2000, 3_000_000_000):
            with self.subTest(section=section):
                refused = self.refused(self.capture(page_index_start=section, page_index_end=section), 400)
                self.assertEqual(refused["code"], "page_out_of_range")
        self.assertEqual(self.ok(self.get(f"/api/works/{self.work}/passages")), [])

    def test_a_passage_names_its_printed_page_and_its_chapter(self) -> None:
        self.assertEqual((self.pages()["page_count"], self.pages()["page_labels"]), (None, []))
        made = self.ok(self.capture(), 201)
        self.assertEqual((made["page_label_start"], made["current_page_label_start"], made["capture_detail"]["chapter"]),
                         ("7", "7", "The Harbour"))
        (listed,) = self.ok(self.get(f"/api/works/{self.work}/passages"))
        self.assertEqual((listed["quote"], listed["current_page_label_end"], listed["source_state"]), (QUOTE, "7", "current"))

    def test_a_project_link_names_the_chapter(self) -> None:
        passage = self.ok(self.capture(), 201)
        project = self.ok(self.send("POST", "/api/projects", {"title": "Harbours"}), 201)["id"]
        linked = self.ok(self.send("POST", f"/api/projects/{project}/links", {"target": {"type": "passage", "id": passage["id"]}}), 201)
        shown = linked["links"][0]["target"]["passage"]
        self.assertEqual((shown["chapter"], shown["page_label_start"]), ("The Harbour", "7"))

    def test_a_source_of_an_argument_names_the_chapter(self) -> None:
        passage = self.ok(self.capture(), 201)
        made = self.ok(self.send("POST", "/api/arguments", {
            "name": "Letters reach the merchant", "kind": "argument", "sources": [{"work_id": self.work, "pages": "", "passage_id": passage["id"]}]}), 201)
        shown = self.ok(self.get(f"/api/arguments/{made['id']}"))["sources"][0]["passage"]
        self.assertEqual((shown["chapter"], shown["page_label_start"]), ("The Harbour", "7"))

    def test_a_passage_that_fits_no_place_is_refused(self) -> None:
        for more, code in (
                ({"capture_detail": {"start": 9, "end": 9}}, "invalid_capture_detail"),
                ({"capture_detail": {"start": 1, "end": 9, "chapter": "x" * 501}}, "invalid_capture_detail"),
                ({"page_index_end": 1}, "invalid_capture_detail"),
                ({"geometry": [{"page_index": 0, "rects": [[0, 0, 1, 1]]}]}, "invalid_geometry"),
                ({"capture_method": "pdf_text", "capture_detail": {},
                  "geometry": [{"page_index": 0, "rects": [[0, 0, 1, 1]]}]}, "source_unavailable")):
            with self.subTest(code=code, more=sorted(more)):
                self.assertEqual(self.capture(**more).body["code"], code)

    def test_the_place_is_kept(self) -> None:
        me = self.sql("SELECT id FROM prks.users")[0]["id"]
        self.ok(self.send("PUT", f"/api/assets/{self.asset}/reading-place", {"page": 67_141_632_041, "age_ms": 0, "user_id": me}))
        self.assertEqual(self.shown()["reading_place"]["page"], 67_141_632_041)

    def test_an_annotated_pdf_never_replaces_the_book(self) -> None:
        self.operation("CREATE_PDF_ANNOTATION", {"annotation_id": MARK["id"], "annotation": MARK})
        state = self.ok(self.get(f"/api/works/{self.work}/pdf-materialization"))
        self.assertFalse(state["stale"])
        self.assertEqual(self.get(self.shown()["book"]["url"]).raw, self.data)
