"""BibTeX and RIS files read as new-Work fields (``backend.domain.works.bib_import_parse``).

The property tests write a citation record with the BibTeX exporter
(``bibtex_format.format_bibtex``) or a RIS writer, read it back, and expect
the same fields and the same CSL-JSON item (``csl_format.format_csl``).
Profiles and replay: ``tests/hypothesis_profiles.py``.
"""

from __future__ import annotations

import re
import sys
import time
import unittest
from typing import Any
from unittest import mock

from hypothesis import assume, example, given, strategies as st

from backend.domain.works import bib_import_parse
from backend.domain.works.bib_import_parse import ParsedEntry, TooManyEntries, parse_bibtex, parse_ris
from backend.domain.works.bibtex_format import format_bibtex
from backend.domain.works.csl_format import format_csl
from backend.domain.works.identifiers import doi_key, isbn13s, isbn_keys
from backend.domain.works.metadata_rules import DOC_TYPES, is_valid_field_value
from tests.hypothesis_profiles import FUZZ


def only(result: Any) -> ParsedEntry:
    assert not result.errors, result.errors
    assert len(result.entries) == 1, result.entries
    return result.entries[0]


class BibtexTests(unittest.TestCase):
    def test_an_entry_becomes_work_fields(self) -> None:
        entry = only(parse_bibtex(
            "@Article{Doe2020,\n"
            "  title = {The {DNA} of \\\"{O}stberg \\& Co},\n"
            "  author = {Doe, Jane and {van Gogh}, Vincent and Sm\\'ith, John and others},\n"
            "  journaltitle = {Nature},\n"
            "  year = 2020, month = mar,\n"
            "  volume = {3}, number = {4}, pages = {1--10},\n"
            "  doi = {10.1000/ABC_x}, url = {https://example.org/a%20b},\n"
            "  urldate = {2024-05-06}, keywords = {a, b},\n"
            "  abstract = {First  line\n  wrapped.\n\n  Second paragraph.},\n"
            "}\n"))
        self.assertEqual((entry.number, entry.line, entry.key, entry.entry_type), (1, 1, "Doe2020", "Article"))
        self.assertEqual(entry.fields, {
            "title": "The DNA of Östberg & Co",
            "author_text": "Doe, Jane; van Gogh, Vincent; Smíth, John",
            "journal": "Nature", "year": "2020", "volume": "3",
            "issue": "4", "pages": "1--10", "doi": "10.1000/ABC_x",
            "source_url": "https://example.org/a%20b", "urldate": "2024-05-06",
            "abstract": "First line wrapped.\n\nSecond paragraph.", "doc_type": "article",
        })
        self.assertEqual(entry.skipped, ("keywords", "month"))
        self.assertEqual((entry.keywords, entry.keyword_fields), (("a", "b"), ("keywords",)))

    def test_a_name_with_no_first_name_is_all_family_name(self) -> None:
        # "van der Waals" has no First part: BibTeX reads it all as the family name, which the
        # trailing comma keeps in author_text; without it CSL would cite family "Waals".
        entry = only(parse_bibtex("@book{k, title={T}, author={van der Waals and Doe, Jane}}"))
        self.assertEqual(entry.fields["author_text"], "van der Waals,; Doe, Jane")
        self.assertEqual(format_csl("W", entry.fields, [], video=False)["author"],
                         [{"family": "van der Waals"}, {"family": "Doe", "given": "Jane"}])
        exported = format_bibtex(entry.fields, [], {}, video=False)
        self.assertIn("  author = {van der Waals, and Doe, Jane},\n", exported)
        self.assertEqual(only(parse_bibtex(exported)).fields["author_text"], entry.fields["author_text"])

    def test_one_tied_name_token_is_all_family_name(self) -> None:
        # A tie joins words into one name token: BibTeX and Biber read it all as the family name.
        for author, family in (("van~der~Waals", "van der Waals"), ("Jean~Paul", "Jean Paul")):
            with self.subTest(author=author):
                entry = only(parse_bibtex("@book{k, title={T}, author={%s}}" % author))
                self.assertEqual(entry.fields["author_text"], family + ",")
                self.assertEqual(format_csl("W", entry.fields, [], video=False)["author"], [{"family": family}])
                exported = format_bibtex(entry.fields, [], {}, video=False)
                self.assertEqual(only(parse_bibtex(exported)).fields["author_text"], family + ",")
        tied = only(parse_bibtex("@book{k, title={T}, author={Jean~Paul Sartre and Ludwig van~Beethoven}}"))
        self.assertEqual(format_csl("W", tied.fields, [], video=False)["author"],
                         [{"family": "Sartre", "given": "Jean Paul"}, {"family": "van Beethoven", "given": "Ludwig"}])

    def test_a_von_part_starts_the_family_name(self) -> None:
        # BibTeX reads "First von Last" with the family name from the first lowercase word;
        # author_text keeps it as "von Last, First" so a citation does not split at the last space.
        for written, stored in (("Johannes Diderik van der Waals", "van der Waals, Johannes Diderik"),
                                ("Ludwig van Beethoven", "van Beethoven, Ludwig"),
                                ("Charles Louis de la Vall{\\'e}e Poussin", "de la Vallée Poussin, Charles Louis"),
                                ('J. {\\"u}ber Mensch', "über Mensch, J."),
                                ("van der Waals, Johannes Diderik", "van der Waals, Johannes Diderik"),
                                ("A {van} B", "A van B"), ("Jane Doe", "Jane Doe")):
            with self.subTest(written=written):
                entry = only(parse_bibtex("@book{k, title={T}, author={%s}}" % written))
                self.assertEqual(entry.fields["author_text"], stored)
                self.assertEqual(format_csl("W", entry.fields, [], video=False)["author"][0]["family"],
                                 stored.split(",")[0] if "," in stored else stored.rpartition(" ")[2])

    def test_an_author_list_author_text_cannot_hold_is_skipped(self) -> None:
        # author_text holds "Family, Given" names split at the first comma: CSL would cite
        # "World Health" "Organization", the given name "Jr, John", or the family name "Smith"
        # of {Smith, Jones}.
        for author in ("{World Health Organization}", "Doe, Jane and {World Health Organization}",
                       "{{World Health Organization}}", "Smith, Jr, John", "Doe, Jane and Smith, Jr., John",
                       "{Doe; Roe}, Jane", "{A, B} {C D}", "{Smith, Jones}, Jane", "{Smith, Jr}, John",
                       "Jane {Smith, Jones}", "Jane {Smith,Jones}", "Doe, {Jane, Ann}"):
            with self.subTest(author=author):
                entry = only(parse_bibtex("@book{who, title = {Report}, author = {%s}}" % author))
                self.assertEqual(entry.fields, {"title": "Report", "doc_type": "book"})
                self.assertEqual(entry.skipped, ("author",))
                self.assertNotIn("author", format_csl("W", entry.fields, [], video=False))
                self.assertNotIn("author =", format_bibtex(entry.fields, [], {}, video=False))
        for author, stored in (("{Aristotle}", "Aristotle"), ("{\\'E}mile Zola", "\u00c9mile Zola"),
                               ("Smith {and} Sons", "Smith and Sons"), ("{Smith Jones}, Jane", "Smith Jones, Jane")):
            with self.subTest(author=author):
                entry = only(parse_bibtex("@book{k, title = {T}, author = {%s}}" % author))
                self.assertEqual(entry.fields["author_text"], stored)
        credit = format_csl("W", only(parse_bibtex("@book{k, title={T}, author={{Smith Jones}, Jane}}")).fields,
                            [], video=False)["author"]
        self.assertEqual(credit, [{"family": "Smith Jones", "given": "Jane"}])

    def test_a_braced_family_name_of_several_words_is_stored_family_first(self) -> None:
        # author_text splits "Given Family" at the last space, so CSL would cite family "M\u00e1rquez".
        for author, stored, family, given in (
                ("Gabriel {Garc{\\'i}a M{\\'a}rquez}", "Garc\u00eda M\u00e1rquez, Gabriel", "Garc\u00eda M\u00e1rquez", "Gabriel"),
                ("{Mary Ann} Smith", "Mary Ann Smith", "Smith", "Mary Ann")):
            with self.subTest(author=author):
                entry = only(parse_bibtex("@book{k, title = {T}, author = {%s}}" % author))
                self.assertEqual(entry.fields["author_text"], stored)
                self.assertEqual(format_csl("W", entry.fields, [], video=False)["author"],
                                 [{"family": family, "given": given}])

    def test_a_whole_date_is_the_published_date_and_a_partial_one_the_year(self) -> None:
        for date, year, fields in (("2020-03-05", None, {"published_date": "2020-03-05"}),
                                   ("2020-03-05", "2020", {"published_date": "2020-03-05", "year": "2020"}),
                                   ("2020-03", None, {"year": "2020-03"}),
                                   ("2020/2021", None, {"year": "2020/2021"}),
                                   ("2020-02-30", None, {"year": "2020-02-30"})):
            with self.subTest(date=date, year=year):
                written = f"@misc{{k, title={{T}}, date={{{date}}}" + (f", year={{{year}}}" if year else "") + "}"
                entry = only(parse_bibtex(written))
                self.assertEqual({k: v for k, v in entry.fields.items() if k not in ("title", "doc_type")}, fields)

    def test_date_outranks_year(self) -> None:
        # As in BibLaTeX: a year that agrees with date is refined by it, one that does not is skipped.
        for year, date, fields, skipped, issued in (
                ("2020", "2020-03", {"year": "2020-03"}, (), [2020, 3]),
                ("2020", "2020-03-05", {"year": "2020", "published_date": "2020-03-05"}, (), [2020, 3, 5]),
                ("2020-03", "2020", {"year": "2020-03"}, (), [2020, 3]),
                ("2021", "2020-05-07", {"published_date": "2020-05-07"}, ("year",), [2020, 5, 7]),
                ("2021", "2020-05", {"year": "2020-05"}, ("year",), [2020, 5]),
                ("2020-04", "2020-05-07", {"published_date": "2020-05-07"}, ("year",), [2020, 5, 7]),
                ("2020", "2020/2021", {"year": "2020"}, ("date",), [2020])):
            with self.subTest(year=year, date=date):
                entry = only(parse_bibtex("@misc{k, title={T}, year={%s}, date={%s}}" % (year, date)))
                self.assertEqual((entry.fields, entry.skipped), ({"title": "T", "doc_type": "misc", **fields}, skipped))
                self.assertEqual(format_csl("W", entry.fields, [], video=False)["issued"], {"date-parts": [issued]})
                exported = format_bibtex(entry.fields, [], {}, video=False)
                self.assertIn("  year = {%s},\n" % fields.get("year", issued[0]), exported)

    def test_strings_quotes_concatenation_and_parentheses(self) -> None:
        entry = only(parse_bibtex(
            '@string{acm = "ACM"}\n@STRING(pr = acm # " Press")\n'
            '@book(k1, title = "A {"}quoted{"} " # "title", publisher = pr, edition = 2)\n'))
        self.assertEqual(entry.fields["title"], 'A "quoted" title')
        self.assertEqual(entry.fields["publisher"], "ACM Press")
        self.assertEqual(entry.fields["edition"], "2")
        self.assertEqual(entry.number, 1)

    def test_comments_and_preamble_are_not_entries(self) -> None:
        result = parse_bibtex(
            "% contact: someone@example.org\n@comment{anything @here}\n"
            "@preamble{\"\\newcommand{\\x}{y}\"}\nfree text\n@misc{k, title={T}}\n")
        self.assertEqual(only(result).number, 1)
        self.assertEqual(only(result).line, 5)

    def test_a_comment_hides_the_entries_inside_it(self) -> None:
        for comment in ("@comment(@book{old, title={Old draft}})", "@comment{\n@book{old, title={Old (draft}}\n}",
                        "@comment(\n@book{old, title={Old )draft}}\n)"):
            with self.subTest(comment=comment):
                entry = only(parse_bibtex(comment + "\n@misc{real, title={Real}}\n"))
                self.assertEqual((entry.key, entry.number), ("real", 1))
        result = parse_bibtex("@misc{real, title={Real}}\n@comment(never closed\n")
        self.assertEqual([e.key for e in result.entries], ["real"])
        self.assertEqual([(e.number, e.line) for e in result.errors], [(None, 2)])
        self.assertIn("never closed", result.errors[0].message)

    def test_a_percent_comment_runs_to_the_end_of_its_line(self) -> None:
        for text in ("@misc{a, title = {X}, % see @misc{b, title={Y}}\n}\n@book{c, title={Z}}\n",
                     "@misc{a, title = {X}} % see @misc{b, title={Y}}\n@book{c, title={Z}}\n"):
            with self.subTest(text=text):
                result = parse_bibtex(text)
                self.assertEqual(result.errors, ())
                self.assertEqual([(e.number, e.key) for e in result.entries], [(1, "a"), (2, "c")])
        result = parse_bibtex("@misc{a, note = {50%}, title = \"100\\% sure\"} @misc{b, title={Y}}\n")
        self.assertEqual([(e.key, e.fields["title"]) for e in result.entries], [("a", "100% sure"), ("b", "Y")])

    def test_places_and_publishers(self) -> None:
        entry = only(parse_bibtex(
            "@book{k, title={T}, address={London and New York and {Hay and Wye}},"
            " publisher={Taylor and Francis}}"))
        self.assertEqual(entry.fields["location"], "London; New York; Hay and Wye")
        self.assertEqual(entry.fields["publisher"], "Taylor and Francis")

    def test_entry_types(self) -> None:
        for written, doc_type in (("article", "article"), ("InProceedings", "inproceedings"),
                                  ("conference", "inproceedings"), ("online", "online"),
                                  ("www", "online"), ("report", "techreport"), ("dataset", "misc"),
                                  ("thesis", "phdthesis")):
            with self.subTest(written=written):
                self.assertEqual(only(parse_bibtex(f"@{written}{{k, title={{T}}}}")).fields["doc_type"], doc_type)
        master = only(parse_bibtex("@thesis{k, title={T}, type={Master's thesis}}"))
        self.assertEqual((master.fields["doc_type"], master.skipped), ("mastersthesis", ()))

        letter = only(parse_bibtex("@letter{k, title={T}}"))
        written = [only(parse_bibtex("@misc{k, title={T}, type={%s}}" % name)) for name in ("Letter", "Archive document")]
        self.assertEqual([(entry.fields["doc_type"], entry.skipped) for entry in (letter, *written)], [("archival", ())] * 3)
        postcard = only(parse_bibtex("@letter{k, title={T}, type={Postcard}}"))
        self.assertEqual((postcard.fields["doc_type"], postcard.skipped), ("archival", ("type",)))
        article = only(parse_bibtex("@article{k, title={T}, type={Letter}}"))
        self.assertEqual((article.fields["doc_type"], article.skipped), ("article", ("type",)))

    def test_a_thesis_type_key_or_text_chooses_the_thesis_kind(self) -> None:
        for written, doc_type in (("mathesis", "mastersthesis"), (" MAthesis ", "mastersthesis"),
                                  ("phdthesis", "phdthesis"), ("PhD thesis", "phdthesis"),
                                  ("Master's thesis", "mastersthesis"), ("Habilitation", "phdthesis"),
                                  ("", "phdthesis")):
            with self.subTest(written=written):
                entry = only(parse_bibtex(f"@thesis{{k, title={{T}}, type={{{written}}}}}"))
                self.assertEqual((entry.fields["doc_type"], entry.skipped), (doc_type, ()))

    def test_type_specific_fields_survive_import_export_import(self) -> None:
        for written, doc_type, source, exported_name, work_field in (
            ("article", "article", "journaltitle", "journal", "journal"),
            ("article", "article", "journal", "journal", "journal"),
            ("inbook", "inbook", "booktitle", "booktitle", "journal"),
            ("incollection", "incollection", "booktitle", "booktitle", "journal"),
            ("inproceedings", "inproceedings", "booktitle", "booktitle", "journal"),
            ("conference", "inproceedings", "booktitle", "booktitle", "journal"),
            ("mastersthesis", "mastersthesis", "school", "institution", "publisher"),
            ("phdthesis", "phdthesis", "school", "institution", "publisher"),
            ("phdthesis", "phdthesis", "institution", "institution", "publisher"),
            ("techreport", "techreport", "institution", "institution", "publisher"),
            ("report", "techreport", "institution", "institution", "publisher"),
            ("book", "book", "publisher", "publisher", "publisher"),
        ):
            with self.subTest(written=written, source=source):
                first = only(parse_bibtex(f"@{written}{{k, title={{T}}, {source}={{Arts \\& {{Letters}} 5\\%}}}}"))
                self.assertEqual((first.fields, first.skipped),
                                 ({"title": "T", work_field: "Arts & Letters 5%", "doc_type": doc_type}, ()))
                exported = format_bibtex(first.fields, [], {}, video=False)
                self.assertEqual(re.findall(r"^@(\w+)|^  (\w+) = (.*),$", exported, re.MULTILINE),
                                 [(doc_type, "", ""), ("", "title", "{T}"),
                                  ("", exported_name, r"{Arts \& Letters 5\%}")])
                again = only(parse_bibtex(exported))
                self.assertEqual((again.fields, again.skipped), (first.fields, ()))

    def test_the_field_of_the_entry_type_wins_and_the_others_are_skipped(self) -> None:
        for entry_type, work_field, order in (
            ("article", "journal", ("journal", "journaltitle", "booktitle")),
            ("misc", "journal", ("journal", "journaltitle", "booktitle")),
            ("inbook", "journal", ("booktitle", "journal", "journaltitle")),
            ("incollection", "journal", ("booktitle", "journal", "journaltitle")),
            ("inproceedings", "journal", ("booktitle", "journal", "journaltitle")),
            ("mastersthesis", "publisher", ("institution", "school", "publisher")),
            ("phdthesis", "publisher", ("institution", "school", "publisher")),
            ("techreport", "publisher", ("institution", "school", "publisher")),
            ("article", "issue", ("number", "issue")),
            ("book", "location", ("location", "address")),
        ):
            for first in range(len(order)):
                present = order[first:]
                for names in (present, present[::-1]):
                    with self.subTest(entry_type=entry_type, names=names):
                        body = ", ".join(f"{name}={{{name} value}}" for name in names)
                        entry = only(parse_bibtex(f"@{entry_type}{{k, title={{T}}, {body}}}"))
                        self.assertEqual(entry.fields[work_field], f"{present[0]} value")
                        self.assertEqual(entry.skipped, tuple(sorted(present[1:])))

    def test_an_empty_field_does_not_displace_one_with_a_value(self) -> None:
        for entry_type, work_field, empty, filled in (
            ("inproceedings", "journal", "booktitle", "journal"),
            ("phdthesis", "publisher", "institution", "publisher"),
            ("article", "journal", "journal", "journaltitle"),
            ("article", "issue", "number", "issue"),
            ("book", "location", "location", "address"),
        ):
            with self.subTest(entry_type=entry_type, empty=empty):
                entry = only(parse_bibtex(f"@{entry_type}{{k, title={{T}}, {empty}={{}}, {filled}={{V}}}}"))
                self.assertEqual((entry.fields[work_field], entry.skipped), ("V", ()))

    def test_an_institution_is_skipped_where_the_type_has_no_place_for_it(self) -> None:
        entry = only(parse_bibtex("@book{k, title={T}, institution={I}, school={S}}"))
        self.assertEqual((entry.fields, entry.skipped),
                         ({"title": "T", "doc_type": "book"}, ("institution", "school")))

    def test_tex_accents_and_symbols(self) -> None:
        for written, text in (
            ("{\\'e}", "é"), ("\\'{e}", "é"), ("\\v{s}", "š"), ("\\c c", "ç"),
            ("{\\\"\\i}", "ï"), ("\\ss{}", "ß"), ("\\o", "ø"), ("a~b", "a b"),
            ("\\emph{x}", "x"), ("\\textbackslash{}x", "\\x"), ("\\textasciitilde{}", "~"),
            ("{\\textbraceleft}", "{"), ("\\{x\\}", "{x}"), ("\\$5", "$5"), ("$x$", "x"),
            ("Measurement of $\\alpha$ and $\\beta$ decay", "Measurement of \\alpha and \\beta decay"),
            ("\\textit{in vivo} \\unknown{x}", "in vivo \\unknown{x}"),
        ):
            with self.subTest(written=written):
                self.assertEqual(only(parse_bibtex(f"@misc{{k, title={{{written}}}}}")).fields["title"], text)

    def test_tex_letters_of_other_languages(self) -> None:
        for written, text in (
            ("{\\DJ}uri{\\'c}", "Đurić"), ("\\DJ{}or\\dj{}evi\\'c", "Đorđević"),
            ("\\DJ or\\dj evi\\'{c}", "Đorđević"), ("{\\dj}aci", "đaci"), ("\\dj{}aci", "đaci"), ("\\dj aci", "đaci"),
            ("\\v{C}a\\v{c}ak, \\v{S}i{\\v s}, \\v{Z}i\\v{z}a", "Čačak, Šiš, Žiža"),
            ("P\\v{r}\\'{\\i}li\\v{s} \\v{z}lu\\v{t}ou\\v{c}k\\'y k\\r{u}\\v{n} \\'up\\v{e}l", "Příliš žluťoučký kůň úpěl"),
            ("Za\\.z\\'o\\l\\'c g\\k{e}\\'sl\\k{a} ja\\'z\\'n {\\L}\\'od\\'z", "Zażółć gęślą jaźń Łódź"),
            ("\\OE uvres, c\\oe ur, gar\\c{c}on, na\\\"{\\i}f, o\\`u, \\^{\\i}le, \\'Ecole",
             "Œuvres, cœur, garçon, naïf, où, île, École"),
        ):
            with self.subTest(written=written):
                self.assertEqual(only(parse_bibtex(f"@misc{{k, title={{{written}}}}}")).fields["title"], text)
        entry = only(parse_bibtex("@book{k, author={{\\DJ}uri{\\'c}, Slavko and Ana \\DJ{}or\\dj{}evi\\'c}, title={T}}"))
        self.assertEqual(entry.fields["author_text"], "Đurić, Slavko; Ana Đorđević")

    def test_dashes_and_quotation_marks_only_in_text(self) -> None:
        entry = only(parse_bibtex(
            "@article{k, title={``War'' --- a history, 1914--18}, journal={Jean--Luc}, year={1990--1991},\n"
            "  pages={12--34}, volume={1--2}, number={3--4}, doi={10.1/a--b}, url={https://e.org/a--b''}}"))
        self.assertEqual(entry.fields, {
            "title": "“War” — a history, 1914–18", "journal": "Jean–Luc", "year": "1990--1991", "pages": "12--34",
            "volume": "1--2", "issue": "3--4", "doi": "10.1/a--b", "source_url": "https://e.org/a--b''",
            "doc_type": "article"})
        self.assertEqual(only(parse_bibtex("@misc{k, title={a-{}-b '{}' \\'e'}}")).fields["title"], "a--b '' é'")
        for written, text in (("On $f''(x)$ -- a", "On f''(x) – a"), ("$$a--b$$ ``c''", "a--b “c”"),
                              ("\\(f''\\) ''", "f'' ”"), ("$f^{''}$ --", "f^'' –"), ("5\\$ or $5 -- a", "5$ or 5 – a")):
            with self.subTest(written=written):
                self.assertEqual(only(parse_bibtex(f"@misc{{k, title={{{written}}}}}")).fields["title"], text)

    def test_an_address_in_a_text_is_kept_as_it_is_written(self) -> None:
        for written, text in (
            ("See \\url{https://e.org/my--page} now -- or \\nolinkurl{a--b}", "See https://e.org/my--page now – or a--b"),
            ("\\url {https://e.org/~me/a\\_b\\%20c/\\~{}d''}", "https://e.org/~me/a_b%20c/~d''"),
            ("\\href{https://e.org/c--d}{site -- home}", "\\href{https://e.org/c--d}site – home"),
        ):
            with self.subTest(written=written):
                entry = only(parse_bibtex(f"@misc{{k, title={{{written}}}, abstract={{{written}}}}}"))
                self.assertEqual((entry.fields["title"], entry.fields["abstract"]), (text, text))

    def test_a_command_prks_does_not_know_is_kept_and_named(self) -> None:
        entry = only(parse_bibtex("@book{k, title={\\foo{a \\bar} \\emph{b} \\foo}, abstract={$\\alpha$},\n"
                                  "  series={\\skip}, url={https://e.org/\\x}, author={\\baz Doe, Jane}}"))
        self.assertEqual(entry.fields["title"], "\\foo{a \\bar} b \\foo")
        self.assertEqual(entry.unknown, ("\\foo", "\\bar", "\\alpha", "\\baz"))
        self.assertEqual(only(parse_bibtex("@book{k, title={\\DJ}}")).unknown, ())

    def test_an_entry_refused_after_it_was_read_does_not_hide_the_next_one_on_its_line(self) -> None:
        result = parse_bibtex("@book{bad,title={One},title={Two}} @book{good,title={Good}}\n"
                              "@book{third,title={Third}}\n")
        self.assertEqual([(e.number, e.key) for e in result.entries], [(2, "good"), (3, "third")])
        self.assertEqual([(e.number, e.line, e.key, e.message) for e in result.errors],
                         [(1, 1, "bad", "The title field appears twice.")])

    def test_a_failure_names_the_entry_its_key_and_line_and_the_rest_still_parse(self) -> None:
        result = parse_bibtex(
            "@book{good1, title={A}}\n"
            "@book{bad,\n"
            "  title = {Unclosed,\n"
            "  year = {2000},\n"
            "}\n"
            "@book{good2, title={B}}\n"
            "@misc{dup, title={A}, title={B}}\n"
            "@misc{nomacro, title=undefined}\n"
            "@misc{notitle, year=2000}\n"
            "@misc{toolong, title={T}, year={" + "1" * 51 + "}}\n")
        self.assertEqual([(e.number, e.key) for e in result.entries], [(1, "good1"), (3, "good2")])
        self.assertEqual([(e.number, e.line, e.key) for e in result.errors],
                         [(2, 6, "bad"), (4, 7, "dup"), (5, 8, "nomacro"), (6, 9, "notitle"), (7, 10, "toolong")])
        messages = [e.message for e in result.errors]
        self.assertIn("title field appears twice", messages[1])
        self.assertIn("undefined is not defined", messages[2])
        self.assertEqual(messages[3], "The entry has no title.")
        self.assertEqual(messages[4], "The year field is too long.")

    def test_an_unclosed_brace_at_the_end_of_the_file(self) -> None:
        result = parse_bibtex("@misc{k, title={T}}\n\n@misc{last, title={never closed\n")
        self.assertEqual(len(result.entries), 1)
        self.assertEqual([(e.number, e.line, e.key) for e in result.errors], [(2, 3, "last")])
        self.assertIn("never closed", result.errors[0].message)

    def test_a_closed_value_may_hold_a_line_that_looks_like_an_entry(self) -> None:
        for value in ("{Cites\n@article{x, title={Y}}\nin full.}", '"Cites\n@article{x, title={Y}}\nin full."'):
            with self.subTest(value=value):
                result = parse_bibtex("@misc{a, title={T}, abstract=%s}\n@book{b, title={B}}\n" % value)
                self.assertEqual(result.errors, ())
                self.assertEqual([(e.key, e.fields.get("abstract")) for e in result.entries],
                                 [("a", "Cites @articlex, title=Y in full."), ("b", None)])

    def test_an_unclosed_entry_before_the_next_one(self) -> None:
        result = parse_bibtex("@misc{a, title={T}\n@misc{b, title={U}}\n")
        self.assertEqual([e.key for e in result.entries], ["b"])
        self.assertEqual([(e.number, e.line, e.key) for e in result.errors], [(1, 2, "a")])

    def test_a_place_holding_a_semicolon_is_skipped(self) -> None:
        # location is a "; " list, so "Paris; Texas" would come back as two places.
        for name in ("location", "address"):
            with self.subTest(name=name):
                entry = only(parse_bibtex("@book{k, title={T}, %s={Paris; Texas and London}}" % name))
                self.assertEqual((entry.fields["location"], entry.skipped), ("London", (name,)))
                self.assertIn("  location = {London},\n", format_bibtex(entry.fields, [], {}, video=False))
                entry = only(parse_bibtex("@book{k, title={T}, %s={Paris; Texas}}" % name))
                self.assertEqual((entry.fields.get("location"), entry.skipped), (None, (name,)))

    def test_cr_and_crlf_end_lines_as_lf_does(self) -> None:
        for eol in ("\r", "\r\n"):
            with self.subTest(eol=repr(eol)):
                result = parse_bibtex("% Bibliography{0}@book{{k,title={{A book}}}}{0}".format(eol))
                self.assertEqual([(e.key, e.line) for e in result.entries], [("k", 2)])
                self.assertEqual(result.errors, ())
                result = parse_bibtex("@misc{{a, title = {{X}}, % see @misc{{b, title={{Y}}}}{0}}}{0}"
                                      "@book{{c, title={{Z}}}}{0}".format(eol))
                self.assertEqual(result.errors, ())
                self.assertEqual([(e.number, e.key) for e in result.entries], [(1, "a"), (2, "c")])
                for broken in ("@misc{{a, title={{T}}{0}", "@misc{{a, title=\"T{0}"):
                    result = parse_bibtex((broken + "@misc{{b, title={{U}}}}{0}").format(eol))
                    self.assertEqual([e.key for e in result.entries], ["b"])
                    self.assertEqual([(e.number, e.key) for e in result.errors], [(1, "a")])
                entry = only(parse_bibtex("@misc{{k, title={{T}}, abstract={{One{0}line.{0}{0}Two.}}}}".format(eol)))
                self.assertEqual(entry.fields["abstract"], "One line.\n\nTwo.")

    def test_crlf_and_bom(self) -> None:
        entry = only(parse_bibtex("﻿@misc{k,\r\n  title = {A\r\n B},\r\n}\r\n"))
        self.assertEqual(entry.fields["title"], "A B")

    def test_an_entry_without_a_key(self) -> None:
        self.assertEqual(only(parse_bibtex("@misc{title={T}}")).key, "")

    def test_no_entries(self) -> None:
        result = parse_bibtex("Just text.\n")
        self.assertEqual((result.entries, result.errors), ((), ()))


class RisTests(unittest.TestCase):
    def test_only_cr_lf_and_crlf_end_a_line(self) -> None:
        # An editor numbers lines at \n, \r\n and \r; NEL, a line separator or a form feed
        # inside a value is part of that line.
        result = parse_ris("TY  - GEN\r\nTI  - a\x85b\u2028c\x0cd\rER  -\rstray\n")
        self.assertEqual(result.entries[0].fields["title"], "a\x85b\u2028c\x0cd")
        self.assertEqual([(e.line, e.message) for e in result.errors],
                         [(4, "This line is outside an entry (no TY line before it).")])
        self.assertEqual([e.line for e in parse_ris("\r\x850").errors], [2])
        bib = parse_bibtex("@misc{a, title={A}}\r\x85\u2028\r\n@misc{b c\r")
        self.assertEqual([(e.line, e.message) for e in bib.errors], [(3, "Expected , after the citation key.")])

    def test_an_entry_becomes_work_fields(self) -> None:
        entry = only(parse_ris(
            "TY  - JOUR\nID  - r1\nTI  - A title\nAU  - Doe, Jane\nA1  - Roe, Rick\n"
            "PY  - 2020/05/07/\nJO  - Short\nJF  - Full Journal\nVL  - 3\nIS  - 4\nSP  - 10\nEP  - 20\n"
            "DO  - 10.1000/x\nUR  - https://example.org\nUR  - https://example.com\nY2  - 2024/01/02\n"
            "AB  - An abstract\nwrapped here.\nKW  - k1\nSN  - 1234-5678\nER  - \n"))
        self.assertEqual((entry.number, entry.line, entry.key, entry.entry_type), (1, 1, "r1", "JOUR"))
        self.assertEqual(entry.fields, {
            "title": "A title", "author_text": "Doe, Jane; Roe, Rick", "year": "2020",
            "published_date": "2020-05-07", "journal": "Full Journal", "volume": "3", "issue": "4",
            "pages": "10-20", "doi": "10.1000/x", "source_url": "https://example.org",
            "urldate": "2024-01-02", "abstract": "An abstract wrapped here.", "doc_type": "article",
        })
        self.assertEqual(entry.skipped, ("JO", "KW", "SN", "UR"))

    def test_a_repeated_keyword_field_is_whole_only_when_every_keyword_is_kept(self) -> None:
        entry = only(parse_ris(f"TY  - JOUR\nTI  - A\nKW  - {'x' * 5000}\nKW  - marsh\nER  - \n"))
        self.assertEqual((entry.keywords, entry.keyword_fields), (("marsh",), ()))
        entry = only(parse_ris("TY  - JOUR\nTI  - A\nKW  - reed\nKW  - marsh\nER  - \n"))
        self.assertEqual((entry.keywords, entry.keyword_fields), (("reed", "marsh"), ("KW",)))

    def test_a_name_or_place_holding_a_semicolon_is_skipped(self) -> None:
        # author_text and location are "; " lists, so the value would read as two names.
        entry = only(parse_ris("TY  - RPRT\nTI  - T\nAU  - Research; Development Institute,\nAU  - Doe, Jane\n"
                               "CY  - Paris; Texas\nCY  - London\nER  -\n"))
        self.assertEqual((entry.fields["author_text"], entry.fields["location"]), ("Doe, Jane", "London"))
        self.assertEqual(entry.skipped, ("AU", "CY"))
        self.assertEqual(format_csl("W", entry.fields, [], video=False)["author"], [{"family": "Doe", "given": "Jane"}])

    def test_a_name_with_a_suffix_part_is_skipped(self) -> None:
        # author_text reads "Family, Given" at the first comma: CSL would cite given "Jr, John".
        entry = only(parse_ris("TY  - GEN\nTI  - T\nAU  - Smith, Jr, John\nA1  - Doe, Jane\nER  -\n"))
        self.assertEqual((entry.fields["author_text"], entry.skipped), ("Doe, Jane", ("AU",)))
        self.assertEqual(format_csl("W", entry.fields, [], video=False)["author"], [{"family": "Doe", "given": "Jane"}])

    def test_authors_and_places_keep_their_order_across_tags(self) -> None:
        entry = only(parse_ris("TY  - GEN\nTI  - T\nAU  - One\nA1  - Two\nAU  - Three\n"
                               "PP  - Paris\nCY  - London\nPP  - Rome\nER  -\n"))
        self.assertEqual(entry.fields["author_text"], "One; Two; Three")
        self.assertEqual(entry.fields["location"], "Paris; London; Rome")

    def test_books_and_chapters(self) -> None:
        book = only(parse_ris("TY  - BOOK\nBT  - The Book\nT2  - A Series\nSN  - 978-0-306-40615-7\n"
                              "PB  - Pub\nCY  - London\nCY  - Paris\nET  - 2\nER  -\n"))
        self.assertEqual(book.fields, {"title": "The Book", "isbn": "978-0-306-40615-7", "publisher": "Pub",
                                       "location": "London; Paris", "edition": "2", "doc_type": "book"})
        self.assertEqual(book.skipped, ("T2",))
        for tags, skipped in (("TI  - The Book\nBT  - The Book\n", ()),
                              ("T1  - The Book\nBT  - Another Book\nBT  - The Book\n", ("BT",))):
            with self.subTest(tags=tags):
                book = only(parse_ris(f"TY  - BOOK\n{tags}ER  -\n"))
                self.assertEqual(book.fields, {"title": "The Book", "doc_type": "book"})
                self.assertEqual(book.skipped, skipped)
                self.assertNotIn("container-title", format_csl("W", book.fields, [], video=False))
        chapter = only(parse_ris("TY  - CHAP\nTI  - Ch\nT2  - The Book\nER  -\n"))
        self.assertEqual((chapter.fields["journal"], chapter.fields["doc_type"]), ("The Book", "incollection"))
        self.assertEqual(only(parse_ris("TY  - NONSUCH\nTI  - X\nER  -\n")).fields["doc_type"], "misc")

    def test_a_failure_names_the_entry_and_line_and_the_rest_still_parse(self) -> None:
        result = parse_ris(
            "stray\n"
            "TY  - JOUR\nTI  - One\nER  -\n"
            "TY  - JOUR\nID  - two\nTI  - Two\n"
            "TY  - JOUR\nTI  - Three\nER  -\n"
            "TY  - JOUR\nAU  - Nobody\nER  -\n"
            "TY  - JOUR\nID  - last\nTI  - Unterminated\n")
        self.assertEqual([e.fields["title"] for e in result.entries], ["One", "Three"])
        self.assertEqual([(e.number, e.line, e.key) for e in result.errors],
                         [(None, 1, ""), (2, 8, "two"), (4, 11, ""), (5, 14, "last")])
        self.assertIn("no ER line before the next TY", result.errors[1].message)
        self.assertEqual(result.errors[2].message, "The entry has no title.")
        self.assertIn("file ends inside it", result.errors[3].message)

    def test_only_a_whole_day_is_a_published_date(self) -> None:
        # A known month without a day is the Year "YYYY-MM", as a BibLaTeX date of that form reads.
        for dates, fields, skipped, issued in (
                ("PY  - 2020/05//\nDA  - 2020/13/01\n", {"year": "2020-05"}, ("DA",), [2020, 5]),
                ("PY  - 2020/05\n", {"year": "2020-05"}, (), [2020, 5]),
                ("PY  - 2020/13\n", {"year": "2020"}, (), [2020]),
                ("PY  - 2020\nDA  - 2020/05\n", {"year": "2020-05"}, (), [2020, 5]),
                ("PY  - 2021\nDA  - 2020/05\n", {"year": "2021"}, ("DA",), [2021]),
                ("PY  - 2020/05/07/\n", {"year": "2020", "published_date": "2020-05-07"}, (), [2020, 5, 7]),
                ("Y2  - 2024/05//\n", {"urldate": "2024/05//"}, (), None)):
            with self.subTest(dates=dates):
                entry = only(parse_ris("TY  - GEN\nTI  - T\n%sER  -\n" % dates))
                self.assertEqual((entry.fields, entry.skipped), ({"title": "T", "doc_type": "misc", **fields}, skipped))
                item = format_csl("W", entry.fields, [], video=False)
                self.assertEqual(item.get("issued"), issued and {"date-parts": [issued]})
        bib = only(parse_bibtex("@misc{k, title={T}, date={2020-05}}"))
        self.assertEqual(bib.fields["year"], "2020-05")

    def test_da_only_makes_py_more_precise(self) -> None:
        # Year and Published date come from one date: DA refines PY, and a DA that disagrees is skipped.
        for dates, fields, skipped in (
                ("PY  - 2020/05/07/\nDA  - 2020/06/08\n", {"year": "2020", "published_date": "2020-05-07"}, ("DA",)),
                ("PY  - 2020\nDA  - 2021/05/07\n", {"year": "2020"}, ("DA",)),
                ("PY  - 2020/05/07/\nDA  - 2020/06\n", {"year": "2020", "published_date": "2020-05-07"}, ("DA",)),
                ("PY  - 2020/05/07/\nDA  - 2020/05\n", {"year": "2020", "published_date": "2020-05-07"}, ()),
                ("PY  - 2020\nDA  - 2020/05/07\n", {"year": "2020", "published_date": "2020-05-07"}, ()),
                ("PY  - 2020/05\nDA  - 2020/05/07\n", {"year": "2020", "published_date": "2020-05-07"}, ()),
                ("DA  - 2020/05/07\n", {"year": "2020", "published_date": "2020-05-07"}, ()),
                ("PY  - Spring 2020\nDA  - 2020/05/07\n", {"year": "Spring 2020"}, ("DA",)),
                ("PY  - 2020\nDA  - Spring\n", {"year": "2020"}, ("DA",))):
            with self.subTest(dates=dates):
                entry = only(parse_ris("TY  - GEN\nTI  - T\n%sER  -\n" % dates))
                self.assertEqual((entry.fields, entry.skipped), ({"title": "T", "doc_type": "misc", **fields}, skipped))

    def test_a_repeated_single_value_tag_keeps_one_value(self) -> None:
        # The same value under two tags is one value; a different one is listed as skipped.
        for tags, fields, skipped in (
                ("PY  - 2020\nY1  - 2020\n", {"year": "2020"}, ()),
                ("PY  - 2020\nY1  - 2021\n", {"year": "2020"}, ("Y1",)),
                ("PY  - 2020\nPY  - 2021\n", {"year": "2020"}, ("PY",)),
                ("DA  - 2020/05/07\nDA  - 2020/05/08\n", {"year": "2020", "published_date": "2020-05-07"}, ("DA",)),
                ("Y2  - 2024/01/02\nY2  - 2024/01/03\n", {"urldate": "2024-01-02"}, ("Y2",)),
                ("JF  - Full\nJO  - Full\n", {"journal": "Full"}, ()),
                ("JF  - Full\nJO  - Short\nJA  - Abbr\n", {"journal": "Full"}, ("JA", "JO")),
                ("T2  - A\nT2  - B\n", {"journal": "A"}, ("T2",)),
                ("SP  - 1\nSP  - 2\nEP  - 9\nEP  - 9\n", {"pages": "1-9"}, ("SP",)),
                ("VL  - 3\nVL  - 3\nIS  - 1\nIS  - 2\n", {"volume": "3", "issue": "1"}, ("IS",)),
                ("TI  - T\nT1  - Y\n", {}, ("T1",)), ("TI  - X\n", {}, ("TI",))):
            with self.subTest(tags=tags):
                entry = only(parse_ris("TY  - JOUR\nTI  - T\n%sER  -\n" % tags))
                self.assertEqual((entry.fields, entry.skipped),
                                 ({"title": "T", "doc_type": "article", **fields}, skipped))

    def test_crlf_bom_and_blank_lines(self) -> None:
        entry = only(parse_ris("﻿TY  - GEN\r\n\r\nTI  - T\r\nER  - \r\n"))
        self.assertEqual(entry.fields, {"title": "T", "doc_type": "misc"})


class IdentifierTests(unittest.TestCase):
    def test_doi_keys(self) -> None:
        for text, key in (("10.1000/ABC", "10.1000/abc"), ("doi:10.1000/x", "10.1000/x"),
                          ("https://doi.org/10.1000/A%23b", "10.1000/a#b"), ("", None), ("10.1000/a b", None),
                          ("not a doi", None)):
            with self.subTest(text=text):
                self.assertEqual(doi_key(text), key)

    def test_isbn_keys(self) -> None:
        self.assertEqual(isbn_keys("0-306-40615-2"), ["9780306406157"])
        self.assertEqual(isbn_keys("978-0-306-40615-7"), ["9780306406157"])
        self.assertEqual(isbn_keys("0306406152; 0-8044-2957-X (pbk.)"), ["9780306406157", "9780804429573"])
        self.assertEqual(isbn_keys("1234-5678"), [])
        self.assertEqual(isbn_keys(None), [])

    def test_a_mistyped_isbn_matches_only_itself(self) -> None:
        # 0-306-40615-3 and 978-0-306-40615-8 have wrong check digits: they are not 9780306406157.
        for typed, keys, valid in (("0-306-40615-3", ["invalid:0306406153"], []),
                                   ("978-0-306-40615-8", ["invalid:9780306406158"], []),
                                   ("0-306-40615-X", ["invalid:030640615X"], []),
                                   ("0-306-40615-2; 0-306-40615-3",
                                    ["9780306406157", "invalid:0306406153"], ["9780306406157"])):
            with self.subTest(typed=typed):
                self.assertEqual(isbn_keys(typed), keys)
                self.assertEqual(isbn13s(typed), valid)
        self.assertEqual(isbn_keys("0306406153"), isbn_keys("0-306-40615-3"))
        self.assertEqual(isbn13s("0-8044-2957-X"), ["9780804429573"])


# -- properties ---------------------------------------------------------------------------

_TEXT_CHARS = st.characters(blacklist_categories=("Cs", "Cc", "Zl", "Zp"),
                            blacklist_characters="﻿\x85")
_TEXT = st.text(_TEXT_CHARS, min_size=1, max_size=30).map(lambda t: " ".join(t.split())).filter(bool)
_SPECIAL = st.sampled_from(["\\", "{", "}", "&", "#", "$", "%", "_", "~", "^", "and", "é", "--", ",", "@"])
_RICH = st.lists(st.one_of(_TEXT, _SPECIAL), min_size=1, max_size=6).map(
    lambda parts: " ".join(" ".join(parts).split())).filter(bool)
_AND_WORD = re.compile(r"(?<!\S)and(?!\S)", re.IGNORECASE)


def _personal(name: str) -> bool:
    """A name the export writes as a personal name. It braces a whole name that holds
    "and" (a corporate name to BibTeX) and keeps a third comma part (a suffix);
    the import skips both (``test_names_the_export_writes_as_corporate_or_with_a_suffix``).
    It also writes "Given Family" as stored, so a lowercase word before the last starts
    BibTeX's family name (``test_a_von_part_starts_the_family_name``)."""
    whole_braced = "," not in name and " " in name and bool(_AND_WORD.search(name))
    von = "," not in name and any(_starts_lowercase(word) for word in name.split()[:-1])
    return (";" not in name and name.strip().lower() != "others" and name.count(",") < 2
            and not whole_braced and not von)


def _starts_lowercase(word: str) -> bool:
    letters = [char for char in word if char.isalpha()]
    return bool(letters) and letters[0].islower()


_NAME = _RICH.filter(_personal)
_DOI = st.from_regex(r"10\.[0-9]{4,5}/[A-Za-z0-9._;()<>:%#-]{1,20}", fullmatch=True)
_URL = st.from_regex(r"https://[a-z]{1,10}\.org/[A-Za-z0-9._~%/?=&-]{0,20}", fullmatch=True)
_DATE = st.dates().map(lambda d: d.isoformat()).filter(lambda d: len(d) == 10)


@st.composite
def _records(draw: st.DrawFn) -> dict[str, str]:
    record = {"title": draw(_RICH), "doc_type": draw(st.sampled_from(DOC_TYPES))}
    for name in ("year", "publisher", "edition", "journal", "volume", "issue", "pages", "isbn", "abstract"):
        if draw(st.booleans()):
            # Within every field's stored limit; Year's is the smallest (50).
            record[name] = draw(_RICH.filter(lambda t: len(t) <= 50))
    if draw(st.booleans()):
        record["author_text"] = "; ".join(draw(st.lists(_NAME, min_size=1, max_size=3)))
    if draw(st.booleans()):
        record["location"] = "; ".join(draw(st.lists(_RICH.filter(lambda p: ";" not in p), min_size=1, max_size=3)))
    if draw(st.booleans()):
        record["doi"] = draw(_DOI)
    if draw(st.booleans()):
        record["source_url"] = draw(_URL)
        if draw(st.booleans()):
            record["urldate"] = draw(_DATE)
    return record


def _ris(record: dict[str, str]) -> str:
    """A RIS entry for ``record``: the writer RIS files come from, in miniature."""
    types = {"article": "JOUR", "book": "BOOK", "incollection": "CHAP", "inproceedings": "CPAPER",
             "phdthesis": "THES", "techreport": "RPRT", "online": "ELEC", "unpublished": "UNPB", "misc": "GEN",
             "audio": "SOUND"}
    lines = [f"TY  - {types[record['doc_type']]}", f"TI  - {record['title']}"]
    lines += [f"AU  - {name}" for name in record.get("author_text", "").split("; ") if name]
    lines += [f"CY  - {place}" for place in record.get("location", "").split("; ") if place]
    for tag, name in (("PY", "year"), ("PB", "publisher"), ("ET", "edition"), ("JF", "journal"),
                      ("VL", "volume"), ("IS", "issue"), ("SP", "pages"), ("DO", "doi"),
                      ("UR", "source_url"), ("AB", "abstract")):
        if name in record:
            lines.append(f"{tag}  - {record[name]}")
    if "urldate" in record:
        lines.append("Y2  - " + record["urldate"].replace("-", "/"))
    return "\n".join(lines + ["ER  - ", ""])


class RoundTripProperties(unittest.TestCase):
    @FUZZ
    @given(record=_records())
    @example(record={"title": "0", "doc_type": "article", "year": "0 00000 000000000 000000000000 0000000000000000"})
    @example(record={"title": "a {b} \\ } { & # $ % _ ~ ^", "doc_type": "misc",
                     "author_text": "Smith and Sons, Bob; and; \\{and\\}"})
    @example(record={"title": "0", "doc_type": "article", "author_text": "{ and , }"})
    def test_an_exported_entry_reads_back_as_the_same_fields_and_csl_item(self, record: dict[str, str]) -> None:
        exported = format_bibtex(record, [], {}, video=False)
        entry = only(parse_bibtex(exported))
        self.assertEqual(entry.fields, record, exported)
        self.assertEqual(format_csl("W", entry.fields, [], video=False), format_csl("W", record, [], video=False))
        self.assertEqual(format_bibtex(entry.fields, [], {}, video=False), exported)

    @FUZZ
    @given(record=_records())
    def test_a_ris_entry_reads_back_as_the_same_fields(self, record: dict[str, str]) -> None:
        types = {"article", "book", "incollection", "inproceedings", "phdthesis", "techreport", "online",
                 "unpublished", "misc", "audio"}
        assume(record["doc_type"] in types)
        # A RIS year is the four digits before the first "/"; the rest of PY is the date.
        assume("year" not in record or re.fullmatch(r"[^/]+", record["year"]))
        if record["doc_type"] == "book":
            record.pop("journal", None)
        if "isbn" in record:
            record.pop("isbn")
        entry = only(parse_ris(_ris(record)))
        self.assertEqual(entry.fields, record)
        self.assertEqual(format_csl("W", entry.fields, [], video=False), format_csl("W", record, [], video=False))


class _CountedText(str):
    """File text that counts the characters a reader looks at: one per index, and every
    character a slice copies or a find scans."""

    reads = 0

    def __getitem__(self, index):  # type: ignore[override]
        part = str.__getitem__(self, index)
        _CountedText.reads += len(part) if isinstance(index, slice) else 1
        return part

    def find(self, sub, start=None, end=None):  # type: ignore[override]
        found = str.find(self, sub, start, end)
        first, last, _step = slice(start, end).indices(len(self))
        _CountedText.reads += max(0, (last if found < 0 else found + len(sub)) - first)
        return found

    def rfind(self, sub, start=None, end=None):  # type: ignore[override]
        found = str.rfind(self, sub, start, end)
        first, last, _step = slice(start, end).indices(len(self))
        _CountedText.reads += max(0, last - (first if found < 0 else found))
        return found


def _reads(text: str) -> int:
    """Characters ``parse_bibtex`` reads one at a time from ``text``."""
    original = bib_import_parse._BibReader.__init__

    def counted(reader: Any, raw: str) -> None:
        original(reader, raw)
        reader.text = _CountedText(reader.text)

    _CountedText.reads = 0
    with mock.patch.object(bib_import_parse._BibReader, "__init__", counted):
        parse_bibtex(text)
    return _CountedText.reads


class HostileFileTests(unittest.TestCase):
    """Work stays near linear in the file's size, and a file may not grow past it."""

    def test_broken_entries_are_each_read_once(self) -> None:
        for line in ("@a{k,t={{\n", "@a{k,t=\"\n", "@comment(\n", "@comment{\n"):
            with self.subTest(line=line):
                text = line * 2000
                self.assertLess(_reads(text), 10 * len(text))
                result = parse_bibtex(text)
                self.assertEqual(result.entries, ())
                if "comment" not in line:
                    self.assertEqual(len(result.errors), 2000)

    def test_chained_macros_stop_at_the_expansion_budget(self) -> None:
        # Each macro is ten copies of the one before: seven levels is 10**8 characters from 300 bytes.
        lines = ['@string{m0 = "xxxxxxxxxx"}']
        lines += ["@string{m%d = %s}" % (n, " # ".join(["m%d" % (n - 1)] * 10)) for n in range(1, 8)]
        lines.append("@misc{k, title = m7}")
        result = parse_bibtex("\n".join(lines) + "\n")
        self.assertEqual(result.entries, ())
        self.assertIn("@string macros", result.errors[0].message)
        self.assertEqual(result.errors[-1].number, 1)

    def test_a_macro_used_in_every_entry_is_within_the_budget(self) -> None:
        text = "@string{j = {%s}}\n" % ("Journal of Long Names " * 10)
        text += "".join("@article{k%d, title = {T%d}, journal = j}\n" % (n, n) for n in range(500))
        self.assertEqual(len(parse_bibtex(text).entries), 500)

    def test_ris_continuation_lines_are_joined_once(self) -> None:
        entry = only(parse_ris("TY  - GEN\nTI  - T\nAB  - first\n" + "x\n" * 3 + "ER  -\n"))
        self.assertEqual(entry.fields["abstract"], "first x x x")
        lines = 800_000
        text = "TY  - GEN\nTI  - T\nN1  - a\n" + "x\n" * lines + "ER  -\n"
        started = time.perf_counter()
        parse_ris(text)
        # Copying the value on each line copies ~6 * 10**11 characters; joining once takes about a second.
        self.assertLess(time.perf_counter() - started, 10)

    def test_too_many_entries_stops_the_read(self) -> None:
        for parse, entry in ((parse_bibtex, "@misc{k, title={T}}\n"), (parse_ris, "TY  - GEN\nTI  - T\nER  -\n")):
            with self.subTest(parse=parse.__name__):
                self.assertEqual(len(parse(entry * 3, 3).entries), 3)
                with self.assertRaises(TooManyEntries):
                    parse(entry * 4, 3)

    def test_one_long_line_of_at_signs_is_read_once(self) -> None:
        for unit in ("@a ", "@%", "@ %"):
            with self.subTest(unit=unit):
                for line in (unit * 50_000, "% " + unit * 50_000):
                    self.assertLess(_reads(line), 10 * len(line))
                    self.assertEqual(parse_bibtex(line).entries, ())
        self.assertEqual(only(parse_bibtex("% @misc{a, title={A}} @misc{b, title={B}}\n"
                                           "@misc{c, title={C}}\n")).key, "c")

    def test_a_run_of_spaces_in_a_name_list_is_tried_once(self) -> None:
        tries = []
        pattern = bib_import_parse._AND_RE

        class Counted:
            def match(self, raw: str, pos: int) -> Any:
                tries.append(pos)
                return pattern.match(raw, pos)

        with mock.patch.object(bib_import_parse, "_AND_RE", Counted()):
            entry = only(parse_bibtex("@book{k, title={T}, author={Doe, A%s and  Roe, B}, "
                                      "location={a%sb}}" % (" " * 100_000, " " * 100_000)))
        self.assertEqual(entry.fields["author_text"], "Doe, A; Roe, B")
        self.assertEqual(entry.fields["location"], "a b")
        self.assertLess(len(tries), 20)

    def test_a_ris_line_with_a_long_run_of_spaces_is_one_match(self) -> None:
        spaces = " " * 100_000
        started = time.perf_counter()
        entry = only(parse_ris("TY  - GEN\nTI  - T%s\nAB  - a%sx\nER  -\n" % (spaces, spaces)))
        # Backtracking through the run at each of its indexes is ~10**10 steps.
        self.assertLess(time.perf_counter() - started, 5)
        self.assertEqual((entry.fields["title"], entry.fields["abstract"]), ("T", "a%sx" % spaces))

    def test_nested_unknown_commands_read_their_text_once(self) -> None:
        def lines(depth: int) -> int:
            """Lines of the parser run to read an abstract nested ``depth`` commands deep."""
            text = "@misc{k, title={T}, abstract={%s%s%s}}" % ("\\a{" * depth, "x " * 5000, "}" * depth)
            count = 0
            source = bib_import_parse.__file__

            def trace(frame: Any, event: str, _arg: Any) -> Any:
                nonlocal count
                if frame.f_code.co_filename != source:
                    return None
                count += event == "line"
                return trace

            previous = sys.gettrace()
            sys.settrace(trace)
            try:
                entry = only(parse_bibtex(text))
            finally:
                sys.settrace(previous)
            self.assertEqual(entry.fields["abstract"], "\\a{" * depth + "x " * 4999 + "x" + "}" * depth)
            return count

        # Rescanning each group for its closing brace reads the text once per level.
        self.assertLess(lines(30), 1.2 * lines(1))

    def test_deeply_nested_commands_fail_one_entry(self) -> None:
        for depth in (33, 5000):
            with self.subTest(depth=depth):
                text = "@misc{a, title={%sx%s}}\n@misc{b, title={B}}\n" % ("\\a{" * depth, "}" * depth)
                result = parse_bibtex(text)
                self.assertEqual([e.key for e in result.entries], ["b"])
                self.assertEqual([(e.number, e.message) for e in result.errors],
                                 [(1, "A field nests TeX commands too deeply.")])
        self.assertEqual(only(parse_bibtex("@misc{a, title={%sx%s}}" % ("\\a{" * 32, "}" * 32))).fields["title"],
                         "\\a{" * 32 + "x" + "}" * 32)

    def test_only_an_http_or_https_link_is_imported(self) -> None:
        for url, kept in (("https://example.org/a", True), ("HTTP://example.org", True),
                          ("javascript:alert(1)", False), ("data:text/html,x", False), ("http:x", False),
                          ("file:///etc/passwd", False)):
            with self.subTest(url=url):
                bib = only(parse_bibtex("@misc{k, title={T}, url={%s}}" % url))
                ris = only(parse_ris("TY  - GEN\nTI  - T\nUR  - %s\nER  -\n" % url))
                for entry, tag in ((bib, "url"), (ris, "UR")):
                    self.assertEqual(entry.fields.get("source_url"), url if kept else None)
                    self.assertEqual(entry.skipped, () if kept else (tag,))

    def test_an_empty_author_is_no_author(self) -> None:
        for author in ("", "Doe, Jane and ", " and Doe, Jane", " "):
            with self.subTest(author=author):
                entry = only(parse_bibtex("@book{k, title={T}, author={%s}}" % author))
                self.assertEqual(entry.fields.get("author_text"), "Doe, Jane" if "Doe" in author else None)


class NameExportTests(unittest.TestCase):
    def test_a_comma_between_braces_still_separates_family_and_given(self) -> None:
        # author_text reads "Family, Given" at the comma whatever braces the text holds, so the
        # export escapes each part on its own and BibTeX sees the same comma.
        for stored in ("{ and , }", "{Smith, John}", "Doe {Jr, Jane}"):
            with self.subTest(stored=stored):
                record = {"title": "T", "doc_type": "misc", "author_text": stored}
                exported = format_bibtex(record, [], {}, video=False)
                entry = only(parse_bibtex(exported))
                self.assertEqual(entry.fields, record, exported)
                self.assertEqual(format_csl("W", entry.fields, [], video=False),
                                 format_csl("W", record, [], video=False))


class LossyNameTests(unittest.TestCase):
    def test_names_the_export_writes_as_corporate_or_with_a_suffix(self) -> None:
        # The export braces a whole name holding "and" and keeps every comma part, as BibTeX
        # reads them: one corporate name, and Family, Suffix, Given. author_text holds neither.
        for stored, written in (("Bread and Puppet", "{Bread and Puppet}"), ("Smith, Jr, John", "Smith, Jr, John")):
            with self.subTest(stored=stored):
                record = {"title": "T", "doc_type": "misc", "author_text": stored}
                exported = format_bibtex(record, [], {}, video=False)
                self.assertIn("  author = {%s},\n" % written, exported)
                entry = only(parse_bibtex(exported))
                self.assertNotIn("author_text", entry.fields)
                self.assertEqual(entry.skipped, ("author",))


class FieldLimitTests(unittest.TestCase):
    def test_a_value_an_edit_would_refuse_is_refused_on_import(self) -> None:
        # A Year over 50 characters is outside the Work model (``metadata_rules.SYNCED_FIELDS``):
        # a PATCH refuses it, so the round-trip records stay within it and the import refuses it.
        year = "0 00000 000000000 000000000000 00000000000000000000"
        self.assertFalse(is_valid_field_value("year", year))
        exported = format_bibtex({"title": "0", "doc_type": "article", "year": year}, [], {}, video=False)
        result = parse_bibtex(exported)
        self.assertEqual(result.entries, ())
        self.assertEqual([(e.number, e.line, e.message) for e in result.errors], [(1, 1, "The year field is too long.")])


class FuzzProperties(unittest.TestCase):
    @FUZZ
    @given(text=st.text(max_size=300))
    @example(text="@a{")
    @example(text="@a{k, t = {\\}")
    @example(text="@a{k, t = \"{\"}")
    @example(text="@string{x = x}")
    @example(text="\r\x850")
    @example(text="\r\r0")
    @example(text="% c\r@a{k, t={x}}\r")
    @example(text="@a{k, t={x}\r@a{j, t={y}}\r\n")
    def test_any_text_reads_as_entries_and_errors_without_raising(self, text: str) -> None:
        for parse in (parse_bibtex, parse_ris):
            result = parse(text)
            lines = len(re.findall(r"\r\n|\r|\n", text)) + 2
            numbers = [e.number for e in result.entries] + [e.number for e in result.errors if e.number]
            self.assertEqual(len(numbers), len(set(numbers)))
            for found in (*result.entries, *result.errors):
                self.assertTrue(1 <= found.line <= lines, found)
            for entry in result.entries:
                self.assertTrue(entry.fields["title"].strip())
                self.assertNotIn("\x00", "".join(entry.fields.values()))

    @FUZZ
    @given(text=st.text(alphabet=st.sampled_from("@{}()\"=#,% \nab1\\"), max_size=200))
    def test_bibtex_structure_noise_never_raises(self, text: str) -> None:
        parse_bibtex(text)


if __name__ == "__main__":
    unittest.main()
