"""Sources that are made of pictures (#2371): the upload, the pages, and the copies for the screen."""

from __future__ import annotations

import io
import os
import struct
import threading
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from typing import Any, Optional
from unittest import mock

from PIL import Image

from backend.api.pdfs import CHUNK_BYTES
from backend.domain.identity.library_scope import (
    Capability,
    library_command,
    library_query,
)
from backend.domain.maintenance.overview import library_overview
from backend.domain.objects import lifecycle, media_files
from backend.domain.works import commands, pictures, reading_places
from backend.media import picture_cache, picture_tiles
from backend.runtime import restricted_process
from backend.storage.objects import (
    NAMESPACE_ASSET_OBJECTS,
    LocalFilesystemStorage,
    StorageKey,
    tiles_name,
)
from tests.narrowing import require
from tests.pg.facade_context import provision_actor
from tests.pg.server_api_fixtures import ServerApiTestCase

RED, GREEN, BLUE, WHITE = (200, 30, 30), (30, 160, 30), (30, 30, 200), (255, 255, 255)
XMP = b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><exif:GPSLatitude>45,19.6N</exif:GPSLatitude></x:xmpmeta>'
HEIC = os.path.join(os.path.dirname(os.path.dirname(__file__)), "fixtures", "photo.heic")


def picture(color: tuple[int, int, int] = RED, size: tuple[int, int] = (1300, 700), format: str = "JPEG", **options: Any) -> bytes:
    """A white picture with one colored corner at the top left."""
    drawn = Image.new("RGB", size, WHITE)
    drawn.paste(color, (0, 0, size[0] // 2, size[1] // 2))
    out = io.BytesIO()
    drawn.save(out, format=format, **options)
    return out.getvalue()


def near(one: Any, other: tuple[int, int, int]) -> bool:
    return isinstance(one, tuple) and all(abs(a - b) < 12 for a, b in zip(one, other, strict=True))


def gray_tiff(mode: str, dark: int, light: int) -> bytes:
    """60 by 40 pixels, the left half dark. Pillow writes no TIFF with 12 bits for each pixel (``I;12``)."""
    values = [dark] * 30 + [light] * 30
    if mode != "I;12":
        out = io.BytesIO()
        row = struct.pack("<60H" if mode == "I;16" else "<60f", *values)
        Image.frombytes(mode, (60, 40), row * 40).save(out, format="TIFF")
        return out.getvalue()
    rows = int("".join(f"{value:012b}" for value in values), 2).to_bytes(90, "big") * 40
    tags = {256: 60, 257: 40, 258: 12, 259: 1, 262: 1, 273: 8, 277: 1, 278: 40, 279: len(rows)}
    entries = b"".join(struct.pack("<HHII", tag, 4, 1, value) for tag, value in tags.items())
    return b"II*\0" + struct.pack("<I", 8 + len(rows)) + rows + struct.pack("<H", len(tags)) + entries + bytes(4)


class PicturesTestCase(ServerApiTestCase):
    def add(self, *colors: tuple[int, int, int], work_id: Optional[str] = None) -> str:
        items = [self.upload_pdf(picture(color), f"IMG {n}.jpeg", "image/jpeg") for n, color in enumerate(colors, 1)]
        done = self.send("POST", f"/api/processing-items/{items[0]['id']}/import",
                         {"page_items": [{"id": item["id"], "revision": item["revision"]} for item in items[1:]], "work_id": work_id})
        self.assertIn(done.status, (200, 201), done.raw)
        return done.body["work_id"]

    def shown(self, work: str) -> dict[str, Any]:
        return self.ok(self.get(f"/api/works/{work}"))

    def pages(self, work: str) -> list[dict[str, Any]]:
        return self.shown(work)["pictures"]

    def arrange(self, work: str, base: Any, pages: Any):
        """As a client that shows what is on the pages now, unless ``base`` has another ``changed``."""
        now = {page["asset_id"]: page["changed"] for page in self.pages(work)}
        shown = [{"changed": now.get(page["asset_id"], 0), **page} if isinstance(page, dict) and "asset_id" in page else page
                 for page in base] if isinstance(base, list) else base
        return self.send("PUT", f"/api/works/{work}/pages", {"base": shown, "pages": pages})

    def image(self, path: str) -> Image.Image:
        answer = self.get(path)
        self.assertEqual((answer.status, answer.header("Content-Type")), (200, ["image/jpeg"]), answer.raw[:200])
        return Image.open(io.BytesIO(answer.raw))


class PagesTests(PicturesTestCase):
    def test_several_pictures_become_one_source_in_their_order(self) -> None:
        work = self.add(RED, GREEN, BLUE)
        shown = self.shown(work)
        self.assertEqual((shown["source_kind"], shown["file_path"], shown["recording"], shown["title"]),
                         ("pictures", "", None, "IMG 1"))
        self.assertEqual([(page["name"], page["format"], page["turn"]) for page in shown["pictures"]],
                         [("IMG 1.jpeg", "jpg", 0), ("IMG 2.jpeg", "jpg", 0), ("IMG 3.jpeg", "jpg", 0)])
        self.assertEqual(shown["primary_asset_id"], shown["pictures"][0]["asset_id"])
        self.assertEqual(self.ok(self.get("/api/processing-items"))["items"], [])
        original = self.get(shown["pictures"][1]["url"])
        self.assertEqual((original.raw, original.header("Content-Type")), (picture(GREEN), ["image/jpeg"]))
        self.assertIn('filename="IMG 2.jpg"', original.header("Content-Disposition")[0])

    def test_pages_are_added_ordered_turned_and_deleted_later(self) -> None:
        work = self.add(RED, GREEN)
        self.assertEqual(self.add(BLUE, RED, work_id=work), work)
        first, second, third, fourth = [{"asset_id": page["asset_id"], "turn": 0} for page in self.pages(work)]
        base, wanted = [first, second, third, fourth], [{**third, "turn": 90}, first, fourth]
        now = self.ok(self.arrange(work, base, wanted))["pages"]
        self.assertEqual([(page["asset_id"], page["turn"]) for page in now], [(p["asset_id"], p["turn"]) for p in wanted])
        self.assertEqual(self.ok(self.arrange(work, base, wanted))["pages"], now, "a repeated request changes nothing")
        self.assertEqual(self.shown(work)["primary_asset_id"], third["asset_id"])
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.assets")[0]["n"], 3)
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.object_cleanup_claims")[0]["n"], 1)
        late = self.refused(self.arrange(work, base, [first]), 409)
        self.assertEqual((late["code"], late["pages"]), ("PAGES_CHANGED", now))

    def test_pages_that_no_source_can_have_are_refused(self) -> None:
        work, other = self.add(RED, GREEN), self.add(BLUE)
        base = [{"asset_id": page["asset_id"], "turn": 0} for page in self.pages(work)]
        foreign = {"asset_id": self.pages(other)[0]["asset_id"], "turn": 0}
        for wanted in ([], None, [*base, foreign], [base[0], base[0]], [{**base[0], "turn": 45}], [{"turn": 0}], ["x"]):
            with self.subTest(wanted=wanted):
                self.refused(self.arrange(work, base, wanted), 400)
        self.refused(self.arrange(work, [*base, foreign], [foreign]), 409)
        self.assertEqual(len(self.pages(other)), 1)

    def test_an_import_takes_all_pages_or_none(self) -> None:
        first = self.upload_pdf(picture(), "a.jpg", "image/jpeg")["id"]
        pdf = self.upload_pdf(b"%PDF-1.4\n" + b"0" * 40)["id"]
        gone = self.upload_pdf(picture(BLUE), "b.jpg", "image/jpeg")["id"]
        self.ok(self.call("DELETE", f"/api/processing-items/{gone}", cookies=self.cookies, epoch=self.library_epoch()))
        for further, status in (([pdf], 400), ([first], 400), ([gone], 409), (["PI-" + "0" * 32], 404)):
            with self.subTest(status=status):
                self.refused(self.send("POST", f"/api/processing-items/{first}/import",
                                       {"page_items": [{"id": one, "revision": 0} for one in further]}), status)
        self.assertEqual(self.ok(self.get("/api/works")), [])

    def test_a_repeated_import_answers_only_for_all_its_pages(self) -> None:
        work = self.add(RED)
        first, second = (self.upload_pdf(picture(color), "a.jpg", "image/jpeg")["id"] for color in (GREEN, BLUE))
        both = lambda: self.send("POST", f"/api/processing-items/{first}/import", {"work_id": work, "page_items": [{"id": second, "revision": 0}]})
        self.ok(self.send("POST", f"/api/processing-items/{first}/import", {"work_id": work}))
        self.assertEqual(self.refused(both(), 409)["code"], "PROCESSING_ITEM_IMPORTED")
        self.ok(self.send("POST", f"/api/processing-items/{second}/import", {"work_id": work}))
        self.assertFalse(self.ok(both())["created"])
        self.assertEqual(len(self.pages(work)), 3)

    def test_the_work_of_another_member_on_a_further_page_is_kept(self) -> None:
        first, second = (self.upload_pdf(picture(color), "a.jpg", "image/jpeg")["id"] for color in (GREEN, BLUE))
        path = f"/api/processing-items/{second}"
        self.ok(self.send("PATCH", path, {"revision": 0, "title": "Letter of 1912"}))
        refused = self.refused(self.send("POST", f"/api/processing-items/{first}/import", {"page_items": [{"id": second, "revision": 0}]}), 409)
        self.assertEqual(refused["code"], "PROCESSING_PAGE_CHANGED")
        self.assertEqual(self.ok(self.get(path))["draft"]["title"], "Letter of 1912")
        self.assertEqual(self.ok(self.get("/api/works")), [])

    def test_a_source_has_a_limited_number_of_pages(self) -> None:
        work = self.add(RED, GREEN)
        item = self.upload_pdf(picture(BLUE), "c.jpg", "image/jpeg")["id"]
        more = self.upload_pdf(picture(RED), "d.jpg", "image/jpeg")["id"]
        with mock.patch.object(pictures, "PAGES_MAX", 3):
            refused = self.refused(self.send("POST", f"/api/processing-items/{item}/import",
                                             {"work_id": work, "page_items": [{"id": more, "revision": 0}]}), 409)
            self.assertEqual(refused["code"], "WORK_PAGES_FULL")
            self.assertEqual(len(self.pages(work)), 2)
            self.ok(self.send("POST", f"/api/processing-items/{item}/import", {"work_id": work}))
        self.assertEqual(len(self.pages(work)), 3)

    def test_every_member_stays_at_the_page_that_was_open(self) -> None:
        work = self.add(RED, GREEN, BLUE)
        first, second, third = base = [{"asset_id": page["asset_id"], "turn": 0} for page in self.pages(work)]
        colleague = self.user("Colleague", library=self.lib, role="reader")
        place = lambda asset, page: self.sql(
            "INSERT INTO prks.reading_places (library_id, asset_id, user_id, page, read_at) SELECT library_id, id, %s, %s, now()"
            " FROM prks.assets WHERE id = %s", (colleague, page, asset["asset_id"]))
        places = lambda: [(row["asset_id"], row["page"]) for row in self.sql("SELECT asset_id, page FROM prks.reading_places")]
        place(first, 1)
        # A device that did not know the new first page yet.
        place(second, 3)
        steps: list[Any] = []
        read_at = lambda: self.sql("SELECT max(read_at) AS at FROM prks.reading_places")[0]["at"]
        for now, wanted, kept in ((base, [second, third, first], (second, 3)), ([second, third, first], [second, first, third], (second, 2)),
                                  ([second, first, third], [first, third], (first, 1)), ([first, third], [third], (third, 1))):
            self.ok(self.arrange(work, now, wanted))
            self.assertEqual(places(), [(kept[0]["asset_id"], kept[1])])
            # A browser that knows the old number takes the new one.
            steps.append(read_at())
        self.assertEqual([after - before for before, after in zip(steps, steps[1:])], [timedelta(microseconds=1)] * 3)

    def test_a_browser_with_the_old_order_keeps_the_picture_that_it_shows(self) -> None:
        work = self.add(RED, GREEN, BLUE)
        first, second, third = base = [{"asset_id": page["asset_id"], "turn": 0} for page in self.pages(work)]
        keep = lambda one, page: self.send(
            "PUT", f"/api/assets/{one['asset_id']}/reading-place", {"user_id": self.owner, "page": page, "age_ms": 0})
        place = lambda: self.ok(self.get(f"/api/works/{work}"))["reading_place"]
        self.ok(self.arrange(work, base, [third, first, second]))
        kept = self.ok(keep(second, 2))
        self.assertEqual((kept["page"], place()), (3, kept))
        self.ok(self.arrange(work, [third, first, second], [second, third]))
        self.assertEqual(self.ok(keep(third, 3))["page"], 2)
        self.assertEqual(place()["page"], 2)
        self.refused(keep(first, 1), 404)
        self.assertEqual(place()["page"], 2)

    def test_a_place_waits_for_the_arrangement_that_is_on_its_way(self) -> None:
        work = self.add(RED, GREEN)
        first, second = base = [{"asset_id": page["asset_id"], "turn": 0} for page in self.pages(work)]
        follow, moving = reading_places.follow, threading.Event()

        def slow(*args: Any) -> None:
            follow(*args)
            moving.set()
            time.sleep(0.5)

        with mock.patch.object(reading_places, "follow", slow), ThreadPoolExecutor(1) as pool:
            arranged = pool.submit(self.arrange, work, base, [second, first])
            self.assertTrue(moving.wait(10))
            kept = self.ok(self.send("PUT", f"/api/assets/{second['asset_id']}/reading-place",
                                     {"user_id": self.owner, "page": 2, "age_ms": 0}))
            self.ok(arranged.result(10))
        self.assertEqual(kept["page"], 1)

    def test_an_answer_tells_that_it_is_newer(self) -> None:
        work = self.add(RED, GREEN)
        newest = lambda: max(page["changed"] for page in self.pages(work))
        before, base = newest(), [{"asset_id": page["asset_id"], "turn": 0} for page in self.pages(work)]
        self.ok(self.arrange(work, base, base[:1]))
        removed = newest()
        self.add(BLUE, work_id=work)
        self.assertTrue(before < removed < newest())

    def test_a_pdf_never_becomes_a_page(self) -> None:
        work = self.add(RED)
        pdf = self.upload_pdf(b"%PDF-1.4\n" + b"0" * 40)["id"]
        self.assertEqual(self.refused(self.send("POST", f"/api/processing-items/{pdf}/import", {"work_id": work}), 409)["code"],
                         "WORK_HAS_FILE")

    def test_the_file_of_a_deleted_page_goes_with_its_copies(self) -> None:
        work = self.add(RED, GREEN)
        base = [{"asset_id": page["asset_id"], "turn": 0} for page in self.pages(work)]
        names = [tiles_name(StorageKey(NAMESPACE_ASSET_OBJECTS, row["storage_locator"]))
                 for row in self.sql("SELECT a.storage_locator FROM prks.assets a JOIN prks.picture_pages p ON p.asset_id = a.id"
                                     " ORDER BY p.position")]
        there = lambda: [os.path.exists(os.path.join(require(self.storage).thumbs_dir, name)) for name in names]
        self.assertEqual(there(), [True, True])
        self.ok(self.arrange(work, base, base[:1]))
        lifecycle.retry_claims(self.db, LocalFilesystemStorage.for_config(require(self.storage)))
        self.assertEqual(there(), [True, False])
        self.refused(self.get(f"/api/assets/{base[1]['asset_id']}/picture"), 404)

    def test_another_library_reaches_no_picture(self) -> None:
        work = self.add(RED, GREEN)
        base = [{"asset_id": page["asset_id"], "turn": 0} for page in self.pages(work)]
        other = provision_actor(self.db, name="Other").context
        self.assertIsNone(pictures.stored_name(self.db, other, base[0]["asset_id"]))
        self.assertIsNone(pictures.cover(self.db, other, work))
        there = self.sql("SELECT id FROM prks.manifestations")[0]["id"]
        self.assertEqual(library_query(self.db, other, lambda scope: pictures.pages_of(scope, there)), [])
        self.sql("UPDATE prks.picture_pages SET updated_at = '2099-01-01'")
        self.assertFalse(str(library_overview(self.db, other)["library"]["changed_at"]).startswith("2099"))
        ids = [page["asset_id"] for page in base]
        held = self.sql("SELECT id FROM prks.manifestations")[0]["id"]
        self.sql("INSERT INTO prks.reading_places (library_id, asset_id, user_id, page, read_at)"
                 " SELECT library_id, id, %s, 2, now() FROM prks.assets", (self.owner,))
        self.assertEqual(library_query(self.db, other, lambda scope: pictures.room(scope, held, 1)), 0)
        library_command(self.db, other, Capability.EDIT_LIBRARY, lambda scope: reading_places.follow(scope, ids[0], ids[1], [1, 1]))
        self.assertEqual(self.sql("SELECT DISTINCT page, count(*) OVER () AS n FROM prks.reading_places"), [{"page": 2, "n": 2}])
        before = self.ok(self.get(f"/api/works/{work}"))
        page = commands.ManagedFile(storage_locator="a.png", sha256="0" * 64, byte_size=1, media_format="png")
        self.assertEqual(library_command(self.db, other, Capability.EDIT_LIBRARY, lambda scope: commands.add_pages(
            scope, work, [("AS-" + "0" * 32, page)], mock.Mock())), commands.WORK_NOT_FOUND)
        self.assertEqual(self.ok(self.get(f"/api/works/{work}")), before)
        with self.assertRaises(pictures.NoSuchPictures):
            pictures.arrange(self.db, other, work, [{**page, "changed": 1} for page in base], base[:1])
        self.assertEqual(len(self.pages(work)), 2)


class CopiesTests(PicturesTestCase):
    def test_a_viewer_gets_the_tiles_of_every_size(self) -> None:
        path = f"/api/assets/{self.pages(self.add(RED))[0]['asset_id']}/picture"
        self.assertEqual(self.ok(self.get(path)), {"width": 1300, "height": 700, "tile": 512, "tile_height": 512, "scales": [1, 2, 4], "frames": 1,
                                                      "place": "none", "has_copy": False})
        first, last = self.image(f"{path}/0/0/0"), self.image(f"{path}/0/2/1")
        self.assertEqual((first.size, last.size), ((512, 512), (276, 188)))
        self.assertTrue(near(first.getpixel((10, 10)), RED) and near(last.getpixel((10, 10)), WHITE))
        self.assertEqual(self.image(f"{path}/2/0/0").size, (325, 175))
        for outside in ("0/3/0", "0/0/2", "3/0/0", "0/-1/0", "x/0/0"):
            with self.subTest(outside=outside):
                self.refused(self.get(f"{path}/{outside}"), 404)

    def test_the_small_copy_and_the_card_follow_the_turn(self) -> None:
        work = self.add(RED)
        page = {"asset_id": self.pages(work)[0]["asset_id"], "turn": 0}
        self.assertTrue(near(self.image(f"/api/works/{work}/thumbnail").getpixel((5, 5)), RED))
        self.ok(self.arrange(work, [page], [{**page, "turn": 90}]))
        turned = self.image(f"/api/works/{work}/thumbnail")
        self.assertLess(turned.width, turned.height)
        self.assertTrue(near(turned.getpixel((turned.width - 5, 5)), RED))
        self.assertEqual(self.image(f"/api/assets/{page['asset_id']}/picture/small?turn=90").size, turned.size)
        self.refused(self.get(f"/api/assets/{page['asset_id']}/picture/small?turn=45"), 400)

    def test_a_lost_copy_is_made_again(self) -> None:
        asset = self.pages(self.add(RED))[0]["asset_id"]
        for name in os.listdir(require(self.storage).thumbs_dir):
            os.remove(os.path.join(require(self.storage).thumbs_dir, name))
        self.assertEqual(self.ok(self.get(f"/api/assets/{asset}/picture"))["width"], 1300)

    def test_every_format_is_shown_and_stays_as_it_was(self) -> None:
        with open(HEIC, "rb") as photo:
            files = {"heic": photo.read()}
        files |= {"jpg": picture(), "png": picture(format="PNG"), "webp": picture(format="WEBP"), "gif": picture(format="GIF"),
                  "bmp": picture(format="BMP"), "avif": picture(format="AVIF"), "tif": picture(format="TIFF")}
        self.assertEqual(files.keys(), media_files.PICTURES.keys())
        for name, data in files.items():
            with self.subTest(name=name):
                item = self.upload_pdf(data, f"a.{name}", media_files.PICTURES[name])
                self.assertEqual((item["media_format"], item["draft"]["doc_type"]), (name, "misc"))
                shown = self.image(f"/api/processing-items/{item['id']}/thumbnail")
                self.assertTrue(near(shown.getpixel((5, 5)), RED), shown.getpixel((5, 5)))
                self.refused(self.get(f"/api/processing-items/{item['id']}/sound"), 404)
                self.refused(self.get(f"/api/processing-items/{item['id']}/pdf"), 404)

    def test_the_way_up_that_a_phone_wrote_is_kept(self) -> None:
        exif = Image.Exif()
        exif[0x0112] = 6
        item = self.upload_pdf(picture(exif=exif), "phone.jpg", "image/jpeg")
        shown = self.image(f"/api/processing-items/{item['id']}/thumbnail")
        self.assertTrue(near(shown.getpixel((shown.width - 5, 5)), RED))

    def asset(self, item: dict[str, Any]) -> str:
        work = self.send("POST", f"/api/processing-items/{item['id']}/import", {}).body["work_id"]
        return self.pages(work)[0]["asset_id"]

    def place(self, asset: str) -> tuple[str, bool]:
        size = self.ok(self.get(f"/api/assets/{asset}/picture"))
        return size["place"], size["has_copy"]

    def test_a_place_in_a_later_picture_of_the_file_is_told(self) -> None:
        first, second = (Image.new("RGB", (60, 40), color) for color in (RED, (0, 0, 255)))
        second.encoderinfo = {"tiffinfo": {700: XMP}}
        original = io.BytesIO()
        first.save(original, format="TIFF", save_all=True, append_images=[second])
        asset = self.asset(self.upload_pdf(original.getvalue(), "scan.tif", "image/tiff"))
        self.assertEqual(self.place(asset), ("held", True))
        self.assertTrue(near(self.image(f"/api/assets/{asset}/picture/copy").getpixel((5, 5)), RED))

    def test_a_place_that_an_animation_can_hold_behind_its_first_frame_is_told(self) -> None:
        data = io.BytesIO()
        Image.new("RGB", (60, 40), RED).save(data, format="PNG", save_all=True, append_images=[Image.new("RGB", (60, 40), BLUE)])
        whole = data.getvalue()
        end = whole.rindex(b"IEND") - 4

        def chunk(kind: bytes, content: bytes) -> bytes:
            return len(content).to_bytes(4, "big") + kind + content + zlib.crc32(kind + content).to_bytes(4, "big")

        for kind, content, place in ((b"iTXt", b"XML:com.adobe.xmp\0\0\0\0\0" + XMP, "unknown"), (b"eXIf", b"Exif", "unknown"),
                                     (b"tEXt", b"Comment\0XML:com.adobe.xmp", "none")):
            with self.subTest(kind=kind):
                late = whole[:end] + chunk(kind, content) + whole[end:]
                self.assertEqual(self.place(self.asset(self.upload_pdf(late, "moves.png", "image/png"))), (place, place == "unknown"))

    def test_a_place_in_the_part_of_the_description_that_is_not_read_is_told(self) -> None:
        more = b'<x:xmpmeta xmlns:x="adobe:ns:meta/" xmpNote:HasExtendedXMP="' + b"A" * 32 + b'"></x:xmpmeta>'
        asset = self.asset(self.upload_pdf(picture(xmp=more), "phone.jpg", "image/jpeg"))
        self.assertEqual(self.place(asset), ("unknown", True))

    def test_the_name_of_a_place_is_a_place(self) -> None:
        def described(body: bytes) -> bytes:
            return picture(xmp=b'<x:xmpmeta xmlns:x="adobe:ns:meta/">' + body + b"</x:xmpmeta>")

        def iptc(field: int, text: bytes) -> bytes:
            data = bytes((0x1C, 2, field)) + len(text).to_bytes(2, "big") + text
            block = b"Photoshop 3.0\0" + b"8BIM\x04\x04\0\0" + len(data).to_bytes(4, "big") + data + b"\0" * (len(data) % 2)
            plain = picture()
            return plain[:2] + b"\xff\xed" + (len(block) + 2).to_bytes(2, "big") + block + plain[2:]

        for name, data, place in (
            ("created", described(b"<ext:LocationCreated><ext:City>Oslo</ext:City></ext:LocationCreated>"), "held"),
            ("attribute", described(b'<rdf:Description photoshop:City="Oslo"/>'), "held"),
            ("author", described(b"<core:CiAdrCity>Oslo</core:CiAdrCity>"), "none"),
            ("iptc city", iptc(90, b"Oslo"), "held"),
            ("iptc title", iptc(5, b"Tide"), "none"),
        ):
            with self.subTest(name=name):
                self.assertEqual(self.place(self.asset(self.upload_pdf(data, "phone.jpg", "image/jpeg"))), (place, place == "held"))

    def test_the_copy_is_sent_in_parts(self) -> None:
        noise = Image.effect_noise((2000, 1500), 120).convert("RGB")
        data = io.BytesIO()
        noise.save(data, format="JPEG", quality=95, xmp=XMP)
        asset = self.asset(self.upload_pdf(data.getvalue(), "noise.jpg", "image/jpeg"))
        read: list[int] = []

        class Counted(io.BufferedReader):
            def read(self, size: Optional[int] = -1, /) -> bytes:
                data = super().read(size)
                read.append(len(data))
                return data

        opened = picture_cache.open_tiles

        def counted(*args: Any) -> Any:
            tiles = opened(*args)
            assert tiles is not None
            tiles.close()
            return Counted(io.FileIO(tiles.name))

        with mock.patch.object(picture_cache, "open_tiles", counted):
            copy = self.get(f"/api/assets/{asset}/picture/copy")
        self.assertGreater(len(copy.raw), 2 * CHUNK_BYTES)
        self.assertEqual(copy.header("Content-Length"), [str(len(copy.raw))])
        self.assertLessEqual(max(read), CHUNK_BYTES)
        self.assertEqual(Image.open(io.BytesIO(copy.raw)).size, noise.size)

    def test_a_picture_too_long_for_a_jpeg_is_shown_without_a_copy(self) -> None:
        exif = Image.Exif()
        exif[0x0110] = "A scanner"
        exif.get_ifd(0x8825).update({1: "N", 2: (45.0, 19.0, 37.0)})
        for width, copy in ((65_500, True), (65_501, False)):
            with self.subTest(width=width):
                data = io.BytesIO()
                Image.new("L", (width, 8)).save(data, format="PNG", exif=exif)
                self.assertEqual(self.place(self.asset(self.upload_pdf(data.getvalue(), "long.png", "image/png"))), ("held", copy))

    def test_a_photo_that_holds_its_place_has_a_copy_without_it(self) -> None:
        exif = Image.Exif()
        exif[0x0110] = "A phone"
        exif[0x0112] = 6
        exif.get_ifd(0x8825).update({1: "N", 2: (45.0, 19.0, 37.0), 3: "E", 4: (14.0, 26.0, 32.0)})
        size = Image.open(io.BytesIO(picture())).size
        copies: tuple[tuple[str, dict[str, Any]], ...] = (
            ("exif", {"exif": exif, "comment": b"45.327, 14.442"}), ("xmp", {"xmp": XMP}))
        for name, more in copies:
            with self.subTest(name=name):
                original = picture(**more)
                asset = self.asset(self.upload_pdf(original, f"{name}.jpg", "image/jpeg"))
                self.assertEqual(self.place(asset), ("held", True))
                copy = self.image(f"/api/assets/{asset}/picture/copy")
                self.assertEqual(copy.size, size[::-1] if name == "exif" else size)
                self.assertEqual((dict(copy.getexif()), set(copy.info) - {"jfif", "jfif_version", "jfif_unit", "jfif_density"}), ({}, set()))
        plain = self.asset(self.upload_pdf(picture(), "plain.jpg", "image/jpeg"))
        self.assertEqual(self.place(plain), ("none", False))
        self.refused(self.get(f"/api/assets/{plain}/picture/copy"), 404)

    def test_a_gray_scan_keeps_its_contrast(self) -> None:
        black, half = (0, 0, 0), (128, 128, 128)
        for mode, dark, light, expected in (
                ("I;16", 100, 200, (black, WHITE)), ("I;16", 0, 65535, (black, WHITE)), ("I;16", 0, 32768, (black, half)),
                ("I;12", 0, 4095, (black, WHITE)), ("I;12", 2048, 4095, (half, WHITE)),
                ("F", -2, 3, (black, WHITE)), ("F", 200, 1800, (black, WHITE)), ("F", 70000, 90000, (black, WHITE))):
            with self.subTest(mode=mode, dark=dark):
                item = self.upload_pdf(gray_tiff(mode, dark, light), "scan.tif", "image/tiff")
                shown = self.image(f"/api/processing-items/{item['id']}/thumbnail").convert("RGB")
                seen = shown.getpixel((5, 20)), shown.getpixel((shown.width - 5, 20))
                self.assertTrue(all(map(near, seen, expected)), seen)

    def test_a_file_with_several_pictures_says_so(self) -> None:
        more = [Image.new("RGB", (60, 40)) for _ in range(2)]
        data = picture(size=(60, 40), format="TIFF", save_all=True, append_images=more)
        item = self.upload_pdf(data, "scan.tif", "image/tiff")
        work = self.send("POST", f"/api/processing-items/{item['id']}/import", {}).body["work_id"]
        self.assertEqual(self.ok(self.get(f"/api/assets/{self.pages(work)[0]['asset_id']}/picture"))["frames"], 3)

    def test_what_is_no_whole_picture_is_refused(self) -> None:
        whole = picture()
        for data, content_type, status, code in (
                (whole, "image/png", 415, "PROCESSING_NOT_THE_PICTURE"), (whole[:3000], "image/jpeg", 422, "PROCESSING_PICTURE_UNREADABLE"),
                (whole[:4] + b"0" * 400, "image/jpeg", 422, "PROCESSING_PICTURE_UNREADABLE"),
                (b"<svg/>" + b" " * 40, "image/svg+xml", 415, "unsupported_media_type")):
            with self.subTest(code=code):
                self.assertEqual(self.upload_pdf(data, "a", content_type, status=status)["code"], code)
        with mock.patch("backend.media.picture_tiles.build_bounded", return_value=picture_tiles.UNAVAILABLE):
            self.assertEqual(self.upload_pdf(whole, "a", "image/jpeg", status=503)["code"], "PROCESSING_PICTURE_NOT_CHECKED")
        self.assertEqual(self.ok(self.get("/api/processing-items"))["items"], [])
        with mock.patch.object(restricted_process, "_memory_budget", lambda: restricted_process.MemoryBudget(160 * 2**20)):
            self.assertEqual(self.upload_pdf(picture(size=(6000, 6000)), "a", "image/jpeg", status=422)["code"], "PROCESSING_PICTURE_NO_MEMORY")
        self.assertEqual(self.sql("SELECT count(*) AS n FROM prks.object_cleanup_claims")[0]["n"], 4)
