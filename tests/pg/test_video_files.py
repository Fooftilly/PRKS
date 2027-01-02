"""Own video files (#2369): from the upload to the player's bytes, the subtitles, the cover, the search and the citation."""

from __future__ import annotations

import io
import uuid
from typing import Any

from PIL import Image

from backend.domain.entity_ids import generate
from tests.pg.server_api_fixtures import ServerApiTestCase

FILM = b"\0\0\0\x20ftypisom" + bytes(range(256)) * 8
PASTED = "https://pasted.prks.invalid/"


def frame(color: tuple[int, int, int]) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (320, 180), color).save(out, format="PNG")
    return out.getvalue()


class VideoFileTests(ServerApiTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.work = self.create_pdf_work("Lecture", "", "a lecture.mp4", data=FILM, content_type="video/mp4")["id"]
        self.asset = self.shown()["primary_asset_id"]

    def shown(self) -> dict[str, Any]:
        return self.ok(self.get(f"/api/works/{self.work}"))

    def picture(self, color: tuple[int, int, int]) -> str:
        picture = uuid.uuid4().hex
        self.ok(self.call("PUT", f"/api/note-images/{picture}", body=frame(color), content_type="image/png",
                          cookies=self.cookies, epoch=self.library_epoch()))
        return picture

    def cover(self, picture: str, **more: Any):
        return self.send("PUT", f"/api/assets/{self.asset}/cover", {"picture_id": picture, **more})

    def test_a_video_is_a_source_of_its_own_kind(self) -> None:
        shown = self.shown()
        self.assertEqual((shown["source_kind"], shown["file_path"], shown["provider"], shown["doc_type"]),
                         ("video_file", "", None, "film"))
        self.assertEqual((shown["recording"]["format"], shown["recording"]["content_type"]), ("mp4", "video/mp4"))
        (stored,) = self.sql("SELECT kind, media_format, storage_locator FROM prks.assets")
        self.assertEqual((stored["kind"], stored["media_format"]), ("video_file", "mp4"))
        self.assertRegex(stored["storage_locator"], r"\.mp4$")
        self.assertEqual([row["title"] for row in self.ok(self.get("/api/search?q=!format%20video"))], ["Lecture"])

    def test_the_player_gets_any_part_of_the_file_under_its_type(self) -> None:
        url = self.shown()["recording"]["url"]
        part = self.get(url, headers=[("Range", "bytes=1000-1009")])
        self.assertEqual((part.status, part.raw, part.header("Content-Type")), (206, FILM[1000:1010], ["video/mp4"]))
        self.assertEqual(part.header("X-Content-Type-Options"), ["nosniff"])

    def test_the_server_takes_a_video_only_under_its_own_type(self) -> None:
        for data, content_type, code in (
                (FILM, "video/webm", "PROCESSING_NOT_THE_VIDEO"), (b"RIFF\x24\0\0\0AVI " + b"0" * 40, "video/mp4", "PROCESSING_NOT_THE_VIDEO"),
                (FILM, "video/x-msvideo", "unsupported_media_type")):
            with self.subTest(content_type=content_type):
                self.assertEqual(self.upload_pdf(data, "a.mp4", content_type, status=415)["code"], code)

    def test_the_queue_plays_a_video(self) -> None:
        item = self.upload_pdf(b"\x1a\x45\xdf\xa3" + b"\0" * 60, "two.mkv", "video/x-matroska")
        self.assertEqual((item["media_format"], item["pdf"], item["draft"]["doc_type"]), ("mkv", None, "film"))
        played = self.get(f"/api/processing-items/{item['id']}/sound", headers=[("Range", "bytes=0-3")])
        self.assertEqual((played.status, played.raw, played.header("Content-Type")), (206, b"\x1a\x45\xdf\xa3", ["video/x-matroska"]))

    def test_the_subtitles_are_found_and_the_place_and_marks_are_kept(self) -> None:
        self.ok(self.send("PUT", f"/api/assets/{self.asset}/transcripts/TR-{'0' * 32}", {
            "name": "lecture.en.vtt", "cues": [{"at_ms": 754_000, "end_ms": 757_000, "text": "What this arrow means"}], "revision": None}))
        self.run_jobs()
        self.assertEqual([row["title"] for row in self.ok(self.get("/api/search?q=arrow&any=1"))], ["Lecture"])
        me = self.ok(self.get("/api/session"))["user"]["id"]
        self.ok(self.send("PUT", f"/api/assets/{self.asset}/reading-place", {"user_id": me, "page": 754, "age_ms": 0}))
        marked = self.ok(self.send("PUT", f"/api/assets/{self.asset}/marks/{generate('MK')}", {"at_ms": 5, "name": "Board", "revision": None}))
        self.assertEqual((len(marked["marks"]), self.shown()["reading_place"]["page"]), (1, 754))

    def test_the_cover_that_a_browser_took_never_replaces_the_chosen_one(self) -> None:
        first, chosen, late = (self.picture(color) for color in ((200, 0, 0), (0, 200, 0), (0, 0, 200)))
        self.assertEqual(self.ok(self.cover(first, chosen=False))["cover"], PASTED + first)
        self.assertEqual(self.ok(self.cover(chosen))["cover"], PASTED + chosen)
        self.assertEqual(self.ok(self.cover(late, chosen=False))["cover"], PASTED + chosen)
        self.assertEqual(self.ok(self.cover(chosen))["changed"], self.shown()["recording"]["changed"])
        (row,) = self.ok(self.get("/api/works"))
        self.assertEqual(row["thumb_url"], PASTED + chosen)
        self.assertEqual(self.get(f"/api/remote-images?url={PASTED}{chosen}").status, 200)

    def test_only_a_saved_picture_can_be_a_cover_and_only_of_a_video(self) -> None:
        for wrong in ("../x", 4, uuid.uuid4().hex):
            self.refused(self.send("PUT", f"/api/assets/{self.asset}/cover", {"picture_id": wrong}), 400)
        picture = self.picture((1, 2, 3))
        talk = self.create_pdf_work("Talk", "", "talk.mp3", data=b"ID3" + b"\0" * 90, content_type="audio/mpeg")["id"]
        sound = self.ok(self.get(f"/api/works/{talk}"))["primary_asset_id"]
        self.assertIsNone(self.ok(self.send("PUT", f"/api/assets/{sound}/cover", {"picture_id": picture}))["cover"])
        self.refused(self.send("PUT", f"/api/assets/AS-{'0' * 32}/cover", {"picture_id": picture}), 404)

    def test_a_video_has_its_own_line_in_the_use_of_the_space(self) -> None:
        kinds = {row["kind"]: row for row in self.ok(self.get("/api/storage-use"))["kinds"]}
        self.assertEqual((kinds["video"]["files"], kinds["video"]["bytes"], kinds["sound"]["files"]), (1, len(FILM), 0))

    def test_a_video_of_no_other_type_is_cited_as_a_film(self) -> None:
        def cited() -> str:
            return self.ok(self.send("POST", "/api/citations", {"work_ids": [self.work], "format": "csl-json"}))["items"][0]["type"]

        self.assertEqual(cited(), "motion_picture")
        self.sql("UPDATE prks.manifestations SET doc_type = 'interview'")
        self.assertEqual(cited(), "interview")
