"""PDF uploads and YouTube oEmbed lookups over HTTP on the PostgreSQL Library (PG-C2 #641).

A PDF a Work is created from (uploaded to Files for Processing, then
imported) is stored under a fresh managed name inside the PDF store whatever
file name it carries: never outside it, never shared with another upload,
sanitized without being mangled and within a filesystem's name limit. The
oEmbed lookup is best effort for malformed input and sends only the
canonical, validated YouTube URL.
"""

from __future__ import annotations

import json
import os
from typing import Any
from unittest import mock
from urllib.parse import unquote

from backend.api import works as works_api
from tests.pg.server_api_fixtures import ServerApiTestCase

PDF = b"%PDF-1.4\n%%EOF\n"


class UploadTests(ServerApiTestCase):
    def upload(self, title: str, file_name: str, body: bytes = PDF) -> str:
        created = self.create_pdf_work(title, "", file_name, data=body)
        return self.stored_name(self.ok(self.get(f"/api/works/{created['id']}"))["file_path"])

    def stored(self, name: str) -> bytes:
        assert self.storage is not None
        with open(os.path.join(os.path.realpath(self.storage.pdfs_dir), name), "rb") as handle:
            return handle.read()

    def test_an_upload_is_stored_only_inside_the_pdf_store(self) -> None:
        assert self.storage is not None
        parent = os.path.dirname(os.path.realpath(self.storage.pdfs_dir))
        before = set(os.listdir(parent))
        name = self.upload("Traversal Upload", "../../escaped.pdf")
        self.assertNotIn("/", name)
        self.assertEqual(self.stored(name), PDF)
        self.assertEqual(set(os.listdir(parent)) - before, set())

    def test_two_uploads_of_one_name_never_share_a_managed_pdf(self) -> None:
        first = self.upload("Collide A", "paper.pdf", b"%PDF-1.4\n%% FIRST-WORK-CONTENT\n%%EOF\n")
        second = self.upload("Collide B", "paper.pdf", b"%PDF-1.4\n%% SECOND-WORK-CONTENT\n%%EOF\n")
        self.assertNotEqual(first, second, "each Work owns its own managed PDF")
        self.assertIn(b"FIRST-WORK-CONTENT", self.stored(first))
        self.assertIn(b"SECOND-WORK-CONTENT", self.stored(second))

    def test_upload_names_are_sanitized_without_being_mangled(self) -> None:
        for raw, suffix in (("../../../../etc/passwd", "passwd.pdf"), ("***", "file.pdf"), ("..", "file.pdf"),
                            ("report.PDF", "report.pdf"), ("a" * 300 + ".pdf", ".pdf")):
            with self.subTest(raw=raw[:20]):
                name = self.upload("Upload " + raw[:12], raw)
                self.assertNotIn("/", name)
                self.assertTrue(name.endswith(suffix), f"{raw!r} -> {name}")
                self.assertLessEqual(len(name.encode("utf-8")), 255)
                self.assertEqual(self.stored(name), PDF)


class OembedTests(ServerApiTestCase):
    def test_a_malformed_source_url_keeps_the_lookup_best_effort(self) -> None:
        lone_surrogate = json.loads('"https://www.youtube.com/watch?v=\\ud800"')
        self.assertIsNone(works_api.fetch_youtube_oembed(lone_surrogate))
        res = self.send("POST", "/api/works", {"title": "Malformed Source URL", "source_url": lone_surrogate})
        self.assertIn(res.status, (200, 400), res.raw)
        if res.status == 200:
            self.ok(self.get(f"/api/works/{res.body['id']}"))

    def test_only_the_canonical_validated_url_is_looked_up(self) -> None:
        seen: list[str] = []

        class FakeResponse:
            def __enter__(self) -> "FakeResponse":
                return self

            def __exit__(self, *exc: Any) -> bool:
                return False

            def read(self) -> bytes:
                return b'{"title": "T"}'

        def fake_urlopen(req: Any, timeout: Any = None) -> FakeResponse:
            seen.append(req.full_url)
            return FakeResponse()

        with mock.patch.object(works_api, "urlopen", fake_urlopen):
            meta = works_api.fetch_youtube_oembed("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1&t=30")
            rejected = works_api.fetch_youtube_oembed("https://example.invalid/watch?v=dQw4w9WgXcQ")
        self.assertEqual((meta, rejected), ({"title": "T"}, None))
        self.assertEqual(len(seen), 1)
        prefix = "https://www.youtube.com/oembed?format=json&url="
        self.assertTrue(seen[0].startswith(prefix), seen[0])
        value = seen[0][len(prefix):]
        self.assertNotIn("&", value)
        self.assertNotIn("#", value)
        self.assertEqual(unquote(value), "https://www.youtube.com/watch?v=dQw4w9WgXcQ")
