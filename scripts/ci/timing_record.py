"""One compact timing record per test job, as a GitHub notice annotation.

A test runner calls :func:`emit` once at its end. The weekly CI report reads
the record back from the job's check-run annotations, so it learns test
counts and the slowest modules and tests without downloading logs or
artifacts. Records are written on master runs only: pull request checks stay
free of them, and the report compares master runs only.
"""
from __future__ import annotations

import json
import os
import sys
from collections.abc import Iterable, Mapping
from typing import Any, TextIO

TITLE = "PRKS timing record"
SCHEMA = "prks-timing-record/v1"
TOP = 10
MAX_NAME = 120


def _top(seconds: Mapping[str, float] | None, limit: int = TOP) -> list[list[Any]]:
    ranked = sorted(((str(name), float(value)) for name, value in (seconds or {}).items()),
                    key=lambda item: (-item[1], item[0]))
    return [[name[:MAX_NAME], round(value, 2)] for name, value in ranked[:limit]]


def record(suite: str, *, tests: int, seconds: float, modules: Mapping[str, float] | None = None,
           cases: Mapping[str, float] | None = None, shard: str | None = None) -> dict[str, Any]:
    found: dict[str, Any] = {"schema": SCHEMA, "suite": suite, "tests": int(tests), "seconds": round(float(seconds), 2),
                             "modules": _top(modules), "cases": _top(cases)}
    if shard:
        found["shard"] = shard
    return found


def enabled(environ: Mapping[str, str] = os.environ) -> bool:
    return environ.get("GITHUB_ACTIONS") == "true" and environ.get("GITHUB_EVENT_NAME") != "pull_request"


def emit(suite: str, *, tests: int, seconds: float, modules: Mapping[str, float] | None = None,
         cases: Mapping[str, float] | None = None, shard: str | None = None,
         stream: TextIO | None = None, environ: Mapping[str, str] = os.environ) -> None:
    if not enabled(environ):
        return
    text = json.dumps(record(suite, tests=tests, seconds=seconds, modules=modules, cases=cases, shard=shard),
                      separators=(",", ":"), sort_keys=True)
    # Workflow command data escapes: a record holds no newline, but a test name could.
    text = text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
    out = stream or sys.stdout
    out.write(f"::notice title={TITLE}::{text}\n")
    out.flush()


def module_of(test_id: str) -> str:
    """``tests.e2e.test_x.Case.test_y`` -> ``tests.e2e.test_x``."""
    parts = test_id.split(" ", 1)[0].split(".")
    return ".".join(parts[:-2]) if len(parts) > 2 else parts[0]


def by_module(cases: Mapping[str, float]) -> dict[str, float]:
    modules: dict[str, float] = {}
    for test_id, value in cases.items():
        modules[module_of(test_id)] = modules.get(module_of(test_id), 0.0) + float(value)
    return modules


def parse(annotations: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """The valid records among a job's annotations; anything malformed is left out."""
    found = []
    for annotation in annotations:
        if annotation.get("title") != TITLE:
            continue
        try:
            data = json.loads(str(annotation.get("message") or ""))
            if data.get("schema") != SCHEMA or not isinstance(data.get("suite"), str):
                continue
            tests, seconds = int(data["tests"]), float(data["seconds"])
            if tests < 0 or seconds < 0:
                continue
            rows = {key: [(str(name), float(value)) for name, value in data.get(key) or []]
                    for key in ("modules", "cases")}
        except (ValueError, TypeError, KeyError, AttributeError):
            continue
        found.append({"suite": data["suite"][:40], "tests": tests, "seconds": seconds,
                      "shard": str(data.get("shard") or "")[:10], **rows})
    return found
