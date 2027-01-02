"""``backend.media.epub``: what the server reads of an EPUB, in its restricted child (#2374)."""

from __future__ import annotations

import io
import os
import tempfile
import unittest
import zipfile

from PIL import Image

from backend.media import epub
from backend.pdf.pdf_facts import PdfFacts
from backend.pdf.pdf_text import PDFTextExtractionError
from tests.epub_files import HOSTILE, PROTECTED, book


def without_utf8_flag(data: bytes) -> bytes:
    """The archive as tools write it that do not say how they write the names."""
    plain = bytearray(data)
    for header, flags in ((b"PK\x03\x04", 7), (b"PK\x01\x02", 9)):
        at = plain.find(header)
        while at >= 0:
            plain[at + flags] &= ~0x08
            at = plain.find(header, at + 1)
    return bytes(plain)


class EpubTests(unittest.TestCase):
    def stored(self, data: bytes) -> str:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = os.path.join(folder.name, "book")
        with open(path, "wb") as out:
            out.write(data)
        return path

    def facts(self, data: bytes, name: str = "scan.epub") -> PdfFacts:
        return epub.read_facts(self.stored(data), name)

    def test_the_details_of_both_versions(self) -> None:
        found = self.facts(book())
        self.assertEqual((found.state, found.title, found.author_text, found.year, found.isbn, found.publisher),
                         ("read", "The Marmalade Letters", "Mira Kos", "2019", "9780306406157", "Harbour Press"))
        self.assertEqual((found.has_text, found.first_line), (True, "The Harbour"))
        old = self.facts(book(version=2, metadata=(
            '<dc:title>Old Book</dc:title><dc:creator opf:role="aut" opf:file-as="Kos, Mira">Mira Kos</dc:creator>'
            '<dc:creator opf:role="edt">Eva Editor</dc:creator><dc:date opf:event="modification">2022-01-01</dc:date>'
            '<dc:date opf:event="publication">1998</dc:date><dc:identifier opf:scheme="ISBN">0-306-40615-2</dc:identifier>')))
        self.assertEqual((old.title, old.author_text, old.year, old.isbn), ("Old Book", "Mira Kos", "1998", "0306406152"))

    def test_a_number_of_the_publisher_is_no_isbn(self) -> None:
        found = self.facts(book(metadata="<dc:title>Plain Title</dc:title><dc:identifier>9780306406158</dc:identifier>"))
        self.assertEqual((found.title, found.isbn), ("Plain Title", ""))

    def test_the_text_is_that_of_every_section_without_scripts(self) -> None:
        found = epub.extract_text(self.stored(book(sections={"one": "<h1>First</h1><p>Marmalade &amp; tea</p>", "bad": HOSTILE})), 1000)
        self.assertEqual((found.pages, found.empty, found.truncated), (2, False, False))
        self.assertIn("First\nMarmalade & tea\nHostile\nPlain words.", found.text)
        self.assertNotIn("window.hurt", found.text)

    def test_names_with_letters_outside_ascii_are_found_without_the_flag_of_the_archive(self) -> None:
        plain = without_utf8_flag(book(sections={"luka-č": "<p>Marmalade</p>"}, files={"OEBPS/é.txt": b"note"}))
        self.assertEqual({entry.flag_bits & 0x800 for entry in zipfile.ZipFile(io.BytesIO(plain)).infolist()}, {0})
        self.assertEqual(epub.extract_text(self.stored(plain), 1000).text, "Marmalade")
        # A name that is no UTF-8 takes only its own file away.
        ascii_only = without_utf8_flag(book(sections={"one": "<p>Marmalade</p>"}, files={"OEBPS/é.txt": b"note"}))
        self.assertEqual(epub.extract_text(self.stored(ascii_only.replace("é.txt".encode(), b"\x82_.txt")), 1000).text, "Marmalade")

    def test_the_number_of_a_printed_page_is_no_text(self) -> None:
        words = "The keeper wrote a long letter to the harbour of the north."
        found = epub.extract_text(self.stored(book(sections={
            "one": '<p>one <span epub:type="pagebreak"><span>42</span></span>two <span role="doc-pagebreak" title="43"/>three</p>',
            "two": f'<div role="doc-pagebreak">{words}</div><p>end</p>'})), 1000)
        self.assertEqual(found.text, f"one two three\n{words}\nend")

    def test_what_the_book_hides_is_no_text_except_its_notes(self) -> None:
        found = epub.extract_text(self.stored(book(sections={
            "one": '<p>The one <span style="color: red; display : none">omitted <span>inner</span></span><span hidden="hidden">alternate</span>two</p>'
                   '<div hidden=""><p>unseen</p><div>deep</div></div><p hidden="" style="display: block">shown</p><img hidden="" alt=""/><p>three</p>',
            "two": '<aside epub:type="footnote" hidden="">The note.</aside><ol epub:type="endnotes" style="display:none"><li>Last</li></ol>'
                   '<p style="/* display: none */ display: none !important; display: block">gone</p><p style="display: none; display: block">end</p>',
            "three": "<html><body><p hidden>old<p>new</body></html>"})), 1000)
        self.assertEqual(found.text, "The one two\nshown\nthree\nThe note.\nLast\nend\nnew")

    def test_a_long_text_is_cut_and_says_so(self) -> None:
        found = epub.extract_text(self.stored(book()), 50)
        self.assertEqual((len(found.text), found.truncated), (50, True))

    def test_a_protected_book_says_so_and_gives_nothing(self) -> None:
        for name, data in (("META-INF/encryption.xml", PROTECTED % ("http://www.w3.org/2001/04/xmlenc#aes128-cbc", "OEBPS/text/one.xhtml")),
                           ("META-INF/sinf.xml", "<fairplay/>")):
            path = self.stored(book(files={name: data}))
            self.assertEqual(epub.read_facts(path, "a.epub"), PdfFacts("protected"))
            with self.assertRaises(PDFTextExtractionError) as raised:
                epub.extract_text(path, 1000)
            self.assertEqual(raised.exception.reason, "protected")

    def test_a_book_with_obfuscated_fonts_is_read(self) -> None:
        data = book(files={"META-INF/encryption.xml": PROTECTED % ("http://www.idpf.org/2008/embedding", "OEBPS/fonts/a.otf")})
        self.assertEqual(self.facts(data).state, "read")

    def test_a_damaged_or_hostile_file_is_unreadable(self) -> None:
        whole = book()
        bomb = '<?xml version="1.0"?><!DOCTYPE p [<!ENTITY a "aaaaaaaa"><!ENTITY b "&a;&a;&a;">]><package>&b;</package>'
        for name, data in {
            "cut": whole[:len(whole) // 2],
            "no archive": b"PK\x03\x04" + b"\0" * 200,
            "entities": book(files={"OEBPS/package.opf": bomb}),
            "declarations": book(files={"OEBPS/package.opf": '<!DOCTYPE package [<!ATTLIST package a CDATA "b">]><package/>'}),
            "a hidden declaration": book(files={"OEBPS/package.opf": '<!DOCTYPE package SYSTEM ">" [<!ENTITY a "b">]><package/>'}),
            "no package": book(files={"META-INF/container.xml": "<container/>"}),
            "not xml": book(files={"OEBPS/package.opf": "<package"}),
        }.items():
            with self.subTest(name):
                self.assertEqual(self.facts(data).state, "unreadable")

    def test_an_entry_is_never_inflated_past_its_limit(self) -> None:
        big = b"<package>" + b" " * (epub.MAX_XML_BYTES + 10) + b"</package>"
        self.assertEqual(self.facts(book(files={"OEBPS/package.opf": big})).state, "unreadable")

    def test_the_cover_is_made_small(self) -> None:
        for version in (2, 3):
            found = epub.cover_bounded(self.stored(book(version=version)))
            self.assertEqual((found.status, found.subtype), ("ok", "webp"))
            with Image.open(io.BytesIO(found.image)) as image:
                self.assertEqual(image.size, (560, 840))

    def test_a_first_page_with_one_picture_is_a_cover(self) -> None:
        data = book(cover=False, sections={"front": '<div><img src="../images/map.jpg" alt=""/></div>', "one": "<p>Text</p>"})
        self.assertEqual(epub.cover_bounded(self.stored(data)).status, "ok")
        self.assertEqual(epub.cover_bounded(self.stored(book(cover=False))).status, "failed")

    def test_a_name_that_leaves_the_archive_reads_no_file(self) -> None:
        out = io.BytesIO(book(cover=False, sections={"front": '<img src="../../../../../etc/passwd" alt=""/>'}))
        with zipfile.ZipFile(out) as archive:
            self.assertNotIn("etc/passwd", archive.namelist())
        self.assertEqual(epub.cover_bounded(self.stored(out.getvalue())).status, "failed")


if __name__ == "__main__":
    unittest.main()
