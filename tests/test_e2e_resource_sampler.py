"""The manual E2E benchmark resource summary reads counters only."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from scripts.ci import e2e_resource_sampler as sampler


def _row(t, busy, idle, *, written=0, commits=0, rollbacks=0, conns=3):
    return {
        "t": t,
        "cpu": [busy, 0, 0, idle, 0, 0, 0, 0],
        "load1": 1.5,
        "mem_available": 8 << 30,
        "swap_used": 0,
        "disk_free": 50 << 30,
        "psi_cpu": {"some_total_us": int(t * 2e5)},
        "psi_memory": {"some_total_us": 0, "full_total_us": 0},
        "psi_io": {"some_total_us": 0},
        "read_sectors": 0,
        "write_sectors": written,
        "busy_ms": int(t * 100),
        "processes": 200,
        "browser_processes": 12,
        "browser_rss_bytes": 1 << 30,
        "prks_servers": 2,
        "pg": {
            "connections": conns,
            "active": 1,
            "idle_in_tx": 0,
            "lock_waiters": 0,
            "ungranted_locks": 0,
            "xact_commit": commits,
            "xact_rollback": rollbacks,
            "deadlocks": 0,
            "databases": 4,
            "max_connections": 100,
        },
    }


class ResourceSummaryTests(unittest.TestCase):
    def test_summary_derives_rates_from_counters(self):
        rows = [
            _row(0.0, 0, 0),
            _row(2.0, 150, 50, written=2048, commits=40, conns=9),
            _row(4.0, 250, 150, written=4096, commits=80, rollbacks=2),
        ]
        summary = sampler.summarize(rows, {"memory_bytes": 16 << 30, "cpus": 4})
        self.assertEqual(summary["seconds"], 4.0)
        self.assertEqual(summary["cpu_busy_mean_pct"], 62.5)
        self.assertEqual(summary["psi_cpu_some_pct"], 20.0)
        self.assertEqual(summary["disk_busy_pct"], 10.0)
        self.assertEqual(summary["disk_write_bytes"], 4096 * 512)
        self.assertEqual(summary["memory_used_peak_bytes"], 8 << 30)
        self.assertEqual(summary["pg_connections_max"], 9)
        self.assertEqual(summary["pg_commits_per_s"], 20.0)
        self.assertEqual(summary["pg_rollbacks"], 2)

    def test_a_server_forked_from_the_zygote_counts_as_a_server(self):
        zygote = "/usr/bin/python3\0-m\0tests.e2e.server_zygote\0"
        files = {
            "/proc/10/comm": "python3\n", "/proc/10/cmdline": zygote,
            "/proc/10/stat": "10 (python3) S 9 10 1", "/proc/9/cmdline": "python\0tests/e2e/run.py\0",
            "/proc/11/comm": "python3\n", "/proc/11/cmdline": zygote,
            "/proc/11/stat": "11 (python3) S 10 10 1",
            "/proc/12/comm": "python3\n", "/proc/12/cmdline": "python\0prks_app.py\0--testing\0",
        }
        with mock.patch.object(sampler, "_read", side_effect=lambda path: files.get(path, "")):
            self.assertEqual(
                [sampler._category(pid) for pid in ("10", "11", "12")],
                ["e2e_runner", "prks_server", "prks_server"],
            )

    def test_summary_needs_two_samples(self):
        with self.assertRaises(ValueError):
            sampler.summarize([_row(0.0, 0, 0)], {})

    def test_cli_writes_summary_beside_the_samples(self):
        with tempfile.TemporaryDirectory() as raw, mock.patch.dict(
            os.environ, {"RUNNER_TEMP": raw}
        ):
            directory = sampler.output_dir()
            directory.mkdir()
            lines = [json.dumps({"machine": {"cpus": 4, "memory_bytes": 16 << 30}})]
            lines += [json.dumps(_row(t, int(t * 50), int(t * 50))) for t in (0.0, 2.0)]
            (directory / sampler.SAMPLES_NAME).write_text(
                "\n".join(lines) + "\n", encoding="utf-8"
            )
            with mock.patch("sys.stdout"):
                self.assertEqual(sampler.main(["summarize"]), 0)
            summary = json.loads((directory / sampler.SUMMARY_NAME).read_text())
            self.assertEqual(summary["machine"]["cpus"], 4)


class _Cursor:
    def __init__(self, answers):
        self.answers = answers
        self.query = ""

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, query):
        self.query = query

    def fetchone(self):
        return (5, 1, 0, 0, 0, 3, 100)

    def fetchall(self):
        return self.answers.pop(0)


class PostgresProbeTests(unittest.TestCase):
    def test_counters_keep_dropped_databases(self):
        answers = [
            [(1, 10, 0, 0), (7, 50, 2, 0)],
            [(1, 12, 0, 0)],
            [(1, 13, 0, 0), (9, 4, 0, 1)],
        ]
        probe = sampler.PostgresProbe("postgresql://unused")
        probe.conn = mock.Mock(cursor=lambda: _Cursor(answers))
        commits = []
        for _ in range(3):
            row = probe.sample()
            assert row is not None
            commits.append((row["xact_commit"], row["xact_rollback"], row["deadlocks"]))
        self.assertEqual(commits, [(60, 2, 0), (62, 2, 0), (67, 2, 1)])


if __name__ == "__main__":
    unittest.main()
