"""Print a security traceability report from the ASVS matrix and the OpenCRE crosswalk.

Optional and offline. It reads ``docs/asvs-verification.md`` and
``docs/asvs-crosswalk.json`` and keeps no data of its own, so it cannot
drift from them. A cross-reference is never evidence: the report counts
other standards only through the status of the ASVS rows that link to them.

Usage: ``python scripts/asvs_report.py [--standard WSTG|CWE|...] [--open]``.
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
DISPOSITIONS = ("Adopt", "Optional", "Deferred")
_ROW = re.compile(r"^\| (\d+\.\d+\.\d+) \| ([123]) \|(.*)\|$")
_DISPOSITION = re.compile(r"\*\*(Adopt|Optional|Deferred)\*\*:?|\*\*(Adopt|Optional|Deferred):\*\*")


@dataclass(frozen=True)
class Row:
    id: str
    level: int
    status: str
    remaining: str
    owner: str

    @property
    def state(self) -> str:
        return STATUSES[self.status]

    @property
    def disposition(self) -> str:
        match = _DISPOSITION.search(self.remaining)
        if match:
            return match.group(1) or match.group(2)
        return ""


def matrix_rows(path: Path = MATRIX) -> list[Row]:
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        match = _ROW.match(line)
        if match:
            status, _evidence, remaining, owner = (cell.strip() for cell in match.group(3).split("|"))
            rows.append(Row(match.group(1), int(match.group(2)), status, remaining, owner))
    return rows


def references(crosswalk: dict, req_id: str) -> set[str]:
    entry = crosswalk["requirements"].get(req_id, {})
    return {ref for cre in entry.get("cre", []) for ref in crosswalk["cres"][cre]["refs"]}


def report(rows: list[Row], crosswalk: dict, *, standard: str = "", open_only: bool = False) -> str:
    out: list[str] = ["# ASVS 5.0.0 traceability report", ""]
    out.append("Derived from `docs/asvs-verification.md` and `docs/asvs-crosswalk.json`. Not evidence of "
               "compliance with any mapped standard.")
    out += ["", "## Status by level", "", "| Status | L1 | L2 | L3 |", "| --- | --- | --- | --- |"]
    counts = collections.Counter((row.state, row.level) for row in rows)
    for state in dict.fromkeys(STATUSES.values()):
        out.append(f"| {state} | " + " | ".join(str(counts[(state, level)]) for level in (1, 2, 3)) + " |")
    out += ["", "## Open rows by owner and disposition", "", "| Owner | Open rows | Adopt | Optional | Deferred |",
            "| --- | --- | --- | --- | --- |"]
    by_owner: dict[str, list[Row]] = collections.defaultdict(list)
    for row in rows:
        if row.state not in ("Verified", "N/A"):
            for owner in (row.owner or "none").split(", "):
                by_owner[owner].append(row)
    for owner in sorted(by_owner):
        group = by_owner[owner]
        tally = collections.Counter(row.disposition for row in group)
        out.append(f"| {owner} | {len(group)} | " + " | ".join(str(tally[d]) for d in DISPOSITIONS) + " |")
    if standard:
        prefix = standard.rstrip("-:")
        out += ["", f"## {prefix} references through ASVS rows", "",
                "A reference is covered only as far as every row that links it is Verified.", "",
                "| Reference | Rows | Verified | Open rows |", "| --- | --- | --- | --- |"]
        linked: dict[str, list[Row]] = collections.defaultdict(list)
        for row in rows:
            for ref in references(crosswalk, row.id):
                if ref == prefix or ref.startswith((prefix + "-", prefix + ":")):
                    linked[ref].append(row)
        for ref in sorted(linked):
            group = linked[ref]
            open_rows = [row.id for row in group if row.state not in ("Verified", "N/A")]
            if open_only and not open_rows:
                continue
            verified = sum(row.state == "Verified" for row in group)
            out.append(f"| {ref} | {len(group)} | {verified} | {', '.join(open_rows)} |")
    return "\n".join(out) + "\n"


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--standard", default="", help="reference prefix, such as WSTG, CWE, CS, NIST-800-63")
    parser.add_argument("--open", action="store_true", help="list only references with open rows")
    args = parser.parse_args(argv)
    crosswalk = json.loads(CROSSWALK.read_text(encoding="utf-8"))
    sys.stdout.write(report(matrix_rows(), crosswalk, standard=args.standard, open_only=args.open))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
