"""The letters of a text file: the same encodings as the reader finds, and a bound on what is read."""

from __future__ import annotations

import os
import tempfile
import unittest

from backend.domain.objects import media_files
from backend.media.text_file import encoding_of, read

WORDS = "Čekić, ćup, šuma, đak i žaba. "


class TextFileTests(unittest.TestCase):
    def reads(self, data: bytes, most: int = 100_000) -> tuple[str, bool]:
        handle, path = tempfile.mkstemp()
        self.addCleanup(os.remove, path)
        with os.fdopen(handle, "wb") as out:
            out.write(data)
        return read(path, most)

    def test_the_letters_of_each_encoding(self) -> None:
        for text, encoding in ((WORDS, "utf-8"), (WORDS, "utf-8-sig"), (WORDS, "cp1250"), (WORDS, "utf-16"), (WORDS, "utf-16-le"),
                               ("Лука је била мирна. ", "cp1251"), ("Où êtes-vous, à Noël ? ", "cp1252")):
            with self.subTest(encoding=encoding):
                self.assertEqual(self.reads((text * 9).encode(encoding)), (text * 9, False))

    def test_a_long_file_is_read_to_the_bound(self) -> None:
        self.assertEqual(self.reads(("š" * 50).encode(), 10), ("š" * 10, True))
        self.assertEqual(self.reads(b"abc", 3), ("abc", False))

    def test_a_cut_letter_does_not_change_the_encoding(self) -> None:
        self.assertEqual(encoding_of("š".encode()[:1], cut=True), "utf-8")

    def test_a_last_letter_of_one_byte_is_not_a_cut_one(self) -> None:
        self.assertEqual(self.reads("Café".encode("cp1252")), ("Café", False))

    def test_the_first_bytes_tell_a_text_from_another_file(self) -> None:
        for head in ("# Notes\n".encode(), "Čaj".encode("cp1250"), "Čaj".encode("utf-16"), "a\r\n\tb".encode("utf-16-le"),
                     *(text.encode(encoding) for text in ("Čaj", WORDS, "Ch 一: In") for encoding in ("utf-16-le", "utf-16-be")), b"\x1b[0m"):
            self.assertTrue(media_files.holds("md", head), head)
        for start in ("ČĆŠĐŽČ title", "Историја лука и светионика у Котору, по белешкама чувара"):
            head = (start + " and more plain text." * 60).encode("utf-16-le")[:media_files.HEAD_BYTES]
            self.assertTrue(media_files.holds("txt", head), start)
        for head in (b"%PDF-1.7", b"PK\x03\x04", b"\x00\x01\x02", b"a\x01b", b"ab\x00\x00", "a\x01b".encode("utf-16-le"), b"\0" * 12, b"II*\0" + b"\0" * 8):
            self.assertFalse(media_files.holds("txt", head), head)


if __name__ == "__main__":
    unittest.main()
