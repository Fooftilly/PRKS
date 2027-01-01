"""Items of the Internet Archive (#2368), read from recorded shapes. No test reaches the archive."""

from __future__ import annotations

import io
import json
import unittest
from contextlib import contextmanager
from typing import Any, Iterator, Optional
from unittest import mock

from backend.domain.sources import internet_archive, registry
from backend.domain.sources.interface import Item, NotOffered, Pdf, Unavailable
from backend.domain.works import video_details
from backend.runtime import outbound


def _file(name: str, format: str, **more: Any) -> dict[str, Any]:
    return {"name": name, "format": format, "source": "original", "size": "1000", **more}


BOOK = {
    "metadata": {
        "identifier": "harbour", "mediatype": "texts", "title": "Harbour books", "imagecount": "214", "date": "c1892",
        "creator": ["Einstein, Albert, 1879-1955", "Minkowski, H. (Hermann), 1864-1909"], "publisher": "London, UK: Griffith & Farran",
        "possible-copyright-status": "NOT_IN_COPYRIGHT", "isbn": ["9780195117899"]},
    "files": [
        _file("harbour_bw.pdf", "Grayscale PDF", source="derivative"), _file("harbour.pdf", "Text PDF", size="50331648"),
        _file("harbour_encrypted.pdf", "ACS Encrypted PDF"), _file("secret.pdf", "Text PDF", private="true"),
        _file("harbour_djvu.txt", "DjVuTXT")],
}
LENT = {"metadata": {**BOOK["metadata"], "access-restricted-item": "true"}, "files": BOOK["files"]}  # type: ignore[dict-item]
TALKS = {
    "metadata": {"identifier": "talks", "mediatype": "audio", "title": "Talks", "date": "2006-11-02", "creator": "Sun Tzu",
                 "licenseurl": "http://creativecommons.org/licenses/by-nc/4.0/"},
    "files": [
        _file("b 2.shn", "Shorten", title="Second", private="true"),
        _file("b 2.mp3", "VBR MP3", source="derivative", original="b 2.shn", length="1:12:14"),
        _file("a1.mp3", "128Kbps MP3", title="First", length="08:26"),
        _file("a1_64kb.mp3", "64Kbps MP3", source="derivative", original="a1.mp3", length="507.1"),
        _file("copy.mp3", "VBR MP3", title="Without a copy")],
}


@contextmanager
def answers(answer: object) -> Iterator[list[str]]:
    asked: list[str] = []

    def fetch(service: outbound.Service, url: str) -> Optional[bytes]:
        asked.append(url)
        if isinstance(answer, Exception):
            raise answer
        return answer if isinstance(answer, bytes) else json.dumps(answer).encode()

    with mock.patch.object(outbound, "fetch", fetch):
        yield asked


def item(answer: object, identifier: str = "harbour") -> Item:
    with answers(answer):
        found = registry.describe(internet_archive.SOURCE, identifier)
    assert found is not None
    return found


class ItemTests(unittest.TestCase):
    def test_a_book_has_its_record_its_rights_and_the_pdf_anyone_may_take(self) -> None:
        book = item(BOOK)
        self.assertEqual((book.medium, book.rights, book.pages, book.saving, book.parts), ("book", "public", 214, "automatic", ()))
        self.assertEqual(book.fields, {
            "title": "Harbour books", "doc_type": "book", "author_text": "Einstein, Albert; Minkowski, H.",
            "publisher": "Griffith & Farran", "location": "London, UK", "year": "1892", "isbn": "9780195117899"})
        self.assertEqual(book.pdfs, (Pdf("harbour.pdf", size=50331648),))

    def test_only_copies_of_the_same_scan_are_left_out(self) -> None:
        copy = {"source": "derivative"}
        found = item({**BOOK, "files": [
            _file("letters.pdf", "Image Container PDF"), _file("letters_text.pdf", "Additional Text PDF", **copy),
            _file("essay.pdf", "Text PDF"), _file("essay_bw.pdf", "Grayscale PDF", **copy), _file("map_bw.pdf", "Image Container PDF"),
            _file("index.pdf", "Image Container PDF"), _file("index_text.pdf", "Text PDF", **copy)]})
        self.assertEqual([pdf.name for pdf in found.pdfs],
                         ["letters_text.pdf", "essay.pdf", "map_bw.pdf", "index_text.pdf"])

    def test_a_book_the_archive_lends_has_no_pdf(self) -> None:
        for closed in (LENT, {**BOOK, "nodownload": True}):
            self.assertEqual((item(closed).pdfs, item(closed).saving), ((), "none"))
        self.assertEqual([item(one).why_not for one in (LENT, {**BOOK, "nodownload": True}, {**BOOK, "files": []}, BOOK)],
                         ["lent", "closed", "no_pdf", ""])

    def test_recordings_are_named_by_their_upload_and_counted_once(self) -> None:
        talks = item(TALKS, "talks")
        self.assertEqual((talks.medium, talks.rights, talks.fields["published_date"], talks.fields["doc_type"]),
                         ("audio", "CC BY-NC 4.0", "2006-11-02", "online"))
        self.assertEqual([(one.name, one.title, one.seconds) for one in talks.parts],
                         [("a1.mp3", "First", 507), ("b 2.shn", "Second", 4334)])
        self.assertEqual(talks.parts[1].id, "talks/b%202.shn")

    def test_every_recording_and_pdf_of_a_long_item_is_offered(self) -> None:
        names = [f"{number:03}.mp3" for number in range(1, 302)]
        long = item({"metadata": TALKS["metadata"], "files": [
            _file(name, kind) for one in names for name, kind in ((one, "VBR MP3"), (one + ".pdf", "Text PDF"))]}, "talks")
        self.assertEqual([one.name for one in long.parts], names)
        self.assertEqual(len(long.pdfs), len(names))

    def test_an_item_without_a_record_is_none_and_a_broken_answer_is_no_answer(self) -> None:
        for missing in ({}, {**BOOK, "is_dark": True}):
            with answers(missing):
                self.assertIsNone(registry.describe(internet_archive.SOURCE, "harbour"))
        for broken in (b"<html>", b"[]", OSError("down")):
            with self.subTest(broken=broken), answers(broken), self.assertRaises(Unavailable):
                registry.describe(internet_archive.SOURCE, "harbour")

    def test_odd_records_break_nothing(self) -> None:
        odd = item({"metadata": {"mediatype": ["texts"], "title": {"a": 1}, "creator": [None, 5], "date": "1890/92", "rights": "<b>Ask</b> us",
                                 "imagecount": "-3", "licenseurl": "https://evil.example/licenses/by/4.0/"},
                    "files": [None, {"name": 5}, {"name": "a\x00.pdf"}, _file("no-size.pdf", "Text PDF", size="many")]})
        self.assertEqual((odd.fields, odd.rights, odd.pages, odd.pdfs),
                         ({"doc_type": "book", "author_text": "5", "year": "1890"}, "Ask us", None, ()))

    def test_a_recording_played_as_a_video_is_described_by_its_own_name(self) -> None:
        with answers(TALKS) as asked:
            one = video_details.video_details("https://archive.org/details/talks/b%202.shn")
            whole = video_details.video_details("https://archive.org/details/talks")
        assert one is not None and whole is not None
        self.assertEqual((one.title, one.author, one.seconds, one.picture_url),
                         ("Second", "Sun Tzu", 4334, "https://archive.org/services/img/talks"))
        self.assertEqual((whole.title, whole.seconds), ("Talks", None))
        self.assertEqual(set(asked), {"https://archive.org/metadata/talks"})


class OpenPdfTests(unittest.TestCase):
    def test_only_an_offered_pdf_is_downloaded(self) -> None:
        with mock.patch.object(outbound, "download") as download:
            for answer, name in ((BOOK, "harbour_encrypted.pdf"), (BOOK, "secret.pdf"), (BOOK, "../other/x.pdf"),
                                 (LENT, "harbour.pdf"), ({}, "harbour.pdf")):
                with self.subTest(name=name), answers(answer), self.assertRaises(NotOffered):
                    with registry.take_pdf(internet_archive.SOURCE, "harbour", name):
                        self.fail("opened")
            download.assert_not_called()

    def test_the_file_is_asked_for_by_its_encoded_name(self) -> None:
        @contextmanager
        def download(service: outbound.Service, url: str) -> Iterator[outbound.Download]:
            self.assertEqual((url, service.redirect_to), ("https://archive.org/download/harbour/a/b%20%3F.pdf", ".archive.org"))
            yield outbound.Download(io.BytesIO(b"%PDF-"), 5, service.name)

        with answers({**BOOK, "files": [_file("a/b ?.pdf", "Text PDF")]}), mock.patch.object(outbound, "download", download), \
                registry.take_pdf(internet_archive.SOURCE, "harbour", "a/b ?.pdf") as (body, origin):
            self.assertEqual((body.read(9), body.length, origin), (b"%PDF-", 5, registry.SavedFrom("archive", "harbour", "", "public")))

    def test_a_refused_connection_is_no_answer(self) -> None:
        with answers(BOOK), mock.patch.object(outbound, "download", side_effect=OSError("down")), \
                self.assertRaises(Unavailable):
            with registry.take_pdf(internet_archive.SOURCE, "harbour", "harbour.pdf"):
                self.fail("opened")


if __name__ == "__main__":
    unittest.main()
