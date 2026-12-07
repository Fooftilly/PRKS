"""Run PostgreSQL helper test modules in parallel worker processes.

``scripts/test-postgres`` hands one CI shard's modules to :func:`run`. Each
worker is a fresh interpreter with its own harness (run id, owner role,
migrated template, databases), its own ``TMPDIR`` and its own interaction
evidence file. Idle workers take the next module, slowest first by
``pg_module_seconds.json``, so a whole module, with its class and module
fixtures, always runs in one process.

The run passes only when every worker exits cleanly after it dropped its
databases and role, every module reported once, each module ran exactly the
tests it holds, no test ran twice and the server keeps nothing of the run.
"""
from __future__ import annotations

import io
import multiprocessing
import os
import queue
import shutil
import sys
import tempfile
import time
import traceback
import unittest
from pathlib import Path
from typing import Any, Iterator, Optional

from scripts.ci.pg_test_shards import load_seconds

MAX_WORKERS = 8
_POLL_SECONDS = 1.0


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

    def startTest(self, test: unittest.TestCase) -> None:
        self.started.append(test.id())
        super().startTest(test)


def _run_module(name: str) -> dict[str, Any]:
    stream = io.StringIO()
    result = _Result(unittest.runner._WritelnDecorator(stream), True, 2)  # type: ignore[attr-defined]
    started = time.perf_counter()
    try:
        suite = unittest.defaultTestLoader.loadTestsFromName(name)
    except Exception:
        return {"module": name, "text": traceback.format_exc(), "seconds": 0.0, "expected": [],
                "started": [], "run": 0, "successful": False, "counts": {}}
    expected = [test.id() for test in _tests(suite)]
    suite.run(result)
    result.printErrors()
    return {
        "module": name,
        "text": stream.getvalue(),
        "seconds": time.perf_counter() - started,
        "expected": expected,
        "started": result.started,
        "run": result.testsRun,
        "successful": result.wasSuccessful(),
        "counts": {"failures": len(result.failures), "errors": len(result.errors),
                   "skipped": len(result.skipped), "expected failures": len(result.expectedFailures),
                   "unexpected successes": len(result.unexpectedSuccesses)},
    }


def _cleanup() -> Optional[str]:
    """Drop this worker's databases and role; the run id, or None when no harness started."""
    from tests.pg import harness

    current = harness._HARNESS
    if current is None:
        return None
    current.drop_all()
    return current.run_id


def _worker(index: int, tasks: Any, results: Any, temp: str, evidence: Optional[str]) -> None:
    os.environ["TMPDIR"] = temp
    tempfile.tempdir = None
    if evidence:
        os.environ["PRKS_INTERACTION_EVIDENCE"] = evidence
    while True:
        name = tasks.get()
        if name is None:
            break
        results.put(("start", index, name))
        results.put(("done", index, _run_module(name)))
    try:
        run_id = _cleanup()
    except Exception:
        results.put(("cleanup", index, None, traceback.format_exc()))
    else:
        results.put(("cleanup", index, run_id, None))
    results.close()
    results.join_thread()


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
        self.cleaned: dict[int, Optional[str]] = {}

    def receive(self, message: tuple[Any, ...]) -> None:
        kind, index = message[0], message[1]
        if kind == "start":
            self.running[index] = message[2]
            print(f"PostgreSQL module {message[2]} started in worker {index}", flush=True)
        elif kind == "done":
            part = message[2]
            name = part["module"]
            self.running.pop(index, None)
            sys.stdout.write(part["text"])
            print(f"PostgreSQL module {name} took {part['seconds']:.3f} s", flush=True)
            if name in self.parts:
                self.problems.append(f"{name} reported twice")
            self.parts[name] = part
        elif kind == "cleanup":
            self.cleaned[index] = message[2]
            if message[3] is not None:
                sys.stdout.write(message[3])
                self.problems.append(f"worker {index} did not drop its databases")

    def check(self) -> None:
        seen: dict[str, str] = {}
        for name in self.modules:
            part = self.parts.get(name)
            if part is None:
                self.problems.append(f"{name} did not finish")
                continue
            if not part["successful"]:
                self.problems.append(f"{name} failed")
            if sorted(part["started"]) != sorted(part["expected"]):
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
    tasks = context.Queue()
    results = context.Queue()
    for name in order(modules, load_seconds()):
        tasks.put(name)
    for _ in range(count):
        tasks.put(None)
    evidence = os.environ.get("PRKS_INTERACTION_EVIDENCE") or None
    temp = tempfile.mkdtemp(prefix="pgw")
    state = _Run(modules)
    processes = []
    print(f"Running {len(modules)} PostgreSQL test modules in {count} workers...", flush=True)
    try:
        for index in range(1, count + 1):
            path = os.path.join(temp, str(index))
            os.mkdir(path)
            process = context.Process(
                target=_worker, name=f"pg-worker-{index}",
                args=(index, tasks, results, path, f"{evidence}.{index}" if evidence else None))
            process.start()
            processes.append(process)
        while len(state.cleaned) < count:
            try:
                state.receive(results.get(timeout=_POLL_SECONDS))
                continue
            except queue.Empty:
                pass
            dead = [index for index, process in enumerate(processes, 1)
                    if not process.is_alive() and index not in state.cleaned]
            if dead:
                # A message sent just before exit can still be on its way.
                while True:
                    try:
                        state.receive(results.get(timeout=_POLL_SECONDS))
                    except queue.Empty:
                        break
                for index in dead:
                    if index not in state.cleaned:
                        module = state.running.get(index, "no module")
                        state.problems.append(f"worker {index} stopped during {module}")
                        state.cleaned[index] = None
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
        shutil.rmtree(temp, ignore_errors=True)
    state.check()
    left = _leftovers([run_id for run_id in state.cleaned.values() if run_id])
    if left:
        state.problems.append(f"the server still holds {', '.join(left)}")
    for problem in state.problems:
        print(f"PostgreSQL workers: {problem}", file=sys.stderr, flush=True)
    print(state.summary(time.perf_counter() - started), flush=True)
    return not state.problems


def _merge_evidence(evidence: str, count: int) -> None:
    with open(evidence, "a", encoding="utf-8") as merged:
        for index in range(1, count + 1):
            part = Path(f"{evidence}.{index}")
            if part.is_file():
                merged.write(part.read_text(encoding="utf-8"))
                part.unlink()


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
