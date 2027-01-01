"""``LocalFilesystemStorage``: the shared contract plus local-only specifics (§10.3)."""

import errno
import hashlib
import os
import subprocess
import sys
import tempfile
import time
import tracemalloc
import unittest
import zlib
from unittest.mock import Mock, patch

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _PROJECT_DIR not in sys.path:
    sys.path.insert(0, _PROJECT_DIR)

from backend.storage import objects
from backend.storage.config import StorageConfig
from backend.storage.objects import (
    NAMESPACE_ASSET_OBJECTS,
    NAMESPACE_PORTRAITS,
    InvalidStorageKey,
    LocalFilesystemStorage,
    LocalPathCapable,
    ObjectIntegrityError,
    ObjectNotFound,
    PartialGone,
    StorageFull,
    StorageKey,
    WriteSink,
)
from tests.storage_backend_contract import StorageBackendContract, _writer


class LocalStorageTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="prks-objects-")
        self.root = os.path.realpath(self._tmp.name)
        super().setUp()

    def tearDown(self):
        super().tearDown()
        self._tmp.cleanup()

    def make_backend(self) -> LocalFilesystemStorage:
        return LocalFilesystemStorage(self.root)


class TestLocalFilesystemStorageContract(
    StorageBackendContract[LocalFilesystemStorage], LocalStorageTestCase
):
    """The same suite a future object-storage backend must pass."""


class TestLocalSpecifics(LocalStorageTestCase):
    def setUp(self):
        super().setUp()
        self.backend = self.make_backend()
        self.key = StorageKey(NAMESPACE_ASSET_OBJECTS, "1700000000_abcd1234_paper.pdf")

    def test_layout_1_directories_are_unchanged(self):
        self.backend.put_new(self.key, _writer(b"pdf"))
        self.backend.put_new(StorageKey(NAMESPACE_PORTRAITS, "p_hash.webp"), _writer(b"img"))
        with open(os.path.join(self.root, "pdfs", self.key.name), "rb") as handle:
            self.assertEqual(handle.read(), b"pdf")
        self.assertTrue(os.path.isfile(os.path.join(self.root, "people", "p_hash.webp")))
        self.assertEqual(self.backend.backend_type, "local")

    def test_for_config_matches_storage_config_paths(self):
        cfg = StorageConfig.for_testing(self.root)
        backend = LocalFilesystemStorage.for_config(cfg)
        backend.put_new(self.key, _writer(b"x"))
        self.assertTrue(os.path.isfile(os.path.join(cfg.pdfs_dir, self.key.name)))

    def test_created_namespace_directories_are_owner_only(self):
        self.backend.put_new(self.key, _writer(b"x"))
        if os.name == "posix":
            self.assertEqual(os.stat(os.path.join(self.root, "pdfs")).st_mode & 0o777, 0o700)

    def test_no_temporaries_left_behind(self):
        self.backend.put_new(self.key, _writer(b"x"))
        self.backend.replace(self.key, _writer(b"y"))

        def boom(stream: WriteSink) -> None:
            stream.write(b"z")
            raise RuntimeError("fail")

        with self.assertRaises(RuntimeError):
            self.backend.replace(self.key, boom)
        with self.assertRaises(RuntimeError):
            self.backend.put_new(StorageKey(NAMESPACE_ASSET_OBJECTS, "other.pdf"), boom)
        self.assertEqual(os.listdir(os.path.join(self.root, "pdfs")), [self.key.name])

    def test_content_barrier_precedes_publication(self):
        events = []
        real_sync = objects.fsync_open_file
        real_link = os.link
        real_replace = os.replace

        def sync(fd):
            events.append("fsync")
            real_sync(fd)

        def link(src, dst, *a, **k):
            events.append("publish")
            return real_link(src, dst, *a, **k)

        def replace(src, dst, *a, **k):
            events.append("publish")
            return real_replace(src, dst, *a, **k)

        def dir_sync(path):
            events.append("dirsync")
            return True

        with (
            patch.object(objects, "fsync_open_file", sync),
            patch.object(objects, "fsync_directory", dir_sync),
            patch.object(objects.os, "link", link),
            patch.object(objects.os, "replace", replace),
        ):
            self.backend.put_new(self.key, _writer(b"x"))
            self.assertEqual(events[-3:], ["fsync", "publish", "dirsync"])
            events.clear()
            self.backend.replace(self.key, _writer(b"y"))
            self.assertEqual(events, ["fsync", "publish", "dirsync"])

    def test_failed_content_sync_publishes_nothing(self):
        def fail(_fd):
            raise OSError(5, "EIO")

        with patch.object(objects, "fsync_open_file", fail):
            with self.assertRaises(OSError):
                self.backend.put_new(self.key, _writer(b"x"))
        self.assertIsNone(self.backend.stat(self.key))
        self.backend.put_new(self.key, _writer(b"old"))
        with patch.object(objects, "fsync_open_file", fail):
            with self.assertRaises(OSError):
                self.backend.replace(self.key, _writer(b"new"))
        with self.backend.open_read(self.key) as handle:
            self.assertEqual(handle.read(), b"old")

    def test_directory_sync_failure_is_reported_not_fatal(self):
        with patch.object(objects, "fsync_directory", return_value=False):
            with self.assertLogs("prks.storage", level="WARNING") as logs:
                self.backend.put_new(self.key, _writer(b"x"))
        self.assertIn("storage_dir_sync_failed op=put_new", "\n".join(logs.output))
        self.assertNotIn(self.key.name, "\n".join(logs.output))

    def test_a_full_disk_is_told_at_each_step_of_a_new_object(self):
        full = OSError(errno.ENOSPC, "full")
        with patch("backend.storage.objects.os.mkdir", side_effect=full), self.assertRaises(StorageFull):
            self.make_backend().put_new(self.key, _writer(b"x"))
        backend = self.make_backend()
        backend.put_new(StorageKey(NAMESPACE_ASSET_OBJECTS, "other.pdf"), _writer(b"x"))
        with patch("backend.storage.objects.os.link", side_effect=full), self.assertRaises(StorageFull):
            backend.put_new(self.key, _writer(b"x"))
        self.assertIsNone(backend.stat(self.key))

    @unittest.skipIf(os.name == "nt", "Windows has no such modes")
    def test_only_the_owner_reads_a_partial_write_and_its_object(self):
        backend, part, key = self.make_backend(), "a" * 64, StorageKey(NAMESPACE_ASSET_OBJECTS, "talk.mp3")
        before = os.umask(0)
        try:
            backend.append_partial(part, 0, b"one", _MINE)
            modes = {os.stat(backend._partial_path(part, name)).st_mode & 0o777 for name in ("data", "state")}
            backend.put_partial(key, part, 3, _MINE, lambda _handle: None)
        finally:
            os.umask(before)
        self.assertEqual(modes, {0o600})
        with backend.local_path(key) as path:
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)

    def test_a_partial_write_goes_on_after_its_durable_bytes_and_becomes_an_object(self):
        backend, part = self.make_backend(), "a" * 64
        key = StorageKey(NAMESPACE_ASSET_OBJECTS, "talk.mp3")
        self.assertEqual((backend.partial_state(part)[0], backend.append_partial(part, 0, b"one ", _MINE)), (0, 4))
        self.assertEqual(backend.append_partial(part, 4, b"two ", _MINE), 8)
        self.assertEqual((backend.partial_sum(part), backend.partial_sum("d" * 64)), ((8, _MINE, zlib.crc32(b"one two ")), (0, "", 0)))
        for wrong in (4, 9):
            with self.assertRaises(PartialGone):
                backend.append_partial(part, wrong, b"x", _MINE)
        with patch("backend.storage.objects.fsync_open_file", side_effect=OSError(errno.ENOSPC, "full")), \
                self.assertRaises(StorageFull):
            backend.append_partial(part, 8, b"lost", _MINE)
        self.assertEqual(backend.partial_state(part)[0], 8)
        with patch("backend.storage.objects.os.replace", side_effect=OSError(errno.EDQUOT, "full")), \
                self.assertRaises(StorageFull):
            backend.append_partial(part, 8, b"lost", _MINE)
        self.assertEqual(backend.partial_state(part)[0], 8)
        self.assertEqual(backend.append_partial(part, 8, b"three", _MINE), 13)
        self.assertEqual(list(backend.iter_keys(NAMESPACE_ASSET_OBJECTS)), [])

        def busy(_handle):
            self.assertTrue(backend.partial_busy(part))
            with self.assertRaises(PartialGone):
                backend.append_partial(part, 13, b"x", _MINE)

        info = backend.put_partial(key, part, 13, _MINE, busy)
        self.assertEqual((info.size, info.sha256), (13, hashlib.sha256(b"one two three").hexdigest()))
        with backend.open_read(key) as handle:
            self.assertEqual(handle.read(), b"one two three")
        # It stays until the caller has named the object, and never changes the object.
        again = StorageKey(NAMESPACE_ASSET_OBJECTS, "again.mp3")
        self.assertEqual(backend.put_partial(again, part, 13, _MINE, lambda _handle: None).sha256, info.sha256)
        with self.assertRaises(PartialGone):
            backend.append_partial(part, 13, b"x", _MINE)
        backend.append_partial(part, 0, b"ONE", _MINE)
        self.assertTrue(backend.drop_partial(part, _MINE))
        with backend.open_read(key) as handle:
            self.assertEqual(handle.read(), b"one two three")
        self.assertEqual((backend.partial_state(part)[0], backend.partial_busy(part)), (0, False))
        self.assertEqual(sorted(os.listdir(os.path.join(self.root, "pdfs"))), ["again.mp3", "talk.mp3"])

    def test_the_sweep_leaves_a_partial_write_that_a_request_works_on(self):
        backend, part, key = self.make_backend(), "a" * 64, StorageKey(NAMESPACE_ASSET_OBJECTS, "talk.mp3")
        backend.append_partial(part, 0, b"old", _MINE)
        # A killed request leaves its lock file, whose time does not change when it is locked again.
        pdfs = os.path.join(self.root, "pdfs")
        names = [os.path.join(pdfs, f".prks-write-part-{part}-{name}.tmp") for name in ("data", "state", "lock")]
        with open(names[2], "w"):
            pass
        for name in names:
            os.utime(name, (1, 1))

        def sweep(_handle):
            self.assertEqual(backend.remove_stale_temporaries(NAMESPACE_ASSET_OBJECTS, older_than=1000, limit=9), 0)
            self.assertFalse(backend.drop_partial(part, _MINE))

        with patch("backend.storage.objects._PARTIAL_DROP_SECONDS", 0):
            self.assertEqual(backend.put_partial(key, part, 3, _MINE, sweep).sha256, hashlib.sha256(b"old").hexdigest())
        for name in names[:2]:
            os.utime(name, (1, 1))
        self.assertEqual(backend.remove_stale_temporaries(NAMESPACE_ASSET_OBJECTS, older_than=1000, limit=9), 2)
        self.assertEqual(os.listdir(pdfs), ["talk.mp3"])

    def test_the_sweep_of_a_lock_leaves_the_lock_of_a_new_request(self):
        backend, part = self.make_backend(), "a" * 64
        backend.append_partial(part, 0, b"old", _MINE)
        lock = os.path.join(self.root, "pdfs", f".prks-write-part-{part}-lock.tmp")
        with open(lock, "w"):
            pass
        os.utime(lock, (1, 1))
        removed, new = os.remove, []

        def remove(path):
            """A new request comes as soon as the lock is gone."""
            removed(path)
            if path == lock and not new:
                new.append(backend._alone(part))
                new[0].__enter__()

        with patch("backend.storage.objects.os.remove", remove):
            self.assertEqual(backend.remove_stale_temporaries(NAMESPACE_ASSET_OBJECTS, older_than=1000, limit=9), 1)
        self.assertTrue(backend.partial_busy(part))
        new[0].__exit__(None, None, None)

    def test_a_partial_write_follows_no_link(self):
        backend, part = self.make_backend(), "a" * 64
        backend.append_partial(part, 0, b"one ", _MINE)
        outside = os.path.join(self.root, "outside")
        for name in ("data", "state", "next"):
            with self.subTest(name=name):
                backend.append_partial(part, 0, b"one ", _MINE)
                with open(outside, "w") as handle:
                    handle.write(f"4 {_MINE}")
                path = os.path.join(self.root, "pdfs", f".prks-write-part-{part}-{name}.tmp")
                if os.path.lexists(path):
                    os.remove(path)
                os.symlink(outside, path)
                if name == "next":
                    self.assertEqual(backend.append_partial(part, 4, b"two", _MINE), 7)
                else:
                    self.assertEqual(backend.partial_state(part), (0, ""))
                    with self.assertRaises(PartialGone):
                        backend.append_partial(part, 4, b"two", _MINE)
                    self.assertEqual(backend.append_partial(part, 0, b"new", _MINE), 3)
                with open(outside) as handle:
                    self.assertEqual(handle.read(), f"4 {_MINE}")

    def test_a_partial_write_starts_again_or_is_dropped(self):
        backend, part = self.make_backend(), "b" * 64
        backend.append_partial(part, 0, b"old bytes", _MINE)
        self.assertEqual(backend.append_partial(part, 0, b"new", _MINE), 3)
        self.assertEqual(backend.partial_state(part)[0], 3)
        backend.drop_partial(part, _MINE)
        self.assertEqual(backend.partial_state(part)[0], 0)
        self.assertEqual(os.listdir(os.path.join(self.root, "pdfs")), [])
        with self.assertRaises(ValueError):
            backend.partial_state("../" + "b" * 61)

    def test_a_killed_request_leaves_the_durable_bytes_of_a_partial_write(self):
        backend, part = self.make_backend(), "c" * 64
        backend.append_partial(part, 0, b"one ", _MINE)
        killed = """
import os, sys
from backend.storage import objects
objects.fsync_open_file = lambda _fd: os._exit(9)
objects.LocalFilesystemStorage(sys.argv[1]).append_partial(sys.argv[2], 4, b"a longer part", "1" * 32)
"""
        self.assertEqual(subprocess.run([sys.executable, "-c", killed, self.root, part], cwd=_PROJECT_DIR).returncode, 9)
        self.assertEqual((backend.partial_state(part)[0], backend.partial_busy(part)), (4, False))
        self.assertEqual(backend.append_partial(part, 4, b"two", _MINE), 7)
        key = StorageKey(NAMESPACE_ASSET_OBJECTS, "talk.mp3")
        self.assertEqual(backend.put_partial(key, part, 7, _MINE, lambda _handle: None).sha256, hashlib.sha256(b"one two").hexdigest())
        backend.drop_partial(part, _MINE)
        self.assertEqual(os.listdir(os.path.join(self.root, "pdfs")), ["talk.mp3"])

    def test_a_partial_write_belongs_to_one_generation(self):
        backend, part, key = self.make_backend(), "d" * 64, StorageKey(NAMESPACE_ASSET_OBJECTS, "talk.mp3")
        backend.append_partial(part, 0, b"one ", _MINE)
        # Another file of the same name starts again and has as many bytes.
        backend.append_partial(part, 0, b"ONE ", _THEIRS)
        for refused in (lambda: backend.append_partial(part, 4, b"two", _MINE),
                        lambda: backend.put_partial(key, part, 4, _MINE, lambda _handle: None)):
            with self.assertRaises(PartialGone):
                refused()
        backend.drop_partial(part, _MINE)
        self.assertEqual(backend.partial_sum(part), (4, _THEIRS, zlib.crc32(b"ONE ")))
        self.assertEqual(backend.append_partial(part, 4, b"TWO", _MINE, takes=_THEIRS), 7)
        with self.assertRaises(PartialGone):
            backend.append_partial(part, 7, b"x", _THEIRS)
        backend.put_partial(key, part, 7, _MINE, lambda _handle: None)
        with backend.open_read(key) as handle:
            self.assertEqual(handle.read(), b"ONE TWO")

    def test_a_complete_partial_write_stays_when_the_disk_has_no_room_for_its_name(self):
        backend, part, key = self.make_backend(), "e" * 64, StorageKey(NAMESPACE_ASSET_OBJECTS, "talk.mp3")
        backend.append_partial(part, 0, b"one two", _MINE)
        full = OSError(errno.ENOSPC, "full")
        with patch("backend.storage.objects.os.link", side_effect=full), self.assertRaises(StorageFull):
            backend.put_partial(key, part, 7, _MINE, lambda _handle: None)
        self.assertEqual((backend.partial_state(part), backend.stat(key)), ((7, _MINE), None))
        self.assertEqual(backend.put_partial(key, part, 7, _MINE, lambda _handle: None).size, 7)

    def test_a_complete_partial_write_stays_when_its_first_bytes_cannot_be_read(self):
        backend, part, key = self.make_backend(), "e" * 64, StorageKey(NAMESPACE_ASSET_OBJECTS, "talk.mp3")
        backend.append_partial(part, 0, b"one two", _MINE)
        with self.assertRaises(OSError):
            backend.put_partial(key, part, 7, _MINE, Mock(side_effect=OSError(errno.EIO, "bad disk")))
        self.assertEqual((backend.partial_state(part), backend.stat(key)), ((7, _MINE), None))
        self.assertEqual(backend.put_partial(key, part, 7, _MINE, lambda _handle: None).size, 7)

    def test_a_part_does_not_look_at_the_other_files(self):
        backend, part = self.make_backend(), "f" * 64
        backend.append_partial(part, 0, b"one ", _MINE)
        with patch("backend.storage.objects.os.scandir", side_effect=AssertionError("reads the directory")), \
                patch("backend.storage.objects.os.listdir", side_effect=AssertionError("reads the directory")):
            self.assertEqual(backend.append_partial(part, 4, b"two", _MINE), 7)
            self.assertEqual((backend.partial_state(part), backend.partial_busy(part)), ((7, _MINE), False))
            backend.put_partial(StorageKey(NAMESPACE_ASSET_OBJECTS, "talk.mp3"), part, 7, _MINE, lambda _handle: None)

    def test_a_full_disk_is_told_and_leaves_nothing(self):
        backend, key = self.make_backend(), StorageKey(NAMESPACE_ASSET_OBJECTS, "full.pdf")

        def write(_sink):
            raise OSError(errno.ENOSPC, "No space left on device")

        with self.assertRaises(StorageFull):
            backend.put_new(key, write)
        self.assertEqual((backend.stat(key), os.listdir(os.path.join(self.root, "pdfs"))), (None, []))

    def test_a_delete_is_done_only_when_the_directory_is_synchronized(self):
        self.assertTrue(self.backend.delete(self.key), "no directory yet")
        self.backend.put_new(self.key, _writer(b"x"))
        with patch.object(objects, "fsync_directory", return_value=False):
            for attempt in ("removes the file", "finds it gone"):
                with self.subTest(attempt), self.assertRaises(OSError) as caught:
                    self.backend.delete(self.key)
                self.assertNotIn(self.key.name, str(caught.exception))
        self.assertIsNone(self.backend.stat(self.key))
        self.assertTrue(self.backend.delete(self.key))

    def test_filesystem_without_hard_links_uses_no_replace_rename(self):
        observed = []
        real_rename = objects.rename_noreplace

        def no_links(*_a, **_k):
            raise OSError(1, "EPERM")

        def watched(src, dst):
            # Nothing -- not even an empty reservation -- is under the key
            # until the single atomic publication.
            observed.append(os.path.lexists(dst))
            return real_rename(src, dst)

        with patch.object(objects.os, "link", no_links), patch.object(objects, "rename_noreplace", watched):
            self.backend.put_new(self.key, _writer(b"x"))
            with self.assertRaises(objects.ObjectExists):
                self.backend.put_new(self.key, _writer(b"y"))
        # The second attempt is refused before it writes anything.
        self.assertEqual(observed, [False])
        with self.backend.open_read(self.key) as handle:
            self.assertEqual(handle.read(), b"x")
        self.assertEqual(os.listdir(os.path.join(self.root, "pdfs")), [self.key.name])

    def test_without_any_exclusive_primitive_put_new_fails_closed(self):
        def no_links(*_a, **_k):
            raise OSError(1, "EPERM")

        def unsupported(_src, _dst):
            raise objects.ExclusivePublishUnsupported("none")

        with patch.object(objects.os, "link", no_links), patch.object(objects, "rename_noreplace", unsupported):
            with self.assertRaises(objects.ExclusivePublishUnsupported):
                self.backend.put_new(self.key, _writer(b"x"))
        self.assertIsNone(self.backend.stat(self.key))
        self.assertEqual(os.listdir(os.path.join(self.root, "pdfs")), [])

    def test_no_replace_rename_primitive(self):
        src = os.path.join(self.root, "src")
        dst = os.path.join(self.root, "dst")
        for path, body in ((src, b"new"), (dst, b"old")):
            with open(path, "wb") as handle:
                handle.write(body)
        try:
            with self.assertRaises(FileExistsError):
                objects.rename_noreplace(src, dst)
        except objects.ExclusivePublishUnsupported:  # pragma: no cover - platform
            self.skipTest("no-replace rename unavailable here")
        with open(dst, "rb") as handle:
            self.assertEqual(handle.read(), b"old")
        os.remove(dst)
        objects.rename_noreplace(src, dst)
        self.assertFalse(os.path.exists(src))

    def test_links_are_refused_everywhere(self):
        pdfs = os.path.join(self.root, "pdfs")
        os.mkdir(pdfs)
        outside = os.path.join(self.root, "outside.pdf")
        with open(outside, "wb") as handle:
            handle.write(b"secret")
        try:
            os.symlink(outside, os.path.join(pdfs, self.key.name))
        except (OSError, NotImplementedError) as exc:  # pragma: no cover
            self.skipTest(f"symlinks unavailable: {exc}")
        with self.assertRaises(ObjectIntegrityError):
            self.backend.stat(self.key)
        with self.assertRaises(ObjectIntegrityError):
            self.backend.open_read(self.key)
        with self.assertRaises(ObjectIntegrityError):
            self.backend.delete(self.key)
        with self.assertRaises(ObjectIntegrityError):
            self.backend.replace(self.key, _writer(b"x"))
        with self.assertRaises(ObjectIntegrityError):
            self.backend.put_new(self.key, _writer(b"x"))
        self.assertIsNone(self.backend.verify(self.key, "0" * 64))
        self.assertEqual(list(self.backend.iter_keys(NAMESPACE_ASSET_OBJECTS)), [])
        self.assertEqual(self.backend.list_keys(NAMESPACE_ASSET_OBJECTS, limit=10), [])
        with open(outside, "rb") as handle:
            self.assertEqual(handle.read(), b"secret")

    def test_namespace_directory_link_is_refused(self):
        elsewhere = os.path.join(self.root, "elsewhere")
        os.mkdir(elsewhere)
        try:
            os.symlink(elsewhere, os.path.join(self.root, "pdfs"))
        except (OSError, NotImplementedError) as exc:  # pragma: no cover
            self.skipTest(f"symlinks unavailable: {exc}")
        with self.assertRaises(ObjectIntegrityError):
            self.backend.put_new(self.key, _writer(b"x"))
        with self.assertRaises(ObjectIntegrityError):
            list(self.backend.iter_keys(NAMESPACE_ASSET_OBJECTS))
        with self.assertRaises(ObjectIntegrityError):
            self.backend.list_keys(NAMESPACE_ASSET_OBJECTS, limit=10)
        self.assertEqual(os.listdir(elsewhere), [])

    def test_root_is_resolved_once_at_construction(self):
        real = os.path.join(self.root, "real")
        os.mkdir(real)
        link = os.path.join(self.root, "link")
        try:
            os.symlink(real, link)
        except (OSError, NotImplementedError) as exc:  # pragma: no cover
            self.skipTest(f"symlinks unavailable: {exc}")
        backend = LocalFilesystemStorage(link)
        other = os.path.join(self.root, "other")
        os.mkdir(other)
        os.remove(link)
        os.symlink(other, link)
        backend.put_new(self.key, _writer(b"x"))
        self.assertTrue(os.path.isfile(os.path.join(real, "pdfs", self.key.name)))
        self.assertFalse(os.path.exists(os.path.join(other, "pdfs")))

    def test_iter_keys_skips_temporaries_directories_and_reserved_names(self):
        self.backend.put_new(self.key, _writer(b"x"))
        pdfs = os.path.join(self.root, "pdfs")
        for name in (".prks-write-abc.tmp", ".linearized_x.pdf", ".prks-cache-1.tmp"):
            open(os.path.join(pdfs, name), "w").close()
        os.mkdir(os.path.join(pdfs, "subdir"))
        self.assertEqual([k.name for k in self.backend.iter_keys(NAMESPACE_ASSET_OBJECTS)], [self.key.name])
        self.assertEqual([k.name for k in self.backend.list_keys(NAMESPACE_ASSET_OBJECTS, limit=1)],
                         [self.key.name], "skipped names take no place in a page")

    def test_stale_write_temporaries_are_removed_and_nothing_else(self):
        self.backend.put_new(self.key, _writer(b"x"))
        pdfs = os.path.join(self.root, "pdfs")
        now = time.time()
        stale, fresh = os.path.join(pdfs, ".prks-write-stale.tmp"), os.path.join(pdfs, ".prks-write-fresh.tmp")
        kept = [os.path.join(pdfs, name) for name in (".linearized_x.pdf", ".prks-cache-1.tmp", "notes.tmp")]
        for path in [stale, fresh, *kept]:
            open(path, "w").close()
        os.mkdir(os.path.join(pdfs, ".prks-write-dir.tmp"))
        for path in [stale, *kept, os.path.join(pdfs, self.key.name), os.path.join(pdfs, ".prks-write-dir.tmp")]:
            os.utime(path, (now - 3600, now - 3600))
        if hasattr(os, "symlink"):
            target = os.path.join(self.root, "outside")
            open(target, "w").close()
            link = os.path.join(pdfs, ".prks-write-link.tmp")
            os.symlink(target, link)
            os.utime(link, (now - 3600, now - 3600), follow_symlinks=False)
        removed = self.backend.remove_stale_temporaries(NAMESPACE_ASSET_OBJECTS, older_than=now - 60, limit=10)
        self.assertEqual(removed, 1)
        self.assertFalse(os.path.exists(stale))
        for path in [fresh, *kept, os.path.join(pdfs, ".prks-write-dir.tmp"), os.path.join(pdfs, self.key.name)]:
            self.assertTrue(os.path.exists(path), path)
        if hasattr(os, "symlink"):
            self.assertTrue(os.path.lexists(os.path.join(pdfs, ".prks-write-link.tmp")))
        self.assertEqual(self.backend.remove_stale_temporaries(NAMESPACE_PORTRAITS, older_than=now, limit=10), 0,
                         "a namespace with no directory has nothing to remove")
        with self.assertRaises(InvalidStorageKey):
            self.backend.remove_stale_temporaries("nope", older_than=now, limit=10)
        with self.assertRaises(ValueError):
            self.backend.remove_stale_temporaries(NAMESPACE_ASSET_OBJECTS, older_than=now, limit=0)

    def test_stale_temporary_removal_is_bounded_and_skips_what_it_cannot_remove(self):
        self.backend.put_new(self.key, _writer(b"x"))
        pdfs = os.path.join(self.root, "pdfs")
        past = time.time() - 3600
        paths = [os.path.join(pdfs, f".prks-write-{index}.tmp") for index in range(5)]
        for path in paths:
            open(path, "w").close()
            os.utime(path, (past, past))
        self.assertEqual(self.backend.remove_stale_temporaries(NAMESPACE_ASSET_OBJECTS, older_than=past + 1, limit=2), 2)
        self.assertEqual(sum(os.path.exists(path) for path in paths), 3, "the rest wait for the next sweep")
        real_remove = os.remove
        refused = {paths_left for paths_left in paths if os.path.exists(paths_left)}
        stuck = sorted(refused)[0]

        def remove(path, *args, **kwargs):
            if path == stuck:
                raise PermissionError("busy")
            return real_remove(path, *args, **kwargs)

        with patch.object(objects.os, "remove", remove):
            removed = self.backend.remove_stale_temporaries(NAMESPACE_ASSET_OBJECTS, older_than=past + 1, limit=10)
        self.assertEqual(removed, 2, "one that cannot be removed does not stop the others")
        self.assertEqual([path for path in paths if os.path.exists(path)], [stuck])

    def test_removal_checks_each_listed_temporary_again(self):
        self.backend.put_new(self.key, _writer(b"x"))
        pdfs = os.path.join(self.root, "pdfs")
        past = time.time() - 3600
        paths = {name: os.path.join(pdfs, name) for name in (".prks-write-a.tmp", ".prks-write-b.tmp")}
        for path in paths.values():
            open(path, "w").close()
            os.utime(path, (past, past))
        listed = self.backend.stale_temporaries(NAMESPACE_ASSET_OBJECTS, older_than=past + 1, limit=10)
        self.assertEqual(sorted(listed), sorted(paths))
        os.utime(paths[".prks-write-b.tmp"])  # its writer touched it after the scan
        names = [*listed, self.key.name, "../outside.tmp", ".prks-write-gone.tmp"]
        self.assertEqual(self.backend.remove_temporaries(NAMESPACE_ASSET_OBJECTS, names, older_than=past + 1), 1)
        self.assertFalse(os.path.exists(paths[".prks-write-a.tmp"]))
        self.assertTrue(os.path.exists(paths[".prks-write-b.tmp"]), "a temporary touched since the scan stays")
        self.assertTrue(os.path.exists(os.path.join(pdfs, self.key.name)), "a key is never removed")

    def _fill(self, count):
        pdfs = os.path.join(self.root, "pdfs")
        os.makedirs(pdfs, exist_ok=True)
        names = [f"{1700000000 + index}_{index:08x}_paper-with-a-longer-title.pdf" for index in range(count)]
        for name in names:
            open(os.path.join(pdfs, name), "wb").close()
        return sorted(names)

    def test_list_keys_reads_the_directory_once_per_page(self):
        names = self._fill(50)
        read: list[int] = []
        real_scandir = os.scandir

        def counting_scandir(path):
            read.append(0)
            with real_scandir(path) as it:
                for entry in it:
                    read[-1] += 1
                    yield entry

        class _Scandir:
            def __init__(self, path):
                self._it = counting_scandir(path)

            def __enter__(self):
                return self._it

            def __exit__(self, *exc):
                self._it.close()

        pages, after = [], None
        with patch.object(objects.os, "scandir", _Scandir):
            while page := self.backend.list_keys(NAMESPACE_ASSET_OBJECTS, after=after, limit=20):
                pages.append([k.name for k in page])
                after = page[-1].name
        self.assertEqual([len(page) for page in pages], [20, 20, 10])
        self.assertEqual(sum(pages, []), names)
        self.assertEqual(read, [50, 50, 50, 50], "one streaming pass per page, never one per key")

    def test_list_keys_holds_a_page_not_the_namespace(self):
        self._fill(4000)

        def peak(listing):
            tracemalloc.start()
            try:
                listing()
                return tracemalloc.get_traced_memory()[1]
            finally:
                tracemalloc.stop()

        full = peak(lambda: next(self.backend.iter_keys(NAMESPACE_ASSET_OBJECTS)))
        page = peak(lambda: self.backend.list_keys(NAMESPACE_ASSET_OBJECTS, limit=10))
        self.assertLess(page * 10, full, f"a page of 10 peaked at {page} bytes; the sorted listing at {full}")

    def test_drive_qualified_names_are_refused_with_windows_semantics(self):
        key = StorageKey(NAMESPACE_ASSET_OBJECTS, "C:paper.pdf")
        with patch.object(objects.paths, "windows_path_semantics", return_value=True):
            with self.assertRaises(InvalidStorageKey):
                self.backend.put_new(key, _writer(b"x"))
        self.assertFalse(os.path.exists(os.path.join(self.root, "pdfs", "paper.pdf")))

    def test_local_path_extension(self):
        self.assertIsInstance(self.backend, LocalPathCapable)
        with self.assertRaises(ObjectNotFound):
            with self.backend.local_path(self.key):
                pass
        self.backend.put_new(self.key, _writer(b"x"))
        with self.backend.local_path(self.key) as path:
            self.assertEqual(path, os.path.join(self.root, "pdfs", self.key.name))

    def test_version_token_is_local_stat_shape(self):
        info = self.backend.put_new(self.key, _writer(b"abc"))
        st = os.lstat(os.path.join(self.root, "pdfs", self.key.name))
        self.assertEqual(info.version, f"{st.st_mtime_ns}:{st.st_size}:{st.st_ino}")

_MINE, _THEIRS = "1" * 32, "2" * 32


if __name__ == "__main__":
    unittest.main()
