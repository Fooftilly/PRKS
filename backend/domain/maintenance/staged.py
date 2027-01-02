"""Uploaded archives staged for a restore (PG-C1 #640; §11.4).

``POST /api/backups/stage`` receives an archive into
``<root>/.prks-maintenance/restore-staged`` and verifies it (R0) here; a later
``POST /api/backups/restore`` names it by its token. A staged file is named
by its token and a hash of the uploading user, so another account's token
resolves to nothing. An upload is received and verified under a locked
``.receiving`` name and gets its ``.staged`` name only once verified, so its
:data:`STAGED_TTL_SECONDS` start then. Uploads nobody restored, and
receptions nobody holds, are removed by the next sweep after that time.
"""

from __future__ import annotations

import contextlib
import errno
import hashlib
import logging
import os
import re
import stat
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from itertools import chain
from typing import Any, Optional

from backend.domain.maintenance import missing
from backend.domain.maintenance.archive import Archive, check_schema, open_archive
from backend.domain.maintenance.connection import maintenance_connection
from backend.domain.maintenance.upload import RestoreError
from backend.runtime.log_safety import safe_error_type
from backend.storage.file_lock import ExclusiveFileLock, LockBusy, LockUnavailable
from backend.storage.fs_durability import fsync_directory, fsync_file_path
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS

STAGED_DIRNAME = os.path.join(".prks-maintenance", "restore-staged")
STAGED_TTL_SECONDS = 60 * 60
#: How many titles a summary names of the Works whose file the archive left out.
LEFT_OUT_TITLES = 50
_STAGED_SUFFIX = ".staged"
_RECEIVING_SUFFIX = ".receiving"
TOKEN_RE = re.compile(r"^[0-9a-f]{32}$")
LOGGER = logging.getLogger("prks.maintenance")


class SweepFailures:
    """Entries one sweep pass could not remove: the pass goes on and reports them in one warning."""

    def __init__(self, sweep: str) -> None:
        self.sweep = sweep
        self.first: Optional[str] = None
        self.count = 0

    def add(self, exc: BaseException) -> None:
        if isinstance(exc, LockUnavailable):
            reason = exc.reason
        elif isinstance(exc, OSError) and exc.errno is not None:
            reason = errno.errorcode.get(exc.errno, "EIO")
        else:
            reason = safe_error_type(exc)
        self.first = self.first or reason
        self.count += 1

    def report(self) -> None:
        if self.count:
            LOGGER.warning("maintenance_sweep_incomplete sweep=%s reason=%s count=%d",
                           self.sweep, self.first, self.count)


@dataclass(frozen=True)
class Staged:
    token: str
    summary: dict[str, Any]


def staged_dir(root: str) -> str:
    """``<root>/.prks-maintenance/restore-staged``, ``0700``, created on first use."""
    path = os.path.join(root, STAGED_DIRNAME)
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


def _staged_name(token: str, user_id: str) -> str:
    owner = hashlib.sha256(user_id.encode("utf-8")).hexdigest()[:32]
    return f"{token}.{owner}{_STAGED_SUFFIX}"


def staged_path(root: str, token: str, user_id: str) -> str:
    return os.path.join(staged_dir(root), _staged_name(token, user_id))


def _regular_stat(path: str) -> Optional[os.stat_result]:
    """``os.stat`` of ``path`` when it is a regular file; None when it is missing. Other stat errors raise."""
    try:
        found = os.stat(path)
    except FileNotFoundError:
        return None
    return found if stat.S_ISREG(found.st_mode) else None


def regular_file(path: str) -> bool:
    """Whether ``path`` is a regular file; False when it is missing. Other stat errors raise."""
    return _regular_stat(path) is not None


def find_staged(root: str, token: str, user_id: str) -> Optional[str]:
    """The archive ``user_id`` staged under ``token``, or None.

    The path is taken from the directory's own listing, never built from the
    request's token, so a token can only ever name a file already staged.
    """
    if not TOKEN_RE.fullmatch(token):
        return None
    expected = _staged_name(token, user_id)
    directory = staged_dir(root)
    for name in os.listdir(directory):
        if name == expected:
            path = os.path.join(directory, name)
            found = _regular_stat(path)
            # The sweep may delete an upload past its hour at any moment: it is gone already.
            if found is None or found.st_mtime < time.time() - STAGED_TTL_SECONDS:
                return None
            return path
    return None


def discard(path: str) -> None:
    with contextlib.suppress(FileNotFoundError):
        os.unlink(path)


def prune_staged(root: str, *, now: Optional[float] = None) -> int:
    """Remove staged uploads and receptions older than :data:`STAGED_TTL_SECONDS` that nobody holds.

    A reception in progress and an upload a restore holds are locked, so they stay.
    """
    removed = 0
    failures = SweepFailures("staged")
    cutoff = (time.time() if now is None else now) - STAGED_TTL_SECONDS
    directory = staged_dir(root)
    for name in os.listdir(directory):
        if not name.endswith((_STAGED_SUFFIX, _RECEIVING_SUFFIX)):
            continue
        path = os.path.join(directory, name)
        try:
            if os.lstat(path).st_mtime >= cutoff:
                continue
            lock = ExclusiveFileLock.acquire(path, create=False)
        except (FileNotFoundError, LockBusy):
            continue
        except LockUnavailable as exc:
            if exc.reason != "lock_file_missing":
                failures.add(exc)
            continue
        except OSError as exc:
            failures.add(exc)
            continue
        try:
            # A reception may have published and dated the file since the first look.
            if lock.fstat().st_mtime >= cutoff:
                continue
            os.unlink(path)
            removed += 1
        except FileNotFoundError:
            pass
        except OSError as exc:
            failures.add(exc)
        finally:
            lock.release()
    failures.report()
    return removed


def stage_archive(conninfo: str, root: str, user_id: str, library_id: str, restore_dir: str,
                  receive: Callable[[str], None]) -> Staged:
    """Receive an archive with ``receive(path)``, verify it (R0) and keep it for ``user_id``.

    ``library_id`` is the Library the upload was authorized for.

    Raises :class:`~backend.domain.maintenance.archive.ArchiveRefused` for an
    archive that fails verification; on any failure the staged file is removed.
    """
    prune_staged(root)
    token = uuid.uuid4().hex
    path = staged_path(root, token, user_id)
    receiving = path[:-len(_STAGED_SUFFIX)] + _RECEIVING_SUFFIX
    lock = ExclusiveFileLock.acquire(receiving)
    try:
        receive(receiving)
        with maintenance_connection(conninfo, actor=user_id, library_id=library_id) as conn, \
                open_archive(receiving, staging_dir=restore_dir) as archive:
            check_schema(conn, archive)
            summary = summarize(archive)
        try:
            os.rename(receiving, path)
            os.utime(path)
            # The sweep dates the upload by this mtime.
            fsync_file_path(path)
            # Without it a crash can bring the upload back as .receiving, which no token finds.
            durable = fsync_directory(os.path.dirname(path))
        except OSError:
            durable = False
        if not durable:
            raise RestoreError("staged_not_durable", "The upload could not be stored durably. Upload it again.",
                               http_status=507)
    except BaseException:
        for name in (receiving, path):
            # The first failure decides the answer; the sweep removes what stays after its TTL.
            try:
                discard(name)
            except OSError as exc:
                LOGGER.warning("staged_remove_failed error_type=%s", safe_error_type(exc))
        raise
    finally:
        lock.release()
    return Staged(token=token, summary=summary)


def summarize(archive: Archive) -> dict[str, Any]:
    def rows(table: str) -> Optional[int]:
        member = archive.tables.get("prks." + table)
        return member.rows if member is not None else None

    created_at = archive.manifest.get("created_at")
    # Optional manifest metadata that R0 does not check: anything but a string is unknown.
    return {"created_at": created_at if isinstance(created_at, str) else None, "works": rows("works"),
            # Only Asset bytes count as files; portraits and other objects do not.
            "pdf_files": sum(1 for key in chain(archive.objects, archive.left_out) if key.namespace == NAMESPACE_ASSET_OBJECTS),
            "persons": rows("persons"),
            "annotations": rows("annotations"),
            "left_out": _left_out(archive)}


def _left_out(archive: Archive) -> dict[str, Any]:
    """The files that the archive names and does not hold, and the first titles of their Works."""
    names = {key.name for key in archive.left_out}
    works: set[Any] = {work_id for work_id, name in missing.rows(archive, "prks.assets", ("work_id", "storage_locator"))
                       if name in names} if names else set()
    titles = sorted((title for work_id, title in missing.rows(archive, "prks.works", ("id", "title"))
                     if work_id in works), key=str.casefold) if works else []
    return {"files": len(names), "bytes": sum(file.size for file in archive.left_out.values()),
            "titles": titles[:LEFT_OUT_TITLES], "works": len(titles)}
