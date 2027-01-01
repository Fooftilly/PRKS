"""Pinned places (#2388): the route, who reads them, their order, and what a merge does."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any
from unittest import mock
from uuid import uuid4

from backend.domain.activity import pins
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import library_command
from tests.pg.facade_context import provision_actor
from tests.pg.server_api_fixtures import ServerApiTestCase


def _nothing(user_id: str) -> dict[str, Any]:
    return {"user_id": user_id, "pins": [], "changed_at": ""}


class PinTests(ServerApiTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.folder, self.other = self.folder_of("Ports"), self.folder_of("Archive")
        self.work = self.create_pdf_work("Book", "", "book.pdf", data=b"%PDF-1.4\nbook", status="Planned")["id"]

    def folder_of(self, title: str) -> str:
        return self.ok(self.send("POST", "/api/folders", {"title": title}))["id"]

    def me(self) -> str:
        return self.ok(self.get("/api/session"))["user"]["id"]

    def put(self, *changes: Any) -> Any:
        return self.send("PUT", "/api/pins", {"user_id": self.me(), "changes": [
            {"key": uuid4().hex, **change} if isinstance(change, dict) else change for change in changes]})

    def pin(self, kind: str, record: str, **more: Any) -> list[str]:
        answer = self.ok(self.put({"type": kind, "id": record, "pinned": True, **more}))
        return [row["id"] for row in answer["pins"]]

    def test_each_kind_is_pinned_with_the_name_it_has_now(self) -> None:
        records = {
            "folder": self.folder, "work": self.work,
            "project": self.ok(self.send("POST", "/api/projects", {"title": "Thesis"}), 201)["id"],
            "person": self.person("Ada"),
            "playlist": self.ok(self.send("POST", "/api/playlists", {"title": "Talks"}))["id"],
            "saved_view": self.ok(self.send("POST", "/api/saved-views", {"name": "To read", "search": {
                "mode": "all", "q": "tides", "tag": "", "author": "", "publisher": "",
                "copy_kind": "", "copy_place": ""}}), 201)["id"],
        }
        self.assertEqual(set(records), set(pins.TYPES))
        for kind, record in records.items():
            self.pin(kind, record)
        self.ok(self.send("PATCH", f"/api/folders/{self.folder}", {
            "title": "Harbours", "color": "green", "symbol": "globe"}))
        self.ok(self.send("PATCH", f"/api/projects/{records['project']}", {
            "base_revision": 0, "color": "crimson"}))
        listed = self.ok(self.get("/api/pins"))["pins"]
        self.assertEqual([(row["type"], row["title"]) for row in listed], [
            ("folder", "Harbours"), ("work", "Book"), ("project", "Thesis"), ("person", "Ada Byron"),
            ("playlist", "Talks"), ("saved_view", "To read")])
        self.assertEqual([(row["color"], row["symbol"]) for row in listed],
                         [("green", "globe"), ("", ""), ("crimson", ""), ("", ""), ("", ""), ("", "")])

    def test_a_place_moves_before_another_or_to_the_end(self) -> None:
        self.pin("folder", self.folder)
        self.pin("folder", self.other)
        self.assertEqual(self.pin("work", self.work), [self.folder, self.other, self.work])
        self.assertEqual(self.pin("work", self.work, before={"type": "folder", "id": self.other}),
                         [self.folder, self.work, self.other])
        # Pinned a second time, by a device that did not know it.
        self.assertEqual(self.pin("folder", self.folder), [self.folder, self.work, self.other])
        self.assertEqual(self.pin("folder", self.folder, before=None), [self.work, self.other, self.folder])
        # The other place was unpinned meanwhile.
        self.assertEqual(self.pin("work", self.work, before={"type": "work", "id": "W-gone"}),
                         [self.other, self.folder, self.work])
        answer = self.ok(self.put({"type": "folder", "id": self.other, "pinned": False}))
        self.assertEqual([row["id"] for row in answer["pins"]], [self.folder, self.work])

    def test_a_record_that_is_gone_is_left_out(self) -> None:
        self.assertEqual(self.pin("work", "W-" + "0" * 32), [])
        self.pin("work", self.work)
        self.ok(self.send("DELETE", f"/api/works/{self.work}"))
        self.assertEqual(self.ok(self.get("/api/pins"))["pins"], [])
        self.pin("folder", self.folder)
        self.assertEqual(self.sql("SELECT jsonb_array_length(pins) AS n FROM prks.pin_lists"), [{"n": 1}])

    def person(self, first: str) -> str:
        return self.ok(self.send("POST", "/api/persons", {"first_name": first, "last_name": "Byron"}))["id"]

    def test_a_merge_moves_the_pin_to_the_record_that_stays_once(self) -> None:
        second = self.create_pdf_work("Same book", "", "same.pdf", data=b"%PDF-1.4\nsame", status="Planned")["id"]
        gone, stays = self.person("A."), self.person("Ada")
        for kind, record in (("work", second), ("folder", self.folder), ("person", gone), ("person", stays)):
            self.pin(kind, record)
        before = self.ok(self.get("/api/pins"))
        foreign = provision_actor(self.db).context
        library_command(self.db, foreign, Capability.EDIT_LIBRARY,
                        lambda scope: pins.follow_merge(scope, "work", second, self.work))
        self.assertEqual(self.ok(self.get("/api/pins")), before)
        for path, name, target in ((f"/api/works/{second}", "target_work_id", self.work),
                                   (f"/api/persons/{gone}", "target_person_id", stays)):
            plan = self.ok(self.send("POST", path + "/merge-preview", {name: target}))
            self.ok(self.send("POST", path + "/merge", {name: target, "plan_token": plan["plan_token"], "choices": {}}))
        now = self.ok(self.get("/api/pins"))
        self.assertEqual([row["id"] for row in now["pins"]], [self.work, self.folder, stays])
        self.assertGreater(now["changed_at"], before["changed_at"])

    def test_a_change_that_comes_after_a_merge_names_the_record_that_stays(self) -> None:
        gone = {"work": self.create_pdf_work("Same book", "", "same.pdf", data=b"%PDF-1.4\nsame", status="Planned")["id"],
                "person": self.person("A.")}
        stays = {"work": self.work, "person": self.person("Ada")}
        for kind, path in (("work", "works"), ("person", "persons")):
            name = f"target_{kind}_id"
            plan = self.ok(self.send("POST", f"/api/{path}/{gone[kind]}/merge-preview", {name: stays[kind]}))
            self.ok(self.send("POST", f"/api/{path}/{gone[kind]}/merge",
                              {name: stays[kind], "plan_token": plan["plan_token"], "choices": {}}))
        self.assertEqual(self.pin("work", gone["work"]), [self.work])
        self.assertEqual(self.pin("person", gone["person"], before={"type": "work", "id": gone["work"]}),
                         [stays["person"], self.work])
        answer = self.ok(self.put({"type": "work", "id": gone["work"], "pinned": False}))
        self.assertEqual([row["id"] for row in answer["pins"]], [stays["person"]])
        # Another Library does not learn where its record went.
        foreign = provision_actor(self.db).context
        theirs = pins.update(self.db, foreign, foreign.user_id,
                             [{"key": "k", "type": "work", "id": gone["work"], "pinned": True}])
        self.assertEqual(theirs["pins"], [])

    def test_a_pin_that_comes_during_a_merge_waits_for_it(self) -> None:
        second = self.create_pdf_work("Same book", "", "same.pdf", data=b"%PDF-1.4\nsame", status="Planned")["id"]
        plan = self.ok(self.send("POST", f"/api/works/{second}/merge-preview", {"target_work_id": self.work}))
        merge = {"target_work_id": self.work, "plan_token": plan["plan_token"], "choices": {}}
        member = self.me()
        followed, go_on = threading.Event(), threading.Event()
        follow = pins.follow_merge

        def pause(*args: Any) -> None:
            follow(*args)
            followed.set()
            go_on.wait(30)

        with mock.patch.object(pins, "follow_merge", pause), ThreadPoolExecutor(2) as pool:
            merging = pool.submit(self.send, "POST", f"/api/works/{second}/merge", merge)
            self.assertTrue(followed.wait(30))
            pinning = pool.submit(self.send, "PUT", "/api/pins", {"user_id": member, "changes": [
                {"key": "late", "type": "work", "id": second, "pinned": True}]})
            deadline = time.monotonic() + 30
            while not pinning.done() and time.monotonic() < deadline and not self.sql(
                    "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"):
                time.sleep(0.02)
            go_on.set()
            self.ok(merging.result(30))
            self.ok(pinning.result(30))
        self.assertEqual([row["id"] for row in self.ok(self.get("/api/pins"))["pins"]], [self.work])

    def test_each_member_has_their_own_also_a_reader(self) -> None:
        self.pin("work", self.work)
        owner, mine, cookies = self.me(), self.ok(self.get("/api/pins")), self.cookies
        self.user("Reader", library=self.lib, role="reader")
        self.cookies = self.session_cookie("Reader")
        self.assertEqual(self.ok(self.get("/api/pins")), _nothing(self.me()))
        self.assertEqual(self.pin("folder", self.folder), [self.folder])
        # The tab of the owner still sends after somebody else signed in.
        self.refused(self.send("PUT", "/api/pins", {"user_id": owner, "changes": []}), 409)
        self.cookies = cookies
        self.assertEqual(self.ok(self.get("/api/pins")), mine)

    def test_another_library_neither_reads_nor_changes_them(self) -> None:
        project = self.ok(self.send("POST", "/api/projects", {"title": "Thesis"}), 201)["id"]
        self.ok(self.send("PATCH", f"/api/projects/{project}", {"base_revision": 0, "symbol": "map"}))
        self.ok(self.send("PATCH", f"/api/folders/{self.folder}", {"color": "green"}))
        records = (("work", self.work), ("folder", self.folder), ("project", project))
        for kind, record in records:
            self.pin(kind, record)
        mine = self.ok(self.get("/api/pins"))
        self.assertEqual([(row["color"], row["symbol"]) for row in mine["pins"]], [("", ""), ("green", ""), ("", "map")])
        foreign = provision_actor(self.db).context
        assert foreign.user_id is not None
        self.assertEqual(pins.listed(self.db, foreign), _nothing(foreign.user_id))
        theirs = pins.update(self.db, foreign, foreign.user_id, [
            {"key": kind, "type": kind, "id": record, "pinned": True} for kind, record in records])
        self.assertEqual(theirs["pins"], [])
        self.assertEqual(self.ok(self.get("/api/pins")), mine)

    def test_what_cannot_be_kept_is_refused(self) -> None:
        good = {"type": "work", "id": self.work, "pinned": True}
        for change in ({**good, "type": "tag"}, {**good, "id": ""}, {**good, "id": 3}, {**good, "id": "a\x00"},
                       {**good, "pinned": 1}, {**good, "key": ""}, {**good, "key": 3}, {**good, "before": "end"}, {**good, "before": {"type": "tag", "id": "T"}}, "x"):
            with self.subTest(change=change):
                self.refused(self.put(change), 400)
        self.refused(self.send("PUT", "/api/pins", {"user_id": self.me(), "changes": "all"}), 400)
        self.refused(self.put(*[good] * (pins.PINS_MAX + 1)), 400)
        self.assertEqual(self.ok(self.get("/api/pins")), _nothing(self.me()))

    def test_a_list_that_is_full_takes_no_other_place(self) -> None:
        self.pin("folder", self.folder)
        self.pin("folder", self.other)
        held = pins.PINS_MAX
        try:
            pins.PINS_MAX = 2
            answer = self.ok(self.put({"type": "folder", "id": self.other, "pinned": True, "before": {"type": "folder", "id": self.folder}},
                                      {"type": "work", "id": self.work, "pinned": True, "before": {"type": "folder", "id": self.other}}))
            self.assertEqual([row["id"] for row in answer["pins"]], [self.other, self.folder])
            self.assertEqual(answer["full"], [{"type": "work", "id": self.work}])
            answer = self.ok(self.put({"type": "work", "id": self.work, "pinned": True},
                                      {"type": "folder", "id": self.other, "pinned": False}))
            self.assertEqual(([row["id"] for row in answer["pins"]], answer["full"]), ([self.folder, self.work], []))
        finally:
            pins.PINS_MAX = held

    def test_a_refused_place_is_told_again_when_its_answer_was_lost(self) -> None:
        self.pin("folder", self.folder)
        change = {"key": "late", "type": "work", "id": self.work, "pinned": True}
        with mock.patch.object(pins, "PINS_MAX", 1):
            first = self.ok(self.put(change))
            self.assertEqual(first["full"], [{"type": "work", "id": self.work}])
            again = self.ok(self.put(change))
            self.assertEqual((again["pins"], again["full"]), (first["pins"], first["full"]))
            self.ok(self.put({"type": "folder", "id": self.folder, "pinned": False}))
            self.pin("work", self.work)
            self.assertEqual(self.ok(self.put(change))["full"], [])

    def test_a_change_that_comes_twice_counts_once(self) -> None:
        self.pin("folder", self.folder)
        move = {"key": "move", "type": "work", "id": self.work, "pinned": True, "before": {"type": "folder", "id": self.folder}}
        self.assertEqual([row["id"] for row in self.ok(self.put(move))["pins"]], [self.work, self.folder])
        self.ok(self.put({"type": "work", "id": self.work, "pinned": False}))
        self.assertEqual([row["id"] for row in self.ok(self.put(move))["pins"]], [self.folder])
