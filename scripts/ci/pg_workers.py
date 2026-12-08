"""Run PostgreSQL helper test modules in parallel worker processes.

``scripts/test-postgres`` hands one CI shard's modules to :func:`run`. Each
worker is a fresh interpreter with its own harness (run id, owner role,
migrated template, databases) and its own interaction evidence file. Idle
workers take the next module, slowest first by ``pg_module_seconds.json``, so
a whole module, with its class and module fixtures, always runs in one
process.

The run passes only when every worker exits cleanly after it dropped its
databases and role, every module reported once, each module ran exactly the
tests it holds, no test ran twice and the server keeps nothing of the run.
"""
from __future__ import annotations

import io
import json
import multiprocessing
import os
import re
import secrets
import sys
import time
import traceback
import unittest
from collections import deque
from multiprocessing.connection import Connection, wait
from pathlib import Path
from typing import Any, Iterator, Optional

from scripts.ci import timing_record
from scripts.ci.pg_test_shards import load_seconds
from scripts.ci.timed_unittest import case_seconds

MAX_WORKERS = 8


def workers() -> int:
    """``PRKS_PG_WORKERS``, else one per CPU up to four."""
    value = os.environ.get("PRKS_PG_WORKERS", "").strip()
    if not value:
        return max(1, min(4, os.cpu_count() or 1))
    if not value.isdigit() or not 1 <= int(value) <= MAX_WORKERS:
        raise ValueError(f"PRKS_PG_WORKERS must be an integer from 1 to {MAX_WORKERS}")
    return int(value)


def order(modules: list[str], seconds: dict[str, float]) -> list[str]:
    """Slowest first; a module without a measure counts as the slowest."""
    slowest = max(seconds.values(), default=1.0)
    return sorted(modules, key=lambda name: (-seconds.get(name, slowest), name))


def _tests(suite: unittest.TestSuite) -> Iterator[unittest.TestCase]:
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            yield from _tests(test)
        else:
            yield test


class _Result(unittest.TextTestResult):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.started: list[str] = []
        self.fixture_skips: list[str] = []

    def startTest(self, test: unittest.TestCase) -> None:
        self.started.append(test.id())
        super().startTest(test)

    def addSkip(self, test: unittest.TestCase, reason: str) -> None:
        # A SkipTest from setUpClass or setUpModule skips its tests without starting them.
        fixture = re.fullmatch(r"setUp(?:Class|Module) \((.+)\)", str(test))
        if fixture:
            self.fixture_skips.append(fixture.group(1) + ".")
        super().addSkip(test, reason)


def _run_module(name: str) -> dict[str, Any]:
    stream = io.StringIO()
    result = _Result(unittest.runner._WritelnDecorator(stream), True, 2)  # type: ignore[attr-defined]
    started = time.perf_counter()
    try:
        suite = unittest.defaultTestLoader.loadTestsFromName(name)
    except Exception:
        return {"module": name, "text": traceback.format_exc(), "seconds": 0.0, "expected": [],
                "started": [], "skipped_by_fixture": [], "run": 0, "successful": False, "counts": {}}
    expected = [test.id() for test in _tests(suite)]
    suite.run(result)
    result.printErrors()
    skipped = [test for test in expected
               if test not in result.started and test.startswith(tuple(result.fixture_skips))]
    return {
        "module": name,
        "text": stream.getvalue(),
        "seconds": time.perf_counter() - started,
        "expected": expected,
        "started": result.started,
        "skipped_by_fixture": skipped,
        "run": result.testsRun,
        "cases": case_seconds(list(getattr(result, "collectedDurations", []))),
        "successful": result.wasSuccessful(),
        "counts": {"failures": len(result.failures), "errors": len(result.errors),
                   "skipped": len(result.skipped), "expected failures": len(result.expectedFailures),
                   "unexpected successes": len(result.unexpectedSuccesses)},
    }


def _cleanup() -> None:
    """Drop this worker's databases and role."""
    from tests.pg import harness

    if harness._HARNESS is not None:
        harness._HARNESS.drop_all()


def _worker(conn: Connection, run_id: str, evidence: Optional[str]) -> None:
    """Ask for modules until the parent says stop, then drop this worker's databases.

    ``Connection.send`` writes before it returns, so the parent holds every
    result a worker sent even when the next module kills the worker.
    """
    from tests.pg import harness

    harness.RUN_ID = run_id
    if evidence:
        os.environ["PRKS_INTERACTION_EVIDENCE"] = evidence
    while True:
        conn.send(("ready",))
        name = conn.recv()
        if name is None:
            break
        conn.send(("done", _run_module(name)))
    try:
        _cleanup()
    except Exception:
        conn.send(("cleanup", traceback.format_exc()))
    else:
        conn.send(("cleanup", None))
    conn.close()


def _leftovers(run_ids: list[str]) -> list[str]:
    """Databases and roles of these runs the server still holds."""
    if not run_ids:
        return []
    import psycopg

    from tests.pg.harness import DATABASE_PREFIX, admin_conninfo_from_env

    url = admin_conninfo_from_env()
    if url is None:
        return []
    patterns = [f"{DATABASE_PREFIX}{run_id}\\_%" for run_id in run_ids]
    with psycopg.connect(url, autocommit=True) as conn:
        rows = conn.execute(
            "SELECT datname FROM pg_database WHERE datname LIKE ANY(%s)"
            " UNION ALL SELECT rolname FROM pg_roles WHERE rolname LIKE ANY(%s)",
            (patterns, patterns)).fetchall()
    return sorted(row[0] for row in rows)


class _Run:
    def __init__(self, modules: list[str]) -> None:
        self.modules = modules
        self.problems: list[str] = []
        self.parts: dict[str, dict[str, Any]] = {}
        self.running: dict[int, str] = {}
        self.cleaned: set[int] = set()

    def assign(self, index: int, name: Optional[str]) -> None:
        if name is not None:
            self.running[index] = name
            print(f"PostgreSQL module {name} started in worker {index}", flush=True)

    def receive(self, index: int, message: tuple[Any, ...]) -> None:
        kind = message[0]
        if kind == "done":
            part = message[1]
            name = part["module"]
            self.running.pop(index, None)
            sys.stdout.write(part["text"])
            print(f"PostgreSQL module {name} took {part['seconds']:.3f} s", flush=True)
            if name in self.parts:
                self.problems.append(f"{name} reported twice")
            self.parts[name] = part
        elif kind == "cleanup":
            self.cleaned.add(index)
            if message[1] is not None:
                sys.stdout.write(message[1])
                self.problems.append(f"worker {index} did not drop its databases")

    def stopped(self, index: int) -> None:
        """The worker's connection closed: it exited, cleanly or not."""
        if index not in self.cleaned:
            self.problems.append(f"worker {index} stopped during {self.running.get(index, 'no module')}")
            self.cleaned.add(index)

    def check(self) -> None:
        seen: dict[str, str] = {}
        for name in self.modules:
            part = self.parts.get(name)
            if part is None:
                self.problems.append(f"{name} did not finish")
                continue
            if not part["successful"]:
                self.problems.append(f"{name} failed")
            if sorted(part["started"] + part["skipped_by_fixture"]) != sorted(part["expected"]):
                self.problems.append(f"{name} ran other tests than it holds")
            for test in part["started"]:
                if test in seen:
                    self.problems.append(f"{test} ran twice ({seen[test]}, {name})")
                seen[test] = name
        for name in sorted(set(self.parts) - set(self.modules)):
            self.problems.append(f"{name} was not selected")

    def summary(self, seconds: float) -> str:
        run = sum(part["run"] for part in self.parts.values())
        totals: dict[str, int] = {}
        for part in self.parts.values():
            for key, value in part["counts"].items():
                totals[key] = totals.get(key, 0) + value
        details = ", ".join(f"{key}={value}" for key, value in totals.items() if value)
        verdict = "FAILED" if self.problems else "OK"
        tail = f" ({details})" if details else ""
        return f"{'-' * 70}\nRan {run} tests in {seconds:.3f}s\n\n{verdict}{tail}"


def run(modules: list[str], count: int) -> bool:
    """Run ``modules`` in ``count`` workers; True when every check passes."""
    started = time.perf_counter()
    context = multiprocessing.get_context("spawn")
    pending = deque(order(modules, load_seconds()))
    evidence = os.environ.get("PRKS_INTERACTION_EVIDENCE") or None
    state = _Run(modules)
    processes = []
    connections: dict[int, Connection] = {}
    run_ids = [secrets.token_hex(6) for _ in range(count)]
    print(f"Running {len(modules)} PostgreSQL test modules in {count} workers...", flush=True)
    try:
        for index in range(1, count + 1):
            parent, child = context.Pipe()
            process = context.Process(target=_worker, name=f"pg-worker-{index}",
                                      args=(child, run_ids[index - 1], f"{evidence}.{index}" if evidence else None))
            process.start()
            child.close()
            processes.append(process)
            connections[index] = parent
        while connections:
            ready = wait(list(connections.values()))
            for index, conn in list(connections.items()):
                if conn not in ready:
                    continue
                try:
                    message = conn.recv()
                    if message[0] == "ready":
                        name = pending.popleft() if pending else None
                        state.assign(index, name)
                        conn.send(name)
                    else:
                        state.receive(index, message)
                except (EOFError, OSError):
                    # A worker that died mid-message or before it read its module: the other workers go on.
                    del connections[index]
                    conn.close()
                    state.stopped(index)
        for index, process in enumerate(processes, 1):
            process.join()
            if process.exitcode != 0:
                state.problems.append(f"worker {index} exited with {process.exitcode}")
    finally:
        for process in processes:
            if process.is_alive():
                process.kill()
                process.join()
        if evidence:
            _merge_evidence(evidence, count)
    state.check()
    left = _leftovers(run_ids)
    if left:
        state.problems.append(f"the server still holds {', '.join(left)}")
    for problem in state.problems:
        print(f"PostgreSQL workers: {problem}", file=sys.stderr, flush=True)
    seconds = time.perf_counter() - started
    print(state.summary(seconds), flush=True)
    timing_record.emit("pg", tests=sum(part["run"] for part in state.parts.values()), seconds=seconds,
                       modules={name: part["seconds"] for name, part in state.parts.items()},
                       cases={case: value for part in state.parts.values() for case, value in part.get("cases", {}).items()},
                       shard=os.environ.get("PRKS_PG_SHARD") or None, workers=count)
    return not state.problems


def _merge_evidence(evidence: str, count: int) -> None:
    """Append each worker's evidence file to ``evidence``.

    Evidence is advisory: a failed merge never changes the test verdict, and it
    marks the file invalid so the report verifies no case from it.
    """
    from tests.interaction_evidence import INVALID

    parts = [Path(f"{evidence}.{index}") for index in range(1, count + 1)]
    try:
        with open(evidence, "a", encoding="utf-8") as merged:
            for part in parts:
                if part.is_file():
                    merged.write(part.read_text(encoding="utf-8"))
    except OSError as exc:
        print(f"interaction evidence was not merged: {exc}", file=sys.stderr, flush=True)
        try:
            with open(evidence, "a", encoding="utf-8") as merged:
                merged.write(json.dumps({"outcome": INVALID}) + "\n")
        except OSError:
            pass
    for part in parts:
        try:
            part.unlink(missing_ok=True)
        except OSError:
            pass


def main(argv: Optional[list[str]] = None) -> int:
    modules = list(sys.argv[1:] if argv is None else argv)
    if not modules or len(set(modules)) != len(modules):
        print("pg_workers: give each module once", file=sys.stderr)
        return 2
    try:
        count = workers()
    except ValueError as exc:
        print(f"pg_workers: {exc}", file=sys.stderr)
        return 2
    return 0 if run(modules, min(count, len(modules))) else 1


if __name__ == "__main__":
    raise SystemExit(main())
