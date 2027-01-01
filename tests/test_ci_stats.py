"""Contract tests for the CI statistics collector (scripts/ci/ci_stats.py)."""

from __future__ import annotations

import email.message
import gzip
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import types
import unittest
import urllib.error
from datetime import UTC, date, datetime, timedelta
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import unquote

import yaml

from scripts.ci import ci_stats, github_api
from scripts.ci.ci_stats import (
    collect_day,
    day_paths,
    days_to_collect,
    job_record,
    list_runs,
    rollup,
    workflow_file,
    write_day,
)
from scripts.ci.github_api import ApiError

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/ci-stats.yml"
DAY = date(2026, 12, 16)
REPO = "Fooftilly/PRKS"
NO_GAPS = {"capped": False, "unread": 0, "unfinished": 0}


def _run(run_id: int, workflow: str, created: str, **fields: Any) -> dict[str, Any]:
    run = {
        "id": run_id, "path": f".github/workflows/{workflow}", "name": workflow, "event": "pull_request",
        "head_branch": "feature", "head_sha": "a" * 40, "pull_requests": [{"number": 7}], "run_attempt": 1,
        "actor": {"login": "someone"}, "triggering_actor": {"login": "someone"},
        "created_at": created, "run_started_at": created, "updated_at": created,
        "status": "completed", "conclusion": "success", "head_repository": {"full_name": REPO},
    }
    run.update(fields)
    return run


def _job(name: str, conclusion: str = "success", failed_step: str | None = None) -> dict[str, Any]:
    steps = [
        {"name": "Set up job", "conclusion": "success",
         "started_at": "2026-12-16T10:00:10Z", "completed_at": "2026-12-16T10:00:20Z"},
        {"name": failed_step or "Run tests", "conclusion": "failure" if failed_step else "success",
         "started_at": "2026-12-16T10:00:20Z", "completed_at": "2026-12-16T10:02:20Z"},
    ]
    return {"name": name, "run_attempt": 1, "conclusion": conclusion, "labels": ["ubuntu-24.04"],
            "created_at": "2026-12-16T10:00:00Z", "started_at": "2026-12-16T10:00:10Z",
            "completed_at": "2026-12-16T10:02:20Z", "steps": steps}


class FakeGitHub:
    def __init__(self, runs: list[dict[str, Any]], jobs: dict[int, list[dict[str, Any]]] | None = None,
                 cap_wide: bool = False, attempts_fail: bool = False, context_fails: bool = False,
                 jobs_fail_once: set[int] | None = None) -> None:
        self.runs = runs
        self.jobs_fail_once = set(jobs_fail_once or ())
        self.jobs = jobs or {}
        self.cap_wide = cap_wide
        self.attempts_fail = attempts_fail
        self.context_fails = context_fails
        self.calls: list[str] = []

    def _window(self, path: str) -> tuple[str, str]:
        match = re.search(r"created=([^&]+)", path)
        assert match is not None, path
        start, end = unquote(match.group(1)).split("..")
        return start, end

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        self.calls.append(path)
        page = int(re.search(r"[?&]page=(\d+)", path).group(1)) if "page=" in path else 1  # type: ignore[union-attr]
        if path.startswith("actions/runs?") or "/runs?created" in path:
            start, end = self._window(path)
            workflow = re.search(r"actions/workflows/([^/]+)/runs", path)
            if workflow is not None and self.context_fails:
                raise ApiError(502, "GET", path, "bad gateway")
            found = [run for run in self.runs if start <= run["created_at"] <= end
                     and (workflow is None or run["path"].endswith(workflow.group(1)))]
            if self.cap_wide and datetime.fromisoformat(end.replace("Z", "+00:00")) - \
                    datetime.fromisoformat(start.replace("Z", "+00:00")) > timedelta(minutes=30):
                found = (found * 1000)[:1000] if found else [{"id": 0, "created_at": start}] * 1000
            return {"workflow_runs": found[(page - 1) * 100:page * 100]}
        match = re.match(r"actions/runs/(\d+)/jobs", path)
        if match:
            run_id = int(match.group(1))
            if run_id in self.jobs_fail_once:
                self.jobs_fail_once.discard(run_id)
                raise ApiError(502, "GET", path, "bad gateway")
            if run_id not in self.jobs:
                raise ApiError(404, "GET", path, "gone")
            return {"jobs": self.jobs[run_id][(page - 1) * 100:page * 100]}
        match = re.match(r"actions/runs/(\d+)/attempts/(\d+)", path)
        if match:
            if self.attempts_fail:
                raise ApiError(502, "GET", path, "bad gateway")
            return {"conclusion": "success"}
        raise AssertionError(path)


class RecordTests(unittest.TestCase):
    def test_workflow_file_is_the_file_name(self):
        self.assertEqual(workflow_file({"path": ".github/workflows/e2e-gate.yml"}), "e2e-gate.yml")
        self.assertEqual(workflow_file({"path": ".github/workflows/x.yml@refs/heads/master"}), "x.yml")
        self.assertEqual(workflow_file({"path": "dynamic/dependabot/update-graph"}), "dynamic/dependabot/update-graph")

    def test_job_record_keeps_queue_phases_and_failed_steps(self):
        record = job_record(_job("E2E (1/8)", "failure", failed_step="Run tests"))
        self.assertEqual(record["queue_s"], 10)
        self.assertEqual(record["seconds"], 130)
        self.assertEqual(record["phases"], [10, 0, 120, 0])
        self.assertEqual(record["failed_steps"], ["Run tests"])
        self.assertEqual(record["slowest_step"], ["Run tests", 120])
        self.assertEqual(record["runner"], "ubuntu-24.04")
        self.assertNotIn("failed_steps", job_record(_job("E2E (1/8)")))


class ListingTests(unittest.TestCase):
    def test_a_capped_window_is_split_until_it_fits(self):
        runs = [_run(1, "e2e-gate.yml", "2026-12-16T10:05:00Z"), _run(2, "e2e-gate.yml", "2026-12-16T10:50:00Z")]
        client = FakeGitHub(runs, cap_wide=True)
        start = datetime(2026, 12, 16, 10, tzinfo=UTC)
        found, capped = list_runs(client, start, start + timedelta(hours=1))
        self.assertFalse(capped)
        self.assertEqual(sorted(run["id"] for run in found), [1, 2])

    def test_a_minute_that_still_hits_the_cap_is_marked(self):
        start = datetime(2026, 12, 16, 10, tzinfo=UTC)
        found, capped = list_runs(FakeGitHubAlwaysCapped(), start, start + timedelta(minutes=2))
        self.assertTrue(capped)
        self.assertEqual(len(found), 2000)


class FakeGitHubAlwaysCapped:
    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        return {"workflow_runs": [{"id": 0}] * 100}


class CollectTests(unittest.TestCase):
    def _day(self, reads: int = 100) -> tuple[list[dict[str, Any]], dict[str, Any], FakeGitHub]:
        runs = [
            _run(1, "e2e-gate.yml", "2026-12-16T10:00:00Z", conclusion="cancelled"),
            _run(2, "e2e-gate.yml", "2026-12-16T10:10:00Z"),
            _run(3, "suppress-noisy-bot-comments.yml", "2026-12-16T10:11:00Z"),
            _run(4, "codeql.yml", "2026-12-16T10:12:00Z", conclusion="skipped"),
            _run(5, "codeql.yml", "2026-12-16T10:13:00Z"),
            # The next day: context for the classification only.
            _run(6, "e2e-gate.yml", "2026-12-17T01:00:00Z"),
        ]
        skipped = {"name": "Packaged E2E plan", "conclusion": "skipped", "run_attempt": 1, "steps": []}
        jobs = {1: [_job("E2E (1/8)", "cancelled")], 2: [_job("E2E (1/8)"), skipped], 5: [_job("Analyze")]}
        client = FakeGitHub(runs, jobs)
        records, gaps = collect_day(client, REPO, DAY, datetime(2026, 12, 17, 6, tzinfo=UTC), reads)
        return sorted(records, key=lambda record: record["id"]), gaps, client

    def test_every_run_of_the_day_is_stored_and_jobs_read_only_for_work(self):
        records, gaps, client = self._day()
        self.assertTrue(ci_stats.is_complete(gaps))
        self.assertEqual([record["id"] for record in records], [1, 2, 3, 4, 5])
        read = {record["id"] for record in records if record["jobs"] is not None}
        self.assertEqual(read, {1, 2, 5})
        self.assertFalse(any("runs/3/jobs" in call or "runs/4/jobs" in call for call in client.calls))

    def test_gate_runs_are_classified_with_the_newer_runs_as_context(self):
        records, _, _ = self._day()
        by_id = {record["id"]: record for record in records}
        self.assertEqual(by_id[1]["class"], "superseded")
        self.assertEqual(by_id[2]["class"], "passed")
        self.assertIsNone(by_id[5]["class"])
        self.assertEqual(by_id[2]["prs"], [7])
        # A skipped job did not run: it is not stored.
        self.assertEqual([job["name"] for job in by_id[2]["jobs"]], ["E2E (1/8)"])

    def test_a_spent_budget_reads_gates_first_and_leaves_the_day_incomplete(self):
        records, gaps, _ = self._day(reads=2)
        self.assertFalse(ci_stats.is_complete(gaps))
        read = {record["id"] for record in records if record["jobs"] is not None}
        self.assertEqual(read, {1, 2})

    def test_a_run_without_its_jobs_leaves_the_day_incomplete(self):
        runs = [_run(1, "codeql.yml", "2026-12-16T10:00:00Z")]
        records, gaps = collect_day(FakeGitHub(runs, {}), REPO, DAY, datetime(2026, 12, 17, 6, tzinfo=UTC), 100)
        self.assertFalse(ci_stats.is_complete(gaps))
        self.assertIsNone(records[0]["jobs"])

    def test_a_capped_hour_leaves_the_day_incomplete(self):
        _, gaps = collect_day(FakeGitHubAlwaysCapped(), REPO, DAY, datetime(2026, 12, 17, 6, tzinfo=UTC), 0)
        self.assertFalse(ci_stats.is_complete(gaps))
        self.assertTrue(gaps["capped"])
        self.assertEqual(rollup(DAY, [], gaps)["gaps"]["capped"], True)

    def test_an_unfinished_run_leaves_the_day_incomplete(self):
        runs = [_run(1, "codeql.yml", "2026-12-16T23:59:00Z", status="in_progress", conclusion=None),
                _run(2, "suppress-noisy-bot-comments.yml", "2026-12-16T23:59:00Z", status="queued")]
        records, gaps = collect_day(FakeGitHub(runs), REPO, DAY, datetime(2026, 12, 17, 6, tzinfo=UTC), 100)
        self.assertFalse(ci_stats.is_complete(gaps))
        self.assertEqual(len(records), 2)
        # A queued bookkeeping run alone never holds a day back.
        _, gaps = collect_day(FakeGitHub(runs[1:]), REPO, DAY, datetime(2026, 12, 17, 6, tzinfo=UTC), 100)
        self.assertTrue(ci_stats.is_complete(gaps))

    def test_a_failed_classification_read_leaves_the_day_incomplete_and_keeps_the_kind(self):
        runs = [_run(2, "e2e-gate.yml", "2026-12-16T10:10:00Z", run_attempt=2)]
        client = FakeGitHub(runs, {2: [_job("E2E (1/8)")]}, attempts_fail=True)
        records, gaps = collect_day(client, REPO, DAY, datetime(2026, 12, 17, 6, tzinfo=UTC), 100)
        self.assertFalse(ci_stats.is_complete(gaps))
        self.assertIsNone(records[0]["class"])
        self.assertIsNotNone(records[0]["kind"])

    def test_a_failed_context_listing_leaves_the_day_incomplete_and_keeps_the_kind(self):
        runs = [_run(2, "e2e-gate.yml", "2026-12-16T10:10:00Z", conclusion="failure"),
                _run(3, "e2e-gate.yml", "2026-12-16T10:20:00Z")]
        client = FakeGitHub(runs, {2: [_job("E2E (1/8)", "failure", "Run tests")], 3: [_job("E2E (1/8)")]},
                            context_fails=True)
        records, gaps = collect_day(client, REPO, DAY, datetime(2026, 12, 17, 6, tzinfo=UTC), 100)
        by_id = {record["id"]: record for record in records}
        self.assertEqual(gaps["unread"], 1)
        self.assertIsNone(by_id[2]["class"])
        self.assertEqual(by_id[3]["class"], "passed")
        self.assertIsNotNone(by_id[2]["kind"])
        self.assertEqual(by_id[3]["kind"], "full")
        self.assertIsNotNone(by_id[2]["jobs"])

    def test_a_day_without_a_cancelled_or_failed_gate_run_lists_no_newer_runs(self):
        runs = [_run(2, "e2e-gate.yml", "2026-12-16T10:10:00Z")]
        client = FakeGitHub(runs, {2: [_job("E2E (1/8)")]}, context_fails=True)
        _, gaps = collect_day(client, REPO, DAY, datetime(2026, 12, 17, 6, tzinfo=UTC), 100)
        self.assertTrue(ci_stats.is_complete(gaps))
        self.assertFalse(any("/workflows/" in call for call in client.calls))

    def test_a_run_missing_its_jobs_and_its_context_counts_once(self):
        runs = [_run(2, "e2e-gate.yml", "2026-12-16T10:10:00Z", conclusion="failure")]
        _, gaps = collect_day(FakeGitHub(runs, {}, context_fails=True), REPO, DAY,
                              datetime(2026, 12, 17, 6, tzinfo=UTC), 100)
        self.assertEqual(gaps["unread"], 1)

    def test_retried_attempts_count_against_the_class_budget(self):
        class Retrying:
            def __init__(self) -> None:
                self.usage = mock.Mock(total=0)

            def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
                self.usage.total += 3
                return {}

        metered = ci_stats._Metered(Retrying(), 5)
        metered.request("GET", "a")
        metered.request("GET", "b")
        with self.assertRaises(ApiError) as caught:
            metered.request("GET", "c")
        self.assertEqual(caught.exception.kind, "budget")

    def test_job_list_pages_and_retries_count_against_the_job_budget(self):
        jobs = [{"id": n} for n in range(150)]

        class Paged:
            def __init__(self) -> None:
                self.usage = mock.Mock(total=0)

            def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
                self.usage.total += 2
                page = int(path.rsplit("page=", 1)[1]) if "page=" in path else 1
                return {"total_count": len(jobs), "jobs": jobs[(page - 1) * 100:page * 100]}

        client = Paged()
        reader = ci_stats._Reader(client, 5)
        self.assertEqual(len(reader({"id": 1})), 150)
        self.assertEqual(client.usage.total, 4)
        self.assertEqual(len(reader({"id": 1})), 150)
        self.assertEqual(client.usage.total, 4)
        with self.assertRaises(ApiError) as caught:
            reader({"id": 2})
        self.assertEqual(caught.exception.kind, "budget")
        with self.assertRaises(ApiError):
            reader({"id": 2})

    def test_the_last_allowed_request_is_not_retried_past_the_budget(self):
        sent: list[str] = []

        def server(request: Any, timeout: float) -> Any:
            sent.append(request.full_url)
            if len(sent) < 3:
                raise urllib.error.HTTPError(request.full_url, 502, "bad gateway", email.message.Message(),
                                             io.BytesIO(b"{}"))
            answer = io.BytesIO(json.dumps({"total_count": 1, "jobs": [{"id": 1}]}).encode())
            answer.status, answer.headers = 200, email.message.Message()  # type: ignore[attr-defined]
            return answer

        client = ci_stats.GitHubClient("token", REPO, policy=github_api.Policy(base_delay=0))
        client.reader._opener = server
        client.reader._sleep = lambda seconds: None
        reader = ci_stats._Reader(client, 1)
        with self.assertRaises(ApiError) as caught:
            reader({"id": 1})
        self.assertEqual(caught.exception.kind, "budget")
        self.assertEqual(len(sent), 1)
        self.assertIsNone(client.reader.policy.request_budget)
        with self.assertRaises(ApiError):
            reader({"id": 1})
        self.assertEqual(len(sent), 1)

    def _classic(self, second_created: str) -> tuple[dict[int, dict[str, Any]], dict[str, Any], FakeGitHub]:
        classic = "e2e-classic-distribution-gate.yml"
        shard = "Packaged classic bundles (1/8)"
        runs = [_run(1, classic, "2026-12-16T10:00:00Z", event="workflow_dispatch", pull_requests=[],
                     conclusion="failure"),
                _run(2, classic, second_created, event="workflow_dispatch", pull_requests=[])]
        jobs = {1: [_job(shard, "failure", "Run tests")], 2: [_job(shard)]}
        client = FakeGitHub(runs, jobs)
        records, gaps = collect_day(client, REPO, DAY, datetime(2026, 12, 18, 6, tzinfo=UTC), 1)
        return {record["id"]: record for record in records}, gaps, client

    def test_a_classic_scope_comparison_stays_within_the_job_reads(self):
        for second in ("2026-12-16T11:00:00Z", "2026-12-17T11:00:00Z"):
            with self.subTest(second=second):
                by_id, gaps, client = self._classic(second)
                self.assertEqual(len([call for call in client.calls if "/jobs" in call]), 1)
                self.assertIsNone(by_id[1]["class"])
                self.assertIsNotNone(by_id[1]["kind"])
                self.assertIsNotNone(by_id[1]["jobs"])
                self.assertGreaterEqual(gaps["unread"], 1)
                if 2 in by_id:
                    self.assertIsNone(by_id[2]["jobs"])

    def test_a_failed_job_read_stays_failed_when_a_scope_lookup_asks_again(self):
        classic = "e2e-classic-distribution-gate.yml"
        shard = "Packaged classic bundles (1/8)"
        runs = [_run(1, classic, "2026-12-16T10:00:00Z", event="workflow_dispatch", pull_requests=[],
                     conclusion="failure"),
                _run(2, classic, "2026-12-16T11:00:00Z", event="workflow_dispatch", pull_requests=[])]
        jobs = {1: [_job(shard, "failure", "Set up Python")], 2: [_job(shard)]}
        client = FakeGitHub(runs, jobs, jobs_fail_once={1})
        records, gaps = collect_day(client, REPO, DAY, datetime(2026, 12, 18, 6, tzinfo=UTC), 10)
        first = next(record for record in records if record["id"] == 1)
        self.assertEqual(len([call for call in client.calls if "/runs/1/jobs" in call]), 1)
        self.assertIsNone(first["class"])
        self.assertIsNone(first["kind"])
        self.assertIsNone(first["jobs"])
        self.assertGreaterEqual(gaps["unread"], 1)

    def test_an_old_busy_day_fits_the_job_token_quota(self):
        runs = [_run(run_id, "e2e-gate.yml", f"2026-12-16T{run_id % 24:02d}:{run_id % 60:02d}:00Z",
                     head_sha=f"{run_id:040d}", conclusion="failure" if run_id % 3 else "cancelled")
                for run_id in range(1, 400)]
        client = FakeGitHub(runs, {run["id"]: [_job("E2E (1/8)", "failure", "Run tests")] for run in runs})
        now = datetime.combine(DAY, datetime.min.time(), UTC) + timedelta(days=90)
        _, gaps = collect_day(client, REPO, DAY, now, ci_stats.JOB_READS["job"], ci_stats.CLASS_READS["job"])
        self.assertLess(len(client.calls), 1000 / 2)
        self.assertEqual(len([call for call in client.calls if "/jobs" in call]), ci_stats.JOB_READS["job"])
        self.assertFalse(ci_stats.is_complete(gaps))
        ends = [unquote(re.search(r"created=([^&]+)", call).group(1)).split("..")[1]  # type: ignore[union-attr]
                for call in client.calls if "/workflows/" in call]
        self.assertTrue(ends)
        self.assertTrue(all(end < "2026-12-19T00:00:00Z" for end in ends))

    def test_a_rerun_counts_each_kept_job_once(self):
        first = _job("Build")
        kept = dict(first, run_attempt=2)
        rerun = dict(_job("E2E (1/8)"), run_attempt=2, started_at="2026-12-16T11:00:10Z",
                     completed_at="2026-12-16T11:02:20Z", created_at="2026-12-16T11:00:00Z")
        failed = dict(_job("E2E (1/8)", "failure"))
        runs = [_run(2, "codeql.yml", "2026-12-16T10:00:00Z", run_attempt=2)]
        client = FakeGitHub(runs, {2: [first, failed, kept, rerun]})
        records, _ = collect_day(client, REPO, DAY, datetime(2026, 12, 17, 6, tzinfo=UTC), 100)
        self.assertEqual(sorted((job["name"], job["attempt"]) for job in records[0]["jobs"]),
                         [("Build", 1), ("E2E (1/8)", 1), ("E2E (1/8)", 2)])

    def test_rollup_counts_runs_classes_minutes_and_queue(self):
        records, gaps, _ = self._day()
        summary = rollup(DAY, records, gaps)
        gate = summary["workflows"]["e2e-gate.yml"]
        self.assertEqual(gate["runs"], 2)
        self.assertEqual(gate["classes"], {"passed": 1, "superseded": 1})
        self.assertEqual(gate["runner_minutes"], round(2 * 130 / 60, 1))
        self.assertEqual(gate["queue_s"]["p90"], 10)
        self.assertEqual(summary["workflows"]["suppress-noisy-bot-comments.yml"]["jobs_read"], 0)
        self.assertTrue(summary["complete"])


class StorageTests(unittest.TestCase):
    def test_a_day_is_written_once_and_deterministically(self):
        records = [ci_stats.run_record(_run(2, "e2e-gate.yml", "2026-12-16T10:00:00Z")),
                   ci_stats.run_record(_run(1, "e2e-gate.yml", "2026-12-16T09:00:00Z")),
                   ci_stats.run_record(_run(3, "suppress-noisy-bot-comments.yml", "2026-12-16T09:00:00Z"))]
        with tempfile.TemporaryDirectory() as one, tempfile.TemporaryDirectory() as two:
            write_day(Path(one), DAY, records, NO_GAPS)
            write_day(Path(two), DAY, list(reversed(records)), NO_GAPS)
            runs, summary = day_paths(DAY)
            self.assertEqual(runs, "runs/2026/12/2026-12-16.jsonl.gz")
            self.assertEqual(summary, "rollups/2026/12/2026-12-16.json")
            self.assertEqual((Path(one) / runs).read_bytes(), (Path(two) / runs).read_bytes())
            lines = gzip.decompress((Path(one) / runs).read_bytes()).decode().splitlines()
            # A bookkeeping run is counted in the rollup only.
            self.assertEqual([json.loads(line)["id"] for line in lines], [1, 2])
            rolled = json.loads((Path(one) / summary).read_text(encoding="utf-8"))
            self.assertEqual(rolled["workflows"]["suppress-noisy-bot-comments.yml"]["runs"], 1)
            with self.assertRaises(FileExistsError):
                write_day(Path(one), DAY, records, NO_GAPS)

    def test_collection_stops_at_the_quota_reserve_that_other_workflows_share(self):
        runs = [_run(run_id, "e2e-gate.yml", f"2026-12-16T{run_id % 24:02d}:{run_id % 60:02d}:00Z",
                     head_sha=f"{run_id:040d}", conclusion="failure")
                for run_id in range(1, 400)]
        fake = FakeGitHub(runs, {run["id"]: [_job("E2E (1/8)", "failure", "Run tests")] for run in runs})
        reserve, shared = 100, {"remaining": 160}

        class SharedQuota:
            usage = types.SimpleNamespace(total=0)
            reader = types.SimpleNamespace(low=lambda floor: shared["remaining"] < floor)

            def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
                shared["remaining"] -= 1
                self.usage.total += 1
                return fake.request(method, path, body)

        reserved = ci_stats._Reserved(SharedQuota(), reserve)  # type: ignore[arg-type]
        records, gaps = collect_day(reserved, REPO, DAY, datetime(2026, 12, 18, 6, tzinfo=UTC),
                                    ci_stats.JOB_READS["app"], ci_stats.CLASS_READS["app"])
        self.assertTrue(reserved.reached)
        # Another workflow reading with the same quota still has the reserve, less the last request.
        self.assertEqual(shared["remaining"], reserve - 1)
        # The day keeps the runs read before the reserve; the rest are gaps.
        self.assertEqual(len(records), len(runs))
        self.assertTrue(any(record["jobs"] for record in records))
        self.assertGreater(gaps["unread"], 0)
        self.assertFalse(ci_stats.is_complete(gaps))

    def test_collection_stops_when_the_reading_time_is_over(self):
        runs = [_run(run_id, "e2e-gate.yml", f"2026-12-16T{run_id % 24:02d}:{run_id % 60:02d}:00Z",
                     head_sha=f"{run_id:040d}", conclusion="failure")
                for run_id in range(1, 50)]
        fake = FakeGitHub(runs, {run["id"]: [_job("E2E (1/8)", "failure", "Run tests")] for run in runs})
        now = {"seconds": 0.0}

        class Slow:
            usage = types.SimpleNamespace(total=0)
            reader = types.SimpleNamespace(low=lambda floor: False)

            def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
                now["seconds"] += 1
                self.usage.total += 1
                return fake.request(method, path, body)

        sent_before_deadline = 30
        reserved = ci_stats._Reserved(Slow(), 100, deadline=sent_before_deadline,  # type: ignore[arg-type]
                                      clock=lambda: now["seconds"])
        records, gaps = collect_day(reserved, REPO, DAY, datetime(2026, 12, 18, 6, tzinfo=UTC),
                                    ci_stats.JOB_READS["app"], ci_stats.CLASS_READS["app"])
        self.assertEqual(reserved.reached, "reading time over")
        self.assertEqual(reserved.usage.total, sent_before_deadline)
        self.assertEqual(len(records), len(runs))
        self.assertTrue(any(record["jobs"] for record in records))
        self.assertGreater(gaps["unread"], 0)

    def test_the_time_limit_during_advisory_reads_keeps_every_gate_class(self):
        gates = [_run(run_id, "e2e-gate.yml", f"2026-12-16T10:{run_id:02d}:00Z", head_sha=f"{run_id:040d}",
                      conclusion="failure" if run_id % 2 else "cancelled") for run_id in range(1, 9)]
        advisory = [_run(run_id, "codeql.yml", f"2026-12-16T09:{run_id - 100:02d}:00Z")
                    for run_id in range(100, 110)]
        fake = FakeGitHub(gates + advisory, {run["id"]: [_job("E2E (1/8)", "failure", "Run tests")]
                                             for run in gates + advisory})
        advisory_ids = {str(run["id"]) for run in advisory}
        now = {"seconds": 0.0}

        class Clock:
            usage = types.SimpleNamespace(total=0)
            reader = types.SimpleNamespace(low=lambda floor: False)

            def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
                parts = path.split("?")[0].split("/")
                if "jobs" in parts and advisory_ids & set(parts):
                    now["seconds"] = 60.0
                self.usage.total += 1
                return fake.request(method, path, body)

        reserved = ci_stats._Reserved(Clock(), 100, deadline=30, clock=lambda: now["seconds"])  # type: ignore[arg-type]
        records, gaps = collect_day(reserved, REPO, DAY, datetime(2026, 12, 18, 6, tzinfo=UTC),
                                    ci_stats.JOB_READS["app"], ci_stats.CLASS_READS["app"])
        self.assertEqual(reserved.reached, "reading time over")
        by_id = {record["id"]: record for record in records}
        self.assertTrue(all(by_id[run["id"]].get("class") for run in gates))
        self.assertTrue(all(by_id[run["id"]].get("jobs") for run in gates))
        self.assertEqual(gaps["unread"], len(advisory) - 1)

    def test_a_run_listing_cut_short_by_the_reserve_stores_no_day(self):
        class Low:
            usage = types.SimpleNamespace(total=0)
            reader = types.SimpleNamespace(low=lambda floor: True)

            def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
                raise AssertionError(path)

        with self.assertRaises(ci_stats.Stopped):
            collect_day(ci_stats._Reserved(Low(), 100), REPO, DAY,  # type: ignore[arg-type]
                        datetime(2026, 12, 18, 6, tzinfo=UTC), 10, 10)

    def test_a_run_listing_cut_short_by_the_time_limit_stores_no_day(self):
        class Fast:
            usage = types.SimpleNamespace(total=0)
            reader = types.SimpleNamespace(low=lambda floor: False)

            def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
                raise AssertionError(path)

        reserved = ci_stats._Reserved(Fast(), 100, deadline=10, clock=lambda: 10.0)  # type: ignore[arg-type]
        with self.assertRaises(ci_stats.Stopped):
            collect_day(reserved, REPO, DAY, datetime(2026, 12, 18, 6, tzinfo=UTC), 10, 10)
        self.assertEqual(reserved.reached, "reading time over")

    def test_a_quota_reserve_keeps_the_days_already_collected(self):
        # (call that meets the reserve, whether it was still listing runs, days stored)
        for stop_at, listing, kept in ((2, True, ["2026-12-10.json"]), (1, True, []),
                                       (2, False, ["2026-12-09.json", "2026-12-10.json"])):
            calls: list[date] = []

            def collect(client, repo, day, now, reads, class_reads, calls=calls, stop_at=stop_at,
                        listing=listing):
                calls.append(day)
                if len(calls) == stop_at:
                    if listing:
                        raise ci_stats.Stopped("GET", "actions/runs", "API quota at its reserve")
                    client.reached = "API quota at its reserve"
                return [], NO_GAPS

            with self.subTest(stop_at=stop_at, listing=listing), tempfile.TemporaryDirectory() as out, \
                    mock.patch.object(ci_stats, "collect_day", collect), \
                    mock.patch.object(ci_stats.GitHubClient, "from_env", return_value=mock.Mock(usage={})), \
                    mock.patch.object(ci_stats.github_api, "emit_usage"), \
                    mock.patch.dict(os.environ, {"GITHUB_REPOSITORY": REPO, "GITHUB_TOKEN": "x"}), \
                    redirect_stdout(io.StringIO()) as printed:
                self.assertEqual(ci_stats.main(["collect", "--out", out, "--day", "2026-12-10", "--days", "3"]), 0)
                self.assertEqual(sorted(path.name for path in Path(out).rglob("*.json")), kept)
                self.assertEqual(len(calls), stop_at)
                self.assertIn("API quota at its reserve", printed.getvalue())

    def test_a_spent_quota_keeps_the_days_already_collected(self):
        calls = []

        def collect(client, repo, day, now, reads, class_reads):
            calls.append(day)
            if len(calls) == 2:
                raise ApiError(403, "GET", "actions/runs", "rate limit", kind="primary-rate-limit")
            return [], NO_GAPS

        with tempfile.TemporaryDirectory() as out, \
                mock.patch.object(ci_stats, "collect_day", collect), \
                mock.patch.object(ci_stats.GitHubClient, "from_env", return_value=mock.Mock(usage={})), \
                mock.patch.object(ci_stats.github_api, "emit_usage"), \
                mock.patch.dict(os.environ, {"GITHUB_REPOSITORY": REPO, "GITHUB_TOKEN": "x"}), \
                redirect_stdout(io.StringIO()) as printed:
            self.assertEqual(ci_stats.main(["collect", "--out", out, "--day", "2026-12-10", "--days", "3"]), 0)
            self.assertEqual(sorted(path.name for path in Path(out).rglob("*.json")), ["2026-12-10.json"])
        self.assertEqual(calls, [date(2026, 12, 10), date(2026, 12, 9)])
        self.assertIn("API quota spent at 2026-12-09", printed.getvalue())

    def test_stored_days_are_skipped(self):
        stored = {day_paths(date(2026, 12, 15))[0]}
        self.assertEqual(days_to_collect(DAY, 3, stored), [DAY, date(2026, 12, 14)])


class WorkflowTests(unittest.TestCase):
    def setUp(self) -> None:
        self.flow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
        self.flow["on"] = self.flow.pop(True)

    def test_only_the_store_job_writes_and_it_runs_no_repository_code(self):
        collect, store = self.flow["jobs"]["collect"], self.flow["jobs"]["store"]
        self.assertEqual(self.flow["permissions"], {})
        self.assertEqual(collect["permissions"], {"contents": "read", "actions": "read"})
        self.assertEqual(store["permissions"], {"contents": "write"})
        uses = [str(step["uses"]) for step in store["steps"] if "uses" in step]
        self.assertEqual([ref.split("@")[0] for ref in uses], ["actions/download-artifact"])
        script = "\n".join(str(step.get("run", "")) for step in store["steps"])
        for repository_code in ("python", "scripts/", ".github/", "./"):
            self.assertNotIn(repository_code, script)
        self.assertEqual([line.strip() for line in script.splitlines() if line.strip().startswith("cp ")],
                         ['cp -R --no-clobber "$RUNNER_TEMP/ci-stats/." .'])
        self.assertIn("git checkout --quiet --orphan next", script)
        self.assertIn('--force-with-lease="refs/heads/${DATA_BRANCH}:${lease}"', script)
        # No credential in a remote URL: gh's credential helper gives Git the token.
        self.assertIn("gh auth setup-git", script)
        self.assertIn('url="https://github.com/${GITHUB_REPOSITORY}.git"', script)
        self.assertNotIn("GH_TOKEN}", script)
        self.assertNotIn("@github.com", script)

    def test_the_store_job_runs_for_new_or_expired_days(self):
        collect, store = self.flow["jobs"]["collect"], self.flow["jobs"]["store"]
        listing = next(step for step in collect["steps"] if step.get("name") == "List the days the data branch holds")
        self.assertEqual(listing["id"], "stored")
        self.assertEqual(collect["outputs"]["expired"], "${{ steps.stored.outputs.expired }}")
        self.assertEqual(store["if"],
                         "${{ needs.collect.outputs.new == 'true' || needs.collect.outputs.expired == 'true' }}")
        download = next(step for step in store["steps"] if step.get("name") == "Download the new days")
        self.assertEqual(download["if"], "${{ needs.collect.outputs.new == 'true' }}")

    def test_the_branch_keeps_the_collector_retention(self):
        self.assertEqual(self.flow["env"]["RETAIN_DAYS"], str(ci_stats.RETAIN_DAYS))
        with self.assertRaises(SystemExit):
            ci_stats.main(["collect", "--out", "/nonexistent", "--day", "2000-01-01",
                           "--days", str(ci_stats.RETAIN_DAYS + 1)])

    def test_it_runs_nightly_and_by_hand_on_master_only(self):
        self.assertEqual(set(self.flow["on"]), {"schedule", "workflow_dispatch"})
        self.assertIn("github.ref == 'refs/heads/master'", self.flow["jobs"]["collect"]["if"])
        runs = " ".join(str(step.get("run", "")) for step in self.flow["jobs"]["collect"]["steps"])
        self.assertIn('--stored "$RUNNER_TEMP/stored.txt"', runs)

    def test_the_site_is_built_without_write_access(self):
        site = self.flow["jobs"]["site"]
        self.assertEqual(site["permissions"], {"contents": "read", "packages": "read"})
        self.assertEqual(site["needs"], ["collect", "store"])
        # A night with no new day skips store and still publishes.
        self.assertEqual(site["if"], "${{ !cancelled() && needs.collect.result == 'success' && needs.store.result != 'failure' }}")
        runs = " ".join(str(step.get("run", "")) for step in site["steps"])
        self.assertIn('--days "$RETAIN_DAYS"', runs)

    def test_a_built_site_deploys_when_store_was_skipped(self):
        deploy = self.flow["jobs"]["deploy"]
        self.assertEqual(deploy["needs"], "site")
        self.assertEqual(deploy["if"], "${{ !cancelled() && needs.site.result == 'success' }}")

    def test_the_bookkeeping_workflows_exist(self):
        for name in ci_stats.BOOKKEEPING:
            self.assertTrue((ROOT / ".github/workflows" / name).is_file(), name)



def _step_script(job: str, name: str) -> str:
    flow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    return next(str(step["run"]) for step in flow["jobs"][job]["steps"] if step.get("name") == name)


def _gnu_store_tools() -> bool:
    """The workflow steps run on Ubuntu: they need GNU ``date -d`` and ``cp --no-clobber``."""
    with tempfile.TemporaryDirectory() as folder:
        source, target = Path(folder, "source"), Path(folder, "target")
        source.mkdir()
        checks = (["date", "-u", "-d", "-90 days", "+%F"], ["cp", "-R", "--no-clobber", f"{source}/.", str(target)])
        try:
            return all(subprocess.run(argv, capture_output=True, check=False).returncode == 0 for argv in checks)
        except OSError:
            return False


_STORE_TOOLS = bool(shutil.which("git") and shutil.which("bash")) and _gnu_store_tools()


class StoreToolProbeTests(unittest.TestCase):
    def test_a_missing_or_limited_tool_skips_the_store_tests(self):
        with mock.patch.object(subprocess, "run", side_effect=FileNotFoundError(2, "No such file", "date")):
            self.assertFalse(_gnu_store_tools())
        with mock.patch.object(subprocess, "run", return_value=subprocess.CompletedProcess(["date"], 1)):
            self.assertFalse(_gnu_store_tools())


@unittest.skipUnless(shutil.which("git") and shutil.which("bash"), "needs git and bash")
class DataBranchScriptTests(unittest.TestCase):
    """The workflow's own shell steps against a local bare repository that stands in for GitHub."""

    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        # No inherited GIT_* (GIT_INDEX_FILE, GIT_DIR) or user/system config may reach the fixture.
        self.git_env = {
            **{key: value for key, value in os.environ.items() if not key.startswith("GIT_")},
            "HOME": str(self.root), "XDG_CONFIG_HOME": str(self.root / "xdg"), "GIT_CONFIG_NOSYSTEM": "1",
        }
        self.remote = self.root / "remote.git"
        self._git(self.root, "init", "--quiet", "--bare", str(self.remote))
        today = datetime.now(UTC).date()
        self.kept = [today - timedelta(days=3), today - timedelta(days=2)]
        self.new = today - timedelta(days=1)
        seed = self.root / "seed"
        self._git(self.root, "init", "--quiet", str(seed))
        for day in self.kept:
            self._write(seed, day)
        self._git(seed, "add", "--all")
        self._git(seed, "commit", "--quiet", "-m", "days")
        self._git(seed, "push", "--quiet", str(self.remote), "HEAD:refs/heads/ci-stats")
        decoy = self.root / "decoy"
        self._git(self.root, "init", "--quiet", str(decoy))
        (decoy / "README").write_text("unrelated\n", encoding="utf-8")
        self._git(decoy, "add", "--all")
        self._git(decoy, "commit", "--quiet", "-m", "unrelated")
        self._git(decoy, "push", "--quiet", str(self.remote), "HEAD:refs/tags/ci-stats",
                  "HEAD:refs/heads/agent/ci-stats")
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        (bin_dir / "gh").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        (bin_dir / "gh").chmod(0o755)
        self.temp = self.root / "runner"
        self.temp.mkdir()
        self.env = {
            **self.git_env,
            "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}", "RUNNER_TEMP": str(self.temp),
            "DATA_BRANCH": "ci-stats", "RETAIN_DAYS": str(ci_stats.RETAIN_DAYS), "GITHUB_RUN_ID": "1",
            "GITHUB_REPOSITORY": REPO, "GITHUB_OUTPUT": str(self.temp / "output.txt"),
            "GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": f"url.{self.remote.as_uri()}.insteadOf",
            "GIT_CONFIG_VALUE_0": f"https://github.com/{REPO}.git",
        }

    def _git(self, cwd: Path, *args: str) -> str:
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args],
                              cwd=cwd, env=self.git_env, check=True, capture_output=True, text=True).stdout

    @staticmethod
    def _write(root: Path, day: date) -> None:
        for path in day_paths(day):
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            (root / path).write_text(day.isoformat(), encoding="utf-8")

    def _run(self, script: str, cwd: Path) -> str:
        done = subprocess.run(["bash", "-c", script], cwd=cwd, env=self.env, capture_output=True, text=True,
                              timeout=60, check=False)
        if done.returncode:
            self.fail(f"step exited {done.returncode}\n{done.stdout}\n{done.stderr}")
        return done.stdout

    def _branch_files(self) -> list[str]:
        return sorted(self._git(self.root, "--git-dir", str(self.remote), "ls-tree", "-r", "--name-only",
                                "refs/heads/ci-stats").split())

    @staticmethod
    def _paths(days: list[date]) -> list[str]:
        return sorted(path for day in days for path in day_paths(day))

    @unittest.skipUnless(_STORE_TOOLS, "the workflow steps need GNU date and cp, as on Ubuntu runners")
    def test_the_listing_reads_the_branch_not_a_tag_of_the_same_name(self):
        work = self.root / "checkout"
        self._git(self.root, "init", "--quiet", str(work))
        self._git(work, "remote", "add", "origin", self.remote.as_uri())
        self._run(_step_script("collect", "List the days the data branch holds"), work)
        stored = (self.temp / "stored.txt").read_text(encoding="utf-8").split()
        self.assertEqual(sorted(stored), sorted(path for day in self.kept for path in day_paths(day)))
        self.assertEqual((self.temp / "output.txt").read_text(encoding="utf-8"), "expired=false\n")

    def _add_to_branch(self, day: date) -> None:
        clone = self.root / f"add-{day}"
        self._git(self.root, "clone", "--quiet", "--branch", "ci-stats", self.remote.as_uri(), str(clone))
        self._write(clone, day)
        self._git(clone, "add", "--all")
        self._git(clone, "commit", "--quiet", "-m", "old")
        self._git(clone, "push", "--quiet", "origin", "HEAD:refs/heads/ci-stats")

    def _site(self, *, expect_failure: bool = False) -> dict[str, Any]:
        work = self.root / "site-checkout"
        self._git(self.root, "init", "--quiet", str(work))
        self._git(work, "remote", "add", "origin", f"https://github.com/{REPO}.git")
        (work / "scripts").symlink_to(ROOT / "scripts")
        script = _step_script("site", "Build the site from the data branch")
        done = subprocess.run(["bash", "-c", script], cwd=work, env=self.env, capture_output=True, text=True,
                              timeout=60, check=False)
        if expect_failure:
            self.assertNotEqual(done.returncode, 0)
            return {}
        if done.returncode:
            self.fail(f"step exited {done.returncode}\n{done.stdout}\n{done.stderr}")
        return json.loads((self.temp / "site" / "data.json").read_text(encoding="utf-8"))

    def _replace_branch(self, days: list[date]) -> None:
        clone = self.root / "real"
        self._git(self.root, "clone", "--quiet", "--branch", "ci-stats", self.remote.as_uri(), str(clone))
        self._git(clone, "rm", "--quiet", "-r", "runs", "rollups")
        for day in days:
            write_day(clone, day, [], NO_GAPS)
        self._git(clone, "add", "--all")
        self._git(clone, "commit", "--quiet", "--allow-empty", "-m", "real days")
        self._git(clone, "push", "--quiet", "origin", "HEAD:refs/heads/ci-stats")

    def test_the_site_reads_the_branch_not_a_tag_of_the_same_name(self):
        self._replace_branch(self.kept)
        self.assertEqual(self._site()["stored_days"], 2)

    def test_the_site_shows_no_days_once_the_last_day_is_pruned(self):
        self._replace_branch([])
        self.assertEqual(self._site()["stored_days"], 0)

    def test_the_site_shows_no_days_before_the_first_store(self):
        self._git(self.root, "--git-dir", str(self.remote), "update-ref", "-d", "refs/heads/ci-stats")
        self.assertEqual(self._site()["stored_days"], 0)

    def test_an_unreachable_data_branch_fails_the_site(self):
        self.env["GIT_CONFIG_KEY_0"] = f"url.{(self.root / 'missing.git').as_uri()}.insteadOf"
        self._site(expect_failure=True)

    @unittest.skipUnless(_STORE_TOOLS, "the workflow steps need GNU date and cp, as on Ubuntu runners")
    def test_the_listing_reports_expired_days(self):
        self._add_to_branch(self.kept[0] - timedelta(days=ci_stats.RETAIN_DAYS))
        work = self.root / "checkout"
        self._git(self.root, "init", "--quiet", str(work))
        self._git(work, "remote", "add", "origin", self.remote.as_uri())
        self._run(_step_script("collect", "List the days the data branch holds"), work)
        self.assertEqual((self.temp / "output.txt").read_text(encoding="utf-8"), "expired=true\n")

    @unittest.skipUnless(_STORE_TOOLS, "the workflow steps need GNU date and cp, as on Ubuntu runners")
    def test_the_store_keeps_the_branch_days_beside_a_tag_and_a_branch_of_similar_name(self):
        self._write(self.temp / "ci-stats", self.new)
        self._run(_step_script("store", "Replace the branch with one commit of the kept days"), self.root)
        self.assertEqual(self._branch_files(), self._paths([*self.kept, self.new]))
        self.assertEqual(self._git(self.root, "--git-dir", str(self.remote), "rev-list", "--count",
                                   "refs/heads/ci-stats").strip(), "1")

    @unittest.skipUnless(_STORE_TOOLS, "the workflow steps need GNU date and cp, as on Ubuntu runners")
    def test_a_night_without_new_days_still_drops_expired_days(self):
        self._add_to_branch(self.kept[0] - timedelta(days=ci_stats.RETAIN_DAYS))
        self._run(_step_script("store", "Replace the branch with one commit of the kept days"), self.root)
        self.assertEqual(self._branch_files(), self._paths(self.kept))

    @unittest.skipUnless(_STORE_TOOLS, "the workflow steps need GNU date and cp, as on Ubuntu runners")
    def test_pruning_the_last_day_leaves_an_empty_branch(self):
        clone = self.root / "only-old"
        self._git(self.root, "clone", "--quiet", "--branch", "ci-stats", self.remote.as_uri(), str(clone))
        self._git(clone, "rm", "--quiet", "-r", "runs", "rollups")
        self._write(clone, self.kept[0] - timedelta(days=ci_stats.RETAIN_DAYS))
        self._git(clone, "add", "--all")
        self._git(clone, "commit", "--quiet", "-m", "old only")
        self._git(clone, "push", "--quiet", "origin", "HEAD:refs/heads/ci-stats")
        self._run(_step_script("store", "Replace the branch with one commit of the kept days"), self.root)
        self.assertEqual(self._branch_files(), [])
        # A retry after a push whose answer was lost finds the empty branch.
        output = self._run(_step_script("store", "Replace the branch with one commit of the kept days"), self.root)
        self.assertIn("already holds exactly the kept days", output)

    @unittest.skipUnless(_STORE_TOOLS, "the workflow steps need GNU date and cp, as on Ubuntu runners")
    def test_an_unchanged_branch_is_not_pushed_again(self):
        head = self._git(self.root, "--git-dir", str(self.remote), "rev-parse", "refs/heads/ci-stats")
        output = self._run(_step_script("store", "Replace the branch with one commit of the kept days"), self.root)
        self.assertIn("already holds exactly the kept days", output)
        self.assertEqual(self._git(self.root, "--git-dir", str(self.remote), "rev-parse", "refs/heads/ci-stats"),
                         head)

    @unittest.skipUnless(_STORE_TOOLS, "the workflow steps need GNU date and cp, as on Ubuntu runners")
    def test_the_first_store_creates_the_branch(self):
        self._git(self.root, "--git-dir", str(self.remote), "update-ref", "-d", "refs/heads/ci-stats")
        self._write(self.temp / "ci-stats", self.new)
        self._run(_step_script("store", "Replace the branch with one commit of the kept days"), self.root)
        self.assertEqual(self._branch_files(), self._paths([self.new]))

    @unittest.skipUnless(_STORE_TOOLS, "the workflow steps need GNU date and cp, as on Ubuntu runners")
    def test_a_branch_that_moves_before_the_push_is_read_again(self):
        moved = self.root / "moved"
        self._git(self.root, "clone", "--quiet", "--branch", "ci-stats", self.remote.as_uri(), str(moved))
        late = self.kept[0] - timedelta(days=1)
        self._write(moved, late)
        self._git(moved, "add", "--all")
        self._git(moved, "commit", "--quiet", "-m", "late")
        self._git(moved, "push", "--quiet", "origin", "HEAD:refs/heads/moved")
        # The first push of the step moves the branch first, as a concurrent writer would.
        real_git = shutil.which("git")
        shim = self.root / "bin" / "git"
        shim.write_text(
            "#!/bin/sh\n"
            f'if [ "$1" = push ] && [ ! -e "{self.root}/moved.done" ]; then\n'
            f'  : > "{self.root}/moved.done"\n'
            f'  "{real_git}" --git-dir "{self.remote}" update-ref refs/heads/ci-stats refs/heads/moved\n'
            "fi\n"
            f'exec "{real_git}" "$@"\n', encoding="utf-8")
        shim.chmod(0o755)
        self._write(self.temp / "ci-stats", self.new)
        output = self._run(_step_script("store", "Replace the branch with one commit of the kept days"), self.root)
        self.assertIn("Push refused (attempt 1)", output)
        self.assertEqual(self._branch_files(), self._paths([late, *self.kept, self.new]))


    @unittest.skipUnless(_STORE_TOOLS, "the workflow steps need GNU date and cp, as on Ubuntu runners")
    def test_the_fixture_leaves_the_callers_index_alone(self):
        caller = self.root / "caller"
        subprocess.run(["git", "init", "--quiet", str(caller)], env=self.git_env, check=True, capture_output=True)
        (caller / "staged").write_text("staged\n", encoding="utf-8")
        subprocess.run(["git", "add", "staged"], cwd=caller, env=self.git_env, check=True, capture_output=True)
        index = caller / ".git" / "index"
        before = index.read_bytes()
        inherited = {"GIT_INDEX_FILE": str(index), "GIT_DIR": str(caller / ".git"),
                     "GIT_CONFIG_PARAMETERS": "'commit.gpgsign=true'"}
        with mock.patch.dict(os.environ, inherited):
            fixture = DataBranchScriptTests("test_the_listing_reads_the_branch_not_a_tag_of_the_same_name")
            fixture.setUp()
            try:
                fixture.test_the_listing_reads_the_branch_not_a_tag_of_the_same_name()
            finally:
                fixture.doCleanups()
        self.assertEqual(index.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
