"""The PDF of a Work as a file to take away: a copy with its details, or the upload itself (#2247).

The details are the ones the Work shows: the record and credits of its
primary Manifestation, formatted by ``csl_format``. Tags can be private, so
they are written only when asked for; notes and reminders never are. The
stored files are only read.
"""

from __future__ import annotations

import os
import re
from collections.abc import Generator
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Any, LiteralString

from backend.db.database import Database
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.works import projection
from backend.domain.works.citation import target_credits
from backend.domain.works.csl_format import format_csl
from backend.pdf import pdf_details
from backend.storage.objects import (
    NAMESPACE_ASSET_OBJECTS,
    StorageBackend,
    StorageKey,
    StorageObjectError,
    readable_path,
)
from backend.version import PRKS_VERSION

PRODUCER = f"PRKS {PRKS_VERSION}"
MAX_NAME_CHARS = 120

_SOURCE: LiteralString = """
SELECT source_locator FROM prks.assets
WHERE library_id = %(library_id)s AND id = %(asset_id)s AND kind = 'managed_file'
"""
_TAGS: LiteralString = """
SELECT t.name FROM prks.work_tags wt
JOIN prks.tags t ON t.library_id = wt.library_id AND t.id = wt.tag_id
WHERE wt.library_id = %(library_id)s AND wt.work_id = %(work_id)s
ORDER BY t.name COLLATE prks.name_order, t.id COLLATE "C"
"""

# Characters that Windows, macOS or a header cannot hold in a file name.
_UNSAFE_NAME = re.compile(r'[\x00-\x1f\x7f-\x9f<>:"/\\|?*\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+')
# What XML 1.0 has no way to write.
_NOT_XML = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")


class NotFound(LookupError):
    """No such Work, or it has no stored PDF."""


def _name(author: dict[str, str]) -> str:
    return " ".join(part for part in (author.get("given"), author.get("family"), author.get("literal")) if part)


def _date(item: dict[str, Any]) -> str:
    """The first issued date as W3CDTF; "" for none, or one before the common era."""
    parts = (item.get("issued") or {}).get("date-parts") or [[]]
    if not parts[0] or parts[0][0] < 1:
        return ""
    return "-".join(f"{part:0{4 if at == 0 else 2}d}" for at, part in enumerate(parts[0]))


def details_of(item: dict[str, Any], tags: tuple[str, ...], written_at: datetime) -> pdf_details.Details:
    """What the copy says about the CSL ``item``."""

    def text(key: str) -> str:
        return _NOT_XML.sub("", str(item.get(key) or ""))

    return pdf_details.Details(
        producer=PRODUCER, written_at=written_at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        title=text("title"), creators=tuple(_NOT_XML.sub("", _name(one)) for one in item.get("author") or ()),
        description=text("abstract"), subjects=tuple(_NOT_XML.sub("", tag) for tag in tags),
        date=_date(item), publisher=text("publisher"), publication=text("container-title"),
        volume=text("volume"), number=text("issue"), pages=text("page"), doi=text("DOI"))


def file_name(item: dict[str, Any]) -> str:
    """``Author Year - Title.pdf`` with what the item has of them."""
    authors = item.get("author") or []
    author = (authors[0].get("family") or authors[0].get("literal") or "") if authors else ""
    year = _date(item)[:4].lstrip("0")
    lead = " ".join(part for part in (author, "et al." if len(authors) > 1 else "", year) if part)
    name = " - ".join(part for part in (lead, str(item.get("title") or "")) if part)
    safe = re.sub(r"\s+", " ", _UNSAFE_NAME.sub(" ", name))[:MAX_NAME_CHARS].strip(" .")
    return f"{safe or 'document'}.pdf"


def _read(scope: LibraryScope, work_id: str, with_tags: bool) -> tuple[dict[str, Any], str, str, tuple[str, ...]]:
    """The CSL item, the working and the pristine object, and the tags."""
    row = scope.execute(projection.WORK_ROWS_SQL + projection.BY_ID_SQL, {"work_id": work_id}).fetchone()
    work = None if row is None else projection.work_core(row)
    if work is None or work["source_kind"] != "pdf" or not work["storage_locator"]:
        raise NotFound()
    source = scope.execute(_SOURCE, {"asset_id": work["primary_asset_id"]}).fetchone()
    tags = scope.execute(_TAGS, {"work_id": work_id}).fetchall() if with_tags else []
    credits = target_credits(scope, work_id, work["primary_manifestation_id"])
    working = str(work["storage_locator"])
    return (format_csl(work_id, work, credits, video=False), working,
            str((source or {}).get("source_locator") or working), tuple(str(tag["name"]) for tag in tags))


@contextmanager
def _stored(storage: StorageBackend, locator: str) -> Generator[str, None, None]:
    try:
        with readable_path(storage, StorageKey(NAMESPACE_ASSET_OBJECTS, locator)) as path:
            yield path
    except (StorageObjectError, OSError):
        raise NotFound() from None


def write_copy(db: Database, ctx: RequestContext, storage: StorageBackend, work_id: str, *,
               with_tags: bool, directory: str) -> tuple[str, str]:
    """Write the PDF with its details into ``directory``: the path, and the name to download it under.

    Raises :class:`NotFound` and ``pdf_details.DetailsRefused``.
    """
    item, working, _pristine, tags = library_query(db, ctx, lambda scope: _read(scope, work_id, with_tags))
    target = os.path.join(directory, "copy.pdf")
    with _stored(storage, working) as path:
        pdf_details.write(path, target, details_of(item, tags, datetime.now(UTC)))
    return target, file_name(item)


def details(db: Database, ctx: RequestContext, work_id: str) -> pdf_details.Details:
    """What :func:`write_copy` would write now, with every Tag it could name."""
    item, _working, _pristine, tags = library_query(db, ctx, lambda scope: _read(scope, work_id, True))
    return details_of(item, tags, datetime.now(UTC))


def original(db: Database, ctx: RequestContext, work_id: str) -> tuple[StorageKey, str]:
    """The object that holds the bytes as they were uploaded, and the name to download it under."""
    item, _working, pristine, _tags = library_query(db, ctx, lambda scope: _read(scope, work_id, False))
    return StorageKey(NAMESPACE_ASSET_OBJECTS, pristine), file_name(item)
