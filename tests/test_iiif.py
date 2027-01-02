"""Manuscripts and maps of libraries (IIIF, #2373): what a manifest says, and which address each part of a page has."""

from __future__ import annotations

import copy
import io
import json
import unittest
from dataclasses import replace
from typing import Any
from unittest import mock

from PIL import Image, ImageOps

from backend.domain.works import iiif_images, iiif_manifest, iiif_sources
from backend.runtime import outbound, security_events
from tests.iiif_library import FREE, HITS, HOST, INFO, MANIFEST, SIDE, Library, library, manifest2, manifest3


def _picture(version: int = 3, **more: Any) -> iiif_images.Picture:
    return iiif_images.Picture(HOST + "/image/1", version, *SIDE, **more)


class ManifestTests(unittest.TestCase):
    def test_version_3(self) -> None:
        found = iiif_manifest.read(manifest3())
        self.assertEqual(found.fields, {
            "title": "Book of Hours", "author_text": "Hugo, von Sankt Victor", "year": "around 1420", "location": "Bruges",
            "doc_type": "archival"})
        self.assertEqual((found.holder, found.shelfmark, found.rights_note), ("Example Library", "MS 7", "Example Library, MS 7"))
        self.assertEqual((found.homepage, found.search, found.search_version), (HOST + "/ms-7", HOST + "/ms-7/search", 2))
        self.assertTrue(iiif_manifest.free(found.rights_url))
        self.assertEqual([page.name for page in found.pages], ["1r", "1v", "2r"])
        self.assertEqual(found.pages[1], iiif_manifest.Page(
            name="1v", image=HOST + "/image/2", version=3, width=2600, height=3900, small="", canvas=HOST + "/canvas/2",
            canvas_width=5200, canvas_height=7800))

    def test_version_2(self) -> None:
        found = iiif_manifest.read(manifest2())
        self.assertEqual(found.fields, {"title": "Atlas (Clm 5)", "year": "1688", "doc_type": "archival"})
        self.assertEqual((found.holder, found.homepage, found.search_version), ("Old State Library", "https://library.example/atlas", 1))
        self.assertFalse(iiif_manifest.free(found.rights_url))
        self.assertEqual([(page.name, page.image, page.version) for page in found.pages],
                         [("1", HOST + "/image/1", 2), ("2", HOST + "/image/2", 2)])

    def test_a_time_that_is_no_year_keeps_its_words_and_an_imprint_gives_only_the_year(self) -> None:
        for said, year in (("s. XV", ""), ("1420-1450", "1420-1450"), ("Murnau : Lux, [1951]", "1951"), ("1420", "1420")):
            with self.subTest(said=said):
                manifest = manifest2()
                manifest["metadata"] = [{"label": "Date", "value": said}]
                self.assertEqual(iiif_manifest.read(manifest).fields.get("year", ""), year)

    def test_a_plain_picture_without_a_service_is_a_page_when_its_size_is_known(self) -> None:
        manifest = manifest3(2)
        for item in manifest["items"]:
            del item["items"][0]["items"][0]["body"]["service"]
        body = manifest["items"][1]["items"][0]["items"][0]["body"]
        del body["width"], manifest["items"][1]["width"]
        (page,) = iiif_manifest.read(manifest).pages
        self.assertEqual((page.version, page.image), (0, HOST + "/image/1/full/max/0/default.jpg"))

    def test_the_size_of_a_page_is_not_taken_for_the_one_of_its_picture(self) -> None:
        manifest = manifest3(1)
        del manifest["items"][0]["items"][0]["items"][0]["body"]["height"]
        (page,) = iiif_manifest.read(manifest).pages
        self.assertEqual((page.width, page.height, page.canvas_width, page.canvas_height), (0, 0, 5200, 7800))
        other = Library()
        other.info = {**INFO, "width": 400, "height": 600}
        with library(other):
            found = iiif_images.small(iiif_images.Picture(page.image, page.version, page.width, page.height), 0)
        self.assertTrue(found.original)

    def test_a_text_that_postgresql_cannot_store_is_left_out(self) -> None:
        manifest = manifest3(1)
        manifest["provider"][0]["label"] = {"en": ["Example\0Library"]}
        manifest["requiredStatement"]["value"] = {"@value": "Terms\0"}
        manifest["items"][0]["label"] = "1\0r"
        found = iiif_manifest.read(manifest)
        self.assertEqual((found.holder, found.rights_note, found.pages[0].name), ("", "", "1"))

    def test_a_place_without_a_picture_is_counted_and_the_other_pages_keep_their_numbers(self) -> None:
        manifest = manifest3(3)
        for item in manifest["items"]:
            del item["label"]
        manifest["items"][1]["items"] = [{"type": "AnnotationPage", "id": HOST + "/annotations/2"}]
        found = iiif_manifest.read(manifest)
        self.assertEqual(([page.name for page in found.pages], found.left_out), (["1", "3"], 1))
        self.assertEqual(iiif_manifest.read(manifest3()).left_out, 0)

    def test_a_picture_that_fills_only_a_part_of_its_page_is_no_page(self) -> None:
        canvas = HOST + "/canvas/1"
        for target, pages in (
                (canvas, 1), (canvas + "#xywh=0,0,5200,7800", 1), (canvas + "#xywh=pixel:10,0,5180,7800", 1), (canvas + "#xywh=percent:0,0,100,100", 1),
                ({"type": "SpecificResource", "source": canvas}, 1),
                ({"source": canvas, "selector": {"type": "FragmentSelector", "value": "xywh=0,0,2600,7800"}}, 0),
                ({"source": canvas, "selector": {"type": "SvgSelector", "value": "<svg/>"}}, 0),
                (canvas + "#xywh=0,0,2600,7800", 0), (canvas + "#xywh=0,0,10400,7800", 0), (canvas + "#xywh=percent:0,0,100,150", 0),
                (canvas + "#xywh=0,0,5250,7850", 1), (canvas + "#xywh=percent:50,0,50,100", 0), (canvas + "#t=1", 0)):
            manifest = manifest3(2)
            manifest["items"][0]["items"][0]["items"][0]["target"] = target
            with self.subTest(target=target):
                found = iiif_manifest.read(manifest)
                self.assertEqual((len(found.pages), found.left_out), (1 + pages, 1 - pages))
        halves = manifest3(1)
        painted = halves["items"][0]["items"][0]["items"]
        painted.insert(0, {**painted[0], "target": canvas + "#xywh=0,0,2600,7800", "body": {**painted[0]["body"], "service": []}})
        painted[1]["target"] = canvas
        self.assertEqual([page.image for page in iiif_manifest.read(halves).pages], [HOST + "/image/1"])

    def test_a_page_that_shows_only_a_part_of_a_picture_is_no_page(self) -> None:
        full = {"type": "ImageApiSelector", "region": "full", "size": "max", "rotation": "0"}
        for selector, pages in (
                (None, 1), (full, 1), ([full], 1), ({"type": "ImageApiSelector"}, 1),
                ({**full, "region": "1000,0,1000,1000"}, 0), ({**full, "rotation": "90"}, 0), ({**full, "rotation": "!0"}, 0),
                ({"type": "FragmentSelector", "value": "xywh=1000,0,1000,1000"}, 0), ({"type": "SvgSelector"}, 0), ("part", 0)):
            with self.subTest(selector=selector):
                manifest = manifest3(2)
                annotation = manifest["items"][0]["items"][0]["items"][0]
                annotation["body"] = {"type": "SpecificResource", "source": annotation["body"], **({"selector": selector} if selector else {})}
                found = iiif_manifest.read(manifest)
                self.assertEqual((len(found.pages), found.left_out), (1 + pages, 1 - pages))

    def test_the_terms_of_a_page_count_beside_those_of_its_source(self) -> None:
        closed = "http://rightsstatements.org/vocab/InC/1.0/"

        def kept(source: object, place: str, terms: object) -> list[bool]:
            manifest = manifest3(2)
            manifest["rights"] = source
            canvas = manifest["items"][0]
            annotation = canvas["items"][0]["items"][0]
            around: dict[str, Any] = {"type": "SpecificResource", "source": {"type": "Choice", "items": [annotation["body"]]}}
            {"canvas": canvas, "annotation": annotation, "body": annotation["body"], "around": around,
             "choice": around["source"]}[place]["rights"] = terms
            if place in ("around", "choice"):
                annotation["body"] = around
            found = iiif_manifest.read(manifest)
            return [iiif_manifest.may_keep(found.rights_url, page.rights) for page in found.pages]

        for source, place, terms, expected in (
                (FREE, "canvas", closed, [False, True]), (FREE, "annotation", closed, [False, True]), (FREE, "body", closed, [False, True]),
                (FREE, "around", closed, [False, True]), (FREE, "choice", closed, [False, True]), (FREE, "around", FREE, [True, True]),
                (FREE, "body", FREE, [True, True]), (FREE, "canvas", "Ask us\0 first", [False, True]), (FREE, "canvas", {"note": 1}, [False, True]),
                (FREE, "body", [FREE, closed], [False, True]), (None, "canvas", FREE, [True, False]), (closed, "canvas", FREE, [False, False]),
                ("Ask us first", "canvas", FREE, [False, False]), ([FREE, "Ask us first"], "canvas", FREE, [False, False])):
            with self.subTest(source=source, place=place, terms=terms):
                self.assertEqual(kept(source, place, terms), expected)

    def test_what_is_no_source_with_pages_is_refused(self) -> None:
        empty = manifest3()
        empty["items"] = [{"type": "Canvas", "items": [{"items": [{"body": {"type": "Sound", "id": HOST + "/a.mp3"}}]}]}]
        for raw, code in (({"type": "Collection"}, "IIIF_COLLECTION"), ({"@type": "sc:Collection"}, "IIIF_COLLECTION"),
                          ([], "IIIF_NOT_A_MANIFEST"), ({"type": "Canvas"}, "IIIF_NOT_A_MANIFEST"), (empty, "IIIF_NO_PAGES"),
                          (manifest3(iiif_manifest.PAGES_MAX + 1), "IIIF_TOO_MANY_PAGES")):
            with self.subTest(code=code), self.assertRaises(iiif_manifest.NotAManifest) as refused:
                iiif_manifest.read(raw)
            self.assertEqual(refused.exception.code, code)

    def test_an_address_that_prks_may_not_visit_is_no_page(self) -> None:
        for address in ("https://127.0.0.1/x", "https://localhost/x", "ftp://library.example/x", "https://u:p@library.example/x",
                        "https://library.example:8443/x", "https://library.example/" + "a" * 3000):
            with self.subTest(address=address[:40]):
                manifest = manifest3(1)
                body = manifest["items"][0]["items"][0]["items"][0]["body"]
                body["id"] = body["service"][0]["id"] = address
                with self.assertRaises(iiif_manifest.NotAManifest):
                    iiif_manifest.read(manifest)

    def test_fields_of_another_shape_never_break_the_reading(self) -> None:
        strange: list[Any] = [None, 5, "x", [], {}, [None], {"a": 5}, [[["x"]]], True]
        for name in manifest3():
            if name in ("type", "items"):
                continue
            for value in strange:
                with self.subTest(name=name, value=value):
                    self.assertEqual(len(iiif_manifest.read({**manifest3(), name: value}).pages), 3)
        canvas = manifest3(1)["items"][0]
        for name in canvas:
            for value in strange:
                manifest = manifest3(2)
                manifest["items"][0] = {**copy.deepcopy(canvas), name: value}
                with self.subTest(canvas=name, value=value):
                    self.assertGreaterEqual(len(iiif_manifest.read(manifest).pages), 1)

    def test_only_terms_that_let_anyone_keep_a_copy_are_free(self) -> None:
        for address, free in (
                ("https://creativecommons.org/licenses/by-nc/4.0/", True), ("http://rightsstatements.org/vocab/NoC-US/1.0/", True),
                ("http://creativecommons.org/licenses/by-sa/3.0/de/", True), ("https://creativecommons.org/publicdomain/zero/1.0/deed.de", True),
                ("https://creativecommons.org/licenses/by/4.0/legalcode", True), ("https://creativecommons.org/licenses/unknown/1.0/", False),
                ("https://creativecommons.org/licenses/by/9.0/", False), ("https://creativecommons.org/licenses/", False),
                ("https://creativecommons.org/licenses/by/4.0/../../unknown/", False), ("https://creativecommons.org/publicdomain/mark/2.0/", False),
                ("http://rightsstatements.org/vocab/NoC-CR/1.0/", False), ("http://rightsstatements.org/vocab/InC/1.0/", False),
                ("https://creativecommons.org.evil.example/licenses/by/4.0/", False), ("https://library.example/terms", False), ("", False)):
            with self.subTest(address=address):
                self.assertIs(iiif_manifest.free(address), free)


class HitsTests(unittest.TestCase):
    def test_version_2_names_the_words_around(self) -> None:
        first, other = iiif_manifest.read_hits(HITS, 2)
        self.assertEqual(first, iiif_manifest.Hit(HOST + "/canvas/2", "in ", "arca", " Noe", (520.0, 780.0, 1040.0, 390.0)))
        self.assertEqual((other.before, other.match), ("", "arca"))

    def test_version_1(self) -> None:
        answer = {"@type": "sc:AnnotationList", "within": {"next": HOST + "/more"},
                  "resources": [{"@id": "a", "resource": {"chars": "Noe"}, "on": HOST + "/canvas/1#xywh=1,2,3,4"},
                                {"@id": "b", "resource": {"chars": "whole"}, "on": {"full": HOST + "/canvas/3"}}, None],
                  "hits": [{"annotations": ["a"], "match": "Noe", "before": "arca ", "after": " filius"}]}
        hits = iiif_manifest.read_hits(answer, 1)
        self.assertEqual([(hit.canvas, hit.before, hit.match, hit.after, hit.box) for hit in hits], [
            (HOST + "/canvas/1", "arca ", "Noe", " filius", (1.0, 2.0, 3.0, 4.0)), (HOST + "/canvas/3", "", "whole", "", None)])
        self.assertTrue(iiif_manifest.has_more(answer))


class AddressTests(unittest.TestCase):
    def test_an_address_of_a_viewer_names_the_manifest(self) -> None:
        for typed in (MANIFEST, " http://library.example/ms-7/manifest ", "https://viewer.example/?x=1&manifest=" + MANIFEST,
                      "https://viewer.example/uv.html#?manifest=https%3A%2F%2Flibrary.example%2Fms-7%2Fmanifest&c=0",
                      "https://viewer.example/?iiif-content=" + MANIFEST):
            with self.subTest(typed=typed):
                self.assertEqual(iiif_sources.manifest_address(typed), MANIFEST)
        for typed in ("", "MS 7", "https://10.0.0.1/manifest", "https://viewer.example/?manifest=https://localhost/m", "file:///etc/passwd"):
            with self.subTest(typed=typed), self.assertRaises(ValueError):
                iiif_sources.manifest_address(typed)

    def test_the_tiles_cover_the_picture_and_nothing_else(self) -> None:
        size = iiif_images.read_info(INFO, 3)
        self.assertEqual((size.tile, size.tile_height, size.scales), (1024, 1024, (1, 2, 4)))
        address = lambda *at: iiif_images.tile_address(_picture(), size, *at)  # noqa: E731
        self.assertEqual(address(0, 2, 3), HOST + "/image/1/2048,3072,552,828/552,828/0/default.jpg")
        self.assertEqual(address(1, 1, 1), HOST + "/image/1/2048,2048,552,1852/276,926/0/default.jpg")
        self.assertEqual(address(2, 0, 0), HOST + "/image/1/full/650,975/0/default.jpg")
        for outside in ((0, 3, 0), (0, 0, 4), (3, 0, 0), (-1, 0, 0), (0, -1, 0)):
            with self.subTest(outside=outside):
                self.assertIsNone(address(*outside))

    def test_each_version_has_its_own_words(self) -> None:
        old = iiif_images.read_info({"width": 900, "height": 600, "profile": "http://library.stanford.edu/iiif/image-api/1.1/compliance.html#level1"}, 1)
        self.assertEqual(iiif_images.tile_address(_picture(1), old, 0, 1, 1), HOST + "/image/1/512,512,388,88/388,/0/native.jpg")
        middle = iiif_images.read_info({"width": 900, "height": 600, "profile": ["http://iiif.io/api/image/2/level2.json", {}],
                                        "tiles": [{"width": 1024, "scaleFactors": [1]}]}, 2)
        self.assertEqual(iiif_images.tile_address(_picture(2), middle, 0, 0, 0), HOST + "/image/1/full/full/0/default.jpg")

    def test_no_picture_is_larger_than_the_service_makes(self) -> None:
        big = {"width": 6000, "height": 8000, "profile": "level2"}
        beside = {"tiles": [{"width": 1024, "scaleFactors": [1, 2]}]}
        for version, info, side in ((3, {**big, "maxWidth": 256}, 256), (3, {**big, "maxWidth": 900, "maxHeight": 300, **beside}, 300),
                                    (3, {**big, "maxArea": 90_000}, 300), (3, {**big, "maxWidth": 2000, **beside}, 1024),
                                    (2, {**big, "profile": ["http://iiif.io/api/image/2/level2.json", {"maxWidth": 200}]}, 200)):
            with self.subTest(info=info):
                size = iiif_images.read_info(info, version)
                self.assertEqual(size.tile, side)
                self.assertGreaterEqual(side * size.scales[-1], 8000)
                last = len(size.scales) - 1
                self.assertNotIn("/max/", iiif_images.tile_address(_picture(version), size, last, 0, 0) or "/max/")
        with self.assertRaises(iiif_images.Unavailable):
            iiif_images.read_info({**big, "maxWidth": 10}, 3)

    def test_a_service_that_cuts_nothing_gives_only_its_ready_tiles(self) -> None:
        ready = {**INFO, "profile": "level0"}
        wide = iiif_images.read_info({**ready, "tiles": [{"width": 512, "height": 256, "scaleFactors": [8, 1, 2, 2, 0, "4"]}]}, 3)
        self.assertEqual((wide.tile, wide.tile_height, wide.scales), (512, 256, (1, 2, 8)))
        self.assertEqual([iiif_images.tile_address(_picture(), wide, *at) for at in ((0, 5, 15), (1, 2, 7), (2, 0, 1), (2, 0, 2), (3, 0, 0))], [
            HOST + "/image/1/2560,3840,40,60/40,60/0/default.jpg", HOST + "/image/1/2048,3584,552,316/276,158/0/default.jpg",
            HOST + "/image/1/0,2048,2600,1852/325,232/0/default.jpg", None, None])
        none = iiif_images.read_info({**ready, "tiles": []}, 3)
        self.assertEqual((none.tile, none.tile_height, none.scales), (2600, 3900, (1,)))
        self.assertEqual(iiif_images.tile_address(_picture(), none, 0, 0, 0), HOST + "/image/1/full/max/0/default.jpg")

    def test_a_size_that_no_picture_has_is_no_answer(self) -> None:
        for info in ({}, [], None, {"width": 0, "height": 5}, {"width": "9", "height": 9}, {"width": 10**9, "height": 1}):
            with self.subTest(info=info), self.assertRaises(iiif_images.Unavailable):
                iiif_images.read_info(info, 2)


class AnswerTests(unittest.TestCase):
    def test_the_size_is_asked_for_once(self) -> None:
        with library() as other:
            for column in range(3):
                self.assertIsNotNone(iiif_images.tile(_picture(), 0, column, 0))
        self.assertEqual(sum(url.endswith("/info.json") for url in other.asked), 1)

    def test_only_a_whole_picture_of_a_known_kind_is_passed_on(self) -> None:
        url = HOST + "/image/1/full/650,975/0/default.jpg"
        jpeg = b"\xff\xd8\xff\xe0" + b"0" * 20
        for status, content_type, body in ((200, "image/jpeg", b"<script>alert(1)</script>"), (200, "text/html", jpeg),
                                           (200, "image/svg+xml", b"<svg/>"), (403, "image/jpeg", jpeg), (200, "image/jpeg", b""),
                                           (200, "image/jpeg", b"\xff\xd8\xff" + b"0" * 64)):
            other = Library()
            other.other[url] = (status, content_type, body)
            limit = mock.patch.object(iiif_images.TILES, "max_answer_bytes", 60)
            with self.subTest(status=status, content_type=content_type), library(other), limit, \
                    self.assertRaises(iiif_images.Unavailable):
                iiif_images.tile(_picture(), 2, 0, 0)

    def test_a_small_copy_needs_no_size_and_turns_at_the_library(self) -> None:
        with library() as other:
            iiif_images.small(_picture(), 90)
        self.assertEqual(other.asked, [HOST + "/image/1/full/400,600/90/default.jpg"])

    def test_a_library_that_makes_no_small_copy_gives_the_one_it_has(self) -> None:
        other = Library()
        other.info = {**INFO, "profile": "level0"}
        other.other[HOST + "/image/1/full/400,600/0/default.jpg"] = (400, "text/plain", b"no")
        with library(other):
            iiif_images.small(_picture(), 0)
            self.assertEqual(other.asked[-1], HOST + "/image/1/full/325,488/0/default.jpg")

    def test_a_small_copy_is_as_large_as_the_library_makes(self) -> None:
        other = Library()
        other.info = {**INFO, "maxWidth": 256}
        other.other[HOST + "/image/1/full/400,600/0/default.jpg"] = (400, "text/plain", b"no")
        with library(other):
            iiif_images.small(_picture(), 0)
        self.assertEqual(other.asked[-1], HOST + "/image/1/full/170,256/0/default.jpg")

    def test_a_page_that_its_library_does_not_turn_has_a_turned_small_copy(self) -> None:
        for picture, refused in ((_picture(), True), (iiif_images.Picture(HOST + "/image/1/full/max/0/default.jpg", 0, *SIDE), False)):
            other = Library()
            if refused:
                other.other[HOST + "/image/1/full/400,600/90/default.jpg"] = (400, "text/plain", b"no")
            with self.subTest(picture=picture), library(other):
                plain = Image.open(io.BytesIO(iiif_images.small(picture, 0).data))
                for turn in (90, 180, 270):
                    found = iiif_images.small(picture, turn)
                    shown = ImageOps.exif_transpose(Image.open(io.BytesIO(found.data)))
                    if turn != 90 and refused:
                        continue
                    self.assertEqual(found.original, not refused)
                    self.assertEqual(shown.tobytes(), plain.rotate(-turn, expand=True).tobytes())

    def test_a_turn_adds_to_the_one_that_the_picture_has(self) -> None:
        def jpeg(orientation: int) -> bytes:
            exif, out = Image.Exif(), io.BytesIO()
            exif[0x0112] = orientation
            Image.new("RGB", (8, 4)).save(out, "JPEG", exif=exif)
            return out.getvalue()

        seen = [Image.open(io.BytesIO(iiif_images.turned(jpeg(one), 90))).getexif()[0x0112] for one in (1, 6, 3, 8)]
        self.assertEqual(seen, [6, 3, 8, 1])
        for broken in (jpeg(2), jpeg(1)[:30], b"\xff\xd8\xff", b"\xff\xd8\xff\xe1\0\0" + b"\0" * 9):
            with self.subTest(broken=broken[:30]), self.assertRaises(iiif_images.Unavailable):
                iiif_images.turned(broken, 90)

    def test_a_small_copy_that_failed_is_not_asked_for_again(self) -> None:
        other = Library()
        address = HOST + "/image/1/full/400,600/0/default.jpg"
        other.other[address] = (503, "text/plain", b"busy")
        with library(other), self.assertRaises(iiif_images.Unavailable):
            iiif_images.small(_picture(), 0)
        self.assertEqual(other.asked.count(address), 1)

    def test_the_picture_in_its_full_size_is_named_as_the_original(self) -> None:
        picture, thumbnail = HOST + "/picture.jpg", HOST + "/thumbnail.jpg"
        jpeg = (200, "image/jpeg", b"\xff\xd8\xff" + b"0" * 64)
        other = Library()
        other.info = {**INFO, "profile": "level0", "sizes": [{"width": INFO["width"], "height": INFO["height"]}]}
        other.other.update({picture: jpeg, thumbnail: jpeg, HOST + "/image/1/full/400,600/0/default.jpg": (400, "text/plain", b"no")})
        plain = iiif_images.Picture(picture, 0, *SIDE)
        for asked, original in ((plain, True), (replace(plain, small=picture), True), (replace(plain, small=thumbnail), False),
                                (_picture(), True), (_picture(small=thumbnail), False),
                                (iiif_images.Picture(HOST + "/image/3", 3, 200, 300), True)):
            with self.subTest(asked=asked), library(other):
                self.assertEqual(iiif_images.small(asked, 0).original, original)

    def test_a_certificate_that_is_refused_is_recorded(self) -> None:
        import ssl
        import urllib.error

        broken = urllib.error.URLError(ssl.SSLCertVerificationError(1, "bad"))
        with mock.patch.object(outbound, "visit", side_effect=broken), mock.patch.object(security_events, "record") as record, \
                self.assertRaises(iiif_images.Unavailable):
            iiif_images.read_json(MANIFEST)
        self.assertEqual(record.call_args.kwargs, {"reason": "iiif_tls"})

    def test_a_text_that_is_no_json_is_no_answer(self) -> None:
        for body in (b"<html>", b"\xff\xfe", b"[" * 200_000, json.dumps(manifest3()).encode()[:-9]):
            other = Library()
            other.other[MANIFEST] = (200, "application/json", body)
            with self.subTest(body=body[:9]), library(other), self.assertRaises(iiif_images.Unavailable):
                iiif_images.read_json(MANIFEST)


if __name__ == "__main__":
    unittest.main()
