"""Which bytes a sound file or picture of each format starts with (#2370, #2371)."""

import unittest

from backend.domain.objects import media_files

HEADS = {
    "mp3": (b"ID3\x04\0\0\0\0\0\0\0\0", b"\xff\xfb\x90\x64" + b"\0" * 8, b"\xff\xf3\x40\xc4" + b"\0" * 8, b"\xff\xfa\x90\x64" + b"\0" * 8),
    "m4a": (b"\0\0\0\x20ftypM4A ", b"\0\0\0\x18ftypisom", b"\0\0\0\x1cftypmp42", b"\0\0\0\x1cftyp3gp4"),
    "ogg": (b"OggS\0\x02\0\0\0\0\0\0",),
    "flac": (b"fLaC\0\0\0\x22\0\0\0\0",),
    "wav": (b"RIFF\x24\0\0\0WAVE",),
    "webm": (b"\x1a\x45\xdf\xa3" + b"\0" * 8,),
    "mov": (b"\0\0\0\x14ftypqt  ",),
    "jpg": (b"\xff\xd8\xff\xe0" + b"\0" * 8,),
    "png": (b"\x89PNG\r\n\x1a\n\0\0\0\x0d",),
    "webp": (b"RIFF\x24\0\0\0WEBP",),
    "gif": (b"GIF89a" + b"\0" * 6, b"GIF87a" + b"\0" * 6),
    "bmp": (b"BM" + b"\0" * 10,),
    "tif": (b"II*\0" + b"\0" * 8, b"MM\0*" + b"\0" * 8),
    "avif": (b"\0\0\0\x20ftypavif",),
    "heic": (b"\0\0\0\x18ftypheic", b"\0\0\0\x18ftypmif1"),
    "epub": (b"PK\x03\x04\x14\0\0\0\0\0\0\0",),
}
#: The formats that PRKS reads. ``bin`` is any other file, and a text has no fixed start (``test_text_file``).
READ = set(media_files.CONTENT_TYPES) - set(media_files.OTHERS) - set(media_files.TEXTS)
# The first bytes do not tell a video from a sound, or WebM from Matroska.
SAME = {"m4a": ["m4a", "mp4"], "webm": ["mkv", "webm"]}
OTHERS = (b"%PDF-1.7\n%ab", b"\xff\xf1\x50\x80" + b"\0" * 8, b"RIFF\x24\0\0\0AVI ",
          b"<html><body>", b"\0" * 12, b"\xff", "\ufeff# Note".encode("utf-16-le")[:12], b"")


class MediaFileTests(unittest.TestCase):
    def test_a_format_takes_its_own_bytes_only(self):
        self.assertEqual(set(HEADS) | {"mp4", "mkv"}, READ)
        for written, heads in HEADS.items():
            for head in heads:
                taken = [name for name in sorted(READ) if media_files.holds(name, head)]
                self.assertEqual(taken, SAME.get(written, [written]), head)
        for head in OTHERS:
            self.assertEqual([name for name in sorted(READ) if media_files.holds(name, head)], [], head)
            self.assertTrue(media_files.holds("bin", head))
        self.assertFalse(media_files.holds("exe", HEADS["wav"][0]))

    def test_an_mp4_is_known_by_its_main_brand_or_by_one_that_fits(self):
        def box(main: bytes, *others: bytes, size: int = 0) -> bytes:
            return (size or 16 + 4 * len(others)).to_bytes(4) + b"ftyp" + main + bytes(4) + b"".join(others) + b"\0\0\0\x08free"

        for head, taken in ((box(b"avc1", b"isom"), True), (box(b"avc1"), True), (box(b"XYZ1", b"abcd", b"mp42"), True),
                            (box(b"XYZ1", b"abcd"), False), (box(b"XYZ1", b"mp42", size=16), False),
                            (box(b"XYZ1", *[b"abcd"] * 40, b"mp42"), False),
                            (box(b"crx ", b"isom"), False), (box(b"heic", b"mif1", b"isom"), False),
                            (box(b"qt  ", b"mp42"), False)):
            with self.subTest(head=head):
                self.assertEqual(media_files.holds("mp4", head), taken)

    def test_the_ending_of_a_stored_name_is_its_format(self):
        self.assertEqual(media_files.format_of_name("1_ab_talk.mp3"), "mp3")
        for name in ("1_ab_talk.pdf", "mp3", "1_ab_talk.MP3", ""):
            self.assertIsNone(media_files.format_of_name(name))
