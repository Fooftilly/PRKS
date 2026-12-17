"""Uploaded archives staged for a restore (PG-C1 #640; §11.4).

``POST /api/backups/stage`` receives an archive into
``<root>/.prks-maintenance/restore-staged`` and verifies it (R0) here; a later
``POST /api/backups/restore`` names it by its token. A staged file is named
by its token and a hash of the uploading user, so another account's token
resolves to nothing. Uploads nobody restored are removed by the next stage
after :data:`STAGED_TTL_SECONDS`.
"""

from __future__ import annotations

import contextlib
import hashlib
import os
import re
import stat
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Optional

from backend.domain.maintenance.archive import Archive, check_schema, open_archive
from backend.domain.maintenance.connection import maintenance_connection
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS

STAGED_DIRNAME = os.path.join(".prks-maintenance", "restore-staged")
STAGED_TTL_SECONDS = 60 * 60
_STAGED_SUFFIX = ".staged"
TOKEN_RE = re.compile(r"^[0-9a-f]{32}$")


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


def regular_file(path: str) -> bool:
    """Whether ``path`` is a regular file; False when it is missing. Other stat errors raise."""
    try:
        return stat.S_ISREG(os.stat(path).st_mode)
    except FileNotFoundError:
        return False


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
            return path if regular_file(path) else None
    return None


def discard(path: str) -> None:
    with contextlib.suppress(FileNotFoundError):
        os.unlink(path)


def prune_staged(root: str, *, now: Optional[float] = None) -> int:
    """Remove staged uploads older than :data:`STAGED_TTL_SECONDS`."""
    removed = 0
    cutoff = (time.time() if now is None else now) - STAGED_TTL_SECONDS
    directory = staged_dir(root)
    for name in os.listdir(directory):
        if not name.endswith(_STAGED_SUFFIX):
            continue
        path = os.path.join(directory, name)
        try:
            if os.lstat(path).st_mtime < cutoff:
                os.unlink(path)
                removed += 1
        except FileNotFoundError:
            pass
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
    try:
        receive(path)
        with maintenance_connection(conninfo, actor=user_id, library_id=library_id) as conn, \
                open_archive(path, staging_dir=restore_dir) as archive:
            check_schema(conn, archive)
            summary = summarize(archive)
    except BaseException:
        discard(path)
        raise
    return Staged(token=token, summary=summary)


def summarize(archive: Archive) -> dict[str, Any]:
    def rows(table: str) -> Optional[int]:
        member = archive.tables.get("prks." + table)
        return member.rows if member is not None else None

    created_at = archive.manifest.get("created_at")
    # Optional manifest metadata that R0 does not check: anything but a string is unknown.
    return {"created_at": created_at if isinstance(created_at, str) else None, "works": rows("works"),
            # Only Asset bytes count as files; portraits and other objects do not.
            "pdf_files": sum(1 for key in archive.objects if key.namespace == NAMESPACE_ASSET_OBJECTS),
            "persons": rows("persons"),
            "annotations": rows("annotations")}
