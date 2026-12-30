"""All fields search every field, and a phrase in quotation marks is one phrase (#2267, #2268; §8.3)."""

from __future__ import annotations

from typing import Any

from backend.domain.identity.library_scope import library_query
from backend.domain.organization import tag_commands
from backend.domain.search import queries, search_commands
from backend.domain.works import work_commands
from tests import works_fixtures
from tests.pg.test_search_refresh import SearchTestCase
from tests.pg.test_search_text import TextTestCase


class QueryTests(SearchTestCase):
    def test_every_kind_of_quotation_marks_holds_a_phrase(self) -> None:
        for written in ('"a b"', "“a b”", "”a b”", "„a b“", "„a b”", "«a b»", "»a b«", '„a b"'):
            with self.subTest(written=written):
                self.assertEqual(queries.parse_query(f"x {written} y"), queries.Query(["x", "a", "b", "y"], ["a b"], ["x", "y"]))

    def test_an_unclosed_or_empty_pair_is_no_phrase(self) -> None:
        for written in ('"a b', "„a b", "a b”", "«a b", "a \"\" b", "a “ ” b", "it's b's"):
            with self.subTest(written=written):
                self.assertEqual(queries.parse_query(written).phrases, [])

    def test_the_address_of_a_doi_is_the_doi(self) -> None:
        for written in ("https://doi.org/10.1/x", "http://dx.doi.org/10.1/x", "doi.org/10.1/x", "doi:10.1/x",
                        "DOI: 10.1/x"):
            with self.subTest(written=written):
                self.assertEqual(queries.parse_query(written).tokens, ["10.1/x"])
                self.assertEqual(queries.parse_query(f'"{written}"').phrases, ["10.1/x"])


class SearchFieldsTestCase(SearchTestCase):
    def work(self, title: str, **fields: Any) -> str:
        return works_fixtures.add_work(self.db, self.ctx, self.storage, title, **fields)

    def tag(self, name: str, *works: str) -> str:
        tag_id = str(tag_commands.create(self.db, self.ctx, name)["id"])
        for work in works:
            tag_commands.tag_work(self.db, self.ctx, work, tag_id)
        return tag_id

    def rows(self, q: str) -> list[dict[str, Any]]:
        return search_commands.search(self.db, self.ctx, q=q, any_mode=True)

    def found(self, q: str) -> list[str]:
        return [row["id"] for row in self.rows(q)]

    def places(self, q: str) -> list[tuple[str, Any, Any]]:
        (row,) = self.rows(q)
        return [(match["field"], match["text"], match["alias"]) for match in row["matches"]]


class FieldTests(SearchFieldsTestCase):
    def test_each_field_finds_its_file_and_is_named(self) -> None:
        fields = {"journal": "The Philosophical Review", "location": "Ithaca", "year": "1974",
                  "doi": "https://doi.org/10.1007/s11098-020-01234_x", "isbn": "978-0-19-511789-9",
                  "publisher": "Cornell Press"}
        work = self.work("Bat", **fields)
        self.work("Other", journal="Mind")
        for query, field in (
            ("philosophical review", "journal"), ("ithaca", "location"), ("1974", "year"),
            ("10.1007/s11098-020-01234_x", "doi"), ("https://doi.org/10.1007/s11098-020-01234_x", "doi"),
            ("doi:10.1007/s11098", "doi"), ("9780195117899", "isbn"), ("978-0-19-511789-9", "isbn"),
            ("cornell", "publisher"),
        ):
            with self.subTest(query=query):
                self.assertEqual(self.found(query), [work])
                self.assertEqual(self.places(query), [(field, fields[field], None)])

    def test_the_archive_and_the_collection_of_a_document_are_one_field(self) -> None:
        work = self.work("Letter")
        work_commands.update_metadata(self.db, self.ctx, work, {
            "archive_name": "State Archive", "archive_collection": "Harbour Office", "archive_box": "Carton"})
        for query in ("state archive", "harbour"):
            self.assertEqual(self.places(query), [("archive", "State Archive, Harbour Office", None)])
        self.assertEqual(self.found("carton"), [])

    def test_words_of_different_fields_work_together(self) -> None:
        work = self.work("What Is It Like", author_text="Thomas Nagel", journal="Philosophical Review")
        self.tag("qualia", work)
        self.assertEqual(self.found("nagel qualia"), [work])
        self.assertEqual(self.places("nagel qualia philosophical"),
                         [("journal", "Philosophical Review", None), ("tag", "qualia", None)])

    def test_a_match_in_the_title_or_a_credit_needs_no_field(self) -> None:
        self.work("Mind and World", author_text="John McDowell", journal="Mind", abstract="On mind.")
        self.assertEqual(self.places("mind mcdowell"), [])

    def test_other_punctuation_in_a_title_a_credit_or_a_field_is_the_same_place(self) -> None:
        self.work("Moving", author_text="Tim O'Reilly", journal="Mind")
        self.work("Reading O'Connor")
        self.work("Bridges", publisher="D'Arcy Press", abstract="On stone.")
        self.assertEqual(self.places("O’Reilly"), [])
        self.assertEqual(self.places("O’Connor"), [])
        self.assertEqual(self.places("D’Arcy"), [("publisher", "D'Arcy Press", None)])

    def test_a_phrase_is_explained_by_whole_words(self) -> None:
        work = self.work("Earth", journal="Art", abstract="A state of the art.")
        self.assertEqual(self.places('"art"'), [("journal", "Art", None)])
        self.assertEqual(self.places('"of the art" earth'), [("abstract", None, None)])
        self.assertEqual(self.places("art"), [])
        work_commands.update_metadata(self.db, self.ctx, work, {"text_content": "Fine\nart school."})
        self.assertEqual(self.places('"art school"'), [("notes", None, None)])

    def test_the_abstract_and_the_note_are_named_without_their_text(self) -> None:
        work = self.work("Plain", abstract="On supervenience.")
        work_commands.update_metadata(self.db, self.ctx, work, {"text_content": "Compare emergence."})
        self.assertEqual(self.places("supervenience"), [("abstract", None, None)])
        self.assertEqual(self.places("emergence"), [("notes", None, None)])
        self.assertEqual(self.places("mergenc"), [("notes", None, None)])
        self.assertEqual(self.places("perven"), [("abstract", None, None)])

    def test_the_summary_of_the_user_is_named_and_the_abstract_goes_first(self) -> None:
        work = self.work("Plain", abstract="On supervenience.")
        work_commands.update_metadata(self.db, self.ctx, work, {"my_summary": "Supervenience is weak\nemergence here."})
        self.assertEqual(self.places("emergence"), [("summary", None, None)])
        self.assertEqual(self.places("mergenc"), [("summary", None, None)])
        self.assertEqual(self.places('"weak emergence"'), [("summary", None, None)])
        self.assertEqual(self.places("supervenience"), [("abstract", None, None)])

    def test_a_detail_ranks_below_a_title_and_an_author_and_above_an_abstract(self) -> None:
        abstract = self.work("One", abstract="Noema everywhere.")
        journal = self.work("Two", journal="Noema")
        author = self.work("Three", author_text="Noema Writer")
        title = self.work("Noema")
        self.assertEqual(self.found("noema"), [title, author, journal, abstract])

    def test_an_edit_of_a_field_updates_the_results(self) -> None:
        work = self.work("Edited", journal="Analysis")
        work_commands.update_metadata(self.db, self.ctx, work, {"journal": "Synthese"})
        self.assertEqual(self.found("analysis"), [])
        self.assertEqual(self.found("synthese"), [work])


class TagTests(SearchFieldsTestCase):
    def test_a_tag_names_every_alias_that_holds_a_word(self) -> None:
        tag = self.tag("consciousness", self.work("Bats"))
        for alias in ("awareness", "sentience"):
            tag_commands.add_alias(self.db, self.ctx, tag, alias)
        for query, alias in (("consciousness", None), ("consciousness awareness", "awareness"),
                             ("sentience awareness", "awareness, sentience")):
            with self.subTest(query=query):
                self.assertEqual(self.rows(query)[0]["matches"], [{"field": "tag", "text": "consciousness", "alias": alias}])

    def test_a_tag_and_each_alias_find_the_file_until_they_go(self) -> None:
        work = self.work("Tagged")
        tag = self.tag("thesis chapter 2", work)
        self.assertEqual(self.found("chapter thesis"), [work])
        tag_commands.add_alias(self.db, self.ctx, tag, "dissertation")
        self.assertEqual(self.places("dissertation"), [("tag", "thesis chapter 2", "dissertation")])
        tag_commands.delete_alias(self.db, self.ctx, tag, "Dissertation")
        self.assertEqual(self.found("dissertation"), [])
        tag_commands.untag_work(self.db, self.ctx, work, tag)
        self.assertEqual(self.found("thesis"), [])

    def test_a_merge_gives_every_file_both_names(self) -> None:
        first, second = self.work("First"), self.work("Second")
        source, target = self.tag("consciousness", first), self.tag("awareness", second)
        tag_commands.merge(self.db, self.ctx, source, target)
        for query in ("consciousness", "awareness"):
            with self.subTest(query=query):
                self.assertCountEqual(self.found(query), [first, second])

    def test_a_deleted_tag_finds_nothing(self) -> None:
        tag = self.tag("passing", self.work("Untagged"))
        tag_commands.delete(self.db, self.ctx, tag)
        self.assertEqual(self.found("passing"), [])

    def test_another_librarys_tag_details_and_phrases_are_never_found_or_changed(self) -> None:
        self.bind(self.other_actor().context)
        theirs = self.work("Theirs", journal="Shared Journal")
        work_commands.update_metadata(self.db, self.ctx, theirs, {"my_summary": "Shared words"})
        their_tag = self.tag("shared tag", theirs)
        before = self.row(theirs)
        self.bind(self.actor.context)
        mine = self.work("Mine", journal="Shared Journal")
        work_commands.update_metadata(self.db, self.ctx, mine, {"my_summary": "Shared words"})
        tag = self.tag("shared tag", mine)
        tag_commands.add_alias(self.db, self.ctx, tag, "my alias")
        for query in ("shared journal", "shared tag", '"shared tag"', '"shared journal"', "shared words", '"shared words"'):
            with self.subTest(query=query):
                self.assertEqual(self.found(query), [mine])
        with self.assertRaises(ValueError):
            tag_commands.add_alias(self.db, self.ctx, their_tag, "stolen")
        self.assertEqual(self.row(theirs), before)
        self.assertEqual(library_query(self.db, self.ctx, lambda scope: queries.matches(scope, "shared", [theirs])), {})


class PhraseTests(SearchFieldsTestCase):
    def test_a_phrase_is_found_only_in_its_order(self) -> None:
        right = self.work("A Fundamental, Theory of Mind")
        self.work("Theory Fundamental")
        self.work("Fundamental Results", abstract="A theory.")
        self.work("Fundamental Theoryless Talk")
        for query in ('"fundamental theory"', "“fundamental theory”", "„Fundamental Theory“", "«fundamental theory»"):
            with self.subTest(query=query):
                self.assertEqual(self.found(query), [right])
        self.assertEqual(len(self.found("fundamental theory")), 4)

    def test_a_phrase_and_words_work_together(self) -> None:
        nagel = self.work("The Fundamental Theory", author_text="Nagel")
        self.work("The Fundamental Theory again", author_text="Other")
        self.assertEqual(self.found('nagel "fundamental theory"'), [nagel])
        self.assertEqual(self.found('"fundamental theory" "the fundamental" nagel'), [nagel])

    def test_a_phrase_never_runs_from_one_field_or_name_into_the_next(self) -> None:
        work = self.work("On Fundamental", author_text="Theory Smith", journal="Theory Today")
        self.tag("a red", work)
        self.tag("blue b", work)
        self.assertEqual(self.found('"fundamental theory"'), [])
        self.assertEqual(self.found('"red blue"'), [])
        self.assertEqual(self.found('"blue b"'), [work])

    def test_a_phrase_folds_as_words_do(self) -> None:
        work = self.work("Đurić i teorija saznanja")
        for query in ('"Djurić i"', '"đurić i teorija"', '"DURIC I"', '"Ђурић и теорија"'):
            with self.subTest(query=query):
                self.assertEqual(self.found(query), [work])

    def test_each_word_of_a_phrase_has_its_own_spelling_of_a_dj(self) -> None:
        work = self.work("Đurić Đukić")
        for query in ('"Djuric Dukic"', '"Duric Djukic"', '"Đurić Djukić"', '"Djuric Djukic"', '"Ђурић Ђукић"'):
            with self.subTest(query=query):
                self.assertEqual(self.found(query), [work])
        self.assertEqual(self.found('"Đukić Đurić"'), [])

    def test_a_phrase_of_a_script_without_spaces(self) -> None:
        work = self.work("量子力学の基礎")
        self.assertEqual(self.found('"量子力学"'), [work])

    def test_an_unclosed_mark_and_wildcards_are_plain(self) -> None:
        work = self.work("Fundamental Theory")
        self.assertEqual(self.found('"fundamental theory'), [work])
        self.assertEqual(self.found('"fund% theory"'), [])
        self.assertEqual(self.found('"—" fundamental'), [work])


class PdfPhraseTests(TextTestCase):
    def test_a_phrase_over_a_line_break_and_a_broken_word_is_found(self) -> None:
        self.fake = "Nothing about a funda-\nmental\n theory here, a well-\nknown one."
        work = self.pdf_work("Broken lines", "ignored")
        self.run_jobs()
        for query in ('"fundamental theory"', '"well-known one"', '"well known one"', '"here a well known one"', "fundamental"):
            with self.subTest(query=query):
                self.assertEqual(self.found(query), [work])
        for query in ('"mental theory"', '"a funda"', '"theory fundamental"'):
            with self.subTest(query=query):
                self.assertEqual(self.found(query), [])
        rows = search_commands.search(self.db, self.ctx, q='"fundamental theory"', any_mode=True)
        self.assertEqual([(row["id"], row["matches"]) for row in rows],
                         [(work, [{"field": "pdf", "text": None, "alias": None}])])
