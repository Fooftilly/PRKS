"""Run the unit suite's modules in parallel worker processes.

Each worker is a fresh interpreter with its own ``PRKS_STORAGE`` directory.
It discovers the same suite as the parent and runs the modules the parent
hands it, slowest first by ``unit_module_seconds.json``, so the workers finish
close together. A module without a measure counts as the slowest one.
Each module's time is in the log; refresh the measures from the downloaded
logs of several unit jobs: ``cat job*.log | python scripts/ci/unit_workers.py
--refresh``. Each module takes the median of the logs that ran it.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import io
import json
import multiprocessing
import os
import re
import shutil
import statistics
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any, Optional

SECONDS = Path(__file__).with_name("unit_module_seconds.json")
TIMED = re.compile(r"^(?:\ufeff?\S+Z )?Unit module ([\w.]+) took ([0-9]+\.[0-9]+) s$")
MAX_WORKERS = 4

# The id of the test that stands for a module discovery could not import.
_FAILED_IMPORT = "unittest.loader._FailedTest."

_children: list[unittest.TestSuite | unittest.TestCase] = []
_opened: set[str] = set()


def workers() -> int:
    """``PRKS_UNIT_WORKERS``, else one per CPU up to :data:`MAX_WORKERS`."""
    value = os.environ.get("PRKS_UNIT_WORKERS", "").strip()
    if value:
        if not value.isdigit() or int(value) < 1:
            raise ValueError("PRKS_UNIT_WORKERS must be a positive integer")
        return int(value)
    return max(1, min(MAX_WORKERS, os.cpu_count() or 1))


def discover(project_dir: str) -> unittest.TestSuite:
    return unittest.TestLoader().discover(start_dir=os.path.join(project_dir, "tests"), pattern="test_*.py")


def _first_id(suite: unittest.TestSuite) -> Optional[str]:
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            found = _first_id(test)
            if found is not None:
                return found
        else:
            return test.id()
    return None


def labels(suite: unittest.TestSuite) -> list[Optional[str]]:
    """The module of each top-level child; None for a child without tests."""
    found: list[Optional[str]] = []
    for child in suite:
        first = _first_id(child) if isinstance(child, unittest.TestSuite) else child.id()
        if first is None:
            found.append(None)
        elif first.startswith(_FAILED_IMPORT):
            found.append(first[len(_FAILED_IMPORT):])
        else:
            found.append(first.rsplit(".", 2)[0])
    return found


def load_seconds(path: Optional[Path] = None) -> dict[str, float]:
    seconds = json.loads((path or SECONDS).read_text(encoding="utf-8"))
    if not isinstance(seconds, dict) or not all(
            isinstance(value, (int, float)) and value > 0 for value in seconds.values()):
        raise ValueError("Invalid unit module seconds")
    return seconds


def order(names: list[Optional[str]], seconds: dict[str, float]) -> list[int]:
    """Indexes of the children with tests, slowest first."""
    slowest = max(seconds.values(), default=1.0)
    present = [index for index, name in enumerate(names) if name is not None]
    return sorted(present, key=lambda index: (-seconds.get(names[index] or "", slowest), names[index], index))


def _start(project_dir: str, storage: str, environment: dict[str, str], expected: list[Optional[str]]) -> None:
    from scripts.ci.markdown_reads import watch

    # Importing a test module can change the environment, and discovery reads it.
    os.environ.clear()
    os.environ.update(environment)
    os.environ["PRKS_STORAGE"] = tempfile.mkdtemp(prefix="worker-", dir=storage)
    from scripts.ci import timing_record

    os.environ[timing_record.SILENCE] = "off"
    global _opened
    _opened = watch(project_dir)
    suite = discover(project_dir)
    if labels(suite) != expected:
        raise RuntimeError("A unit worker discovered another suite than the runner")
    _children[:] = list(suite)


def _run(index: int, name: str) -> dict[str, Any]:
    from tests.junit_reporting import JUnitTextTestResult

    print(f"Unit module {name} started", flush=True)

    stream = io.StringIO()
    result = JUnitTextTestResult(unittest.runner._WritelnDecorator(stream), True, 2)  # type: ignore[attr-defined]
    started = time.perf_counter()
    _children[index].run(result)
    result.printErrors()
    return {
        "text": stream.getvalue(),
        "seconds": time.perf_counter() - started,
        "run": result.testsRun,
        "failures": len(result.failures),
        "errors": len(result.errors),
        "skipped": len(result.skipped),
        "expected_failures": len(result.expectedFailures),
        "unexpected_successes": len(result.unexpectedSuccesses),
        "successful": result.wasSuccessful(),
        "cases": list(result.junit_cases),
        "fixture_errors": list(result._junit_fixture_errors),
        "opened": sorted(_opened),
    }


class Outcome:
    """The merged result of every module, shaped for ``write_junit_report``."""

    def __init__(self) -> None:
        self.junit_cases: list[tuple[str, str, float]] = []
        self._junit_fixture_errors: list[tuple[str, str, float]] = []
        self.counts = {key: 0 for key in ("run", "failures", "errors", "skipped",
                                          "expected_failures", "unexpected_successes")}
        self.successful = True
        self.opened: set[str] = set()

    def add(self, part: dict[str, Any]) -> None:
        for key in self.counts:
            self.counts[key] += part[key]
        self.successful &= part["successful"]
        self.junit_cases.extend(tuple(case) for case in part["cases"])
        self._junit_fixture_errors.extend(tuple(case) for case in part["fixture_errors"])
        self.opened.update(part["opened"])

    def summary(self, seconds: float) -> str:
        counts = self.counts
        details = [f"{name}={counts[key]}" for key, name in (
            ("failures", "failures"), ("errors", "errors"), ("skipped", "skipped"),
            ("expected_failures", "expected failures"),
            ("unexpected_successes", "unexpected successes")) if counts[key]]
        verdict = "OK" if self.successful else "FAILED"
        tail = f" ({', '.join(details)})" if details else ""
        return f"{'-' * 70}\nRan {counts['run']} tests in {seconds:.3f}s\n\n{verdict}{tail}"


def run(project_dir: str, count: int) -> Outcome:
    """Run the unit suite in ``count`` workers; print each module's output as it ends."""
    started = time.perf_counter()
    environment = dict(os.environ)
    names = labels(discover(project_dir))
    pending = order(names, load_seconds())
    outcome = Outcome()
    storage = tempfile.mkdtemp(prefix="prks-unit-workers-")
    print(f"Running {len(pending)} test modules in {count} workers...", flush=True)
    try:
        with concurrent.futures.ProcessPoolExecutor(
                count, mp_context=multiprocessing.get_context("spawn"),
                initializer=_start, initargs=(project_dir, storage, environment, names)) as pool:
            futures = {pool.submit(_run, index, str(names[index])): index for index in pending}
            for future in concurrent.futures.as_completed(futures):
                try:
                    part = future.result()
                except BaseException:
                    print(f"Unit module {names[futures[future]]} did not finish", flush=True)
                    raise
                sys.stdout.write(part["text"])
                print(f"Unit module {names[futures[future]]} took {part['seconds']:.3f} s")
                sys.stdout.flush()
                outcome.add(part)
    finally:
        shutil.rmtree(storage, ignore_errors=True)
    seconds = time.perf_counter() - started
    print(outcome.summary(seconds), flush=True)
    from scripts.ci import timing_record

    cases = {test_id: elapsed for test_id, _, elapsed in outcome.junit_cases}
    timing_record.emit("unit", tests=outcome.counts["run"], seconds=seconds,
                       modules=timing_record.by_module(cases), cases=cases, workers=count)
    return outcome


def refresh(lines, path: Path = SECONDS) -> None:
    samples: dict[str, list[float]] = {}
    for line in lines:
        timed = TIMED.match(line.rstrip("\n"))
        if timed is not None:
            samples.setdefault(timed[1], []).append(float(timed[2]))
    seconds = {name: statistics.median(values) for name, values in samples.items()}
    if not seconds:
        raise ValueError("No unit test cases in the logs")
    rounded = {name: max(round(value, 1), 0.1) for name, value in sorted(seconds.items())}
    path.write_text(json.dumps(rounded, indent=1) + "\n", encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--refresh", action="store_true", required=True, help="read unit job logs from stdin")
    parser.parse_args()
    try:
        refresh(sys.stdin)
    except ValueError as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
