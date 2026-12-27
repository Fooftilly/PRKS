"""The name a downloaded backup is saved under (#2258)."""

from __future__ import annotations

import re
import unittest
from datetime import datetime, timezone

from backend.api_contract.operation import ATTACHMENT
from backend.domain.maintenance.format import backup_file_name
from backend.web.http import attachment

MADE = datetime(2026, 12, 26, 23, 30, tzinfo=timezone.utc)


class BackupFileNameTests(unittest.TestCase):
    def test_it_names_the_library_and_the_local_time(self) -> None:
        self.assertEqual(backup_file_name("PRKS Library", MADE, 0), "PRKS Library 2026-12-26 2330.prks-backup")
        self.assertEqual(backup_file_name("PRKS Library", MADE, 60), "PRKS Library 2026-12-27 0030.prks-backup")
        self.assertEqual(backup_file_name("PRKS Library", MADE, -210), "PRKS Library 2026-12-26 2000.prks-backup")

    def test_letters_of_every_script_stay_and_refused_characters_go(self) -> None:
        for name, kept in (("Čitaonica Đorđa Šarića", "Čitaonica Đorđa Šarića"), ("Bibliothèque d’été", "Bibliothèque d’été"),
                           ("Библиотека", "Библиотека"), ("Cafe\u0301", "Café"), ('a/b\\c:d*e?f"g<h>i|j', "a b c d e f g h i j"),
                           ("one\ntwo\u202ethree\x00", "one two three"), ("..hidden. ", "hidden"), (" / ", "PRKS"),
                           ("CON", "CON")):
            with self.subTest(name=name):
                self.assertEqual(backup_file_name(name, MADE, 0), f"{kept} 2026-12-26 2330.prks-backup")

    def test_a_long_name_fits_a_file_system_and_ends_on_a_whole_letter(self) -> None:
        name = backup_file_name("Ж" * 400, MADE, 0)
        self.assertLessEqual(len(name.encode("utf-8")), 255)
        self.assertRegex(name, r"^Ж+ 2026-12-26 2330\.prks-backup$")

    def test_the_header_carries_the_name_to_every_browser(self) -> None:
        pattern = ATTACHMENT["Content-Disposition"].schema["pattern"]
        for name, sent in (("Mine", 'attachment; filename="Mine 2026-12-26 2330.prks-backup"'),
                           ("Ж", 'attachment; filename="_ 2026-12-26 2330.prks-backup"; '
                                 "filename*=UTF-8''%D0%96%202026-12-26%202330.prks-backup")):
            with self.subTest(name=name):
                _header, value = attachment(backup_file_name(name, MADE, 0))
                self.assertEqual(value, sent)
                self.assertTrue(re.fullmatch(pattern, value))


if __name__ == "__main__":
    unittest.main()
