"""Print a security traceability report from the ASVS matrix and the OpenCRE crosswalk.

Optional and offline. It reads ``docs/asvs-verification.md`` and
``docs/asvs-crosswalk.json`` and keeps no data of its own, so it cannot
drift from them. A cross-reference is never evidence: the report counts
other standards only through the status of the ASVS rows that link to them.

Usage: ``python scripts/asvs_report.py [--standard WSTG|CWE|...] [--open] [--trace ROW]``.
"""

from __future__ import annotations

import argparse
import collections
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MATRIX = ROOT / "docs" / "asvs-verification.md"
CROSSWALK = ROOT / "docs" / "asvs-crosswalk.json"

# "Verified (review)" stays apart: no test guards those rows. The matrix
# summary counts them as Verified (its §1.2).
STATUSES = {
    "Verified": "Verified",
    "Verified (review)": "Verified (review)",
    "Partial": "Partial",
    "Partial (accepted exception)": "Partial",
    "Missing": "Missing",
    "N/A": "N/A",
    "Not verified": "Not verified",
    "Planned": "Planned",
}
DISPOSITIONS = ("Adopt", "Optional", "Deferred")
CONDITION_STATES = ("holds", "N/A")
_ROW = re.compile(r"^\| (\d+\.\d+\.\d+) \| ([123]) \|(.*)\|$")
_CELL_BREAK = re.compile(r"(?<!\\)\|")
_DISPOSITION = re.compile(r"\*\*(Adopt|Optional|Deferred)\*\*:?|\*\*(Adopt|Optional|Deferred):\*\*")
_CONDITION = re.compile(r"L3 condition \(([^)]*)\): (\*\*(?:Adopt|Optional|Deferred):?\*\*|holds|N/A)")
# A condition owned apart from its row names its owner last in the parentheses: "(name; owner #1)".
_CONDITION_OWNER = re.compile(r"; owner (none|#\d+(?:, #\d+)*)$")


def _leading_disposition(text: str) -> str:
    match = _DISPOSITION.match(text)
    return (match.group(1) or match.group(2)) if match else ""


@dataclass(frozen=True)
class Row:
    """One matrix row. A Level 1 or 2 row may carry an additional L3 condition in its Remaining column."""

    id: str
    level: int
    status: str
    remaining: str
    owner: str

    @property
    def state(self) -> str:
        return STATUSES[self.status]

    @property
    def is_open(self) -> bool:
        return self.state not in ("Verified", "Verified (review)", "N/A")

    @property
    def disposition(self) -> str:
        """The Level 3 disposition of the row itself; empty below Level 3, where the row is the target."""
        return _leading_disposition(self.remaining) if self.level == 3 else ""

    @property
    def has_condition(self) -> bool:
        return self.level < 3 and "L3 condition" in self.remaining

    @property
    def condition(self) -> str:
        """The additional L3 condition's disposition, ``holds`` or ``N/A``; empty when unmarked or absent."""
        match = _CONDITION.search(self.remaining) if self.has_condition else None
        if match is None:
            return ""
        return _leading_disposition(match.group(2)) or match.group(2)

    @property
    def condition_owner(self) -> str:
        """The additional L3 condition's owner: its own when named, else the row's; empty means none."""
        match = _CONDITION.search(self.remaining) if self.has_condition else None
        named = _CONDITION_OWNER.search(match.group(1)) if match else None
        if named is None:
            return self.owner
        return "" if named.group(1) == "none" else named.group(1)


def matrix_rows(path: Path = MATRIX) -> list[Row]:
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        match = _ROW.match(line)
        if match:
            status, _evidence, remaining, owner = (cell.strip() for cell in _CELL_BREAK.split(match.group(3)))
            rows.append(Row(match.group(1), int(match.group(2)), status, remaining, owner))
    return rows


def references(crosswalk: dict, req_id: str) -> set[str]:
    entry = crosswalk["requirements"].get(req_id, {})
    return {ref for cre in entry.get("cre", []) for ref in crosswalk["cres"][cre]["refs"]}


def trace(crosswalk: dict, req_id: str) -> list[tuple[str, str, str, str]]:
    """(4.0.3 id, bridge link, CRE, reference) for every reference a row reaches."""
    entry = crosswalk["requirements"].get(req_id, {})
    return [(v4, edge["link"], cre, ref)
            for v4, edge in entry.get("asvs_4_0_3", {}).items()
            for cre in edge["cre"]
            for ref in crosswalk["cres"][cre]["refs"] or ["-"]]


def report(rows: list[Row], crosswalk: dict, *, standard: str = "", open_only: bool = False,
           trace_row: str = "") -> str:
    out: list[str] = ["# ASVS 5.0.0 traceability report", ""]
    out.append("Derived from `docs/asvs-verification.md` and `docs/asvs-crosswalk.json`. Not evidence of "
               "compliance with any mapped standard.")
    out += ["", "## Status by level", "", "| Status | L1 | L2 | L3 |", "| --- | --- | --- | --- |"]
    counts = collections.Counter((row.state, row.level) for row in rows)
    for state in dict.fromkeys(STATUSES.values()):
        out.append(f"| {state} | " + " | ".join(str(counts[(state, level)]) for level in (1, 2, 3)) + " |")
    out += ["", "## Open rows by owner", "",
            "Level 1 and 2 rows are the target. Level 3 rows count under their disposition; "
            "an open Level 3 row without one is a matrix defect.", "",
            "| Owner | Open rows | L1-L2 | L3 Adopt | L3 Optional | L3 Deferred | L3 no disposition |",
            "| --- | --- | --- | --- | --- | --- | --- |"]
    by_owner: dict[str, list[Row]] = collections.defaultdict(list)
    for row in rows:
        if row.is_open:
            for owner in (row.owner or "none").split(", "):
                by_owner[owner].append(row)
    for owner in sorted(by_owner):
        group = by_owner[owner]
        tally = collections.Counter(row.disposition if row.level == 3 else "L1-L2" for row in group)
        cells = [tally["L1-L2"], *(tally[d] for d in DISPOSITIONS), tally[""]]
        out.append(f"| {owner} | {len(group)} | " + " | ".join(map(str, cells)) + " |")
    out += ["", "## Open L3 conditions on Level 1 and 2 rows", "",
            "A future gap on top of the row. It does not change the row's status.", "",
            "| Row | Row status | Condition | Owner |", "| --- | --- | --- | --- |"]
    for row in rows:
        if row.condition in DISPOSITIONS:
            out.append(f"| {row.id} | {row.status} | {row.condition} | {row.condition_owner or 'none'} |")
    if standard:
        prefix = standard.rstrip("-:")
        out += ["", f"## {prefix} references through ASVS rows", "",
                "A reference is covered only as far as every row that links it is Verified. "
                "Review only rows have no test.", "",
                "| Reference | Rows | Verified | Review only | Open rows |", "| --- | --- | --- | --- | --- |"]
        linked: dict[str, list[Row]] = collections.defaultdict(list)
        for row in rows:
            for ref in references(crosswalk, row.id):
                if ref == prefix or ref.startswith((prefix + "-", prefix + ":")):
                    linked[ref].append(row)
        for ref in sorted(linked):
            group = linked[ref]
            open_rows = [row.id for row in group if row.is_open]
            if open_only and not open_rows:
                continue
            verified = sum(row.state == "Verified" for row in group)
            review = sum(row.state == "Verified (review)" for row in group)
            out.append(f"| {ref} | {len(group)} | {verified} | {review} | {', '.join(open_rows)} |")
    if trace_row:
        entry = crosswalk["requirements"].get(trace_row, {})
        out += ["", f"## Trace of {trace_row}", "",
                f"Bridge: {entry.get('bridge', 'unknown')}. A link is a lead, not an equivalence.", "",
                "| ASVS 4.0.3 | Link | CRE | Reference |", "| --- | --- | --- | --- |"]
        out += [f"| {v4} | {link} | {cre} | {ref} |" for v4, link, cre, ref in trace(crosswalk, trace_row)]
    return "\n".join(out) + "\n"


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").partition("\n")[0])
    parser.add_argument("--standard", default="", help="reference prefix, such as WSTG, CWE, CS, NIST-800-63")
    parser.add_argument("--open", action="store_true", help="list only references with open rows")
    parser.add_argument("--trace", default="", metavar="ROW", help="show which 4.0.3 row brings each reference")
    args = parser.parse_args(argv)
    crosswalk = json.loads(CROSSWALK.read_text(encoding="utf-8"))
    sys.stdout.write(report(matrix_rows(), crosswalk, standard=args.standard, open_only=args.open,
                            trace_row=args.trace))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
