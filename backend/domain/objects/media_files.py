"""The sound files a Library takes: their formats, first bytes and content types (#2370).

The formats are those that every current browser plays. PRKS reads the format
from the bytes and serves the file under the type named here, never under one
that a client sent.
"""

from __future__ import annotations

import re
from typing import Final, Optional

#: Format (``prks.assets.media_format``, and the ending of the stored name) -> content type.
CONTENT_TYPES: Final[dict[str, str]] = {
    "mp3": "audio/mpeg",
    "m4a": "audio/mp4",
    "ogg": "audio/ogg",
    "flac": "audio/flac",
    "wav": "audio/wav",
}
FORMATS: Final[dict[str, str]] = {content_type: name for name, content_type in CONTENT_TYPES.items()}

#: As many first bytes as :func:`holds` needs.
HEAD_BYTES: Final = 12

# The brands of an MP4 file; a picture (HEIC, AVIF) and QuickTime name others.
_MP4_BRAND = re.compile(rb"M4[ABV] |mp4[12]|iso[m2-9]|MSNV|dash|3g[p2].")


def _mp3(head: bytes) -> bool:
    if head.startswith(b"ID3"):
        return True
    # A frame: eleven set bits, a known version, and layer I, II or III. AAC frames name layer 0.
    return (len(head) > 1 and head[0] == 0xFF and head[1] & 0xE0 == 0xE0
            and head[1] & 0x18 != 0x08 and head[1] & 0x06 != 0)


def holds(media_format: str, head: bytes) -> bool:
    """Whether ``head``, the first :data:`HEAD_BYTES` bytes, starts a file of this format."""
    if media_format == "mp3":
        return _mp3(head)
    if media_format == "m4a":
        return head[4:8] == b"ftyp" and _MP4_BRAND.fullmatch(head[8:12]) is not None
    if media_format == "wav":
        return head[:4] == b"RIFF" and head[8:12] == b"WAVE"
    return (media_format == "ogg" and head.startswith(b"OggS")) or (media_format == "flac" and head.startswith(b"fLaC"))


def format_of_name(name: str) -> Optional[str]:
    """The format that the ending of a stored name declares, or None."""
    stem, _, ending = name.rpartition(".")
    return ending if stem and ending in CONTENT_TYPES else None
