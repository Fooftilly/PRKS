"""What a PDF says about itself (#2246): the values kept, the ones left out, and files nobody can read."""

import os
import tempfile
import unittest
from typing import Any, Optional
from unittest import mock

from backend.pdf import pdf_facts
from backend.runtime import restricted_process

XMP = """<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"
 xmlns:prism="http://prismstandard.org/namespaces/basic/2.0/" {attributes}>{body}</rdf:Description>
</rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>"""


def xmp(body: str = "", attributes: str = "") -> str:
    return XMP.format(body=body, attributes=attributes)


def pdf_file(folder: str, *, pages: tuple[str, ...] = ("",), info: Optional[dict[str, str]] = None,
             packet: str = "", password: str = "") -> str:
    import pymupdf

    path = os.path.join(folder, "stored.pdf")
    doc = pymupdf.open()
    for text in pages:
        page = doc.new_page()
        if text:
            page.insert_text((72, 72), text)
    if info:
        doc.set_metadata(info)
    if packet:
        doc.set_xml_metadata(packet)
    options: dict[str, Any] = {"encryption": pymupdf.PDF_ENCRYPT_AES_256, "user_pw": password} if password else {}
    doc.save(path, **options)
    doc.close()
    return path


class ReadTests(unittest.TestCase):
    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.folder = scratch.name

    def read(self, filename: str = "okafor2019.pdf", **document: Any) -> pdf_facts.PdfFacts:
        return pdf_facts.read(pdf_file(self.folder, **document), filename)

    def test_the_document_information(self) -> None:
        found = self.read(info={"title": "The Structure of Conscious Attention", "author": "Jane Okafor; Tom Reed"},
                          pages=("Abstract\nWe argue", "More"))
        self.assertEqual(found, pdf_facts.PdfFacts(
            "read", 2, "The Structure of Conscious Attention", "Jane Okafor; Tom Reed", "", "", "Abstract", True))

    def test_the_xmp_packet_goes_first(self) -> None:
        packet = xmp(
            "<dc:title><rdf:Alt><rdf:li xml:lang='x-default'>Srpska čitanka</rdf:li></rdf:Alt></dc:title>"
            "<dc:creator><rdf:Seq><rdf:li>Đorđe Šarić</rdf:li><rdf:li>Ana Ćosić</rdf:li></rdf:Seq></dc:creator>"
            "<prism:coverDate>1997-04-01</prism:coverDate>",
            'prism:doi="10.1000/xyz.12"')
        found = self.read(info={"title": "Other title", "author": "Somebody Else"}, packet=packet)
        self.assertEqual((found.title, found.author_text, found.year, found.doi),
                         ("Srpska čitanka", "Đorđe Šarić; Ana Ćosić", "1997", "10.1000/xyz.12"))

    def test_the_day_the_file_was_made_is_not_its_year(self) -> None:
        found = self.read(info={"title": "An old book", "creationDate": "D:20150101000000Z"})
        self.assertEqual(found.year, "")

    def test_the_first_page_gives_its_doi_only_when_it_names_one(self) -> None:
        self.assertEqual(self.read(pages=("See https://doi.org/10.1000/abc(1).",)).doi, "10.1000/abc(1)")
        self.assertEqual(self.read(pages=("doi:10.1000/a and doi:10.1000/b",)).doi, "")
        self.assertEqual(self.read(pages=("Text", "doi:10.1000/later")).doi, "")

    def test_a_cover_without_text_is_not_a_scan(self) -> None:
        found = self.read(pages=("", "Chapter one"))
        self.assertEqual((found.first_line, found.has_text), ("Chapter one", True))
        self.assertEqual(self.read(pages=("", "")).has_text, False)

    def test_a_protected_or_damaged_file_says_so(self) -> None:
        self.assertEqual(self.read(password="secret"), pdf_facts.PdfFacts("protected"))
        path = os.path.join(self.folder, "bad.pdf")
        with open(path, "wb") as handle:
            handle.write(b"%PDF-1.4\nnothing\n%%EOF\n")
        self.assertEqual(pdf_facts.read(path, "bad.pdf"), pdf_facts.PdfFacts("unreadable"))

    def test_a_file_that_holds_the_child_is_unreadable_and_a_host_without_one_raises(self) -> None:
        path = pdf_file(self.folder)
        self.assertEqual(pdf_facts.read(path, "a.pdf", timeout=0.001), pdf_facts.PdfFacts("unreadable"))
        for outcome in (restricted_process.Outcome("unconfined", {}),
                        restricted_process.Outcome("ok", {"unavailable": True})):
            with mock.patch.object(restricted_process, "run", return_value=outcome), \
                    self.assertRaises(restricted_process.ProcessingUnavailable):
                pdf_facts.read(path, "a.pdf")

    def test_the_file_name_is_not_an_argument_of_the_child(self) -> None:
        with mock.patch.object(restricted_process, "run",
                               return_value=restricted_process.Outcome("crashed", {})) as run:
            pdf_facts.read("/data/a.pdf", "private name.pdf")
        self.assertNotIn("private name.pdf", str(run.call_args))

    def test_an_answer_of_another_shape_is_cut_or_dropped(self) -> None:
        facts = pdf_facts.PdfFacts(first_line="x" * 900).as_dict()
        for answer, state, length in (({"facts": facts, "titles": 7}, "read", pdf_facts.MAX_LINE_CHARS),
                                      ({"facts": {**facts, "year": 7}, "titles": []}, "unreadable", 0),
                                      ({"facts": None}, "unreadable", 0)):
            with self.subTest(answer=str(answer)[:60]), mock.patch.object(
                    restricted_process, "run", return_value=restricted_process.Outcome("ok", answer)):
                found = pdf_facts.read("/data/a.pdf", "a.pdf")
                self.assertEqual((found.state, len(found.first_line)), (state, length))


class ValueTests(unittest.TestCase):
    def test_useless_titles(self) -> None:
        for title in ("Microsoft Word - draft3.docx", "untitled", "Untitled-1", "okafor2019", "Okafor 2019.PDF",
                      "chapter.tex", "PII: S0140-6736(05)", "Document1", "12", "", None, "PowerPoint Presentation"):
            with self.subTest(title=title):
                self.assertEqual(pdf_facts.usable_title(title, "okafor2019.pdf"), "")

    def test_real_titles(self) -> None:
        for title in ("Untitled Document: a novel", "Print culture", "Being and Time", "Ћирилица", "意識の構造",
                      "Document clustering"):
            with self.subTest(title=title):
                self.assertEqual(pdf_facts.usable_title(title, "okafor2019.pdf"), title)
        self.assertEqual(pdf_facts.usable_title("  A\n title\x00 ", "x.pdf"), "A title")

    def test_names(self) -> None:
        for value, names in (("Jane Okafor and Tom Reed", ["Jane Okafor", "Tom Reed"]),
                             ("Jane Okafor, Tom Reed & Li Wei", ["Jane Okafor", "Tom Reed", "Li Wei"]),
                             ("Okafor, Jane", ["Okafor, Jane"]),
                             ("Okafor, Jane; Reed, Tom", ["Okafor, Jane", "Reed, Tom"])):
            with self.subTest(value=value):
                self.assertEqual(pdf_facts.names_of(value), names)

    def test_account_names_are_no_authors(self) -> None:
        for value in ("jsmith", "Administrator", "user1", "Microsoft Office User", "jane@example.org", "HP"):
            with self.subTest(value=value):
                self.assertEqual(pdf_facts.authors_of([value]), "")
        self.assertEqual(pdf_facts.authors_of(["Plato", "Plato"]), "Plato")
        for name in ("张三", "山田太郎", "김철수"):
            self.assertEqual(pdf_facts.authors_of([name]), name)

    def test_a_packet_with_entities_or_bad_xml_says_nothing(self) -> None:
        nothing = pdf_facts.read_xmp("")
        entity = '<!DOCTYPE x [<!ENTITY a "b">]>' + xmp("<dc:title>&a;</dc:title>")
        for packet in (entity, "<x>", "no xml"):
            with self.subTest(packet=packet[:20]):
                self.assertEqual(pdf_facts.read_xmp(packet), nothing)
        self.assertEqual(pdf_facts.read_xmp(xmp("<dc:date>2011-05-06</dc:date>")).year, "2011")


if __name__ == "__main__":
    unittest.main()
