"""Tours through the pages of a source of pictures (#2373)."""

from __future__ import annotations

import json
from typing import Any, Optional
from unittest import mock

from backend.domain.entity_ids import generate
from backend.domain.identity.library_scope import library_query
from backend.domain.maintenance.overview import library_overview
from backend.domain.works import picture_tours
from tests.pg.facade_context import provision_actor
from tests.pg.test_pictures import BLUE, GREEN, RED, PicturesTestCase


class TourTests(PicturesTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.work = self.add(RED, GREEN, BLUE)
        self.first, self.second, self.third = (page["asset_id"] for page in self.pages(self.work))

    def step(self, asset: str, title: str = "", **over: Any) -> dict[str, Any]:
        return {"asset_id": asset, "box": [0.1, 0.2, 0.5, 0.4], "title": title, "note": "", **over}

    def put(self, tour: str, *steps: Any, title: Any = "Two lists", revision: Optional[int] = None, work: str = ""):
        return self.send("PUT", f"/api/works/{work or self.work}/tours/{tour}", {"title": title, "steps": list(steps), "revision": revision})

    def delete(self, tour: str, revision: Any):
        return self.call("DELETE", f"/api/works/{self.work}/tours/{tour}?revision={revision}",
                         cookies=self.cookies, epoch=self.library_epoch())

    def state(self, work: str = "") -> Any:
        return self.ok(self.get(f"/api/works/{work or self.work}"))["picture_tours"]

    def test_a_tour_is_made_changed_and_deleted(self) -> None:
        self.assertEqual(self.state(), {"tours": [], "changes": 0})
        tour = generate("PT")
        made = self.ok(self.put(tour, self.step(self.second, "  Two   lists ", note=" With\r\nfigures ", box=[0.1234567, 0, 1, 1])))
        self.assertEqual(made, {"changes": 1, "tours": [{"id": tour, "title": "Two lists", "revision": 1, "steps": [
            {"asset_id": self.second, "box": [0.12346, 0.0, 1.0, 1.0], "title": "Two lists", "note": "With\nfigures"}]}]})
        self.assertEqual(self.state(), made)
        steps = [self.step(self.first), *made["tours"][0]["steps"]]
        changed = self.ok(self.put(tour, *steps, title="Lists", revision=1))
        self.assertEqual((changed["tours"][0]["title"], changed["tours"][0]["revision"], changed["changes"]), ("Lists", 2, 2))
        self.assertEqual([one["asset_id"] for one in changed["tours"][0]["steps"]], [self.first, self.second])
        # The same request again changes nothing.
        self.assertEqual(self.ok(self.put(tour, *steps, title="Lists", revision=1)), changed)
        self.assertEqual(self.ok(self.delete(tour, 2)), {"tours": [], "changes": 3})
        self.assertEqual(self.ok(self.delete(tour, 2)), {"tours": [], "changes": 3})

    def test_a_change_of_an_older_tour_is_refused_with_the_tours_of_now(self) -> None:
        tour = generate("PT")
        self.ok(self.put(tour, self.step(self.first)))
        now = self.ok(self.put(tour, self.step(self.second), revision=1))
        for late in (self.put(tour, self.step(self.third), revision=1), self.put(tour, self.step(self.third)), self.delete(tour, 1)):
            answer = self.refused(late, 409)
            self.assertEqual((answer["code"], answer["tours"], answer["changes"]), ("TOUR_CHANGED", now["tours"], 2))
        # A late request does not make a deleted tour again.
        self.ok(self.delete(tour, 2))
        self.assertEqual(self.refused(self.put(tour, self.step(self.first)), 409)["tours"], [])
        self.assertEqual(self.refused(self.put(tour, self.step(self.first), revision=2), 409)["tours"], [])

    def test_another_library_learns_nothing_of_a_tour(self) -> None:
        self.ok(self.put(generate("PT"), self.step(self.first)))
        self.sql("UPDATE prks.picture_tours SET updated_at = '2100-01-01'")
        kept = self.sql("SELECT * FROM prks.picture_tours")
        other = provision_actor(self.db, name="Other").context
        self.assertNotIn("2100", str(library_overview(self.db, other)["library"]["changed_at"]))
        source = {"id": self.work, "primary_manifestation_id": kept[0]["manifestation_id"], "source_kind": "pictures"}
        self.assertEqual(library_query(self.db, other, lambda scope: picture_tours.of_work(scope, source)), {"tours": [], "changes": 0})
        self.assertEqual(self.sql("SELECT * FROM prks.picture_tours"), kept)

    def test_a_step_of_a_deleted_page_keeps_its_text(self) -> None:
        tour, steps = generate("PT"), [self.step(self.second, "Gone"), self.step(self.first)]
        self.ok(self.put(tour, *steps))
        shown = [{"asset_id": page["asset_id"], "turn": page["turn"], "changed": page["changed"]} for page in self.pages(self.work)]
        self.ok(self.arrange(self.work, shown, [{"asset_id": one, "turn": 0} for one in (self.first, self.third)]))
        self.assertEqual(self.state()["tours"][0]["steps"], steps)
        self.ok(self.put(tour, *steps, self.step(self.third), revision=1))
        again = self.put(tour, *steps, self.step(self.third), self.step(self.second), revision=2)
        self.assertIn("does not have", self.refused(again, 400)["error"])
        self.assertIn("does not have", self.refused(self.put(generate("PT"), self.step(self.second)), 400)["error"])

    def test_the_tours_of_a_source_have_a_size_limit_together(self) -> None:
        tour, step = generate("PT"), self.step(self.first)
        with mock.patch.object(picture_tours, "SOURCE_MAX", 2 * len(json.dumps([step])) + 50):
            self.ok(self.put(tour, step))
            self.ok(self.put(generate("PT"), step))
            self.assertEqual(self.refused(self.put(generate("PT"), step), 409)["code"], "TOO_MANY_TOURS")
            self.assertEqual(self.refused(self.put(tour, {**step, "note": "a" * 100}, revision=1), 409)["code"], "TOO_MANY_TOURS")
            self.ok(self.put(tour, {**step, "note": "a"}, revision=1))

    def test_what_is_refused(self) -> None:
        tour = generate("PT")
        ok = self.step(self.first)
        other = self.add(RED)
        [theirs] = [page["asset_id"] for page in self.pages(other)]
        for draft in ([None], [{}], [self.step(theirs)], [{**ok, "box": [0, 0, 1]}], [{**ok, "box": [0, 0, 1, 1.1]}],
                      [{**ok, "box": [0, 0, True, 1]}], [{**ok, "box": [0, 0, 1, 10**400]}], [{**ok, "box": [0.5, 0, 0.5, 1]}], [{**ok, "title": "a" * 201}],
                      [{**ok, "note": "a" * 2001}], [{**ok, "note": None}], [{**ok, "note": "a\x00"}],
                      [ok] * (picture_tours.STEPS_MAX + 1)):
            with self.subTest(draft=str(draft)[:80]):
                self.refused(self.put(tour, *draft), 400)
        for title in ("", "  ", None, "a" * 201, "a\x07"):
            self.refused(self.put(tour, ok, title=title), 400)
        for revision in (0, "1", True, 1.5):
            self.refused(self.put(tour, ok, revision=revision), 400)  # type: ignore[arg-type]
        for name in ("PT-1", generate("RG")):
            self.refused(self.put(name, ok), 400)
        self.refused(self.delete(tour, "x"), 400)
        self.refused(self.put(tour, ok, work=generate("W")), 404)
        plain = self.ok(self.send("POST", "/api/works", {"title": "Entry"}))["id"]
        self.assertIsNone(self.state(plain))
        self.refused(self.put(tour, work=plain), 404)
        self.ok(self.put(tour, ok))
        self.refused(self.put(tour, self.step(theirs), work=other), 409)
        with mock.patch.object(picture_tours, "TOURS_MAX", 1):
            self.assertEqual(self.refused(self.put(generate("PT"), ok), 409)["code"], "TOO_MANY_TOURS")
