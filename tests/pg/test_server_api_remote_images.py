"""Saved remote images over HTTP on the PostgreSQL Library (#1351).

``GET /api/remote-images?url=`` serves a video thumbnail or a note figure
from the Library's saved copy: an editor's first view fetches and saves it,
later views never fetch; a reader's miss is served uncached; a URL the
Library does not name, one PRKS never fetches and a failed fetch are 404;
and a backup carries the copy through a restore. The domain rules are in
``tests/pg/test_objects_remote_images.py``.
"""

from __future__ import annotations

import http.client
import json
import shutil
import tempfile
import threading
import time
from io import BytesIO
from typing import Any, Sequence
from unittest import mock
from urllib.parse import quote

from backend.domain.maintenance import backup, restore
from backend.media import person_image
from backend.media.person_image import PortraitImage, decode_and_transcode
from backend.runtime import outbound
from backend.storage.objects import NAMESPACE_REMOTE_IMAGES, LocalFilesystemStorage, StorageKey
from tests.narrowing import require
from tests.pg.http_fixtures import NOT_PAGE_OR_USER_FETCHES
from tests.pg.server_api_fixtures import ServerApiTestCase
from tests import works_fixtures
from tests.acting_context import current_context

THUMB = "https://i.ytimg.example/vi/abc/hqdefault.jpg"
FIGURE = "https://figures.example/graph.png"
_FETCH = "backend.api.remote_images.fetch_and_prepare"


def png(color: tuple[int, int, int] = (120, 80, 200)) -> bytes:
    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (64, 32), color).save(buf, format="PNG")
    return buf.getvalue()


def picture(color: tuple[int, int, int] = (120, 80, 200)) -> PortraitImage:
    encoded = decode_and_transcode(png(color))
    assert encoded is not None
    return PortraitImage(*encoded)


class RemoteImageRouteTests(ServerApiTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.picture = picture()
        with self.acting():
            self.work_id = works_fixtures.add_work(self.facade.database, current_context(), self.facade.storage, "A talk", source_kind="video", source_url="https://www.youtube.com/watch?v=dQw4w9WgXcQ", thumb_url=THUMB)
        self.sql("INSERT INTO prks.work_notes (library_id, work_id, kind, body) VALUES (%s, %s, 'research', %s)",
                 (self.lib, self.work_id, f"![graph]({FIGURE})"))

    def image(self, url: str, cookies=None):
        return self.call("GET", "/api/remote-images?url=" + quote(url, safe=""),
                         cookies=self.cookies if cookies is None else cookies)

    def saved(self) -> set[str]:
        return {row["source_url"] for row in self.sql("SELECT source_url FROM prks.remote_images")}

    def test_the_first_view_saves_the_copy_and_later_views_never_fetch(self) -> None:
        fetch = mock.Mock(return_value=self.picture)
        with mock.patch(_FETCH, fetch):
            first = self.image(THUMB)
        self.assertEqual((first.status, first.raw), (200, self.picture.body))
        self.assertIn("image/webp", first.header("Content-Type")[0])
        self.assertEqual(first.header("Cache-Control"), ["no-store"])
        self.assertEqual(first.header("Content-Disposition"), ['attachment; filename="image.webp"'])
        etag = first.header("ETag")[0]
        self.assertEqual(fetch.call_args.args[0], THUMB)
        self.assertEqual(self.saved(), {THUMB})
        with mock.patch(_FETCH, side_effect=AssertionError("must use the saved copy")):
            again = self.image(THUMB)
            figure_missing = self.image(FIGURE + "?not=named")
            unchanged = self.call("GET", "/api/remote-images?url=" + quote(THUMB, safe=""),
                                  cookies=self.cookies, headers=[("If-None-Match", etag)])
        self.assertEqual((again.status, again.raw), (200, self.picture.body))
        self.assertEqual(again.header("ETag"), [etag])
        self.assertEqual((unchanged.status, unchanged.raw), (304, b""))
        self.assertEqual(figure_missing.status, 404)

    def test_a_url_with_a_fragment_is_saved_without_it(self) -> None:
        with_fragment = "https://figures.example/chart.png#page=2"
        self.sql("UPDATE prks.work_notes SET body = %s WHERE work_id = %s",
                 (f"![chart]({with_fragment})", self.work_id))
        self.sql("UPDATE prks.assets SET thumb_url = %s WHERE work_id = %s", (THUMB + "#t=1", self.work_id))
        with mock.patch(_FETCH, return_value=self.picture):
            self.assertEqual(self.image("https://figures.example/chart.png").status, 200)
            self.assertEqual(self.image(THUMB).status, 200)
            self.assertEqual(self.image(with_fragment).status, 404)
        self.assertEqual(self.saved(), {"https://figures.example/chart.png", THUMB})

    def test_a_plain_http_figure_the_library_names_is_never_fetched(self) -> None:
        plain = "http://figures.example/graph.png"
        kept = "http://figures.example/kept.png"
        self.sql("UPDATE prks.work_notes SET body = %s WHERE work_id = %s",
                 (f"![graph]({plain}) ![kept]({kept})", self.work_id))
        # A copy saved before PRKS fetched only https.
        from backend.domain.objects import remote_images

        objects = LocalFilesystemStorage.for_config(require(self.storage))
        with self.acting():
            remote_images.save(self.facade.database, current_context(), objects, kept, lambda url: self.picture)
        with mock.patch(_FETCH, side_effect=AssertionError("must not fetch")):
            self.assertEqual(self.image(plain).status, 404)
            served = self.image(kept)
        self.assertEqual((served.status, served.raw), (200, self.picture.body))
        self.assertEqual(self.saved(), {kept})

    def test_a_burst_of_figures_past_the_outbound_share_loads_every_one(self) -> None:
        # 4 threads: fetches may hold 3. The page asks for all 8 figures at once.
        figures = [f"https://figures.example/{n}.png" for n in range(8)]
        self.sql("UPDATE prks.work_notes SET body = %s WHERE work_id = %s",
                 ("\n".join(f"![{n}]({url})" for n, url in enumerate(figures)), self.work_id))
        self.serve(threads=4)
        body = png()

        def network(url: str, deadline: float, _service: outbound.Service) -> tuple[bytes, str]:
            time.sleep(0.15)
            return body, "image/png"

        statuses: dict[str, int] = {}

        def view(url: str) -> None:
            statuses[url] = self.image(url).status

        with mock.patch("backend.media.person_image._fetch_pinned", network):
            pages = [threading.Thread(target=view, args=(url,)) for url in figures]
            for page in pages:
                page.start()
            for page in pages:
                page.join(30)
        self.assertEqual(statuses, dict.fromkeys(figures, 200))
        self.assertEqual(self.saved(), set(figures))

    def test_a_figure_after_more_dead_hosts_than_slots_still_loads(self) -> None:
        # Two image slots; the dead hosts use their whole deadline.
        dead = [f"https://dead{n}.example/x.png" for n in range(2)]
        healthy = "https://figures.example/after.png"
        self.sql("UPDATE prks.work_notes SET body = %s WHERE work_id = %s",
                 (" ".join(f"![]({url})" for url in (*dead, healthy)), self.work_id))
        images = outbound.Service("Remote images", timeout_seconds=0.8, max_answer_bytes=1 << 20, concurrency=2,
                                  accept="image/*", user_agent="PRKS test")
        body = png()
        waiting = threading.Semaphore(0)

        def network(url: str, deadline: float, _service: outbound.Service) -> tuple[bytes, str] | None:
            if url in dead:
                waiting.release()
                time.sleep(max(0.0, deadline - time.monotonic()))
                return None
            time.sleep(0.1)
            return (body, "image/png") if time.monotonic() < deadline else None

        statuses: dict[str, int] = {}

        def view(url: str) -> None:
            statuses[url] = self.image(url).status

        with mock.patch.object(person_image, "IMAGES", images), \
                mock.patch.object(person_image, "_fetch_pinned", network):
            pages = [threading.Thread(target=view, args=(url,)) for url in dead]
            for page in pages:
                page.start()
            for _ in dead:  # both slots are held by dead hosts
                self.assertTrue(waiting.acquire(timeout=10))
            view(healthy)
            for page in pages:
                page.join(30)
        self.assertEqual(statuses, {**dict.fromkeys(dead, 404), healthy: 200})
        self.assertEqual(self.saved(), {healthy})

    def test_a_figure_in_a_note_is_saved(self) -> None:
        with mock.patch(_FETCH, return_value=self.picture):
            # The sanitizer's offline marker is ignored by the route.
            marked = self.get("/api/remote-images?url=" + quote(FIGURE, safe="") + "&figure=1")
            self.assertEqual(marked.status, 200)
        self.assertEqual(self.saved(), {FIGURE})

    def test_a_url_the_library_does_not_name_or_prks_never_fetches_is_404(self) -> None:
        with mock.patch(_FETCH, side_effect=AssertionError("must not fetch")):
            for url in ("https://elsewhere.example/x.png", "https://127.0.0.1/x.png", "javascript:alert(1)"):
                self.assertEqual(self.image(url).status, 404, url)
            self.assertEqual(self.get("/api/remote-images").status, 404)
            both = "/api/remote-images?url=" + quote(THUMB, safe="") + "&url=" + quote(FIGURE, safe="")
            self.assertEqual(self.get(both).status, 404)
        self.assertEqual(self.saved(), set())

    def test_a_failed_fetch_is_404_and_saves_nothing(self) -> None:
        with mock.patch(_FETCH, return_value=None):
            self.assertEqual(self.image(THUMB).status, 404)
        self.assertEqual(self.saved(), set())

    def test_a_readers_miss_is_served_and_never_saved(self) -> None:
        self.user("Reader", library=self.lib, role="reader")
        reader = self.session_cookie("Reader")
        with mock.patch(_FETCH, return_value=self.picture):
            served = self.image(THUMB, cookies=reader)
            elsewhere = self.image("https://elsewhere.example/x.png", cookies=reader)
        self.assertEqual((served.status, served.raw), (200, self.picture.body))
        self.assertEqual(elsewhere.status, 404)
        self.assertEqual(self.saved(), set(), "a reader never writes")

    def test_only_a_request_from_the_prks_page_saves(self) -> None:
        path = "/api/remote-images?url=" + quote(THUMB, safe="")
        with mock.patch(_FETCH, return_value=self.picture) as fetch:
            for headers in NOT_PAGE_OR_USER_FETCHES:
                with self.subTest(headers=headers):
                    served = self.call("GET", path, cookies=self.cookies, headers=headers)
                    self.assertEqual((served.status, served.body["code"]), (404, "IMAGE_NOT_AVAILABLE"))
            fetch.assert_not_called()
            served = self.call("GET", path, cookies=self.cookies, headers=[("Sec-Fetch-Site", "none")])
            self.assertEqual((served.status, served.raw), (200, self.picture.body))
            self.assertEqual(served.header("ETag"), [])
            self.assertEqual(self.saved(), set(), "only a same-origin request writes")
            self.assertEqual(self.image(THUMB).status, 200)
        self.assertEqual(self.saved(), {THUMB})

    def test_the_saved_copy_survives_a_backup_and_restore(self) -> None:
        with mock.patch(_FETCH, return_value=self.picture):
            self.assertEqual(self.image(THUMB).status, 200)
        out = tempfile.mkdtemp(prefix="prks-pg-remote-image-backup-")
        self.addCleanup(shutil.rmtree, out, True)
        objects = LocalFilesystemStorage.for_config(require(self.storage))
        archive = backup.write_backup(self.db.config.conninfo, objects, self.lib, out,
                                      prks_version="0.8.0-test", originator=None).path
        (locator,) = (row["locator"] for row in self.sql("SELECT locator FROM prks.remote_images"))
        self.sql("DELETE FROM prks.remote_images")
        # The restore must write the bytes back from the archive.
        objects.delete(StorageKey(NAMESPACE_REMOTE_IMAGES, locator))
        restore.restore_library(self.db.config.conninfo, objects, archive, self.lib,
                                owner_user_id=self.owner, staging_dir=out)
        self.assertEqual(self.saved(), {THUMB})
        # The restore cancelled the queued prune and enqueued one due now.
        prunes = self.sql("SELECT state, run_after <= now() AS due FROM prks.jobs WHERE kind = 'remote_images.prune'"
                          " ORDER BY created_at")
        self.assertEqual(prunes[-1], {"state": "queued", "due": True})
        with mock.patch(_FETCH, side_effect=AssertionError("must use the restored copy")):
            served = self.image(THUMB)
        self.assertEqual((served.status, served.raw), (200, self.picture.body))


class PastedImageRouteTests(ServerApiTestCase):
    PATH = "/api/note-images/" + "a1" * 16

    def put(self, body: Any, path: str = PATH, kind: str = "image/png",
            headers: Sequence[tuple[str, str]] = ()) -> Any:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        try:
            conn.putrequest("PUT", path, skip_host=True, skip_accept_encoding=True)
            sent = {"Host": f"127.0.0.1:{self.port}", "Origin": self.origin, "Content-Type": kind,
                    "Cookie": f"prks_session={self.cookies['prks_session']}",
                    "PRKS-Library-Epoch": str(self.library_epoch()), "Content-Length": str(len(body)), **dict(headers)}
            for name, value in sent.items():
                conn.putheader(name, value)
            conn.endheaders(body or None)
            res = conn.getresponse()
            return res.status, json.loads(res.read())
        finally:
            conn.close()

    def rows(self) -> int:
        return len(self.sql("SELECT 1 FROM prks.remote_images"))

    def test_a_pasted_picture_is_served_from_its_url_without_metadata(self) -> None:
        from PIL import Image

        photo = Image.new("RGB", (64, 32), (10, 20, 30))
        exif = photo.getexif()
        exif[0x0110] = "A camera"
        raw = BytesIO()
        photo.save(raw, "JPEG", exif=exif)
        status, answer = self.put(raw.getvalue(), kind="image/jpeg")
        self.assertEqual((status, answer), (200, {"url": "https://pasted.prks.invalid/" + "a1" * 16}))
        with mock.patch(_FETCH, side_effect=AssertionError("must not fetch")):
            served = self.call("GET", "/api/remote-images?url=" + quote(answer["url"], safe=""), cookies=self.cookies)
            unknown = self.call("GET", "/api/remote-images?url=" + quote(answer["url"][:-2] + "00", safe=""),
                                cookies=self.cookies)
        self.assertEqual((served.status, unknown.status), (200, 404))
        with Image.open(BytesIO(served.raw)) as shown:
            self.assertEqual((shown.size, dict(shown.getexif())), ((64, 32), {}))
        # The same id again, as after a lost answer.
        self.assertEqual(self.put(raw.getvalue(), kind="image/jpeg"), (200, answer))
        self.assertEqual(self.rows(), 1)

    def test_a_picture_keeps_its_size_up_to_the_limit(self) -> None:
        from PIL import Image

        raw = BytesIO()
        Image.new("L", (1400, 11_900), 255).save(raw, "PNG")
        status, answer = self.put(raw.getvalue())
        self.assertEqual(status, 200)
        served = self.call("GET", "/api/remote-images?url=" + quote(answer["url"], safe=""), cookies=self.cookies)
        with Image.open(BytesIO(served.raw)) as shown:
            self.assertEqual(shown.size, (1400, 11_900))

    def test_what_is_not_a_picture_is_refused_and_nothing_is_saved(self) -> None:
        for refusal, status, code in (
            (self.put(b"not a picture"), 422, "NOTE_IMAGE_UNREADABLE"),
            (self.put(b"<svg xmlns='http://www.w3.org/2000/svg'/>", kind="image/svg+xml"), 415, "unsupported_media_type"),
            (self.put(b"", headers=[("Content-Length", str(8 * 1024 * 1024 + 1))]), 413, "NOTE_IMAGE_TOO_LARGE"),
            (self.put(png(), path="/api/note-images/A1"), 400, "invalid_request"),
        ):
            with self.subTest(code=code):
                self.assertEqual((refusal[0], refusal[1].get("code")), (status, code), refusal)
        self.assertEqual(self.rows(), 0)
