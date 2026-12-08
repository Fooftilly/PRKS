"""``python -m unittest`` with one timing record at the end (``timing_record.py``).

``scripts/test-postgres`` runs the PostgreSQL helper tests through this
module. Output and exit codes are those of ``python -m unittest``.
"""
from __future__ import annotations

import os
import re
import sys
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci import timing_record  # noqa: E402

# ``str(test)`` of a test method: "test_x (package.module.Class.test_x)".
_ID = re.compile(r"\((?P<id>[\w.]+)\)\s*$")
# unittest's own exit code when nothing ran.
_NO_TESTS = 5


def case_seconds(durations: list[tuple[str, float]]) -> dict[str, float]:
    found: dict[str, float] = {}
    for name, seconds in durations:
        match = _ID.search(name)
        test_id = match["id"] if match else name
        found[test_id] = found.get(test_id, 0.0) + float(seconds)
    return found


def main(argv: list[str] | None = None) -> int:
    started = time.perf_counter()
    program = unittest.main(module=None, argv=["python -m unittest", *(sys.argv[1:] if argv is None else argv)],
                            exit=False)
    result = program.result
    cases = case_seconds(list(getattr(result, "collectedDurations", [])))
    timing_record.emit("pg", tests=result.testsRun, seconds=time.perf_counter() - started,
                       modules=timing_record.by_module(cases), cases=cases,
                       shard=os.environ.get("PRKS_PG_SHARD") or None)
    if not result.wasSuccessful():
        return 1
    if result.testsRun == 0 and not result.skipped:
        return _NO_TESTS
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
