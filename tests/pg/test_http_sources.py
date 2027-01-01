"""An outside source over HTTP and in PostgreSQL (``docs/sources.md``), with two invented sources.

No code of PRKS knows them, so what passes here is true for every adapter.
"""

from __future__ import annotations

import os
from typing import Any, Optional
from unittest import mock

from backend.api import processing as processing_api
from backend.domain.sources import registry
from backend.runtime import outbound
from tests.pg.http_fixtures import Response
from tests.pg.test_work_first_file import FirstFileTestCase, pages
from tests.source_fixtures import invented, registered

DESCRIBE = "/api/sources/describe"
MOTH = {"source": "lantern", "id": "moth/1", "file": "whole.pdf"}
ABC = {"source": "vault", "id": "abc.12", "version": "", "rights": "public"}


class SourceTestCase(FirstFileTestCase):
    def describe(self, source: str, identifier: str) -> Response:
        return self.send("POST", DESCRIBE, {"source": source, "id": identifier})

    def take(self, key: str, body: Any = None, cookies: Optional[dict[str, str]] = None) -> Response:
        return self.call("POST", processing_api.FROM_SOURCE, body=body or MOTH, cookies=cookies or self.cookies,
                         epoch=self.library_epoch(), headers=[("Idempotency-Key", key)])

    def items(self) -> list[Any]:
        return self.ok(self.get(processing_api.COLLECTION))["items"]

    def import_item(self, item: dict[str, Any], **chosen: Any) -> Response:
        return self.send("POST", f"/api/processing-items/{item['id']}/import", chosen)

    def saved_from(self, work_id: str) -> Any:
        found = self.detail(work_id)["saved_from"]
        if found is not None:
            self.assertRegex(found.pop("date"), r"^\d{4}-\d\d-\d\d ")
        return found


class DescribeTests(SourceTestCase):
    def test_an_item_is_described_and_nothing_is_saved(self) -> None:
        with invented(), self.assertLogs("prks.server", "INFO") as logs:
            found = self.ok(self.describe("lantern", "moth"))
            by_hand = self.ok(self.describe("vault", "abc.12"))
        self.assertEqual({name: found[name] for name in ("source", "id", "url", "medium", "rights", "version", "saving", "playable")},
                         {"source": "lantern", "id": "moth", "url": "https://lantern.example/b/moth", "medium": "book",
                          "rights": "public", "version": "v2", "saving": "automatic", "playable": True})
        self.assertEqual((found["pdfs"], found["parts"]), (
            [{"name": "whole.pdf", "title": "", "size": 9}],
            [{"id": "moth/1", "name": "1", "title": "Volume one", "seconds": None}]))
        self.assertEqual((by_hand["saving"], by_hand["why_not"], by_hand["pdfs"], by_hand["playable"]),
                         ("by_hand", "not_by_program", [], False))
        self.assertEqual((self.items(), self.sql("SELECT count(*) AS n FROM prks.works")[0]["n"]), ([], 0))
        for private in ("moth", "abc.12", "Lamps"):
            self.assertNotIn(private, "\n".join(logs.output))

    def test_refusals(self) -> None:
        with invented() as asked:
            for source, identifier in (("nobody", "moth"), ("lantern", "../x"), ("lantern", "")):
                with self.subTest(source=source, identifier=identifier[:9]):
                    res = self.describe(source, identifier)
                    self.assertEqual((res.status, res.body["code"]), (400, "SOURCE_ITEM_INVALID"), res.raw)
            self.assertEqual(asked, [])
        with invented(answer=OSError("down")):
            res = self.describe("lantern", "moth")
            self.assertEqual((res.status, res.body["code"]), (502, "SOURCE_UNAVAILABLE"))
        with invented(answer=outbound.Paused("Lantern Library", 39.2)):
            res = self.describe("lantern", "moth")
            self.assertEqual((res.status, res.body["code"], res.header("Retry-After")), (503, "SOURCE_BUSY", ["40"]))
        with invented(), mock.patch.object(registry, "describe", return_value=None):
            res = self.describe("lantern", "moth")
            self.assertEqual((res.status, res.body["code"]), (404, "SOURCE_ITEM_NOT_FOUND"))

    def test_a_reader_asks_and_downloads_nothing(self) -> None:
        self.user("Reader", library=self.lib, role="reader")
        reader = self.session_cookie("Reader")
        with invented() as asked:
            self.assertEqual(self.call("POST", DESCRIBE, body={"source": "lantern", "id": "moth"}, cookies=reader,
                                       epoch=self.library_epoch()).status, 403)
            self.assertEqual(self.take("k", cookies=reader).status, 403)
        self.assertEqual(asked, [])


class TakeTests(SourceTestCase):
    def test_a_pdf_is_taken_once_for_a_key(self) -> None:
        with invented(pages(1)) as asked:
            first = self.ok(self.take("k1"), 201)
            again = self.ok(self.take("k1"))
        self.assertEqual((first["item"]["original_filename"], first["item"]["status"]), ("whole.pdf", "ready"))
        self.assertEqual((again["item"]["id"], again["created"]), (first["item"]["id"], False))
        self.assertEqual(asked, ["https://api.lantern.example/moth.json", "https://files.lantern.example/moth/whole.pdf"])

    def test_a_download_that_breaks_leaves_nothing_and_the_same_key_repeats_it(self) -> None:
        data = pages(1)

        def broken(read: Any) -> Any:
            body = outbound.Download(mock.Mock(read=read), len(data), "test")
            return mock.patch.object(outbound, "download", return_value=mock.MagicMock(__enter__=lambda _self: body))

        ends = mock.Mock(side_effect=[data[:5], data[5:20], b""])
        stalls = mock.Mock(side_effect=[data[:5], TimeoutError()])
        with invented():
            for read in (ends, stalls):
                with self.subTest(read=read), broken(read):
                    self.refused(self.take("k2"), 502, "SOURCE_UNAVAILABLE")
                self.assertEqual((self.items(), self.names()), ([], set()))
        for failure, status, code in ((OSError("down"), 502, "SOURCE_UNAVAILABLE"),
                                      (outbound.Paused("Lantern Library", 7), 503, "SOURCE_BUSY")):
            with invented(answer=failure):
                res = self.take("k2")
                self.refused(res, status, code)
                self.assertEqual(res.header("Retry-After"), ["7"] if status == 503 else [])
        with invented(data):
            self.ok(self.take("k2"), 201)

    def test_refusals(self) -> None:
        with invented(b"<html>Sign in"):
            self.refused(self.take("k3"), 415, "PROCESSING_NOT_A_PDF")
        with invented(pages(1)), mock.patch.dict(os.environ, {"PRKS_MAX_PDF_BYTES": "99"}):
            self.refused(self.take("k3"), 413, "PROCESSING_UPLOAD_TOO_LARGE")
        with invented(pages(1)):
            self.refused(self.take("k3", {**MOTH, "file": "other.pdf"}), 409, "SOURCE_FILE_NOT_OFFERED")
            self.refused(self.take("k3", {"source": "vault", "id": "abc.12", "file": "a.pdf"}), 409, "SOURCE_FILE_NOT_OFFERED")
        with invented() as asked:
            for body in ({**MOTH, "source": "nobody"}, {**MOTH, "id": "../x"}, {**MOTH, "file": ""}, {"source": "lantern", "id": "x"},
                         {**MOTH, "url": "https://evil.example"}):
                with self.subTest(body=body):
                    self.refused(self.take("k3", body), 400, "VALIDATION_ERROR")
            self.assertEqual(self.take("bad key").status, 400)
            self.assertEqual(asked, [])
        self.assertEqual(self.items(), [])


class SaveTests(SourceTestCase):
    def setUp(self) -> None:
        super().setUp()
        known = registered()
        known.start()
        self.addCleanup(known.stop)

    def taken(self, key: str, data: Optional[bytes] = None) -> dict[str, Any]:
        with invented(data or pages(1)):
            return self.ok(self.take(key), 201)["item"]

    def test_a_new_work_remembers_where_its_pdf_came_from(self) -> None:
        work_id = self.ok(self.import_item(self.taken("k1")), 201)["work_id"]
        self.assertEqual(self.saved_from(work_id), {
            "source": "lantern", "id": "moth", "url": "https://lantern.example/b/moth", "version": "v2", "rights": "public"})
        self.assertIsNone(self.saved_from(self.ok(self.import_item(self.upload(pages(2))), 201)["work_id"]))

    def test_the_saved_copy_takes_the_place_of_the_player_and_the_work_stays(self) -> None:
        address = "https://lantern.example/b/moth"
        with invented():
            work_id = self.work(doc_type="book", publisher="Coast Press", source_url=address, source_kind="video")
            note = self.send("PATCH", f"/api/works/{work_id}", {"private_notes": "My note"})
            self.assertEqual(note.status, 200, note.raw)
            before = self.detail(work_id)
            self.assertEqual((before["source_kind"], before["provider"], before["saved_from"]), ("video", "lantern", None))
        # Another item is not the one that plays here.
        with invented(pages(3)):
            other = self.ok(self.take("k0", {**MOTH, "id": "wasp"}), 201)["item"]
        self.refused(self.import_item(other, work_id=work_id), 409, "WORK_HAS_FILE")
        data = pages(2)
        item = self.taken("k1", data)
        for _attempt in range(2):
            self.assertEqual(self.ok(self.import_item(item, work_id=work_id))["work_id"], work_id)
        with invented(data):
            repeated = self.ok(self.take("k1"))["item"]
        self.assertEqual((repeated["id"], repeated["status"], repeated["revision"]), (item["id"], "imported", item["revision"] + 1))
        after = self.detail(work_id)
        self.assertEqual((self.shown(work_id), after["source_url"], after["private_notes"], after["publisher"]),
                         (data, address, "My note", "Coast Press"))
        self.assertEqual(self.saved_from(work_id)["id"], "moth")
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.works")[0]["n"], 1)

    def test_a_pdf_that_a_person_downloaded_says_where_it_came_from(self) -> None:
        work_id, item = self.work(), self.upload(pages(1))
        with invented():
            for wrong in ({**ABC, "source": "lantern", "id": "moth"}, {**ABC, "id": "../x"}, {**ABC, "source": "nobody"}):
                self.refused(self.import_item(item, work_id=work_id, saved_from=wrong), 400, "VALIDATION_ERROR")
            self.ok(self.import_item(item, work_id=work_id, saved_from={**ABC, "rights": "Public\ndomain"}))
        self.assertEqual(self.saved_from(work_id), {"source": "vault", "id": "abc.12", "url": "https://vault.example/id/abc.12",
                                                    "version": "", "rights": "Public domain"})

    def test_a_recording_is_not_the_pdf_of_a_source(self) -> None:
        item = self.ok(self.raw_upload(b"ID3\x04" + bytes(64), filename="talk.mp3", content_type="audio/mpeg"), 201)["item"]
        for chosen in ({"work_id": self.work()}, {}):
            with invented():
                self.refused(self.import_item(item, saved_from=ABC, **chosen), 409, "PROCESSING_NOT_A_PDF")
        self.ok(self.import_item(item), 201)

    def test_a_person_cannot_rename_the_source_of_a_downloaded_pdf(self) -> None:
        item = self.taken("k1")
        with invented():
            work_id = self.ok(self.import_item(item, saved_from=ABC), 201)["work_id"]
        self.assertEqual(self.saved_from(work_id)["source"], "lantern")

    def test_another_pdf_comes_from_nowhere_and_a_repaired_one_from_the_same_place(self) -> None:
        whole = pages(12)
        work_id = self.ok(self.import_item(self.taken("k1", whole[:int(len(whole) * 0.66)])), 201)["work_id"]
        self.ok(self.send("POST", f"/api/works/{work_id}/pdf/repair", {"file_path": self.detail(work_id)["file_path"]}))
        self.assertEqual(self.saved_from(work_id)["source"], "lantern")
        self.assertEqual(self.send("POST", f"/api/works/{work_id}/pdf", pages(2)).status, 200)
        self.assertIsNone(self.saved_from(work_id))

    def test_the_same_file_is_reported_as_a_duplicate(self) -> None:
        data = pages(1)
        work_id = self.ok(self.import_item(self.taken("k1", data)), 201)["work_id"]
        with invented(data):
            found = self.ok(self.take("k2"), 201)["duplicates"]
        self.assertEqual([one["id"] for one in found["works"]], [work_id])


if __name__ == "__main__":
    import unittest

    unittest.main()
