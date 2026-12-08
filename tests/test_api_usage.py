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
        self.paths: list[str] = []

    def request(self, method: str, path: str, body: Any = None) -> Any:
        self.paths.append(path)
        route = path.split("?", 1)[0]
        if any(part in route for part in self.refuse):
            raise github_api.ApiError(403, method, route, kind="primary-rate-limit")
        if match := re.fullmatch(r"actions/workflows/([a-z0-9.-]+)/runs", route):
            return self.runs.get(match.group(1), {"total_count": 0, "workflow_runs": []})
        if match := re.fullmatch(r"actions/runs/(\d+)/jobs", route):
            return {"jobs": self.jobs.get(int(match.group(1)), [])}
        if match := re.fullmatch(r"check-runs/(\d+)/annotations", route):
            return self.annotations.get(int(match.group(1)), [])
        raise AssertionError(path)

    def add(self, workflow: str, total: int, runs: dict[int, list[tuple[int, str, str, list[dict[str, Any]]]]]) -> None:
        self.runs[workflow] = {"total_count": total, "workflow_runs": [
            {"id": run_id, "status": "completed"} for run_id in runs]}
        for run_id, jobs in runs.items():
            self.jobs[run_id] = [{"id": job_id, "name": name, "conclusion": conclusion}
                                 for job_id, name, conclusion, _ in jobs]
            for job_id, _, _, records in jobs:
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

    def test_a_refused_read_is_unread_never_zero(self):
        fake = Fake()
        fake.add(RESUME.workflow, 5, {1: [(11, "Resume deferred tests", "success", [_record(4)])]})
        fake.refuse = {"check-runs"}
        usage = api_usage.read_source(fake.request, RESUME, SINCE)
        self.assertEqual((usage.sampled, usage.unread, usage.estimate()), (0, 1, None))
        fake.refuse = {"actions/workflows"}
        usage = api_usage.read_source(fake.request, RESUME, SINCE)
        self.assertEqual(usage.error, "runs not listed (primary-rate-limit)")
        self.assertIsNone(usage.estimate())

    def test_runs_in_progress_and_foreign_notices_are_left_out(self):
        fake = Fake()
        fake.add(RESUME.workflow, 2, {1: [(11, "Resume deferred tests", "success", [_record(4)])]})
        fake.runs[RESUME.workflow]["workflow_runs"].append({"id": 2, "status": "in_progress"})
        fake.annotations[11].append({"title": github_api.USAGE_TITLE, "message": '{"schema":"other"}'})
        usage = api_usage.read_source(fake.request, RESUME, SINCE)
        self.assertEqual((usage.sampled, usage.requests), (1, 4))

    def test_every_source_job_exists_and_runs_a_script_that_emits_usage(self):
        emitters = ("review_gate.py", "integration_freshness.py", "master_ci.py", "sonar_coverage_source.py",
                    "scheduled_report.py")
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
