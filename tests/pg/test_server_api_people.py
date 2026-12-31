"""Person portraits and profile edits over HTTP on the PostgreSQL Library (PG-C2 #641).

A Person's portrait is served from its ``image_url`` and stays served when
the remote later fails; an ``image_url`` that is not a public http(s) URL is
refused on create and on edit and never fetched; bytes that are not an image
are never served. A profile edit that names a missing group changes nothing,
and one that names groups applies metadata and memberships together; a
Person Group edit naming a missing parent creates nothing.

The route serves the portrait object the Person row names
(``portrait_locator``, ``tests/pg/test_objects_portraits.py``): a fetch made
through it becomes that object, never a file in ``people_dir``; a catalogued
portrait is served without fetching; a reader's miss is served uncached; and
the object a backup took is the one served after a restore.
These replace the matching ``tests/test_server_api.py`` cases.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import tempfile
from io import BytesIO
from typing import Any, Optional
from unittest import mock
from urllib.parse import quote

from backend.domain.maintenance import backup, restore
from backend.media.person_image import PortraitImage, decode_and_transcode
from backend.storage.objects import NAMESPACE_PORTRAITS, LocalFilesystemStorage, StorageKey
from tests.pg.http_fixtures import NOT_PAGE_OR_USER_FETCHES
from tests.pg.server_api_fixtures import ServerApiTestCase
from backend.domain.people import person_commands
from tests.acting_context import current_context
from tests.narrowing import require


def portrait_png(color: tuple[int, int, int] = (120, 80, 200)) -> bytes:
    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (64, 64), color).save(buf, format="PNG")
    return buf.getvalue()


class PortraitTests(ServerApiTestCase):
    def setUp(self) -> None:
        super().setUp()
        encoded = decode_and_transcode(portrait_png())
        if encoded is None:
            self.skipTest("Pillow/WebP encode not available")
        self.portrait = PortraitImage(body=encoded[0], subtype=encoded[1])

    def person(self, first: str, last: str, image_url: str) -> str:
        return self.ok(self.send("POST", "/api/persons", {"first_name": first, "last_name": last,
                                                          "image_url": image_url}))["id"]

    def image(self, person_id: str):
        return self.get(f"/api/persons/{quote(person_id)}/profile-image")

    def catalogued(self, person_id: str) -> dict[str, Any]:
        return self.sql("SELECT portrait_locator, portrait_sha256, portrait_byte_size FROM prks.persons "
                        "WHERE id = %s", (person_id,))[0]

    def people_files(self) -> list[str]:
        """Every file in ``people_dir``, where portrait objects live."""
        assert self.storage is not None
        people_dir = self.storage.people_dir
        return sorted(os.listdir(people_dir)) if os.path.isdir(people_dir) else []

    def test_a_fetched_portrait_becomes_the_catalogued_object(self) -> None:
        before = self.people_files()
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=self.portrait):
            person_id = self.person("Object", "Portrait", "https://example.invalid/o.jpg")
            served = self.image(person_id)
        self.assertEqual((served.status, served.raw), (200, self.portrait.body))
        row = self.catalogued(person_id)
        self.assertIsNotNone(row["portrait_locator"], "the fetch names a portrait object")
        self.assertEqual((row["portrait_sha256"], row["portrait_byte_size"]),
                         (hashlib.sha256(self.portrait.body).hexdigest(), len(self.portrait.body)))
        objects = LocalFilesystemStorage.for_config(require(self.storage))
        with objects.open_read(StorageKey(NAMESPACE_PORTRAITS, row["portrait_locator"])) as handle:
            self.assertEqual(handle.read(), self.portrait.body)
        self.assertEqual(self.people_files(), sorted([*before, row["portrait_locator"]]),
                         "the object is the only file written")

    def test_a_catalogued_portrait_is_served_without_fetching(self) -> None:
        person_id = self.person("Stored", "Portrait", "https://example.invalid/s.jpg")
        with self.acting():
            stored = person_commands.cache_portrait(self.facade.database, current_context(), LocalFilesystemStorage.for_config(require(self.facade.storage)), person_id, lambda _url: self.portrait)
        assert stored is not None
        with mock.patch("backend.api.persons.fetch_and_prepare", side_effect=AssertionError("must use the object")):
            served = self.image(person_id)
        self.assertEqual((served.status, served.raw), (200, self.portrait.body))

    def test_a_readers_miss_is_served_and_never_cached(self) -> None:
        person_id = self.person("Reader", "Portrait", "https://example.invalid/r.jpg")
        self.user("Reader", library=self.lib, role="reader")
        reader = self.session_cookie("Reader")
        before = self.people_files()
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=self.portrait):
            served = self.call("GET", f"/api/persons/{quote(person_id)}/profile-image", cookies=reader)
        self.assertEqual((served.status, served.raw), (200, self.portrait.body))
        self.assertIsNone(self.catalogued(person_id)["portrait_locator"], "a reader never writes")
        self.assertEqual(self.people_files(), before)

    def test_only_a_request_from_the_prks_page_fills_the_cache(self) -> None:
        person_id = self.person("Cross", "Portrait", "https://example.invalid/c.jpg")
        before = self.people_files()
        path = f"/api/persons/{quote(person_id)}/profile-image"
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=self.portrait) as fetch:
            for headers in NOT_PAGE_OR_USER_FETCHES:
                with self.subTest(headers=headers):
                    self.assertEqual(self.call("GET", path, cookies=self.cookies, headers=headers).status, 404)
            fetch.assert_not_called()
            served = self.call("GET", path, cookies=self.cookies, headers=[("Sec-Fetch-Site", "none")])
            self.assertEqual((served.status, served.raw), (200, self.portrait.body))
            self.assertIsNone(self.catalogued(person_id)["portrait_locator"])
            self.assertEqual(self.people_files(), before)
            self.assertEqual(self.image(person_id).status, 200)
        self.assertIsNotNone(self.catalogued(person_id)["portrait_locator"])

    def test_a_refused_cache_read_fetches_nothing(self) -> None:
        from backend.domain.identity.authorization import AccessRefused, Refusal

        person_id = self.person("Raced", "Portrait", "https://example.invalid/r.jpg")
        path = f"/api/persons/{quote(person_id)}/profile-image"
        # No source was read with a miss, so there is no URL to fetch for any sender.
        refused = AccessRefused(Refusal.LIBRARY_EPOCH_CHANGED)
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=self.portrait) as fetch, \
                mock.patch("backend.domain.people.person_commands.portrait", side_effect=refused):
            for headers in (*NOT_PAGE_OR_USER_FETCHES, [("Sec-Fetch-Site", "none")],
                            [("Sec-Fetch-Site", "same-origin")]):
                with self.subTest(headers=headers):
                    self.assertEqual(self.call("GET", path, cookies=self.cookies, headers=headers).status, 404)
        fetch.assert_not_called()

    def test_a_refused_cache_fill_serves_the_url_read_with_the_miss_uncached(self) -> None:
        from backend.domain.identity.authorization import AccessRefused, Refusal

        person_id = self.person("Fenced", "Portrait", "https://example.invalid/f.jpg")
        refused = AccessRefused(Refusal.FORBIDDEN)
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=self.portrait) as fetch, \
                mock.patch("backend.domain.people.person_commands.cache_portrait", side_effect=refused):
            served = self.image(person_id)
        self.assertEqual((served.status, served.raw), (200, self.portrait.body))
        fetch.assert_called_once_with("https://example.invalid/f.jpg", limit=None)
        self.assertIsNone(self.catalogued(person_id)["portrait_locator"])

    def test_a_url_cleared_before_the_cache_read_is_not_fetched(self) -> None:
        from backend.domain.people import person_commands

        person_id = self.person("Cleared", "Portrait", "https://example.invalid/c.jpg")
        path = f"/api/persons/{quote(person_id)}/profile-image"
        read = person_commands.portrait

        def cleared_first(database, ctx, store, pid):
            person_commands.update_profile(database, ctx, pid, {"image_url": ""})
            return read(database, ctx, store, pid)

        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=self.portrait) as fetch, \
                mock.patch("backend.domain.people.person_commands.portrait", side_effect=cleared_first):
            for headers in ([("Sec-Fetch-Site", "none")], [("Sec-Fetch-Site", "same-origin")]):
                with self.subTest(headers=headers):
                    self.assertEqual(self.call("GET", path, cookies=self.cookies, headers=headers).status, 404)
        fetch.assert_not_called()

    def test_the_backed_up_portrait_is_served_after_a_restore(self) -> None:
        encoded = decode_and_transcode(portrait_png((10, 200, 40)))
        assert encoded is not None
        later = PortraitImage(body=encoded[0], subtype=encoded[1])
        self.assertNotEqual(later.body, self.portrait.body)
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=self.portrait):
            person_id = self.person("Restored", "Portrait", "https://example.invalid/before.jpg")
            self.assertEqual(self.image(person_id).raw, self.portrait.body)
        out = tempfile.mkdtemp(prefix="prks-pg-portrait-backup-")
        self.addCleanup(shutil.rmtree, out, True)
        objects = LocalFilesystemStorage.for_config(require(self.storage))
        archive = backup.write_backup(self.db.config.conninfo, objects, self.lib, out,
                                      prks_version="0.8.0-test", originator=None).path
        # After the backup the Person gets another portrait.
        self.ok(self.send("PATCH", f"/api/persons/{quote(person_id)}", {"image_url": "https://example.invalid/after.jpg"}))
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=later):
            self.assertEqual(self.image(person_id).raw, later.body)
        restore.restore_library(self.db.config.conninfo, objects, archive, self.lib,
                                owner_user_id=self.owner, staging_dir=out)
        with mock.patch("backend.api.persons.fetch_and_prepare", side_effect=AssertionError("must use the object")):
            served = self.image(person_id)
        self.assertEqual((served.status, served.raw), (200, self.portrait.body))
        self.assertEqual(self.catalogued(person_id)["portrait_sha256"],
                         hashlib.sha256(self.portrait.body).hexdigest())

    # -- a picture of the user's own ------------------------------------------------

    def portrait_path(self, person_id: str, base: Optional[int] = None) -> str:
        """The portrait route, from the revision the server has unless ``base`` is given."""
        if base is None:
            base = self.ok(self.get(f"/api/persons/{quote(person_id)}"))["field_revisions"]["image_url"]
        return f"/api/persons/{quote(person_id)}/portrait?base_revision={base}"

    def upload(self, person_id: str, picture: bytes, base: Optional[int] = None) -> Any:
        return self.send("PUT", self.portrait_path(person_id, base), picture)

    def test_an_uploaded_picture_is_kept_as_a_small_copy_without_metadata(self) -> None:
        from PIL import Image

        person_id = self.person("Uploaded", "Portrait", "")
        source = BytesIO()
        exif = Image.Exif()
        exif[0x010E] = "where it was taken"
        Image.new("RGB", (1600, 800), (10, 90, 160)).save(source, "JPEG", exif=exif)
        stored = self.ok(self.call("PUT", self.portrait_path(person_id), body=source.getvalue(),
                                   cookies=self.cookies, epoch=self.library_epoch(),
                                   content_type="image/jpeg"))
        served = self.image(person_id)
        self.assertEqual((served.status, served.raw[8:12]), (200, b"WEBP"))
        with Image.open(BytesIO(served.raw)) as picture:
            self.assertEqual((picture.size, dict(picture.getexif())), ((512, 256), {}))
        self.assertEqual(stored["portrait"], hashlib.sha256(served.raw).hexdigest()[:16])
        self.assertEqual(self.ok(self.get(f"/api/persons/{quote(person_id)}"))["portrait"], stored["portrait"])

    def test_an_upload_and_an_image_url_replace_each_other(self) -> None:
        person_id = self.person("Either", "Portrait", "https://example.invalid/p.jpg")
        path = f"/api/persons/{quote(person_id)}"
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=self.portrait):
            self.assertEqual(self.image(person_id).raw, self.portrait.body)
        before = self.ok(self.get(path))["field_revisions"]["image_url"]
        self.assertEqual(self.ok(self.upload(person_id, portrait_png((1, 2, 3))))["image_url"], "")
        now = self.ok(self.get(path))
        self.assertEqual((now["image_url"], now["field_revisions"]["image_url"]), ("", before + 1))
        with mock.patch("backend.api.persons.fetch_and_prepare", side_effect=AssertionError("must use the object")):
            uploaded = self.image(person_id).raw
        self.assertNotEqual(uploaded, self.portrait.body)
        self.ok(self.send("PATCH", path, {"about": "The picture stays", "image_url": ""}))
        self.assertEqual(self.image(person_id).raw, uploaded)
        # A second upload moves the revision too, so a URL queued before it is a conflict.
        self.ok(self.upload(person_id, portrait_png((3, 2, 1))))
        self.assertEqual(self.ok(self.get(path))["field_revisions"]["image_url"], before + 2)
        self.ok(self.send("PATCH", path, {"image_url": "https://example.invalid/q.jpg"}))
        self.assertIsNone(self.ok(self.get(path))["portrait"])

    def test_removing_takes_only_an_uploaded_picture_away(self) -> None:
        linked = self.person("Linked", "Portrait", "https://example.invalid/p.jpg")
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=self.portrait):
            self.image(linked)
        kept = self.ok(self.send("DELETE", self.portrait_path(linked)))
        self.assertEqual((kept["image_url"], bool(kept["portrait"])), ("https://example.invalid/p.jpg", True))
        own = self.person("Own", "Portrait", "")
        self.ok(self.upload(own, portrait_png()))
        for _again in range(2):
            self.assertIsNone(self.ok(self.send("DELETE", self.portrait_path(own)))["portrait"])
        self.assertEqual(self.image(own).status, 404)

    def test_a_change_from_an_older_revision_does_not_replace_a_newer_portrait(self) -> None:
        person_id, others = self.person("Two", "Editors", ""), self.people_files()
        path = f"/api/persons/{quote(person_id)}"
        seen = self.ok(self.get(path))["field_revisions"]["image_url"]
        newer = self.ok(self.upload(person_id, portrait_png((1, 2, 3)), seen))
        kept = self.image(person_id).raw

        for method, picture in (("PUT", portrait_png((200, 9, 9))), ("DELETE", b"")):
            with self.subTest(method=method):
                res = self.send(method, self.portrait_path(person_id, seen), picture)
                self.assertEqual(self.refused(res, 409)["code"], "REVISION_CONFLICT")
        self.assertEqual(self.image(person_id).raw, kept)

        # A request sent again after its answer was lost changes nothing and is no conflict.
        self.assertEqual(self.ok(self.upload(person_id, portrait_png((1, 2, 3)), seen)), newer)
        given_up = {row["name"] for row in self.sql("SELECT name FROM prks.object_cleanup_claims")}
        self.assertGreaterEqual(len(given_up), 2)
        self.assertEqual([name for name in self.people_files() if name not in given_up and name not in others],
                         [self.catalogued(person_id)["portrait_locator"]])
        base = newer["image_url_revision"]
        self.assertEqual(base, self.ok(self.get(path))["field_revisions"]["image_url"])
        for _again in range(2):
            gone = self.ok(self.send("DELETE", self.portrait_path(person_id, base)))
            self.assertEqual((gone["portrait"], gone["image_url_revision"]), (None, base + 1))

        # An image URL set meanwhile is newer than the picture too.
        self.ok(self.send("PATCH", path, {"image_url": "https://example.invalid/p.jpg"}))
        self.refused(self.upload(person_id, portrait_png(), base + 1), 409)
        self.refused(self.send("DELETE", self.portrait_path(person_id, base + 1)), 409)
        self.assertEqual(self.ok(self.get(path))["image_url"], "https://example.invalid/p.jpg")

    def test_a_portrait_change_names_the_revision_it_is_based_on(self) -> None:
        person_id = self.person("No", "Base", "")
        path = f"/api/persons/{quote(person_id)}/portrait"
        for query in ("", "?base_revision=", "?base_revision=-1", "?base_revision=0&base_revision=0"):
            for method in ("PUT", "DELETE"):
                with self.subTest(query=query, method=method):
                    self.assertEqual(self.refused(self.send(method, path + query, portrait_png()), 400)["code"],
                                     "invalid_request")
        self.assertIsNone(self.ok(self.get(f"/api/persons/{quote(person_id)}"))["portrait"])

    def test_what_is_no_picture_changes_nothing(self) -> None:
        person_id = self.person("Refused", "Portrait", "")
        self.ok(self.upload(person_id, portrait_png()))
        kept, files = self.image(person_id).raw, self.people_files()
        path = self.portrait_path(person_id)
        svg = b'<svg xmlns="http://www.w3.org/2000/svg"/>'
        refusals = (
            (portrait_png()[:60], "image/png", 422, "PORTRAIT_UNREADABLE"),
            (svg, "image/png", 422, "PORTRAIT_UNREADABLE"),
            (svg, "image/svg+xml", 415, "unsupported_media_type"),
            (portrait_png(), "image/png", 413, "PORTRAIT_TOO_LARGE"),
        )
        for picture, media, status, code in refusals:
            limit = 10 if code == "PORTRAIT_TOO_LARGE" else 8 * 1024 * 1024
            with self.subTest(code=code, media=media), \
                    mock.patch("backend.api.persons.PRKS_PORTRAIT_MAX_DOWNLOAD_BYTES", limit):
                res = self.call("PUT", path, body=picture, cookies=self.cookies, epoch=self.library_epoch(),
                                content_type=media)
                self.assertEqual(self.refused(res, status)["code"], code)
        self.assertEqual((self.image(person_id).raw, self.people_files()), (kept, files))

    def test_a_reader_and_an_unknown_person_store_nothing(self) -> None:
        person_id = self.person("Read", "Only", "")
        self.user("Reader", library=self.lib, role="reader")
        cookies = self.session_cookie("Reader")
        files = self.people_files()
        for method in ("PUT", "DELETE"):
            with self.subTest(method=method):
                res = self.call(method, self.portrait_path(person_id), body=portrait_png(),
                                cookies=cookies, epoch=self.library_epoch())
                self.assertEqual(res.status, 403)
                self.assertEqual(self.send(method, self.portrait_path("P-GONE", 0), portrait_png()).status, 404)
        self.assertEqual(self.people_files(), files)

    def test_an_uploaded_picture_is_backed_up_and_restored(self) -> None:
        person_id = self.person("Kept", "Portrait", "")
        self.ok(self.upload(person_id, portrait_png((9, 200, 9))))
        kept = self.image(person_id).raw
        out = tempfile.mkdtemp(prefix="prks-pg-portrait-backup-")
        self.addCleanup(shutil.rmtree, out, True)
        objects = LocalFilesystemStorage.for_config(require(self.storage))
        archive = backup.write_backup(self.db.config.conninfo, objects, self.lib, out,
                                      prks_version="0.8.0-test", originator=None).path
        self.ok(self.upload(person_id, portrait_png((200, 9, 9))))
        restore.restore_library(self.db.config.conninfo, objects, archive, self.lib,
                                owner_user_id=self.owner, staging_dir=out)
        self.assertEqual(self.image(person_id).raw, kept)

    def test_a_portrait_is_served_and_stays_served_when_the_remote_fails(self) -> None:
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=self.portrait):
            person_id = self.person("Cache", "Portrait", "https://example.invalid/p.jpg")
            first = self.image(person_id)
        self.assertEqual(first.status, 200)
        self.assertIn("image/webp", first.header("Content-Type")[0])
        self.assertEqual((first.raw[:4], first.raw[8:12]), (b"RIFF", b"WEBP"))
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=None):
            again = self.image(person_id)
        self.assertEqual((again.status, again.raw), (200, first.raw))

    def test_a_new_image_url_is_fetched_again(self) -> None:
        fetch = mock.Mock(return_value=self.portrait)
        with mock.patch("backend.api.persons.fetch_and_prepare", fetch):
            person_id = self.person("Purge", "Portrait", "https://example.invalid/a.jpg")
            self.assertEqual(self.image(person_id).status, 200)
            self.ok(self.send("PATCH", f"/api/persons/{quote(person_id)}", {"image_url": "https://example.invalid/b.jpg"}))
            self.assertEqual(self.image(person_id).status, 200)
        self.assertEqual([call.args[0] for call in fetch.call_args_list],
                         ["https://example.invalid/a.jpg", "https://example.invalid/b.jpg"])

    def test_a_private_image_url_is_refused_on_create_and_creates_no_person(self) -> None:
        body = self.refused(self.send("POST", "/api/persons", {"first_name": "Bad", "last_name": "Url",
                                                               "image_url": "https://127.0.0.1/x.jpg"}), 400)
        self.assertEqual(body.get("error"), "Invalid image_url")
        self.assertFalse(any((p.get("first_name"), p.get("last_name")) == ("Bad", "Url")
                             for p in self.ok(self.get("/api/persons"))))

    def test_a_private_image_url_is_refused_on_edit_and_keeps_the_portrait(self) -> None:
        url = "https://example.invalid/ok.jpg"
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=self.portrait):
            person_id = self.person("Keep", "Cache", url)
            served = self.image(person_id).raw
        for refused in ("https://192.168.1.10/x.jpg", "http://example.invalid/x.jpg"):
            self.refused(self.send("PATCH", f"/api/persons/{quote(person_id)}", {"image_url": refused}), 400)
        self.assertEqual(self.ok(self.get(f"/api/persons/{quote(person_id)}")).get("image_url"), url)
        with mock.patch("backend.api.persons.fetch_and_prepare", side_effect=AssertionError("must use the portrait")):
            self.assertEqual(self.image(person_id).raw, served)

    def test_a_stored_loopback_image_url_is_never_connected_to(self) -> None:
        # The facade refuses to store such a URL; a row from before that guard
        # is seeded directly.
        person_id = self.ok(self.send("POST", "/api/persons", {"first_name": "Legacy", "last_name": "Loopback"}))["id"]
        self.sql("UPDATE prks.persons SET image_url = %s WHERE id = %s RETURNING id",
                 ("https://127.0.0.1/image", person_id))
        with mock.patch("backend.media.person_image._getaddrinfo") as dns, \
                mock.patch("backend.media.person_image._create_socket") as sock:
            self.assertEqual(self.image(person_id).status, 404)
        dns.assert_not_called()
        sock.assert_not_called()

    def test_remote_bytes_that_are_not_an_image_are_never_served(self) -> None:
        person_id = self.person("Html", "Remote", "https://example.invalid/not-image")
        with mock.patch("backend.media.person_image._fetch_remote_response", return_value=(b"<html>nope</html>", "text/html")):
            self.assertEqual(self.image(person_id).status, 404)
        with mock.patch("backend.api.persons.fetch_and_prepare", return_value=None):
            self.assertEqual(self.image(person_id).status, 404)


class ProfileEditTests(ServerApiTestCase):
    def setup_person(self, first: str, last: str, *groups: str) -> tuple[str, list[str]]:
        group_ids = [self.group(name) for name in groups]
        person_id = self.ok(self.send("POST", "/api/persons", {"first_name": first, "last_name": last}))["id"]
        if group_ids:
            self.ok(self.send("PATCH", f"/api/persons/{quote(person_id)}", {"group_ids": group_ids[:1]}))
        return person_id, group_ids

    def group(self, name: str) -> str:
        return self.ok(self.send("POST", "/api/person-groups", {"name": name}))["id"]

    def person(self, person_id: str) -> dict[str, Any]:
        return self.ok(self.get(f"/api/persons/{quote(person_id)}"))

    def test_a_missing_group_refuses_the_whole_edit(self) -> None:
        person_id, (group_id,) = self.setup_person("Old", "Atomic", "Atomic Test Group")
        self.refused(self.send("PATCH", f"/api/persons/{quote(person_id)}",
                               {"first_name": "New", "group_ids": ["missing-group"]}), 400)
        person = self.person(person_id)
        self.assertEqual(person["first_name"], "Old", "metadata was written despite a 400")
        self.assertEqual([g["id"] for g in person["groups"]], [group_id])

    def test_metadata_and_groups_are_applied_together(self) -> None:
        person_id, (_, group_b) = self.setup_person("Before", "Atomic", "Atomic Group A", "Atomic Group B")
        self.ok(self.send("PATCH", f"/api/persons/{quote(person_id)}", {"first_name": "After", "group_ids": [group_b]}))
        person = self.person(person_id)
        self.assertEqual((person["first_name"], [g["id"] for g in person["groups"]]), ("After", [group_b]))

    def test_an_edit_of_a_missing_person_is_not_found(self) -> None:
        person_id, (group_id,) = self.setup_person("Gone", "Soon", "Missing Person Group")
        self.ok(self.send("DELETE", f"/api/persons/{quote(person_id)}"))
        for body in ({"about": "Never written."}, {}, {"group_ids": [group_id]}):
            with self.subTest(body=body):
                refused = self.refused(self.send("PATCH", f"/api/persons/{quote(person_id)}", body), 404)
                self.assertEqual(refused["error"], "Person not found.")
        self.assertEqual(self.get(f"/api/persons/{quote(person_id)}").status, 404)

    def test_a_metadata_only_edit_keeps_the_memberships(self) -> None:
        person_id, (group_id,) = self.setup_person("Meta", "Only", "Metadata Only Group")
        self.ok(self.send("PATCH", f"/api/persons/{quote(person_id)}", {"about": "A new biography."}))
        person = self.person(person_id)
        self.assertEqual((person["about"], [g["id"] for g in person["groups"]]), ("A new biography.", [group_id]))

    def test_a_refused_group_edit_leaves_its_typed_parent_uncreated(self) -> None:
        # A typed parent that does not exist yet is created in the same
        # transaction as the group. Each edit below is refused for a name that
        # is already taken, after the parent was made: the refusal must roll the
        # parent back with it.
        group_a = self.group("Atomic A")
        self.group("Atomic B")
        before = self.ok(self.get("/api/person-groups"))
        for method, path, name in (("POST", "/api/person-groups", "Atomic A"),
                                   ("PATCH", f"/api/person-groups/{group_a}", "Atomic B")):
            with self.subTest(method=method):
                self.refused(self.send(method, path, {"name": name, "parent_name": "Atomic Orphan"}), 400)
                self.assertEqual(self.ok(self.get("/api/person-groups")), before)
