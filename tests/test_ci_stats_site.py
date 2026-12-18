import gzip
import itertools
import json
import tempfile
import unittest
from datetime import date
from pathlib import Path

from scripts.ci import ci_stats, ci_stats_site as site

_IDS = itertools.count(1)


def _run(workflow, sha, created, updated, **extra):
    return {"id": next(_IDS), "workflow": workflow, "event": "pull_request", "sha": sha, "attempt": 1,
            "status": "completed",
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
        self.assertEqual(payload["minutes"]["all"]["2026-12-16"],
                         {"useful": 30, "waste": 5, "failures": 2, "unclassified": 0, "unmeasured": 0})
        self.assertEqual(payload["reliability"]["2026-12-16"], {"flaky": 1, "infrastructure": 0})
        self.assertEqual(payload["queue"]["hours"][10], {"hour": 10, "jobs": 1, "p50": 60.0, "p90": 60.0})
        self.assertEqual(payload["pushes_per_pr"], {"prs": 2, "p50": 1, "p90": 1})

    def test_a_window_of_no_days_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp, self.assertRaises(SystemExit):
            site.main(["build", "--data", tmp, "--out", str(Path(tmp, "site")), "--days", "0"])

    def test_an_empty_branch_builds_a_site_with_no_days(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp, "site")
            self.assertEqual(site.main(["build", "--data", tmp, "--out", str(out)]), 0)
            payload = json.loads((out / "data.json").read_text(encoding="utf-8"))
            self.assertTrue(all((out / name).is_file() for name in ("index.html", "app.js", "style.css")))
        self.assertEqual(payload["stored_days"], 0)
        self.assertEqual(payload["waits"]["days"], {})

    def test_a_broken_day_file_still_fails_the_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp, "data")
            (data / "rollups/2026/12").mkdir(parents=True)
            (data / "rollups/2026/12/2026-12-16.json").write_text("{", encoding="utf-8")
            with self.assertRaises(json.JSONDecodeError):
                site.main(["build", "--data", str(data), "--out", str(Path(tmp, "site"))])

    def test_the_page_needs_no_inline_style(self):
        page = (site.SITE / "index.html").read_text(encoding="utf-8")
        self.assertIn("style-src 'self'", page)
        self.assertNotIn("unsafe-inline", page)
        self.assertNotIn("<style", page)
        self.assertNotIn("style:", (site.SITE / "app.js").read_text(encoding="utf-8"))

    def test_every_change_marker_has_a_date_and_label(self):
        self.assertTrue(site.load_changes())


class MeasureTests(unittest.TestCase):
    def test_measured_minutes_of_an_unclassified_run_stay_in_the_total(self):
        job = {"name": "E2E (1/8)", "seconds": 130, "queue_s": 5}
        records = [{"workflow": "e2e-gate.yml", "event": "pull_request", "conclusion": "failure", "class": None,
                    "jobs": [job]},
                   {"workflow": "e2e-gate.yml", "event": "pull_request", "conclusion": "failure", "class": None,
                    "jobs": None}]
        day = date(2026, 12, 16)
        found = site.minutes_by_group({day: ci_stats.rollup(day, records, {"capped": False, "unread": 1, "unfinished": 0})})
        for key in ("e2e-gate.yml", "all"):
            self.assertEqual(found[key]["2026-12-16"],
                             {"useful": 0, "waste": 0, "failures": 0, "unclassified": 2, "unmeasured": 1})

    def test_a_day_with_no_measured_run_has_no_minutes_not_zero(self):
        rollups = {date(2026, 12, 16): {"workflows": {"e2e-gate.yml": {
            "runs": 1, "jobs_read": 0, "runner_minutes": 0.0, "minutes_by_class": {}}}}}
        day = site.minutes_by_group(rollups)["all"]["2026-12-16"]
        self.assertEqual(day, {"useful": None, "waste": None, "failures": None, "unclassified": None,
                               "unmeasured": 1})
        self.assertEqual(site.minutes_by_group({date(2026, 12, 16): {"workflows": {}}})["all"]["2026-12-16"],
                         {"useful": 0, "waste": 0, "failures": 0, "unclassified": 0, "unmeasured": 0})

    def test_a_skipped_run_costs_zero_minutes(self):
        rollups = {date(2026, 12, 16): {"workflows": {"e2e-gate.yml": {
            "runs": 1, "jobs_read": 0, "runner_minutes": 0.0, "minutes_by_class": {},
            "conclusions": {"skipped": 1}}}}}
        self.assertEqual(site.minutes_by_group(rollups)["all"]["2026-12-16"],
                         {"useful": 0, "waste": 0, "failures": 0, "unclassified": 0, "unmeasured": 0})

    def test_a_short_window_still_reads_the_queue_from_the_day_before(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, out = Path(tmp, "data"), Path(tmp, "site")
            late = _run("test-gate.yml", "a", "2026-12-15T23:50:00Z", "2026-12-16T00:10:00Z",
                        jobs=[{"started": "2026-12-16T00:01:00Z", "queue_s": 600}])
            BuildTests._store(BuildTests(), data, "2026-12-15", [late], {})
            BuildTests._store(BuildTests(), data, "2026-12-16", [], {})
            self.assertEqual(site.main(["build", "--data", str(data), "--out", str(out), "--days", "1"]), 0)
            queue = json.loads((out / "data.json").read_text(encoding="utf-8"))["queue"]
        self.assertEqual(queue["days"], 1)
        self.assertEqual(queue["hours"][0]["jobs"], 1)

    def test_a_passed_e2e_run_of_unknown_plan_is_counted(self):
        runs = [_run("e2e-gate.yml", "a", "2026-12-16T10:00:00Z", "2026-12-16T10:30:00Z", kind="full"),
                _run("e2e-gate.yml", "b", "2026-12-16T11:00:00Z", "2026-12-16T11:30:00Z", kind=None)]
        self.assertEqual(site.e2e_plans({date(2026, 12, 16): runs})["2026-12-16"],
                         {"full": 1, "affected": 0, "docs-only": 0, "other": 0, "unknown": 1})

    def test_a_return_to_an_earlier_sha_is_another_push(self):
        runs = [_run("test-gate.yml", sha, f"2026-12-16T{hour}:00:00Z", f"2026-12-16T{hour}:05:00Z", prs=[7])
                for sha, hour in (("a", 10), ("b", 11), ("a", 12))]
        self.assertEqual(site.pushes_per_pr(runs), {"prs": 1, "p50": 3, "p90": 3})

    def test_the_queue_window_is_by_job_start(self):
        def gate(started, queue):
            return _run("test-gate.yml", "a", "2026-12-03T23:50:00Z", "2026-12-04T00:10:00Z",
                        jobs=[{"started": started, "queue_s": queue}])
        runs = [gate("2026-12-04T00:01:00Z", 300), gate("2026-12-04T00:02:00Z", 360),
                gate("2026-12-03T23:59:00Z", 999), gate("2026-12-18T00:00:00Z", 999)]
        hours = site.queue_by_hour(runs, date(2026, 12, 4), date(2026, 12, 17))
        self.assertEqual(hours[0], {"hour": 0, "jobs": 2, "p50": 300.0, "p90": 360.0})
        self.assertEqual(hours[23]["jobs"], 0)


if __name__ == "__main__":
    unittest.main()
