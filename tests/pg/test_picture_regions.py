"""What is marked and typed on the pages of a source of pictures (#2371): regions, transcriptions and their search."""

from __future__ import annotations

import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any, Optional
from unittest import mock

from backend.domain.entity_ids import generate
from backend.domain.identity import sessions
from backend.domain.identity.library_scope import Capability, LibraryScope, library_command
from backend.domain.identity.request_context import RequestContext
from backend.domain.maintenance.overview import library_overview
from backend.domain.search import rebuild
from backend.domain.search import text as search_text
from backend.domain.works import metadata, picture_regions, reading_places
from tests.narrowing import require
from tests.pg.facade_context import provision_actor
from tests.pg.test_pictures import BLUE, GREEN, RED, PicturesTestCase

BOX = [0.1, 0.2, 0.5, 0.4]
YELLOW, TEAL = "#ffcd45", "#5eead4"


class RegionsTestCase(PicturesTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.work = self.add(RED, GREEN, BLUE)
        self.first, self.second, self.third = (page["asset_id"] for page in self.pages(self.work))

    def put(self, asset: str, region: str, revision: Optional[int] = None, **over: Any):
        return self.send("PUT", f"/api/assets/{asset}/regions/{region}", {
            "shape": "rect", "points": BOX, "color": YELLOW, "comment": "", "revision": revision, **over})

    def mark(self, asset: str, **over: Any) -> dict[str, Any]:
        region = generate("RG")
        self.ok(self.put(asset, region, **over))
        return next(one for one in self.regions(asset) if one["id"] == region)

    def regions(self, asset: str) -> list[dict[str, Any]]:
        return next(page["regions"] for page in self.pages(self.work) if page["asset_id"] == asset)

    def delete(self, asset: str, region: str, revision: Any):
        return self.call("DELETE", f"/api/assets/{asset}/regions/{region}?revision={revision}",
                         cookies=self.cookies, epoch=self.library_epoch())

    def write(self, asset: str, text: Any, revision: Any = 0):
        return self.send("PUT", f"/api/assets/{asset}/transcription", {"text": text, "revision": revision})

    def texts(self, *pages: str) -> list[tuple[str, str, int]]:
        asked = ",".join(pages or [page["asset_id"] for page in self.pages(self.work)])
        rows = self.ok(self.get(f"/api/works/{self.work}/transcriptions?pages={asked}"))["transcriptions"]
        return [(row["asset_id"], row["text"], row["revision"]) for row in rows]

    def found(self, query: str) -> list[Any]:
        rows = self.ok(self.get(f"/api/search?q={query}&any=1"))
        return [(row["id"], [match["field"] for match in row["matches"]]) for row in rows]

    def put_pages(self, *assets: str) -> None:
        shown = [{"asset_id": page["asset_id"], "turn": page["turn"]} for page in self.pages(self.work)]
        self.ok(self.arrange(self.work, shown, [{"asset_id": asset, "turn": 0} for asset in assets]))


class RegionTests(RegionsTestCase):
    def test_a_write_answers_only_the_regions_of_its_own_page(self) -> None:
        other, own = self.mark(self.first), self.mark(self.second)
        changed = [page["changed"] for page in self.pages(self.work)]
        answers = [
            self.ok(self.put(self.second, own["id"], 1, comment="Changed")), self.ok(self.write(self.second, "Dear")),
            self.refused(self.put(self.second, own["id"], 1), 409), self.refused(self.write(self.second, "Late"), 409),
            self.ok(self.delete(self.second, own["id"], 2))]
        for answer, count in zip(answers, (1, 1, 1, 1, 0), strict=True):
            self.assertEqual([None if page["regions"] is None else len(page["regions"]) for page in answer["pages"]], [None, count, None])
            self.assertEqual([page["changed"] for page in answer["pages"]][::2], changed[::2])
        self.assertEqual(self.regions(self.first), [other])

    def test_a_page_stays_when_somebody_worked_on_it_meanwhile(self) -> None:
        kept = [{"asset_id": self.first, "turn": 0}, {"asset_id": self.third, "turn": 0}]
        for work in (lambda: self.mark(self.second), lambda: self.ok(self.write(self.second, "Twenty ships"))):
            shown = self.pages(self.work)
            work()
            now = self.pages(self.work)
            late = self.refused(self.arrange(self.work, shown, kept), 409)
            self.assertEqual((late["code"], late["pages"]), ("PAGES_CHANGED", now))
        # Work on a page that stays is no reason, and a client that names no change is refused.
        self.refused(self.send("PUT", f"/api/works/{self.work}/pages", {"base": [
            {"asset_id": page["asset_id"], "turn": 0} for page in now], "pages": kept}), 400)
        self.mark(self.first)
        deleted = self.ok(self.arrange(self.work, now, kept))["pages"]
        self.assertEqual([len(page["regions"]) for page in deleted], [1, 0])
        self.assertEqual(self.ok(self.arrange(self.work, now, kept))["pages"], deleted)

    def test_a_region_is_marked_changed_and_deleted(self) -> None:
        one = self.mark(self.second, comment="  A cross\nin the margin  ")
        self.assertEqual(one, {"id": one["id"], "number": 1, "shape": "rect", "points": BOX, "color": YELLOW,
                               "name": "", "comment": "A cross\nin the margin", "revision": 1, "links": [], "same": [], "same_total": 0})
        free = self.mark(self.second, shape="free", points=[0, 0, 1, 0, 0.1234567, 1], color=TEAL)
        self.assertEqual((free["number"], free["points"]), (2, [0, 0, 1, 0, 0.12346, 1]))
        before = max(page["changed"] for page in self.pages(self.work))
        pages = self.ok(self.put(self.second, one["id"], 1, comment="Changed"))["pages"]
        self.assertGreater(max(page["changed"] for page in pages), before)
        self.assertEqual([page["regions"] and len(page["regions"]) for page in pages], [None, 2, None])
        self.assertEqual([(r["number"], r["comment"], r["revision"]) for r in pages[1]["regions"]], [(1, "Changed", 2), (2, "", 1)])
        self.ok(self.delete(self.second, one["id"], 2))
        self.ok(self.delete(self.second, one["id"], 2))
        self.assertEqual([r["number"] for r in self.regions(self.second)], [2])
        self.assertEqual(self.mark(self.second)["number"], 3)
        self.assertEqual(self.mark(self.first)["number"], 1)

    def test_a_repeated_request_changes_nothing_and_a_stale_one_is_refused(self) -> None:
        one = self.mark(self.first, comment="Mine")
        self.ok(self.put(self.first, one["id"], None, comment="Mine"))
        self.ok(self.put(self.first, one["id"], 1, comment="Theirs"))
        self.ok(self.put(self.first, one["id"], 1, comment="Theirs"))
        self.assertEqual(self.regions(self.first)[0]["revision"], 2)
        for late in (self.put(self.first, one["id"], 1, comment="Mine again"), self.put(self.first, one["id"], None),
                     self.delete(self.first, one["id"], 1)):
            self.assertEqual((late.status, late.body["code"]), (409, "REGION_CHANGED"))
            self.assertEqual(late.body["pages"][0]["regions"][0]["comment"], "Theirs")
        elsewhere = self.put(self.second, one["id"], None)
        self.assertEqual((elsewhere.status, elsewhere.body["code"], elsewhere.body["pages"][1]["regions"]), (409, "REGION_CHANGED", []))

    def test_a_late_request_never_makes_a_deleted_region_again(self) -> None:
        one = self.mark(self.first)
        self.ok(self.delete(self.first, one["id"], 1))
        late = self.put(self.first, one["id"])
        self.assertEqual((late.status, late.body["code"], late.body["pages"][0]["regions"]), (409, "REGION_CHANGED", []))

    def test_a_region_that_cannot_be_is_refused(self) -> None:
        for over in ({"shape": "circle"}, {"points": [0.1, 0.1, 0.1, 0.4]}, {"points": [0.5, 0.2, 0.1, 0.4]}, {"points": [0, 0, 1, 1.1]},
                     {"points": [0, 0, 1]}, {"points": [0, 0, 1, float("nan")]}, {"points": [0, 0, 1, 10**400]}, {"points": [0, 0, 1, True]}, {"points": "0011"},
                     {"shape": "free", "points": [0, 0, 1, 1]}, {"shape": "free", "points": [0, 0, 1, 1, 0]},
                     {"shape": "free", "points": [0.5] * 1002}, {"color": "#123456"}, {"color": None}, {"comment": None},
                     {"comment": "a" * 5001}, {"comment": "a\x00"}, {"revision": 0}, {"revision": True}, {"revision": "1"}):
            with self.subTest(over=over):
                self.refused(self.send("PUT", f"/api/assets/{self.first}/regions/{generate('RG')}", {
                    "shape": "rect", "points": BOX, "color": YELLOW, "comment": "", "revision": None, **over}), 400)
        self.refused(self.put(self.first, "RG-1"), 400)
        self.refused(self.delete(self.first, generate("RG"), "x"), 400)
        self.refused(self.put(self.work, generate("RG")), 404)
        self.assertEqual(self.regions(self.first), [])

    def test_a_picture_has_a_limited_number_of_regions(self) -> None:
        one = self.mark(self.first)
        with mock.patch.object(picture_regions, "REGIONS_MAX", 1):
            full = self.put(self.first, generate("RG"))
            self.assertEqual((full.status, full.body["code"]), (409, "TOO_MANY_REGIONS"))
            self.ok(self.put(self.first, one["id"], 1, comment="Still changes"))
            self.mark(self.second)

    def test_regions_and_texts_follow_their_picture(self) -> None:
        self.mark(self.second, comment="Here")
        self.ok(self.write(self.second, "Dear Milena"))
        self.put_pages(self.second, self.first)
        pages = self.pages(self.work)
        self.assertEqual([(len(page["regions"]), page["transcription_revision"]) for page in pages], [(1, 1), (0, 0)])
        self.put_pages(self.first)
        self.assertEqual(self.sql("SELECT (SELECT count(*) FROM prks.picture_regions) AS r, (SELECT count(*) FROM prks.picture_texts) AS t"),
                         [{"r": 0, "t": 0}])

    def test_a_reader_reads_and_another_library_does_not(self) -> None:
        one = self.mark(self.first)
        self.ok(self.write(self.first, "Dear Milena"))
        other = provision_actor(self.db, name="Other").context
        draft = {"shape": "rect", "points": BOX, "color": TEAL, "comment": "", "revision": 1}
        for run in (lambda: picture_regions.put_region(self.db, other, self.first, one["id"], draft),
                    lambda: picture_regions.delete_region(self.db, other, self.first, one["id"], 1),
                    lambda: picture_regions.write_text(self.db, other, self.first, "Theirs", 1),
                    lambda: picture_regions.texts(self.db, other, self.work, [self.first])):
            with self.assertRaises(picture_regions.NoSuchPictures):
                run()
        self.assertEqual(self.regions(self.first), [one])
        # An id of this Library makes no region in the other one.
        theirs = provision_actor(self.db, name="Third").context
        with self.assertRaises(picture_regions.NoSuchPictures):
            picture_regions.put_region(self.db, theirs, self.first, generate("RG"), {**draft, "revision": None})
        self.user("Reader", library=self.lib, role="reader")
        self.cookies = self.session_cookie("Reader")
        self.assertEqual((self.regions(self.first), self.texts()), ([one], [(self.first, "Dear Milena", 1)]))
        for refused in (self.put(self.first, generate("RG")), self.delete(self.first, one["id"], 1), self.write(self.first, "Mine", 1)):
            self.refused(refused, 403)


class TranscriptionTests(RegionsTestCase):
    def test_a_text_is_written_changed_and_emptied(self) -> None:
        pages = self.ok(self.write(self.second, "  Dear Milena,\r\nthe ships left.  "))["pages"]
        self.assertEqual([page["transcription_revision"] for page in pages], [0, 1, 0])
        self.assertEqual(self.texts(), [(self.second, "Dear Milena,\nthe ships left.", 1)])
        self.ok(self.write(self.second, "Dear Milena,\nthe ships left."))
        self.ok(self.write(self.second, "", 1))
        self.assertEqual(self.texts(), [(self.second, "", 2)])
        late = self.write(self.second, "Late", 1)
        self.assertEqual((late.status, late.body["code"], late.body["text"], late.body["revision"]),
                         (409, "TRANSCRIPTION_CHANGED", "", 2))
        self.ok(self.write(self.first, "Before"))
        self.assertEqual([row[0] for row in self.texts()], [self.first, self.second])

    def test_a_text_that_cannot_be_is_refused(self) -> None:
        for text, revision in ((None, 0), ("a\x00", 0), ("a" * 100_001, 0), ("a", None), ("a", -1), ("a", True)):
            with self.subTest(text=str(text)[:5], revision=revision):
                self.refused(self.write(self.first, text, revision), 400)
        self.refused(self.write(self.work, "a"), 404)
        self.refused(self.get(f"/api/works/W-0/transcriptions?pages={self.first}"), 404)

    def test_the_texts_of_the_asked_pages_come_in_a_bounded_answer(self) -> None:
        for asset, text in ((self.first, "a" * 60), (self.second, "b" * 60), (self.third, "c" * 60)):
            self.ok(self.write(asset, text))
        other = self.pages(self.add(RED))[0]["asset_id"]
        self.assertEqual([row[0] for row in self.texts(self.third, other, self.first)], [self.third, self.first])
        with mock.patch.object(picture_regions, "TEXTS_CHARS", 100):
            self.assertEqual([row[0] for row in self.texts(self.second, self.first, self.third)], [self.second, self.first])
        with mock.patch.object(picture_regions, "TEXTS_CHARS", 1):
            self.assertEqual([row[0] for row in self.texts(self.second, self.first)], [self.second])
        many = ",".join(generate("AS") for _ in range(101))
        for asked in ("", "?pages=", f"?pages={self.first},{self.first}", f"?pages={many}"):
            self.refused(self.get(f"/api/works/{self.work}/transcriptions{asked}"), 400)

    def test_the_search_finds_the_text_of_every_page_with_the_first_one(self) -> None:
        self.ok(self.write(self.third, "Twenty ships"))
        self.ok(self.write(self.second, "Đorđe had the list."))
        self.run_jobs()
        for query in ("twenty", "%22twenty%20ships%22", "djordje%20twenty"):
            with self.subTest(query=query):
                self.assertEqual(self.found(query), [(self.work, ["transcription"])])
        self.assertEqual(self.found("%22list%20twenty%22"), [])
        self.assertEqual(self.sql("SELECT asset_id FROM derived.asset_text"), [{"asset_id": self.first}])
        self.put_pages(self.third, self.first, self.second)
        self.run_jobs()
        self.assertEqual(self.sql("SELECT asset_id FROM derived.asset_text"), [{"asset_id": self.third}])
        self.assertEqual(self.found("list"), [(self.work, ["transcription"])])
        self.put_pages(self.first, self.second)
        self.run_jobs()
        self.assertEqual((self.found("twenty"), self.found("list")), ([], [(self.work, ["transcription"])]))
        self.ok(self.write(self.second, "", 1))
        self.run_jobs()
        self.assertEqual((self.found("list"), self.sql("SELECT count(*) AS n FROM derived.asset_text")), ([], [{"n": 0}]))

    def test_the_first_text_is_found_when_another_page_becomes_the_first_one_meanwhile(self) -> None:
        follow, lock_work = reading_places.follow, metadata.lock_work
        moving, writing = threading.Event(), threading.Event()

        def slow(*args: Any) -> None:
            follow(*args)
            moving.set()
            self.assertTrue(writing.wait(10))

        def lock(*args: Any) -> bool:
            if moving.is_set():
                writing.set()
            return lock_work(*args)

        with mock.patch.object(reading_places, "follow", slow), mock.patch.object(metadata, "lock_work", lock), \
                ThreadPoolExecutor(1) as pool:
            arranged = pool.submit(self.put_pages, self.second, self.first, self.third)
            self.assertTrue(moving.wait(10))
            self.ok(self.write(self.third, "Twenty ships"))
            arranged.result(10)
        self.run_jobs()
        self.assertEqual(self.found("twenty"), [(self.work, ["transcription"])])

    def test_a_job_that_waits_for_the_page_sees_that_it_became_the_first_one(self) -> None:
        self.ok(self.write(self.third, "Twenty ships"))
        self.run_jobs()
        session = require(sessions.resolve_session(self.db, self.cookies["prks_session"]))
        context = RequestContext.for_session(session, epoch=self.library_epoch())
        run = lambda work: library_command(self.db, context, Capability.EDIT_LIBRARY, work)

        def first(scope: LibraryScope) -> Future[Any]:
            scope.execute(search_text._LOCK_PICTURE, {"asset_id": self.second}).fetchone()
            job = pool.submit(run, lambda own: search_text._index_written(own, self.second, 100))
            waiting = "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
            end = time.monotonic() + 10
            while not self.sql(waiting):
                self.assertLess(time.monotonic(), end)
                time.sleep(0.01)
            scope.execute("UPDATE prks.manifestations SET primary_asset_id = %(asset_id)s WHERE library_id = %(library_id)s"
                          " AND primary_asset_id = %(before)s", {"asset_id": self.second, "before": self.first})
            return job

        with ThreadPoolExecutor(1) as pool:
            self.assertEqual(run(first).result(10), "indexed")

    def test_a_rebuild_reads_the_texts_again(self) -> None:
        self.ok(self.write(self.second, "Twenty ships"))
        self.run_jobs()
        for change, found in (("DELETE FROM derived.asset_text", True), ("UPDATE prks.picture_texts SET text = ''", False)):
            with self.subTest(change=change):
                self.sql(change)
                self.ok(self.send("POST", "/api/works/reindex-pdf-text", {}))
                self.run_jobs()
                self.assertEqual(self.found("twenty"), [(self.work, ["transcription"])] if found else [])

    def test_the_index_of_another_library_is_not_touched(self) -> None:
        self.ok(self.write(self.second, "Twenty ships"))
        self.run_jobs()
        other = provision_actor(self.db, name="Other").context
        run = lambda work: library_command(self.db, other, Capability.EDIT_LIBRARY, work)
        self.assertIsNone(run(lambda scope: search_text._index_written(scope, self.first, 10)))
        self.assertEqual(run(lambda scope: search_text.file_text_matches(scope, "twenty")), {})
        self.assertEqual(self.found("twenty"), [(self.work, ["transcription"])])
        self.sql("UPDATE derived.asset_text SET text = 'stale'")
        run(lambda scope: rebuild.enqueue(scope, ("text",)))
        self.run_jobs()
        self.assertEqual(self.sql("SELECT text FROM derived.asset_text"), [{"text": "stale"}])
        self.sql("UPDATE prks.picture_texts SET updated_at = '2100-01-01'")
        self.mark(self.first)
        self.sql("UPDATE prks.picture_regions SET updated_at = '2100-01-01'")
        self.assertNotIn("2100", str(library_overview(self.db, other)["library"]["changed_at"]))
