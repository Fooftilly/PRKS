"""Where the original of an archive document lies (#2371), as citations write it."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, NamedTuple


class ArchivePlace(NamedTuple):
    archive: str
    collection: str
    #: ``Box 4, Folder 12``.
    location: str


def _part(label: str, value: str) -> str:
    """``4`` as ``Box 4``; ``Carton 4`` has its own word."""
    return f"{label} {value}" if value[:1].isdigit() else value


def archive_place(work: Mapping[str, Any]) -> ArchivePlace:
    archive, collection, box, folder = (
        " ".join(str(work.get(name) or "").split())
        for name in ("archive_name", "archive_collection", "archive_box", "archive_folder"))
    return ArchivePlace(archive, collection, ", ".join(filter(None, (_part("Box", box), _part("Folder", folder)))))
