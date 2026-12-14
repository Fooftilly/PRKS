"""The ASVS matrix covers ASVS 5.0.0 exactly and its summary matches its rows.

The id and level list comes from ``docs/asvs-crosswalk.json``, which
``scripts/asvs_crosswalk.py`` builds from the pinned official release.
"""

from __future__ import annotations

import collections
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MATRIX = ROOT / "docs" / "asvs-verification.md"
CROSSWALK = ROOT / "docs" / "asvs-crosswalk.json"

STATUSES = {
    "Verified": "Verified",
    "Verified (review)": "Verified",
    "Partial": "Partial",
    "Partial (accepted exception)": "Partial",
    "Missing": "Missing",
    "N/A": "N/A",
    "Not verified": "Not verified",
    "Planned": "Planned",
}
DISPOSITIONS = ("**Adopt:**", "**Optional:**", "**Deferred:**")
_ROW = re.compile(r"^\| (\d+\.\d+\.\d+) \| ([123]) \|(.*)\|$")
_CONDITION = re.compile(r"L3 condition \([^)]*\): (\S+)")


def matrix_rows() -> list[tuple[str, int, str, str]]:
    rows = []
    for line in MATRIX.read_text(encoding="utf-8").splitlines():
        match = _ROW.match(line)
        if match:
            status, _evidence, remaining, _owner = (cell.strip() for cell in match.group(3).split("|"))
            rows.append((match.group(1), int(match.group(2)), status, remaining))
    return rows


class AsvsMatrixTests(unittest.TestCase):
    def setUp(self) -> None:
        self.rows = matrix_rows()
        self.crosswalk = json.loads(CROSSWALK.read_text(encoding="utf-8"))

    def test_the_crosswalk_is_the_pinned_asvs_5_release(self) -> None:
        asvs = self.crosswalk["sources"]["asvs"]
        self.assertEqual((asvs["version"], asvs["tag"]), ("5.0.0", "v5.0.0_release"))
        self.assertEqual(len(self.crosswalk["requirements"]), 345)

    def test_every_requirement_has_one_row_with_its_level(self) -> None:
        ids = [row[0] for row in self.rows]
        self.assertEqual([i for i, n in collections.Counter(ids).items() if n > 1], [])
        expected = {req: entry["level"] for req, entry in self.crosswalk["requirements"].items()}
        self.assertEqual({row[0]: row[1] for row in self.rows}, expected)

    def test_statuses_are_known(self) -> None:
        unknown = [(row[0], row[2]) for row in self.rows if row[2] not in STATUSES]
        self.assertEqual(unknown, [])

    def test_open_level_3_rows_carry_a_disposition(self) -> None:
        missing = [
            row[0] for row in self.rows
            if row[1] == 3 and STATUSES[row[2]] not in ("Verified", "N/A") and not row[3].startswith(DISPOSITIONS)
        ]
        self.assertEqual(missing, [])

    def test_level_3_conditions_carry_a_disposition_or_hold(self) -> None:
        conditions = {row[0]: _CONDITION.search(row[3]) for row in self.rows if "L3 condition" in row[3]}
        self.assertEqual(sorted(conditions), ["10.4.3", "12.1.2", "13.3.1", "16.3.2", "3.4.3", "6.3.3", "6.6.1"])
        for req, match in conditions.items():
            with self.subTest(row=req):
                self.assertIsNotNone(match)
                assert match is not None
                self.assertIn(match.group(1), {"**Adopt**", "**Adopt:**", "**Optional:**", "**Deferred:**",
                                               "holds", "N/A"})

    def test_the_summary_matches_the_rows(self) -> None:
        counts = collections.Counter((STATUSES[row[2]], row[1]) for row in self.rows)
        text = MATRIX.read_text(encoding="utf-8")
        summary = text[text.index("### 2.4 Summary"):text.index("## 3. Matrix")]
        for status in ("Verified", "Partial", "Missing", "N/A", "Not verified", "Planned"):
            with self.subTest(status=status):
                match = re.search(rf"^\| {re.escape(status)} \| (\d+) \| (\d+) \| (\d+) \| (\d+) \|$", summary, re.M)
                self.assertIsNotNone(match)
                assert match is not None
                by_level = [counts[(status, level)] for level in (1, 2, 3)]
                self.assertEqual([int(g) for g in match.groups()], [*by_level, sum(by_level)])


if __name__ == "__main__":
    unittest.main()
