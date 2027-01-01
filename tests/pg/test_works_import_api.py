"""BibTeX and RIS import over HTTP on the PostgreSQL Library (#1597).

``POST /api/works/import-preview`` reads a file and marks duplicates by DOI
and ISBN; ``POST /api/works/import`` creates the chosen entries as
metadata-only Works in one transaction, or none. Both need the right to edit
and see only the acting Library.
"""

from __future__ import annotations

import uuid
from typing import Any
from unittest import mock

import psycopg

from backend.domain.people import role_commands
from tests import acting_context as facade_context
from tests import people_fixtures, works_fixtures
from tests.pg.server_api_fixtures import ServerApiTestCase
from tests.pg.test_works_facade import WorksFacadeTestCase
from tests.request_keys import test_key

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


class ImportRequests(ServerApiTestCase):
    def preview(self, text: str = _BIB, fmt: str = "bibtex") -> dict[str, Any]:
        return self.ok(self.send("POST", "/api/works/import-preview", {"format": fmt, "text": text}))

    def commit(self, entries: list[int], text: str = _BIB, fmt: str = "bibtex", key: str = "",
               **choices: Any) -> Any:
        return self.send("POST", "/api/works/import", {"format": fmt, "text": text, "entries": entries, **choices},
                         headers=[("PRKS-Request-Key", key or str(uuid.uuid4()))])

    def work_count(self) -> int:
        return int(self.sql("SELECT count(*) AS n FROM prks.works")[0]["n"])


class ImportRouteTests(ImportRequests):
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

    def test_a_second_import_of_one_file_is_all_known(self) -> None:
        text = ("@book{a, title={The {\\DJ}erdap: A Study}, author={{\\DJ}uri{\\'c}, Slavko}, year={1974}}\n"
                "@article{b, title={No year}, author={van der Waals, Johannes}}\n"
                "@book{c, title={By an office}, author={{World Health Organization}}, year={1990}}\n"
                "@book{d, title={With a day}, date={1991-02-03}}\n"
                "@article{e, title={With DOI}, doi={10.1/e}}\n")
        first = self.preview(text)["entries"]
        self.assertEqual({(e["duplicate"], e["probable"], e["probable_of_entry"]) for e in first}, {(None, None, None)})
        created = self.ok(self.commit([1, 2, 3, 4, 5], text))["created"]
        again = self.preview(text)["entries"]
        self.assertEqual([e["probable"] and e["probable"]["work_id"] for e in again],
                         [one["work_id"] for one in created[:4]] + [None])
        self.assertEqual(again[4]["duplicate"]["work_id"], created[4]["work_id"])
        self.assertEqual(again[0]["probable"]["title"], "The Đerdap: A Study")
        # The editor may import one anyway.
        self.assertEqual(len(self.ok(self.commit([1], text))["created"]), 1)

    def test_a_probable_match_reads_title_year_and_first_author(self) -> None:
        work = self.create_work("The Đerdap: a study", year="1974", author_text="Slavko Đurić; Ana Bo",
                                doi="10.1/mine", volume="2", doc_type="book")["id"]
        for field, hit in (
            ("title={THE DERDAP -- A STUDY}, author={Duric, S.}, year={1974}", True),
            ("title={The Đerdap, a study}, author={Đurić, S. and Other, A.}, date={1974-05-06}", True),
            ("title={The Đerdap: a study}, author={Đurić, S.}, year={1980}", False),
            ("title={The Đerdap: a study}, author={Marić, S.}, year={1974}", False),
            ("title={The Đerdap: a study}, year={1974}", False),
            ("title={The Đerdap}, author={Đurić, S.}, year={1974}", False),
            ("title={The Đerdap: a study}, author={Đurić, S.}, year={1974}, volume={3}", False),
            ("title={The Đerdap: a study}, author={Đurić, S.}, year={1974}, doi={10.1/other}", False),
        ):
            with self.subTest(field=field):
                entry = self.preview(f"@book{{k, {field}}}")["entries"][0]
                self.assertIsNone(entry["duplicate"])
                self.assertEqual(entry["probable"] and entry["probable"]["work_id"], work if hit else None)

    def test_a_probable_match_reads_the_linked_author(self) -> None:
        work = self.create_work("Linked", year="1974")["id"]
        person = self.ok(self.send("POST", "/api/persons", {"first_name": "Ana", "last_name": "de la Cruz"}))["id"]
        self.ok(self.send("POST", "/api/roles", {"person_id": person, "work_id": work, "role_type": "Author"}))
        entry = self.preview("@book{k, title={Linked}, author={Cruz, Ana}, year={1974}}")["entries"][0]
        self.assertEqual(entry["probable"], {"work_id": work, "title": "Linked"})

    def test_an_exported_interview_is_a_probable_match_of_itself(self) -> None:
        work = self.create_work("The port", year="2024", doc_type="interview")["id"]
        def link(first: str, role: str) -> None:
            person = self.ok(self.send("POST", "/api/persons", {"first_name": first, "last_name": "Horvat " + first}))["id"]
            self.ok(self.send("POST", "/api/roles", {"person_id": person, "work_id": work, "role_type": role}))
        link("Marija", "Interviewee")
        link("Jana", "Interviewer")
        entry = self.preview(self.send("GET", f"/api/bibtex/{work}").raw.decode())["entries"][0]
        self.assertEqual(entry["probable"], {"work_id": work, "title": "The port"})
        link("Ana", "Author")
        self.assertIsNone(self.preview("@misc{k, title={The port}, author={Marija, X.}, year={2024}}")["entries"][0]["probable"])

    def test_a_linked_co_author_is_no_first_author(self) -> None:
        work = self.create_work("Partly linked", year="1974", author_text="New, Author; Zec, Ana")["id"]
        person = self.ok(self.send("POST", "/api/persons", {"first_name": "Ana", "last_name": "Zec"}))["id"]
        self.ok(self.send("POST", "/api/roles", {"person_id": person, "work_id": work, "role_type": "Author"}))
        found = [self.preview(f"@book{{k, title={{Partly linked}}, author={{{name}}}, year={{1974}}}}")
                 ["entries"][0]["probable"] is not None for name in ("New, Author", "Zec, Ana")]
        self.assertEqual(found, [True, False])

    def test_a_probable_match_reads_the_author_of_the_version(self) -> None:
        work = self.create_work("Two versions", year="1974")["id"]
        self.sql("INSERT INTO prks.manifestations (library_id, id, work_id, year) SELECT library_id, %s, id, '1980' "
                 "FROM prks.works WHERE id = %s", ("MF-" + "A" * 32, work))
        for order, (name, version) in enumerate((("First", "(SELECT primary_manifestation_id FROM prks.works "
                                                  "WHERE id = r.work_id)"), ("Second", f"'MF-{'A' * 32}'"))):
            person = self.ok(self.send("POST", "/api/persons", {"first_name": "Ana", "last_name": name}))["id"]
            self.ok(self.send("POST", "/api/roles", {"person_id": person, "work_id": work, "role_type": "Author",
                                                     "order_index": order}))
            self.sql(f"UPDATE prks.roles r SET manifestation_id = {version} WHERE person_id = %s", (person,))
        found = {(name, year): self.preview(f"@book{{k, title={{Two versions}}, author={{{name}, Ana}}, "
                                            f"year={{{year}}}}}")["entries"][0]["probable"] is not None
                 for name in ("First", "Second") for year in (1974, 1980)}
        self.assertEqual(found, {("First", 1974): True, ("First", 1980): False,
                                 ("Second", 1974): False, ("Second", 1980): True})

    def test_early_years_are_told_apart(self) -> None:
        text = "@book{a, title={Annals}, year={850}}\n@book{b, title={Annals}, year={950}}\n@book{c, title={Annals}, year={850}}"
        self.assertEqual([e["probable_of_entry"] for e in self.preview(text)["entries"]], [None, None, 1])

    def test_a_probable_match_inside_one_file_names_the_earlier_entry(self) -> None:
        text = ("@book{a, title={One book}, author={Doe, Jane}, year={2001}}\n"
                "@book{a, title={Another}, author={Doe, Jane}, year={2001}}\n"
                "@book{b, title={ONE BOOK.}, author={Jane Doe}, year={2001}}\n")
        self.assertEqual([e["probable_of_entry"] for e in self.preview(text)["entries"]], [None, None, 1])
        self.assertEqual(len(self.ok(self.commit([1, 2, 3], text))["created"]), 3)

    def test_the_preview_names_unknown_tex_commands(self) -> None:
        entries = self.preview("@book{a, title={\\foo x}}\n@book{b, title={y}}")["entries"]
        self.assertEqual([e["unknown_codes"] for e in entries], [["\\foo"], []])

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
        self.assertEqual(refused, {"error": "Entry 2 has the same identifier as entry 1.",
                                   "code": "IMPORT_DUPLICATE", "duplicates": [{"number": 2, "entry": 1}]})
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

    def test_a_retry_with_the_same_key_answers_the_first_import_and_creates_nothing(self) -> None:
        """The first request committed and its answer was lost; the client retries with its key."""
        key = str(uuid.uuid4())
        text = "@misc{a, title = {No identifier}}\n@misc{b, title = {None either}}\n"
        first = self.ok(self.commit([1, 2], text, key=key))["created"]
        self.assertEqual(self.work_count(), 2)
        with mock.patch("backend.domain.works.bib_import._parsed", side_effect=AssertionError("parsed")), \
                mock.patch("backend.domain.works.work_commands.prepare_without_files",
                           side_effect=AssertionError("prepared")):
            self.assertEqual(self.ok(self.commit([1, 2], text, key=key.upper()))["created"], first)
        self.assertEqual(self.work_count(), 2)
        # The answer stays the first import's after its Works are gone.
        self.ok(self.send("DELETE", f"/api/works/{first[0]['work_id']}"))
        self.assertEqual(self.ok(self.commit([1, 2], text, key=key))["created"], first)
        self.assertEqual(self.work_count(), 1)
        # A new key is a new import.
        self.assertEqual(len(self.ok(self.commit([1, 2], text))["created"]), 2)
        self.assertEqual(self.work_count(), 3)

    def test_a_key_used_for_another_file_or_choice_is_refused(self) -> None:
        key = str(uuid.uuid4())
        text = "@misc{a, title = {One}}\n@misc{b, title = {Two}}\n"
        self.ok(self.commit([1], text, key=key))
        for entries, other in (([1, 2], text), ([1], text + "@misc{c, title = {Three}}\n")):
            with self.subTest(entries=entries, other=other):
                self.assertEqual(self.refused(self.commit(entries, other, key=key), 409)["code"],
                                 "REQUEST_KEY_REUSED")
        self.assertEqual(self.work_count(), 1)

    def test_a_request_key_belongs_to_its_user(self) -> None:
        key = str(uuid.uuid4())
        text = "@misc{a, title = {One}}\n"
        self.ok(self.commit([1], text, key=key))
        self.user("Editor", library=self.lib, role="editor")
        res = self.call("POST", "/api/works/import",
                        body={"format": "bibtex", "text": text, "entries": [1]},
                        headers=[("PRKS-Request-Key", key)],
                        cookies=self.session_cookie("Editor"), epoch=self.library_epoch())
        self.assertEqual(self.refused(res, 409)["code"], "REQUEST_KEY_REUSED")
        self.assertEqual(self.work_count(), 1)

    def test_an_import_needs_one_uuid_key(self) -> None:
        body = {"format": "bibtex", "text": _BIB, "entries": [1]}
        for headers in ([("PRKS-Request-Key", "")], [("PRKS-Request-Key", "not-a-uuid")],
                        [("PRKS-Request-Key", str(uuid.uuid4())), ("PRKS-Request-Key", str(uuid.uuid4()))]):
            with self.subTest(headers=headers):
                self.assertEqual(self.refused(self.send("POST", "/api/works/import", body, headers=headers), 400),
                                 {"error": "PRKS-Request-Key must be one UUID", "code": "invalid_request"})
        self.assertEqual(self.work_count(), 0)

    def test_a_refused_import_records_no_key(self) -> None:
        self.create_work("Mine", doi="10.1000/abc")
        key = str(uuid.uuid4())
        self.refused(self.commit([1], key=key), 409)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.request_outcomes WHERE request_key = %s",
                                  (key,))[0]["n"], 0)
        self.assertEqual(len(self.ok(self.commit([2], key=key))["created"]), 1)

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


_SHELF = (
    "@article{a, title = {Ports}, author = {Zec, Ana and New, Author}, keywords = {port, Customs, CUSTOMS}}\n"
    "@article{b, title = {Salt}, author = {Clemens, Samuel and Kos, Iva and Kovac, M.}, keywords = {salt trade; harbour}}\n"
    "@article{c, title = {Letters}, author = {New, Author}, keywords = {Salt trades, harbor}}\n"
)


class ImportChoicesTests(ImportRequests):
    """One Folder, Tags from keywords and known authors for a whole import (#2322)."""

    def setUp(self) -> None:
        super().setUp()
        self.people = {name: self.person(*name.split(), **more) for name, more in (
            ("Ana Zec", {}), ("Mark Twain", {"aliases": "Samuel Clemens"}), ("Marija Kovač", {}))}
        for _ in range(2):
            self.person("Iva", "Kos")
        self.ports = self.ok(self.send("POST", "/api/tags", {"name": "Ports"}))["id"]

    def person(self, first: str, last: str, **more: str) -> str:
        return str(self.ok(self.send("POST", "/api/persons", {"first_name": first, "last_name": last, **more}))["id"])

    def folder(self, title: str) -> str:
        return str(self.ok(self.send("POST", "/api/folders", {"title": title}))["id"])

    def tag_names(self) -> list[str]:
        return [row["name"] for row in self.sql("SELECT name FROM prks.tags ORDER BY name COLLATE \"C\"")]

    def test_the_preview_says_what_each_entry_gets(self) -> None:
        first, second, third = self.preview(_SHELF)["entries"]
        self.assertEqual(first["tags"], [{"keyword": "port", "name": "Ports", "tag_id": self.ports, "similar": None},
                                         {"keyword": "Customs", "name": "Customs", "tag_id": None, "similar": None}])
        self.assertEqual((first["skipped"], first["keyword_fields"]), (["keywords"], ["keywords"]))
        self.assertEqual([tag["name"] for tag in third["tags"]], ["salt trade", "harbor"])
        self.assertEqual([(a["name"], a["standing"], a["person"]) for a in first["authors"] + second["authors"]], [
            ("Ana Zec", "known", "Ana Zec"), ("Author New", "new", None),
            ("Samuel Clemens", "known", "Mark Twain"), ("Iva Kos", "several", None),
            ("M. Kovac", "similar", "Marija Kovač")])

    def test_one_import_files_tags_and_links_all_its_works(self) -> None:
        shelf = self.folder("Lectures and talks")
        answer = self.ok(self.commit([1, 3], _SHELF, folder_id=shelf, keywords_as_tags=True, link_authors=True))
        self.assertEqual(answer["folder"], {"id": shelf, "title": "Lectures and talks"})
        first, third = (self.ok(self.get(f"/api/works/{one['work_id']}")) for one in answer["created"])
        self.assertEqual((first["folder_id"], third["folder_id"]), (shelf, shelf))
        self.assertEqual(sorted(tag["name"] for tag in first["tags"]), ["Customs", "Ports"])
        # The name that the preview showed, though the entry that gave it is not in the import.
        self.assertEqual(sorted(tag["name"] for tag in third["tags"]), ["harbor", "salt trade"])
        self.assertEqual(self.tag_names(), ["Customs", "Ports", "harbor", "salt trade"])
        self.assertEqual([(role["id"], role["role_type"], role["credit_name"]) for role in first["roles"]],
                         [(self.people["Ana Zec"], "Author", None)])
        self.assertEqual((third["roles"], third["author_text"]), ([], "New, Author"))
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.persons")[0]["n"], 5)

    def test_the_authors_who_are_not_linked_stay_in_the_citation(self) -> None:
        created = self.ok(self.commit([1, 2], _SHELF, link_authors=True))["created"]
        first, second = (self.get(f"/api/bibtex/{one['work_id']}").raw.decode() for one in created)
        self.assertIn("@article{Zec", first)
        self.assertIn("author = {Zec, Ana and New, Author}", first)
        self.assertIn("author = {Samuel Clemens and Kos, Iva and Kovac, M.}", second)
        self.assertEqual(self.sql("SELECT alias FROM prks.person_aliases"), [{"alias": "Samuel Clemens"}])
        self.assertEqual(self.tag_names(), ["Ports"])

    def test_a_new_folder_comes_with_the_import(self) -> None:
        answer = self.ok(self.commit([1], _SHELF, new_folder=" Coast "))
        self.assertEqual(answer["folder"]["title"], "Coast")
        work = self.ok(self.get(f"/api/works/{answer['created'][0]['work_id']}"))
        self.assertEqual((work["folder_id"], work["tags"], work["roles"]), (answer["folder"]["id"], [], []))

    def test_a_refused_or_failed_import_leaves_nothing(self) -> None:
        from backend.domain.organization import links

        self.folder("Coast")
        gone = self.folder("Gone")
        self.ok(self.send("DELETE", f"/api/folders/{gone}"))
        before = (self.sql("SELECT id FROM prks.folders ORDER BY id"), self.tag_names())
        for choices, code in (({"new_folder": "coast"}, "IMPORT_FOLDER"), ({"folder_id": gone}, "IMPORT_FOLDER"),
                              ({"folder_id": gone, "new_folder": "Hills"}, "invalid_request"),
                              ({"keywords_as_tags": "yes"}, "invalid_request")):
            with self.subTest(choices=choices):
                self.assertEqual(self.refused(self.commit([1], _SHELF, **choices), 400)["code"], code)
        with mock.patch.object(links, "set_many", side_effect=ValueError("simulated failure")):
            res = self.commit([1, 2], _SHELF, new_folder="Hills", keywords_as_tags=True, link_authors=True)
        self.assertEqual(res.status, 500)
        self.assertEqual((self.sql("SELECT id FROM prks.folders ORDER BY id"), self.tag_names()), before)
        self.assertEqual(self.work_count(), 0)


_IMPORT_ROUTE = "POST /api/works/import"


class ImportIsolationTests(WorksFacadeTestCase):
    def test_a_probable_match_never_names_another_librarys_work(self) -> None:
        from backend.domain.works import bib_import

        request = {"format": "bibtex", "text": "@book{a, title={Shared title}, author={Doe, Jane}, year={2001}}"}
        mine = works_fixtures.add_work(self.db, self.ctx, self.storage, "Shared title", year="2001",
                                       author_text="Doe, Jane")
        self.assertEqual(bib_import.preview(self.db, self.ctx, request)["entries"][0]["probable"],
                         {"work_id": mine, "title": "Shared title"})
        other = self.other_actor()
        with facade_context.acting_as(other.context):
            answer = bib_import.preview(self.db, self.ctx, request)
        self.assertIsNone(answer["entries"][0]["probable"])
        self.assertNotIn(mine, str(answer))

    def test_a_probable_match_reads_the_person_interviewed_in_this_library_only(self) -> None:
        from backend.domain.works import bib_import

        request = {"format": "bibtex", "text": "@misc{a, title={The port}, author={Horvat, Ana}, year={2024}}"}
        other = self.other_actor().context
        for ctx, name in ((self.ctx, "Kos"), (other, "Horvat")):
            work = works_fixtures.add_work(self.db, ctx, self.storage, "The port", year="2024")
            role_commands.add(self.db, ctx, people_fixtures.add_person(self.db, ctx, "Ana", name), work, "Interviewee")
        with psycopg.connect(self.harness.fixture_conninfo(self.database_name), autocommit=True) as conn:
            for table in ("works", "manifestations", "roles", "persons"):
                conn.execute(f"ALTER TABLE prks.{table} DISABLE ROW LEVEL SECURITY")  # pyright: ignore
        with facade_context.acting_as(other):
            self.assertEqual(bib_import.preview(self.db, other, request)["entries"][0]["probable"],
                             {"work_id": work, "title": "The port"})
        self.assertIsNone(bib_import.preview(self.db, self.ctx, request)["entries"][0]["probable"])

    def test_another_librarys_works_are_not_duplicates_and_its_import_is_its_own(self) -> None:
        from backend.domain.works import bib_import

        mine = works_fixtures.add_work(self.db, self.ctx, self.storage, "Mine", doi="10.1000/abc")
        request = {"format": "bibtex", "text": _BIB, "entries": [1]}
        key = str(uuid.uuid4())
        self.assertEqual(bib_import.preview(self.db, self.ctx, request)["entries"][0]["duplicate"],
                         {"work_id": mine, "title": "Mine", "identifier": "doi"})
        other = self.other_actor()
        with facade_context.acting_as(other.context):
            self.assertIsNone(bib_import.preview(self.db, self.ctx, request)["entries"][0]["duplicate"])
            theirs = bib_import.commit(self.db, self.ctx, request, test_key(_IMPORT_ROUTE, key, request))
            theirs_id = theirs["created"][0]["work_id"]
        rows = self.sql("SELECT id, library_id FROM prks.works")
        self.assertEqual({row["id"]: row["library_id"] for row in rows},
                         {mine: self.actor.library_id, theirs_id: other.library_id})
        # The key is the other Library's: here it names a new request.
        with self.assertRaises(bib_import.ImportRefused) as caught:
            bib_import.commit(self.db, self.ctx, request, test_key(_IMPORT_ROUTE, key, request))
        self.assertEqual(caught.exception.detail, {"duplicates": [{"number": 1, "work_id": mine}]})

    def test_another_librarys_folder_tags_and_people_are_out_of_reach(self) -> None:
        from backend.domain.organization import folder_commands, tag_commands
        from backend.domain.people import person_commands
        from backend.domain.works import bib_import

        shelf = folder_commands.create(self.db, self.ctx, "Mine")
        tag = tag_commands.create(self.db, self.ctx, "Ports")["id"]
        person = person_commands.create(self.db, self.ctx, {"first_name": "Ana", "last_name": "Zec"})
        request = {"format": "bibtex", "text": _SHELF, "entries": [1], "keywords_as_tags": True, "link_authors": True}
        other = self.other_actor()
        with facade_context.acting_as(other.context):
            entry = bib_import.preview(self.db, self.ctx, request)["entries"][0]
            self.assertEqual([one["tag_id"] for one in entry["tags"]], [None, None])
            self.assertEqual({one["standing"] for one in entry["authors"]}, {"new"})
            reaching = {**request, "folder_id": shelf}
            with self.assertRaises(bib_import.ImportRefused):
                bib_import.commit(self.db, self.ctx, reaching, test_key(_IMPORT_ROUTE, str(uuid.uuid4()), reaching))
            bib_import.commit(self.db, self.ctx, request, test_key(_IMPORT_ROUTE, str(uuid.uuid4()), request))
        self.assertEqual({row["library_id"] for row in self.sql("SELECT library_id FROM prks.works")}, {other.library_id})
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.work_tags WHERE tag_id = %s", (tag,))[0]["n"], 0)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.roles WHERE person_id = %s", (person,))[0]["n"], 0)

    def test_another_library_cannot_read_or_close_a_key(self) -> None:
        from backend.domain import request_outcomes
        from backend.domain.works import bib_import

        request = {"format": "bibtex", "text": _BIB, "entries": [1]}
        key = str(uuid.uuid4())
        created = bib_import.commit(self.db, self.ctx, request, test_key(_IMPORT_ROUTE, key, request))
        with facade_context.acting_as(self.other_actor().context):
            self.assertEqual(request_outcomes.close_request(self.db, self.ctx, key)[0],
                             {"request_key": key, "outcome": "closed"})
        self.assertEqual(request_outcomes.close_request(self.db, self.ctx, key)[0],
                         {"request_key": key, "outcome": "committed", "route": _IMPORT_ROUTE, "response": created})

    def test_a_duplicate_request_waits_for_the_first_and_answers_its_works(self) -> None:
        import threading
        import time
        from unittest import mock

        from backend.domain.works import bib_import, work_commands

        request = {"format": "bibtex", "text": "@misc{a, title = {One}}\n", "entries": [1]}
        key = str(uuid.uuid4())
        real = work_commands.insert_without_files
        calls = {"n": 0}

        def insert_once_the_duplicate_waits(*args: Any, **kwargs: Any) -> Any:
            calls["n"] += 1
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and not self.sql(
                    "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()"):
                time.sleep(0.02)
            return real(*args, **kwargs)

        answers: list[Any] = []
        ctx = self.ctx

        def run() -> None:
            answers.append(bib_import.commit(self.db, ctx, request, test_key(_IMPORT_ROUTE, key, request)))

        with mock.patch.object(work_commands, "insert_without_files", insert_once_the_duplicate_waits):
            threads = [threading.Thread(target=run) for _ in range(2)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(30)
        self.assertEqual(calls["n"], 1, "the duplicate never ran the import")
        self.assertEqual(len(answers), 2)
        self.assertEqual(answers[0], answers[1])
        self.assertEqual(len(self.sql("SELECT id FROM prks.works")), 1)
