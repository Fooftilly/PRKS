"""``tests/pairwise.py``: the covering arrays the interaction tests draw their steps from."""

from __future__ import annotations

import unittest
from itertools import product

from tests import pairwise

DIMENSIONS = {"operation": ("create", "edit", "delete"), "target": ("live", "deleted"),
              "delivery": ("once", "replayed"), "jobs": ("settled", "pending")}


def no_edit_of_a_deleted_target(row: pairwise.Row) -> bool:
    return not (row["operation"] == "edit" and row["target"] == "deleted")


class CoveringRowsTests(unittest.TestCase):
    def test_every_pair_is_held_by_fewer_rows_than_the_full_product(self) -> None:
        rows = pairwise.covering_rows(DIMENSIONS)
        self.assertEqual(pairwise.uncovered(DIMENSIONS, rows), set())
        self.assertLess(len(rows), len(list(product(*DIMENSIONS.values()))))

    def test_strength_three_holds_every_triple(self) -> None:
        rows = pairwise.covering_rows(DIMENSIONS, strength=3)
        self.assertEqual(pairwise.uncovered(DIMENSIONS, rows, strength=3), set())
        self.assertGreater(len(rows), len(pairwise.covering_rows(DIMENSIONS)))

    def test_the_result_is_the_same_on_every_call(self) -> None:
        first, second = pairwise.covering_rows(DIMENSIONS), pairwise.covering_rows(DIMENSIONS)
        self.assertEqual(first, second)

    def test_a_refused_row_is_never_produced_and_its_pair_is_unsupported_not_covered(self) -> None:
        rows = pairwise.covering_rows(DIMENSIONS, allowed=no_edit_of_a_deleted_target)
        self.assertTrue(all(no_edit_of_a_deleted_target(row) for row in rows))
        refused = (("operation", "edit"), ("target", "deleted"))
        self.assertEqual(pairwise.unsupported(DIMENSIONS, allowed=no_edit_of_a_deleted_target), {refused})
        self.assertEqual(pairwise.uncovered(DIMENSIONS, rows, allowed=no_edit_of_a_deleted_target), set())

    def test_a_dropped_row_leaves_its_pairs_uncovered(self) -> None:
        rows = pairwise.covering_rows(DIMENSIONS)
        self.assertNotEqual(pairwise.uncovered(DIMENSIONS, rows[1:]), set())

    def test_the_strength_is_bounded_by_the_dimensions(self) -> None:
        for strength in (0, len(DIMENSIONS) + 1):
            with self.subTest(strength=strength), self.assertRaises(ValueError):
                pairwise.covering_rows(DIMENSIONS, strength=strength)


if __name__ == "__main__":
    unittest.main()
