"""Uploads in parts, the room for them, and the space that files use (#2364)."""

from __future__ import annotations

import errno
import os
import uuid
import zlib
from typing import Any, Optional
from unittest import mock

from backend.db.errors import map_database_error
from backend.domain.entity_ids import generate
from backend.domain.identity import sessions
from backend.domain.identity.request_context import RequestContext
from backend.domain.processing import commands, uploads
from backend.storage.objects import LocalFilesystemStorage, PartialGone, Space, StorageFull
from tests.pg.facade_context import provision_actor
from tests.pg.http_fixtures import Response
from tests.pg.server_api_fixtures import ServerApiTestCase
from tests.pg.test_pictures import BLUE, GREEN, picture
from tests.pg.test_search_text import pdf_bytes

PART = 4096
MINE, THEIRS = "1" * 32, "2" * 32
MP3 = b"ID3" + b"\0" * 5000


class PartsTestCase(ServerApiTestCase):
    def setUp(self) -> None:
        super().setUp()
        small = mock.patch.object(uploads, "PART_BYTES", PART)
        small.start()
        self.addCleanup(small.stop)
        limits = mock.patch.dict(os.environ)
        limits.start()
        self.addCleanup(limits.stop)
        for name in ("PDF", "SOUND", "PICTURE"):
            os.environ.pop(f"PRKS_MAX_{name}_BYTES", None)
        assert self.storage is not None
        self.pdfs_dir = self.storage.pdfs_dir
        self.before = set(os.listdir(self.pdfs_dir))
        self.data = pdf_bytes("A long lecture") + b"\n%" + b"x" * (3 * PART)

    def part(self, offset: int, data: Optional[bytes] = None, *, name: str = "one", size: Optional[int] = None,
             kind: str = "application/pdf", cookies: Any = None, generation: str = MINE, takes: str = "") -> Response:
        payload = self.data[offset:offset + PART] if data is None else data
        return self.call("PUT", f"/api/file-uploads/{name}?offset={offset}&size={size or len(self.data)}&type={kind}"
                         f"&generation={generation}" + (f"&takes={takes}" if takes else ""),
                         body=payload, content_type="application/octet-stream", cookies=cookies or self.cookies,
                         epoch=self.library_epoch())

    def received(self, name: str = "one", cookies: Any = None) -> int:
        return self.ok(self.call("GET", f"/api/file-uploads/{name}", cookies=cookies or self.cookies))["received"]

    def finish(self, key: str, *, name: str = "one", size: Optional[int] = None, kind: str = "application/pdf",
               generation: str = MINE) -> Response:
        return self.send("POST", f"/api/file-uploads/{name}/finish",
                         {"size": size or len(self.data), "media_type": kind, "filename": "lecture.pdf", "generation": generation},
                         headers=[("Idempotency-Key", key)])

    def stored(self) -> list[str]:
        return [name for name in os.listdir(self.pdfs_dir) if name not in self.before]

    def disk(self, free: int, total: int = 1000 * PART):
        return mock.patch.object(LocalFilesystemStorage, "space", lambda _self: Space(free, total))


class PartsTests(PartsTestCase):
    def test_an_interrupted_upload_goes_on_and_becomes_the_item_of_one_upload(self) -> None:
        self.assertEqual(self.received(), 0)
        self.assertEqual(self.ok(self.part(0))["received"], PART)
        # The answer of the second part is lost: the client asks, and sends the third.
        self.ok(self.part(PART))
        self.assertEqual(self.refused(self.part(PART), 409)["code"], "UPLOAD_NOT_THERE")
        at, key = self.received(), uuid.uuid4().hex
        self.assertEqual(at, 2 * PART)
        self.assertEqual(self.ok(self.get("/api/file-uploads/one?check=1")),
                         {"received": at, "busy": False, "generation": MINE, "crc32": zlib.crc32(self.data[:at])})
        self.assertEqual(self.refused(self.finish(key), 409)["code"], "UPLOAD_NOT_THERE")
        while at < len(self.data):
            at = self.ok(self.part(at))["received"]
        done = self.ok(self.finish(key), 201)
        self.assertEqual((done["item"]["original_filename"], done["item"]["byte_size"]), ("lecture.pdf", len(self.data)))
        self.assertEqual(self.get(f"/api/processing-items/{done['item']['id']}/pdf").raw, self.data)
        self.assertEqual((self.received(), len(self.stored())), (0, 1))
        again = self.ok(self.finish(key))
        self.assertEqual((again["created"], again["item"]["id"]), (False, done["item"]["id"]))
        same = self.upload_pdf(self.data)
        self.assertEqual(same["sha256"], done["item"]["sha256"])

    def test_two_files_with_one_upload_name_do_not_mix(self) -> None:
        self.ok(self.part(0))
        other = self.data[:-1] + b"y"
        self.ok(self.part(0, other[:PART], generation=THEIRS))
        self.assertEqual(self.refused(self.part(PART), 409)["code"], "UPLOAD_NOT_THERE")
        self.ok(self.send("DELETE", f"/api/file-uploads/one?generation={MINE}"))
        for at in range(PART, len(other), PART):
            self.ok(self.part(at, other[at:at + PART], generation=THEIRS))
        self.assertEqual(self.refused(self.finish(uuid.uuid4().hex), 409)["code"], "UPLOAD_NOT_THERE")
        # The same bytes so far: the client compared them, and they are its own from now on.
        self.ok(self.part(0, generation=THEIRS))
        self.ok(self.part(PART, takes=THEIRS))
        self.assertEqual(self.ok(self.get("/api/file-uploads/one"))["generation"], MINE)
        self.refused(self.part(2 * PART, generation=THEIRS), 409)
        for bad in ("", "x" * 32):
            self.refused(self.part(0, generation=bad), 400)

    def test_a_finish_without_room_can_be_sent_again(self) -> None:
        for at in range(0, len(self.data), PART):
            self.ok(self.part(at))
        key = uuid.uuid4().hex
        with mock.patch.object(LocalFilesystemStorage, "_publish_exclusive", side_effect=OSError(errno.ENOSPC, "full")):
            self.assertEqual(self.refused(self.finish(key), 507)["code"], "STORAGE_FULL")
        self.assertEqual(self.received(), len(self.data))
        self.assertEqual(self.ok(self.finish(key), 201)["item"]["byte_size"], len(self.data))

    def test_a_finish_keeps_the_parts_after_a_read_error_and_drops_them_after_a_refusal(self) -> None:
        for at in range(0, len(self.data), PART):
            self.ok(self.part(at))
        with mock.patch.object(uploads, "check_kind", side_effect=OSError(errno.EIO, "bad disk")):
            self.assertGreaterEqual(self.finish(uuid.uuid4().hex).status, 500)
        self.assertEqual(self.received(), len(self.data))
        self.assertEqual(self.refused(self.finish(uuid.uuid4().hex, kind="image/jpeg"), 415)["code"], "PROCESSING_NOT_THE_PICTURE")
        self.assertEqual((self.received(), self.stored()), (0, []))

    def test_an_upload_waits_for_the_database_and_needs_no_second_copy(self) -> None:
        for at in range(0, len(self.data), PART):
            self.ok(self.part(at))
        key = uuid.uuid4().hex
        with mock.patch.object(uploads, "register", side_effect=ConnectionError("the database stopped")):
            self.assertEqual(self.finish(key).status, 500)
        self.assertEqual(self.received(), len(self.data))
        with self.disk(free=0):
            done = self.ok(self.finish(key), 201)
        self.assertEqual(self.get(f"/api/processing-items/{done['item']['id']}/pdf").raw, self.data)
        self.assertEqual(self.received(), 0)

    def test_the_parts_belong_to_one_library(self) -> None:
        whole = self.data[:PART]
        self.ok(self.part(0, whole, size=PART))
        other = self.library("Other")
        self.join(self.owner, other, "owner")
        new = self.db.command(lambda tx: sessions.create_session(tx, user_id=self.owner, library_id=other))
        valid = sessions.resolve_session(self.db, new.token.reveal())
        assert valid is not None
        # One process serves one Library, so the other one is asked without HTTP.
        there, storage = RequestContext.for_session(valid, epoch=self.library_epoch(other)), LocalFilesystemStorage(self.pdfs_dir)
        self.assertEqual(commands.received(self.db, there, storage, "one").received, 0)
        with self.assertRaises(PartialGone):
            commands.add_part(self.db, there, storage, "one", offset=PART, size=2 * PART, length=PART,
                              media_format=None, generation=MINE, takes="", read=lambda: whole)
        with self.assertRaises(PartialGone):
            commands.finish_parts(self.db, there, storage, "one", generation=MINE, upload_key=uuid.uuid4().hex,
                                  filename="lecture.pdf", size=PART, folder_id="", media_format=None,
                                  cache_dir="")
        commands.drop_parts(self.db, there, storage, "one", MINE)
        self.assertEqual(self.received(), PART)

    def test_a_stop_while_the_file_is_saved_says_what_is_left(self) -> None:
        self.ok(self.part(0))
        with mock.patch.object(LocalFilesystemStorage, "drop_partial", return_value=False):
            left = self.ok(self.send("DELETE", f"/api/file-uploads/one?generation={MINE}"))
        self.assertEqual((left["received"], left["busy"]), (PART, True))

    def test_the_parts_belong_to_one_account(self) -> None:
        self.ok(self.part(0))
        self.user("Editor", library=self.lib, role="editor")
        self.user("Reader", library=self.lib, role="reader")
        editor, reader = self.session_cookie("Editor"), self.session_cookie("Reader")
        self.assertEqual(self.received(cookies=editor), 0)
        self.refused(self.part(PART, cookies=editor), 409)
        self.refused(self.part(0, cookies=reader), 403)
        self.assertEqual(self.received(), PART)
        self.assertEqual(self.ok(self.send("DELETE", f"/api/file-uploads/one?generation={MINE}"))["received"], 0)
        self.assertEqual((self.received(), self.stored()), (0, []))

    def test_a_file_that_prks_does_not_take_is_refused_with_its_first_part(self) -> None:
        for data, kind, code in ((b"not a pdf", "application/pdf", "PROCESSING_NOT_A_PDF"),
                                 (b"%PDF-1.7 no", "audio/mpeg", "PROCESSING_NOT_THE_SOUND"),
                                 (b"%PDF-1.7 no", "image/jpeg", "PROCESSING_NOT_THE_PICTURE")):
            self.assertEqual(self.refused(self.part(0, data, size=5000, kind=kind), 415)["code"], code)
        for offset, data, size in ((0, b"%PDF-" + b"x" * PART, 9000), (0, b"%PDF-1.7", 6), (8, b"", 5000)):
            self.refused(self.part(offset, data, size=size), 400)
        self.refused(self.part(0, size=9000, kind="text/css"), 400)
        with mock.patch.dict(os.environ, {"PRKS_MAX_SOUND_BYTES": "5000"}):
            self.refused(self.part(0, MP3[:PART], size=5001, kind="audio/mpeg"), 413)
            self.ok(self.part(0, MP3[:PART], size=5000, kind="audio/mpeg"))
            self.ok(self.part(0, size=9000))
        self.assertEqual(self.stored(), [name for name in self.stored() if name.startswith(".prks-write-")])

    def test_no_room_is_told_before_the_upload_and_nothing_is_saved(self) -> None:
        with self.disk(free=len(self.data) + 9 * PART):
            space = self.ok(self.get("/api/storage-space"))
            self.assertEqual((space["free_bytes"], space["part_bytes"]), (len(self.data) - PART, PART))
            self.assertEqual(space["limits"], {
                **dict.fromkeys(("pdf", "sound", "video", "picture", "ebook", "file"), 2 * 1024 ** 3), "text": 50 * 1024 ** 2})
            self.assertEqual(self.refused(self.part(0), 507)["code"], "STORAGE_FULL")
            self.assertEqual(self.upload_pdf(self.data, status=507)["code"], "STORAGE_FULL")
        with mock.patch.object(LocalFilesystemStorage, "append_partial", side_effect=StorageFull("full")):
            self.assertEqual(self.refused(self.part(0), 507)["code"], "STORAGE_FULL")
        with mock.patch.object(LocalFilesystemStorage, "put_new", side_effect=StorageFull("full")):
            self.assertEqual(self.upload_pdf(self.data, status=507)["code"], "STORAGE_FULL")
        self.assertEqual((self.stored(), self.ok(self.get("/api/processing-items"))["items"]), ([], []))

    def test_a_full_disk_of_the_database_is_told_as_one(self) -> None:
        from psycopg.errors import DiskFull

        error = map_database_error(DiskFull("could not extend file"))
        self.assertEqual((error.code, error.http_status), ("STORAGE_FULL", 507))


class SpaceTests(PartsTestCase):
    def test_the_owner_sees_the_space_by_kind_and_the_largest_files(self) -> None:
        with mock.patch.dict(os.environ, {"PRKS_PDF_LINEARIZE": "0"}):
            work = self.create_pdf_work("Lecture notes", "", data=self.data)["id"]
        waiting = self.upload_pdf(MP3, "talk.mp3", "audio/mpeg")
        items = [self.upload_pdf(picture(color), f"{n}.jpg", "image/jpeg") for n, color in enumerate((GREEN, BLUE))]
        album = self.ok(self.send("POST", f"/api/processing-items/{items[0]['id']}/import",
                                  {"page_items": [{"id": items[1]["id"], "revision": items[1]["revision"]}]}), 201)["work_id"]
        pictures = sum(item["byte_size"] for item in items)
        use = self.ok(self.get("/api/storage-use"))
        self.assertEqual(use["kinds"], [
            {"kind": "pdf", "files": 1, "bytes": len(self.data)}, {"kind": "ebook", "files": 0, "bytes": 0}, {"kind": "text", "files": 0, "bytes": 0},
            {"kind": "video", "files": 0, "bytes": 0}, {"kind": "sound", "files": 1, "bytes": waiting["byte_size"]},
            {"kind": "picture", "files": 2, "bytes": pictures}, {"kind": "file", "files": 0, "bytes": 0},
            {"kind": "other", "files": 0, "bytes": 0}])
        self.assertEqual(sorted((one["work_id"] or "", one["bytes"]) for one in use["largest"]),
                         sorted([(work, len(self.data)), ("", len(MP3)), (album, pictures)]))
        self.assertEqual([one["bytes"] for one in use["largest"]], sorted((one["bytes"] for one in use["largest"]), reverse=True))

    def test_the_pictures_of_another_library_are_not_counted(self) -> None:
        other = provision_actor(self.db, name="other").context.library_id
        mine = str(self.sql("SELECT id FROM prks.libraries WHERE id <> %s", (other,))[0]["id"])
        for library, portrait, image in ((mine, 3, 40), (other, 500, 6000)):
            self.sql("INSERT INTO prks.persons (library_id, id, last_name, image_url, portrait_source_url, portrait_locator, portrait_sha256, portrait_byte_size)"
                     " VALUES (%s, %s, 'Kos', 'https://example.test/p', 'https://example.test/p', %s, %s, %s)",
                     (library, generate("P"), f"portrait-{portrait}.webp", "a" * 64, portrait))
            self.sql("INSERT INTO prks.remote_images (library_id, source_url, locator, sha256, byte_size)"
                     " VALUES (%s, 'https://example.test/i', %s, %s, %s)", (library, f"image-{image}.webp", "b" * 64, image))
        self.assertEqual(self.ok(self.get("/api/storage-use"))["kinds"][-1], {"kind": "other", "files": 2, "bytes": 43})
