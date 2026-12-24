"""The pages of a Passage: a short ascending range inside the file."""

import unittest

from backend.domain.passages import rules
from backend.domain.passages.rules import PassageError


class PagesTests(unittest.TestCase):
    def test_a_passage_is_a_short_ascending_range_inside_the_file(self) -> None:
        self.assertEqual(rules.pages(0, rules.PAGES_MAX - 1, 1000), (0, rules.PAGES_MAX - 1))
        for start, end, count, code in ((0, rules.PAGES_MAX, 1000, "invalid_pages"),
                                        (3, 2, 1000, "invalid_pages"),
                                        (0, 10, 10, "page_out_of_range")):
            with self.subTest(start=start, end=end), self.assertRaises(PassageError) as caught:
                rules.pages(start, end, count)
            self.assertEqual(caught.exception.code, code)


if __name__ == "__main__":
    unittest.main()
