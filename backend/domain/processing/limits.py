"""How large one uploaded file may be, for each kind of file (#2364)."""

from __future__ import annotations

import os
from typing import Final, Optional

from backend.domain.objects.media_files import BOOKS, OTHERS, PICTURES, VIDEOS

DEFAULT_MAX_BYTES: Final = 2 * 1024 * 1024 * 1024
#: Kind of file -> the setting that limits it.
SETTINGS: Final[dict[str, str]] = {
    "pdf": "PRKS_MAX_PDF_BYTES",
    "sound": "PRKS_MAX_SOUND_BYTES",
    "video": "PRKS_MAX_VIDEO_BYTES",
    "picture": "PRKS_MAX_PICTURE_BYTES",
    "ebook": "PRKS_MAX_EBOOK_BYTES",
    "file": "PRKS_MAX_OTHER_FILE_BYTES",
}


def kind_of(media_format: Optional[str]) -> str:
    if media_format is None:
        return "pdf"
    if media_format in PICTURES:
        return "picture"
    if media_format in BOOKS:
        return "ebook"
    if media_format in OTHERS:
        return "file"
    return "video" if media_format in VIDEOS else "sound"


def max_bytes(kind: str) -> int:
    """The limit of ``kind``. A start refuses a value that is not a whole number from 1 up."""
    raw = (os.environ.get(SETTINGS[kind]) or "").strip()
    return int(raw, 10) if raw else DEFAULT_MAX_BYTES
