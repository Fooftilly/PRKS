"""Limits typed into a search: ``!a nagel !y 1970-1980`` (#2269)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from unittest import TestCase, mock

from backend.domain.organization import tag_commands
from backend.domain.people import role_commands
from backend.domain.search import bangs, queries, search_commands
from backend.domain.works import work_commands
from tests import people_fixtures
from tests.pg.test_search_fields import SearchFieldsTestCase
from tests.pg.test_search_text import TextTestCase

CASES = json.loads((Path(__file__).parents[1] / "fixtures" / "search_bangs.json").read_text(encoding="utf-8"))


class ParseTests(TestCase):
    def test_the_text_and_the_clauses(self) -> None:
        for case in CASES["searches"]:
            with self.subTest(written=case["written"]):
                found = bangs.parse(case["written"])
                self.assertEqual((found.text, [[clause.kind, clause.value] for clause in found.clauses]),
                                 (case["text"], case["clauses"]))

    def test_years(self) -> None:
        for written, first, last in CASES["years"]:
            with self.subTest(written=written):
                self.assertEqual(bangs.year_span(written), (first, last))
        for written in CASES["notYears"]:
            with self.subTest(written=written):
                self.assertIsNone(bangs.year_span(written))

    def test_names_of_a_status_and_a_type(self) -> None:
        for names, cases in ((bangs.STATUS_NAMES, CASES["statuses"]), (bangs.TYPE_NAMES, CASES["types"])):
            for written, keys in cases:
                with self.subTest(written=written):
                    self.assertEqual(sorted(bangs.named(names, written)), sorted(keys))


class BangTests(SearchFieldsTestCase):
    def check(self, cases: dict[str, list[str]]) -> None:
        for query, works in cases.items():
            with self.subTest(query=query):
                self.assertEqual(sorted(self.found(query)), sorted(works))

    def test_an_author_is_a_credit_or_a_linked_person(self) -> None:
        text = self.work("One", author_text="Thomas Nagel")
        linked = self.work("Two")
        self.work("Nagel in the title", abstract="On Nagel.")
        person = people_fixtures.add_person(self.db, self.ctx, "Ernest", "Nagel", aliases="Đorđe N.")
        role_commands.add(self.db, self.ctx, person, linked, "Editor")
        self.check({"!a nagel": [text, linked], "!author nagel ernest": [linked], "!a \"thomas nagel\"": [text],
                    "!a \"nagel thomas\"": [], "!a djordje": [linked], "!a nagel,": [text, linked], "!a ...": [],
                    "!a nagel !a thomas": [text], "one !a nagel": [text], "one !a ernest": []})

    def test_a_year_or_a_span_overlaps_the_year_of_the_file(self) -> None:
        old, span, dated, vague = (self.work("A", year="1974"), self.work("B", year="1978-1981"),
                                   self.work("C", published_date="1990-05-02"), self.work("D", year="c. 1985"))
        plato = self.work("E", year="399 BCE")
        self.work("F")
        month = self.work("G", published_date="2001-12")
        self.check({"!y 2010": [], "!y 2001": [month], "!y 1974": [old], "!y 1970-1980": [old, span], "!y 1981-": [span, dated, vague, month], "!y -100": [plato],
                    "!y 1974 !y 1990": [old, dated], "!y soon": []})

    def test_a_journal_and_a_tag(self) -> None:
        mind = self.work("A", journal="Mind & Language", publisher="Oxford")
        other = self.work("B", journal="Analysis", publisher="Mind")
        tag = self.tag("philosophy of mind", mind)
        tag_commands.add_alias(self.db, self.ctx, tag, "Geist")
        self.tag("mind", other)
        self.tag("philosophy", other)
        self.check({"!j mind": [mind], "!j language mind": [mind], "!j \"language mind\"": [], "!t philosophy mind": [mind],
                    "!t geist": [mind], "!t geist mind": [], "!t mind": [mind, other], "!t philosophy !t mind": [mind, other]})

    def test_the_notes_and_nothing_else(self) -> None:
        noted, other = self.work("A"), self.work("B", abstract="An explanatory gap.")
        work_commands.update_metadata(self.db, self.ctx, noted, {"text_content": "The *explanatory* gap, Đurić."})
        self.check({"!n explanatory gap": [noted], "!n \"explanatory gap\"": [noted], "!n \"gap explanatory\"": [],
                    "!n djuric": [noted], "!n xplan": [noted], "gap !n gap": [noted], "gap": [noted, other]})
        self.assertEqual(self.places("!n gap"), [("notes", None, None)])

    def test_a_status_and_a_type(self) -> None:
        planned = self.work("A", status="Planned", doc_type="book")
        paused = self.work("B", status="Paused", doc_type="phdthesis")
        self.check({"!s planned": [planned], "!s planned !s paused": [planned, paused], "!s planned !type thesis": [],
                    "!type thesis": [paused], "!type book": [planned], "!s unheard": []})

    def test_the_results_keep_their_order(self) -> None:
        later = self.work("Note", abstract="Qualia here.", author_text="Nagel")
        first = self.work("Qualia", author_text="Nagel")
        self.work("Qualia two")
        self.assertEqual(self.found("qualia !a nagel"), [first, later])

    def test_the_author_and_publisher_fields_limit_too(self) -> None:
        mine = self.work("A", author_text="Nagel", publisher="Oxford", year="1974")
        self.work("B", author_text="Nagel", publisher="Cambridge", year="1974")
        rows = search_commands.search(self.db, self.ctx, q="!y 1974",
                                      filters=search_commands.Filters(author="nagel", publisher="oxford"))
        self.assertEqual([row["id"] for row in rows], [mine])

    def test_too_many_limits_are_refused(self) -> None:
        with self.assertRaises(queries.QueryRefused) as refused:
            self.rows("!a x " * (bangs.MAX_CLAUSES + 1))
        self.assertEqual(refused.exception.code, "QUERY_TOO_COMPLEX")

    def test_a_bang_without_words_limits_nothing(self) -> None:
        work = self.work("Mind")
        self.check({"mind !a": [work], "!a": [], "Mind!": [work], "!mind": [work]})

    def test_another_library_has_none_of_them(self) -> None:
        work = self.work("A", author_text="Nagel", year="1974", journal="Mind", status="Planned", doc_type="book")
        self.tag("qualia", work)
        work_commands.update_metadata(self.db, self.ctx, work, {"text_content": "gap"})
        for query in ("!a nagel", "!y 1974", "!j mind", "!s planned", "!type book", "!t qualia", "!n gap"):
            with self.subTest(query=query):
                self.assertEqual(self.found(query), [work])
                self.assertEqual(search_commands.search(self.db, self.other_actor().context, q=query, any_mode=True), [])


class PdfBangTests(TextTestCase):
    def test_the_text_of_the_pdf_and_nothing_else(self) -> None:
        self.fake = "What it is like to be a bat."
        work = self.pdf_work("Chiroptera", "ignored")
        self.run_jobs()
        for query, found in (("!pdf bat", [work]), ("!pdf \"what it is like\"", [work]), ("!pdf chiroptera", []),
                             ("chiroptera !pdf bat", [work]), ("!pdf bat !n bat", [])):
            for any_mode in (True, False):
                with self.subTest(query=query, any_mode=any_mode):
                    rows = search_commands.search(self.db, self.ctx, q=query, any_mode=any_mode)
                    self.assertEqual([row["id"] for row in rows], found)
                    self.assertEqual([row["matches"] for row in rows],
                                     [[{"field": "pdf", "text": None, "alias": None}]] * len(found))

    def test_files_that_a_limit_leaves_out_do_not_push_a_match_out(self) -> None:
        self.fake = "What it is like to be a bat."
        wanted = self.pdf_work("Mine", "ignored")
        work_commands.update_metadata(self.db, self.ctx, wanted, {"author_text": "Nagel"})
        for title in ("Newer", "Newest"):
            self.pdf_work(title, "ignored")
        self.run_jobs()
        with mock.patch.object(search_commands, "FILE_TEXT_LIMIT", 1):
            for query, author in (("bat !a nagel", ""), ("bat", "nagel")):
                with self.subTest(query=query):
                    rows = search_commands.search(self.db, self.ctx, q=query, any_mode=True,
                                                  filters=search_commands.Filters(author=author))
                    self.assertEqual([row["id"] for row in rows], [wanted])
