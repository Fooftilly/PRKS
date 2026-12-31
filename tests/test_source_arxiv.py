"""Preprints of arXiv, read from answers of the site of 2026-12-31. No test reaches arXiv."""

from __future__ import annotations

import io
import ssl
import unittest
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, Optional, Union
from unittest import mock

from backend.domain.sources import arxiv, registry
from backend.domain.sources.interface import Item, NotOffered, Pdf, Unavailable, Wait
from backend.domain.sources.records import creative_commons, xml_root
from backend.runtime import outbound

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "arxiv"
ATOM = b'<feed xmlns="http://www.w3.org/2005/Atom">%s</feed>'

Said = Union[bytes, Exception, None]


def saved(name: str) -> bytes:
    return (FIXTURES / f"{name}.xml").read_bytes()


@contextmanager
def answers(record: Said, licence: Said = None, size: Union[int, Exception, None] = 1000) -> Iterator[list[str]]:
    asked: list[str] = []

    def say(url: str, answer: object) -> object:
        asked.append(url)
        if isinstance(answer, Exception):
            raise answer
        return answer

    with mock.patch.object(outbound, "fetch", lambda service, url: say(url, record if service is arxiv.API else licence)), \
            mock.patch.object(outbound, "length", lambda service, url: say(url, size)), mock.patch.dict(arxiv._more, clear=True):
        yield asked


def item(identifier: str, record: Said, licence: Said = None, size: Union[int, Exception, None] = 1000) -> Optional[Item]:
    with answers(record, licence, size):
        return registry.describe(arxiv.SOURCE, identifier)


class ItemTests(unittest.TestCase):
    def test_the_newest_version_is_named_with_its_record_its_licence_and_its_size(self) -> None:
        with answers(saved("newest"), saved("newest-licence"), 1790108) as asked:
            found = registry.describe(arxiv.SOURCE, "2410.11112")
        assert found is not None
        self.assertEqual((found.id, found.version, found.rights, found.saving, found.pdfs),
                         ("2410.11112v5", "5", "arXiv.org non-exclusive license to distribute", "automatic",
                          (Pdf("2410.11112v5.pdf", size=1790108),)))
        fields = dict(found.fields)
        self.assertTrue(fields.pop("abstract").startswith("We introduce the Differentiable Weightless Neural Network"))
        self.assertEqual(fields, {
            "title": "Differentiable Weightless Neural Networks", "doc_type": "unpublished", "publisher": "arXiv",
            "author_text": "Alan T. L. Bacellar; Zachary Susskind; Mauricio Breternitz; Eugene John; Lizy K. John; "
                           "Priscila M. V. Lima; Felipe M. G. França", "year": "2025", "published_date": "2025-03-02"})
        self.assertEqual(asked, [
            "https://export.arxiv.org/api/query?id_list=2410.11112",
            "https://oaipmh.arxiv.org/oai?verb=GetRecord&metadataPrefix=arXivRaw&identifier=oai:arXiv.org:2410.11112",
            "https://arxiv.org/pdf/2410.11112v5"])

    def test_an_old_identifier_has_the_doi_of_its_published_article(self) -> None:
        found = item("hep-th/9901001v3", saved("old"), saved("old-licence"))
        assert found is not None
        self.assertEqual((found.id, found.version, found.fields["doi"], found.pdfs[0].name, found.rights),
                         ("hep-th/9901001v3", "3", "10.1143/PTP.101.1155", "hep-th-9901001v3.pdf", ""))

    def test_one_doi_is_taken_from_several(self) -> None:
        for dois, kept in (("10.1143/PTP.101.1155 10.1143/PTP.101.9999", "10.1143/PTP.101.1155"),
                           ("none 10.1143/PTP.101.1155", "10.1143/PTP.101.1155"), ("none", "")):
            record = saved("old").replace(b"10.1143/PTP.101.1155</arxiv:doi>", dois.encode() + b"</arxiv:doi>")
            with self.subTest(dois=dois):
                found = item("hep-th/9901001v3", record, saved("old-licence"))
                assert found is not None
                self.assertEqual(found.fields.get("doi", ""), kept)

    def test_the_licence_of_another_preprint_is_not_taken(self) -> None:
        for given in (b"2410.99999", b""):
            other = saved("newest-licence").replace(b"<id>2410.11112</id>", b"<id>" + given + b"</id>")
            with self.subTest(given=given), answers(saved("newest"), other) as asked:
                for _ in range(2):
                    found = registry.describe(arxiv.SOURCE, "2410.11112v5")
                    assert found is not None
                    self.assertEqual((found.rights, found.saving), ("", "automatic"))
                self.assertEqual(len(asked), 6)

    def test_a_withdrawn_version_and_one_without_a_pdf_are_not_saved(self) -> None:
        with answers(saved("withdrawn"), saved("withdrawn-licence")) as asked:
            gone = registry.describe(arxiv.SOURCE, "cond-mat/0309395v2")
        self.assertEqual(len(asked), 2)
        for found in (gone, item("2410.11112", saved("newest"), saved("newest-licence"), None)):
            assert found is not None
            self.assertEqual((found.pdfs, found.saving, found.why_not), ((), "none", "no_pdf"))

    def test_an_earlier_version_has_no_licence_of_a_later_one(self) -> None:
        found = item("2410.11112v2", saved("newest").replace(b"11112v5", b"11112v2"), saved("newest-licence"))
        assert found is not None
        self.assertEqual((found.version, found.rights), ("2", ""))

    def test_no_item_is_none(self) -> None:
        error = ATOM % b"<entry><id>http://arxiv.org/api/errors#incorrect_id_format_for_x</id><title>Error</title></entry>"
        for missing in (saved("not-found"), error, None):
            self.assertIsNone(item("2001.99999", missing))

    def test_another_answer_is_no_answer(self) -> None:
        for broken in (b"", b"<html>", b"<html></html>", ATOM % b"<entry><id>http://arxiv.org/abs/2410.99999v1</id></entry>",
                       ATOM % b"<entry><id>http://arxiv.org/abs/2410.11112</id></entry>",
                       ATOM % b"<entry><id>https://evil.example/abs/2410.11112v1</id></entry>",
                       b"<!DOCTYPE feed [<!ENTITY a 'b'>]>" + saved("newest").split(b"?>", 1)[1], OSError("answer too large")):
            with self.subTest(broken=broken[:60] if isinstance(broken, bytes) else broken), self.assertRaises(Unavailable):
                item("2410.11112", broken)

    def test_the_wait_that_arxiv_asks_for_is_told(self) -> None:
        for busy, seconds in ((outbound.Paused("arXiv", 40), 40), (outbound.Busy("arXiv"), 30)):
            for said in ((busy, None, 1), (saved("newest"), busy, 1), (saved("newest"), saved("newest-licence"), busy)):
                with self.assertRaises(Wait) as caught:
                    item("2410.11112", *said)
                self.assertEqual(caught.exception.seconds, seconds)

    def test_the_record_is_shown_without_a_licence_and_a_size_that_did_not_come(self) -> None:
        with answers(saved("newest"), b"<html>", OSError("down")) as asked:
            for _ in range(2):
                found = registry.describe(arxiv.SOURCE, "2410.11112v5")
                assert found is not None
                self.assertEqual((found.rights, found.pdfs), ("", (Pdf("2410.11112v5.pdf"),)))
        # What failed is asked again.
        self.assertEqual(len(asked), 6)

    def test_a_refused_certificate_is_reported(self) -> None:
        for licence, size in ((ssl.SSLCertVerificationError("no"), 1), (saved("newest-licence"), ssl.SSLCertVerificationError("no"))):
            with mock.patch.object(registry.security_events, "record") as record, self.assertRaises(Unavailable):
                item("2410.11112", saved("newest"), licence, size)
            record.assert_called_once()


class IdentifierTests(unittest.TestCase):
    def test_an_identifier_has_ascii_digits_only(self) -> None:
        for identifier in ("2301.00001", "2301.00001v12", "math/0309136v1"):
            self.assertTrue(arxiv.SOURCE.is_id(identifier))
        for identifier in ("2301.٠٠٠٠١", "2301.00001v1٢", "math/030913٦", "٢301.00001"):
            with self.subTest(identifier=identifier):
                self.assertFalse(arxiv.SOURCE.is_id(identifier))

    def test_the_doi_of_a_preprint_names_it_in_any_spelling(self) -> None:
        for doi, identifier in (("10.48550/arXiv.2410.11112", "2410.11112"), ("doi:10.48550/ARXIV.2410.11112", "2410.11112"),
                                ("https://doi.org/10.48550%2FarXiv.hep-th%2F9901001", "hep-th/9901001")):
            with self.subTest(doi=doi):
                self.assertEqual(registry.read_doi(doi), ("arxiv", identifier))
        for doi in ("10.1143/PTP.101.1155", "10.48550/arXiv.x", "2410.11112", "arXiv:2410.11112", "", None):
            with self.subTest(doi=doi):
                self.assertIsNone(registry.read_doi(doi))


class SaveTests(unittest.TestCase):
    def test_the_exact_version_is_saved_with_two_requests_after_it_was_described(self) -> None:
        @contextmanager
        def download(_service: outbound.Service, url: str) -> Iterator[outbound.Download]:
            asked.append(url)
            yield outbound.Download(io.BytesIO(b"%PDF-"), 5, "arXiv PDF")

        with answers(saved("newest"), saved("newest-licence")) as asked, mock.patch.object(outbound, "download", download):
            registry.describe(arxiv.SOURCE, "2410.11112")
            del asked[:]
            with registry.take_pdf(arxiv.SOURCE, "2410.11112v5", "2410.11112v5.pdf") as (body, origin):
                self.assertEqual((body.read(9), origin), (b"%PDF-", registry.SavedFrom(
                    "arxiv", "2410.11112v5", "5", "arXiv.org non-exclusive license to distribute")))
            self.assertEqual(asked, ["https://export.arxiv.org/api/query?id_list=2410.11112v5", "https://arxiv.org/pdf/2410.11112v5"])
            with self.assertRaises(NotOffered), registry.take_pdf(arxiv.SOURCE, "2410.11112v5", "2410.11112v4.pdf"):
                self.fail("opened")

    def test_the_limit_is_the_one_of_the_terms(self) -> None:
        self.assertEqual((arxiv.LIMIT.at_once, arxiv.LIMIT.seconds_between), (1, 3))


class RecordTests(unittest.TestCase):
    def test_xml_with_a_dtd_or_without_an_end_is_refused(self) -> None:
        self.assertEqual(xml_root(b'<a xmlns="urn:x" b="1"><c>d &amp; e</c></a>').findtext("{urn:x}c"), "d & e")
        for bad in (b'<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>', b'<!DOCTYPE a SYSTEM "http://evil.example/a.dtd"><a/>',
                    b"<a>&x;</a>", b"<a>", b"<a>" * 60 + b"</a>" * 60, b"", b"\xff\xfe"):
            with self.subTest(bad=bad[:40]), self.assertRaises(ValueError):
                xml_root(bad)

    def test_a_licence_is_read_from_its_address(self) -> None:
        for address, name in (("http://creativecommons.org/licenses/by-nc/4.0/", "CC BY-NC 4.0"),
                              ("https://creativecommons.org/publicdomain/zero/1.0/", "public"),
                              ("https://evil.example/licenses/by/4.0/", ""), ("", "")):
            self.assertEqual(creative_commons(address), name)


if __name__ == "__main__":
    unittest.main()
