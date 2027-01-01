#!/usr/bin/env python3
"""Run the application benchmarks on synthetic libraries (#765).

Run ONLY through ``scripts/test-postgres --bench``: the wrapper starts a new
disposable PostgreSQL 18 server with pg_stat_statements and proves it with a
nonce, so a benchmark never touches a live database. Each tier gets its own
database and storage root, both removed afterwards.

Usage::

    scripts/test-postgres --bench run --tiers small,medium [--browser] [--repetitions 7] --output DIR
    python -m scripts.perf.run compare RESULT [--baseline FILE]
    python -m scripts.perf.run accept RESULT [--note TEXT]
    scripts/test-postgres --bench ab --baseline-tree DIR --candidate-tree DIR --tier small --rounds 3 --output DIR
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts import b5_browser_baselines as b5  # noqa: E402
from scripts.ci import perf_signal  # noqa: E402
from scripts.perf import library  # noqa: E402
from scripts.perf.results import (  # noqa: E402
    AB_ROUND, BASELINES, SCHEMA, baseline_from, baseline_path, comparable_tiers, compare, emit_records, judged,
    PROTOCOL, load_baselines, load_workloads, protocol_of, stats_of, summary, workload_of)

DEFAULT_REPETITIONS = 7
STARTUPS = 3
JOB_REPETITIONS = 3
DRAIN_OPS = 10
GROWTH_REQUESTS = 300
DEPENDENCY_FILES = ("requirements.txt", "requirements-dev.txt", "package-lock.json")


class BenchmarkRefused(RuntimeError):
    """The run is not on a server the wrapper proved disposable."""


# --- environment -------------------------------------------------------------

def _git(*args: str, cwd: Path = ROOT) -> str:
    try:
        return subprocess.check_output(["git", *args], cwd=cwd, text=True, stderr=subprocess.DEVNULL).strip()
    except (OSError, subprocess.CalledProcessError):
        return ""


def pins(cwd: Path = ROOT) -> dict[str, str]:
    """A digest of each dependency pin file the checkout has."""
    return {name: hashlib.sha256((cwd / name).read_bytes()).hexdigest()[:16]
            for name in DEPENDENCY_FILES if (cwd / name).exists()}


def identity(cwd: Path = ROOT) -> dict[str, Any]:
    """What the numbers depend on, besides the code: the runner and the pinned dependencies."""
    deps = pins(cwd)
    return {
        "sha": os.environ.get("PRKS_BENCH_SHA") or _git("rev-parse", "HEAD", cwd=cwd),
        "runner": {
            "os": platform.platform(), "cpu": b5._cpu_model(), "cores": os.cpu_count(),
            "image": os.environ.get("ImageOS", ""), "image_version": os.environ.get("ImageVersion", ""),
            "ci": os.environ.get("GITHUB_ACTIONS") == "true",
        },
        "python": platform.python_version(),
        "dependencies": deps,
    }


def _nonce() -> str:
    nonce = os.environ.get("PRKS_PG_PROFILE_NONCE", "")
    if re.fullmatch(r"[0-9a-f]{32}", nonce) is None:
        raise BenchmarkRefused("run through scripts/test-postgres --bench only")
    return nonce


# --- HTTP --------------------------------------------------------------------

def _request(method: str, url: str, *, data: bytes | None = None, headers: Mapping[str, str] | None = None,
             timeout: float = 300.0) -> tuple[int, bytes]:
    sent = dict(headers or {})
    if method != "GET":
        parts = urllib.parse.urlsplit(url)
        sent.setdefault("Origin", "%s://%s" % (parts.scheme, parts.netloc))
        if b5._LIBRARY_EPOCH is None:
            b5._http_json("GET", sent["Origin"] + "/api/session")
        sent.setdefault("PRKS-Library-Epoch", b5._LIBRARY_EPOCH or "")
        sent.setdefault("PRKS-Request-Key", str(uuid.uuid4()))
    req = urllib.request.Request(b5._assert_loopback_http_url(url), data=data, method=method, headers=sent)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:  # nosec B310 - loopback only
            b5._remember_epoch(res.headers)
            return res.status, res.read()
    except urllib.error.HTTPError as exc:
        raise RuntimeError("HTTP %s %s -> %s" % (method, urllib.parse.urlsplit(url).path, exc.code)) from None


def _json(method: str, url: str, body: Any = None) -> Any:
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json"} if data is not None else {}
    raw = _request(method, url, data=data, headers=headers)[1]
    return json.loads(raw) if raw else None


# --- statement statistics ----------------------------------------------------

class Statements:
    """pg_stat_statements of one benchmark database, on an untracked admin connection."""

    def __init__(self, admin_conninfo: str, nonce: str) -> None:
        import psycopg
        from psycopg.rows import dict_row

        from scripts.pg_stat_profile import verify_disposable_cluster

        connect: Any = psycopg.connect
        self._conn = connect(admin_conninfo, autocommit=True, row_factory=dict_row,
                             options="-c pg_stat_statements.track=none")
        self.server_version = verify_disposable_cluster(self._conn, nonce)
        self._conn.execute("CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA public")

    def reset(self) -> None:
        from scripts.pg_stat_profile import _RESET_SQL

        self._conn.execute(_RESET_SQL)

    def rollup(self) -> tuple[int, float]:
        from scripts.pg_stat_profile import _ROLLUP_SQL

        row: Mapping[str, Any] = self._conn.execute(_ROLLUP_SQL).fetchone() or {}
        return int(row.get("total_sql_calls") or 0), float(row.get("total_exec_time") or 0.0)

    def analyze(self) -> None:
        # Plans must not depend on whether autovacuum reached the new tables before the scenarios ran.
        self._conn.execute("ANALYZE")

    def timed_sql(self) -> float:
        began = time.perf_counter()
        self._conn.execute("SELECT sum(i) FROM generate_series(1, 2000000) AS i")
        return (time.perf_counter() - began) * 1000

    def close(self) -> None:
        self._conn.close()


def cpu_ms() -> float:
    """A fixed CPU loop: the control the code under test cannot change."""
    began = time.perf_counter()
    digest = b"prks"
    for _ in range(200_000):
        digest = hashlib.sha256(digest).digest()
    return (time.perf_counter() - began) * 1000


def rss_mb(pid: int) -> dict[str, float]:
    """The server's resident and peak memory, from /proc; empty where there is none."""
    found = {}
    try:
        text = Path("/proc/%d/status" % pid).read_text(encoding="utf-8")
    except OSError:
        return found
    for line in text.splitlines():
        key, _, value = line.partition(":")
        if key in ("VmRSS", "VmHWM"):
            found[key] = int(value.split()[0]) / 1024
    return found


# --- measurement -------------------------------------------------------------

class Recorder:
    """Samples by metric name, and the failures that make a result incomplete."""

    def __init__(self, prefix: str) -> None:
        self.prefix = prefix
        self.samples: dict[str, list[float]] = {}
        self.failures: list[str] = []
        self.context: dict[str, Any] = {}

    def add(self, name: str, value: float) -> None:
        self.samples.setdefault(f"{self.prefix}:{name}", []).append(round(float(value), 3))

    def fail(self, name: str, exc: BaseException, *, drop: Sequence[str] = ()) -> None:
        """Record the failure and drop the scenario's samples: a failed scenario is missing, never measured.

        ``drop`` adds metric name prefixes the scenario also wrote.
        """
        self.failures.append(f"{self.prefix}:{name}: {type(exc).__name__}: {str(exc)[:200]}")
        scenario = f"{self.prefix}:{name}"
        prefixes = tuple(f"{self.prefix}:{item}" for item in drop)
        for metric in [metric for metric in self.samples
                       if metric == scenario or metric.startswith((scenario + ":", *prefixes))]:
            del self.samples[metric]


def scenario(rec: Recorder, stats: Statements, name: str, action: Callable[[int], Any], *,
             repetitions: int, warmup: int = 1) -> None:
    """Time ``action`` ``warmup + repetitions`` times; the SQL of each measured call.

    Every request reads at least its session, so a count of 0 means the counters miss the server's role.
    """
    try:
        for i in range(warmup):
            action(i)
        for i in range(warmup, warmup + repetitions):
            stats.reset()
            began = time.perf_counter()
            action(i)
            rec.add(f"{name}:ms", (time.perf_counter() - began) * 1000)
            calls, exec_ms = stats.rollup()
            if calls == 0:
                raise RuntimeError("no SQL call was counted")
            rec.add(f"{name}:sql_calls", calls)
            rec.add(f"{name}:db_ms", exec_ms)
    except Exception as exc:  # noqa: BLE001 - a failed scenario is recorded, never success
        rec.fail(name, exc)


def api_scenarios(base: str, ids: Mapping[str, Any], repetitions: int) -> list[tuple[str, Callable[[int], Any]]]:
    imported: Sequence[str] = ids["imported"]
    fresh: Sequence[str] = ids["fresh"]
    if len(fresh) < (repetitions + 1) * (DRAIN_OPS + 1):
        raise RuntimeError("the library has too few unedited Works for %d repetitions" % repetitions)
    quote = urllib.parse.quote
    work_a = quote(ids["work_a"])
    detail = _json("GET", f"{base}/api/works/{work_a}")
    pdf = base + str(detail.get("file_path") or "")
    device = str(uuid.uuid4())

    def op(operation: str, work: str, payload: dict[str, Any]) -> dict[str, Any]:
        return {"op_id": str(uuid.uuid4()), "device_id": device, "operation": operation, "entity_type": "work",
                "entity_id": work, "payload": payload, "base_revision": 0, "depends_on": [],
                "occurred_at": "2026-12-01T10:00:00Z", "created_at": "2026-12-01T10:00:00Z"}

    def sync(body: dict[str, Any]) -> None:
        answer = _json("POST", f"{base}/api/sync/operations", body)
        if not isinstance(answer, dict) or answer.get("code") != "ACKNOWLEDGED":
            raise RuntimeError("sync operation not acknowledged: %s" % (answer or {}).get("code"))

    def note(i: int) -> None:
        sync(op("SET_WORK_RESEARCH_NOTE", fresh[i], {"text": "Autosaved note %d" % i}))

    def drain(i: int) -> None:
        for k in range(DRAIN_OPS):
            work = fresh[-1 - i * DRAIN_OPS - k]
            sync(op("SET_WORK_METADATA_FIELD", work, {"field": "publisher", "value": "Offline Press %d.%d" % (i, k)}))

    word = ids["search_word"]
    folder = quote(ids["folders"][1])
    project = quote(ids["projects"][0])
    return [
        ("api:works_catalog", lambda i: _request("GET", f"{base}/api/works")),
        ("api:works_browse", lambda i: _request("GET", f"{base}/api/works?projection=browse")),
        ("api:recent", lambda i: _request("GET", f"{base}/api/recent")),
        ("api:folders_tree", lambda i: _request("GET", f"{base}/api/folders")),
        ("api:folder_detail", lambda i: _request("GET", f"{base}/api/folders/{folder}")),
        ("api:tags", lambda i: _request("GET", f"{base}/api/tags")),
        ("api:search_keyword", lambda i: _request("GET", f"{base}/api/search?q={quote(word)}")),
        ("api:search_author", lambda i: _request("GET", f"{base}/api/search?author=Brandt")),
        ("api:search_any", lambda i: _request("GET", f"{base}/api/search?q={quote(word)}&any=1")),
        ("api:work_detail", lambda i: _request("GET", f"{base}/api/works/{quote(imported[i * 37 % len(imported)])}")),
        ("api:research_graph", lambda i: _request("GET", f"{base}/api/research-graph")),
        ("api:projects", lambda i: _request("GET", f"{base}/api/projects")),
        ("api:project_detail", lambda i: _request("GET", f"{base}/api/projects/{project}")),
        ("pdf:content", lambda i: _request("GET", pdf)),
        ("pdf:range", lambda i: _request("GET", pdf, headers={"Range": "bytes=0-1023"})),
        ("pdf:page_labels", lambda i: _request("GET", f"{base}/api/works/{work_a}/page-labels")),
        ("pdf:annotations", lambda i: _request("GET", f"{base}/api/works/{work_a}/annotations-snapshot")),
        ("notes:autosave", note),
        ("offline:drain_%d_ops" % DRAIN_OPS, drain),
    ]


def settle(base: str, timeout: float = 600.0) -> float:
    """Wait until the job queue holds nothing queued or running; the seconds it took.

    A failed job means the library is not what the scenarios expect, so it fails the measurement.
    """
    began = time.perf_counter()
    while True:
        queue = (_json("GET", f"{base}/api/diagnostics/jobs") or {}).get("queue") or []
        failed = sorted(str(row.get("kind")) for row in queue if row.get("state") == "failed" and row.get("count"))
        if failed:
            raise RuntimeError("background jobs failed: " + ", ".join(failed))
        if not any(row.get("state") in ("queued", "running") and row.get("count") for row in queue):
            return time.perf_counter() - began
        if time.perf_counter() - began > timeout:
            raise RuntimeError("the job queue did not drain in %d s" % timeout)
        time.sleep(0.25)


def backup_cycle(rec: Recorder, base: str, repetitions: int) -> None:
    """Back up, download, stage and restore the whole library; each step timed."""
    try:
        for _ in range(repetitions):
            began = time.perf_counter()
            lines = _request("POST", f"{base}/api/backups/progress", data=b"{}",
                             headers={"Content-Type": "application/json"})[1].decode("utf-8").splitlines()
            rec.add("jobs:backup:ms", (time.perf_counter() - began) * 1000)
            token = next((json.loads(line).get("token") for line in reversed(lines) if '"token"' in line), None)
            if not token:
                raise RuntimeError("the backup gave no token")
            began = time.perf_counter()
            archive = _request("GET", f"{base}/api/backups/download?token={urllib.parse.quote(token)}")[1]
            rec.add("jobs:backup_download:ms", (time.perf_counter() - began) * 1000)
            rec.add("jobs:backup_size:kb", len(archive) / 1024)
            began = time.perf_counter()
            staged = json.loads(_request("POST", f"{base}/api/backups/stage", data=archive,
                                         headers={"Content-Type": "application/octet-stream"})[1])
            rec.add("jobs:restore_stage:ms", (time.perf_counter() - began) * 1000)
            began = time.perf_counter()
            _json("POST", f"{base}/api/backups/restore", {"token": staged["token"], "confirm": "RESTORE"})
            rec.add("jobs:restore:ms", (time.perf_counter() - began) * 1000)
            b5._LIBRARY_EPOCH = None
            rec.add("jobs:restore_backlog:ms", settle(base) * 1000)
    except Exception as exc:  # noqa: BLE001
        rec.fail("jobs:backup", exc, drop=("jobs:backup", "jobs:restore"))


#: Above every tier's generated DOI numbers, so a trial never duplicates a seeded Work.
IMPORT_FIRST = 100_000


def import_trials(rec: Recorder, base: str, trials: int = JOB_REPETITIONS) -> None:
    """Import one fixed 500-entry batch per trial, each timed until its jobs settle.

    Runs last: each trial adds 500 Works, the same in every run of the tier.
    """
    try:
        for trial in range(trials):
            began = time.perf_counter()
            created = library.post(base, "/api/works/import", {
                "format": "bibtex", "text": library.bibtex(IMPORT_FIRST + trial * library.IMPORT_CHUNK, library.IMPORT_CHUNK),
                "entries": list(range(1, library.IMPORT_CHUNK + 1))})
            if len(created.get("created") or []) != library.IMPORT_CHUNK:
                raise RuntimeError("the import created %d of %d Works" % (len(created.get("created") or []),
                                                                        library.IMPORT_CHUNK))
            settle(base)
            rec.add("jobs:import_500:ms", (time.perf_counter() - began) * 1000)
    except Exception as exc:  # noqa: BLE001
        rec.fail("jobs:import", exc, drop=("jobs:import_500",))


def browser_part(rec: Recorder, base: str, ids: Mapping[str, Any]) -> None:
    """The B5 browser scenarios and the page's JavaScript heap before and after them."""
    try:
        from tests.e2e.install_browser import apply_playwright_browser_env, ensure_chromium_installed

        apply_playwright_browser_env()
        ensure_chromium_installed()
        from playwright.sync_api import sync_playwright

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            rec.context["chromium"] = browser.version
            context = browser.new_context(viewport=b5.VIEWPORT)
            context.add_init_script(b5.INIT_SCRIPT)
            page = context.new_page()
            cdp = context.new_cdp_session(page)
            cdp.send("Performance.enable")
            tap = b5.RequestTap(page)
            b5.open_app(page, base)

            def heap() -> float:
                metrics = {m["name"]: m["value"] for m in cdp.send("Performance.getMetrics")["metrics"]}
                return float(metrics.get("JSHeapUsedSize", 0.0)) / (1024 * 1024)

            before = heap()
            measured = b5.measure(page, base, dict(ids), tap)
            failures = measured.get("failures") or {}
            for name, reason in failures.items():
                rec.fail(f"browser:{name}", RuntimeError(reason))
            if failures:
                rec.fail("browser:js_heap_growth", RuntimeError("needs every browser scenario"))
            else:
                cdp.send("HeapProfiler.collectGarbage")
                # A heap that shrank after the collection grew by nothing.
                rec.add("browser:js_heap_growth:mb", max(0.0, heap() - before))
            for name, found in (measured.get("scenarios") or {}).items():
                for value in found.get("samplesMs") or []:
                    rec.add(f"browser:{name}:ms", value)
            browser.close()
    except Exception as exc:  # noqa: BLE001
        rec.fail("browser", exc)


def verify_cluster(nonce: str) -> None:
    """Read-only proof that the maintenance connection is this run's disposable cluster."""
    import psycopg
    from psycopg.rows import dict_row

    from scripts.pg_stat_profile import verify_disposable_cluster
    from tests.pg.harness import get_harness

    connect: Any = psycopg.connect
    with connect(get_harness()._admin_conninfo, autocommit=True, row_factory=dict_row,
                 options="-c pg_stat_statements.track=none") as maintenance:
        verify_disposable_cluster(maintenance, nonce)


def run_tier(tier: str, *, repetitions: int, browser: bool, nonce: str) -> dict[str, Any]:
    from tests.e2e.harness import AppServer
    from tests.pg.harness import get_harness

    rec = Recorder(tier)
    # Provisioning writes roles and databases: an unproven cluster MUST be refused first.
    try:
        verify_cluster(nonce)
    except Exception as exc:  # noqa: BLE001
        rec.fail("preflight", exc)
        return {"tier": tier, "fixture": library.shape(tier).to_json(), "samples": rec.samples,
                "failures": rec.failures, "context": rec.context}
    server = AppServer()
    b5._LIBRARY_EPOCH = None
    stats = None
    try:
        began = time.perf_counter()
        server.start()
        rec.context["first_start_seconds"] = round(time.perf_counter() - began, 2)
        if server.library is None:
            raise RuntimeError("the server started without a library")
        stats = Statements(get_harness().admin_conninfo(server.library.database), nonce)
        rec.context["postgres"] = stats.server_version
        ids = library.seed(server.origin, tier)
        for name, values in ids.pop("seed_seconds").items():
            rec.context.setdefault("seed_seconds", {})[name] = [round(v, 2) for v in values]
        rec.add("jobs:seed_backlog:ms", settle(server.origin) * 1000)
        stats.analyze()
        for _ in range(STARTUPS):
            server._release_process()
            b5._LIBRARY_EPOCH = None
            began = time.perf_counter()
            server.start()
            rec.add("startup:ready:ms", (time.perf_counter() - began) * 1000)
        for _ in range(5):
            rec.add("calibration:cpu:ms", cpu_ms())
            rec.add("calibration:sql:ms", stats.timed_sql())
        if server.proc is None:
            raise RuntimeError("the server process is gone")
        pid = server.proc.pid
        rec.add("memory:server_rss_start:mb", rss_mb(pid).get("VmRSS", 0.0))
        _request("POST", f"{server.origin}/api/diagnostics/performance/reset", data=b"{}",
                 headers={"Content-Type": "application/json"})
        for name, action in api_scenarios(server.origin, ids, repetitions):
            scenario(rec, stats, name, action, repetitions=repetitions)
        memory = rss_mb(pid)
        rec.add("memory:server_rss_after_api:mb", memory.get("VmRSS", 0.0))
        before = memory.get("VmRSS", 0.0)
        for i in range(GROWTH_REQUESTS):
            _request("GET", f"{server.origin}/api/works/{urllib.parse.quote(ids['imported'][i % len(ids['imported'])])}")
            _request("GET", f"{server.origin}/api/search?q={urllib.parse.quote(library.word(i))}")
        rec.add("memory:server_rss_growth:mb", max(0.0, rss_mb(pid).get("VmRSS", 0.0) - before))
        rec.context["server_routes"] = _route_summary(_json("GET", f"{server.origin}/api/diagnostics/performance"))
        if browser:
            browser_part(rec, server.origin, ids)
        backup_cycle(rec, server.origin, JOB_REPETITIONS)
        import_trials(rec, server.origin)
        rec.add("memory:server_rss_peak:mb", rss_mb(pid).get("VmHWM", 0.0))
    except Exception as exc:  # noqa: BLE001
        rec.fail("tier", exc)
    finally:
        if stats is not None:
            stats.close()
        try:
            server.stop()
        except Exception as exc:  # noqa: BLE001
            rec.fail("stop", exc)
    return {"tier": tier, "fixture": library.shape(tier).to_json(), "samples": rec.samples,
            "failures": rec.failures, "context": rec.context}


def _route_summary(perf: Any) -> list[dict[str, Any]]:
    """Each route's server time and database transactions, slowest first; no paths with ids."""
    rows = [route for route in (perf or {}).get("routes") or [] if isinstance(route, dict)]
    rows.sort(key=lambda route: -float(route.get("avg_ms") or 0))
    keep = ("method", "route", "count", "p50_ms", "p95_ms", "avg_db_ms", "db_calls_avg")
    return [{key: route.get(key) for key in keep} for route in rows[:12]]


# --- results -----------------------------------------------------------------

def result(tiers: Sequence[dict[str, Any]], *, repetitions: int, browser: bool,
           cwd: Path = ROOT) -> dict[str, Any]:
    metrics = {}
    for tier in tiers:
        for name, values in tier["samples"].items():
            stat = perf_signal.Stat.of(values)
            if stat is not None:
                metrics[name] = {**stat.to_json(), "samples": values}
    failures = [failure for tier in tiers for failure in tier["failures"]]
    return {
        "schema": SCHEMA,
        "created": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "identity": identity(cwd),
        "protocol": PROTOCOL,
        "configuration": {"repetitions": repetitions, "warmup": 1, "browser": browser,
                          "cache": "warm server process after restart; first call of each scenario dropped",
                          "startups": STARTUPS, "job_repetitions": JOB_REPETITIONS},
        "fixtures": {tier["tier"]: tier["fixture"] for tier in tiers},
        "complete": not failures,
        "failures": failures,
        "metrics": metrics,
        "context": {tier["tier"]: tier["context"] for tier in tiers},
    }


# --- A/B ---------------------------------------------------------------------

def ab(baseline_tree: Path, candidate_tree: Path, *, tier: str, rounds: int, repetitions: int,
       output: Path, browser: bool = False) -> int:
    """Alternate baseline and candidate on this machine; compare every metric with the A/B rule.

    Both sides run in this interpreter's environment, so their dependency pins must match.
    """
    before, after = pins(baseline_tree), pins(candidate_tree)
    if before != after:
        changed = sorted(name for name in DEPENDENCY_FILES if before.get(name) != after.get(name))
        text = ("## Same-runner A/B\n\nRefused: the commits pin different dependencies ("
                + ", ".join(changed) + "). Both sides would run with the candidate's environment.\n")
        (output / "ab.md").write_text(text, encoding="utf-8")
        print(text, file=sys.stderr)
        return 2
    if tier not in library.TIERS:
        raise ValueError(f"unknown tier {tier!r}")
    sides: dict[str, dict[str, list[float]]] = {"baseline": {}, "candidate": {}}
    workloads: dict[str, set[str]] = {"baseline": set(), "candidate": set()}
    failures = []
    for index in range(rounds):
        for side, tree in (("baseline", baseline_tree), ("candidate", candidate_tree)):
            out = output / f"{side}-{index}.json"
            env = {**os.environ, "PRKS_BENCH_SHA": _git("rev-parse", "HEAD", cwd=tree), AB_ROUND: "1"}
            command = [sys.executable, "-m", "scripts.perf.run", "run", "--tiers", tier,
                       "--repetitions", str(repetitions), "--output", str(out)]
            done = subprocess.run(  # NOSONAR pythonsecurity:S8705 -- argv list, no shell; tier is a known tier name
                [*command, "--browser"] if browser else command, cwd=tree, env=env, check=False)
            if done.returncode != 0 or not out.exists():
                failures.append(f"{side} round {index} failed")
                continue
            data = json.loads(out.read_text(encoding="utf-8"))
            failures += data["failures"]
            try:
                workloads[side].add(workload_of(data, tier))
            except (KeyError, TypeError):
                workloads[side].add("unknown")
            for name, stat in data["metrics"].items():
                sides[side].setdefault(name, []).append(stat["median"])
    measured = workloads["baseline"] | workloads["candidate"]
    if len(measured) > 1 or "unknown" in measured:
        text = ("## Same-runner A/B\n\nRefused: the sides measured different workloads (protocol, fixture or "
                "configuration): baseline " + ", ".join(sorted(workloads["baseline"])) + ", candidate "
                + ", ".join(sorted(workloads["candidate"])) + ".\n")
        (output / "ab.md").write_text(text, encoding="utf-8")
        print(text, file=sys.stderr)
        return 2
    rows = ["## Same-runner A/B", "", f"{rounds} alternating rounds of tier {tier}.", "",
            "| Metric | Baseline | Candidate | Verdict |", "|---|---:|---:|---|"]
    regressed = 0
    for name in sorted(sides["baseline"]):
        if not judged(name):
            continue
        verdict = perf_signal.same_runner_ab(sides["baseline"][name], sides["candidate"].get(name, []))
        regressed += verdict.status == perf_signal.REGRESSED
        base = perf_signal.Stat.of(sides["baseline"][name])
        cand = perf_signal.Stat.of(sides["candidate"].get(name, []))
        rows.append(f"| {name} | {base.median if base else '-':g} | {cand.median if cand else '-'} | "
                    f"{verdict.status}{f' x{verdict.ratio:.2f}' if verdict.ratio else ''} |")
    for failure in failures[:10]:
        rows.append(f"- failed: {failure}")
    text = "\n".join(rows) + "\n"
    (output / "ab.md").write_text(text, encoding="utf-8")
    (output / "ab.json").write_text(json.dumps({"rounds": rounds, "tier": tier, "samples": sides,
                                                "failures": failures}, indent=1, sort_keys=True), encoding="utf-8")
    print(text)
    return 1 if failures else 0


# --- CLI ---------------------------------------------------------------------

def _tiers(value: str) -> list[str]:
    tiers = [part.strip() for part in value.split(",") if part.strip()]
    unknown = [tier for tier in tiers if tier not in library.TIERS]
    if not tiers or unknown:
        raise argparse.ArgumentTypeError("tiers are " + ", ".join(library.TIERS))
    return tiers


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    run = sub.add_parser("run", help="measure tiers on a disposable server")
    run.add_argument("--tiers", type=_tiers, default=["small"])
    run.add_argument("--repetitions", type=int, default=DEFAULT_REPETITIONS)
    run.add_argument("--browser", action="store_true")
    run.add_argument("--output", type=Path, required=True)
    run.add_argument("--summary", type=Path)
    cmp = sub.add_parser("compare", help="judge a result against the accepted baselines")
    cmp.add_argument("result", type=Path)
    cmp.add_argument("--summary", type=Path)
    acc = sub.add_parser("accept", help="write a result's tiers as the accepted baselines")
    acc.add_argument("results", type=Path, nargs="+", help="complete results of one configuration, oldest first")
    acc.add_argument("--note", default="")
    abp = sub.add_parser("ab", help="same-runner A/B of two checked-out trees")
    abp.add_argument("--baseline-tree", type=Path, required=True)
    abp.add_argument("--candidate-tree", type=Path, required=True)
    abp.add_argument("--tier", choices=list(library.TIERS), default="small")
    abp.add_argument("--rounds", type=int, default=3)
    abp.add_argument("--repetitions", type=int, default=5)
    abp.add_argument("--browser", action="store_true")
    abp.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)

    if args.command == "run":
        nonce = _nonce()
        tiers = [run_tier(tier, repetitions=args.repetitions, browser=args.browser, nonce=nonce)
                 for tier in args.tiers]
        data = result(tiers, repetitions=args.repetitions, browser=args.browser)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        text = json.dumps(data, indent=1, sort_keys=True) + "\n"
        args.output.write_text(text, encoding="utf-8")  # NOSONAR pythonsecurity:S8707 -- operator's file
        emit_records(data)
        if args.summary:
            text = summary(data, *_verdicts(data))
            args.summary.write_text(text, encoding="utf-8")  # NOSONAR pythonsecurity:S8707 -- operator's file
        return 0 if data["complete"] else 1
    if args.command == "compare":
        data = json.loads(args.result.read_text(encoding="utf-8"))  # NOSONAR pythonsecurity:S8707 -- operator's file
        text = summary(data, *_verdicts(data))
        if args.summary:
            args.summary.write_text(text, encoding="utf-8")  # NOSONAR pythonsecurity:S8707 -- operator's file
        print(text)
        return 0
    if args.command == "accept":
        runs = [json.loads(path.read_text(encoding="utf-8")) for path in args.results]
        if not all(run.get("complete") for run in runs):
            print("refusing an incomplete result as a baseline", file=sys.stderr)
            return 2
        if any(protocol_of(run) != PROTOCOL for run in runs):
            print(f"refusing results measured with another protocol than {PROTOCOL}", file=sys.stderr)
            return 2
        if any(run["configuration"] != runs[-1]["configuration"] for run in runs):
            print("refusing results of different configurations", file=sys.stderr)
            return 2
        tiers = set(runs[-1]["fixtures"])
        if any(run["fixtures"].get(tier) not in (None, runs[-1]["fixtures"][tier]) for run in runs for tier in tiers):
            print("refusing results whose tiers have different fixture shapes", file=sys.stderr)
            return 2
        BASELINES.mkdir(parents=True, exist_ok=True)
        for tier in runs[-1]["fixtures"]:
            if any(tier not in run["fixtures"] for run in runs):
                print(f"skipping {tier}: not in every result", file=sys.stderr)
                continue
            baseline_path(tier).write_text(json.dumps(baseline_from(runs, tier, args.note), indent=1,
                                                      sort_keys=True) + "\n", encoding="utf-8")
            print("wrote", baseline_path(tier))
        return 0
    _nonce()
    args.output.mkdir(parents=True, exist_ok=True)
    return ab(args.baseline_tree.resolve(), args.candidate_tree.resolve(), tier=args.tier, rounds=args.rounds,
              repetitions=args.repetitions, output=args.output.resolve(), browser=args.browser)


def _verdicts(data: Mapping[str, Any]) -> tuple[dict[str, perf_signal.Assessment], list[str]]:
    """This run's tiers against their baselines, and the tiers whose baseline measured another workload.

    A tier without a baseline is compared too, so its metrics get no-baseline; the weekly report judges the tiers a
    run lacks.
    """
    measured = {tier: workload_of(data, tier) for tier in data["fixtures"]}
    workloads = load_workloads()
    other = sorted(tier for tier in measured if tier in workloads and tier not in comparable_tiers(measured, workloads))
    tiers = tuple(f"{tier}:" for tier in measured if tier not in other)
    return (compare({name: stat for name, stat in stats_of(data).items() if name.startswith(tiers)},
                    {name: stat for name, stat in load_baselines().items() if name.startswith(tiers)}), other)

if __name__ == "__main__":
    raise SystemExit(main())
