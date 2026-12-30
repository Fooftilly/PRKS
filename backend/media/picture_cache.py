"""The tile files of the stored pictures, in the derived cache of the data root (#2371).

The storage key of a picture names its tile file. The bytes of a key
never change, so a tile file never goes stale, and it goes with its picture
(:meth:`backend.storage.objects.LocalFilesystemStorage.delete`).
"""

from __future__ import annotations

import os
import tempfile
import threading
from collections.abc import Generator
from contextlib import contextmanager
from typing import BinaryIO, Optional

from backend.media import picture_tiles
from backend.media.derived_cache_publish import publish_derived_cache_file
from backend.storage.objects import StorageBackend, StorageKey, StorageObjectError, readable_path, tiles_name

_building: dict[str, threading.Lock] = {}
_building_guard = threading.Lock()


@contextmanager
def _alone(path: str) -> Generator[None]:
    """One build of a tile file at a time: the tiles of a view are asked for together."""
    with _building_guard:
        lock = _building.setdefault(path, threading.Lock())
    with lock:
        yield
    with _building_guard:
        if not lock.locked():
            _building.pop(path, None)


def make_tiles(storage: StorageBackend, key: StorageKey, cache_dir: str) -> str:
    """Make the tile file of the picture at ``key`` unless it is there; a status of ``picture_tiles``."""
    path = os.path.join(cache_dir, tiles_name(key))
    with _alone(path):
        if os.path.exists(path):
            return picture_tiles.OK
        with tempfile.TemporaryDirectory(prefix="prks-picture-") as scratch:
            target = os.path.join(scratch, "tiles")
            try:
                with readable_path(storage, key, suffix=os.path.splitext(key.name)[1]) as picture:
                    status = picture_tiles.build_bounded(picture, target)
            except (StorageObjectError, OSError):
                return picture_tiles.FAILED
            if status == picture_tiles.OK:
                publish_derived_cache_file(cache_dir, tiles_name(key), target)
            return status


def open_tiles(storage: StorageBackend, key: StorageKey, cache_dir: str) -> Optional[BinaryIO]:
    """The tile file of the picture at ``key``, made first when it is not there; None when it cannot be made."""
    for _ in range(2):
        try:
            return open(os.path.join(cache_dir, tiles_name(key)), "rb")
        except FileNotFoundError:
            if make_tiles(storage, key, cache_dir) != picture_tiles.OK:
                return None
    return None
