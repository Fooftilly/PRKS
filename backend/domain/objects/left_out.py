"""The files that a Library names and its data root does not hold, because a backup left them out (#2364; §11.4).

A row says that the object is not in the store: a restore writes the rows
anew, and the entry point that stores such an object deletes its row.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any, LiteralString, Protocol

from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, StorageKey

_READ: LiteralString = """
SELECT name, byte_size, sha256 FROM prks.left_out_objects WHERE library_id = %(library_id)s
"""
_ADD: LiteralString = """
INSERT INTO prks.left_out_objects (library_id, name, byte_size, sha256)
VALUES (%(library_id)s, %(name)s, %(byte_size)s, %(sha256)s) ON CONFLICT DO NOTHING
"""
_FORGET: LiteralString = """
DELETE FROM prks.left_out_objects WHERE library_id = %(library_id)s AND name = ANY (%(names)s)
"""


@dataclass(frozen=True)
class LeftOut:
    size: int
    sha256: str


class _Execute(Protocol):
    def __call__(self, query: LiteralString, params: Mapping[str, Any], /) -> Any: ...


def recorded(execute: _Execute, library_id: str) -> dict[StorageKey, LeftOut]:
    """``execute`` answers rows as tuples."""
    return {StorageKey(NAMESPACE_ASSET_OBJECTS, name): LeftOut(int(size), sha256)
            for name, size, sha256 in execute(_READ, {"library_id": library_id}).fetchall()}


def add(execute: _Execute, library_id: str, files: Mapping[StorageKey, LeftOut]) -> None:
    for key, file in files.items():
        execute(_ADD, {"library_id": library_id, "name": key.name, "byte_size": file.size, "sha256": file.sha256})


def forget(execute: _Execute, library_id: str, keys: Iterable[StorageKey]) -> None:
    execute(_FORGET, {"library_id": library_id,
                      "names": [key.name for key in keys if key.namespace == NAMESPACE_ASSET_OBJECTS]})
