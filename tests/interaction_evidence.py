"""Evidence that an interaction case ran, for ``scripts/ci/interaction_report.py`` (#651).

A module names its cases with :func:`expect` and wraps each test in
:func:`case`. When ``PRKS_INTERACTION_EVIDENCE`` names a file, one JSON line
is appended for the expected cases of a module and one per case that ran: the
test module, the case (a covering-array row, a seed, a contract or a check
name) and whether its assertions passed. Without the variable nothing is
written. The lines hold test parameters only, never Library content.

A line that cannot be written changes no test outcome. The next line that
can be written follows an ``invalid`` line, and the report then verifies
nothing.
"""

from __future__ import annotations

import json
import os
import sys
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from typing import Any

ENV = "PRKS_INTERACTION_EVIDENCE"
PASSED, FAILED, UNSUPPORTED, EXPECTED, INVALID = "passed", "failed", "unsupported", "expected", "invalid"

_lost = False


def _append(entry: Mapping[str, Any]) -> None:
    global _lost
    path = os.environ.get(ENV)
    if not path:
        return
    text = json.dumps(entry, sort_keys=True) + "\n"
    if _lost:
        text = json.dumps({"outcome": INVALID}) + "\n" + text
    try:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(text)
    except OSError as exc:
        if not _lost:
            sys.stderr.write(f"interaction evidence was not written: {exc}\n")
        _lost = True
    else:
        _lost = False


def record(module: str, case: Mapping[str, Any], outcome: str) -> None:
    _append({"module": module, "case": dict(case), "outcome": outcome})


def expect(module: str, cases: Iterable[Mapping[str, Any]]) -> None:
    """Record every case the module holds. A module calls this when it is imported, before a case runs.

    The cases are one line, so a write that stops early leaves a line the report refuses.
    """
    _append({"module": module, "cases": [dict(parameters) for parameters in cases], "outcome": EXPECTED})


@contextmanager
def case(module: str, **parameters: Any) -> Iterator[None]:
    """Record the block as one case: failed when it raises, passed otherwise."""
    try:
        yield
    except BaseException:
        record(module, parameters, FAILED)
        raise
    record(module, parameters, PASSED)
