"""Sources whose pages stay at a library (IIIF, #2373): the routes, and what is kept without the library."""

from __future__ import annotations

import io
import os
import threading
import time
from typing import Any, Optional
from unittest import mock

import psycopg
from PIL import Image

from backend.domain.objects import lifecycle, malware_scan
from backend.domain.search import text as search_text
from backend.media import picture_cache
from backend.domain.works import iiif_sources, pictures
from tests.iiif_library import HOST, MANIFEST, Library, library, manifest3
from tests.pg.facade_context import provision_actor
from tests.pg.http_fixtures import Response
from tests.pg.server_api_fixtures import ServerApiTestCase


class IiifTests(ServerApiTestCase):
    def plain(self, title: str = "Hours") -> str:
        return self.ok(self.send("POST", "/api/works", {"title": title}))["id"]

    def add(self, work: Optional[str] = None, status: int = 200) -> tuple[str, Any]:
        work = work or self.plain()
        return work, self.ok(self.send("PUT", f"/api/works/{work}/iiif-source", {"url": MANIFEST}), status)

    def shown(self, work: str) -> dict[str, Any]:
        return self.ok(self.get(f"/api/works/{work}"))

    def cover(self, work: str) -> Response:
        """The cover as a browser gets it, which follows the address of a page at the library."""
        answer = self.get(f"/api/works/{work}/thumbnail")
        return self.get(dict(answer.headers)["location"]) if answer.status == 307 else answer

    def test_a_manifest_is_described_and_nothing_is_saved(self) -> None:
        with library() as other:
            found = self.ok(self.send("POST", "/api/works/iiif-source", {"url": MANIFEST}))
        self.assertEqual((found["manifest_url"], found["fields"]["title"], found["holder"], found["shelfmark"], found["page_count"],
                          found["may_keep"], found["may_search"]), (MANIFEST, "Book of Hours", "Example Library", "MS 7", 3, True, True))
        self.assertTrue(found["picture"].startswith("data:image/jpeg;base64,"))
        self.assertEqual(len(other.asked), 2)
        self.assertEqual(self.ok(self.get("/api/works")), [])

    def test_the_pages_belong_to_the_work_and_no_picture_is_stored(self) -> None:
        with library() as other:
            work, answer = self.add()
            self.assertEqual(other.asked, [MANIFEST, HOST + "/image/1/full/400,600/0/default.jpg"], "the cover, and no other page")
        shown = self.shown(work)
        self.assertEqual(answer["pages"], shown["pictures"])
        self.assertEqual((shown["source_kind"], shown["picture_count"], shown["primary_asset_id"]),
                         ("pictures", 3, shown["pictures"][0]["asset_id"]))
        self.assertEqual([(page["name"], page["url"], page["format"], page["byte_size"]) for page in shown["pictures"]],
                         [(name, None, None, None) for name in ("1r", "1v", "2r")])
        self.assertEqual(shown["pictures_from"], {
            "manifest_url": MANIFEST, "holder": "Example Library", "rights_url": "http://creativecommons.org/publicdomain/mark/1.0/",
            "rights_note": "Example Library, MS 7", "homepage": HOST + "/ms-7", "may_search": True, "left_out": 0})
        self.assertEqual([page["may_keep"] for page in shown["pictures"]], [True, True, True])
        self.assertEqual((shown["archive_name"], shown["archive_collection"]), ("Example Library", "MS 7"))
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.assets WHERE storage_locator IS NOT NULL")[0]["n"], 0)
        self.assertEqual(self.get(f"/api/assets/{shown['primary_asset_id']}/content").status, 404)
        self.assertEqual(self.ok(self.get("/api/search?q=%21format%20pictures"))[0]["id"], work)

    def test_the_same_manifest_again_changes_nothing_and_a_file_is_never_replaced(self) -> None:
        with library():
            work, first = self.add()
            self.assertEqual(self.add(work)[1], first)
        silent = Library()
        silent.gone = True
        with library(silent):
            self.assertEqual(self.add(work)[1], first, "the library is not asked for pages that are there")
            self.assertEqual(silent.asked, [])
        with library():
            other = Library()
            other.other[HOST + "/other"] = (200, "application/json", b'{"type": "Manifest"}')
            self.assertEqual(self.refused(self.send("PUT", "/api/works/W-" + "0" * 32 + "/iiif-source", {"url": MANIFEST}), 404)["code"],
                             "ENTITY_NOT_FOUND")
            video = self.ok(self.send("POST", "/api/works", {"title": "V", "source_kind": "video", "source_url": "https://vimeo.com/76979871"}))["id"]
            self.assertEqual(self.add(video, 409)[1]["code"], "WORK_HAS_FILE")

    def test_what_is_no_manifest_changes_nothing(self) -> None:
        work = self.plain()
        other = Library({"type": "Collection"})
        other.other[HOST + "/page"] = (200, "text/html", b"<html>")
        with library(other):
            for url, status, code in ((MANIFEST, 422, "IIIF_COLLECTION"), ("https://192.168.0.1/m", 400, "IIIF_NOT_AN_ADDRESS"),
                                      (HOST + "/page", 502, "IIIF_UNAVAILABLE")):
                for method, path in (("POST", "/api/works/iiif-source"), ("PUT", f"/api/works/{work}/iiif-source")):
                    with self.subTest(url=url, method=method):
                        self.assertEqual(self.refused(self.send(method, path, {"url": url}), status)["code"], code)
        self.assertIsNone(self.shown(work)["source_kind"])

    def test_a_reader_looks_at_the_pages_and_changes_nothing(self) -> None:
        with library():
            work, answer = self.add()
            picture = f"/api/assets/{answer['pages'][1]['asset_id']}/iiif-picture"
            self.user("Reader", library=self.lib, role="reader")
            self.cookies = self.session_cookie("Reader")
            self.assertEqual(self.ok(self.get(picture))["scales"], [1, 2, 4])
            self.assertEqual(self.get(picture + "/2/0/0").status, 200)
            self.assertEqual(self.ok(self.get(f"/api/works/{work}/iiif-search?q=arca"))["hits"][0]["match"], "arca")
            for method, path in (("POST", "/api/works/iiif-source"), ("PUT", f"/api/works/{work}/iiif-source"), ("PUT", picture + "/file")):
                with self.subTest(path=path):
                    self.assertEqual(self.send(method, path, {"url": MANIFEST}).status, 403)

    def test_the_viewer_gets_the_size_and_the_tiles(self) -> None:
        with library() as other:
            _work, answer = self.add()
            picture = f"/api/assets/{answer['pages'][1]['asset_id']}/iiif-picture"
            self.assertEqual(self.ok(self.get(picture)), {
                "width": 2600, "height": 3900, "tile": 1024, "tile_height": 1024, "scales": [1, 2, 4], "frames": 1, "place": "none", "has_copy": False})
            tile = self.get(picture + "/0/2/3")
            self.assertEqual((tile.status, tile.header("Content-Type"), Image.open(io.BytesIO(tile.raw)).size),
                             (200, ["image/jpeg"], (552, 828)))
            for path in ("/0/9/9", "/x/0/0", "/0/-1/0"):
                self.refused(self.get(picture + path), 404)
            other.gone = True
            self.assertEqual(self.refused(self.get(picture + "/0/0/0"), 502)["code"], "IIIF_UNAVAILABLE")
            self.refused(self.get("/api/assets/AS-" + "0" * 32 + "/iiif-picture"), 404)

    def test_what_a_user_marks_and_writes_is_there_without_the_library(self) -> None:
        with library() as other:
            work, answer = self.add()
            other.gone = True
            asset = answer["pages"][1]["asset_id"]
            region = "RG-" + "A" * 32
            self.ok(self.send("PUT", f"/api/assets/{asset}/regions/{region}", {
                "shape": "rect", "points": [0.1, 0.1, 0.4, 0.4], "color": "#ffcd45", "name": "", "comment": "An initial", "revision": None}))
            self.ok(self.send("PUT", f"/api/assets/{asset}/transcription", {"text": "Domine labia mea", "revision": 0}))
            self.ok(self.send("PUT", f"/api/assets/{answer['pages'][0]['asset_id']}/reading-place", {
                "user_id": self.ok(self.get("/api/session"))["user"]["id"], "page": 2, "picture": asset, "age_ms": 0}))
            self.run_jobs()
            shown = self.shown(work)
            self.assertEqual((shown["pictures"][1]["regions"][0]["comment"], shown["pictures"][1]["transcription_revision"]), ("An initial", 1))
            self.assertEqual([one["id"] for one in self.ok(self.get("/api/search?q=labia&any=1"))], [work])
            cover = self.get(f"/api/works/{work}/thumbnail")
            self.assertEqual((cover.status, Image.open(io.BytesIO(cover.raw)).size), (200, (400, 600)))
            self.refused(self.get(f"/api/assets/{asset}/iiif-picture/small"), 404)

    def test_pages_are_ordered_turned_and_taken_out(self) -> None:
        with library():
            work, answer = self.add()
            pages = answer["pages"]
            now = self.ok(self.send("PUT", f"/api/works/{work}/pages", {
                "base": pages, "pages": [{"asset_id": pages[2]["asset_id"], "turn": 90}, {"asset_id": pages[0]["asset_id"], "turn": 0}]}))["pages"]
            self.assertEqual([(page["name"], page["turn"]) for page in now], [("2r", 90), ("1r", 0)])
            cover = self.cover(work)
            self.assertEqual(Image.open(io.BytesIO(cover.raw)).size, (600, 400))

    def test_a_page_with_terms_of_its_own_stays_at_the_library(self) -> None:
        manifest = manifest3()
        manifest["items"][1]["items"][0]["items"][0]["body"]["rights"] = "http://rightsstatements.org/vocab/InC/1.0/"
        manifest["items"][2]["items"] = [{"type": "AnnotationPage", "id": HOST + "/annotations/3"}]
        with library(Library(manifest)):
            found = self.ok(self.send("POST", "/api/works/iiif-source", {"url": MANIFEST}))
            self.assertEqual((found["page_count"], found["left_out"], found["may_keep"]), (2, 1, True))
            work, answer = self.add()
            self.assertEqual([page["may_keep"] for page in answer["pages"]], [True, False])
            free, closed = (f"/api/assets/{page['asset_id']}/iiif-picture/file" for page in answer["pages"])
            self.assertEqual(self.refused(self.send("PUT", closed), 409)["code"], "IIIF_NOT_FREE")
            stored = self.ok(self.send("PUT", free))["pages"]
            self.assertEqual([page["may_keep"] for page in stored], [False, False], "a stored page has nothing left to store")
        self.assertEqual(self.shown(work)["pictures_from"]["left_out"], 1)

    def test_a_plain_picture_is_shown_and_not_stored(self) -> None:
        manifest = manifest3()
        for at, item in enumerate(manifest["items"], 1):
            body = item["items"][0]["items"][0]["body"]
            del body["service"]
            body.update(id=f"{HOST}/plain/{at}.jpg", width=2600, height=3900, rights="http://rightsstatements.org/vocab/InC/1.0/")
        other = Library(manifest)
        other.other[HOST + "/plain/1.jpg"] = (200, "image/jpeg", b"\xff\xd8\xff" + b"0" * 64)
        with library(other):
            work, _answer = self.add()
            self.assertEqual(self.cover(work).status, 200)
            other.gone = True
            self.assertEqual(self.cover(work).status, 404)

    def test_a_cover_that_is_not_kept_is_fetched_by_the_route_that_waits_for_a_place(self) -> None:
        with library() as other:
            work, answer = self.add()
            for kept in os.scandir(self.app.thumbs_dir):
                os.unlink(kept.path)
            self.ok(self.send("PUT", f"/api/works/{work}/pages", {
                "base": answer["pages"], "pages": [{"asset_id": answer["pages"][0]["asset_id"], "turn": 90}]}))
            asked = len(other.asked)
            cover = self.get(f"/api/works/{work}/thumbnail?page=1")
            place = f"/api/assets/{answer['pages'][0]['asset_id']}/iiif-picture/small?turn=90"
            self.assertEqual((cover.status, {name.lower(): value for name, value in cover.headers}["location"], len(other.asked)), (307, place, asked))
            self.assertEqual(Image.open(io.BytesIO(self.get(place).raw)).size, (600, 400))
            other.gone = True
            self.assertEqual(Image.open(io.BytesIO(self.get(f"/api/works/{work}/thumbnail").raw)).size, (600, 400), "kept now")

    def test_another_library_reaches_no_page(self) -> None:
        with library():
            work, answer = self.add()
        asset = answer["pages"][0]["asset_id"]
        before = self.sql("SELECT * FROM prks.assets ORDER BY id")
        other = provision_actor(self.db, name="Other").context
        stored = mock.Mock(spec=lifecycle.StoredObject)
        with self.assertRaises(iiif_sources.NoSuchPage):
            iiif_sources.keep(self.db, other, mock.Mock(), asset, stored, "jpg")
        self.assertIsNone(iiif_sources.page(self.db, other, asset))
        self.assertEqual(pictures.pages_of_work(self.db, other, work), [])
        self.assertEqual(self.sql("SELECT * FROM prks.assets ORDER BY id"), before)
        self.assertEqual(len(self.shown(work)["pictures"]), 3)

    def test_a_free_page_is_stored_and_keeps_what_is_on_it(self) -> None:
        with library() as other:
            work, answer = self.add()
            asset = answer["pages"][0]["asset_id"]
            self.ok(self.send("PUT", f"/api/assets/{asset}/transcription", {"text": "Domine labia mea", "revision": 0}))
            self.run_jobs()
            kept = self.ok(self.send("PUT", f"/api/assets/{asset}/iiif-picture/file"))["pages"]
            self.assertEqual(other.asked[-1], HOST + "/image/1/full/max/0/default.jpg")
            self.assertEqual((kept[0]["asset_id"], kept[0]["format"], kept[0]["transcription_revision"], kept[1]["url"]), (asset, "jpg", 1, None))
            self.assertGreater(kept[0]["changed"], answer["pages"][0]["changed"])
            other.gone = True
            self.run_jobs()
            self.assertEqual(self.ok(self.get(f"/api/assets/{asset}/picture"))["width"], 2600)
            self.assertEqual(Image.open(io.BytesIO(self.get(kept[0]["url"]).raw)).size, (2600, 3900))
            self.assertEqual(self.get(f"/api/works/{work}/thumbnail").status, 200)
            self.assertEqual([one["id"] for one in self.ok(self.get("/api/search?q=labia&any=1"))], [work])
            self.refused(self.send("PUT", f"/api/assets/{asset}/iiif-picture/file"), 404)
        (row,) = self.sql("SELECT origin, origin_url, url FROM prks.assets WHERE storage_locator IS NOT NULL")
        self.assertEqual((row["origin"], row["origin_url"], row["url"]), ("web_capture", HOST + "/image/1", None))
        self.ok(self.call("DELETE", f"/api/works/{work}", cookies=self.cookies, epoch=self.library_epoch()))
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.iiif_pages")[0]["n"], 0)

    def test_a_page_that_becomes_the_first_one_meanwhile_is_found_after_it_is_stored(self) -> None:
        with library():
            _work, answer = self.add()
            asset = answer["pages"][1]["asset_id"]
            kept: list[Any] = []
            with mock.patch.object(search_text, "written_text_changed", wraps=search_text.written_text_changed) as changed, \
                    psycopg.connect(self.harness.fixture_conninfo(self.name)) as other:
                other.execute("SELECT id FROM prks.works FOR NO KEY UPDATE")
                other.execute("UPDATE prks.manifestations SET primary_asset_id = %s", (asset,))
                thread = threading.Thread(target=lambda: kept.append(self.send("PUT", f"/api/assets/{asset}/iiif-picture/file")))
                thread.start()
                for _ in range(500):
                    if self.sql("SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")[0]["n"]:
                        break
                    time.sleep(0.02)
                else:
                    self.fail("the request never waited for the Work")
                other.commit()
                thread.join(30)
        self.ok(kept[0])
        self.assertEqual([call.args[1] for call in changed.call_args_list], [asset])

    def test_a_page_that_is_not_free_or_not_readable_is_not_stored(self) -> None:
        with library(Library(manifest3(rights="http://rightsstatements.org/vocab/InC/1.0/"))):
            _work, answer = self.add()
            path = f"/api/assets/{answer['pages'][0]['asset_id']}/iiif-picture/file"
            self.assertEqual(self.refused(self.send("PUT", path), 409)["code"], "IIIF_NOT_FREE")
        broken = Library()
        broken.other[HOST + "/image/2/full/max/0/default.jpg"] = (200, "image/jpeg", b"\xff\xd8\xff\xe0" + b"0" * 500)
        with library(broken):
            _work, answer = self.add()
            page = answer["pages"][1]["asset_id"]
            self.refused(self.send("PUT", f"/api/assets/{page}/iiif-picture/file"), 422)
            refused_scan = malware_scan.MalwareRefused(malware_scan.ScanResult(malware_scan.Verdict.DETECTED, "clamd", "Test"))
            with mock.patch.object(malware_scan, "screen", side_effect=refused_scan):
                refused = self.send("PUT", f"/api/assets/{answer['pages'][0]['asset_id']}/iiif-picture/file")
            self.assertEqual(self.refused(refused, 422)["code"], "MALWARE_DETECTED")
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.assets WHERE storage_locator IS NOT NULL")[0]["n"], 0)

    def test_the_bytes_of_a_page_that_was_not_kept_are_cleaned_up(self) -> None:
        with library():
            _work, answer = self.add()
            path = f"/api/assets/{answer['pages'][0]['asset_id']}/iiif-picture/file"
            with mock.patch.object(picture_cache, "publish_derived_cache_file", side_effect=OSError("full")):
                self.assertEqual(self.send("PUT", path).status, 500)
            self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.assets WHERE storage_locator IS NOT NULL")[0]["n"], 0)
            self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.object_cleanup_claims")[0]["n"], 1)
            self.ok(self.send("PUT", path))

    def test_the_library_is_asked_for_words(self) -> None:
        with library() as other:
            work, answer = self.add()
            found = self.ok(self.get(f"/api/works/{work}/iiif-search?q=%20arca%20%26%20x"))
            self.assertEqual(other.asked[-1], HOST + "/ms-7/search?q=arca%20%26%20x")
            self.assertEqual(found, {"more": False, "hits": [{
                "asset_id": answer["pages"][1]["asset_id"], "before": "in ", "match": "arca", "after": " Noe", "box": [0.1, 0.1, 0.3, 0.15]}]})
            asked = len(other.asked)
            self.assertEqual(self.ok(self.get(f"/api/works/{work}/iiif-search?q=%20")), {"hits": [], "more": False})
            self.assertEqual(len(other.asked), asked)
        self.refused(self.get(f"/api/works/{self.plain('Other')}/iiif-search?q=x"), 404)
        with library(Library(manifest3(search=False))):
            self.refused(self.get(f"/api/works/{self.add()[0]}/iiif-search?q=x"), 404)

    def test_many_pages_are_added_in_one_step(self) -> None:
        with library(Library(manifest3(500))) as other:
            work, answer = self.add()
            self.assertEqual((len(answer["pages"]), len(other.asked)), (500, 2))
        self.assertEqual(self.shown(work)["pictures"][499]["name"], "250v")
