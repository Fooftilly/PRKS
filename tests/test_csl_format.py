"""CSL-JSON items from a citation record (``backend.domain.works.csl_format``, #41)."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

from scripts.dependency_gate import CSL_VENDOR_FILES
from backend.domain.works.citation_styles import CITATION_STYLES, DEFAULT_CITATION_STYLE
from backend.domain.works.csl_format import CSL_TYPES, format_csl
from backend.domain.works.metadata_rules import DOC_TYPES

_ROOT = Path(__file__).resolve().parents[1]


def item(work=None, roles=(), *, video=False):
    return format_csl("W-1", {"title": "T", **(work or {})}, list(roles), video=video)


def role(role_type, first="", last="", credit=""):
    return {"role_type": role_type, "first_name": first, "last_name": last, "credit_name": credit}


class CslFormatTests(unittest.TestCase):
    def test_every_entry_type_has_a_csl_type(self):
        self.assertEqual(set(CSL_TYPES), set(DOC_TYPES))
        for doc_type in DOC_TYPES:
            self.assertEqual(item({"doc_type": doc_type})["type"], CSL_TYPES[doc_type])
        self.assertEqual(item({"doc_type": "nonsense"})["type"], "document")
        self.assertEqual(item({"doc_type": "phdthesis"})["genre"], "PhD thesis")
        self.assertEqual(item({"doc_type": "mastersthesis"})["genre"], "Master's thesis")

    def test_a_stream_is_a_motion_picture_whose_text_credit_is_one_name(self):
        cited = item({"doc_type": "online", "author_text": "Some Channel; Ltd"}, video=True)
        self.assertEqual(cited["type"], "motion_picture")
        self.assertEqual(cited["author"], [{"literal": "Some Channel; Ltd"}])

    def test_the_type_of_a_video_decides_its_citation(self):
        for doc_type, cited in (("misc", "motion_picture"), ("film", "motion_picture"), ("lecture", "speech"),
                                ("interview", "interview")):
            with self.subTest(doc_type=doc_type):
                self.assertEqual(item({"doc_type": doc_type}, video=True)["type"], cited)
        lecture = item({"doc_type": "lecture", "author_text": "Some Channel"}, video=True)
        self.assertEqual((lecture["genre"], lecture["author"]), ("Lecture", [{"literal": "Some Channel"}]))

    def test_credits_cite_in_role_order_and_prefer_the_credit_name(self):
        cited = item(roles=[
            role("Author", "Ada", "Byron"),
            role("Editor", credit="Smith, J."),
            role("Author", credit="Grace Brewster Hopper"),
            role("Translator", last="Plato"),
            role("Foreword", "Not", "Cited"),
            role("Author"),
        ], work={"author_text": "Ignored"})
        self.assertEqual(cited["author"], [{"family": "Byron", "given": "Ada"},
                                           {"family": "Hopper", "given": "Grace Brewster"}])
        self.assertEqual(cited["editor"], [{"family": "Smith", "given": "J."}])
        self.assertEqual(cited["translator"], [{"family": "Plato"}])

    def test_an_interview_is_cited_under_the_person_who_was_interviewed(self):
        credits = [role("Interviewer", "Jana", "Novak"), role("Interviewee", "Marija", "Kova\u010d")]
        cited = item({"doc_type": "interview", "published_date": "2024-05-03", "author_text": "Ignored"}, credits)
        self.assertEqual((cited["type"], cited["author"], cited["interviewer"], cited["issued"]),
                         ("interview", [{"family": "Kova\u010d", "given": "Marija"}],
                          [{"family": "Novak", "given": "Jana"}], {"date-parts": [[2024, 5, 3]]}))
        written = item({"doc_type": "article"}, [*credits, role("Author", "Ada", "Byron")])
        self.assertEqual(written["author"], [{"family": "Byron", "given": "Ada"}])

    def test_a_letter_is_cited_with_its_archive_and_its_recipient(self):
        letter = {"doc_type": "archival", "title": "On the ships", "published_date": "1891-03-14", "archive_name": " State  Archive ",
                  "archive_collection": "Harbour Office", "archive_box": "4", "archive_folder": "Fascicle 12"}
        cited = item(letter, [role("Author", "Milena", "Kova\u010d"), role("Recipient", "Luka", "Horvat")])
        self.assertEqual((cited["type"], cited["recipient"], cited["archive"], cited["archive_collection"], cited["archive_location"]),
                         ("personal_communication", [{"family": "Horvat", "given": "Luka"}], "State Archive", "Harbour Office",
                          "Box 4, Fascicle 12"))
        filmed = item(letter, [role("Recipient", "Luka", "Horvat")], video=True)
        self.assertEqual(filmed["type"], "personal_communication")
        alone = item({"doc_type": "archival", "archive_folder": "7b"})
        self.assertEqual((alone["type"], alone["archive_location"]), ("manuscript", "Folder 7b"))
        self.assertFalse({"archive", "archive_collection", "recipient"} & set(alone))
        for box, folder, location in (("A", "B12", "Box A, Folder B12"), ("IV", "c", "Box IV, Folder c"),
                                      ("Box4", "Letters", "Box4, Letters"), ("Carton 4", "Map B", "Carton 4, Map B")):
            cited = item({"doc_type": "archival", "archive_box": box, "archive_folder": folder})
            self.assertEqual(cited["archive_location"], location)
        self.assertEqual(item({"doc_type": "unpublished"}, [role("Recipient", "Luka", "Horvat")])["type"], "manuscript")

    def test_a_suffix_is_its_own_part_of_a_name(self):
        smith = {"family": "Smith", "given": "John", "suffix": "Jr."}
        cited = item({"doc_type": "interview"}, [role("Interviewer", credit="Smith, Jr., John"),
                                                 role("Interviewee", credit="Smith, Jr., John")])
        self.assertEqual((cited["interviewer"], cited["author"]), ([smith], [smith]))
        for credit, name in (("Windsor, III, Ada", {"family": "Windsor", "given": "Ada", "suffix": "III"}),
                             ("Smith, John, PhD", {"family": "Smith", "given": "John, PhD"}),
                             ("A, Jr., C, D", {"family": "A", "given": "Jr., C, D"}),
                             ("Smith, Jr.", {"family": "Smith", "given": "Jr."})):
            self.assertEqual(item({"author_text": credit})["author"], [name])

    def test_with_no_linked_author_the_text_credit_is_split_on_semicolons(self):
        cited = item({"author_text": " Doe,  Jane ;Madonna; ; Roe, "})
        self.assertEqual(cited["author"], [{"family": "Doe", "given": "Jane"}, {"family": "Madonna"},
                                           {"family": "Roe"}])
        self.assertNotIn("author", item({"author_text": " ; "}))

    def test_a_credit_splits_at_its_first_comma_and_collapses_whitespace(self):
        self.assertEqual(item({"author_text": "Doe, Jane, Jr."})["author"], [{"family": "Doe", "given": "Jane, Jr."}])
        self.assertEqual(item({"author_text": "Hopper,\tGrace   Brewster"})["author"],
                         [{"family": "Hopper", "given": "Grace Brewster"}])

    def test_issued_takes_the_valid_part_of_the_date_else_the_year(self):
        self.assertEqual(item({"published_date": "2020-05-02"})["issued"], {"date-parts": [[2020, 5, 2]]})
        self.assertEqual(item({"published_date": "2020-13-02"})["issued"], {"date-parts": [[2020]]})
        self.assertEqual(item({"published_date": "2020-04-40"})["issued"], {"date-parts": [[2020, 4]]})
        self.assertEqual(item({"published_date": "", "year": "1999"})["issued"], {"date-parts": [[1999]]})
        self.assertEqual(item({"published_date": "spring", "year": "c. 1900"}).get("issued"), None)
        # A standalone year may have fewer than four digits; a date may not.
        self.assertEqual(item({"year": "950"})["issued"], {"date-parts": [[950]]})
        self.assertEqual(item({"year": "2020–2021"})["issued"], {"date-parts": [[2020], [2021]]})
        self.assertEqual(item({"year": "1998-99"})["issued"], {"date-parts": [[1998], [1999]]})
        self.assertEqual(item({"year": "1999–00"})["issued"], {"date-parts": [[1999], [2000]]})
        self.assertEqual(item({"year": "950–951"})["issued"], {"date-parts": [[950], [951]]})
        self.assertEqual(item({"year": "950-51"})["issued"], {"date-parts": [[950], [951]]})
        # A Year that reads as an ISO month is that month, never a range into the next century.
        self.assertEqual(item({"year": "2020-05"})["issued"], {"date-parts": [[2020, 5]]})
        self.assertEqual(item({"year": "2020-12-24"})["issued"], {"date-parts": [[2020, 12, 24]]})
        self.assertEqual(item({"year": "2020-21"})["issued"], {"date-parts": [[2020], [2021]]})
        self.assertEqual(item({"year": "1998-9"})["issued"], {"date-parts": [[1998], [1999]]})
        self.assertEqual(item({"year": "2024-05-2"})["issued"], {"date-parts": [[2024, 5, 2]]})
        self.assertEqual(item({"year": "2024-5-02"})["issued"], {"date-parts": [[2024, 5, 2]]})
        self.assertEqual(item({"year": "2020-02-30"})["issued"], {"date-parts": [[2020, 2]]})
        self.assertEqual(item({"published_date": "2024-02-29"})["issued"], {"date-parts": [[2024, 2, 29]]})
        self.assertEqual(item({"published_date": "2023-02-29"})["issued"], {"date-parts": [[2023, 2]]})
        self.assertEqual(item({"year": "399 BCE"})["issued"], {"date-parts": [[-399]]})
        self.assertEqual(item({"year": "44 bc"})["issued"], {"date-parts": [[-44]]})
        self.assertEqual(item({"year": "800 AD"})["issued"], {"date-parts": [[800]]})
        # An abbreviated end equal to the start's last digits is the next cycle.
        self.assertEqual(item({"year": "1999-99"})["issued"], {"date-parts": [[1999], [2099]]})
        for unparsed in ("12345", "19th century", "c. 1900", "2021–2020", "2020–2020", "1990s"):
            with self.subTest(year=unparsed):
                self.assertEqual(item({"year": unparsed}).get("issued"), None)
        self.assertEqual(item({"published_date": "950-01-01"}).get("issued"), None)

    def test_month_and_day_boundaries_in_issued_and_accessed(self):
        url = "https://e.x"
        for text, parts in (
            ("2020", [2020]),
            ("2020-00", [2020]),
            ("2020-01", [2020, 1]),
            ("2020-12", [2020, 12]),
            ("2020-13", [2020]),
            ("2020-00-15", [2020]),
            ("2020-01-15", [2020, 1, 15]),
            ("2020-12-15", [2020, 12, 15]),
            ("2020-13-15", [2020]),
            ("2020-01-01", [2020, 1, 1]),
            ("2020-01-31", [2020, 1, 31]),
            ("2020-01-32", [2020, 1]),
            ("2020-04-30", [2020, 4, 30]),
            ("2020-04-31", [2020, 4]),
            ("2020-12-31", [2020, 12, 31]),
            ("2020-01-00", [2020, 1]),
            ("2024-02-29", [2024, 2, 29]),
            ("2023-02-28", [2023, 2, 28]),
            ("2023-02-29", [2023, 2]),
        ):
            with self.subTest(date=text):
                self.assertEqual(item({"published_date": text})["issued"], {"date-parts": [parts]})
                accessed = item({"source_url": url, "urldate": text}).get("accessed")
                self.assertEqual(accessed, {"date-parts": [parts]} if len(parts) == 3 else None)

    def test_fields_map_and_empty_ones_are_left_out(self):
        cited = item({"journal": " J ", "publisher": "", "location": "Paris;  ;New   York", "pages": "3--4",
                      "isbn": "1", "doi": "10.1/x", "abstract": "A", "edition": "2", "volume": "", "issue": "7"})
        self.assertEqual({k: v for k, v in cited.items() if k not in ("id", "type")}, {
            "title": "T", "container-title": "J", "publisher-place": "Paris; New York", "page": "3-4", "ISBN": "1",
            "DOI": "10.1/x", "abstract": "A", "edition": "2", "issue": "7"})
        cited = item({"title": " Title ", "publisher": " P ", "volume": " 4 "})
        self.assertEqual((cited["title"], cited["publisher"], cited["volume"]), ("Title", "P", "4"))
        self.assertNotIn("title", format_csl("W-2", {"title": "  "}, [], video=False))

    def test_a_stored_doi_becomes_its_bare_name(self):
        for stored, doi in (
            ("10.1234/abc", "10.1234/abc"),
            (" 10.1234/AbC ", "10.1234/AbC"),
            ("doi:10.1234/abc", "10.1234/abc"),
            ("DOI: 10.1234/abc", "10.1234/abc"),
            ("https://doi.org/10.1234/abc", "10.1234/abc"),
            ("http://dx.doi.org/10.1234/abc", "10.1234/abc"),
            ("https://doi.org/10.1234/a%23b", "10.1234/a#b"),
            ("10.1234/a%23b", "10.1234/a%23b"),
            # BibTeX's doi cannot hold these characters; CSL's DOI can.
            ("10.1234/a_{b}\\c", "10.1234/a_{b}\\c"),
        ):
            with self.subTest(stored=stored):
                work = {"doi": stored}
                self.assertEqual(format_csl("W-1", work, [], video=False)["DOI"], doi)
                self.assertEqual(work, {"doi": stored})

    def test_a_value_that_names_no_doi_is_left_out(self):
        for stored in (None, "", "  ", "not a doi", "10.1234/a b", "10.1234", "doi:", "https://doi.org/",
                       "https://doi.org/10.1234/abc?x=1", "https://doi.org/10.1234/a%zz",
                       "https://example.org/10.1234/abc"):
            with self.subTest(stored=stored):
                self.assertEqual(item({"doi": stored}), item())

    def test_accessed_is_the_stored_access_date_only_beside_a_url(self):
        edited = "2026-11-21T10:00:00Z"
        self.assertEqual(item({"source_url": "https://e.x", "urldate": "2019-05-06", "updated_at": edited})["accessed"],
                         {"date-parts": [[2019, 5, 6]]})
        self.assertNotIn("accessed", item({"source_url": "https://e.x", "updated_at": edited}))
        self.assertNotIn("accessed", item({"urldate": "2019-05-06"}))
        self.assertNotIn("accessed", item({"source_url": "https://e.x", "urldate": "2019"}))
        self.assertNotIn("accessed", item({"source_url": "https://e.x", "urldate": "2019-05-060"}))


class CitationExportLimitTests(unittest.TestCase):
    def test_the_client_limit_is_the_bulk_selection_limit(self):
        from backend.domain.works.rules import PRKS_BULK_WORK_MAX

        source = (_ROOT / "frontend-app" / "src" / "api" / "citations.ts").read_text(encoding="utf-8")
        self.assertIn(f"export const CITATION_EXPORT_MAX = {PRKS_BULK_WORK_MAX}", source)


class CitationStyleRegistryTests(unittest.TestCase):
    def test_the_vue_registry_lists_the_same_styles_in_the_same_order(self):
        source = (_ROOT / "frontend-app" / "src" / "features" / "citations" / "styles.ts").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r"\{ id: '([^']+)', (?:label:|get label)", source), list(CITATION_STYLES))
        self.assertIn(f"DEFAULT_CITATION_STYLE = '{DEFAULT_CITATION_STYLE}'", source)

    def test_every_style_is_vendored_and_registered(self):
        self.assertEqual([f"csl/{style}.csl" for style in CITATION_STYLES] + ["csl/locales-en-US.xml"],
                         list(CSL_VENDOR_FILES))
        for style in CITATION_STYLES:
            text = (_ROOT / "frontend" / "vendor" / "csl" / f"{style}.csl").read_text(encoding="utf-8")
            with self.subTest(style=style):
                self.assertIn('xmlns="http://purl.org/net/xbiblio/csl"', text)
                # An independent style: a dependent one would need its parent too.
                self.assertNotIn('rel="independent-parent"', text)
                self.assertIn("<bibliography", text)


if __name__ == "__main__":
    unittest.main()
