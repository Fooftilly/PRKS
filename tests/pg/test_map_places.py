"""Places on maps (#2372): their links, the same place on several maps, and where each record finds them."""

from __future__ import annotations

import contextlib
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Optional
from unittest import mock

from backend.db.database import Isolation
from backend.domain.entity_ids import generate
from backend.domain.works import map_places, picture_regions
from tests.pg.test_picture_regions import RegionsTestCase

POINT = {"shape": "point", "points": [0.25, 0.75]}


class MapPlaceTests(RegionsTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.other = self.titled("The Outer Sea", (200, 180, 0))
        self.there = self.pages(self.other)[0]["asset_id"]
        self.person = self.made("persons", first_name="Luka", last_name="Horvat")
        self.letter = self.titled("Letter of 14 March", (0, 90, 90))

    def made(self, what: str, **fields: Any) -> str:
        found = self.keyed(f"/api/{what}", fields)
        self.assertIn(found.status, (200, 201), found.raw)
        return found.body["id"]

    def keyed(self, path: str, body: dict[str, Any]):
        return self.send("POST", path, body, headers=[("PRKS-Request-Key", str(uuid.uuid4()))])

    def merge(self, what: str, name: str, source: str, target: str) -> None:
        plan = self.ok(self.send("POST", f"/api/{what}/{source}/merge-preview", {name: target}))
        self.ok(self.keyed(f"/api/{what}/{source}/merge", {name: target, "plan_token": plan["plan_token"], "choices": {}}))

    def titled(self, title: str, color: tuple[int, int, int]) -> str:
        work = self.add(color)
        self.sql("UPDATE prks.works SET title = %s WHERE id = %s", (title, work))
        self.sql("UPDATE prks.manifestations SET title = NULL WHERE work_id = %s", (work,))
        return work

    def place(self, asset: str, name: str = "Customs Tower", **over: Any) -> dict[str, Any]:
        region = generate("RG")
        pages = self.ok(self.put(asset, region, name=name, **{**POINT, **over}))["pages"]
        return self.one(pages, region)

    def one(self, pages: list[dict[str, Any]], region: str) -> dict[str, Any]:
        return next(one for page in pages for one in page["regions"] or () if one["id"] == region)

    def link(self, asset: str, region: str, kind: str, target: str, method: str = "PUT"):
        return self.call(method, f"/api/assets/{asset}/regions/{region}/links/{kind}/{target}",
                         cookies=self.cookies, epoch=self.library_epoch(), body={} if method == "PUT" else None)

    def same(self, asset: str, region: str, other: Optional[str]):
        return self.send("PUT", f"/api/assets/{asset}/regions/{region}/same", {"region_id": other})

    def on_maps(self, kind: str, target: str) -> list[tuple[str, str, int]]:
        found = self.ok(self.get(f"/api/map-places?kind={kind}&id={target}"))["places"]
        return [(one["title"], one["name"], one["page"]) for one in found]

    def links(self, work: str, region: str) -> list[tuple[str, str]]:
        return [(one["kind"], one["title"]) for one in self.one(self.pages(work), region)["links"]]

    def test_a_place_is_a_point_or_an_area_with_a_name(self) -> None:
        tower = self.place(self.first, "  Customs \n Tower ", comment="Where the lists were kept.")
        self.assertEqual({name: tower[name] for name in ("number", "shape", "points", "name", "comment", "links", "same")},
                         {"number": 1, **POINT, "name": "Customs Tower", "comment": "Where the lists were kept.", "links": [], "same": []})
        area = self.place(self.first, "Bay", shape="rect", points=[0, 0, 0.5, 0.5])
        self.assertEqual((area["number"], area["shape"]), (2, "rect"))
        refused: tuple[dict[str, Any], ...] = ({**POINT, "name": ""}, {**POINT, "points": [0, 0, 1, 1]}, {"name": "a" * 201}, {"name": 4})
        for wrong in refused:
            self.assertEqual(self.put(self.first, generate("RG"), **wrong).status, 400, wrong)

    def test_a_place_leads_to_records_and_each_of_them_finds_it(self) -> None:
        tower = self.place(self.second)
        concept = self.made("concepts", name="Smuggling")
        project = self.made("projects", title="Harbours")
        targets = {"work": self.letter, "person": self.person, "concept": concept, "project": project}
        for kind, target in targets.items():
            self.ok(self.link(self.second, tower["id"], kind, target))
            self.ok(self.link(self.second, tower["id"], kind, target))
        self.assertEqual(self.links(self.work, tower["id"]), [
            ("project", "Harbours"), ("work", "Letter of 14 March"), ("person", "Luka Horvat"), ("concept", "Smuggling")])
        for kind, target in targets.items():
            self.assertEqual([one[1:] for one in self.on_maps(kind, target)], [("Customs Tower", 2)], kind)
            self.ok(self.link(self.second, tower["id"], kind, target, "DELETE"))
            self.ok(self.link(self.second, tower["id"], kind, target, "DELETE"))
            self.assertEqual(self.on_maps(kind, target), [])
        self.assertEqual(self.link(self.second, tower["id"], "person", "P-NONE").status, 404)
        self.assertEqual(self.link(self.second, tower["id"], "tag", self.person).status, 400)
        self.assertEqual(self.link(self.first, tower["id"], "person", self.person).status, 404)
        self.assertEqual(self.link(self.second, self.mark(self.second)["id"], "person", self.person).status, 404)
        self.assertEqual(self.get("/api/map-places?kind=tag&id=x").status, 400)

    def test_the_same_place_on_two_maps_has_one_list_of_links(self) -> None:
        here, there = self.place(self.first), self.place(self.there, "Zollturm")
        self.ok(self.link(self.first, here["id"], "person", self.person))
        self.ok(self.link(self.there, there["id"], "work", self.letter))
        before = max(page["changed"] for page in self.pages(self.other))
        joined = self.one(self.ok(self.same(self.first, here["id"], there["id"]))["pages"], here["id"])
        self.assertEqual([(one["title"], one["name"], one["page"]) for one in joined["same"]], [("The Outer Sea", "Zollturm", 1)])
        self.assertGreater(max(page["changed"] for page in self.pages(self.other)), before)
        both = [("work", "Letter of 14 March"), ("person", "Luka Horvat")]
        self.assertEqual([self.links(self.work, here["id"]), self.links(self.other, there["id"])], [both, both])
        self.assertEqual(len(self.on_maps("person", self.person)), 2)
        self.ok(self.link(self.there, there["id"], "person", self.person, "DELETE"))
        self.assertEqual(self.links(self.work, here["id"]), both[:1])
        # Each keeps the links when they are not the same any more, and when one is gone.
        self.ok(self.same(self.there, there["id"], None))
        self.assertEqual([self.links(self.work, here["id"]), self.links(self.other, there["id"])], [both[:1], both[:1]])
        self.assertEqual(self.one(self.pages(self.work), here["id"])["same"], [])
        self.ok(self.same(self.first, here["id"], there["id"]))
        self.ok(self.delete(self.there, there["id"], self.one(self.pages(self.other), there["id"])["revision"]))
        self.assertEqual(self.links(self.work, here["id"]), both[:1])
        self.assertEqual(self.same(self.first, here["id"], there["id"]).status, 404)

    def test_two_writers_of_one_place_on_two_maps_do_not_lock_each_other_out(self) -> None:
        for change in ("name", "delete"):
            with self.subTest(change=change):
                here, there = self.place(self.first), self.place(self.there, "Zollturm")
                self.ok(self.same(self.first, here["id"], there["id"]))
                both, told = threading.Barrier(2), map_places.peers_of

                def meet(scope: Any, region_id: str) -> list[str]:
                    with contextlib.suppress(threading.BrokenBarrierError):
                        both.wait(2)
                    return told(scope, region_id)

                def write(work: str, asset: str, region: str) -> int:
                    revision = self.one(self.pages(work), region)["revision"]
                    if change == "delete":
                        return self.delete(asset, region, revision).status
                    return self.put(asset, region, revision, name="Salt House", **POINT).status

                with mock.patch.object(map_places, "peers_of", meet), ThreadPoolExecutor(2) as pool:
                    answers = [pool.submit(write, *one) for one in ((self.work, self.first, here["id"]), (self.other, self.there, there["id"]))]
                    self.assertEqual([one.result() for one in answers], [200, 200])

    def test_an_answer_names_the_first_others_of_a_place_and_the_list_has_the_rest(self) -> None:
        here = self.place(self.first, "Berth A")
        others = [self.place(self.second, f"Berth {letter}")["id"] for letter in "BCDE"]
        for other in others:
            self.ok(self.same(self.second, other, here["id"]))
        with mock.patch.object(map_places, "SAME_SHOWN", 2):
            for region in (here["id"], *others):
                shown = self.one(self.pages(self.work), region)
                self.assertEqual((len(shown["same"]), shown["same_total"]), (2, 4))
                self.assertNotIn(region, [one["region_id"] for one in shown["same"]])
        rest = self.ok(self.get(f"/api/map-places?kind=place&id={here['id']}&limit=3&offset=2"))
        self.assertEqual((rest["total"], len(rest["places"])), (4, 2))
        whole = self.ok(self.get(f"/api/map-places?kind=place&id={here['id']}"))["places"]
        self.assertEqual({(one["region_id"], one["number"]) for one in whole}, set(zip(others, range(1, 5), strict=True)))
        alone = self.place(self.first, "Alone")
        self.assertEqual((alone["same"], alone["same_total"]), ([], 0))

    def test_a_write_reads_the_places_of_its_own_page_only(self) -> None:
        here, there = self.place(self.first), self.place(self.second, "Zollturm")
        self.ok(self.same(self.first, here["id"], there["id"]))
        found: list[Any] = []
        read = map_places.of_manifestation
        with mock.patch.object(map_places, "of_manifestation", side_effect=lambda *args: found.append(read(*args)) or found[-1]):
            self.ok(self.put(self.first, generate("RG")))
        self.assertEqual([list(one) for one in found], [[here["id"]]])

    def test_a_file_has_a_limit_for_the_text_on_its_pages(self) -> None:
        with mock.patch.object(picture_regions, "MARKS_CHARS", 30):
            long = self.mark(self.first, comment="a" * 20)
            full = self.put(self.second, generate("RG"), comment="b" * 11)
            self.assertEqual((full.status, full.body["code"]), (409, "TOO_MUCH_REGION_TEXT"))
            self.mark(self.second, comment="b" * 10)
            self.ok(self.put(self.first, long["id"], 1, comment="a" * 19))
            self.assertEqual(self.put(self.first, long["id"], 2, comment="a" * 21).status, 409)
        with mock.patch.object(picture_regions, "MARKS_CHARS", 5):
            self.ok(self.put(self.first, long["id"], 2, comment="a" * 18))

    def test_a_form_that_did_not_see_a_new_link_cannot_drop_it(self) -> None:
        here, there = self.place(self.first), self.place(self.there, "Zollturm")
        self.ok(self.same(self.first, here["id"], there["id"]))
        shown = [self.one(self.pages(work), region["id"])["revision"] for work, region in ((self.work, here), (self.other, there))]
        self.ok(self.link(self.first, here["id"], "person", self.person))
        for late in (self.delete(self.first, here["id"], shown[0]), self.put(self.first, here["id"], shown[0], shape="rect"),
                     self.delete(self.there, there["id"], shown[1])):
            self.assertEqual((late.status, late.body["code"]), (409, "REGION_CHANGED"))
        self.assertEqual(self.links(self.work, here["id"]), [("person", "Luka Horvat")])
        self.ok(self.link(self.first, here["id"], "person", self.person))
        self.ok(self.delete(self.first, here["id"], shown[0] + 1))

    def test_the_places_of_a_record_come_in_parts(self) -> None:
        for name in ("Bay", "Attic", "Cellar"):
            self.ok(self.link(self.first, self.place(self.first, name)["id"], "person", self.person))
        part = self.ok(self.get(f"/api/map-places?kind=person&id={self.person}&limit=2"))
        self.assertEqual(([one["name"] for one in part["places"]], part["total"]), (["Attic", "Bay"], 3))
        self.assertEqual(self.ok(self.get("/api/map-places?limit=1"))["total"], 3)
        for query in ("", f"kind=person&id={self.person}&"):
            rest = self.ok(self.get(f"/api/map-places?{query}limit=2&offset=2"))
            self.assertEqual(([one["name"] for one in rest["places"]], rest["total"]), (["Cellar"], 3))
            self.assertEqual(self.ok(self.get(f"/api/map-places?{query}limit=2&offset=3")), {"places": [], "total": 3})
        for refused in ("limit=0", "limit=2001", "limit=x", "offset=-1", "offset=x"):
            self.assertEqual(self.get(f"/api/map-places?{refused}").status, 400)

    def test_a_place_without_its_name_has_no_links(self) -> None:
        area = self.place(self.first, "Bay", shape="rect", points=[0, 0, 0.5, 0.5])
        self.ok(self.link(self.first, area["id"], "person", self.person))
        self.ok(self.put(self.first, area["id"], area["revision"] + 1))
        self.assertEqual(self.links(self.work, area["id"]), [])
        self.assertEqual(self.on_maps("person", self.person), [])

    def test_a_merge_takes_the_links_along(self) -> None:
        tower, bay = self.place(self.first), self.place(self.first, "Bay")
        kept = self.made("persons", first_name="Luka", last_name="Horvat II")
        copy = self.titled("Letter, copy", (90, 0, 90))
        for region in (tower, bay):
            self.ok(self.link(self.first, region["id"], "person", self.person))
            self.ok(self.link(self.first, region["id"], "work", self.letter))
        self.ok(self.link(self.first, tower["id"], "person", kept))
        self.ok(self.link(self.first, tower["id"], "work", copy))
        self.merge("persons", "target_person_id", self.person, kept)
        self.merge("works", "target_work_id", self.letter, copy)
        for region in (tower, bay):
            self.assertEqual(self.links(self.work, region["id"]), [("work", "Letter, copy"), ("person", "Luka Horvat II")])

    def test_a_merge_makes_the_map_newer(self) -> None:
        tower = self.place(self.first)
        pairs = (("persons", "person", "target_person_id", self.person, self.made("persons", first_name="Luka", last_name="Horvat II")),
                 ("works", "work", "target_work_id", self.letter, self.titled("Letter, copy", (90, 0, 90))))
        for what, kind, name, source, target in pairs:
            self.ok(self.link(self.first, tower["id"], kind, source))
            page = self.pages(self.work)[0]
            self.merge(what, name, source, target)
            self.assertEqual(self.delete(self.first, tower["id"], self.one([page], tower["id"])["revision"]).status, 409, kind)
            self.assertGreater(self.pages(self.work)[0]["changed"], page["changed"], kind)

    def test_a_change_of_a_place_makes_its_other_maps_newer(self) -> None:
        here, there = self.place(self.first), self.place(self.there, "Zollturm")
        self.ok(self.same(self.first, here["id"], there["id"]))
        shown = lambda: self.one(self.pages(self.work), here["id"])["revision"]
        other = lambda: self.pages(self.other)[0]["changed"]
        for change in (lambda: self.put(self.first, here["id"], shown(), name="Salt House", **POINT),
                       lambda: self.delete(self.first, here["id"], shown())):
            before = other()
            self.ok(change())
            self.assertGreater(other(), before)

    def test_a_new_order_of_the_pages_makes_the_other_maps_newer(self) -> None:
        here, there = self.place(self.second), self.place(self.there, "Zollturm")
        self.ok(self.same(self.second, here["id"], there["id"]))
        same = lambda page: [one["page"] for one in page["regions"][0]["same"]]
        for order, numbers in ((self.second, self.first, self.third), [1]), ((self.first, self.third), []):
            [before] = self.pages(self.other)
            self.put_pages(*order)
            [after] = self.pages(self.other)
            self.assertEqual(same(after), numbers)
            self.assertGreater(after["changed"], before["changed"])

    def test_a_link_that_is_there_changes_nothing_also_past_the_limit(self) -> None:
        tower = self.place(self.first)
        for target in (self.person, self.made("persons", first_name="Ana", last_name="Horvat")):
            self.ok(self.link(self.first, tower["id"], "person", target))
        with mock.patch.object(map_places, "LINKS_MAX", 1):
            self.ok(self.link(self.first, tower["id"], "person", self.person))
            self.assertEqual(self.link(self.first, tower["id"], "work", self.letter).status, 409)

    def test_a_request_that_does_not_say_which_place_is_the_same_is_refused(self) -> None:
        here, there = self.place(self.first), self.place(self.there, "Zollturm")
        self.ok(self.same(self.first, here["id"], there["id"]))
        self.assertEqual(self.send("PUT", f"/api/assets/{self.first}/regions/{here['id']}/same", {}).status, 400)
        self.assertEqual(len(self.one(self.pages(self.work), here["id"])["same"]), 1)

    def test_every_writer_of_links_runs_serializable(self) -> None:
        seen: list[Any] = []
        real = map_places.library_command

        def traced(*args: Any, **kwargs: Any) -> Any:
            seen.append(kwargs.get("isolation"))
            return real(*args, **kwargs)

        here, there = self.place(self.first), self.place(self.there, "Zollturm")
        with mock.patch.object(map_places, "library_command", traced):
            self.ok(self.link(self.first, here["id"], "person", self.person))
            self.ok(self.same(self.first, here["id"], there["id"]))
            self.ok(self.link(self.first, here["id"], "person", self.person, "DELETE"))
        self.assertEqual(seen, [Isolation.SERIALIZABLE] * 3)

    def test_a_search_survives_more_words_on_a_map_than_a_search_document_holds(self) -> None:
        self.place(self.first, "Quarantine Quay")
        mark = self.mark(self.second, comment="A long one")
        self.sql("UPDATE prks.manifestations SET abstract = 'About lazarets' WHERE work_id = %s", (self.work,))
        self.sql("INSERT INTO prks.picture_regions (library_id, id, asset_id, number, shape, points, color, comment)"
                 " SELECT library_id, 'RG-' || lpad(upper(to_hex(n)), 32, '0'), asset_id, 1000 + n, 'rect', '[0,0,1,1]', color,"
                 " (SELECT left(string_agg(md5(n || '-' || i), ' '), 5000) FROM generate_series(1, 160) i)"
                 " FROM prks.picture_regions, generate_series(1, 300) n WHERE asset_id = %s", (self.first,))
        # A shorter comment is taken past the limit, and the pages are read for the search again.
        self.ok(self.put(self.second, mark["id"], 1, comment="A"))
        self.assertEqual([self.found("lazarets"), self.found("quarantine")], [[(self.work, ["abstract"])], [(self.work, ["place"])]])

    def test_a_search_tells_which_of_several_places_it_names(self) -> None:
        self.place(self.first, "Z tower")
        named = self.place(self.second, "A tower")
        (row,) = self.ok(self.get("/api/search?q=tower"))
        self.assertEqual([(one["text"], one["region_id"]) for one in row["matches"]], [("A tower", named["id"])])

    def test_a_place_after_many_long_comments_is_found(self) -> None:
        for number in range(11):
            self.place(self.first, f"Berth {number}", comment="a" * 5000)
        self.place(self.second, "Quarantine Quay")
        self.assertEqual([work for work, _ in self.found("quarantine")], [self.work])

    def test_a_comment_that_is_found_comes_whole(self) -> None:
        comment = "Ships wait. " * 40 + "Quarantine is written last."
        self.mark(self.second, comment=comment)
        (row,) = self.ok(self.get("/api/search?q=quarantine"))
        self.assertEqual([(one["field"], one["text"]) for one in row["matches"]], [("region", comment)])

    def test_places_and_comments_are_found(self) -> None:
        tower = self.place(self.first, comment="Where the lists were kept.")
        mark = self.mark(self.second, comment="A cross in the margin")
        self.assertEqual(self.found("customs"), [(self.work, ["place"])])
        self.assertEqual(self.found("lists"), [(self.work, ["place"])])
        self.assertEqual(self.found("margin"), [(self.work, ["region"])])
        self.ok(self.put(self.first, tower["id"], 1, name="Salt House", **POINT))
        self.ok(self.delete(self.second, mark["id"], 1))
        self.assertEqual([self.found("customs"), self.found("margin"), self.found("salt")], [[], [], [(self.work, ["place"])]])
        self.assertEqual([one["name"] for one in self.ok(self.get("/api/map-places"))["places"]], ["Salt House"])
        self.put_pages(self.second)
        self.assertEqual(self.found("salt"), [])
