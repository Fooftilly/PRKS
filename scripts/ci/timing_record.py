"""One compact timing record per test job, as a GitHub notice annotation.

A test runner calls :func:`emit` once at its end. The weekly CI report reads
the record back from the job's check-run annotations, so it learns test
counts and the slowest modules and tests without downloading logs or
artifacts. Records are written on master runs only: pull request checks stay
free of them, and the report compares master runs only.
"""
from __future__ import annotations

import json
import math
import os
import sys
from collections.abc import Iterable, Mapping
from typing import Any, TextIO

TITLE = "PRKS timing record"
#: Set to "off" while tests run: a test that drives a runner must not write a record into its job.
SILENCE = "PRKS_TIMING_RECORDS"
SCHEMA = "prks-timing-record/v1"
TOP = 10
MAX_NAME = 120


def _top(seconds: Mapping[str, float] | None, limit: int = TOP) -> list[list[Any]]:
    ranked = sorted(((str(name), float(value)) for name, value in (seconds or {}).items()),
                    key=lambda item: (-item[1], item[0]))
    return [[name[:MAX_NAME], round(value, 2)] for name, value in ranked[:limit]]


# A record naming more test processes than this per job is malformed.
MAX_WORKERS = 64


def record(suite: str, *, tests: int, seconds: float, modules: Mapping[str, float] | None = None,
           cases: Mapping[str, float] | None = None, shard: str | None = None,
           config: Iterable[str] = (), workers: int = 1) -> dict[str, Any]:
    found: dict[str, Any] = {"schema": SCHEMA, "suite": suite, "tests": int(tests), "seconds": round(float(seconds), 2),
                             "modules": _top(modules), "cases": _top(cases)}
    if shard:
        found["shard"] = shard
    if config:
        found["config"] = sorted(str(item)[:40] for item in config)
    if workers > 1:
        found["workers"] = int(workers)
    return found


def enabled(environ: Mapping[str, str] = os.environ) -> bool:
    return (environ.get("GITHUB_ACTIONS") == "true" and environ.get("GITHUB_EVENT_NAME") != "pull_request"
            and environ.get("GITHUB_REF") == "refs/heads/master" and environ.get(SILENCE) != "off")


def emit(suite: str, *, tests: int, seconds: float, modules: Mapping[str, float] | None = None,
         cases: Mapping[str, float] | None = None, shard: str | None = None, config: Iterable[str] = (),
         workers: int = 1, stream: TextIO | None = None, environ: Mapping[str, str] = os.environ) -> None:
    """Write the record; ``config`` names non-default run options, which keep the run out of comparisons.

    ``workers`` is the count of test processes that shared the job's machine: it is
    part of the suite's configuration, because contention changes every test's time.
    """
    if not enabled(environ):
        return
    text = json.dumps(record(suite, tests=tests, seconds=seconds, modules=modules, cases=cases, shard=shard,
                             config=config, workers=workers),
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
            if tests < 0 or seconds < 0 or not math.isfinite(seconds):
                continue
            rows = {key: [(str(name), float(value)) for name, value in data.get(key) or []]
                    for key in ("modules", "cases")}
            if not all(math.isfinite(value) for row in rows.values() for _, value in row):
                continue
            config = [str(item)[:40] for item in data.get("config") or []]
            workers = int(data.get("workers") or 1)
            if not 1 <= workers <= MAX_WORKERS:
                continue
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
            continue
        found.append({"suite": data["suite"][:40], "tests": tests, "seconds": seconds,
                      "shard": str(data.get("shard") or "")[:10], "config": config,
                      "workers": workers, **rows})
    return found
