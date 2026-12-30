"""A copy of a PDF that carries bibliographic details (backend/pdf/pdf_details.py, #2247)."""

from __future__ import annotations

import hashlib
import os
import tempfile
import unittest
import xml.etree.ElementTree as ET

import pymupdf

from backend.pdf import pdf_details
from backend.pdf.pdf_details import Details, DetailsRefused, merged_packet

WHEN = "2026-12-29T10:00:00Z"
NS = {**pdf_details._NS, "lab": "urn:example:lab"}
PACKET = f"""<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="{NS['x']}"><rdf:RDF xmlns:rdf="{NS['rdf']}" xmlns:lab="urn:example:lab">
<rdf:Description rdf:about="uuid:one" xmlns:pdf="{NS['pdf']}" xmlns:xmp="{NS['xmp']}" pdf:Producer="Press 1"
  xmp:CreatorTool="Writer 7" lab:room="12"/>
<rdf:Description rdf:about="uuid:one" xmlns:dc="{NS['dc']}" xmlns:xmpMM="{NS['xmpMM']}" xmlns:stEvt="{NS['stEvt']}">
<dc:title><rdf:Alt><rdf:li xml:lang="x-default">scan0012</rdf:li></rdf:Alt></dc:title>
<dc:rights><rdf:Alt><rdf:li xml:lang="x-default">CC BY</rdf:li></rdf:Alt></dc:rights>
<xmpMM:History><rdf:Seq><rdf:li stEvt:action="converted" stEvt:softwareAgent="Press 1"/></rdf:Seq></xmpMM:History>
</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>"""


def packet_of(text: str) -> ET.Element:
    root = ET.fromstring(text.encode())
    found = root.find("rdf:RDF", NS)
    assert found is not None
    return found


def texts(rdf: ET.Element, name: str) -> list[str]:
    return ["".join(one.itertext()).strip() for one in rdf.findall(f"rdf:Description/{name}", NS)]


def agents(rdf: ET.Element) -> list[str]:
    tag = f"{{{NS['stEvt']}}}softwareAgent"
    return [item.get(tag) or item.findtext("stEvt:softwareAgent", "", NS)
            for item in rdf.findall("rdf:Description/xmpMM:History/rdf:Seq/rdf:li", NS)]


class PacketTests(unittest.TestCase):
    def test_own_values_replace_the_old_ones_and_the_rest_stays(self) -> None:
        rdf = packet_of(merged_packet(PACKET, Details("PRKS 1", WHEN, title="Rising tides"), "Press 1"))
        self.assertEqual(texts(rdf, "dc:title"), ["Rising tides"])
        self.assertEqual(texts(rdf, "pdf:Producer"), ["PRKS 1"])
        self.assertEqual(texts(rdf, "dc:rights"), ["CC BY"])
        first = rdf.findall("rdf:Description", NS)[0]
        self.assertEqual({name.rsplit("}")[-1]: value for name, value in first.attrib.items()},
                         {"about": "uuid:one", "CreatorTool": "Writer 7", "room": "12"})
        self.assertEqual(agents(rdf), ["Press 1", "Press 1", "PRKS 1"])
        self.assertEqual({one.get(f"{{{NS['rdf']}}}about") for one in rdf}, {"uuid:one"})

    def test_a_field_without_a_value_keeps_what_the_file_says(self) -> None:
        rdf = packet_of(merged_packet(PACKET, Details("PRKS 1", WHEN), ""))
        self.assertEqual(texts(rdf, "dc:title"), ["scan0012"])
        self.assertEqual(texts(rdf, "dc:creator"), [])

    def test_a_producer_that_only_the_packet_names_stays_in_the_history(self) -> None:
        details = Details("PRKS 1", WHEN)
        as_element = PACKET.replace(' pdf:Producer="Press 1"', "").replace(
            'lab:room="12"/>', 'lab:room="12"><pdf:Producer> Press 1 </pdf:Producer></rdf:Description>')
        for packet in (PACKET, as_element):
            with self.subTest(element=packet is as_element):
                self.assertEqual(agents(packet_of(merged_packet(packet, details, ""))), ["Press 1", "Press 1", "PRKS 1"])

    def test_a_packet_that_is_no_xmp_gives_way_to_a_new_one(self) -> None:
        entity = '<!DOCTYPE a [<!ENTITY b "c">]><x:xmpmeta xmlns:x="adobe:ns:meta/">&b;</x:xmpmeta>'
        for packet in ("", "  ", "<broken", "<a/>", entity):
            with self.subTest(packet=packet):
                rdf = packet_of(merged_packet(packet, Details("PRKS 1", WHEN, title="T"), "Word"))
                self.assertEqual((texts(rdf, "dc:title"), agents(rdf)), (["T"], ["Word", "PRKS 1"]))

    def test_a_second_copy_does_not_name_prks_as_an_earlier_producer(self) -> None:
        details = Details("PRKS 1", WHEN)
        rdf = packet_of(merged_packet(merged_packet("", details, "Word"), details, "PRKS 1"))
        self.assertEqual(agents(rdf), ["Word", "PRKS 1", "PRKS 1"])


class CopyTests(unittest.TestCase):
    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.source, self.target = (os.path.join(scratch.name, name) for name in ("in.pdf", "out.pdf"))

    def document(self, **save: object) -> pymupdf.Document:
        """Two pages with text, a bookmark, page labels, a highlight, a tag tree and old metadata."""
        doc = pymupdf.open()
        for number in range(2):
            doc.new_page().insert_text((72, 72), f"Words of page {number + 1}")
        doc.set_toc([[1, "First chapter", 1]])
        doc.set_page_labels([{"startpage": 0, "style": "r", "prefix": "", "firstpagenum": 4}])
        page = doc[0]
        note = page.add_highlight_annot(pymupdf.Rect(72, 60, 200, 76))
        note.set_info(content="kept")
        tree = doc.get_new_xref()
        doc.update_object(tree, "<</Type/StructTreeRoot>>")
        doc.xref_set_key(doc.pdf_catalog(), "StructTreeRoot", f"{tree} 0 R")
        doc.xref_set_key(doc.pdf_catalog(), "MarkInfo", "<</Marked true>>")
        doc.set_metadata({"title": "scan0012", "author": "admin", "creator": "Writer 7", "producer": "Press 1",
                          "keywords": "old words", "creationDate": "D:20190102030405Z"})
        return doc

    def write(self, details: Details) -> pymupdf.Document:
        with open(self.source, "rb") as handle:
            before = hashlib.sha256(handle.read()).digest()
        pdf_details.write(self.source, self.target, details)
        with open(self.source, "rb") as handle:
            self.assertEqual(hashlib.sha256(handle.read()).digest(), before)
        doc = pymupdf.open(self.target)
        self.addCleanup(doc.close)
        return doc

    def test_the_copy_names_the_work_and_prks_and_keeps_the_creator(self) -> None:
        self.document().save(self.source)
        copy = self.write(Details(
            "PRKS 1", WHEN, title="Љубав и смрт – čćžšđ", creators=("Élodie Gârdé", "Иво Андрић"),
            description="Line one\nline (two) \\", date="2019-04", publisher="Nolit", publication="Danica", volume="3",
            number="2", pages="11-29", doi="10.1000/182"))
        said = copy.metadata
        assert said is not None
        self.assertEqual({key: said[key] for key in ("title", "author", "subject", "keywords", "creator", "producer")}, {
            "title": "Љубав и смрт – čćžšđ", "author": "Élodie Gârdé; Иво Андрић", "subject": "Line one\nline (two) \\",
            "keywords": "old words", "creator": "Writer 7", "producer": "PRKS 1"})
        self.assertEqual((said["creationDate"], said["modDate"]), ("D:20190102030405Z", "D:20261229100000Z"))
        rdf = packet_of(copy.get_xml_metadata())
        self.assertEqual([one.text for one in rdf.findall("rdf:Description/dc:creator/rdf:Seq/rdf:li", NS)],
                         ["Élodie Gârdé", "Иво Андрић"])
        self.assertEqual({name: texts(rdf, name) for name in (
            "dc:title", "dc:date", "dc:publisher", "prism:publicationName", "prism:volume", "prism:number",
            "prism:pageRange", "prism:doi", "dc:subject")}, {
            "dc:title": ["Љубав и смрт – čćžšđ"], "dc:date": ["2019-04"], "dc:publisher": ["Nolit"],
            "prism:publicationName": ["Danica"], "prism:volume": ["3"], "prism:number": ["2"],
            "prism:pageRange": ["11-29"], "prism:doi": ["10.1000/182"], "dc:subject": []})
        self.assertEqual(agents(rdf), ["Press 1", "PRKS 1"])

    def test_text_labels_bookmarks_highlights_and_tags_survive(self) -> None:
        self.document().save(self.source)
        copy = self.write(Details("PRKS 1", WHEN, title="T", subjects=("a & b", "reed")))
        self.assertEqual([str(page.get_text()).strip() for page in copy], ["Words of page 1", "Words of page 2"])
        self.assertEqual([page.get_label() for page in copy], ["iv", "v"])
        self.assertEqual(copy.get_toc(), [[1, "First chapter", 1]])
        page = copy[0]
        self.assertEqual([(one.type[1], one.info["content"]) for one in page.annots()], [("Highlight", "kept")])
        self.assertEqual(copy.xref_get_key(copy.pdf_catalog(), "StructTreeRoot")[0], "xref")
        self.assertEqual(copy.xref_get_key(copy.pdf_catalog(), "MarkInfo/Marked"), ("bool", "true"))
        assert copy.metadata is not None
        self.assertEqual(copy.metadata["keywords"], "a & b; reed")

    def test_a_file_without_any_metadata_gets_it(self) -> None:
        doc = pymupdf.open()
        doc.new_page()
        doc.save(self.source, no_new_id=True)
        assert (copy := self.write(Details("PRKS 1", WHEN, title="T")).metadata) is not None
        self.assertEqual((copy["title"], copy["producer"]), ("T", "PRKS 1"))

    def refused(self) -> str:
        with self.assertRaises(DetailsRefused) as caught:
            pdf_details.write(self.source, self.target, Details("PRKS 1", WHEN, title="T"))
        self.assertFalse(os.path.exists(self.target))
        return caught.exception.reason

    def test_a_signed_file_is_refused(self) -> None:
        for key, value in (("signature", "<</Type/Sig/Filter/Adobe.PPKLite/ByteRange[0 10 20 30]/Contents<00>>>"),
                           ("permission", None)):
            with self.subTest(key=key):
                doc = self.document()
                if value:
                    doc.update_object(doc.get_new_xref(), value)
                else:
                    doc.xref_set_key(doc.pdf_catalog(), "Perms", "<</DocMDP<<>>>>")
                doc.save(self.source)
                self.assertEqual(self.refused(), pdf_details.SIGNED)

    def test_a_protected_file_is_refused_with_and_without_a_password_to_open(self) -> None:
        for user in ("", "secret"):
            with self.subTest(user=user):
                self.document().save(self.source, encryption=pymupdf.PDF_ENCRYPT_AES_256, owner_pw="owner", user_pw=user)
                self.assertEqual(self.refused(), pdf_details.PROTECTED)

    def test_a_file_that_is_no_pdf_is_refused(self) -> None:
        with open(self.source, "wb") as handle:
            handle.write(b"%PDF-1.4\nnot really a document")
        self.assertEqual(self.refused(), pdf_details.UNREADABLE)


if __name__ == "__main__":
    unittest.main()
