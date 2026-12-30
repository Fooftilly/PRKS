"""What each member did last (#2389): the route, who reads it, what is kept, and what a restore leaves."""

from __future__ import annotations

from typing import Any

import psycopg

from backend.domain.activity import recent
from tests.pg.facade_context import provision_actor
from tests.pg.server_api_fixtures import ServerApiTestCase

_HOUR = 60 * 60 * 1000


def _search(q: str = "tides", **other: str) -> dict[str, str]:
    return {"mode": "all", "q": q, "tag": "", "author": "", "publisher": "", "copy_kind": "", "copy_place": "", **other}


def _nothing(user_id: str) -> dict[str, Any]:
    return {"user_id": user_id, "records": [], "searches": [], "keep_searches": True}


def _own(answer: dict[str, Any]) -> dict[str, Any]:
    """The answer without the time of its last change."""
    return {name: value for name, value in answer.items() if name != "changed_at"}


class RecentActivityTests(ServerApiTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.work = self.create_pdf_work("Book", "", "book.pdf", data=b"%PDF-1.4\nbook", status="Planned")["id"]

    def me(self) -> str:
        return self.ok(self.get("/api/session"))["user"]["id"]

    def put(self, **change: Any) -> Any:
        return self.send("PUT", "/api/activity", {"user_id": self.me(), **change})

    def opened(self, *entries: tuple[str, str, int]) -> list[tuple[str, str]]:
        answer = self.ok(self.put(opened=[{"type": type_, "id": record, "age_ms": age} for type_, record, age in entries]))
        return [(row["type"], row["id"]) for row in answer["records"]]

    def searched(self, *entries: tuple[str, int, int]) -> list[tuple[str, int]]:
        answer = self.ok(self.put(searched=[{"search": _search(q), "results": n, "age_ms": age} for q, n, age in entries]))
        return [(row["search"]["q"], row["results"]) for row in answer["searches"]]

    def project(self, title: str) -> str:
        return self.ok(self.send("POST", "/api/projects", {"title": title}), 201)["id"]

    def test_the_records_opened_last_come_first_with_their_name_and_page(self) -> None:
        project = self.project("Tides and time")
        self.assertEqual(self.opened(("work", self.work, _HOUR), ("project", project, 2 * _HOUR)),
                         [("work", self.work), ("project", project)])
        asset = self.ok(self.get(f"/api/works/{self.work}"))["primary_asset_id"]
        self.ok(self.send("PUT", f"/api/assets/{asset}/reading-place", {"user_id": self.me(), "page": 12, "age_ms": 0}))
        self.assertEqual(self.opened(("project", project, 0)), [("project", project), ("work", self.work)])
        # An older time from an offline device does not move a record back.
        self.assertEqual(self.opened(("project", project, 5 * _HOUR))[0], ("project", project))
        rows = self.ok(self.get("/api/activity"))["records"]
        self.assertEqual([(row["title"], row["page"]) for row in rows], [("Tides and time", None), ("Book", 12)])

    def test_a_record_that_is_gone_is_left_out(self) -> None:
        self.assertEqual(self.opened(("work", self.work, 0), ("work", "W-" + "0" * 32, 0)), [("work", self.work)])
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.recent_records"), [{"n": 1}])
        self.ok(self.send("DELETE", f"/api/works/{self.work}"))
        self.assertEqual(self.ok(self.get("/api/activity"))["records"], [])

    def test_a_repeated_search_is_one_entry_with_its_newest_count(self) -> None:
        self.assertEqual(self.searched(("gap", 4, _HOUR), ("tides", 1, 2 * _HOUR)), [("gap", 4), ("tides", 1)])
        self.assertEqual(self.searched(("tides", 3, 0)), [("tides", 3), ("gap", 4)])
        self.assertEqual(self.searched(("tides", 9, _HOUR)), [("tides", 3), ("gap", 4)])

    def test_the_same_words_among_the_paper_copies_are_another_search(self) -> None:
        paper = _search("", mode="advanced", author="Ada", copy_kind="paper")
        wanted = [paper, {**paper, "copy_place": "Home"}, {**paper, "copy_kind": ""}]
        answer = self.ok(self.put(searched=[
            {"search": one, "results": 1, "age_ms": age} for age, one in enumerate(wanted)]))
        self.assertEqual([row["search"] for row in answer["searches"]], wanted)

    def test_clear_takes_the_searches_from_before_it(self) -> None:
        self.searched(("old", 1, 2 * _HOUR), ("new", 1, 0))
        # The clear was made offline an hour ago.
        self.assertEqual([row["search"]["q"] for row in self.ok(self.put(cleared_age_ms=_HOUR))["searches"]], ["new"])
        self.assertEqual(self.ok(self.put(cleared_age_ms=0))["searches"], [])

    def test_a_search_from_before_a_clear_never_comes_back(self) -> None:
        self.ok(self.put(cleared_age_ms=_HOUR))
        # Another device was offline since before the clear.
        self.assertEqual(self.searched(("old", 1, 2 * _HOUR), ("new", 1, 0)), [("new", 1)])
        self.ok(self.put(cleared_age_ms=3 * _HOUR))
        self.assertEqual(self.searched(("old", 1, 2 * _HOUR)), [("new", 1)])

    def test_a_search_from_before_the_switch_went_off_never_comes_back(self) -> None:
        self.ok(self.put(keep_searches=False))
        self.ok(self.put(keep_searches=True))
        self.assertEqual(self.searched(("old", 1, _HOUR)), [])

    def test_a_search_from_while_the_switch_was_off_never_comes_back(self) -> None:
        self.ok(self.put(keep_searches=False))
        self.assertEqual(self.opened(("work", self.work, 0)), [("work", self.work)])
        self.sql("UPDATE prks.recent_activity SET searches_cleared_at = now() - interval '3 hours' RETURNING user_id")
        # A device went offline while the switch was on. Another one turned it on again an hour ago, offline too.
        self.ok(self.put(keep_searches=True, keep_age_ms=_HOUR))
        self.assertEqual(
            self.searched(("while off", 1, 2 * _HOUR), ("after", 1, _HOUR // 2)), [("after", 1)])
        # The switch is on already: a second choice takes nothing away.
        self.assertEqual(len(self.ok(self.put(keep_searches=True))["searches"]), 1)

    def test_the_switch_off_and_on_in_one_change_deletes_the_searches(self) -> None:
        self.searched(("old", 1, _HOUR))
        answer = self.ok(self.put(cleared_age_ms=0, keep_searches=True))
        self.assertEqual((answer["searches"], answer["keep_searches"]), ([], True))

    def test_each_change_has_a_later_time(self) -> None:
        before = self.ok(self.get("/api/activity"))["changed_at"]
        for change in ({"cleared_age_ms": 0}, {}, {"keep_searches": True}):
            after = self.ok(self.put(**change))["changed_at"]
            self.assertGreater(after, before)
            self.assertEqual(self.ok(self.get("/api/activity"))["changed_at"], after)
            before = after

    def test_a_member_who_keeps_no_searches_loses_the_old_ones_too(self) -> None:
        self.searched(("old", 1, 0))
        off = self.ok(self.put(keep_searches=False))
        self.assertEqual((off["searches"], off["keep_searches"]), ([], False))
        self.assertEqual(self.searched(("other", 1, 0)), [])
        self.assertEqual(self.opened(("work", self.work, 0)), [("work", self.work)])
        self.assertTrue(self.ok(self.put(keep_searches=True))["keep_searches"])
        self.assertEqual(self.searched(("other", 1, 0)), [("other", 1)])

    def test_two_changes_of_one_member_at_the_same_time_both_succeed(self) -> None:
        user = self.me()
        with psycopg.connect(self.harness.fixture_conninfo(self.name)) as other:
            # What the check of another request holds until its transaction ends.
            other.execute("SELECT 1 FROM prks.library_memberships WHERE user_id = %s FOR SHARE", (user,))
            self.assertEqual(self.opened(("work", self.work, 0)), [("work", self.work)])

    def test_each_member_has_their_own_also_a_reader(self) -> None:
        self.opened(("work", self.work, 0))
        self.searched(("private", 1, 0))
        owner, mine, cookies = self.me(), self.ok(self.get("/api/activity")), self.cookies
        self.user("Reader", library=self.lib, role="reader")
        self.cookies = self.session_cookie("Reader")
        self.assertEqual(_own(self.ok(self.get("/api/activity"))), _nothing(self.me()))
        self.assertEqual(self.opened(("work", self.work, 0)), [("work", self.work)])
        self.ok(self.put(cleared_age_ms=0, keep_searches=False))
        # The tab of the owner still sends after somebody else signed in.
        self.refused(self.send("PUT", "/api/activity", {"user_id": owner, "cleared_age_ms": 0}), 409)
        self.cookies = cookies
        self.assertEqual(self.ok(self.get("/api/activity")), mine)

    def test_another_library_neither_reads_nor_changes_it(self) -> None:
        self.opened(("work", self.work, 0))
        self.searched(("private", 1, 0))
        mine = self.ok(self.get("/api/activity"))
        foreign = provision_actor(self.db).context
        assert foreign.user_id is not None
        nothing = _nothing(foreign.user_id)
        self.assertEqual(_own(recent.listed(self.db, foreign)), nothing)
        theirs = recent.update(self.db, foreign, {
            "user_id": foreign.user_id, "cleared_age_ms": 0, "opened": [{"type": "work", "id": self.work, "age_ms": 0}]})
        self.assertEqual(_own(theirs), nothing)
        self.assertEqual(self.ok(self.get("/api/activity")), mine)

    def test_only_the_newest_are_kept(self) -> None:
        for start in range(0, 14, 7):
            self.searched(*((f"q{n}", 0, (100 - n) * _HOUR) for n in range(start, start + 7)))
        self.assertEqual([q for q, _ in self.searched()], [f"q{n}" for n in range(13, 13 - recent.SEARCHES_KEPT, -1)])

    def test_what_cannot_be_kept_is_refused(self) -> None:
        good = {"type": "work", "id": self.work, "age_ms": 0}
        for change in ({"opened": [{**good, "type": "tag"}]}, {"opened": [{**good, "id": ""}]}, {"opened": [{**good, "id": 3}]},
                       {"opened": [{**good, "id": "a\x00"}]}, {"opened": [{**good, "age_ms": -1}]}, {"opened": "all"},
                       {"opened": [good] * (recent.RECORDS_KEPT + 1)}, {"opened": ["x"]},
                       {"searched": [{"search": _search(""), "results": 0, "age_ms": 0}]},
                       {"searched": [{"search": _search("q" * 501), "results": 0, "age_ms": 0}]},
                       {"searched": [{"search": _search(), "results": -1, "age_ms": 0}]}, {"searched": [{}]},
                       {"cleared_age_ms": "0"}, {"cleared_age_ms": recent.AGE_MAX_MS + 1}, {"keep_age_ms": recent.AGE_MAX_MS + 1}, {"keep_searches": "no"}):
            with self.subTest(change=change):
                self.refused(self.put(**change), 400)
        self.assertEqual(_own(self.ok(self.get("/api/activity"))), _nothing(self.me()))
