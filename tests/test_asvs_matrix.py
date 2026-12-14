"""The ASVS matrix covers ASVS 5.0.0 exactly and its summary matches its rows.

The id and level list comes from ``docs/asvs-crosswalk.json``, which
``scripts/asvs_crosswalk.py`` builds from the pinned official release.
"""

from __future__ import annotations

import collections
import json
import re
import tempfile
import unittest
from pathlib import Path

from scripts.asvs_crosswalk import CURATED, bridge, curated_cres, predecessors, relation, requirement
from scripts.asvs_report import (
    CONDITION_STATES,
    CROSSWALK,
    DISPOSITIONS,
    MATRIX,
    STATUSES,
    Row,
    matrix_rows,
    report,
)


Work = dict[tuple[str, bool], tuple[str, frozenset[str]]]


def _owners(text: str) -> frozenset[str]:
    return frozenset(re.findall(r"#\d+", text))


def open_level_3_work(rows: list[Row]) -> Work:
    """Each open Level 3 row and condition: (id, is condition) -> (disposition, owners)."""
    work: Work = {}
    for row in rows:
        if row.level == 3 and row.is_open:
            work[(row.id, False)] = (row.disposition, _owners(row.owner))
        if row.condition in DISPOSITIONS:
            work[(row.id, True)] = (row.condition, _owners(row.condition_owner))
    return work


def owner_tables(text: str) -> Work:
    """The same map as the \u00a75.4 Adopt, Optional and Deferred tables state it."""
    section = text[text.index("### 5.4 Level 3"):text.index("## 6. Not tested")]
    adopt, rest = section.split("**Optional** capabilities")
    optional, deferred = rest.split("**Deferred** rows")
    work: Work = {}
    for owner, items in re.findall(r"^\| (#\d+) \| (\d.*) \|$", adopt, re.M):
        for item in re.split(r", (?![^()]*\))", items):
            key = (item.split()[0], "(L3 condition)" in item)
            co_owners = _owners(item.partition("(with ")[2])
            _, known = work.get(key, ("Adopt", frozenset()))
            work[key] = ("Adopt", known | {owner} | co_owners)
    for disposition, table in (("Optional", optional), ("Deferred", deferred)):
        for req, l3, owner in re.findall(r"^\| (\d+\.\d+\.\d+)( \(L3\))? \|.*\| ([^|]+) \|$", table, re.M):
            key = (req, bool(l3))
            if key in work:
                raise ValueError(f"{req} is listed as {work[key][0]} and as {disposition}")
            work[key] = (disposition, _owners(owner))
    return work


_OWNER_ROWS = {
    "1.1.1": (2, "Verified", "L3 condition (keys; owner #2): **Adopt:** keys", ""),
    "3.1.1": (3, "Missing", "**Adopt:** one", "#1"),
    "3.1.2": (3, "Partial", "**Adopt:** two", "#1"),
    "3.1.3": (3, "Partial", "**Adopt:** three", "#2, #3"),
    "3.1.4": (3, "Missing", "**Optional:** four", "#2"),
    "3.1.5": (3, "Missing", "**Deferred:** five", ""),
    "3.1.6": (3, "Verified", "", ""),
}

_OWNER_TABLES = """\
### 5.4 Level 3

| Owner | Rows |
| --- | --- |
| #1 | 3.1.1, 3.1.2 |
| #2 | 1.1.1 (L3 condition), 3.1.3 (with #3) |

**Optional** capabilities.

| Row | Capability | Owner |
| --- | --- | --- |
| 3.1.4 | Four | #2 |

**Deferred** rows.

| Row | Why not 1.0 | Enabling architecture today | Trigger to reconsider | Owner |
| --- | --- | --- | --- | --- |
| 3.1.5 | Five | None | Never | none |

## 6. Not tested
"""


def _owner_rows(**changes: tuple[str, str, str]) -> list[Row]:
    """The synthetic rows; each change replaces (status, remaining, owner) of one row."""
    rows = []
    for req, (level, status, remaining, owner) in _OWNER_ROWS.items():
        status, remaining, owner = changes.get(req, (status, remaining, owner))
        rows.append(Row(req, level, status, remaining, owner))
    return rows


class AsvsMatrixTests(unittest.TestCase):
    @staticmethod
    def raw_rows() -> list[tuple[str, int, str, str]]:
        """(id, level, status, Remaining) read from the matrix text, without the report's parser."""
        rows = []
        for line in MATRIX.read_text(encoding="utf-8").splitlines():
            match = re.match(r"^\| (\d+\.\d+\.\d+) \| ([123]) \| ([^|]+?) \|", line)
            if match:
                rows.append((match.group(1), int(match.group(2)), match.group(3), ""))
        return rows

    def setUp(self) -> None:
        self.rows = [(row.id, row.level, row.status, row.remaining) for row in matrix_rows()]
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
        missing = [row.id for row in matrix_rows() if row.level == 3 and row.is_open and not row.disposition]
        self.assertEqual(missing, [])

    def test_level_3_conditions_carry_a_disposition_or_hold(self) -> None:
        conditions = {row.id: row.condition for row in matrix_rows() if row.has_condition}
        self.assertEqual(sorted(conditions), ["10.4.3", "12.1.2", "13.3.1", "16.3.2", "3.4.3", "6.3.3", "6.6.1"])
        for req, condition in conditions.items():
            with self.subTest(row=req):
                self.assertIn(condition, DISPOSITIONS + CONDITION_STATES)

    def test_the_level_3_owner_tables_match_the_rows(self) -> None:
        self.assertEqual(owner_tables(MATRIX.read_text(encoding="utf-8")), open_level_3_work(matrix_rows()))

    def test_the_synthetic_owner_tables_match_their_rows(self) -> None:
        self.assertEqual(owner_tables(_OWNER_TABLES), open_level_3_work(_owner_rows()))

    def test_the_owner_table_check_finds_a_missing_assignment(self) -> None:
        text = _OWNER_TABLES.replace("| #1 | 3.1.1, 3.1.2 |", "| #1 | 3.1.1 |")
        self.assertNotEqual(owner_tables(text), open_level_3_work(_owner_rows()))

    def test_the_owner_table_check_finds_an_extra_assignment(self) -> None:
        text = _OWNER_TABLES.replace("| #1 | 3.1.1, 3.1.2 |", "| #1 | 3.1.1, 3.1.2, 3.1.9 |")
        self.assertNotEqual(owner_tables(text), open_level_3_work(_owner_rows()))

    def test_the_owner_table_check_finds_a_dropped_co_owner(self) -> None:
        text = _OWNER_TABLES.replace("3.1.3 (with #3)", "3.1.3")
        self.assertNotEqual(owner_tables(text), open_level_3_work(_owner_rows()))

    def test_the_owner_table_check_finds_a_wrong_disposition(self) -> None:
        rows = _owner_rows(**{"3.1.2": ("Partial", "**Deferred:** later", "#1")})
        self.assertNotEqual(owner_tables(_OWNER_TABLES), open_level_3_work(rows))

    def test_the_owner_table_check_finds_a_wrong_condition_owner(self) -> None:
        rows = _owner_rows(**{"1.1.1": ("Verified", "L3 condition (keys; owner #9): **Adopt:** keys", "")})
        self.assertNotEqual(owner_tables(_OWNER_TABLES), open_level_3_work(rows))

    def test_the_owner_table_check_refuses_a_row_in_two_tables(self) -> None:
        collisions = {
            "Adopt and Optional": _OWNER_TABLES.replace("| 3.1.4 | Four | #2 |", "| 3.1.4 | Four | #2 |\n| 3.1.1 | One | #1 |"),
            "Optional and Deferred": _OWNER_TABLES.replace("| 3.1.5 | Five | None | Never | none |",
                                                           "| 3.1.5 | Five | None | Never | none |\n| 3.1.4 | Four | None | Never | #2 |"),
            "Optional twice": _OWNER_TABLES.replace("| 3.1.4 | Four | #2 |", "| 3.1.4 | Four | #2 |\n| 3.1.4 | Four | #3 |"),
        }
        for name, text in collisions.items():
            with self.subTest(collision=name), self.assertRaisesRegex(ValueError, "3.1.[14] is listed as"):
                owner_tables(text)

    def test_the_owner_table_check_accepts_finished_work(self) -> None:
        rows = _owner_rows(**{"3.1.2": ("Verified", "", "")})
        text = _OWNER_TABLES.replace("| #1 | 3.1.1, 3.1.2 |", "| #1 | 3.1.1 |")
        self.assertEqual(owner_tables(text), open_level_3_work(rows))

    def summary(self) -> str:
        text = MATRIX.read_text(encoding="utf-8")
        return text[text.index("### 2.4 Summary"):text.index("## 3. Matrix")]

    def test_the_summary_matches_the_rows(self) -> None:
        # The summary counts review rows as Verified (matrix §1.2).
        counts = collections.Counter(("Verified" if row[2] == "Verified (review)" else STATUSES[row[2]], row[1])
                                     for row in self.rows)
        for status in ("Verified", "Partial", "Missing", "N/A", "Not verified", "Planned"):
            with self.subTest(status=status):
                match = re.search(rf"^\| {re.escape(status)} \| (\d+) \| (\d+) \| (\d+) \| (\d+) \|$", self.summary(), re.M)
                self.assertIsNotNone(match)
                assert match is not None
                by_level = [counts[(status, level)] for level in (1, 2, 3)]
                self.assertEqual([int(g) for g in match.groups()], [*by_level, sum(by_level)])

    def test_the_review_only_count_matches_the_rows(self) -> None:
        review = collections.Counter(row[1] for row in self.rows if row[2] == "Verified (review)")
        match = re.search(r"Verified includes (\d+) rows verified by review only, with no test \((\d+) at\s+L1, "
                          r"(\d+) at L2, (\d+) at L3;", self.summary())
        self.assertIsNotNone(match)
        assert match is not None
        by_level = [review[level] for level in (1, 2, 3)]
        self.assertEqual([int(g) for g in match.groups()], [sum(by_level), *by_level])

    def test_the_disposition_summary_matches_the_rows(self) -> None:
        rows = matrix_rows()
        open_l3 = collections.Counter(row.disposition for row in rows if row.level == 3 and row.is_open)
        conditions = collections.Counter(row.condition for row in rows if row.has_condition)
        for name in DISPOSITIONS + CONDITION_STATES:
            with self.subTest(disposition=name):
                match = re.search(rf"^\| {re.escape(name)} \|\s*(\d*)\s*\| (\d+) \|$", self.summary(), re.M)
                self.assertIsNotNone(match)
                assert match is not None
                self.assertEqual(int(match.group(1) or 0), open_l3[name])
                self.assertEqual(int(match.group(2)), conditions[name])


_FOLDED_BRIDGE = """\
---
v5.0.0-2.2.1:
  tag-v4.0.3: MODIFIED, MOVED FROM v4.0.3-5.1.3, SPLIT FROM v4.0.3-5.1.4, MERGED FROM
    v4.0.3-11.1.5, COVERS v4.0.3-13.2.2, v4.0.3-13.3.1
v5.0.0-2.2.2:
  tag-v4.0.3: ADDED
"""


class CrosswalkTests(unittest.TestCase):
    def test_a_folded_bridge_value_keeps_every_predecessor(self) -> None:
        tags = bridge(_FOLDED_BRIDGE, {"2.2.1", "2.2.2"})
        self.assertEqual(predecessors(tags["2.2.1"]), {
            "5.1.3": "moved", "5.1.4": "split", "11.1.5": "merged", "13.2.2": "covers", "13.3.1": "covers",
        })
        self.assertEqual(relation(tags["2.2.1"]), "mixed")
        self.assertEqual(relation(tags["2.2.2"]), "unmapped")

    def test_a_deprecated_predecessor_is_not_a_broader_row(self) -> None:
        self.assertEqual(relation("ADDED, DEPRECATES v4.0.3-3.4.5"), "deprecates")
        self.assertEqual(relation("MERGED FROM v4.0.3-1.1.1, DEPRECATES v4.0.3-3.4.5"), "broader")

    def test_the_bridge_must_cover_every_asvs_id(self) -> None:
        with self.assertRaises(SystemExit):
            bridge(_FOLDED_BRIDGE, {"2.2.1", "2.2.2", "2.2.3"})

    def test_an_unknown_bridge_token_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            predecessors("REPLACES v4.0.3-1.1.1")

    def test_the_committed_crosswalk_keeps_every_bridge_id(self) -> None:
        crosswalk = json.loads(CROSSWALK.read_text(encoding="utf-8"))
        for req, entry in crosswalk["requirements"].items():
            with self.subTest(row=req):
                links = {v4: edge["link"] for v4, edge in entry["asvs_4_0_3"].items()}
                self.assertEqual(links, predecessors(entry["bridge"]))
                self.assertEqual(entry["relation"], relation(entry["bridge"]))
                union = sorted({cre for edge in entry["asvs_4_0_3"].values() for cre in edge["cre"]})
                self.assertEqual(entry["cre"], union)

    def test_each_predecessor_keeps_its_own_cres(self) -> None:
        entry = requirement(2, "MERGED FROM v4.0.3-1.1.1, COVERS v4.0.3-2.2.2",
                            {"1.1.1": ["111-111"], "2.2.2": ["222-222", "111-111"]})
        self.assertEqual(entry["asvs_4_0_3"], {
            "1.1.1": {"link": "merged", "cre": ["111-111"]},
            "2.2.2": {"link": "covers", "cre": ["111-111", "222-222"]},
        })
        self.assertEqual(entry["cre"], ["111-111", "222-222"])

    def test_only_curated_asvs_links_are_kept(self) -> None:
        def link(doctype: str, ltype: str, ident: str) -> dict:
            return {"ltype": ltype, "document": {"doctype": doctype, "id": ident}}
        entry = {"links": [link("CRE", CURATED, "111-111"), link("CRE", "Automatically linked to", "222-222"),
                           link("Standard", CURATED, "333-333")]}
        self.assertEqual(curated_cres(entry), ["111-111"])


_FIXTURE_MATRIX = """\
| 1.1.1 | 1 | Verified | e | | #1 |
| 1.1.2 | 2 | Missing | e | MFA. L3 condition (hardware key): **Optional:** keys | #2 |
| 1.1.3 | 2 | Verified | e | L3 condition (per-response hashes): **Deferred:** later | |
| 1.1.4 | 3 | Partial | e | **Adopt:** finish it | #2, #3 |
| 1.1.5 | 3 | N/A | No such feature | | |
| 1.1.6 | 2 | Partial (accepted exception) | e | E1 | #3 |
| 1.1.7 | 2 | Verified | e | L3 condition (nonces; owner #4): **Deferred:** later | |
| 1.1.8 | 2 | Partial | e | L3 condition (HSM; owner none): **Deferred:** later | #5 |
| 1.1.9 | 3 | Partial | e | finish it | #6 |
| 1.1.10 | 2 | Verified (review) | Options: a \\| b | | #7 |
"""
_FIXTURE_CROSSWALK = {
    "requirements": {
        "1.1.1": {"cre": ["111-111", "333-333"]},
        "1.1.4": {"cre": ["111-111", "222-222"], "bridge": "MERGED FROM v4.0.3-9.9.1, COVERS v4.0.3-9.9.2",
                  "asvs_4_0_3": {"9.9.1": {"link": "merged", "cre": ["111-111"]},
                                 "9.9.2": {"link": "covers", "cre": ["222-222"]}}},
        "1.1.5": {"cre": ["222-222"]},
        "1.1.10": {"cre": ["333-333"]},
    },
    "cres": {"111-111": {"refs": ["CWE-1", "WSTG-X-01"]}, "222-222": {"refs": ["CWE-2"]},
             "333-333": {"refs": ["CWE-3"]}},
}


class ReportTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = Path(tmp.name) / "matrix.md"
        path.write_text(_FIXTURE_MATRIX, encoding="utf-8")
        self.rows = matrix_rows(path)

    def line(self, text: str, start: str) -> list[str]:
        found = next(line for line in text.splitlines() if line.startswith(start))
        return [cell.strip() for cell in found.strip("|").split("|")]

    def test_status_counts_come_from_the_rows(self) -> None:
        text = report(self.rows, _FIXTURE_CROSSWALK)
        self.assertEqual(self.line(text, "| Verified |"), ["Verified", "1", "2", "0"])
        self.assertEqual(self.line(text, "| Verified (review) |"), ["Verified (review)", "0", "1", "0"])
        self.assertEqual(self.line(text, "| Partial |"), ["Partial", "0", "2", "2"])
        self.assertEqual(self.line(text, "| N/A |"), ["N/A", "0", "0", "1"])

    def test_a_lower_level_row_counts_as_the_target_not_as_its_l3_condition(self) -> None:
        text = report(self.rows, _FIXTURE_CROSSWALK)
        # #2: the Missing L2 row with an Optional condition, and the Adopt L3 row.
        self.assertEqual(self.line(text, "| #2 |"), ["#2", "2", "1", "1", "0", "0", "0"])
        self.assertEqual(self.line(text, "| #3 |"), ["#3", "2", "1", "1", "0", "0", "0"])

    def test_an_open_level_3_row_without_a_disposition_is_not_level_1_or_2_work(self) -> None:
        text = report(self.rows, _FIXTURE_CROSSWALK)
        self.assertEqual(self.line(text, "| #6 |"), ["#6", "1", "0", "0", "0", "0", "1"])

    def test_an_escaped_pipe_stays_in_its_cell(self) -> None:
        row = next(row for row in self.rows if row.id == "1.1.10")
        self.assertEqual((row.status, row.remaining, row.owner), ("Verified (review)", "", "#7"))
        self.assertFalse(row.is_open)

    def test_open_l3_conditions_are_listed_whatever_the_row_status(self) -> None:
        text = report(self.rows, _FIXTURE_CROSSWALK)
        self.assertEqual(self.line(text, "| 1.1.3 |"), ["1.1.3", "Verified", "Deferred", "none"])
        self.assertEqual(self.line(text, "| 1.1.2 |"), ["1.1.2", "Missing", "Optional", "#2"])

    def test_a_condition_owned_apart_from_its_row_reports_its_own_owner(self) -> None:
        text = report(self.rows, _FIXTURE_CROSSWALK)
        self.assertEqual(self.line(text, "| 1.1.7 |"), ["1.1.7", "Verified", "Deferred", "#4"])
        self.assertEqual(self.line(text, "| 1.1.8 |"), ["1.1.8", "Partial", "Deferred", "none"])
        self.assertEqual(self.line(text, "| #5 |")[:2], ["#5", "1"])

    def test_a_trace_keeps_each_reference_with_the_predecessor_that_brings_it(self) -> None:
        text = report(self.rows, _FIXTURE_CROSSWALK, trace_row="1.1.4")
        self.assertEqual(self.line(text, "| 9.9.1 | merged | 111-111 | CWE-1 |"), ["9.9.1", "merged", "111-111", "CWE-1"])
        self.assertIn("| 9.9.1 | merged | 111-111 | WSTG-X-01 |", text)
        self.assertIn("| 9.9.2 | covers | 222-222 | CWE-2 |", text)
        self.assertNotIn("| 9.9.1 | merged | 222-222 |", text)
        self.assertNotIn("| 9.9.2 | covers | 111-111 |", text)

    def test_a_reference_counts_only_through_row_status(self) -> None:
        text = report(self.rows, _FIXTURE_CROSSWALK, standard="CWE")
        self.assertEqual(self.line(text, "| CWE-1 |"), ["CWE-1", "2", "1", "0", "1.1.4"])
        self.assertEqual(self.line(text, "| CWE-2 |"), ["CWE-2", "2", "0", "0", "1.1.4"])
        self.assertEqual(self.line(text, "| CWE-3 |"), ["CWE-3", "2", "1", "1", ""])
        self.assertNotIn("WSTG-X-01", text)
        open_only = report(self.rows, _FIXTURE_CROSSWALK, standard="CWE", open_only=True)
        self.assertNotIn("| CWE-3 |", open_only)
        self.assertIn("| CWE-1 |", open_only)

    def test_the_committed_files_produce_a_report(self) -> None:
        crosswalk = json.loads(CROSSWALK.read_text(encoding="utf-8"))
        text = report(matrix_rows(), crosswalk, standard="CWE")
        counts = collections.Counter((row[2], row[1]) for row in AsvsMatrixTests.raw_rows())
        for status in ("Verified", "Verified (review)"):
            with self.subTest(status=status):
                self.assertEqual(self.line(text, f"| {status} |")[1:], [str(counts[(status, lvl)]) for lvl in (1, 2, 3)])


if __name__ == "__main__":
    unittest.main()
