"""The PostgreSQL backup and restore directories under a storage root (PG-C2 #641).

Backup archives, staged uploads and private restore copies live in
``.prks-maintenance`` beside the root's own lease and claim files. These pin
that they share the root's one maintenance directory name, never take the
name of a root file, and that the startup and idle sweeps remove only their
own entries: the marker, the lease, the claim and anything they do not
recognise stay. No database is opened.
"""

import contextlib
import os
import shutil
import sys
import tempfile
import time
import unittest
from unittest import mock

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _PROJECT_DIR not in sys.path:
    sys.path.insert(0, _PROJECT_DIR)

from backend.domain.maintenance import jobs, staged
from backend.storage import root_marker
from backend.storage.file_lock import ExclusiveFileLock

_ROOT_FILES = (root_marker.ROOT_LOCK_NAME, root_marker.CLAIM_LOCK_NAME, root_marker.OPEN_LOCK_NAME)


class MaintenanceDirectoryTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="prks-maintenance-dirs-")
        self.addCleanup(shutil.rmtree, self.root, True)

    def test_every_directory_is_inside_the_one_maintenance_directory(self):
        self.assertEqual(root_marker.MARKER_FILENAME, "prks-root.json")
        for name in (jobs.ARCHIVE_DIRNAME, jobs.RESTORE_DIRNAME, staged.STAGED_DIRNAME):
            with self.subTest(name=name):
                parent, leaf = os.path.split(name)
                self.assertEqual(parent, root_marker.MAINTENANCE_DIRNAME)
                self.assertNotIn(leaf, _ROOT_FILES)

    def test_the_sweeps_leave_the_root_files_and_unknown_entries_alone(self):
        maintenance = os.path.join(self.root, root_marker.MAINTENANCE_DIRNAME)
        kept = []
        for directory in (maintenance, jobs.restore_dir(self.root), staged.staged_dir(self.root)):
            for name in _ROOT_FILES + ("notes.txt",):
                path = os.path.join(directory, name)
                with open(path, "wb") as handle:
                    handle.write(b"x")
                os.utime(path, (0, 0))  # older than any time-to-live
                kept.append(path)
        marker = os.path.join(self.root, root_marker.MARKER_FILENAME)
        with open(marker, "wb") as handle:
            handle.write(b"{}")
        kept.append(marker)
        stale_copy = os.path.join(jobs.restore_dir(self.root), "abandoned.upload")
        old_upload = staged.staged_path(self.root, "a" * 32, "U-1")
        for path in (stale_copy, old_upload):
            with open(path, "wb") as handle:
                handle.write(b"x")
            os.utime(path, (0, 0))

        self.assertEqual(jobs.prune_restore_copies(self.root), 1)
        self.assertEqual(staged.prune_staged(self.root), 1)
        self.assertFalse(os.path.exists(stale_copy))
        self.assertFalse(os.path.exists(old_upload))
        for path in kept:
            with self.subTest(path=os.path.relpath(path, self.root)):
                self.assertTrue(os.path.isfile(path))

    def test_a_sweep_during_verification_keeps_the_upload_and_its_hour_starts_at_publication(self):
        swept = []

        @contextlib.contextmanager
        def verifying(_conninfo, **_ids):
            # A sweep long after the reception started, while the archive is still being read.
            swept.append(staged.prune_staged(self.root, now=time.time() + 10 * staged.STAGED_TTL_SECONDS))
            yield None

        def receive(path):
            with open(path, "wb") as handle:
                handle.write(b"archive")
            os.utime(path, (0, 0))

        with mock.patch.object(staged, "maintenance_connection", verifying), \
                mock.patch.object(staged, "open_archive", lambda *_a, **_k: contextlib.nullcontext()), \
                mock.patch.object(staged, "check_schema"), \
                mock.patch.object(staged, "summarize", return_value={}):
            result = staged.stage_archive("", self.root, "U-1", "L-1", jobs.restore_dir(self.root), receive)
        self.assertEqual(swept, [0])
        path = staged.find_staged(self.root, result.token, "U-1")
        self.assertIsNotNone(path)
        self.assertEqual(staged.prune_staged(self.root), 0)
        self.assertEqual(staged.prune_staged(self.root, now=time.time() + staged.STAGED_TTL_SECONDS + 5), 1)

    def test_publication_syncs_the_directory_and_an_unsynced_upload_is_refused_and_removed(self):
        from backend.domain.maintenance.upload import RestoreError

        def receive(path):
            with open(path, "wb") as handle:
                handle.write(b"archive")

        directory = staged.staged_dir(self.root)
        for durable in (True, False):
            with self.subTest(durable=durable), \
                    mock.patch.object(staged, "maintenance_connection", lambda _c, **_ids: contextlib.nullcontext()), \
                    mock.patch.object(staged, "open_archive", lambda *_a, **_k: contextlib.nullcontext()), \
                    mock.patch.object(staged, "check_schema"), \
                    mock.patch.object(staged, "summarize", return_value={}), \
                    mock.patch.object(staged, "fsync_directory", return_value=durable) as sync:
                if durable:
                    result = staged.stage_archive("", self.root, "U-1", "L-1", jobs.restore_dir(self.root), receive)
                    self.assertIsNotNone(staged.find_staged(self.root, result.token, "U-1"))
                else:
                    before = sorted(os.listdir(directory))
                    with self.assertRaises(RestoreError) as caught:
                        staged.stage_archive("", self.root, "U-1", "L-1", jobs.restore_dir(self.root), receive)
                    self.assertEqual((caught.exception.reason, caught.exception.http_status),
                                     ("staged_not_durable", 507))
                    self.assertEqual(sorted(os.listdir(directory)), before)
                sync.assert_called_once_with(directory)

    def test_a_storage_error_while_publishing_is_refused_and_removed_and_a_retry_works(self):
        import errno

        from backend.domain.maintenance.upload import RestoreError

        def receive(path):
            with open(path, "wb") as handle:
                handle.write(b"archive")

        directory = staged.staged_dir(self.root)
        failures = ((staged.os, "rename", OSError(errno.ENOSPC, "No space left on device")),
                    (staged.os, "utime", OSError(errno.EIO, "Input/output error")),
                    (staged, "fsync_file_path", OSError(errno.EIO, "Input/output error")))
        with mock.patch.object(staged, "maintenance_connection", lambda _c, **_ids: contextlib.nullcontext()), \
                mock.patch.object(staged, "open_archive", lambda *_a, **_k: contextlib.nullcontext()), \
                mock.patch.object(staged, "check_schema"), \
                mock.patch.object(staged, "summarize", return_value={}):
            for owner, name, error in failures:
                with self.subTest(step=name):
                    os.makedirs(directory, exist_ok=True)
                    before = sorted(os.listdir(directory))
                    with mock.patch.object(owner, name, side_effect=error), \
                            self.assertRaises(RestoreError) as caught:
                        staged.stage_archive("", self.root, "U-1", "L-1", jobs.restore_dir(self.root), receive)
                    self.assertEqual((caught.exception.reason, caught.exception.http_status),
                                     ("staged_not_durable", 507))
                    self.assertEqual(sorted(os.listdir(directory)), before)
            result = staged.stage_archive("", self.root, "U-1", "L-1", jobs.restore_dir(self.root), receive)
            self.assertIsNotNone(staged.find_staged(self.root, result.token, "U-1"))

    def test_a_cleanup_failure_keeps_the_publication_error_and_releases_the_lock(self):
        import errno

        from backend.domain.maintenance.upload import RestoreError

        def receive(path):
            with open(path, "wb") as handle:
                handle.write(b"archive")

        denied = OSError(errno.EACCES, "Permission denied")

        def unlink(path):
            if not os.path.lexists(path):
                raise FileNotFoundError(errno.ENOENT, "No such file or directory")
            raise denied

        with mock.patch.object(staged, "maintenance_connection", lambda _c, **_ids: contextlib.nullcontext()), \
                mock.patch.object(staged, "open_archive", lambda *_a, **_k: contextlib.nullcontext()), \
                mock.patch.object(staged, "check_schema"), \
                mock.patch.object(staged, "summarize", return_value={}):
            with mock.patch.object(staged.os, "rename", side_effect=denied), \
                    mock.patch.object(staged.os, "unlink", side_effect=unlink), \
                    self.assertLogs(staged.LOGGER, "WARNING") as logs, \
                    self.assertRaises(RestoreError) as caught:
                staged.stage_archive("", self.root, "U-1", "L-1", jobs.restore_dir(self.root), receive)
            self.assertEqual((caught.exception.reason, caught.exception.http_status), ("staged_not_durable", 507))
            self.assertEqual(logs.output, ["WARNING:prks.maintenance:staged_remove_failed error_type=PermissionError"])
            (left,) = [name for name in os.listdir(staged.staged_dir(self.root)) if name.endswith(".receiving")]
            left = os.path.join(staged.staged_dir(self.root), left)
            with ExclusiveFileLock.acquire(left, create=False):
                pass
            self.assertNotIn(self.root, "\n".join(logs.output))
            os.utime(left, (0, 0))
            self.assertEqual(staged.prune_staged(self.root), 1)
            result = staged.stage_archive("", self.root, "U-1", "L-1", jobs.restore_dir(self.root), receive)
            self.assertIsNotNone(staged.find_staged(self.root, result.token, "U-1"))

    def test_an_abandoned_reception_is_swept_and_a_held_one_is_kept(self):
        directory = staged.staged_dir(self.root)
        abandoned = os.path.join(directory, "a" * 32 + ".owner.receiving")
        held = os.path.join(directory, "b" * 32 + ".owner.receiving")
        for path in (abandoned, held):
            with open(path, "wb") as handle:
                handle.write(b"x")
            os.utime(path, (0, 0))
        with ExclusiveFileLock.acquire(held, create=False):
            self.assertEqual(staged.prune_staged(self.root), 1)
        self.assertEqual((os.path.exists(abandoned), os.path.exists(held)), (False, True))

    def test_a_lock_failure_is_reported_and_the_next_sweep_removes_the_file(self):
        from backend.storage.file_lock import LockUnavailable

        unreadable = staged.staged_path(self.root, "1" * 32, "U-1")
        removable = staged.staged_path(self.root, "2" * 32, "U-1")
        stale_copy = os.path.join(jobs.restore_dir(self.root), "c.upload")
        for path in (unreadable, removable, stale_copy):
            with open(path, "wb") as handle:
                handle.write(b"x")
            os.utime(path, (0, 0))
        acquire = ExclusiveFileLock.acquire

        def unopenable(target, **kwargs):
            if target in (unreadable, stale_copy):
                raise LockUnavailable("lock_file_unopenable")
            return acquire(target, **kwargs)

        with mock.patch.object(ExclusiveFileLock, "acquire", side_effect=unopenable), \
                self.assertLogs(staged.LOGGER, "WARNING") as logs:
            self.assertEqual(staged.prune_staged(self.root), 1)
            self.assertEqual(jobs.prune_restore_copies(self.root), 0)
        self.assertEqual(logs.output, [
            "WARNING:prks.maintenance:maintenance_sweep_incomplete sweep=staged reason=lock_file_unopenable count=1",
            "WARNING:prks.maintenance:maintenance_sweep_incomplete sweep=restore_copies "
            "reason=lock_file_unopenable count=1",
        ])
        self.assertEqual((os.path.exists(unreadable), os.path.exists(removable)), (True, False))
        self.assertEqual((staged.prune_staged(self.root), jobs.prune_restore_copies(self.root)), (1, 1))
        self.assertFalse(os.path.exists(unreadable) or os.path.exists(stale_copy))

    def test_a_token_only_names_a_file_its_user_staged(self):
        path = staged.staged_path(self.root, "b" * 32, "U-1")
        with open(path, "wb") as handle:
            handle.write(b"x")
        self.assertEqual(staged.find_staged(self.root, "b" * 32, "U-1"), path)
        for token, user in (("b" * 32, "U-2"), ("../" + "b" * 29, "U-1"), ("B" * 32, "U-1"), ("", "U-1")):
            with self.subTest(token=token, user=user):
                self.assertIsNone(staged.find_staged(self.root, token, user))

    def test_a_sweep_rechecks_the_age_under_the_lock(self):
        path = staged.staged_path(self.root, "c" * 32, "U-1")
        with open(path, "wb") as handle:
            handle.write(b"x")
        os.utime(path, (0, 0))
        acquire = ExclusiveFileLock.acquire

        def published_meanwhile(target, **kwargs):
            # The reception publishes and dates the file between the sweep's first look and its lock.
            os.utime(target)
            return acquire(target, **kwargs)

        with mock.patch.object(staged.ExclusiveFileLock, "acquire", side_effect=published_meanwhile):
            self.assertEqual(staged.prune_staged(self.root), 0)
        self.assertEqual(staged.find_staged(self.root, "c" * 32, "U-1"), path)

    def test_an_upload_past_its_hour_is_unknown_even_while_the_sweep_holds_it(self):
        from types import SimpleNamespace

        from backend.api import maintenance

        path = staged.staged_path(self.root, "d" * 32, "U-1")
        with open(path, "wb") as handle:
            handle.write(b"x")
        aged = time.time() - staged.STAGED_TTL_SECONDS - 5
        os.utime(path, (aged, aged))
        self.assertIsNone(staged.find_staged(self.root, "d" * 32, "U-1"))
        ctx = SimpleNamespace(user_id="U-1", library_id="LIB-1")
        with ExclusiveFileLock.acquire(path, create=False), \
                mock.patch.object(jobs, "authorize_admin"), \
                mock.patch.object(maintenance, "_record") as record:
            status, body, _ = maintenance.restore_staged(SimpleNamespace(database=None), ctx, self.root,
                                                         {"token": "d" * 32, "confirm": maintenance.CONFIRM})
        self.assertEqual((status, body["reason"]), (400, "unknown_token"))
        self.assertEqual([call.args[3] for call in record.call_args_list], ["unknown_token"])

    def test_an_upload_that_expires_between_lookup_and_restore_is_unknown(self):
        """The lookup finds the upload in its last moment; the sweep then locks or removes it."""
        from types import SimpleNamespace

        from backend.api import maintenance
        from backend.domain.objects import jobs as object_jobs

        def swept_and_paused(path):
            os.utime(path, (0, 0))
            return ExclusiveFileLock.acquire(path, create=False)

        def swept(path):
            os.unlink(path)

        def another_restore(path):
            return ExclusiveFileLock.acquire(path, create=False)

        ctx = SimpleNamespace(user_id="U-1", library_id="LIB-1")
        for after_lookup, answer in ((swept_and_paused, (400, "unknown_token")), (swept, (400, "unknown_token")),
                                     (another_restore, (507, "lock_busy"))):
            path = staged.staged_path(self.root, "f" * 32, "U-1")
            with open(path, "wb") as handle:
                handle.write(b"x")
            last_moment = time.time() - staged.STAGED_TTL_SECONDS + 60
            os.utime(path, (last_moment, last_moment))
            held = []

            def after(_root, after_lookup=after_lookup, path=path, held=held):
                held.append(after_lookup(path))
                return object()

            with self.subTest(after_lookup=after_lookup.__name__), \
                    mock.patch.object(jobs, "authorize_admin"), \
                    mock.patch.object(object_jobs, "root_storage", side_effect=after), \
                    mock.patch.object(maintenance, "_record") as record:
                status, body, _ = maintenance.restore_staged(SimpleNamespace(database=None), ctx, self.root,
                                                             {"token": "f" * 32, "confirm": maintenance.CONFIRM})
                self.assertEqual((status, body["reason"]), answer)
                self.assertEqual([call.args[3] for call in record.call_args_list], [answer[1]])
            for lock in filter(None, held):
                lock.release()
            staged.discard(path)

    def test_a_storage_error_after_the_lookup_stays_a_storage_error(self):
        from types import SimpleNamespace

        from backend.api import maintenance
        from backend.domain.objects import jobs as object_jobs

        path = staged.staged_path(self.root, "a" * 32, "U-1")
        with open(path, "wb") as handle:
            handle.write(b"x")
        ctx = SimpleNamespace(user_id="U-1", library_id="LIB-1")
        with mock.patch.object(jobs, "authorize_admin"), \
                mock.patch.object(object_jobs, "root_storage", return_value=object()), \
                mock.patch.object(jobs.os, "rename", side_effect=OSError(28, "No space left on device")), \
                mock.patch.object(maintenance, "_record"):
            status, body, _ = maintenance.restore_staged(SimpleNamespace(database=None), ctx, self.root,
                                                         {"token": "a" * 32, "confirm": maintenance.CONFIRM})
        self.assertEqual((status, body["reason"]), (507, "ENOSPC"))
        self.assertEqual(staged.find_staged(self.root, "a" * 32, "U-1"), path)

    def test_no_maintenance_module_extracts_an_archive_wholesale(self):
        """Restore reads each member through the archive's checks, never ``extractall``."""
        directory = os.path.join(_PROJECT_DIR, "backend", "domain", "maintenance")
        for name in sorted(os.listdir(directory)):
            if name.endswith(".py"):
                with self.subTest(module=name), open(os.path.join(directory, name), encoding="utf-8") as handle:
                    self.assertNotIn("extractall", handle.read())


if __name__ == "__main__":
    unittest.main()
