"""BibTeX and RIS import over HTTP on the PostgreSQL Library (#1597).

``POST /api/works/import-preview`` reads a file and marks duplicates by DOI
and ISBN; ``POST /api/works/import`` creates the chosen entries as
metadata-only Works in one transaction, or none. Both need the right to edit
and see only the acting Library.
"""

from __future__ import annotations

from typing import Any

from tests import acting_context as facade_context
from tests import works_fixtures
from tests.pg.server_api_fixtures import ServerApiTestCase
from tests.pg.test_works_facade import WorksFacadeTestCase

_BIB = (
    "@article{Doe2020,\n"
    "  title = {Gene {DNA} \\& Co},\n"
    "  author = {Doe, Jane and Roe, Rick},\n"
    "  journal = {Nature}, year = {2020},\n"
    "  doi = {10.1000/ABC}, url = {https://example.org/a},\n"
    "}\n"
    "@book{Smith1999,\n"
    "  title = {A Book}, publisher = {Pub}, isbn = {0-306-40615-2}, year = 1999,\n"
    "}\n"
    "@misc{broken,\n"
    "  title = {Never closed,\n"
    "@incollection{Chap, title = {A Chapter}, isbn = {978-0-306-40615-7}}\n"
)


class ImportRouteTests(ServerApiTestCase):
    def preview(self, text: str = _BIB, fmt: str = "bibtex") -> dict[str, Any]:
        return self.ok(self.send("POST", "/api/works/import-preview", {"format": fmt, "text": text}))

    def commit(self, entries: list[int], text: str = _BIB, fmt: str = "bibtex") -> Any:
        return self.send("POST", "/api/works/import", {"format": fmt, "text": text, "entries": entries})

    def work_count(self) -> int:
        return int(self.sql("SELECT count(*) AS n FROM prks.works")[0]["n"])

    def test_preview_lists_entries_and_failures_and_changes_nothing(self) -> None:
        answer = self.preview()
        self.assertEqual(answer["format"], "bibtex")
        self.assertEqual([(e["number"], e["key"], e["line"]) for e in answer["entries"]],
                         [(1, "Doe2020", 1), (2, "Smith1999", 7), (4, "Chap", 12)])
        first = answer["entries"][0]
        self.assertEqual(first["fields"], {
            "title": "Gene DNA & Co", "author_text": "Doe, Jane; Roe, Rick", "journal": "Nature",
            "year": "2020", "doi": "10.1000/ABC", "source_url": "https://example.org/a", "doc_type": "article"})
        self.assertEqual((first["duplicate"], first["duplicate_of_entry"], first["skipped"]), (None, None, []))
        self.assertEqual(answer["errors"], [{"number": 3, "line": 11, "key": "broken",
                                             "message": answer["errors"][0]["message"]}])
        self.assertIn("never closed", answer["errors"][0]["message"])
        self.assertEqual(self.work_count(), 0)

    def test_import_creates_the_chosen_entries_as_metadata_only_works(self) -> None:
        created = self.ok(self.commit([2, 1]))["created"]
        self.assertEqual([c["number"] for c in created], [1, 2])
        article = self.ok(self.get(f"/api/works/{created[0]['work_id']}"))
        for name, value in (("title", "Gene DNA & Co"), ("author_text", "Doe, Jane; Roe, Rick"),
                            ("journal", "Nature"), ("year", "2020"), ("doi", "10.1000/ABC"),
                            ("source_url", "https://example.org/a"), ("doc_type", "article"),
                            ("status", "Not Started"), ("file_path", "")):
            self.assertEqual(article[name], value, name)
        self.assertEqual(self.ok(self.get(f"/api/works/{created[1]['work_id']}"))["isbn"], "0-306-40615-2")
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.assets")[0]["n"], 0)
        folders = self.sql("SELECT DISTINCT f.title FROM prks.folder_files fw JOIN prks.folders f "
                           "ON f.id = fw.folder_id")
        self.assertEqual([row["title"] for row in folders], ["Uncategorized"])
        # The exported entry is the imported one.
        self.assertEqual(self.get(f"/api/bibtex/{created[1]['work_id']}").raw.decode(),
                         "@book{Unknown1999,\n  title = {A Book},\n  year = {1999},\n  publisher = {Pub},\n"
                         "  isbn = {0-306-40615-2},\n}")

    def test_an_entry_matching_a_work_is_a_duplicate_and_refused(self) -> None:
        existing = self.create_work("Mine", doi="https://doi.org/10.1000/abc")["id"]
        book = self.create_work("My Book", isbn="9780306406157", doc_type="book")["id"]
        entries = self.preview()["entries"]
        self.assertEqual(entries[0]["duplicate"], {"work_id": existing, "title": "Mine", "identifier": "doi"})
        self.assertEqual(entries[1]["duplicate"], {"work_id": book, "title": "My Book", "identifier": "isbn"})
        # A chapter shares its book's ISBN; it is no duplicate of it.
        self.assertIsNone(entries[2]["duplicate"])
        refused = self.refused(self.commit([1, 4]), 409)
        self.assertEqual(refused, {"error": "An entry matches a Work already in this Library.",
                                   "code": "IMPORT_DUPLICATE",
                                   "duplicates": [{"number": 1, "work_id": existing}]})
        self.assertEqual(self.work_count(), 2)
        self.assertEqual(len(self.ok(self.commit([4]))["created"]), 1)

    def test_a_mistyped_isbn_is_no_duplicate_of_the_valid_one(self) -> None:
        self.create_work("My Book", isbn="978-0-306-40615-7", doc_type="book")
        text = ("@book{typo, title = {Typo}, isbn = {0-306-40615-3}}\n"
                "@book{again, title = {Typo again}, isbn = {0306406153}}\n")
        entries = self.preview(text)["entries"]
        self.assertEqual([(e["duplicate"], e["duplicate_of_entry"]) for e in entries], [(None, None), (None, 1)])
        self.assertEqual(len(self.ok(self.commit([1], text))["created"]), 1)
        self.assertEqual(self.work_count(), 2)
        # The same mistyped ISBN still matches itself, now in the Library.
        self.assertEqual(self.preview(text)["entries"][1]["duplicate"]["identifier"], "isbn")

    def test_entries_of_one_file_with_one_identifier(self) -> None:
        text = ("TY  - JOUR\nTI  - One\nDO  - 10.1/x\nER  -\n"
                "TY  - JOUR\nTI  - Two\nDO  - doi:10.1/X\nER  -\n")
        entries = self.preview(text, "ris")["entries"]
        self.assertEqual([e["duplicate_of_entry"] for e in entries], [None, 1])
        refused = self.refused(self.commit([1, 2], text, "ris"), 409)
        self.assertEqual(refused["duplicates"], [{"number": 2, "entry": 1}])
        self.assertEqual(self.work_count(), 0)
        self.assertEqual(len(self.ok(self.commit([2], text, "ris"))["created"]), 1)

    def test_a_failed_or_unknown_entry_refuses_the_whole_import(self) -> None:
        for entries, message in (([1, 3], "Entry 3 cannot be imported: it has an error."),
                                 ([1, 9], "The file has no entry 9."),
                                 ([], "Choose at least one entry to import.")):
            with self.subTest(entries=entries):
                self.assertEqual(self.refused(self.commit(entries), 400)["error"], message)
        self.assertEqual(self.work_count(), 0)

    def test_a_refusal_in_the_transaction_creates_nothing(self) -> None:
        from unittest import mock

        from backend.domain.organization import folders

        calls = {"n": 0}
        real = folders.set_work_folder

        def fail_second(*args: Any, **kwargs: Any) -> Any:
            calls["n"] += 1
            if calls["n"] == 2:
                raise ValueError("simulated failure")
            return real(*args, **kwargs)

        with mock.patch.object(folders, "set_work_folder", fail_second):
            res = self.commit([1, 2])
        self.assertEqual(res.status, 500)
        self.assertEqual(self.work_count(), 0)

    def test_bad_requests(self) -> None:
        for body, status, code in (({"format": "csv", "text": ""}, 400, "IMPORT_FORMAT"),
                                   ({"format": "ris"}, 400, "invalid_request"),
                                   ({"format": "bibtex", "text": "x" * (5 * 1024 * 1024 + 1)}, 413,
                                    "IMPORT_TOO_LARGE"),
                                   ({"format": "ris", "text": "TY  - GEN\nTI  - T\nER  -\n" * 501}, 413,
                                    "IMPORT_TOO_MANY")):
            with self.subTest(code=code):
                self.assertEqual(self.refused(self.send("POST", "/api/works/import-preview", body), status)["code"],
                                 code)

    def test_a_reader_may_neither_preview_nor_import(self) -> None:
        self.user("Reader", library=self.lib, role="reader")
        reader = self.session_cookie("Reader")
        for path, body in (("/api/works/import-preview", {"format": "bibtex", "text": _BIB}),
                           ("/api/works/import", {"format": "bibtex", "text": _BIB, "entries": [1]})):
            with self.subTest(path=path):
                res = self.call("POST", path, body=body, cookies=reader, epoch=self.library_epoch())
                self.assertEqual(res.status, 403, res.raw)
        self.assertEqual(self.work_count(), 0)



class ImportIsolationTests(WorksFacadeTestCase):
    def test_another_librarys_works_are_not_duplicates_and_its_import_is_its_own(self) -> None:
        from backend.domain.works import bib_import

        mine = works_fixtures.add_work(self.db, self.ctx, self.storage, "Mine", doi="10.1000/abc")
        request = {"format": "bibtex", "text": _BIB, "entries": [1]}
        self.assertEqual(bib_import.preview(self.db, self.ctx, request)["entries"][0]["duplicate"],
                         {"work_id": mine, "title": "Mine", "identifier": "doi"})
        other = self.other_actor()
        with facade_context.acting_as(other.context):
            self.assertIsNone(bib_import.preview(self.db, self.ctx, request)["entries"][0]["duplicate"])
            theirs = bib_import.commit(self.db, self.ctx, request)["created"][0]["work_id"]
        rows = self.sql("SELECT id, library_id FROM prks.works")
        self.assertEqual({row["id"]: row["library_id"] for row in rows},
                         {mine: self.actor.library_id, theirs: other.library_id})
        with self.assertRaises(bib_import.ImportRefused) as caught:
            bib_import.commit(self.db, self.ctx, request)
        self.assertEqual(caught.exception.detail, {"duplicates": [{"number": 1, "work_id": mine}]})
