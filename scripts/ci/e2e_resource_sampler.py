#!/usr/bin/env python3
"""Sample runner resources during a manual E2E benchmark shard.

``sample`` appends one JSON line per interval until it receives SIGTERM.
``summarize`` turns the samples into a Markdown table and a JSON summary.
Both use fixed files under ``$RUNNER_TEMP/prks-e2e-resources``.
Samples hold machine counters only: no test IDs, paths, URLs or queries.
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import signal
import sys
import tempfile
import time
from pathlib import Path

PG_SQL = """
select
  (select count(*) from pg_stat_activity where backend_type = 'client backend'),
  (select count(*) from pg_stat_activity
     where backend_type = 'client backend' and state = 'active'),
  (select count(*) from pg_stat_activity
     where backend_type = 'client backend' and state like 'idle in transaction%'),
  (select count(*) from pg_stat_activity where wait_event_type = 'Lock'),
  (select count(*) from pg_locks where not granted),
  (select count(*) from pg_database where not datistemplate),
  current_setting('max_connections')::int
"""
PG_FIELDS = (
    "connections",
    "active",
    "idle_in_tx",
    "lock_waiters",
    "ungranted_locks",
    "databases",
    "max_connections",
)
PG_DB_SQL = """
select datid, xact_commit, xact_rollback, deadlocks
from pg_stat_database where datid <> 0
"""
PG_COUNTERS = ("xact_commit", "xact_rollback", "deadlocks")
BROWSER_NAMES = ("chrome", "chromium", "headless_shell")
SAMPLES_NAME = "samples.jsonl"
SUMMARY_NAME = "summary.json"
PID_NAME = "sampler.pid"


def output_dir() -> Path:
    """Fixed sampler directory, so that no file path comes from the command line."""
    base = os.environ.get("RUNNER_TEMP") or tempfile.gettempdir()
    return Path(base) / "prks-e2e-resources"


def _read(path: str) -> str:
    try:
        return Path(path).read_text(encoding="utf-8")
    except OSError:
        return ""


def cpu_times() -> list[int]:
    for line in _read("/proc/stat").splitlines():
        if line.startswith("cpu "):
            return [int(v) for v in line.split()[1:]]
    return []


def meminfo() -> dict[str, int]:
    out = {}
    for line in _read("/proc/meminfo").splitlines():
        name, _, rest = line.partition(":")
        parts = rest.split()
        if parts:
            out[name] = int(parts[0]) * 1024
    return out


def pressure(kind: str) -> dict[str, float]:
    """``some``/``full`` avg10 percentages and cumulative stall microseconds."""
    out = {}
    for line in _read("/proc/pressure/%s" % kind).splitlines():
        fields = line.split()
        if not fields:
            continue
        values = dict(f.split("=", 1) for f in fields[1:] if "=" in f)
        out[fields[0] + "_avg10"] = float(values.get("avg10", 0))
        out[fields[0] + "_total_us"] = int(values.get("total", 0))
    return out


def disk_sectors() -> dict[str, int]:
    """Whole-disk read/write sectors and busy milliseconds."""
    read = written = busy = 0
    for line in _read("/proc/diskstats").splitlines():
        fields = line.split()
        if len(fields) < 14:
            continue
        name = fields[2]
        if name.startswith(("loop", "ram", "dm-", "sr")):
            continue
        if name[-1].isdigit() and not name.startswith("nvme"):
            continue
        if name.startswith("nvme") and "p" in name[4:]:
            continue
        read += int(fields[5])
        written += int(fields[9])
        busy += int(fields[12])
    return {"read_sectors": read, "write_sectors": written, "busy_ms": busy}


CATEGORIES = ("browser", "prks_server", "e2e_runner", "postgres", "other")
ZYGOTE_MODULE = "tests.e2e.server_zygote"


def _category(pid: str) -> str:
    comm = _read("/proc/%s/comm" % pid).strip().lower()
    if any(name in comm for name in BROWSER_NAMES):
        return "browser"
    if comm.startswith("postgres"):
        return "postgres"
    if comm.startswith("python"):
        cmdline = _read("/proc/%s/cmdline" % pid)
        if "prks_app.py" in cmdline:
            return "prks_server"
        if ZYGOTE_MODULE in cmdline:
            # A server forked from the zygote keeps the zygote's command line.
            stat = _read("/proc/%s/stat" % pid)
            ppid = stat.rsplit(")", 1)[-1].split()[1] if ")" in stat else ""
            return "prks_server" if ZYGOTE_MODULE in _read("/proc/%s/cmdline" % ppid) else "e2e_runner"
        if "tests/e2e/run.py" in cmdline:
            return "e2e_runner"
    return "other"


class ProcessTable:
    """Per-category process counts and CPU seconds.

    CPU is the largest utime+stime seen for each process, so a process that
    exits between two samples loses only its last interval.
    """

    def __init__(self):
        self.page = os.sysconf("SC_PAGE_SIZE")
        self.tick = os.sysconf("SC_CLK_TCK")
        self.seen: dict[tuple[str, str], list] = {}

    def sample(self) -> dict:
        counts = dict.fromkeys(CATEGORIES, 0)
        browser_rss = total = 0
        for entry in os.scandir("/proc"):
            if not entry.name.isdigit():
                continue
            stat = _read("/proc/%s/stat" % entry.name)
            fields = stat.rpartition(")")[2].split()
            if len(fields) < 20:
                continue
            total += 1
            key = (entry.name, fields[19])
            record = self.seen.get(key)
            if record is None:
                record = self.seen[key] = [_category(entry.name), 0]
            record[1] = max(record[1], int(fields[11]) + int(fields[12]))
            counts[record[0]] += 1
            if record[0] == "browser":
                statm = _read("/proc/%s/statm" % entry.name).split()
                if len(statm) > 1:
                    browser_rss += int(statm[1]) * self.page
        cpu = dict.fromkeys(CATEGORIES, 0)
        for category, ticks in self.seen.values():
            cpu[category] += ticks
        return {
            "processes": total,
            "browser_processes": counts["browser"],
            "browser_rss_bytes": browser_rss,
            "prks_servers": counts["prks_server"],
            "cpu_seconds_by": {k: round(v / self.tick, 2) for k, v in cpu.items()},
        }


class PostgresProbe:
    """Cluster gauges and transaction counters.

    Counters are summed over the last value seen for each database, because
    disposable test databases drop their pg_stat_database row.
    """

    def __init__(self, url: str | None):
        self.url = url
        self.conn = None
        self.error = None
        self.counters: dict[int, tuple[int, ...]] = {}

    def sample(self) -> dict[str, int] | None:
        if not self.url or self.error:
            return None
        try:
            if self.conn is None:
                import psycopg

                self.conn = psycopg.connect(self.url, autocommit=True, connect_timeout=5)
            with self.conn.cursor() as cur:
                cur.execute(PG_SQL)
                row = cur.fetchone()
                cur.execute(PG_DB_SQL)
                databases = cur.fetchall()
        except Exception as exc:  # noqa: BLE001 - a probe failure must not stop sampling
            self.error = type(exc).__name__
            return None
        if row is None:
            return None
        for datid, *values in databases:
            self.counters[int(datid)] = tuple(int(v) for v in values)
        out: dict[str, int] = dict(zip(PG_FIELDS, (int(v) for v in row)))
        for index, name in enumerate(PG_COUNTERS):
            out[name] = sum(values[index] for values in self.counters.values())
        return out


def machine() -> dict:
    mem = meminfo()
    disk = shutil.disk_usage(os.environ.get("GITHUB_WORKSPACE") or ".")
    model = ""
    for line in _read("/proc/cpuinfo").splitlines():
        if line.startswith("model name"):
            model = line.split(":", 1)[1].strip()
            break
    return {
        "cpus": os.cpu_count(),
        "cpu_model": model,
        "memory_bytes": mem.get("MemTotal", 0),
        "swap_bytes": mem.get("SwapTotal", 0),
        "disk_total_bytes": disk.total,
        "disk_free_bytes": disk.free,
        "kernel": platform.release(),
    }


def sample_loop(interval: float, pg_every: int) -> int:
    stop = False

    def _stop(_signum, _frame):
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    probe = PostgresProbe(os.environ.get("PRKS_TEST_DATABASE_URL"))
    table = ProcessTable()
    workspace = os.environ.get("GITHUB_WORKSPACE") or "."
    directory = output_dir()
    directory.mkdir(parents=True, exist_ok=True)
    (directory / PID_NAME).write_text("%d\n" % os.getpid(), encoding="utf-8")
    with (directory / SAMPLES_NAME).open("w", encoding="utf-8") as handle:
        handle.write(json.dumps({"machine": machine()}) + "\n")
        tick = 0
        while not stop:
            mem = meminfo()
            row = {
                "t": round(time.monotonic(), 3),
                "cpu": cpu_times(),
                "load1": float(_read("/proc/loadavg").split()[0] or 0),
                "mem_available": mem.get("MemAvailable", 0),
                "swap_used": mem.get("SwapTotal", 0) - mem.get("SwapFree", 0),
                "disk_free": shutil.disk_usage(workspace).free,
                "psi_cpu": pressure("cpu"),
                "psi_memory": pressure("memory"),
                "psi_io": pressure("io"),
                **disk_sectors(),
                **table.sample(),
            }
            if tick % pg_every == 0:
                pg = probe.sample()
                if pg is not None:
                    row["pg"] = pg
            if probe.error:
                row["pg_error"] = probe.error
            handle.write(json.dumps(row, separators=(",", ":")) + "\n")
            handle.flush()
            tick += 1
            deadline = time.monotonic() + interval
            while not stop and time.monotonic() < deadline:
                time.sleep(0.1)
    return 0


def _pct(values: list[float], q: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(round(q * (len(ordered) - 1))))]


def summarize(samples: list[dict], header: dict) -> dict:
    rows = [r for r in samples if "cpu" in r]
    if len(rows) < 2:
        raise ValueError("fewer than two resource samples")
    busy, iowait, steal = [], [], []
    for prev, cur in zip(rows, rows[1:]):
        delta = [b - a for a, b in zip(prev["cpu"], cur["cpu"])]
        total = sum(delta) or 1
        idle = delta[3] + (delta[4] if len(delta) > 4 else 0)
        busy.append(100.0 * (total - idle) / total)
        iowait.append(100.0 * (delta[4] if len(delta) > 4 else 0) / total)
        steal.append(100.0 * (delta[7] if len(delta) > 7 else 0) / total)
    span = rows[-1]["t"] - rows[0]["t"] or 1.0

    def stall_pct(kind: str, key: str) -> float:
        first = rows[0].get(kind, {}).get(key, 0)
        last = rows[-1].get(kind, {}).get(key, 0)
        return 100.0 * (last - first) / (span * 1e6)

    pg = [r["pg"] for r in rows if "pg" in r]
    memory = header.get("memory_bytes") or 0
    sector = 512
    write_rates = [
        (b["write_sectors"] - a["write_sectors"]) * sector / max(b["t"] - a["t"], 1e-6)
        for a, b in zip(rows, rows[1:])
    ]
    summary = {
        "machine": header,
        "seconds": round(span, 1),
        "samples": len(rows),
        "cpu_busy_mean_pct": round(sum(busy) / len(busy), 1),
        "cpu_busy_p95_pct": round(_pct(busy, 0.95), 1),
        "cpu_iowait_mean_pct": round(sum(iowait) / len(iowait), 1),
        "cpu_steal_mean_pct": round(sum(steal) / len(steal), 1),
        "load1_max": max(r["load1"] for r in rows),
        "psi_cpu_some_pct": round(stall_pct("psi_cpu", "some_total_us"), 1),
        "psi_cpu_some_avg10_max": max(r.get("psi_cpu", {}).get("some_avg10", 0) for r in rows),
        "psi_memory_some_pct": round(stall_pct("psi_memory", "some_total_us"), 2),
        "psi_memory_full_pct": round(stall_pct("psi_memory", "full_total_us"), 2),
        "psi_io_some_pct": round(stall_pct("psi_io", "some_total_us"), 1),
        "memory_used_peak_bytes": memory - min(r["mem_available"] for r in rows),
        "memory_available_min_bytes": min(r["mem_available"] for r in rows),
        "swap_used_max_bytes": max(r["swap_used"] for r in rows),
        "disk_read_bytes": (rows[-1]["read_sectors"] - rows[0]["read_sectors"]) * sector,
        "disk_write_bytes": (rows[-1]["write_sectors"] - rows[0]["write_sectors"]) * sector,
        "disk_write_peak_bytes_per_s": round(max(write_rates)),
        "disk_busy_pct": round(
            100.0 * (rows[-1]["busy_ms"] - rows[0]["busy_ms"]) / (span * 1000.0), 1
        ),
        "disk_free_min_bytes": min(r["disk_free"] for r in rows),
        "browser_processes_max": max(r["browser_processes"] for r in rows),
        "browser_rss_max_bytes": max(r["browser_rss_bytes"] for r in rows),
        "prks_servers_max": max(r["prks_servers"] for r in rows),
    }
    first_cpu = rows[0].get("cpu_seconds_by") or {}
    for category, seconds in (rows[-1].get("cpu_seconds_by") or {}).items():
        summary["cpu_seconds_%s" % category] = round(seconds - first_cpu.get(category, 0), 1)
    if pg:
        summary.update(
            {
                "pg_connections_max": max(p["connections"] for p in pg),
                "pg_max_connections": pg[-1]["max_connections"],
                "pg_active_max": max(p["active"] for p in pg),
                "pg_idle_in_tx_max": max(p["idle_in_tx"] for p in pg),
                "pg_lock_waiters_max": max(p["lock_waiters"] for p in pg),
                "pg_ungranted_locks_max": max(p["ungranted_locks"] for p in pg),
                "pg_commits_per_s": round(
                    (pg[-1]["xact_commit"] - pg[0]["xact_commit"]) / span, 1
                ),
                "pg_rollbacks": pg[-1]["xact_rollback"] - pg[0]["xact_rollback"],
                "pg_deadlocks": pg[-1]["deadlocks"] - pg[0]["deadlocks"],
                "pg_databases_max": max(p["databases"] for p in pg),
            }
        )
    errors = sorted({r["pg_error"] for r in rows if "pg_error" in r})
    if errors:
        summary["pg_probe_error"] = ",".join(errors)
    return summary


def _mib(value: float) -> str:
    return "%.0f MiB" % (value / 1048576)


def markdown(summary: dict, label: str) -> str:
    m = summary["machine"]
    lines = [
        "### Runner resources (%s)" % label,
        "",
        "%s CPUs (%s), %s RAM, %s swap, %s disk free at start, kernel %s."
        % (
            m.get("cpus"),
            m.get("cpu_model") or "unknown",
            _mib(m.get("memory_bytes", 0)),
            _mib(m.get("swap_bytes", 0)),
            _mib(m.get("disk_free_bytes", 0)),
            m.get("kernel"),
        ),
        "",
        "| Metric | Value |",
        "| --- | ---: |",
    ]
    for key, value in summary.items():
        if key == "machine":
            continue
        text = _mib(value) if key.endswith("_bytes") else str(value)
        if key.endswith("_bytes_per_s"):
            text = _mib(value) + "/s"
        lines.append("| `%s` | %s |" % (key, text))
    return "\n".join(lines) + "\n"


def load(directory: Path) -> tuple[dict, list[dict]]:
    header, samples = {}, []
    for line in (directory / SAMPLES_NAME).read_text(encoding="utf-8").splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if "machine" in row:
            header = row["machine"]
        else:
            samples.append(row)
    return header, samples


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    run = sub.add_parser("sample")
    run.add_argument("--interval", type=float, default=2.0)
    run.add_argument("--pg-every", type=int, default=2)
    report = sub.add_parser("summarize")
    report.add_argument("--label", default="E2E shard")
    args = parser.parse_args(argv)
    if args.command == "sample":
        return sample_loop(args.interval, max(1, args.pg_every))
    directory = output_dir()
    header, samples = load(directory)
    summary = summarize(samples, header)
    (directory / SUMMARY_NAME).write_text(
        json.dumps(summary, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    sys.stdout.write(markdown(summary, args.label))
    return 0


if __name__ == "__main__":
    sys.exit(main())
