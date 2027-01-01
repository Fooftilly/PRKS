"""Own sound files (#2370): from the upload to the player's bytes, the measures and the marks."""

from __future__ import annotations

import hashlib
from typing import Any, Optional

from backend.domain.entity_ids import generate
from backend.domain.identity import sessions
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import library_command
from backend.domain.identity.request_context import RequestContext
from backend.domain.maintenance.overview import library_overview
from backend.domain.request_outcomes import first_time
from backend.domain.works import recordings
from tests import works_fixtures
from tests.narrowing import require
from tests.pg.facade_context import provision_actor
from tests.pg.server_api_fixtures import ServerApiTestCase

SOUND = b"ID3\x04" + bytes(range(256)) * 8


class RecordingTests(ServerApiTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.work = self.create_pdf_work("Talk", "", "talk one.mp3", data=SOUND, content_type="audio/mpeg")["id"]
        self.asset = self.shown()["primary_asset_id"]

    def shown(self) -> dict[str, Any]:
        return self.ok(self.get(f"/api/works/{self.work}"))

    def recording(self) -> dict[str, Any]:
        return self.shown()["recording"]

    def measure(self, duration_ms: Any, bars: Any = None, asset: Optional[str] = None):
        return self.send("PUT", f"/api/assets/{asset or self.asset}/recording", {"duration_ms": duration_ms, "bars": bars})

    def mark(self, at_ms: Any, name: Any = "", revision: Any = None, mark: Optional[str] = None, asset: Optional[str] = None):
        return self.send("PUT", f"/api/assets/{asset or self.asset}/marks/{mark or generate('MK')}",
                         {"at_ms": at_ms, "name": name, "revision": revision})

    def marked(self, at_ms: Any, name: Any = "", revision: Any = None, mark: Optional[str] = None) -> dict[str, Any]:
        mark = mark or generate("MK")
        kept = self.now_of(mark, self.ok(self.mark(at_ms, name, revision, mark)))
        assert kept is not None
        return kept

    @staticmethod
    def now_of(mark: str, recording: dict[str, Any]) -> Optional[dict[str, Any]]:
        return next((one for one in recording["marks"] if one["id"] == mark), None)

    def delete(self, mark: str, revision: Any, asset: Optional[str] = None):
        return self.call("DELETE", f"/api/assets/{asset or self.asset}/marks/{mark}?revision={revision}",
                         cookies=self.cookies, epoch=self.library_epoch())


class StoredSoundTests(RecordingTests):
    def test_a_sound_is_a_source_of_its_own_kind_and_never_a_pdf(self) -> None:
        shown = self.shown()
        self.assertEqual((shown["source_kind"], shown["file_path"], shown["file_size_bytes"]), ("audio", "", len(SOUND)))
        self.assertEqual(shown["recording"], {
            "url": f"/api/assets/{self.asset}/content?v={hashlib.sha256(SOUND).hexdigest()[:16]}", "format": "mp3",
            "content_type": "audio/mpeg", "byte_size": len(SOUND), "left_out": False, "duration_ms": None, "bars": None, "cover": None, "marks": [], "transcripts": [], "changed": 0})
        (row,) = self.ok(self.get("/api/works"))
        self.assertEqual((row["source_kind"], row["file_path"]), ("audio", ""))
        self.refused(self.get(f"/api/works/{self.work}/pdf-original"), 404)
        self.refused(self.get(f"/api/works/{self.work}/page-labels"), 404)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM derived.asset_text")[0]["n"], 0)
        (stored,) = self.sql("SELECT kind, media_format, storage_locator FROM prks.assets")
        self.assertEqual((stored["kind"], stored["media_format"]), ("media_file", "mp3"))
        self.assertRegex(stored["storage_locator"], r"talkone\.mp3$")

    def test_the_player_gets_any_part_of_the_file_under_its_type(self) -> None:
        url = self.recording()["url"]
        whole = self.get(url)
        self.assertEqual((whole.status, whole.raw, whole.header("Content-Type")), (200, SOUND, ["audio/mpeg"]))
        self.assertEqual(whole.header("X-Content-Type-Options"), ["nosniff"])
        part = self.get(url, headers=[("Range", "bytes=1000-1009")])
        self.assertEqual((part.status, part.raw), (206, SOUND[1000:1010]))
        self.assertEqual(part.header("Content-Range"), [f"bytes 1000-1009/{len(SOUND)}"])

    def test_the_server_reads_the_format_from_the_bytes(self) -> None:
        for data, content_type, code in (
                (SOUND, "audio/flac", "PROCESSING_NOT_THE_SOUND"), (b"%PDF-1.4\n" + b"0" * 40, "audio/mpeg", "PROCESSING_NOT_THE_SOUND"),
                (SOUND, "application/pdf", "PROCESSING_NOT_A_PDF"), (SOUND, "audio/x-ms-wma", "unsupported_media_type")):
            with self.subTest(content_type=content_type):
                self.assertEqual(self.upload_pdf(data, "a.mp3", content_type, status=415)["code"], code)

    def test_the_queue_plays_a_sound_and_shows_no_page_of_it(self) -> None:
        item = self.upload_pdf(SOUND, "two.mp3", "audio/mpeg")
        self.run_jobs()
        self.assertEqual((item["media_format"], item["pdf"], item["draft"]["doc_type"]), ("mp3", None, "audio"))
        path = f"/api/processing-items/{item['id']}"
        heard = self.get(path + "/sound", headers=[("Range", "bytes=0-2")])
        self.assertEqual((heard.status, heard.raw, heard.header("Content-Type")), (206, b"ID3", ["audio/mpeg"]))
        self.refused(self.get(path + "/pdf"), 404)
        self.refused(self.get(path + "/thumbnail"), 404)
        paper = self.upload_pdf(b"%PDF-1.4\npaper", "p.pdf")
        self.refused(self.get(f"/api/processing-items/{paper['id']}/sound"), 404)

    def test_the_search_limit_for_a_type_knows_a_recording(self) -> None:
        self.create_pdf_work("Paper", "", data=b"%PDF-1.4\npaper")
        self.assertEqual([row["title"] for row in self.ok(self.get("/api/search?q=!type%20recording"))], ["Talk"])

    def test_the_place_of_a_recording_is_kept_like_a_page(self) -> None:
        me = self.ok(self.get("/api/session"))["user"]["id"]
        kept = self.ok(self.send("PUT", f"/api/assets/{self.asset}/reading-place", {"user_id": me, "page": 754, "age_ms": 0}))
        self.assertEqual((kept["page"], self.shown()["reading_place"]), (754, kept))


class MeasureTests(RecordingTests):
    def test_the_length_and_the_shape_that_a_browser_measured_are_kept(self) -> None:
        self.ok(self.measure(3_012_000, [0, 12, 255]))
        self.assertEqual((self.recording()["duration_ms"], self.recording()["bars"]), (3_012_000, [0, 12, 255]))
        self.ok(self.measure(3_012_500))
        self.assertEqual((self.recording()["duration_ms"], self.recording()["bars"]), (3_012_500, [0, 12, 255]))

    def test_the_same_measure_again_changes_nothing(self) -> None:
        self.ok(self.measure(3_012_000, [0, 12, 255]))
        before = self.shown()
        for bars in ([0, 12, 255], None):
            self.assertEqual(self.ok(self.measure(3_012_000, bars))["changed"], before["recording"]["changed"])
        self.assertEqual(self.shown(), before)
        self.ok(self.measure(3_012_000, [1]))
        self.assertEqual(self.recording()["bars"], [1])

    def test_a_measure_that_cannot_be_is_refused(self) -> None:
        for duration, bars in ((0, None), (-1, None), (1.5, None), ("9", None), (True, None), (None, None), (2**31, None),
                               (9, []), (9, [256]), (9, [-1]), (9, [1.5]), (9, "abc"), (9, [0] * (recordings.BARS_MAX + 1))):
            with self.subTest(duration=duration, bars=str(bars)[:20]):
                self.refused(self.measure(duration, bars), 400)
        paper = self.create_pdf_work("Paper", "", data=b"%PDF-1.4\npaper")["id"]
        asset = self.ok(self.get(f"/api/works/{paper}"))["primary_asset_id"]
        self.refused(self.measure(9, None, asset), 404)
        self.assertIsNone(self.recording()["duration_ms"])


class MarkTests(RecordingTests):
    def test_marks_are_made_named_moved_and_deleted(self) -> None:
        late = self.marked(90_000, "  The question ")
        early = self.marked(1_500)
        self.assertEqual((late["name"], late["revision"]), ("The question", 1))
        self.assertEqual(self.recording()["marks"], [early, late])
        moved = self.marked(500, "The first question", 1, late["id"])
        self.assertEqual(moved, {"id": late["id"], "at_ms": 500, "name": "The first question", "revision": 2})
        self.assertEqual(self.recording()["marks"], [moved, early])
        self.ok(self.delete(early["id"], 1))
        self.ok(self.delete(early["id"], 1))
        self.assertEqual(self.recording()["marks"], [moved])

    def test_a_request_that_is_sent_again_changes_nothing(self) -> None:
        mark = generate("MK")
        first = self.marked(5, "One", None, mark)
        self.assertEqual(self.marked(5, "One", None, mark), first)
        second = self.marked(6, "One", 1, mark)
        self.assertEqual(self.marked(6, "One", 1, mark), second)

    def test_an_edit_never_replaces_the_one_of_another_page(self) -> None:
        mark = self.marked(5, "One")
        now = self.marked(5, "Two", 1, mark["id"])
        for late in (self.mark(5, "Three", 1, mark["id"]), self.mark(5, "Three", None, mark["id"]), self.delete(mark["id"], 1)):
            self.assertEqual((late.status, late.body["code"], self.now_of(mark["id"], late.body["recording"])), (409, "MARK_CHANGED", now))
        self.ok(self.delete(mark["id"], 2))
        gone = self.mark(5, "Three", 2, mark["id"])
        self.assertEqual((gone.status, gone.body["recording"]["marks"]), (409, []))

    def test_a_late_request_never_makes_a_deleted_mark_again(self) -> None:
        mark = self.marked(5, "One")
        self.ok(self.delete(mark["id"], 1))
        late = self.mark(5, "One", None, mark["id"])
        self.assertEqual((late.status, late.body["code"], late.body["recording"]["marks"]), (409, "MARK_CHANGED", []))
        self.assertEqual(self.recording()["marks"], [])

    def test_a_refused_mark_does_not_use_up_its_id(self) -> None:
        self.sql("INSERT INTO prks.time_marks (library_id, id, asset_id, at_ms, name) SELECT library_id,"
                 " 'MK-' || upper(md5(n::text)), id, n, '' FROM prks.assets, generate_series(1, %s) AS n", (recordings.MARKS_MAX,))
        mark = generate("MK")
        self.refused(self.mark(5, "One", None, mark), 409)
        self.sql("DELETE FROM prks.time_marks WHERE at_ms = 1")
        self.ok(self.mark(5, "One", None, mark))

    def test_every_change_has_a_later_time_and_a_repeat_has_the_same(self) -> None:
        times = [self.recording()["changed"]]
        self.assertEqual(times, [0])
        mark = generate("MK")
        for change in (lambda: self.mark(5, "One", None, mark), lambda: self.measure(9), lambda: self.mark(5, "Two", 1, mark),
                       lambda: self.delete(mark, 2)):
            answer, shown = self.ok(change()), self.recording()
            self.assertEqual(answer, {name: shown[name] for name in ("changed", "duration_ms", "cover", "marks", "transcripts")})
            times.append(answer["changed"])
        self.assertEqual(times, sorted(set(times)))
        self.assertEqual(self.ok(self.delete(mark, 2))["changed"], times[-1])

    def test_a_mark_that_cannot_be_is_refused(self) -> None:
        for at_ms, name, mark in ((-1, "", None), (1.5, "", None), (2**31, "", None), (True, "", None), (None, "", None),
                                  (1, "a\nb", None), (1, "x" * 201, None), (1, None, None), (1, "", "MK-1"), (1, "", generate("PS"))):
            with self.subTest(at_ms=at_ms, name=str(name)[:8], mark=mark):
                self.refused(self.mark(at_ms, name, None, mark), 400)
        self.refused(self.mark(1, "", 0), 400)
        self.refused(self.delete(generate("MK"), "x"), 400)
        self.sql("INSERT INTO prks.time_marks (library_id, id, asset_id, at_ms, name) SELECT library_id,"
                 " 'MK-' || upper(md5(n::text)), id, n, '' FROM prks.assets, generate_series(1, %s) AS n", (recordings.MARKS_MAX,))
        full = self.mark(1)
        self.assertEqual((full.status, full.body["code"]), (409, "TOO_MANY_MARKS"))

    def test_a_reader_hears_and_sees_all_and_changes_nothing(self) -> None:
        mark = self.marked(5, "One")
        self.user("Reader", library=self.lib, role="reader")
        self.cookies = self.session_cookie("Reader")
        self.assertEqual(self.recording()["marks"], [mark])
        self.assertEqual(self.get(self.recording()["url"]).status, 200)
        for refused in (self.mark(9), self.mark(9, "", 1, mark["id"]), self.delete(mark["id"], 1), self.measure(9)):
            self.refused(refused, 403)
        self.assertEqual(self.recording()["marks"], [mark])

    def test_another_library_neither_reads_nor_changes_a_recording(self) -> None:
        mark = self.marked(5, "One")
        other = provision_actor(self.db, name="Other").context
        for run in (lambda: recordings.measure(self.db, other, self.asset, 9, None),
                    lambda: recordings.put_mark(self.db, other, self.asset, mark["id"], 9, "", 1),
                    lambda: recordings.put_mark(self.db, other, self.asset, generate("MK"), 9, "", None),
                    lambda: recordings.delete_mark(self.db, other, self.asset, mark["id"], 1)):
            with self.assertRaises(recordings.NoSuchRecording):
                run()
        self.assertEqual((self.recording()["marks"], self.recording()["duration_ms"]), ([mark], None))
        self.ok(self.measure(9, [7]))

        def read(ctx: RequestContext) -> Any:
            core = {"source_kind": "audio", "media_format": "mp3", "primary_asset_id": self.asset, "content_sha256": "0" * 64, "byte_size": 1}
            found = library_command(self.db, ctx, Capability.EDIT_LIBRARY, lambda scope: recordings.of_work(scope, core))
            return [require(found)[name] for name in ("bars", "duration_ms", "marks", "changed")]

        self.assertEqual(read(other), [None, None, [], 0])
        session = require(sessions.resolve_session(self.db, self.cookies["prks_session"]))
        self.assertEqual(read(RequestContext.for_session(session, epoch=self.library_epoch()))[:3], [[7], 9, [mark]])

    def test_the_backup_overview_counts_only_the_recordings_of_its_library(self) -> None:
        self.ok(self.measure(9))
        other = provision_actor(self.db, name="Other").context
        works_fixtures.add_work(self.db, other, self.storage, "Theirs",
                                source_kind="video", source_url="https://www.youtube.com/watch?v=dQw4w9WgXcQ")
        self.sql("INSERT INTO prks.recordings (library_id, asset_id, changed_at) "
                 "SELECT library_id, id, '2099-02-01' FROM prks.assets WHERE library_id = %s", (other.library_id,))
        session = require(sessions.resolve_session(self.db, self.cookies["prks_session"]))
        own = RequestContext.for_session(session, epoch=self.library_epoch())
        self.assertFalse(str(library_overview(self.db, own)["library"]["changed_at"]).startswith("2099"))
        self.sql("UPDATE prks.recordings SET changed_at = '2099-01-01' WHERE asset_id = %s", (self.asset,))
        self.assertTrue(library_overview(self.db, own)["library"]["changed_at"].startswith("2099-01-01"))

    def test_a_library_remembers_only_the_ids_that_it_used(self) -> None:
        mark = self.marked(5, "One")["id"]
        other = provision_actor(self.db, name="Other").context

        def first(ctx: RequestContext) -> bool:
            return library_command(self.db, ctx, Capability.EDIT_LIBRARY, lambda scope: first_time(scope, ctx, mark))

        self.assertEqual([first(other), first(other)], [True, False])

    def test_the_marks_follow_the_file_into_a_merged_work(self) -> None:
        mark = self.marked(5, "One")
        target = self.ok(self.send("POST", "/api/works", {"title": "Talk"}))["id"]
        plan = self.ok(self.send("POST", f"/api/works/{self.work}/merge-preview", {"target_work_id": target}))
        self.ok(self.send("POST", f"/api/works/{self.work}/merge", {
            "target_work_id": target, "plan_token": plan["plan_token"],
            "choices": {name: "source" for name in plan["choices"]}}))
        self.assertEqual(self.sql("SELECT a.work_id, m.id FROM prks.time_marks m JOIN prks.assets a ON a.id = m.asset_id"),
                         [{"work_id": target, "id": mark["id"]}])

    def test_the_marks_go_with_the_file(self) -> None:
        self.marked(5, "One")
        self.ok(self.measure(9))
        self.ok(self.call("DELETE", f"/api/works/{self.work}", cookies=self.cookies, epoch=self.library_epoch()))
        self.assertEqual(self.sql("SELECT (SELECT count(*) FROM prks.time_marks) + (SELECT count(*) FROM prks.recordings) AS n"),
                         [{"n": 0}])
