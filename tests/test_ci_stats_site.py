import gzip
import json
import tempfile
import unittest
from datetime import date
from pathlib import Path

from scripts.ci import ci_stats_site as site


def _run(workflow, sha, created, updated, **extra):
    return {"workflow": workflow, "event": "pull_request", "sha": sha, "attempt": 1, "status": "completed",
            "conclusion": "success", "class": "passed", "created": created, "updated": updated, **extra}


class PushWaitTests(unittest.TestCase):
    def test_a_push_waits_until_its_last_gate_ends(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-16T10:00:30Z", "2026-12-16T10:12:00Z"),
        ])
        self.assertEqual(found["days"]["2026-12-16"], {"pushes": 1, "p50": 12.0, "p90": 12.0})
        self.assertEqual(found["last_gate"], [["e2e-gate.yml", 1]])

    def test_the_recent_median_is_over_pushes_not_daily_medians(self):
        runs = [_run("test-gate.yml", sha, f"2026-12-{day}T10:00:00Z", f"2026-12-{day}T10:{minutes:02d}:00Z")
                for sha, day, minutes in (("a", 15, 1), ("b", 15, 1), ("c", 15, 50), ("d", 16, 50), ("e", 16, 50))]
        found = site.push_waits(runs, "2026-12-15")
        self.assertEqual(found["recent"], {"pushes": 5, "p50": 50.0})
        self.assertEqual(site.push_waits(runs, "2026-12-16")["recent"], {"pushes": 2, "p50": 50.0})

    def test_the_last_gate_is_the_most_frequent(self):
        runs = [_run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
                _run("e2e-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:01:00Z"),
                _run("test-gate.yml", "b", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
                _run("e2e-gate.yml", "c", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
                _run("test-gate.yml", "c", "2026-12-16T10:00:00Z", "2026-12-16T10:02:00Z")]
        self.assertEqual(site.push_waits(runs)["last_gate"], [["test-gate.yml", 2], ["e2e-gate.yml", 1]])

    def test_a_gate_that_timed_out_still_ended_the_wait(self):
        found = site.push_waits([_run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T11:00:00Z",
                                      conclusion="timed_out")])
        self.assertEqual(found["days"]["2026-12-16"]["p50"], 60.0)

    def test_a_reopened_pull_request_is_a_separate_push(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", "2026-12-10T10:00:00Z", "2026-12-10T10:05:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-10T10:00:10Z", "2026-12-10T10:07:00Z"),
            _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-16T10:00:10Z", "2026-12-16T10:09:00Z"),
        ])
        self.assertEqual(found["days"]["2026-12-10"], {"pushes": 1, "p50": 7.0, "p90": 7.0})
        self.assertEqual(found["days"]["2026-12-16"], {"pushes": 1, "p50": 9.0, "p90": 9.0})

    def test_a_push_next_to_an_unlisted_day_is_left_out(self):
        runs = [
            _run("test-gate.yml", "a", "2026-12-15T23:59:50Z", "2026-12-16T00:05:00Z"),
            _run("test-gate.yml", "b", "2026-12-15T10:00:00Z", "2026-12-15T10:05:00Z"),
        ]
        found = site.push_waits(runs, listed={"2026-12-15"})
        self.assertEqual(found["days"], {"2026-12-15": {"pushes": 1, "p50": 5.0, "p90": 5.0}})
        self.assertEqual(site.push_waits(runs, listed={"2026-12-15", "2026-12-16"})["days"]["2026-12-15"]["pushes"], 2)

    def test_a_push_just_after_an_unlisted_day_is_left_out(self):
        runs = [
            _run("test-gate.yml", "a", "2026-12-16T00:00:10Z", "2026-12-16T00:05:00Z"),
            _run("test-gate.yml", "b", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
        ]
        found = site.push_waits(runs, listed={"2026-12-16"})
        self.assertEqual(found["days"], {"2026-12-16": {"pushes": 1, "p50": 5.0, "p90": 5.0}})
        self.assertEqual(site.push_waits(runs, listed={"2026-12-15", "2026-12-16"})["days"]["2026-12-16"]["pushes"], 2)

    def test_two_triggers_close_together_are_left_out(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z"),
            _run("test-gate.yml", "a", "2026-12-16T10:00:05Z", "2026-12-16T10:06:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-16T10:00:10Z", "2026-12-16T10:09:00Z"),
        ])
        self.assertEqual(found["days"], {})

    def test_a_gate_run_without_a_start_leaves_its_sha_out(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", None, "2026-12-16T10:05:00Z"),
            _run("e2e-gate.yml", "a", "2026-12-16T10:00:10Z", "2026-12-16T10:09:00Z"),
        ])
        self.assertEqual(found["days"], {})

    def test_a_gate_without_a_known_class_is_left_out(self):
        for unknown in (None, "unread"):
            with self.subTest(unknown=unknown):
                found = site.push_waits([
                    _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:01:00Z",
                         conclusion="failure", **{"class": unknown}),
                    _run("e2e-gate.yml", "a", "2026-12-16T10:00:10Z", "2026-12-16T10:07:00Z"),
                ])
                self.assertEqual(found["days"], {})

    def test_reruns_cancellations_and_deferrals_are_left_out(self):
        found = site.push_waits([
            _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z", attempt=2),
            _run("test-gate.yml", "b", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z", conclusion="cancelled"),
            _run("test-gate.yml", "c", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z", **{"class": "deferred"}),
            _run("test-gate.yml", "d", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z", event="push"),
        ])
        self.assertEqual(found["days"], {})


class BuildTests(unittest.TestCase):
    def _store(self, data: Path, day: str, runs, workflows, capped: bool = False):
        folder = f"{day[:4]}/{day[5:7]}"
        (data / "runs" / folder).mkdir(parents=True, exist_ok=True)
        (data / "rollups" / folder).mkdir(parents=True, exist_ok=True)
        with gzip.open(data / "runs" / folder / f"{day}.jsonl.gz", "wt", encoding="utf-8") as handle:
            handle.writelines(json.dumps(run) + "\n" for run in runs)
        (data / "rollups" / folder / f"{day}.json").write_text(
            json.dumps({"complete": not capped, "gaps": {"capped": capped, "unread": 0, "unfinished": 0},
                        "workflows": workflows}), encoding="utf-8")

    def test_the_site_reads_only_the_window_and_writes_its_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, out = Path(tmp, "data"), Path(tmp, "site")
            gate = {"events": {"pull_request": 3, "workflow_dispatch": 2},
                    "classes": {"flaky": 1}, "minutes_by_class": {"passed": 30.4, "superseded": 5, "failed": 2}}
            self._store(data, "2026-12-16", [
                _run("test-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:05:00Z",
                     prs=[7], jobs=[{"started": "2026-12-16T10:01:00Z", "queue_s": 60}]),
            ], {"test-gate.yml": gate})
            # Outside the 7-day window: its pull request must not count.
            self._store(data, "2026-12-01", [
                _run("test-gate.yml", "z", "2026-12-01T10:00:00Z", "2026-12-01T10:05:00Z", prs=[99]),
            ], {"test-gate.yml": gate})
            # A capped day keeps its counts but gives no push waits.
            self._store(data, "2026-12-15", [
                _run("test-gate.yml", "y", "2026-12-15T10:00:00Z", "2026-12-15T10:05:00Z", prs=[8]),
            ], {"test-gate.yml": gate}, capped=True)
            self.assertEqual(site.main(["build", "--data", str(data), "--out", str(out), "--days", "7"]), 0)
            payload = json.loads((out / "data.json").read_text(encoding="utf-8"))
            self.assertTrue((out / "index.html").is_file() and (out / "app.js").is_file())
        self.assertEqual((payload["first"], payload["last"], payload["stored_days"]), ("2026-12-10", "2026-12-16", 2))
        self.assertEqual(sorted(payload["waits"]["days"]), ["2026-12-16"])
        self.assertEqual(payload["triggers"]["2026-12-16"], {"pull_request": 3, "workflow_dispatch": 2, "other": 0})
        self.assertEqual(payload["minutes"]["all"]["2026-12-16"], {"useful": 30, "waste": 5, "failures": 2})
        self.assertEqual(payload["reliability"]["2026-12-16"], {"flaky": 1, "infrastructure": 0})
        self.assertEqual(payload["queue"]["hours"][10], {"hour": 10, "jobs": 1, "p50": 60.0, "p90": 60.0})
        self.assertEqual(payload["pushes_per_pr"], {"prs": 2, "p50": 1, "p90": 1})

    def test_a_window_of_no_days_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp, self.assertRaises(SystemExit):
            site.main(["build", "--data", tmp, "--out", str(Path(tmp, "site")), "--days", "0"])

    def test_an_empty_branch_builds_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(site.main(["build", "--data", tmp, "--out", str(Path(tmp, "site"))]), 1)

    def test_every_change_marker_has_a_date_and_label(self):
        self.assertTrue(site.load_changes())


if __name__ == "__main__":
    unittest.main()
