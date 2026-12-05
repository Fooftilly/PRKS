"""Evidence that an interaction case ran, for ``scripts/ci/interaction_report.py`` (#651).

A module names its cases with :func:`expect` and wraps each one in
:func:`case`. When ``PRKS_INTERACTION_EVIDENCE`` names a file, one JSON line
is appended per expected case and per case that ran: the test module, the case
(a covering-array row, a seed or a contract name) and whether its assertions
passed. Without the variable nothing is written. The lines hold test
parameters only, never Library content.
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from typing import Any

ENV = "PRKS_INTERACTION_EVIDENCE"
PASSED, FAILED, UNSUPPORTED, EXPECTED = "passed", "failed", "unsupported", "expected"


def record(module: str, case: Mapping[str, Any], outcome: str) -> None:
    path = os.environ.get(ENV)
    if not path:
        return
    line = json.dumps({"module": module, "case": dict(case), "outcome": outcome}, sort_keys=True)
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(line + "\n")


def expect(module: str, cases: Iterable[Mapping[str, Any]]) -> None:
    """Record every case the module holds. A module calls this when it is imported, before a case runs."""
    for parameters in cases:
        record(module, parameters, EXPECTED)


@contextmanager
def case(module: str, **parameters: Any) -> Iterator[None]:
    """Record the block as one case: failed when it raises, passed otherwise."""
    try:
        yield
    except BaseException:
        record(module, parameters, FAILED)
        raise
    record(module, parameters, PASSED)
