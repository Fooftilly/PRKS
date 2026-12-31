"""The video sites: one parser of addresses, the same one in the browser (#2366)."""

from __future__ import annotations

import json
import unittest
from pathlib import Path
from unittest import mock

from backend.domain.works import video_details, video_sites
from backend.runtime import outbound
from backend.web.dispatch import CONTENT_SECURITY_POLICY

#: `frontend-app/src/domain/video-sites.test.ts` reads the same file.
KNOWN = json.loads((Path(__file__).parent / "fixtures" / "video_sites.json").read_text(encoding="utf-8"))


class VideoSiteTests(unittest.TestCase):
    def test_every_address_of_a_video_names_the_same_one(self) -> None:
        self.assertEqual({one["provider"] for one in KNOWN["videos"]}, set(video_sites.SITES))
        for one in KNOWN["videos"]:
            for address in [*one["addresses"], one["page"], one["player"]]:
                with self.subTest(address=address):
                    self.assertEqual(video_sites.read_video(address), (one["provider"], one["id"]))
            self.assertEqual(video_sites.SITES[one["provider"]].page(one["id"]), one["page"])

    def test_other_addresses_name_none(self) -> None:
        for address in KNOWN["others"]:
            with self.subTest(address=address):
                self.assertIsNone(video_sites.read_video(address))

    def test_the_page_may_frame_only_the_players(self) -> None:
        rules = dict(rule.split(" ", 1) for rule in CONTENT_SECURITY_POLICY.split("; "))
        origins = {one["player"].split("/", 3)[2] for one in KNOWN["videos"]} | {"archive.org"}
        # The player of an added site stands in a page of PRKS itself.
        self.assertEqual(set(rules["frame-src"].split()), {"'self'"} | {"https://" + host for host in origins})
        self.assertEqual(rules["connect-src"], "'self' data: blob:")


class VideoDetailsTests(unittest.TestCase):
    def ask(self, url: str, answer: object) -> "tuple[video_details.VideoDetails | None, list[str]]":
        sent: list[str] = []

        def fetch(service: outbound.Service, asked: str) -> "bytes | None":
            self.assertIn(asked.split("/", 3)[2], service.hosts)
            sent.append(asked)
            if isinstance(answer, Exception):
                raise answer
            return answer if answer is None or isinstance(answer, bytes) else json.dumps(answer).encode()

        with mock.patch.object(outbound, "fetch", fetch):
            return video_details.video_details(url), sent

    def test_the_question_is_built_from_the_identifier(self) -> None:
        for url, asked in (
            ("https://youtu.be/ABC?si=who", "https://www.youtube.com/oembed?format=json&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DABC"),
            ("https://player.vimeo.com/video/12?h=abcdef&x=1", "https://vimeo.com/api/oembed.json?url=https%3A%2F%2Fvimeo.com%2F12%2Fabcdef"),
            ("https://dai.ly/x1", "https://www.dailymotion.com/services/oembed?format=json&url=https%3A%2F%2Fwww.dailymotion.com%2Fvideo%2Fx1"),
            ("https://ted.com/talks/a_b?language=sr", "https://www.ted.com/services/v1/oembed.json?url=https%3A%2F%2Fwww.ted.com%2Ftalks%2Fa_b"),
        ):
            with self.subTest(url=url):
                self.assertEqual(self.ask(url, {"title": "T"})[1], [asked])
        self.assertEqual(self.ask("https://example.org/film", {"title": "T"}), (None, []))

    def test_only_text_a_length_and_an_https_picture_are_taken(self) -> None:
        url = "https://vimeo.com/12"
        found, _sent = self.ask(url, {"title": " Clocks ", "author_name": "Ada", "duration": 2460, "html": "<iframe>",
                                      "thumbnail_url": "https://i.example/1.jpg"})
        self.assertEqual(found, video_details.VideoDetails("Clocks", "Ada", "https://i.example/1.jpg", 2460))
        for picture in ("http://i.example/1.jpg", "javascript:1", 5, "https://" + "x" * 3000):
            with self.subTest(picture=str(picture)[:20]):
                found, _sent = self.ask(url, {"title": 7, "duration": True, "thumbnail_url": picture})
                self.assertEqual(found, video_details.VideoDetails())

    def test_a_site_that_says_nothing_gives_no_details(self) -> None:
        for answer in (None, OSError("refused"), b"<html>", b"[1]", b"[" * 100_000):
            with self.subTest(answer=str(answer)[:20]):
                self.assertIsNone(self.ask("https://vimeo.com/12", answer)[0])


if __name__ == "__main__":
    unittest.main()
