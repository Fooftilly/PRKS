"""``POST /api/works/lookup`` (#1597) ``/video-details`` (#2366) and ``/archive-item`` (#2368) over HTTP.

The route sends one request per call, saves nothing, and is admitted like an
edit. No test reaches the service: :func:`backend.domain.works.lookup.fetch`
is replaced.
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from unittest import mock

from backend.domain.works import lookup
from backend.media import person_image
from backend.runtime import outbound
from tests.pg.server_api_fixtures import ServerApiTestCase
from tests.test_internet_archive import TALKS

_FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "metadata_lookup"


class LookupRouteTests(ServerApiTestCase):
    def test_a_doi_is_looked_up_once_and_nothing_is_saved(self) -> None:
        body = (_FIXTURES / "crossref_journal_article.json").read_bytes()
        with mock.patch.object(lookup, "fetch", return_value=body) as fetch:
            answer = self.ok(self.send("POST", "/api/works/lookup", {"kind": "doi", "value": "10.1038/nphys1170"}))
        fetch.assert_called_once_with("https://api.crossref.org/works/10.1038%2Fnphys1170")
        self.assertEqual(answer["service"], {"name": "Crossref", "host": "api.crossref.org"})
        self.assertEqual(answer["fields"]["title"], "Measured measurement")
        self.assertEqual(int(self.sql("SELECT count(*) AS n FROM prks.works")[0]["n"]), 0)

    def test_refusals(self) -> None:
        def down(url: str) -> Optional[bytes]:
            raise OSError("no route")

        for body, fetch, status, code in (
                ({"kind": "doi", "value": "not a doi"}, None, 400, "LOOKUP_INVALID"),
                ({"kind": "isbn"}, None, 400, "invalid_request"),
                ({"kind": "isbn", "value": "9780140328721"}, lambda url: b"{}", 404, "LOOKUP_NOT_FOUND"),
                ({"kind": "doi", "value": "10.1/x"}, down, 502, "LOOKUP_UNAVAILABLE")):
            with self.subTest(code=code), mock.patch.object(lookup, "fetch", side_effect=fetch) as sent:
                self.assertEqual(self.refused(self.send("POST", "/api/works/lookup", body), status)["code"], code)
                self.assertEqual(sent.call_count, 0 if fetch is None else 1)

    def test_the_log_names_only_a_known_kind(self) -> None:
        with self.assertLogs("prks.server", "INFO") as logs:
            self.refused(self.send("POST", "/api/works/lookup", {"kind": "jane.doe@example.org", "value": "x"}), 400)
            self.refused(self.send("POST", "/api/works/lookup", {"kind": "isbn", "value": "x"}), 400)
        lines = [line.split("works_lookup ", 1)[1] for line in logs.output if "works_lookup" in line]
        self.assertEqual(lines, ["kind=other outcome=LOOKUP_INVALID", "kind=isbn outcome=LOOKUP_INVALID"])
        self.assertNotIn("jane.doe", "\n".join(logs.output))

    def test_a_reader_sends_no_lookup(self) -> None:
        self.user("Reader", library=self.lib, role="reader")
        with mock.patch.object(lookup, "fetch") as fetch:
            res = self.call("POST", "/api/works/lookup", body={"kind": "doi", "value": "10.1/x"},
                            cookies=self.session_cookie("Reader"), epoch=self.library_epoch())
        self.assertEqual(res.status, 403, res.raw)
        fetch.assert_not_called()


class VideoDetailsRouteTests(ServerApiTestCase):
    def test_a_video_is_described_with_a_small_picture_and_nothing_is_saved(self) -> None:
        said = {"title": "Clocks", "author_name": "Ada", "duration": 61, "thumbnail_url": "https://i.example/1.jpg"}
        picture = SimpleNamespace(body=b"abc", subtype="webp")
        with mock.patch.object(outbound, "fetch", return_value=json.dumps(said).encode()) as fetch, \
                mock.patch.object(person_image, "fetch_and_prepare", return_value=picture) as image, \
                self.assertLogs("prks.server", "INFO") as logs:
            answer = self.ok(self.send("POST", "/api/works/video-details", {"url": "https://vimeo.com/12/abcdef"}))
        self.assertEqual(answer, {"title": "Clocks", "author": "Ada", "seconds": 61,
                                  "picture_url": "https://i.example/1.jpg", "picture": "data:image/webp;base64,YWJj"})
        fetch.assert_called_once()
        image.assert_called_once_with("https://i.example/1.jpg", 320)
        self.assertEqual(int(self.sql("SELECT count(*) AS n FROM prks.works")[0]["n"]), 0)
        self.assertNotIn("abcdef", "\n".join(logs.output))

    def test_refusals(self) -> None:
        with mock.patch.object(outbound, "fetch", side_effect=OSError("down")) as fetch:
            for body, status, code in (({"url": "https://example.org/film"}, 400, "VIDEO_URL_INVALID"),
                                       ({"url": 5}, 400, "invalid_request"), ({}, 400, "invalid_request"),
                                       ({"url": "https://vimeo.com/12"}, 502, "VIDEO_DETAILS_UNAVAILABLE")):
                with self.subTest(body=body):
                    self.assertEqual(self.refused(self.send("POST", "/api/works/video-details", body), status)["code"], code)
            fetch.assert_called_once()

    def test_a_reader_asks_no_site(self) -> None:
        self.user("Reader", library=self.lib, role="reader")
        with mock.patch.object(outbound, "fetch") as fetch:
            res = self.call("POST", "/api/works/video-details", body={"url": "https://vimeo.com/12"},
                            cookies=self.session_cookie("Reader"), epoch=self.library_epoch())
        self.assertEqual(res.status, 403, res.raw)
        fetch.assert_not_called()


class ArchiveItemRouteTests(ServerApiTestCase):
    PATH = "/api/works/archive-item"

    def test_an_item_is_described_and_nothing_is_saved(self) -> None:
        picture = SimpleNamespace(body=b"abc", subtype="webp")
        with mock.patch.object(outbound, "fetch", return_value=json.dumps(TALKS).encode()) as fetch, \
                mock.patch.object(person_image, "fetch_and_prepare", return_value=picture) as image, \
                self.assertLogs("prks.server", "INFO") as logs:
            answer = self.ok(self.send("POST", self.PATH, {"url": "https://archive.org/details/talks/a1.mp3?x=1"}))
        self.assertEqual((answer["identifier"], answer["url"], answer["medium"], answer["rights"], answer["pdfs"]),
                         ("talks", "https://archive.org/details/talks", "audio", "CC BY-NC 4.0", []))
        self.assertEqual(answer["recordings"][1], {"url": "https://archive.org/details/talks/b%202.shn", "name": "b 2.shn",
                                                   "title": "Second", "seconds": 4334})
        self.assertEqual((answer["picture_url"], answer["picture"]),
                         ("https://archive.org/services/img/talks", "data:image/webp;base64,YWJj"))
        fetch.assert_called_once()
        image.assert_called_once_with("https://archive.org/services/img/talks", 320)
        self.assertEqual(int(self.sql("SELECT count(*) AS n FROM prks.works")[0]["n"]), 0)
        self.assertNotIn("talks", "\n".join(logs.output))

    def test_refusals(self) -> None:
        for url, answer, status, code in (("https://vimeo.com/12", b"{}", 400, "ARCHIVE_URL_INVALID"),
                                          ("https://archive.org/details/gone", b"{}", 404, "ARCHIVE_ITEM_NOT_FOUND"),
                                          ("https://archive.org/details/gone", b"<html>", 502, "ARCHIVE_UNAVAILABLE")):
            with self.subTest(code=code), mock.patch.object(outbound, "fetch", return_value=answer):
                self.assertEqual(self.refused(self.send("POST", self.PATH, {"url": url}), status)["code"], code)

    def test_a_reader_asks_nothing(self) -> None:
        self.user("Reader", library=self.lib, role="reader")
        with mock.patch.object(outbound, "fetch") as fetch:
            res = self.call("POST", self.PATH, body={"url": "https://archive.org/details/talks"},
                            cookies=self.session_cookie("Reader"), epoch=self.library_epoch())
        self.assertEqual(res.status, 403, res.raw)
        fetch.assert_not_called()
