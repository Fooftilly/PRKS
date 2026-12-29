"""Where each member stopped in a PDF (#730): the route, who reads it, and which place wins."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from backend.domain.works import reading_places
from backend.domain.identity.library_scope import library_query
from tests.pg.facade_context import provision_actor
from tests.pg.server_api_fixtures import ServerApiTestCase

_DAY_MS = 24 * 60 * 60 * 1000


class ReadingPlaceTests(ServerApiTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.work = self.create_pdf_work("Book", "", "book.pdf", data=b"%PDF-1.4\nbook", status="Planned")["id"]
        self.asset = self.ok(self.get(f"/api/works/{self.work}"))["primary_asset_id"]

    def me(self) -> str:
        return self.ok(self.get("/api/session"))["user"]["id"]

    def put(self, page: Any, age_ms: Any = 0, asset: Optional[str] = None, reader: Any = None):
        return self.send("PUT", f"/api/assets/{asset or self.asset}/reading-place",
                         {"user_id": reader or self.me(), "page": page, "age_ms": age_ms})

    def place(self) -> Optional[dict[str, Any]]:
        return self.ok(self.get(f"/api/works/{self.work}"))["reading_place"]

    def test_the_work_answers_the_place_that_was_saved_last(self) -> None:
        self.assertIsNone(self.place())
        first = self.ok(self.put(12))
        self.assertEqual((first["page"], self.place()), (12, first))
        again = self.ok(self.put(3))
        self.assertEqual((again["page"], self.place()), (3, again))
        self.assertGreater(again["read_at"], first["read_at"])

    def test_a_place_from_an_offline_device_wins_only_when_it_is_newer(self) -> None:
        hour = 60 * 60 * 1000
        kept = self.ok(self.put(40, hour))
        read = datetime.fromisoformat(kept["read_at"])
        self.assertAlmostEqual((datetime.now(timezone.utc) - read) / timedelta(hours=1), 1, delta=0.05)
        self.assertEqual(self.ok(self.put(7, 2 * hour)), kept)
        self.assertEqual(self.place(), kept)
        self.assertEqual(self.ok(self.put(41, hour // 2))["page"], 41)

    def test_each_member_has_a_place_of_their_own_also_a_reader(self) -> None:
        mine = self.ok(self.put(12))
        owner = self.cookies
        self.user("Reader", library=self.lib, role="reader")
        self.cookies = self.session_cookie("Reader")
        self.assertIsNone(self.place())
        theirs = self.ok(self.put(2))
        self.assertEqual(self.place(), theirs)
        self.refused(self.send("PATCH", f"/api/works/{self.work}", {"title": "Changed"}), 403)
        self.cookies = owner
        self.assertEqual(self.place(), mine)

    def test_a_page_of_another_account_is_refused(self) -> None:
        owner, kept = self.me(), self.ok(self.put(12))
        self.user("Reader", library=self.lib, role="reader")
        cookies, self.cookies = self.cookies, self.session_cookie("Reader")
        # The tab of the owner still sends after somebody else signed in.
        self.refused(self.put(30, reader=owner), 409)
        self.assertIsNone(self.place())
        self.cookies = cookies
        self.assertEqual(self.place(), kept)
        for reader in (1, ["x"], "nobody"):
            self.refused(self.put(30, reader=reader), 409)

    def test_another_library_neither_reads_nor_moves_a_place(self) -> None:
        kept = self.ok(self.put(12))
        foreign = provision_actor(self.db).context
        self.assertIsNone(library_query(self.db, foreign, lambda scope: reading_places.place_of(scope, self.asset)))
        with self.assertRaises(reading_places.NoSuchPdf):
            reading_places.save(self.db, foreign, self.asset, foreign.user_id, 3, 0)
        self.assertEqual(self.place(), kept)

    def test_what_is_no_page_of_a_pdf_is_refused(self) -> None:
        for page, age_ms in ((0, 0), (-1, 0), (1.5, 0), ("3", 0), (True, 0), (None, 0), (reading_places.PAGE_MAX + 1, 0),
                             (1, -1), (1, None), (1, 0.5), (1, reading_places.AGE_MAX_MS + 1)):
            with self.subTest(page=page, age_ms=age_ms):
                self.refused(self.put(page, age_ms), 400)
        self.refused(self.put(1, asset="AS-" + "0" * 32), 404)
        self.assertIsNone(self.place())
        self.ok(self.put(reading_places.PAGE_MAX, reading_places.AGE_MAX_MS))

    def test_a_place_goes_with_its_file(self) -> None:
        self.ok(self.put(12))
        self.ok(self.send("DELETE", f"/api/works/{self.work}"))
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.reading_places"), [{"n": 0}])
        self.refused(self.put(12), 404)
