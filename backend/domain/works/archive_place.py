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
    """``4``, ``A`` or ``B12`` as ``Box 4``; ``Carton 4`` and ``Letters`` have a word of their own."""
    named = value.casefold().startswith(label.casefold())
    code = " " not in value and (len(value) == 1 or value.isupper() or any(sign.isdigit() for sign in value))
    return f"{label} {value}" if value[:1].isdigit() or (code and not named) else value


def archive_place(work: Mapping[str, Any]) -> ArchivePlace:
    archive, collection, box, folder = (
        " ".join(str(work.get(name) or "").split())
        for name in ("archive_name", "archive_collection", "archive_box", "archive_folder"))
    return ArchivePlace(archive, collection, ", ".join(filter(None, (_part("Box", box), _part("Folder", folder)))))
