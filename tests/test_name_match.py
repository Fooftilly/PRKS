"""Names in different spellings: the twin of the browser's rule, and the index that finds them."""

from __future__ import annotations

import json
import random
import unittest
from pathlib import Path
from typing import Optional

from backend.domain.name_match import NameIndex, NameKey, distance, shortened
from backend.domain.works.credits import whole_author_list

_CASES = Path(__file__).parent / "fixtures" / "name_distance_cases.json"


def _apart(a: str, b: str) -> Optional[int]:
    left, right = NameKey.read(a), NameKey.read(b)
    return None if left is None or right is None else distance(left, right)


class NameMatchTests(unittest.TestCase):
    def test_the_cases_the_browser_runs_too(self) -> None:
        for a, b, expected in json.loads(_CASES.read_text(encoding="utf-8"))["cases"]:
            with self.subTest(a=a, b=b):
                self.assertEqual((_apart(a, b), _apart(b, a)), (expected, expected))

    def test_the_index_finds_what_a_comparison_with_every_name_finds(self) -> None:
        rng = random.Random(2322)
        stems = ["harbour", "salt trade", "ana zec", "đorđe", "history 12", "estetika", "port", "libraries", "kos"]

        def spoiled(name: str) -> str:
            letters = list(name)
            for _ in range(rng.randrange(3)):
                at = rng.randrange(len(letters))
                kind = rng.randrange(4)
                if kind == 0 and len(letters) > 2:
                    del letters[at]
                elif kind == 1:
                    letters.insert(at, rng.choice("aeštž"))
                elif kind == 2:
                    letters[at] = rng.choice("aeštž")
                elif at:
                    letters[at - 1], letters[at] = letters[at], letters[at - 1]
            return "".join(letters)

        names = [spoiled(rng.choice(stems)) for _ in range(400)]
        index: NameIndex[int] = NameIndex()
        for at, name in enumerate(names):
            index.add(name, at)
        hits = 0
        for _ in range(300):
            asked = spoiled(rng.choice(stems))
            every = [(apart, at) for at, name in enumerate(names) if (apart := _apart(name, asked)) is not None]
            least = min((apart for apart, _at in every), default=None)
            self.assertEqual(index.nearest(asked), (least, [at for apart, at in every if apart == least]), asked)
            hits += least is not None and least > 1
        self.assertGreater(hits, 10)

    def test_a_shortened_name_is_only_the_same_with_words_left_out_or_initials(self) -> None:
        for a, b, expected in (("A. Zec", "Ana Zec", True), ("Zec", "Ana Zec", True), ("Zec, Ana M.", "Ana Marija Zec", True),
                               ("Ana Kos", "Ana Zec", False), ("A. Z.", "Ana Zec", False), ("B. Zec", "Ana Zec", False)):
            left, right = NameKey.read(a), NameKey.read(b)
            assert left is not None and right is not None
            with self.subTest(a=a, b=b):
                self.assertEqual((shortened(left, right), shortened(right, left)), (expected, expected))

    def test_the_text_completes_the_linked_authors_only_when_it_has_them_all(self) -> None:
        self.assertEqual(whole_author_list("New, Author; Ćirković, Sima; Plato", ["Sima Cirkovic"]),
                         ["New, Author", 0, "Plato"])
        self.assertEqual(whole_author_list("Davies, Alice; Davy, Alice", ["Alice Davy"]), ["Davies, Alice", 0])
        for text, linked in (("Zec, Ana; Kos, Iva", []), ("Zec, Ana", ["Ana Zec"]), ("Zec, Ana; Kos, Iva", ["Mark Twain"]),
                             ("", ["Ana Zec"]), (None, ["Ana Zec"])):
            with self.subTest(text=text, linked=linked):
                self.assertIsNone(whole_author_list(text, linked))


if __name__ == "__main__":
    unittest.main()
