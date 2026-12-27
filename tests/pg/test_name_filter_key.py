"""The in-page name filters fold names as Search does.

``prksNameFilterKey`` in ``frontend/js/research-links.js`` lets a filter find
"Čulno" by "culno"; ``prks.search_norm`` does so for Search. The test compares
them on the letters and punctuation marks that titles and names use. The browser
keeps no copy of the whole unaccent table: phonetic letters, symbols and
fullwidth forms fold only in Search. The browser keeps "đ" in its key, which
stands for "d" and "dj" there, as the two spellings do in ``prks.search_spellings``.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import unicodedata

from tests.pg.harness import PostgresTestCase, fetch_one

_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
_ORACLE = os.path.join(_ROOT, "tests", "browser", "research_markup_oracle.js")
_BLOCKS = (
    (0x0021, 0x0180),  # ASCII to Latin Extended-A
    (0x01C4, 0x01DD),  # digraphs and caron vowels
    (0x01F0, 0x01F6),
    (0x01F8, 0x01FC),
    (0x0200, 0x021C),  # with the Romanian letters
    (0x0226, 0x0234),
    (0x0386, 0x03CF),  # Greek
    (0x0400, 0x0530),  # Cyrillic
    (0x1E00, 0x1E9A),  # Latin Extended Additional, with the Vietnamese letters below
    (0x1EA0, 0x1EFA),
    (0x1F00, 0x1FBD),  # Greek Extended
    (0x2010, 0x2016),  # dashes
    (0x2018, 0x2020),  # quotation marks
    (0x2032, 0x2034),
    (0x2039, 0x203B),
)


def _typed_characters() -> list[str]:
    return [
        char
        for first, end in _BLOCKS
        for char in map(chr, range(first, end))
        if unicodedata.category(char)[0] in "LP"
    ]


class NameFilterKeyTests(PostgresTestCase):
    def assert_folds_like_search(self, names: list[str]) -> None:
        node = shutil.which("node")
        assert node is not None, "node is required to compare the filter key"
        answer = subprocess.run(
            [node, _ORACLE], input=json.dumps({"filterKeys": names}) + "\n", cwd=_ROOT,
            capture_output=True, text=True, encoding="utf-8", check=True, timeout=60,
        )
        keys = json.loads(answer.stdout)["keys"]
        norms = fetch_one(self.connect(autocommit=True).execute(
            "SELECT array_agg(prks.search_norm(name) ORDER BY n)"
            " FROM unnest(%s::text[]) WITH ORDINALITY AS names(name, n)", (names,)))[0]
        differing = [(name, key, norm) for name, key, norm in zip(names, keys, norms, strict=True)
                     if key.replace("đ", "d") != norm]
        self.assertEqual(differing, [])

    def test_every_typed_character_folds_like_search(self) -> None:
        self.assert_folds_like_search(_typed_characters())

    def test_names_fold_like_search(self) -> None:
        self.assert_folds_like_search([
            "Šta je svest? Čulno iskustvo i žiža pažnje", "Đorđe Živković", "Свест и језик", "Љиљана Њежић и Џемал Ђорђевић",
            "Ёлка и йод", "за\u0301мок", "L’été d’Œdipe — «Ægir»", "C\u030culno", "ΟΔΥΣΣΕΎΣ", "İstanbul",
            "Große Straße", "x\u030c", "…and then",
        ])


if __name__ == "__main__":
    import unittest

    unittest.main()
