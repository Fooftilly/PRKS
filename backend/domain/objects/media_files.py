"""The sound files, videos, pictures, e-books and texts a Library takes: their formats, first bytes and content types.

The sound formats are those that every current browser plays. Of a video, the
browser decides: MOV and MKV play in some, and a format says nothing of the
codecs in it. A picture can be
of any format that :mod:`backend.media.picture_tiles` decodes. PRKS reads the
format from the bytes and serves the file under the type named here, never
under one that a client sent.
"""

from __future__ import annotations

import codecs
import re
from collections.abc import Iterable
from typing import Final, Optional

from backend.media.text_file import encoding_of

SOUNDS: Final[dict[str, str]] = {
    "mp3": "audio/mpeg",
    "m4a": "audio/mp4",
    "ogg": "audio/ogg",
    "flac": "audio/flac",
    "wav": "audio/wav",
}
VIDEOS: Final[dict[str, str]] = {
    "mp4": "video/mp4",
    "webm": "video/webm",
    "mov": "video/quicktime",
    "mkv": "video/x-matroska",
}
PICTURES: Final[dict[str, str]] = {
    "jpg": "image/jpeg",
    "png": "image/png",
    "webp": "image/webp",
    "gif": "image/gif",
    "bmp": "image/bmp",
    "tif": "image/tiff",
    "avif": "image/avif",
    "heic": "image/heic",
}
BOOKS: Final[dict[str, str]] = {"epub": "application/epub+zip"}
#: The reader finds the letters that a text is written in; the type names none.
TEXTS: Final[dict[str, str]] = {"txt": "text/plain", "md": "text/markdown"}
OTHERS: Final[dict[str, str]] = {"bin": "application/octet-stream"}
#: Format (``prks.assets.media_format``, and the ending of the stored name) -> content type.
CONTENT_TYPES: Final[dict[str, str]] = {**SOUNDS, **VIDEOS, **PICTURES, **BOOKS, **TEXTS, **OTHERS}
#: ``prks.assets.kind`` of each.
SOUND_KIND: Final = "media_file"
VIDEO_KIND: Final = "video_file"
PICTURE_KIND: Final = "picture_file"
#: A page that stays on the server of a library (#2373): it has no bytes here.
IIIF_KIND: Final = "iiif_picture"
#: The pages of a source of pictures.
PAGE_KINDS: Final = frozenset({PICTURE_KIND, IIIF_KIND})
BOOK_KIND: Final = "book_file"
TEXT_KIND: Final = "text_file"
#: Any other file, only beside the main file of a Work: PRKS keeps it and never reads it.
OTHER_KIND: Final = "other_file"
FORMATS: Final[dict[str, str]] = {content_type: name for name, content_type in CONTENT_TYPES.items()}

#: As many first bytes as :func:`holds` needs: a UTF-16 text shows in so many, also when its first line has no Latin letter.
HEAD_BYTES: Final = 2000

# The brands of an MP4 file; a picture (HEIC, AVIF) and QuickTime name others.
_PICTURE_BRANDS: Final = {
    "avif": re.compile(rb"avi[fs]"),
    "heic": re.compile(rb"hei[cxms]|hev[cx]|mif1|msf1"),
}
_PICTURE_STARTS: Final = {
    "jpg": (b"\xff\xd8\xff",),
    "png": (b"\x89PNG\r\n\x1a\n",),
    "gif": (b"GIF87a", b"GIF89a"),
    "bmp": (b"BM",),
    "tif": (b"II*\x00", b"MM\x00*", b"II+\x00", b"MM\x00+"),
}
#: The browser asks no later brand either.
_BRANDS_END: Final = 128
_MP4_BRAND = re.compile(rb"M4[ABV] |M4V[HP]|mp4[12]|iso[a-z2-9]|avc1|hvc1|av01|f4v |mmp4|MSNV|XAVC|dash|cmfc|3g[p2].")
#: Pictures, QuickTime and raw photos can name an MP4 brand as one that fits too.
_NOT_MP4 = re.compile(rb"hei.|hev[cmsx]|mi[af].|msf1|avi[fos]|jp.{2}|jxl |qt  |crx ")


def kind_of(media_format: str) -> str:
    if media_format in PICTURES:
        return PICTURE_KIND
    if media_format in BOOKS:
        return BOOK_KIND
    if media_format in TEXTS:
        return TEXT_KIND
    if media_format in OTHERS:
        return OTHER_KIND
    return VIDEO_KIND if media_format in VIDEOS else SOUND_KIND


def _mp3(head: bytes) -> bool:
    if head.startswith(b"ID3"):
        return True
    # FF FE starts a UTF-16 text; as a frame it would be layer I, which no MP3 has.
    if head.startswith(b"\xff\xfe"):
        return False
    # A frame: eleven set bits, a known version, and layer I, II or III. AAC frames name layer 0.
    return (len(head) > 1 and head[0] == 0xFF and head[1] & 0xE0 == 0xE0
            and head[1] & 0x18 != 0x08 and head[1] & 0x06 != 0)


def _controls(signs: Iterable[int]) -> bool:
    return any(0 < sign < 9 or 13 < sign < 27 for sign in signs)


def _text(head: bytes) -> bool:
    """Whether these can be the first letters of a text. A zero stands only beside each letter of UTF-16."""
    if head.startswith((b"%PDF-", b"PK\x03\x04")):
        return False
    if (encoding := encoding_of(head, cut=True)).startswith("utf-16"):
        # A byte of a letter can look like a control sign or be zero: Č is 0C 01, and 一 is 00 4E.
        text = codecs.getincrementaldecoder(encoding)("replace").decode(head)
        return not {"\0", "\ufffd"} & set(text) and not _controls(map(ord, text))
    zeros = {at % 2 for at, byte in enumerate(head) if not byte}
    return len(zeros) < 2 and not _controls(head)


def _mp4(head: bytes) -> bool:
    """Whether the file type box names MP4, as the main brand or as one of those that fit."""
    if head[4:8] != b"ftyp" or _NOT_MP4.fullmatch(head[8:12]):
        return False
    others = head[16:min(int.from_bytes(head[:4]), _BRANDS_END)]
    return any(_MP4_BRAND.fullmatch(brand) for brand in
               (head[8:12], *(others[at:at + 4] for at in range(0, len(others), 4))))


def holds(media_format: str, head: bytes) -> bool:
    """Whether ``head``, the first :data:`HEAD_BYTES` bytes, starts a file of this format."""
    if media_format in OTHERS:
        return True
    if media_format in TEXTS:
        return _text(head)
    if media_format == "epub":
        # A ZIP archive. Its own mark comes later in the file, and many books miss it.
        return head.startswith(b"PK\x03\x04")
    if media_format in _PICTURE_STARTS:
        return head.startswith(_PICTURE_STARTS[media_format])
    if media_format in _PICTURE_BRANDS:
        return head[4:8] == b"ftyp" and _PICTURE_BRANDS[media_format].fullmatch(head[8:12]) is not None
    if media_format == "webp":
        return head[:4] == b"RIFF" and head[8:12] == b"WEBP"
    if media_format == "mp3":
        return _mp3(head)
    if media_format == "mov":
        return head[4:12] == b"ftypqt  "
    if media_format in ("webm", "mkv"):
        # Both are Matroska, and the header that tells them apart has no fixed length: the client says which.
        return head.startswith(b"\x1a\x45\xdf\xa3")
    # An MP4 file with sound only has the brands of one with a picture: the client says which.
    if media_format in ("m4a", "mp4"):
        return _mp4(head)
    if media_format == "wav":
        return head[:4] == b"RIFF" and head[8:12] == b"WAVE"
    return (media_format == "ogg" and head.startswith(b"OggS")) or (media_format == "flac" and head.startswith(b"fLaC"))


def format_of_name(name: str) -> Optional[str]:
    """The format that the ending of a stored name declares, or None."""
    stem, _, ending = name.rpartition(".")
    return ending if stem and ending in CONTENT_TYPES else None


def may_be_left_out(name: str) -> bool:
    """Whether a backup without recordings leaves out the asset object of this stored name."""
    return format_of_name(name) in {**SOUNDS, **VIDEOS}
