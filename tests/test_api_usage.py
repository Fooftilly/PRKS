"""The weekly CI report's GitHub API section: measured records, estimates and what is not measured."""

from __future__ import annotations

import io
import json
import re
import unittest
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import yaml

from scripts.ci import api_usage, github_api

ROOT = Path(__file__).resolve().parents[1]
SINCE = datetime(2026, 11, 23, 6, 0, tzinfo=UTC)


def _record(requests: int, **fields: Any) -> dict[str, Any]:
    usage = github_api.Usage()
    record = usage.record("review_gate resume")
    record.update(requests=requests, rest=requests, credentials={"app": requests}, **fields)
    return record


def _annotation(record: dict[str, Any]) -> dict[str, Any]:
    return {"title": github_api.USAGE_TITLE, "message": json.dumps(record)}


class Fake:
    def __init__(self) -> None:
        self.runs: dict[str, dict[str, Any]] = {}
        self.jobs: dict[int, list[dict[str, Any]]] = {}
        self.annotations: dict[int, list[dict[str, Any]]] = {}
        self.refuse: set[str] = set()
        self.limit: set[str] = set()
        self.paths: list[str] = []

    def request(self, method: str, path: str, body: Any = None) -> Any:
        self.paths.append(path)
        route = path.split("?", 1)[0]
        if any(part in route for part in self.refuse):
            raise github_api.ApiError(404, method, route, kind="not-found")
        if any(part in route for part in self.limit):
            raise github_api.RateLimited(403, method, route, kind="secondary-rate-limit", retry_at=1.0)
        if match := re.fullmatch(r"actions/workflows/([a-z0-9.-]+)/runs", route):
            return self.runs.get(match.group(1), {"total_count": 0, "workflow_runs": []})
        if match := re.fullmatch(r"actions/runs/(\d+)/jobs", route):
            assert "filter=all" in path, path
            jobs = self.jobs.get(int(match.group(1)), [])
            return {"total_count": len(jobs), "jobs": jobs}
        if match := re.fullmatch(r"check-runs/(\d+)/annotations", route):
            return self.annotations.get(int(match.group(1)), [])
        raise AssertionError(path)

    def add(self, workflow: str, total: int, runs: dict[int, list[tuple[Any, ...]]]) -> None:
        self.runs[workflow] = {"total_count": total, "workflow_runs": [
            {"id": run_id, "status": "completed"} for run_id in runs]}
        for run_id, jobs in runs.items():
            self.jobs[run_id] = [{"id": job[0], "name": job[1], "conclusion": job[2],
                                  "run_attempt": job[4] if len(job) > 4 else 1} for job in jobs]
            for job_id, _, _, records, *_ in jobs:
                self.annotations[job_id] = [{"title": "other", "message": "x"}] + [_annotation(r) for r in records]


RESUME = api_usage.SOURCES[0]


class ReadTests(unittest.TestCase):
    def test_records_of_the_named_job_are_read_and_scaled_to_every_run(self):
        fake = Fake()
        fake.add(RESUME.workflow, 30, {
            1: [(11, "Resume deferred tests", "success", [_record(10, retries=1)]), (12, "other", "success", [])],
            2: [(21, "Resume deferred tests", "success", [_record(20, secondary_limited=1)])],
            3: [(31, "Resume deferred tests", "skipped", [])],
        })
        usage = api_usage.read_source(fake.request, RESUME, SINCE)
        self.assertEqual((usage.runs, usage.sampled, usage.requests), (30, 3, 30))
        self.assertEqual(usage.estimate(), 300)
        self.assertFalse(any("check-runs/12/" in path or "check-runs/31/" in path for path in fake.paths))
        self.assertIn("created=%3E%3D2026-11-23T06%3A00%3A00Z", fake.paths[0])

    def test_both_freshness_jobs_count_and_a_skipped_record_job_is_left_out(self):
        fresh = next(source for source in api_usage.SOURCES if source.workflow == "integration-freshness.yml")
        fake = Fake()
        fake.add(fresh.workflow, 2, {
            1: [(11, "Record the tested master", "success", [_record(2)]), (12, "Freshness check", "success",
                                                                             [_record(5)])],
            2: [(21, "Record the tested master", "skipped", []), (22, "Freshness check", "success", [_record(3)])],
        })
        usage = api_usage.read_source(fake.request, fresh, SINCE)
        self.assertEqual((usage.sampled, usage.requests), (2, 10))

    def test_a_refused_read_is_unread_never_zero(self):
        fake = Fake()
        fake.add(RESUME.workflow, 5, {1: [(11, "Resume deferred tests", "success", [_record(4)])]})
        fake.refuse = {"check-runs"}
        usage = api_usage.read_source(fake.request, RESUME, SINCE)
        self.assertEqual((usage.sampled, usage.unread, usage.estimate()), (0, 1, None))
        fake.refuse = {"actions/workflows"}
        usage = api_usage.read_source(fake.request, RESUME, SINCE)
        self.assertEqual(usage.error, "runs not listed (not-found)")
        self.assertIsNone(usage.estimate())

    def test_every_attempt_of_a_run_counts(self):
        fake = Fake()
        fake.add(RESUME.workflow, 1, {1: [(11, "Resume deferred tests", "failure", [_record(80)], 1),
                                          (12, "Resume deferred tests", "success", [_record(5)], 2)]})
        usage = api_usage.read_source(fake.request, RESUME, SINCE)
        self.assertEqual((usage.sampled, usage.requests), (1, 85))

    def test_an_incomplete_job_list_is_unread(self):
        fake = Fake()
        fake.add(RESUME.workflow, 1, {1: [(11, "Resume deferred tests", "success", [_record(4)])]})
        original = fake.request

        def request(method: str, path: str, body: Any = None) -> Any:
            answer = original(method, path, body)
            if "/jobs" in path:
                answer = dict(answer, total_count=500)
            return answer

        usage = api_usage.read_source(request, RESUME, SINCE)
        self.assertEqual((usage.sampled, usage.unread), (0, 1))

    def test_an_executed_job_without_a_valid_record_is_unknown_not_zero(self):
        broken = dict(_record(3), credentials=["job"])
        for records in ([], [broken]):
            with self.subTest(records=records):
                fake = Fake()
                fake.add(RESUME.workflow, 2, {1: [(11, "Resume deferred tests", "success", records)],
                                              2: [(21, "Resume deferred tests", "success", [_record(20)])]})
                usage = api_usage.read_source(fake.request, RESUME, SINCE)
                self.assertEqual((usage.sampled, usage.unread, usage.estimate()), (1, 1, 40))

    def test_a_rate_limit_stops_every_later_read(self):
        fake = Fake()
        for source in api_usage.SOURCES:
            fake.add(source.workflow, 1, {})
        fake.add(RESUME.workflow, 3, {1: [(11, "Resume deferred tests", "success", [_record(4)])],
                                      2: [(21, "Resume deferred tests", "success", [_record(4)])]})
        fake.limit = {"actions/runs/1/jobs"}
        result = api_usage.section(fake.request, SINCE, 7)
        lines = "\n".join(result.lines)
        self.assertEqual(len(fake.paths), 2)
        self.assertIsInstance(result.limited, github_api.RateLimited)
        self.assertIn(f"| {RESUME.workflow} | 3 | 0 (2 unread, stopped: secondary-rate-limit) |", lines)
        for source in api_usage.SOURCES[1:]:
            self.assertIn(f"| {source.workflow} | - | - | not read: secondary-rate-limit |", lines)

    def test_a_rate_limit_after_a_sample_keeps_the_records_read(self):
        fake = Fake()
        fake.add(RESUME.workflow, 2, {1: [(11, "Resume deferred tests", "success", [_record(100, primary_limited=1)])],
                                      2: [(21, "Resume deferred tests", "success", [_record(4)])]})
        fake.limit = {"actions/runs/2/jobs"}
        lines = "\n".join(api_usage.section(fake.request, SINCE, 7).lines)
        self.assertIn(f"| {RESUME.workflow} | 2 | 1 (1 unread, stopped: secondary-rate-limit) | 100 | 100.0 | 200 |",
                      lines)
        self.assertIn(f"| {api_usage.SOURCES[1].workflow} | - | - | not read: secondary-rate-limit |", lines)

    def test_the_reserve_stops_the_reading_before_the_next_request(self):
        fake = Fake()
        fake.add(RESUME.workflow, 2, {1: [(11, "Resume deferred tests", "success", [_record(7)])],
                                      2: [(21, "Resume deferred tests", "success", [_record(4)])]})
        result = api_usage.section(fake.request, SINCE, 7, reserve=lambda: len(fake.paths) >= 3)
        lines = "\n".join(result.lines)
        self.assertIsNone(result.limited)
        self.assertEqual(len(fake.paths), 3)
        self.assertIn(f"| {RESUME.workflow} | 2 | 1 (1 unread, stopped: quota reserve) | 7 |", lines)
        self.assertIn(f"| {api_usage.SOURCES[1].workflow} | - | - | not read: quota reserve |", lines)

    def test_a_source_with_an_event_lists_only_that_events_runs(self):
        sonar = next(source for source in api_usage.SOURCES if source.workflow == "sonarcloud.yml")
        self.assertEqual(sonar.event, "workflow_dispatch")
        fake = Fake()
        api_usage.read_source(fake.request, sonar, SINCE)
        api_usage.read_source(fake.request, RESUME, SINCE)
        self.assertIn("&event=workflow_dispatch", fake.paths[0])
        self.assertNotIn("event=", fake.paths[1])

    def test_runs_in_progress_and_foreign_notices_are_left_out(self):
        fake = Fake()
        fake.add(RESUME.workflow, 2, {1: [(11, "Resume deferred tests", "success", [_record(4)])]})
        fake.runs[RESUME.workflow]["workflow_runs"].append({"id": 2, "status": "in_progress"})
        usage = api_usage.read_source(fake.request, RESUME, SINCE)
        self.assertEqual((usage.sampled, usage.requests), (1, 4))

    def test_every_source_job_exists_and_runs_a_script_that_emits_usage(self):
        emitters = ("review_gate.py", "test_gate_wait.py", "integration_freshness.py", "master_ci.py",
                    "sonar_coverage_source.py", "scheduled_report.py", "ci_stats.py")
        for source in api_usage.SOURCES:
            flow = yaml.safe_load((ROOT / ".github/workflows" / source.workflow).read_text(encoding="utf-8"))
            jobs = {job.get("name"): job for job in flow["jobs"].values()}
            for name in source.jobs:
                with self.subTest(workflow=source.workflow, job=name):
                    self.assertIn(name, jobs)
                    runs = " ".join(str(step.get("run", "")) for step in jobs[name].get("steps") or [])
                    self.assertTrue(any(script in runs for script in emitters))


class RenderTests(unittest.TestCase):
    def test_measured_estimated_and_unmeasured_are_named_apart(self):
        quota = {"app:core": {"limit": 5000, "remaining": 4200, "used": 800, "reset": 1},
                 "job:core": {"limit": 5000, "remaining": 12, "used": 4988, "reset": 1}}
        measured = api_usage.SourceUsage("review-aware-ci-resume.yml", runs=168, sampled=2,
                                         records=[_record(10, quota=quota, deferred={"pull requests not checked": 3}),
                                                  _record(6, graphql=2, avoided={"job lists": 5})])
        failed = api_usage.SourceUsage("master-ci.yml", error="runs not listed (primary-rate-limit)")
        lines = "\n".join(api_usage.render([measured, failed], 7))
        self.assertIn("| review-aware-ci-resume.yml | 168 | 2 | 16 | 8.0 | 1,344 |", lines)
        self.assertIn("| master-ci.yml | - | - | runs not listed (primary-rate-limit) |", lines)
        self.assertIn("about 1,344 requests in 7 days, 8 an hour (1 workflows unknown)", lines)
        self.assertIn("Lowest quota seen: app:core 4,200 of 5,000, job:core 12 of 5,000.", lines)
        self.assertIn("pull requests not checked 3", lines)
        self.assertIn("job lists 5", lines)
        self.assertIn("Not measured: actions/dependency-review-action", lines)

    def test_no_token_or_body_reaches_the_report(self):
        record = _record(1)
        stream = io.StringIO()
        usage = github_api.Usage()
        github_api.emit_usage(usage, "x", stream=stream)
        self.assertNotIn("Bearer", stream.getvalue())
        lines = "\n".join(api_usage.render([api_usage.SourceUsage("a.yml", runs=1, sampled=1, records=[record])], 7))
        self.assertNotIn("Bearer", lines)
        self.assertNotIn("routes", lines)


if __name__ == "__main__":
    unittest.main()
