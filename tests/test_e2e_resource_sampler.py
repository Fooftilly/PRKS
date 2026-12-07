"""The manual E2E benchmark resource summary reads counters only."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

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

    def test_summary_needs_two_samples(self):
        with self.assertRaises(ValueError):
            sampler.summarize([_row(0.0, 0, 0)], {})

    def test_cli_writes_markdown_and_json(self):
        with tempfile.TemporaryDirectory() as raw:
            samples = Path(raw) / "s.jsonl"
            lines = [json.dumps({"machine": {"cpus": 4, "memory_bytes": 16 << 30}})]
            lines += [json.dumps(_row(t, int(t * 50), int(t * 50))) for t in (0.0, 2.0)]
            samples.write_text("\n".join(lines) + "\n", encoding="utf-8")
            out = Path(raw) / "summary.json"
            self.assertEqual(
                sampler.main(["summarize", str(samples), "--json", str(out)]), 0
            )
            self.assertEqual(json.loads(out.read_text())["machine"]["cpus"], 4)


if __name__ == "__main__":
    unittest.main()
