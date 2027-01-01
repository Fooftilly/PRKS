import re
import unittest
from pathlib import Path

from backend.runtime.switches import OFF, ON, RULE, read_switch

ROOT = Path(__file__).resolve().parents[1]


class SwitchTests(unittest.TestCase):
    def test_on_off_and_neither(self) -> None:
        for words, expected in ((ON, True), (OFF, False), (("ture", "2", "enabled", "", "  "), None)):
            for word in words:
                for text in (word, word.upper(), f" {word}\n"):
                    with self.subTest(text=text):
                        self.assertIs(read_switch(text), expected)
        self.assertIsNone(read_switch(None))

    def test_the_rule_names_every_word(self) -> None:
        self.assertEqual(set(re.findall(r"\w+", RULE)) - {"must", "be", "or"}, set(ON + OFF))

    def test_the_documents_name_the_words_that_select_testing_mode(self) -> None:
        for name in ("README.md", "docs/wiki/Configuration-and-Operations.md"):
            with self.subTest(name=name):
                row = next(line for line in (ROOT / name).read_text(encoding="utf-8").splitlines()
                           if line.startswith("| `PRKS_TESTING` |"))
                for word in ON:
                    self.assertIn(f"`{word}`", row)


if __name__ == "__main__":
    unittest.main()
