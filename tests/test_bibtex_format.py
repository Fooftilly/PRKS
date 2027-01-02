"""BibLaTeX entries from a citation record, without a database (``backend.domain.works.bibtex_format``)."""

from __future__ import annotations

import copy
import re
import unittest

from backend.domain.works import bibtex_format
from backend.domain.works.bib_import_parse import parse_bibtex
from backend.domain.works.bibtex_format import format_bibtex
from backend.domain.works.metadata_rules import DOC_TYPES
from tests.bibtex_entry import assert_one_bibtex_entry


def field_lines(text: str, name: str) -> list[str]:
    return [line for line in text.splitlines() if line.startswith(f"  {name} = ")]


class EntryTestCase(unittest.TestCase):
    def entry(self, work: dict, export_fields: dict | None = None) -> str:
        record = {"title": "T", "year": "2000", "doc_type": "article", **work}
        text = format_bibtex(record, [], export_fields or {}, video=False)
        assert_one_bibtex_entry(self, text)
        return text


class PaperCopyTests(EntryTestCase):
    def test_library_says_where_the_copy_is_and_until_when(self) -> None:
        for work, line in (
            ({"copy_kind": "paper", "copy_place": "Home, shelf 3 & 4"}, r"  library = {Home, shelf 3 \& 4},"),
            ({"copy_kind": "paper", "copy_place": "City", "borrowed_until": "2027-01-20"},
             "  library = {City, borrowed until 2027-01-20},"),
            ({"copy_kind": "paper", "borrowed_until": "2027-01-20"}, "  library = {borrowed until 2027-01-20},"),
        ):
            with self.subTest(work=work):
                self.assertEqual(field_lines(self.entry(work), "library"), [line])
                self.assertEqual(field_lines(self.entry(work, {"library": False}), "library"), [])
        for work in ({}, {"copy_kind": "paper"}, {"copy_kind": "", "copy_place": "Left over"}):
            self.assertEqual(field_lines(self.entry(work), "library"), [], work)


class InterviewTests(unittest.TestCase):
    CREDITS = [{"role_type": role, "first_name": first, "last_name": last, "credit_name": ""}
               for role, first, last in (("Interviewer", "Jana", "Novak"), ("Interviewer", "Ivo", "R & D"),
                                         ("Interviewee", "Marija", "Horvat"))]

    def test_an_interview_names_both_sides_in_fields_that_biblatex_knows(self) -> None:
        work = {"title": "The port", "year": "2024", "doc_type": "interview"}
        text = format_bibtex(work, self.CREDITS, {}, video=False)
        assert_one_bibtex_entry(self, text)
        self.assertEqual(text, "@misc{Horvat2024,\n  title = {The port},\n  type = {Interview},\n"
                               "  titleaddon = {Interview by Jana Novak and Ivo R \\& D},\n"
                               "  author = {Horvat, Marija},\n  year = {2024},\n}")
        for day, year, line in (("2024-05-03", "2024", ["  date = {2024-05-03},"]), ("2024-05-03", "", ["  date = {2024-05-03},"]),
                                ("2024-05-03", "2023", []), ("2024-05", "2024", []), ("2024-02-31", "2024", [])):
            dated = format_bibtex({**work, "year": year, "published_date": day}, self.CREDITS, {}, video=False)
            self.assertEqual(field_lines(dated, "date"), line, (day, year))
        self.assertNotIn("titleaddon", format_bibtex(work, self.CREDITS, {"interviewer": False}, video=False))
        for credit, reads in (("Smith, Jr., John", "John Smith Jr."), ("John Smith", "John Smith"), ("A, B, C, D", "A, B, C, D")):
            text = format_bibtex(work, [{**self.CREDITS[0], "credit_name": credit}], {}, video=False)
            self.assertEqual(field_lines(text, "titleaddon"), [f"  titleaddon = {{Interview by {reads}}},"])
        self.assertTrue(format_bibtex({**work, "doc_type": "audio"}, [], {}, video=False).startswith("@audio{"))


class ArchiveDocumentTests(unittest.TestCase):
    def test_a_letter_names_its_recipient_and_where_it_lies(self) -> None:
        work = {"title": "On the ships", "published_date": "1891-03-14", "doc_type": "archival", "archive_name": "State Archive",
                "archive_collection": "Office & Port", "archive_box": "4", "archive_folder": "12"}
        credits = [{"role_type": role, "first_name": first, "last_name": last, "credit_name": ""}
                   for role, first, last in (("Author", "Milena", "Horvat"), ("Recipient", "Luka", "Novak"))]
        text = format_bibtex(work, credits, {}, video=False)
        assert_one_bibtex_entry(self, text)
        self.assertEqual(text, "@misc{Horvat1891,\n  title = {On the ships},\n  type = {Letter},\n"
                               "  titleaddon = {Letter to Luka Novak},\n  author = {Horvat, Milena},\n  year = {1891},\n"
                               "  date = {1891-03-14},\n  howpublished = {State Archive, Office \\& Port, Box 4, Folder 12},\n}")
        other_year = format_bibtex({**work, "year": "1890–1892"}, credits, {}, video=False)
        self.assertEqual(field_lines(other_year, "year") + field_lines(other_year, "date"), ["  year = {1891},", "  date = {1891-03-14},"])
        no_day = format_bibtex({**work, "year": "1890–1892", "published_date": "1891"}, credits, {}, video=False)
        self.assertEqual((field_lines(no_day, "year"), field_lines(no_day, "date")), (["  year = {1890–1892},"], []))
        hidden = format_bibtex(work, credits, {"year": False}, video=False)
        self.assertEqual(field_lines(hidden, "year") + field_lines(hidden, "date"), [])
        self.assertIn("  type = {Archive document},", format_bibtex(work, [], {}, video=False))
        self.assertEqual(field_lines(format_bibtex({**work, "doc_type": "book"}, credits, {}, video=False), "titleaddon"),
                         ["  titleaddon = {Addressed to Luka Novak},"])
        self.assertEqual(field_lines(format_bibtex(work, credits, {"archive": False}, video=False), "howpublished"), [])


class FilmAndLectureTests(unittest.TestCase):
    def test_a_film_or_lecture_comes_back_as_its_own_type(self) -> None:
        for doc_type in ("film", "lecture"):
            with self.subTest(doc_type=doc_type):
                text = format_bibtex({"title": "On the ships", "year": "1961", "doc_type": doc_type}, [], {}, video=True)
                assert_one_bibtex_entry(self, text)
                self.assertTrue(text.startswith("@misc{"))
                self.assertEqual(field_lines(text, "type"), [f"  type = {{{doc_type.capitalize()}}},"])
                (entry,) = parse_bibtex(text).entries
                self.assertEqual(entry.fields["doc_type"], doc_type)


class DoiTests(EntryTestCase):
    def test_a_valid_doi_is_written_unchanged(self) -> None:
        for stored, doi in (
            ("10.1000/xyz", "10.1000/xyz"),
            ("10.1000/a_b<c>;d#e%", "10.1000/a_b<c>;d#e%"),
            ("10.1000.5/a%20b", "10.1000.5/a%20b"),
            ("  10.1000/xyz\n", "10.1000/xyz"),
            ("https://doi.org/10.1000/xyz", "10.1000/xyz"),
            ("http://dx.doi.org/10.1000/xyz", "10.1000/xyz"),
            ("doi: 10.1000/xyz", "10.1000/xyz"),
            ("DOI:10.1000/xyz", "10.1000/xyz"),
            ("HTTPS://DOI.ORG/10.1000/xyz", "10.1000/xyz"),
            ("https://doi.org/10.1000/a%23b", "10.1000/a#b"),
            ("https://doi.org/10.1000/a%2523b", "10.1000/a%23b"),
            ("https://doi.org/10.1000/%C3%A9", "10.1000/\u00e9"),
            ("doi:10.1000/a%23b", "10.1000/a%23b"),
        ):
            with self.subTest(stored=stored):
                text = self.entry({"doi": stored})
                self.assertEqual(field_lines(text, "doi"), [f"  doi = {{{doi}}},"])
                self.assertEqual(field_lines(text, "note"), [])

    def test_an_invalid_doi_is_kept_as_text_in_note(self) -> None:
        for stored, note in (
            ("10.1000/a b", "Invalid DOI: 10.1000/a b"),
            ("10.1000/a\tb", "Invalid DOI: 10.1000/a b"),
            ("10.1000/a\nb", "Invalid DOI: 10.1000/a b"),
            ("10.1000/a\x0b\x0cb", "Invalid DOI: 10.1000/a b"),
            ("10.1000/a\x01b", "Invalid DOI: 10.1000/a[U+0001]b"),
            ("10.1000/a\x7f\x9fb", "Invalid DOI: 10.1000/a[U+007F][U+009F]b"),
            ("10.1000/a \u6f22", "Invalid DOI: 10.1000/a [U+6F22]"),
            ("10.1000/a \U0001f9ea", "Invalid DOI: 10.1000/a [U+1F9EA]"),
            ("10.1000/a\u00a0\u2028b", "Invalid DOI: 10.1000/a b"),
            ("10.1000/[U+0041] b", "Invalid DOI: 10.1000/[U+005B]U+0041] b"),
            ("https://doi.org/10.1000/a%20b", "Invalid DOI: https://doi.org/10.1000/a\\%20b"),
            ("https://doi.org/10.1000/a%2", "Invalid DOI: https://doi.org/10.1000/a\\%2"),
            ("https://doi.org/10.1000/a%zzb", "Invalid DOI: https://doi.org/10.1000/a\\%zzb"),
            ("https://doi.org/10.1000/a%FFb", "Invalid DOI: https://doi.org/10.1000/a\\%FFb"),
            ("https://doi.org/10.1000/x?ref=y", "Invalid DOI: https://doi.org/10.1000/x?ref=y"),
            ("https://doi.org/10.1000/x#top", "Invalid DOI: https://doi.org/10.1000/x\\#top"),
            ("https://doi.org/", "Invalid DOI: https://doi.org/"),
            ("https://doi.org:8443/10.1000/x", "Invalid DOI: https://doi.org:8443/10.1000/x"),
            ("10.1000/50% & #1_$", "Invalid DOI: 10.1000/50\\% \\& \\#1\\_\\$"),
            ("10.1000/", "Invalid DOI: 10.1000/"),
            ("10./x", "Invalid DOI: 10./x"),
            ("abc", "Invalid DOI: abc"),
            ("https://example.org/10.1000/x", "Invalid DOI: https://example.org/10.1000/x"),
            ("  not a doi  ", "Invalid DOI: not a doi"),
        ):
            with self.subTest(stored=stored):
                text = self.entry({"doi": stored})
                self.assertEqual(field_lines(text, "doi"), [])
                self.assertEqual(field_lines(text, "note"), [f"  note = {{{note}}},"])
                if "%" not in stored:
                    self.assertNotIn("%", text)

    def test_a_valid_doi_doi_cannot_hold_is_kept_in_note(self) -> None:
        for stored, note in (
            ("10.1000/{x}", "DOI not representable in BibTeX: 10.1000/\\{x\\}"),
            ("10.1000/a}b", "DOI not representable in BibTeX: 10.1000/a{\\textbraceright}b"),
            ("10.1000/a\\b", "DOI not representable in BibTeX: 10.1000/a\\textbackslash{}b"),
            ("https://doi.org/10.1000/%7Bx%7D", "DOI not representable in BibTeX: 10.1000/\\{x\\}"),
            ("10.1000/\u6f22{x}", "DOI not representable in BibTeX: 10.1000/[U+6F22]\\{x\\}"),
        ):
            with self.subTest(stored=stored):
                text = self.entry({"doi": stored})
                self.assertEqual(field_lines(text, "doi"), [])
                self.assertEqual(field_lines(text, "note"), [f"  note = {{{note}}},"])

    def test_an_empty_or_blank_doi_writes_nothing(self) -> None:
        for stored in (None, "", " ", "\t\n "):
            with self.subTest(stored=repr(stored)):
                text = self.entry({"doi": stored})
                self.assertEqual(field_lines(text, "doi"), [])
                self.assertEqual(field_lines(text, "note"), [])

    def test_the_doi_toggle_also_controls_the_note(self) -> None:
        for stored in ("10.1000/xyz", "10.1000/a b"):
            with self.subTest(stored=stored):
                text = self.entry({"doi": stored}, {"doi": False})
                self.assertEqual(field_lines(text, "doi") + field_lines(text, "note"), [])

    def test_the_note_comes_before_the_abstract(self) -> None:
        text = self.entry({"doi": "bad doi", "abstract": "A"})
        self.assertLess(text.index("  note = "), text.index("  abstract = "))

    def test_the_record_is_not_changed(self) -> None:
        for stored in ("10.1000/xyz", " https://doi.org/10.1000/a b ", ""):
            with self.subTest(stored=stored):
                record = {"title": "T", "doi": stored}
                before = copy.deepcopy(record)
                format_bibtex(record, [], {}, video=False)
                self.assertEqual(record, before)


class RoundTripTests(EntryTestCase):
    def test_the_import_reads_back_the_exported_text(self) -> None:
        record = {
            "title": "Đaci -- i --- „đačić“ – a — ``b'' ''c'' `d' \\DJ {x} 50% & $5", "author_text": "Đurić, Slavko; Žižek -- Bo, Ana",
            "journal": "Œuvres – Łódź -- Příliš", "publisher": "", "location": "Đakovo; Niš -- Pirot", "edition": "2--3",
            "year": "1990--1991", "volume": "1--2", "issue": "3--4", "pages": "12--34", "abstract": "First --- one.\n\nSecond ``two''.",
            "isbn": "978-0-306-40615-7", "doi": "10.1000/a--b", "source_url": "https://example.org/a--b''c",
        }
        read = parse_bibtex(self.entry(record)).entries[0]
        self.assertEqual(read.fields, {**{k: v for k, v in record.items() if v}, "doc_type": "article"})
        self.assertEqual((read.skipped, read.unknown), ((), ()))


class NoteTests(unittest.TestCase):
    """PRKS stores no note, so ``note`` holds only parts the export writes; each part is kept."""

    def test_every_part_is_kept_in_order(self) -> None:
        self.assertEqual(bibtex_format._bibtex_note(["First  part", "Invalid DOI: 10.1/a b"]),
                         "First part; Invalid DOI: 10.1/a b")

    def test_each_part_is_plain_text(self) -> None:
        self.assertEqual(bibtex_format._bibtex_note(["a{b}", "50%\n\x02"]), "a\\{b\\}; 50\\% [U+0002]")

    def test_every_character_becomes_printable_ascii(self) -> None:
        characters = [*range(0x20), *range(0x7f, 0x800), 0x2028, 0x6F22, 0xFFFD, 0x1F9EA, 0x10FFFF]
        note = bibtex_format._bibtex_note(["".join(map(chr, characters))])
        self.assertTrue(note.isascii() and note.isprintable(), note)


class UrlTests(EntryTestCase):
    def url(self, stored: str) -> list[str]:
        return field_lines(self.entry({"doc_type": "online", "source_kind": "pdf", "source_url": stored}), "url")

    def test_unsafe_characters_are_percent_encoded(self) -> None:
        for stored, url in (
            ("https://e.x/a b", "https://e.x/a%20b"),
            ("https://e.x/a\tb", "https://e.x/a%09b"),
            ("https://e.x/a\nb", "https://e.x/a%0Ab"),
            ("https://e.x/{a}", "https://e.x/%7Ba%7D"),
            ("https://e.x/a\\b", "https://e.x/a%5Cb"),
        ):
            with self.subTest(stored=stored):
                self.assertEqual(self.url(stored), [f"  url = {{{url}}},"])

    def test_existing_percent_escapes_and_url_syntax_stay(self) -> None:
        stored = "https://e.x/a%20b_c?q=1&r=%7B#f"
        self.assertEqual(self.url(f"  {stored} "), [f"  url = {{{stored}}},"])


class TypeFieldTests(EntryTestCase):
    """The container and the issuing body go into the field each entry type defines."""

    CONTAINER = {"inbook": "booktitle", "incollection": "booktitle", "inproceedings": "booktitle"}
    ISSUER = {"mastersthesis": "institution", "phdthesis": "institution", "techreport": "institution"}

    def test_each_type_writes_its_own_container_and_issuer_fields(self) -> None:
        for doc_type in DOC_TYPES:
            with self.subTest(doc_type=doc_type):
                text = self.entry({"doc_type": doc_type, "journal": "C & {D}", "publisher": "50% P_1"})
                written = {name: value for name, value in re.findall(r"^  (\w+) = \{(.*)\},$", text, re.MULTILINE)
                           if name not in ("title", "year", "type")}
                self.assertEqual(written, {self.CONTAINER.get(doc_type, "journal"): r"C \& \{D\}",
                                           self.ISSUER.get(doc_type, "publisher"): r"50\% P\_1"})

    def test_the_journal_and_publisher_toggles_govern_the_type_specific_fields(self) -> None:
        for doc_type, toggle, name in (("inproceedings", "journal", "booktitle"),
                                       ("phdthesis", "publisher", "institution")):
            with self.subTest(doc_type=doc_type):
                work = {"doc_type": doc_type, "journal": "C", "publisher": "P"}
                self.assertEqual(len(field_lines(self.entry(work), name)), 1)
                off = self.entry(work, {toggle: False})
                self.assertEqual(field_lines(off, name) + field_lines(off, toggle), [])


if __name__ == "__main__":
    unittest.main()
