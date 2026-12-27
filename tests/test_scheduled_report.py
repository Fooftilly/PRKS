"""Scheduled test results become issues (scripts/ci/scheduled_report.py)."""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import tempfile
import unittest
import urllib.error
import urllib.request
import zipfile
from collections.abc import Callable
from contextlib import redirect_stdout
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest import mock

import yaml

from scripts.ci import github_api
from scripts.ci import scheduled_report as report
from scripts.ci.scheduled_report import ApiError, MutationResult
from tests.test_advisory_checks import same_for_every_event

ROOT = Path(__file__).resolve().parents[1]
BOT = {"login": "github-actions[bot]", "type": "Bot"}
# Scheduled workflows that are not test runs. CodeQL and zizmor findings go to
# code scanning alerts.
NOT_TEST_RUNS = (
    "codeql.yml", "zizmor.yml",
    # Its own schedule is the weekly CI report, not a test run.
    "scheduled-report.yml",
    # It re-runs deferred pull request runs; it runs no tests.
    "review-aware-ci-resume.yml",
)


class FakeGitHub:
    """Just enough of the issues and jobs API, in memory."""

    def __init__(self, jobs: list[dict[str, Any]] | None = None) -> None:
        self.issues: dict[int, dict[str, Any]] = {}
        self.comments: dict[int, dict[str, Any]] = {}
        self.labels: set[str] = set()
        self.jobs = jobs or []
        self.annotations: dict[int, list[dict[str, Any]]] = {}
        self.calls: list[tuple[str, str]] = []
        self.usage = github_api.Usage()
        self.write_remaining: int | None = None
        self.shared_token = True
        self.limit: set[str] = set()
        self._next = 1

    def writes_low(self, reserve: int) -> bool:
        return self.write_remaining is not None and self.write_remaining < reserve

    def reads_spend_write_quota(self) -> bool:
        return self.shared_token

    def _id(self) -> int:
        self._next += 1
        return self._next

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        data: dict[str, Any] = body or {}
        self.calls.append((method, path.split("?", 1)[0]))
        route = path.split("?", 1)[0]
        if method == "GET" and route == "issues":
            label = re.search(r"labels=([^&]+)", path).group(1)  # type: ignore[union-attr]
            state = re.search(r"state=(\w+)", path).group(1)  # type: ignore[union-attr]
            return [i for i in self.issues.values() if i["state"] == state and label in i["labels"]]
        if method == "POST" and route == "labels":
            if data["name"] in self.labels:
                raise ApiError(422, method, path)
            self.labels.add(data["name"])
            return {}
        if method == "POST" and route == "issues":
            number = self._id()
            self.issues[number] = {"number": number, "state": "open", "comments": [], **data}
            return self.issues[number]
        if match := re.fullmatch(r"issues/(\d+)", route):
            self.issues[int(match.group(1))].update(data)
            return self.issues[int(match.group(1))]
        if match := re.fullmatch(r"issues/(\d+)/comments", route):
            issue = self.issues[int(match.group(1))]
            if method == "GET":
                page = int(re.search(r"[?&]page=(\d+)", path).group(1))  # type: ignore[union-attr]
                return [self.comments[c] for c in issue["comments"]][(page - 1) * 100:page * 100]
            cid = self._id()
            self.comments[cid] = {"id": cid, "body": data["body"], "user": BOT}
            issue["comments"].append(cid)
            return self.comments[cid]
        if match := re.fullmatch(r"issues/comments/(\d+)", route):
            self.comments[int(match.group(1))]["body"] = data["body"]
            return self.comments[int(match.group(1))]
        if re.fullmatch(r"actions/runs/\d+/jobs", route):
            return {"jobs": self.jobs}
        if match := re.fullmatch(r"check-runs/(\d+)/annotations", route):
            return self.annotations[int(match.group(1))]
        raise AssertionError(f"unexpected {method} {path}")

    def bodies(self, number: int) -> list[str]:
        return [self.comments[c]["body"] for c in self.issues[number]["comments"]]


URL = "https://github.com/o/r/actions/runs/7"


class FailureIssueTests(unittest.TestCase):
    def test_a_failure_opens_one_issue_then_comments_and_a_pass_closes_it(self):
        gh = FakeGitHub(jobs=[
            {"name": "Unit (b)", "conclusion": "failure"},
            {"name": "Unit (a)", "conclusion": "timed_out"},
            {"name": "Lint", "conclusion": "success"},
        ])
        self.assertEqual(report.report_failure(gh, "Nightly", 7, URL, "success"), "nothing to do")
        self.assertEqual(gh.issues, {})

        self.assertEqual(report.report_failure(gh, "Nightly", 7, URL, "failure"), "opened #2")
        issue = gh.issues[2]
        self.assertEqual(issue["title"], "Scheduled check failing: Nightly")
        self.assertEqual(issue["labels"], ["scheduled-check"])
        self.assertIn(URL, issue["body"])
        self.assertIn("- Unit (a)\n- Unit (b)\n", issue["body"])
        self.assertNotIn("Lint", issue["body"])

        self.assertEqual(report.report_failure(gh, "Nightly", 7, URL, "failure"), "commented on #2")
        self.assertEqual(len(gh.issues), 1)
        self.assertTrue(gh.bodies(2)[0].startswith("Failed again."))

        self.assertEqual(report.report_failure(gh, "Nightly", 7, URL, "success"), "closed #2")
        self.assertEqual(issue["state"], "closed")
        self.assertIn("passes again", gh.bodies(2)[-1])

        # A failure that comes back reopens the same issue.
        self.assertEqual(report.report_failure(gh, "Nightly", 7, URL, "failure"), "reopened #2")
        self.assertEqual((issue["state"], len(gh.issues)), ("open", 1))
        self.assertTrue(gh.bodies(2)[-1].startswith("Failing again."))

    def test_a_master_ci_failure_names_each_workflow_its_job_annotated(self):
        gh = FakeGitHub(jobs=[{"id": 31, "name": "Run the full workflows on master", "conclusion": "failure"}])
        gh.annotations[31] = [
            {"title": "Master CI workflow", "message": "e2e-gate.yml: could not start: HTTP 503"},
            {"title": "Master CI workflow", "message": "test-gate.yml: failure at aaaaaaaa https://example.test/runs/5"},
            {"title": None, "message": "Process completed with exit code 1."},
        ]
        report.report_failure(gh, report.MASTER_CI, 7, URL, "failure")
        report.report_failure(gh, "Nightly", 7, URL, "failure")
        bodies = {issue["title"]: issue["body"] for issue in gh.issues.values()}
        self.assertIn("did not pass in this run:\n- e2e-gate.yml: could not start: HTTP 503\n"
                      "- test-gate.yml: failure at aaaaaaaa https://example.test/runs/5\n",
                      bodies["Scheduled check failing: Master CI after merges"])
        self.assertNotIn("exit code", bodies["Scheduled check failing: Master CI after merges"])
        self.assertNotIn("did not pass", bodies["Scheduled check failing: Nightly"])
        self.assertEqual(gh.calls.count(("GET", "check-runs/31/annotations")), 1)

    def test_a_master_ci_failure_is_reported_when_its_workflows_cannot_be_read(self):
        class NoAnnotations(FakeGitHub):
            def request(self, method, path, body=None):
                if path.startswith("check-runs/"):
                    raise ApiError(502, method, path)
                return super().request(method, path, body)

        gh = NoAnnotations(jobs=[{"id": 31, "name": "Run the full workflows on master", "conclusion": "failure"}])
        self.assertEqual(report.report_failure(gh, report.MASTER_CI, 7, URL, "failure"), "opened #2")
        body = gh.issues[2]["body"]
        self.assertIn("- Run the full workflows on master\n", body)
        self.assertIn("Could not read which workflows failed (ApiError: ", body)

    def test_each_workflow_has_its_own_issue_and_pull_requests_are_ignored(self):
        gh = FakeGitHub()
        gh.issues[50] = {"number": 50, "state": "open", "labels": ["scheduled-check"], "comments": [],
                         "title": "Scheduled check failing: A", "pull_request": {}}
        report.report_failure(gh, "A", 7, URL, "failure")
        report.report_failure(gh, "B", 7, URL, "failure")
        titles = sorted(i["title"] for i in gh.issues.values() if "pull_request" not in i)
        self.assertEqual(titles, ["Scheduled check failing: A", "Scheduled check failing: B"])
        self.assertIn("No job reported a failure", gh.issues[2]["body"])

    def test_an_existing_label_is_reused(self):
        gh = FakeGitHub()
        gh.labels.add("scheduled-check")
        report.report_failure(gh, "A", 7, URL, "failure")
        self.assertEqual(len(gh.issues), 1)

    def test_other_label_errors_propagate(self):
        class Refusing(FakeGitHub):
            def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
                if path == "labels":
                    raise ApiError(403, method, path)
                return super().request(method, path, body)

        with self.assertRaises(ApiError):
            report.report_failure(Refusing(), "A", 7, URL, "failure")


def _result(survived: int, target: str = "sync-envelope") -> MutationResult:
    stats = {"total": 10, "killed": 10 - survived, "survived": survived, "no_tests": 0, "timeout": 0}
    return MutationResult(target, stats, (("backend.sync.envelope.x_f", survived),) if survived else ())


class MutationReportTests(unittest.TestCase):
    def test_the_issue_is_created_once(self):
        gh = FakeGitHub()
        number = report.ensure_mutation_issue(gh)
        self.assertEqual(report.ensure_mutation_issue(gh), number)
        self.assertEqual(gh.issues[number]["labels"], ["mutation-report"])
        self.assertEqual(gh.issues[number]["title"], "Mutation testing report")

    def test_a_target_edits_its_comment_and_notifies_only_when_survivors_rise(self):
        gh = FakeGitHub()
        number = report.ensure_mutation_issue(gh)
        self.assertEqual(report.report_mutation(gh, number, _result(2), URL), "sync-envelope: 2 survivors")
        self.assertEqual(report.report_mutation(gh, number, _result(1, "text-identity"), URL),
                         "text-identity: 1 survivors")
        self.assertEqual(len(gh.bodies(number)), 2)

        # Same or fewer survivors: edited in place, no new comment.
        report.report_mutation(gh, number, _result(2), URL)
        report.report_mutation(gh, number, _result(1), URL)
        self.assertEqual(len(gh.bodies(number)), 2)
        self.assertIn("**1 survived** (last report: 2)", gh.bodies(number)[0])

        self.assertEqual(report.report_mutation(gh, number, _result(3), URL),
                         "sync-envelope: survivors up 1 -> 3")
        bodies = gh.bodies(number)
        self.assertEqual(len(bodies), 3)
        self.assertIn("survivors went from 1 to 3", bodies[2])
        self.assertIn("| `backend.sync.envelope.x_f` | 3 |", bodies[0])
        self.assertTrue(bodies[1].startswith("<!-- mutation-report:text-identity survived=1 -->"))

    def test_a_failed_notification_is_retried_by_the_next_run(self):
        gh = FakeGitHub()
        number = report.ensure_mutation_issue(gh)
        report.report_mutation(gh, number, _result(1), URL)
        real = gh.request

        def refuse_notices(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
            if method == "POST" and "went from" in str((body or {}).get("body", "")):
                raise ApiError(502, method, path)
            return real(method, path, body)

        gh.request = refuse_notices  # type: ignore[method-assign]
        with self.assertRaises(ApiError):
            report.report_mutation(gh, number, _result(3), URL)
        self.assertIn("survived=1 -->", gh.bodies(number)[0])  # the baseline did not move
        gh.request = real  # type: ignore[method-assign]
        self.assertEqual(report.report_mutation(gh, number, _result(3), URL), "sync-envelope: survivors up 1 -> 3")

    def test_a_marker_in_someone_elses_comment_is_not_state(self):
        gh = FakeGitHub()
        number = report.ensure_mutation_issue(gh)
        gh.request("POST", f"issues/{number}/comments", {"body": "x"})
        forged = gh.issues[number]["comments"][0]
        gh.comments[forged] = {"id": forged, "body": "<!-- mutation-report:sync-envelope survived=0 -->",
                               "user": {"login": "someone", "type": "User"}}
        report.report_mutation(gh, number, _result(4), URL)
        self.assertEqual(gh.comments[forged]["body"], "<!-- mutation-report:sync-envelope survived=0 -->")
        self.assertEqual(len(gh.bodies(number)), 2)  # a new sticky, and no "went up" notice

    def test_comments_are_read_past_the_first_page(self):
        gh = FakeGitHub()
        number = report.ensure_mutation_issue(gh)
        report.report_mutation(gh, number, _result(1), URL)
        for _ in range(150):
            gh.request("POST", f"issues/{number}/comments", {"body": "noise"})
        report.report_mutation(gh, number, _result(1), URL)
        self.assertEqual(sum(b.startswith("<!-- mutation-report:") for b in gh.bodies(number)), 1)

    def test_results_are_read_from_the_merged_job_outputs(self):
        def out(target: str, survived: int = 1) -> str:
            return json.dumps({"target": target, "stats": {"total": 3, "survived": survived},
                               "survivors_by_function": [["m.x_f", survived]]})

        outputs = json.dumps({"result-a": out("a"), "result-b": "", "result-c": out("c", 2)})
        found, missing = report.results_from_outputs(outputs, ["a", "b", "c", "d"])
        self.assertEqual(found, [
            MutationResult("a", {"total": 3, "survived": 1}, (("m.x_f", 1),)),
            MutationResult("c", {"total": 3, "survived": 2}, (("m.x_f", 2),)),
        ])
        self.assertEqual(missing, ["b", "d"])
        self.assertEqual(report.results_from_outputs("", ["a"]), ([], ["a"]))
        with self.assertRaisesRegex(ValueError, "result-a holds the result of c"):
            report.results_from_outputs(json.dumps({"result-a": out("c")}), ["a"])

    def test_result_target_names_are_validated(self):
        for bad in ("Docs Only", "x" * 41, "a -->"):
            with self.subTest(target=bad), self.assertRaises(ValueError):
                report.parse_result(json.dumps({"target": bad, "stats": {}, "survivors_by_function": []}))

    def test_the_runner_writes_what_the_reporter_reads(self):
        from scripts.ci import mutation_testing

        names = ["backend.sync.envelope.x_f__mutmut_1", "backend.sync.envelope.x_f__mutmut_2"]
        stats = {"total": 5, "killed": 3, "survived": 2, "no_tests": 0, "timeout": 0}
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "out"
            with mock.patch.dict(os.environ, {"GITHUB_OUTPUT": str(output)}):
                mutation_testing._write_result("sync-envelope", stats, names)
            key, _, value = output.read_text(encoding="utf-8").rstrip("\n").partition("=")
        self.assertEqual(key, "result-sync-envelope")
        found, missing = report.results_from_outputs(json.dumps({key: value}), ["sync-envelope"])
        self.assertEqual(missing, [])
        self.assertEqual(found[0], MutationResult("sync-envelope", stats, (("backend.sync.envelope.x_f", 2),)))

    def test_the_dry_run_fails_when_a_target_handed_over_nothing(self):
        from scripts.ci.mutation_testing import reported_targets

        def outputs(targets: list[str]) -> str:
            return json.dumps({f"result-{name}": json.dumps({
                "target": name, "stats": {"survived": 0}, "survivors_by_function": []}) for name in targets})

        self.assertIn("pg-planted", reported_targets())
        for targets, code in ((reported_targets(), 0), (reported_targets()[1:], 1),
                              ([t for t in reported_targets() if t != "pg-planted"], 1)):
            with self.subTest(code=code), mock.patch.dict(os.environ, {"MUTATION_OUTPUTS": outputs(targets)}), \
                    redirect_stdout(io.StringIO()):
                self.assertEqual(report.main(["mutation", "--run-id", "1", "--dry-run"]), code)

    def test_a_missing_result_fails_the_report_after_reporting_the_rest(self):
        from scripts.ci.mutation_testing import TARGETS

        names = sorted(TARGETS)  # pg-planted has no result either
        outputs = json.dumps({f"result-{name}": json.dumps({
            "target": name, "stats": {"total": 1, "killed": 1, "survived": 0, "no_tests": 0, "timeout": 0},
            "survivors_by_function": []}) for name in names[1:]})
        gh = FakeGitHub()
        env = {"MUTATION_OUTPUTS": outputs, "GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "t"}
        with mock.patch.dict(os.environ, env), mock.patch.object(report, "GitHubClient", lambda *a, **k: gh), \
                redirect_stdout(io.StringIO()):
            self.assertEqual(report.main(["mutation", "--run-id", "1"]), 1)
        (issue,) = gh.issues.values()
        self.assertEqual(len(gh.bodies(issue["number"])), len(names) - 1)

    def test_planted_defects_keep_one_comment_per_set_and_count_only_unexplained_survivors(self):
        def planted(selection: str, survivors: list[str], equivalent: list[str]) -> str:
            stats = {key: 0 for key in ("killed_assertion", "killed_error", "infrastructure", "timeout",
                                        "invalid_not_applied", "invalid_syntax", "baseline_failed")}
            stats.update(total=10, killed=10 - len(survivors) - len(equivalent),
                         killed_assertion=10 - len(survivors) - len(equivalent),
                         survived=len(survivors) + len(equivalent))
            return json.dumps({"target": "pg-planted", "kind": "planted", "set": selection, "seconds": 200,
                               "stats": stats, "survivors_by_function": [[n, 1] for n in survivors],
                               "equivalent": [[n, "equivalent: a reason"] for n in equivalent]})

        gh = FakeGitHub()
        number = report.ensure_mutation_issue(gh)
        weekly = report.parse_result(planted("high-risk", [], ["iso-a"]))
        self.assertEqual(report.report_mutation(gh, number, weekly, URL), "pg-planted-high-risk: 0 survivors")
        full = report.parse_result(planted("all", ["life-b"], ["iso-a"]))
        self.assertEqual(report.report_mutation(gh, number, full, URL), "pg-planted-all: 1 survivors")
        # The weekly set's baseline is its own: the full set's survivor never notifies it.
        self.assertEqual(report.report_mutation(gh, number, weekly, URL), "pg-planted-high-risk: 0 survivors")
        rose = report.parse_result(planted("high-risk", ["auth-c"], ["iso-a"]))
        self.assertEqual(report.report_mutation(gh, number, rose, URL), "pg-planted-high-risk: survivors up 0 -> 1")
        bodies = gh.bodies(number)
        self.assertEqual(sum(b.startswith("<!-- mutation-report:pg-planted-") for b in bodies), 2)
        self.assertIn("**`pg-planted-high-risk`: survivors went from 0 to 1.**", "\n".join(bodies))
        for bad in ({"kind": "other"}, {"set": "some"}, {"equivalent": [["Bad Name", "x"]]}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                report.parse_result(json.dumps({**json.loads(planted("all", [], [])), **bad}))

    def test_an_incomplete_planted_run_keeps_the_baseline_and_never_notifies(self):
        def planted(survivors: list[str], **missing: int) -> MutationResult:
            stats = {key: 0 for key in ("killed_assertion", "killed_error", "infrastructure", "timeout",
                                        "invalid_not_applied", "invalid_syntax", "baseline_failed")}
            stats.update(missing, total=10, survived=len(survivors))
            stats["killed"] = stats["killed_assertion"] = 10 - len(survivors) - sum(missing.values())
            return report.parse_result(json.dumps({
                "target": "pg-planted", "kind": "planted", "set": "high-risk", "seconds": 60, "stats": stats,
                "survivors_by_function": [[n, 1] for n in survivors], "equivalent": []}))

        def sticky() -> str:
            (body,) = [b for b in gh.bodies(number) if b.startswith("<!-- mutation-report:pg-planted-")]
            return body

        gh = FakeGitHub()
        number = report.ensure_mutation_issue(gh)
        self.assertEqual(report.report_mutation(gh, number, planted(["auth-a"]), URL),
                         "pg-planted-high-risk: 1 survivors")
        for missing in ({"baseline_failed": 1}, {"infrastructure": 1}, {"timeout": 1}, {"invalid_not_applied": 1},
                        {"invalid_syntax": 1}):
            with self.subTest(missing=missing):
                self.assertEqual(report.report_mutation(gh, number, planted([], **missing), URL),
                                 "pg-planted-high-risk: incomplete, 0 survivors seen; baseline kept")
                self.assertTrue(sticky().startswith("<!-- mutation-report:pg-planted-high-risk survived=1 -->"))
                self.assertIn("**Incomplete run:**", sticky())
        # The same survivor again is no increase; a later partial run with more survivors notifies nothing.
        self.assertEqual(report.report_mutation(gh, number, planted(["auth-a"]), URL),
                         "pg-planted-high-risk: 1 survivors")
        report.report_mutation(gh, number, planted(["auth-a", "auth-b"], timeout=1), URL)
        self.assertEqual(sum(b.startswith("**`pg-planted") for b in gh.bodies(number)), 0)
        # A genuine increase after an incomplete run is still reported.
        self.assertEqual(report.report_mutation(gh, number, planted(["auth-a", "auth-b"]), URL),
                         "pg-planted-high-risk: survivors up 1 -> 2")
        self.assertNotIn("**Incomplete run:**", sticky())

    def test_a_mutant_that_times_out_leaves_the_run_complete(self):
        def timed_out(survived: int) -> MutationResult:
            return report.parse_result(json.dumps({
                "target": "research-markup",
                "stats": {"total": 10, "killed": 8 - survived, "survived": survived, "timeout": 2, "no_tests": 0},
                "survivors_by_function": [["backend.x.x_f", survived]]}))

        gh = FakeGitHub()
        number = report.ensure_mutation_issue(gh)
        self.assertEqual(report.report_mutation(gh, number, timed_out(1), URL), "research-markup: 1 survivors")
        self.assertEqual(report.report_mutation(gh, number, timed_out(3), URL),
                         "research-markup: survivors up 1 -> 3")

    def test_an_incomplete_first_planted_run_sets_no_baseline(self):
        result = report.parse_result(json.dumps({
            "target": "pg-planted", "kind": "planted", "set": "all", "seconds": 60,
            "stats": {"killed_assertion": 1, "killed_error": 0, "infrastructure": 1, "timeout": 0, "survived": 0,
                      "invalid_not_applied": 0, "invalid_syntax": 0, "baseline_failed": 0, "total": 2, "killed": 1},
            "survivors_by_function": [], "equivalent": []}))
        body = report.mutation_comment(result, URL, None)
        self.assertTrue(body.startswith("<!-- mutation-report:pg-planted-all incomplete -->"))
        self.assertIsNone(report.previous_survivors(body, "pg-planted-all"))

    def test_previous_survivors_reads_only_that_target(self):
        body = "<!-- mutation-report:a survived=3 -->\n<!-- mutation-report:ab survived=9 -->"
        self.assertEqual(report.previous_survivors(body, "a"), 3)
        self.assertEqual(report.previous_survivors(body, "ab"), 9)
        self.assertIsNone(report.previous_survivors(body, "b"))


NOW = datetime(2026, 11, 30, 6, 0, tzinfo=UTC)
SINCE = NOW - timedelta(days=7)
SHA = "a" * 40
REPO = "o/r"


def _at(hours: float, base: datetime = NOW) -> str:
    return (base - timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _run(run_id: int, conclusion: str | None, *, branch: str = "feature", sha: str = SHA, hours: float = 10,
         attempt: int = 1, event: str | None = None, pr: int | None = None, head: str = REPO) -> dict[str, Any]:
    """A run; on master a dispatch, elsewhere a pull request numbered after its branch."""
    event = event or ("workflow_dispatch" if branch == "master" else "pull_request")
    numbers = [] if event != "pull_request" or head != REPO else [pr or sum(map(ord, branch))]
    return {"id": run_id, "status": "completed" if conclusion else "in_progress", "conclusion": conclusion,
            "head_branch": branch, "head_sha": sha, "created_at": _at(hours), "run_attempt": attempt,
            "event": event, "head_repository": {"full_name": head},
            "pull_requests": [{"number": number} for number in numbers]}


def _job(minutes: float, conclusion: str = "success", *, step: str | None = None, attempt: int = 1,
         name: str = "job") -> dict[str, Any]:
    steps = [{"number": 1, "name": "Set up job", "conclusion": "success"}]
    if step:
        steps.append({"number": 2, "name": step, "conclusion": "failure"})
    return {"name": name, "started_at": _at(10), "completed_at": _at(10 - minutes / 60), "conclusion": conclusion,
            "run_attempt": attempt, "steps": steps}


def _zip(name: str, content: str) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr(name, content)
    return buffer.getvalue()


def _tool(name: str) -> report.Advisory:
    return next(item for item in report.ADVISORIES if item.tool == name)


class FakeCI(FakeGitHub):
    """The runs, jobs and artifacts API on top of the issues fake."""

    def __init__(self) -> None:
        super().__init__()
        self.runs: dict[str, list[dict[str, Any]]] = {}
        self.run_jobs: dict[int, list[dict[str, Any]]] = {}
        self.attempts: dict[tuple[int, int], dict[str, Any]] = {}
        self.artifacts: dict[int, list[dict[str, Any]]] = {}
        self.blobs: dict[int, bytes] = {}

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        route = path.split("?", 1)[0]
        page = int(match.group(1)) if (match := re.search(r"[?&]page=(\d+)", path)) else 1
        if route in self.limit:
            raise github_api.RateLimited(403, method, route, kind="primary-rate-limit", retry_at=1.0)
        if match := re.fullmatch(r"actions/workflows/([a-z0-9.-]+)/runs", route):
            self.calls.append((method, route))
            runs = self.runs.get(match.group(1), [])
            if "branch=master" in path:
                # GitHub filters by head branch name only, whoever's branch it is.
                runs = [run for run in runs if run["head_branch"] == "master"
                        and ("event=workflow_dispatch" not in path or run["event"] == "workflow_dispatch")]
            return {"workflow_runs": runs[(page - 1) * 100:page * 100]}
        if match := re.fullmatch(r"actions/runs/(\d+)/jobs", route):
            self.calls.append((method, route))
            listed = self.run_jobs.get(int(match.group(1)), [])
            return {"total_count": len(listed), "jobs": listed[(page - 1) * 100:page * 100]}
        if match := re.fullmatch(r"actions/runs/(\d+)/attempts/(\d+)", route):
            self.calls.append((method, route))
            return self.attempts[(int(match.group(1)), int(match.group(2)))]
        if match := re.fullmatch(r"actions/runs/(\d+)/artifacts", route):
            self.calls.append((method, route))
            return {"artifacts": self.artifacts.get(int(match.group(1)), [])}
        return super().request(method, path, body)

    def download(self, path: str, limit: int) -> bytes:
        self.calls.append(("DOWNLOAD", path))
        return self.blobs[int(re.fullmatch(r"actions/artifacts/(\d+)/zip", path).group(1))]  # type: ignore[union-attr]

    def publish(self, advisory: str, run_id: int, content: str, *, conclusion: str = "success",
                job_conclusion: str = "success", hours: float = 10) -> None:
        """A master run of the advisory's workflow whose artifact holds ``content``."""
        tool = _tool(advisory)
        self.runs[tool.workflow] = [_run(run_id, conclusion, branch="master", hours=hours)]
        self.run_jobs[run_id] = [_job(5, job_conclusion, name=tool.job or "scan"), _job(2, name="other job")]
        if tool.job is None:
            self.run_jobs[run_id].pop()
        self.artifacts[run_id] = [{"id": run_id, "name": tool.artifact, "size_in_bytes": 100, "expired": False}]
        self.blobs[run_id] = _zip(tool.member, content)

    def writes(self) -> list[tuple[str, str]]:
        return [call for call in self.calls if call[0] in ("POST", "PATCH")]


def _knip(*names: str) -> str:
    return json.dumps({"issues": [{"file": "src/a.ts", "exports": [{"name": name, "line": 1} for name in names],
                                   "types": []}] if names else []})


def _ci(gh: FakeCI) -> str:
    return report.report_ci(gh, URL, "https://github.com", REPO, now=NOW)


def _sticky(gh: FakeCI) -> str:
    (issue,) = gh.issues.values()
    return next(body for body in gh.bodies(issue["number"]) if body.startswith("<!-- ci-report -->"))


def _read(gh: FakeCI, tool: str) -> report.AdvisoryRead:
    return report.read_advisory(gh, _tool(tool), "https://github.com", REPO, SINCE)


class CIReportTests(unittest.TestCase):
    def _cost(self, gh: FakeCI, workflow: str = "test-gate.yml") -> report.WorkflowCost:
        return report.workflow_cost(gh, workflow, REPO, SINCE)

    def _counts(self, **counts: int) -> dict[str, int]:
        return {name: counts.get(name, 0) for name in report.CI_CLASSES}

    def test_the_report_has_a_github_api_section_from_usage_notices(self):
        gh = FakeCI()
        gh.runs["review-aware-ci-resume.yml"] = [_run(70, "success", branch="master", event="schedule", hours=2)]
        gh.run_jobs[70] = [dict(_job(1, name="Resume deferred tests"), id=71)]
        record = github_api.Usage().record("review_gate resume")
        record.update(requests=9, rest=9)
        gh.annotations[71] = [{"title": github_api.USAGE_TITLE, "message": json.dumps(record)}]
        _ci(gh)
        body = _sticky(gh)
        self.assertIn("#### GitHub API", body)
        self.assertIn("| review-aware-ci-resume.yml | - | 1 | 9 | 9.0 | - |", body)
        self.assertIn("Not measured:", body)

    def _limited_sampling(self) -> FakeCI:
        gh = FakeCI()
        gh.runs["review-aware-ci-resume.yml"] = [_run(70, "success", branch="master", event="schedule", hours=2)]
        gh.run_jobs[70] = [dict(_job(1, name="Resume deferred tests"), id=71)]
        gh.limit = {"actions/runs/70/jobs"}
        return gh

    def test_a_rate_limit_while_sampling_api_usage_sends_no_write_with_that_token(self):
        gh = self._limited_sampling()
        with self.assertRaises(github_api.RateLimited):
            _ci(gh)
        self.assertEqual(gh.writes(), [])

    def test_a_rate_limited_read_token_leaves_publication_to_the_job_token(self):
        gh = self._limited_sampling()
        gh.shared_token = False
        _ci(gh)
        body = _sticky(gh)
        self.assertIn("| review-aware-ci-resume.yml | - | 0 (1 unread, stopped: primary-rate-limit) |", body)
        self.assertIn("| test-gate.yml | - | - | not read: primary-rate-limit |", body)

    def test_api_usage_sampling_leaves_the_publication_reserve(self):
        gh = FakeCI()
        gh.write_remaining = report.PUBLISH_RESERVE - 1
        _ci(gh)
        self.assertNotIn(("GET", "actions/workflows/review-aware-ci-resume.yml/runs"), gh.calls)
        self.assertIn("| review-aware-ci-resume.yml | - | - | not read: quota reserve |", _sticky(gh))

    def test_a_superseded_run_is_never_counted_as_a_failure(self):
        gh = FakeCI()
        gh.runs["static-analysis.yml"] = [
            _run(9, None, branch="pr", hours=1),  # a newer run still in progress
            _run(8, "cancelled", branch="pr", hours=2),
            _run(7, "cancelled", branch="pr", hours=3),
            _run(6, "success", branch="master", hours=4),
            _run(5, "cancelled", branch="master", hours=5),
            _run(4, "cancelled", branch="lonely", hours=6),
        ]
        gh.run_jobs = {8: [_job(10, "cancelled")], 7: [_job(5, "cancelled")], 5: [_job(20, "cancelled")]}
        cost = self._cost(gh, "static-analysis.yml")
        self.assertEqual(cost.counts, self._counts(passed=1, superseded=3, cancelled=1))
        self.assertFalse(cost.regressing)
        self.assertEqual(round(cost.measured_minutes["superseded"]), 35)
        gh.runs = {name: list(gh.runs["static-analysis.yml"]) for name in report.CI_WORKFLOWS}
        _ci(gh)
        self.assertIn("| static-analysis.yml | 5 | 1 | 3 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 0 |", _sticky(gh))
        self.assertIn('"regressions":[]', _sticky(gh))

    def test_supersession_follows_each_workflows_concurrency_group(self):
        runs = [
            _run(10, "success", branch="shared", pr=2, hours=1),
            _run(9, "cancelled", branch="shared", pr=1, hours=2),  # another PR with the same branch name
            _run(8, "success", branch="shared", head="fork/r", hours=3),
            _run(7, "cancelled", branch="shared", head="other/r", hours=4),  # another fork's PR
            _run(6, "success", branch="master", event="schedule", hours=5),
            _run(5, "cancelled", branch="master", hours=6),  # a dispatch is not in the nightly lane
            _run(4, "success", branch="pr", hours=7, attempt=1),
            _run(3, "cancelled", branch="pr", hours=8, attempt=2),  # a rerun has its own group
        ]
        gh = FakeCI()
        gh.runs["test-gate.yml"] = runs
        self.assertEqual(self._cost(gh).counts, self._counts(passed=4, cancelled=4))
        # The E2E gate never cancels a dispatch; the classic gate cancels only pull requests.
        dispatch = [_run(2, "success", branch="master", hours=1), _run(1, "cancelled", branch="master", hours=2)]
        for workflow in ("e2e-gate.yml", "e2e-classic-distribution-gate.yml"):
            with self.subTest(workflow=workflow):
                gh.runs[workflow] = dispatch
                self.assertEqual(self._cost(gh, workflow).counts, self._counts(passed=1, cancelled=1))
        # A run that another label started skips every job and cancels nothing.
        for workflow in ("e2e-gate.yml", "e2e-classic-distribution-gate.yml", "deployment-validation.yml"):
            with self.subTest(workflow=workflow):
                gh.runs[workflow] = [_run(2, "skipped", branch="pr", pr=4, hours=1),
                                     _run(1, "cancelled", branch="pr", pr=4, hours=2)]
                self.assertEqual(self._cost(gh, workflow).counts["cancelled"], 1)
        gh.runs["static-analysis.yml"] = dispatch
        self.assertEqual(self._cost(gh, "static-analysis.yml").counts, self._counts(passed=1, superseded=1))
        # Deployment validation cancels only pull request runs, and a rerun has its own group.
        gh.runs["deployment-validation.yml"] = dispatch
        self.assertEqual(self._cost(gh, "deployment-validation.yml").counts, self._counts(passed=1, cancelled=1))
        gh.runs["deployment-validation.yml"] = [_run(2, "success", branch="pr", pr=4, hours=1),
                                                _run(1, "cancelled", branch="pr", pr=4, hours=2)]
        self.assertEqual(self._cost(gh, "deployment-validation.yml").counts, self._counts(passed=1, superseded=1))
        gh.runs["deployment-validation.yml"] = [_run(2, "success", branch="pr", pr=4, hours=1, attempt=1),
                                                _run(1, "cancelled", branch="pr", pr=4, hours=2, attempt=2)]
        self.assertEqual(self._cost(gh, "deployment-validation.yml").counts, self._counts(passed=1, cancelled=1))
        # So does the classic gate's pull request rerun.
        gh.runs[report.CLASSIC] = [_run(2, "success", branch="pr", pr=4, hours=1, attempt=1),
                                   _run(1, "cancelled", branch="pr", pr=4, hours=2, attempt=2)]
        self.assertEqual(self._cost(gh, report.CLASSIC).counts, self._counts(passed=1, cancelled=1))
        gh.runs[report.CLASSIC] = [_run(2, "success", branch="pr", pr=4, hours=1),
                                   _run(1, "cancelled", branch="pr", pr=4, hours=2)]
        self.assertEqual(self._cost(gh, report.CLASSIC).counts, self._counts(passed=1, superseded=1))

    def test_a_pull_request_from_a_forks_master_is_not_master(self):
        gh = FakeCI()
        gh.runs["test-gate.yml"] = [
            _run(3, "failure", branch="master", event="pull_request", head="fork/r", sha="f" * 40, hours=1),
            _run(2, "success", branch="master", hours=2),
            _run(1, "failure", branch="master", sha="b" * 40, hours=3),
        ]
        cost = self._cost(gh)
        # The fork's failure is a pull request failure and stays in the week's totals.
        self.assertEqual(cost.counts, self._counts(passed=1, failed=1, regression=1))
        self.assertFalse(cost.regressing)
        gh.runs["test-gate.yml"] = [
            _run(3, "success", branch="master", event="pull_request", head="fork/r", sha="f" * 40, hours=1),
            _run(2, "failure", branch="master", sha="b" * 40, hours=2),
        ]
        self.assertTrue(self._cost(gh).regressing)
        # Nor is a fork's run read as an advisory baseline.
        gh.runs["runtime-sbom-pilot.yml"] = [_run(5, "success", branch="master", event="workflow_dispatch",
                                                  head="fork/r")]
        self.assertEqual(_read(gh, "grype").state, "missing")

    def test_failures_are_classed_by_cause(self):
        gh = FakeCI()
        gh.runs["test-gate.yml"] = [
            _run(20, "success", branch="pr-b", sha="b" * 40, hours=1),
            _run(19, "failure", branch="pr-b", sha="b" * 40, hours=2),  # passed on a later run of its SHA
            _run(18, "success", branch="pr-c", hours=3, attempt=2),  # passed on a rerun
            _run(17, "failure", branch="pr-d", hours=4),  # a setup step failed
            _run(16, "failure", branch="pr-e", hours=5),  # a job hit its runner timeout
            _run(15, "startup_failure", branch="pr-f", hours=6),
            _run(14, "failure", branch="pr-g", sha="d" * 40, hours=7),  # a test failed
            _run(13, "failure", branch="master", sha="c" * 40, hours=8),
            _run(12, "skipped", branch="pr-h", hours=9),
            _run(11, "action_required", branch="pr-i", hours=9),
        ]
        gh.attempts[(18, 1)] = {"conclusion": "failure"}
        gh.run_jobs = {
            17: [_job(3, "failure", step="Install Python E2E dependencies"), _job(1, "cancelled")],
            16: [_job(30, "timed_out")],
            14: [_job(9, "failure", step="Unit tests"), _job(2, "failure", step="Checkout PRKS")],
            13: [_job(9, "failure", step="Unit tests")],
            19: [_job(9, "failure", step="Unit tests")],
        }
        cost = self._cost(gh)
        self.assertEqual(cost.counts, self._counts(passed=1, infrastructure=3, flaky=2, regression=1, failed=1,
                                                   other=2))
        self.assertTrue(cost.regressing)
        self.assertFalse(report.infrastructure_failure([_job(1, "failure", step="Set up job", attempt=1),
                                                         _job(1, "failure", step="Unit tests", attempt=2)], 2))
        self.assertTrue(report.infrastructure_failure([_job(1, "failure", step="Unit tests", attempt=1),
                                                        _job(1, "failure", attempt=2)], 2))

    def test_a_review_deferral_is_neither_a_failure_nor_a_flake(self):
        deferral = [_job(0.2, "failure", step=report.DEFER_STEP, name="Review-aware CI"),
                    _job(0.1, "failure", step=report.DEFER_STEP, name="Full E2E gate"),
                    _job(0, "skipped", name="E2E (1/8)")]
        gh = FakeCI()
        gh.runs["e2e-gate.yml"] = [
            _run(3, "success", branch="pr-a", hours=1, attempt=2),  # resumed after the threads were resolved
            _run(2, "failure", branch="pr-b", hours=2),  # still deferred
            _run(1, "success", branch="pr-c", hours=3, attempt=2),  # a real failure passed on a rerun
        ]
        gh.attempts[(3, 1)] = {"conclusion": "failure"}
        gh.attempts[(1, 1)] = {"conclusion": "failure"}
        gh.run_jobs = {
            3: deferral + [_job(9, attempt=2, name="E2E (1/8)")],
            2: deferral,
            1: [_job(9, "failure", step="Run E2E selection shard", name="E2E (1/8)"), _job(9, attempt=2)],
        }
        self.assertEqual(self._cost(gh, "e2e-gate.yml").counts, self._counts(passed=1, deferred=1, flaky=1))
        with mock.patch.object(report, "CI_FAILED_READ", 0):
            self.assertEqual(self._cost(gh, "e2e-gate.yml").counts, self._counts(passed=1, deferred=1, flaky=1))
        # Without the jobs, a run that may have only deferred is neither a failure nor a flake.
        with mock.patch.object(report, "CI_DEFERRAL_READ", 0):
            self.assertEqual(self._cost(gh, "e2e-gate.yml").counts, self._counts(unread=3))
        paged = report._paged

        def refuse_jobs(client: Any, path: str, key: str) -> Any:
            if path.startswith("actions/runs/2/jobs"):
                raise report.ApiError(403, "GET", path)
            return paged(client, path, key)

        with mock.patch.object(report, "_paged", side_effect=refuse_jobs), \
                mock.patch.object(report, "CI_SAMPLE", 1):
            self.assertEqual(self._cost(gh, "e2e-gate.yml").counts, self._counts(passed=1, unread=1, flaky=1))

        def refuse_sampled(client: Any, path: str, key: str) -> Any:
            if path.startswith("actions/runs/3/jobs"):
                raise report.ApiError(403, "GET", path)
            return paged(client, path, key)

        # The sampled run is unread: the report still ends, and no zero minutes stand in for it.
        with mock.patch.object(report, "_paged", side_effect=refuse_sampled), \
                mock.patch.object(report, "CI_SAMPLE", 1):
            cost = self._cost(gh, "e2e-gate.yml")
        self.assertEqual(cost.counts, self._counts(unread=1, deferred=1, flaky=1))
        self.assertEqual((cost.measured_runs, cost.weekly_minutes), (0, None))
        self.assertIn("| e2e-gate.yml | 0 | 0 | unknown |", "\n".join(report._cost_tables([cost])))
        with mock.patch.object(report, "_paged", side_effect=refuse_sampled), \
                mock.patch.object(report, "CI_SAMPLE", 3):
            cost = self._cost(gh, "e2e-gate.yml")
        self.assertEqual(cost.measured_runs, 2)
        assert cost.weekly_minutes is not None
        self.assertAlmostEqual(cost.weekly_minutes, sum(cost.measured_minutes.values()) * 3 / 2)
        mixed = deferral + [_job(3, "failure", step="Decide E2E gate mode", name="E2E plan")]
        self.assertFalse(report.deferred_attempt(mixed, 1))
        self.assertFalse(report.deferred_attempt([], 1))
        self.assertTrue(report.deferred_attempt(deferral, 1))

    def test_a_nightly_unit_pass_neither_excuses_nor_clears_a_full_gate_failure(self):
        gh = FakeCI()
        gh.runs["test-gate.yml"] = [
            _run(2, "success", branch="master", event="schedule", hours=1),  # unit tests only, same SHA
            _run(1, "failure", branch="master", hours=3),  # the full gate, PostgreSQL shards included
        ]
        gh.run_jobs = {1: [_job(9, "failure", step="Run shard", name="PostgreSQL helpers (1/4)")]}
        cost = self._cost(gh)
        self.assertEqual(cost.counts, self._counts(passed=1, regression=1))
        self.assertTrue(cost.regressing)
        # A comparable full gate that passes on the same SHA makes the failure flaky and clears it.
        gh.runs["test-gate.yml"].insert(0, _run(3, "success", branch="master", hours=0.5))
        cost = self._cost(gh)
        self.assertEqual(cost.counts, self._counts(passed=2, flaky=1))
        self.assertFalse(cost.regressing)
        # A failing nightly run is a master regression of its own scope.
        gh.runs["test-gate.yml"].insert(0, _run(4, "failure", branch="master", event="schedule", sha="e" * 40,
                                               hours=0.2))
        self.assertTrue(self._cost(gh).regressing)

    def test_a_push_set_dispatch_is_not_a_full_run(self):
        jobs = {1: [_job(3, name="E2E (1/1)"), _job(1, name=report.E2E_PUSH_SET)],
                2: [_job(3, name="E2E (1/20)"), _job(1, name="Full E2E gate")],
                # A change that needs no browser test.
                3: [_job(0, "skipped", name="E2E (1/1)"), _job(1, name="Full E2E gate")]}
        self.assertEqual(
            [report.run_scope("e2e-gate.yml", _run(number, "success", branch="master"), lambda run: jobs[run["id"]])
             for number in jobs],
            ["push-set", "full", "unknown"])

    def test_a_packaged_smoke_pass_neither_excuses_nor_clears_a_full_classic_failure(self):
        shard = "Packaged classic bundles (3/8)"
        gh = FakeCI()
        gh.runs[report.CLASSIC] = [
            _run(2, "success", branch="master", hours=2),  # packaged_mode=smoke, same SHA
            _run(1, "failure", branch="master", hours=3),  # the full packaged suite
        ]
        gh.run_jobs = {
            1: [_job(9, "failure", step="Run shard", name=shard), _job(0, "skipped", name="Packaged classic smoke")],
            2: [_job(0, "skipped", name=shard), _job(4, name="Packaged classic smoke")],
        }
        cost = self._cost(gh, report.CLASSIC)
        self.assertEqual(cost.counts, self._counts(passed=1, regression=1))
        self.assertTrue(cost.regressing)
        # A pass whose scope its jobs do not show clears nothing either.
        gh.runs[report.CLASSIC].insert(0, _run(3, "success", branch="master", hours=1.5))
        cost = self._cost(gh, report.CLASSIC)
        self.assertEqual(cost.counts, self._counts(passed=2, regression=1))
        self.assertTrue(cost.regressing)
        gh.runs[report.CLASSIC].insert(0, _run(4, "success", branch="master", hours=1))
        gh.run_jobs[4] = [_job(30, name=shard)]
        cost = self._cost(gh, report.CLASSIC)
        self.assertEqual(cost.counts, self._counts(passed=3, flaky=1))
        self.assertFalse(cost.regressing)
        # Only classic runs have their jobs read for the scope.
        gh.calls.clear()
        gh.runs["sonarcloud.yml"] = [_run(6, "success", branch="master", hours=1),
                                     _run(5, "failure", branch="master", sha="9" * 40, hours=2)]
        with mock.patch.object(report, "CI_SAMPLE", 1):
            self._cost(gh, "sonarcloud.yml")
        # Run 5 for its failure, run 6 as the sample: no read for a scope.
        self.assertEqual(sorted(c[1] for c in gh.calls if c[1].endswith("/jobs")),
                         ["actions/runs/5/jobs", "actions/runs/6/jobs"])

    def test_a_pull_request_pass_never_excuses_a_master_failure(self):
        gh = FakeCI()
        gh.runs["e2e-gate.yml"] = [
            _run(2, "success", branch="pr", hours=1),  # an affected-only plan on the same SHA
            _run(1, "failure", branch="master", hours=2),
        ]
        cost = self._cost(gh, "e2e-gate.yml")
        self.assertEqual(cost.counts, self._counts(passed=1, regression=1))
        self.assertTrue(cost.regressing)

    def test_an_aggregator_failure_follows_the_failure_it_aggregates(self):
        for workflow, aggregator, shard in (("e2e-gate.yml", "Full E2E gate", "E2E (2/4)"),
                                            ("test-gate.yml", "PostgreSQL helper tests", "PostgreSQL helpers (1/4)")):
            with self.subTest(workflow=workflow):
                gh = FakeCI()
                gh.runs[workflow] = [_run(3, "failure", branch="a", sha="1" * 40, hours=1),
                                     _run(2, "failure", branch="b", sha="2" * 40, hours=2),
                                     _run(1, "failure", branch="c", sha="3" * 40, hours=3)]
                gate = _job(1, "failure", step="Aggregate shard outcomes", name=aggregator)
                gh.run_jobs = {
                    3: [_job(9, "failure", step="Set up job", name=shard), gate],  # setup failure, propagated
                    2: [_job(20, "timed_out", name=shard), gate],  # runner timeout, propagated
                    1: [_job(9, "failure", step="Run shard", name=shard), gate],  # a real test failure
                }
                self.assertEqual(self._cost(gh, workflow).counts, self._counts(infrastructure=2, failed=1))
                # An aggregator that failed on its own is no infrastructure failure.
                self.assertFalse(report.infrastructure_failure([gate], 1, report.AGGREGATORS[workflow]))

    def test_job_minutes_come_from_job_start_and_end_times_of_a_spread_sample(self):
        gh = FakeCI()
        gh.runs["test-gate.yml"] = [_run(i, "success", hours=i) for i in range(1, 5)]
        gh.run_jobs = {i: [_job(10 * i), _job(1, attempt=2), {"started_at": None, "completed_at": None}]
                       for i in range(1, 5)}
        with mock.patch.object(report, "CI_SAMPLE", 2):
            cost = self._cost(gh)
        self.assertEqual(cost.measured_runs, 2)
        self.assertEqual(round(cost.measured_minutes["passed"]), 11 + 31)  # runs 1 and 3
        assert cost.weekly_minutes is not None
        self.assertEqual(round(cost.weekly_minutes), 84)
        self.assertEqual(round(report.job_minutes(gh.run_jobs[2])), 21)

    def test_runs_older_than_the_window_are_left_out(self):
        gh = FakeCI()
        gh.runs["test-gate.yml"] = [_run(2, "success", hours=1), _run(1, "failure", hours=24 * 8)]
        self.assertEqual(sum(self._cost(gh).counts.values()), 1)

    def test_a_planted_advisory_finding_is_new_then_persistent_then_resolved(self):
        gh = FakeCI()
        gh.publish("knip", 100, _knip())
        self.assertEqual(_ci(gh), "#2: nothing new")  # the first report sets the baseline
        self.assertIn("| knip | clean | [run](https://github.com/o/r/actions/runs/100) | 5 | 0 | 0 | 0 | 0 |",
                      _sticky(gh))

        gh.publish("knip", 101, _knip("plantedExport"), job_conclusion="failure")
        self.assertEqual(_ci(gh), "#2: 1 new")
        self.assertIn("| new | knip | `exports` | `src/a.ts:plantedExport` |", _sticky(gh))
        notice = gh.bodies(2)[-1]
        self.assertTrue(notice.startswith("**CI report: 1 new.**"))
        self.assertIn("| new finding | knip | `exports` | `src/a.ts:plantedExport` |", notice)

        gh.publish("knip", 102, _knip("plantedExport"), job_conclusion="failure")
        self.assertEqual(_ci(gh), "#2: nothing new")
        self.assertIn("| knip | failed | [run](https://github.com/o/r/actions/runs/102) | 5 | 1 | 0 | 1 | 0 |",
                      _sticky(gh))
        self.assertEqual(_sticky(gh).count("`src/a.ts:plantedExport` |"), 1)  # a persistent finding is listed once

        # A run whose summary cannot be read resolves nothing.
        gh.publish("knip", 103, "{")
        _ci(gh)
        self.assertIn("| knip | incomplete (partial or unreadable summary; 1 kept from the last report) |",
                      _sticky(gh))

        gh.publish("knip", 104, _knip())
        self.assertEqual(_ci(gh), "#2: nothing new")
        self.assertIn("| resolved | knip | `exports` | `src/a.ts:plantedExport` |", _sticky(gh))
        self.assertIn("| knip | clean | [run](https://github.com/o/r/actions/runs/104) | 5 | 0 | 0 | 0 | 1 |",
                      _sticky(gh))
        # One standing comment, edited in place, and one notice.
        self.assertEqual(len(gh.bodies(2)), 2)

    def test_more_findings_than_the_text_cap_keep_their_lifecycle(self):
        gh = FakeCI()
        names = [f"export{i:03}" for i in range(report.MAX_TEXT + 25)]
        gh.publish("knip", 100, _knip(*names))
        _ci(gh)
        self.assertIn(f"| knip | failed | [run](https://github.com/o/r/actions/runs/100) | 5 | {len(names)} | "
                      f"{len(names)} | 0 | 0 |", _sticky(gh))
        gh.publish("knip", 101, _knip(*names, "zzLast"))
        self.assertEqual(_ci(gh), "#2: 1 new")  # only the one new finding, though it sorts past the cap
        self.assertIn(f"| {len(names) + 1} | 1 | {len(names)} | 0 |", _sticky(gh))
        self.assertIn("| new finding | knip | `exports` | `src/a.ts:zzLast` |", gh.bodies(2)[-1])
        gh.publish("knip", 102, _knip(*names[1:], "zzLast"))
        _ci(gh)
        self.assertIn(f"| {len(names)} | 0 | {len(names)} | 1 |", _sticky(gh))
        self.assertIn("| resolved | knip | `exports` | `src/a.ts:export000` |", _sticky(gh))

    def test_findings_that_look_alike_once_cut_or_made_safe_keep_their_own_lifecycle(self):
        stem = "src/" + "x" * 100  # longer than the shown location
        for first, second in (
            (stem + "/a.ts", stem + "/b.ts"),  # alike in their first 100 characters
            ("src/a|b.ts", "src/a`b.ts"),  # alike once made safe: both show as src/a?b.ts
        ):
            with self.subTest(first=first):
                def knip(*files: str) -> str:
                    return json.dumps({"issues": [{"file": name, "files": [{"name": "unused"}]} for name in files]})

                self.assertEqual(report.display(("files", first)), report.display(("files", second)))
                gh = FakeCI()
                gh.publish("knip", 100, knip())
                _ci(gh)
                gh.publish("knip", 101, knip(first))
                self.assertEqual(_ci(gh), "#2: 1 new")
                gh.publish("knip", 102, knip(second))  # one resolved and one new, not one persistent
                self.assertEqual(_ci(gh), "#2: 1 new")
                self.assertIn("| knip | failed | [run](https://github.com/o/r/actions/runs/102) | 5 | 1 | 1 | 0 | 1 |",
                              _sticky(gh))
                self.assertEqual(sum(row.startswith(("| new | knip |", "| resolved | knip |"))
                                     for row in _sticky(gh).splitlines()), 2)
                gh.publish("knip", 103, knip(first, second))
                self.assertEqual(_ci(gh), "#2: 1 new")
                self.assertIn("| 5 | 2 | 1 | 1 | 0 |", _sticky(gh))
                gh.publish("knip", 104, knip(first))
                self.assertEqual(_ci(gh), "#2: nothing new")
                self.assertIn("| 5 | 1 | 0 | 1 | 1 |", _sticky(gh))

    def _everything(self, gh: FakeCI) -> str:
        return "\n".join(body for issue in gh.issues.values() for body in gh.bodies(issue["number"]))

    def test_vulnerability_and_request_details_never_reach_the_public_issue(self):
        key = b"test-key"
        grype = json.dumps({"matches": [{"vulnerability": {"id": "CVE-2026-31337", "severity": "Critical"},
                                         "artifact": {"name": "planted-libfoo"}}]})
        schemathesis = json.dumps({"format": "prks-schemathesis-summary-v1", "complete": True, "findings": [
            {"rule": "unexpected_status", "location": "GET /api/publishers/{publisher_id}?name=planted-payload"}]})
        clean_grype = json.dumps({"matches": []})
        clean_schemathesis = json.dumps({"format": "prks-schemathesis-summary-v1", "complete": True, "findings": []})
        gh = FakeCI()
        for run, planted in ((100, False), (101, True), (102, True)):
            outcome = "failure" if planted else "success"
            gh.publish("grype", run, grype if planted else clean_grype, job_conclusion=outcome)
            gh.runs["schemathesis-readonly-pilot.yml"] = [_run(run + 10, outcome, branch="master")]
            gh.run_jobs[run + 10] = [_job(1, outcome, name="scan")]
            gh.artifacts[run + 10] = [{"id": run + 10, "name": "schemathesis-readonly-summary", "size_in_bytes": 1,
                                       "expired": False}]
            gh.blobs[run + 10] = _zip("prks-schemathesis-summary.json",
                                      schemathesis if planted else clean_schemathesis)
            result = report.report_ci(gh, URL, "https://github.com", REPO, now=NOW, key=key)
            self.assertEqual(result, "#2: 2 new" if run == 101 else "#2: nothing new")
            self.assertEqual(sum(body.startswith("**CI report:") for body in gh.bodies(2)), 1 if planted else 0)
        everything = self._everything(gh)
        for secret in ("CVE-2026-31337", "planted-libfoo", "planted-payload", "publisher_id", "/api/publishers"):
            self.assertNotIn(secret, everything)
        body = _sticky(gh)
        self.assertIn("| grype | failed | [run](https://github.com/o/r/actions/runs/102) | 5 | 1 Critical/High | "
                      "0 | 1 | 0 |", body)
        self.assertIn("| schemathesis | failed | [run](https://github.com/o/r/actions/runs/112) | 1 | "
                      "1: `unexpected_status` 1 | 0 | 1 | 0 |", body)
        self.assertIn("| new findings | grype | 1 new | - |", everything)
        # The state holds keyed hashes only: no text, and not the unkeyed hash anyone could recompute.
        state = report.ci_state(body)
        assert state is not None
        finding = ("CVE-2026-31337", "planted-libfoo")
        self.assertEqual(state["findings"]["grype"], {report.fingerprint("grype", finding, key)})
        self.assertNotIn(report.fingerprint("grype", finding), body)
        self.assertNotIn(report.fingerprint("grype", finding, key), state["texts"])

        gh.publish("grype", 103, json.dumps({"matches": []}))
        report.report_ci(gh, URL, "https://github.com", REPO, now=NOW, key=key)
        self.assertIn("| grype | clean | [run](https://github.com/o/r/actions/runs/103) | 5 | 0 | 0 | 0 | 1 |",
                      _sticky(gh))

    def test_without_a_fingerprint_key_private_scans_show_counts_and_keep_their_state(self):
        gh = FakeCI()
        _ci(gh)
        gh.publish("grype", 101, json.dumps({"matches": [{"vulnerability": {"id": "CVE-2026-31337", "severity": "High"},
                                                          "artifact": {"name": "planted-libfoo"}}]}))
        self.assertEqual(_ci(gh), "#2: nothing new")
        self.assertIn("| grype | failed (no fingerprint key) | [run](https://github.com/o/r/actions/runs/101) | 5 | "
                      "1 Critical/High | - | - | - |", _sticky(gh))
        self.assertNotIn("CVE-2026-31337", self._everything(gh))
        self.assertNotIn("planted-libfoo", self._everything(gh))
        self.assertNotIn("grype", report.ci_state(_sticky(gh))["findings"])  # type: ignore[index]

    def test_a_full_comment_is_refused_not_cut(self):
        gh = FakeCI()
        gh.publish("knip", 100, _knip("x"))
        with mock.patch.object(report, "MAX_COMMENT", 500), self.assertRaisesRegex(ValueError, "a comment holds"):
            _ci(gh)  # too long even with every scan's state left out

    def test_a_state_too_large_drops_that_scans_lifecycle_and_keeps_the_rest(self):
        gh = FakeCI()
        gh.publish("axe", 300, json.dumps({"surfaces": [{"surface": "shell", "violations": [{"rule": "region"}]}]}))
        gh.publish("knip", 200, _knip("a"))
        _ci(gh)
        gh.publish("knip", 201, _knip(*(f"e{i}" for i in range(5000))))
        self.assertEqual(_ci(gh), "#2: nothing new")
        body = _sticky(gh)
        self.assertLessEqual(len(body), report.MAX_COMMENT)
        self.assertIn("| knip | failed (lifecycle unavailable: state too large) | "
                      "[run](https://github.com/o/r/actions/runs/201) | 5 | 5000 | - | - | - |", body)
        self.assertIn("| persistent | axe | `region` | `shell` |", body)
        state = report.ci_state(body)
        assert state is not None
        self.assertNotIn("knip", state["findings"])
        self.assertIn("axe", state["findings"])
        # The next report takes a fresh baseline: what was left out never counts as resolved.
        gh.publish("knip", 202, _knip("a", "b"))
        self.assertEqual(_ci(gh), "#2: nothing new")
        self.assertIn("| knip | failed | [run](https://github.com/o/r/actions/runs/202) | 5 | 2 | 2 | 0 | 0 |",
                      _sticky(gh))
        gh.publish("knip", 203, _knip("a", "b", "c"))
        self.assertEqual(_ci(gh), "#2: 1 new")

    def test_a_new_fingerprint_key_takes_a_fresh_baseline_without_notice(self):
        def grype(*ids: str) -> str:
            return json.dumps({"matches": [{"vulnerability": {"id": i, "severity": "High"},
                                            "artifact": {"name": "libfoo"}} for i in ids]})

        gh = FakeCI()
        for run, key, ids, expected, counts in (
            (100, b"old-key", ("CVE-1",), "#2: nothing new", "1 | 0 | 0"),
            (101, b"old-key", ("CVE-1",), "#2: nothing new", "0 | 1 | 0"),
            (102, b"new-key", ("CVE-1",), "#2: nothing new", "1 | 0 | 0"),  # a fresh baseline
            (103, b"new-key", ("CVE-1",), "#2: nothing new", "0 | 1 | 0"),
            (104, b"new-key", ("CVE-1", "CVE-2"), "#2: 1 new", "1 | 1 | 0"),
        ):
            with self.subTest(run=run):
                gh.publish("grype", run, grype(*ids), job_conclusion="failure")
                self.assertEqual(report.report_ci(gh, URL, "https://github.com", REPO, now=NOW, key=key), expected)
                body = _sticky(gh)
                self.assertIn(f"| {len(ids)} Critical/High | {counts} |", body)
                self.assertEqual(report.ci_state(body)["kv"], report.key_version(key))  # type: ignore[index]
        self.assertNotIn("old-key", self._everything(gh))
        self.assertNotIn("new-key", self._everything(gh))
        # Without a key the version is kept, so the same key back later is no new key.
        report.report_ci(gh, URL, "https://github.com", REPO, now=NOW)
        self.assertEqual(report.ci_state(_sticky(gh))["kv"], report.key_version(b"new-key"))  # type: ignore[index]
        body = _sticky(gh).replace(f'"kv":"{report.key_version(b"new-key")}"', '"kv":"not-hex"')
        self.assertIsNone(report.ci_state(body))

    def test_a_notice_posted_before_a_failed_edit_is_not_posted_again(self):
        gh = FakeCI()
        gh.publish("knip", 100, _knip())
        _ci(gh)
        gh.publish("knip", 101, _knip("x"))
        request = gh.request

        def failing_edit(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
            if method == "PATCH":
                raise ApiError(502, method, path)
            return request(method, path, body)

        with mock.patch.object(gh, "request", failing_edit), self.assertRaises(ApiError):
            _ci(gh)

        def notices() -> list[str]:
            return [body for body in gh.bodies(2) if body.startswith("**CI report:")]

        self.assertEqual(len(notices()), 1)
        self.assertEqual(_ci(gh), "#2: 1 new")  # the same change: the edit lands, the notice is not posted again
        self.assertEqual(len(notices()), 1)
        self.assertEqual(_ci(gh), "#2: nothing new")
        gh.publish("knip", 102, _knip("x", "y"))
        self.assertEqual(_ci(gh), "#2: 1 new")
        self.assertEqual(len(notices()), 2)

    def test_a_finding_or_regression_that_comes_back_notifies_again(self):
        gh = FakeCI()
        gh.publish("knip", 100, _knip())
        _ci(gh)
        for run, content, expected in ((101, _knip("x"), "#2: 1 new"), (102, _knip(), "#2: nothing new"),
                                       (103, _knip("x"), "#2: 1 new")):
            gh.publish("knip", run, content)
            self.assertEqual(_ci(gh), expected)
        gh.runs["e2e-gate.yml"] = [_run(5, "failure", branch="master", hours=3)]
        self.assertEqual(_ci(gh), "#2: 1 new")
        gh.runs["e2e-gate.yml"].insert(0, _run(6, "success", branch="master", hours=2))
        gh.run_jobs[6] = [_job(3, name="E2E (1/20)")]
        self.assertEqual(_ci(gh), "#2: nothing new")
        gh.runs["e2e-gate.yml"].insert(0, _run(7, "failure", branch="master", hours=1, sha="f" * 40))
        self.assertEqual(_ci(gh), "#2: 1 new")
        notices = [body for body in gh.bodies(2) if body.startswith("**CI report:")]
        self.assertEqual(len(notices), 4)
        self.assertEqual(sum("| new finding | knip |" in body for body in notices), 2)
        self.assertEqual(sum("| fails on master | e2e-gate.yml |" in body for body in notices), 2)

    def test_a_missing_scans_kept_state_dropped_for_size_says_so(self):
        gh = FakeCI()
        gh.publish("knip", 200, _knip(*(f"k{i}" for i in range(3000))))
        gh.publish("axe", 300, json.dumps({"surfaces": [{"surface": "shell", "violations": [{"rule": "region"}]}]}))
        _ci(gh)
        self.assertIn("knip", report.ci_state(_sticky(gh))["findings"])  # type: ignore[index]
        gh.runs.pop("static-analysis.yml")  # Knip now has no master run: its state is only kept
        gh.publish("axe", 301, json.dumps({"surfaces": [{"surface": f"s{i}", "violations": [{"rule": "region"}]}
                                                        for i in range(2500)]}))
        self.assertEqual(_ci(gh), "#2: 2500 new")
        body = _sticky(gh)
        self.assertIn("| knip | missing (no master run; lifecycle unavailable: state too large) | - | - |", body)
        self.assertNotIn("kept from the last report", body)
        state = report.ci_state(body)
        assert state is not None
        self.assertNotIn("knip", state["findings"])
        self.assertEqual(len(state["findings"]["axe"]), 2500)

    def test_a_notice_marker_in_someone_elses_comment_does_not_stop_the_notice(self):
        gh = FakeCI()
        gh.publish("knip", 100, _knip())
        _ci(gh)
        gh.publish("knip", 101, _knip("x"))
        notice = report.report_ci(gh, URL, "https://github.com", REPO, now=NOW, dry_run=True).split("\n\n**CI", 1)[1]
        self.assertIn("<!-- ci-report-notice ", notice)
        gh.request("POST", "issues/2/comments", {"body": "**CI" + notice})
        gh.comments[max(gh.comments)]["user"] = {"login": "someone"}
        _ci(gh)
        self.assertEqual(sum(body.startswith("**CI report:") for body in gh.bodies(2)), 2)

    def test_totals_at_the_run_search_cap_are_marked_incomplete(self):
        gh = FakeCI()
        gh.runs["test-gate.yml"] = [_run(i, "success", branch="master", hours=i) for i in range(1, 4)]
        with mock.patch.object(report, "RUN_CAP", 4):
            self.assertFalse(self._cost(gh).capped)
        with mock.patch.object(report, "RUN_CAP", 3):
            cost = self._cost(gh)
            self.assertTrue(cost.capped)
            body, _ = report.ci_comment([cost], [], None, URL, SINCE)
        self.assertIn("| test-gate.yml (incomplete: 3-run cap) | 3 |", body)
        # A fetch that reaches a run from before the rolling week holds the whole week.
        gh.runs["test-gate.yml"].append(_run(9, "success", branch="master", hours=24 * 9))
        with mock.patch.object(report, "RUN_CAP", 4):
            self.assertFalse(self._cost(gh).capped)

    def test_timing_history_is_cut_before_a_scan_loses_its_state(self):
        history = {f"workflow-{i}.yml:wall": [100.0 + n for n in range(12)] for i in range(400)}
        state = {"h": history, "c": {"workflow-1.yml:wall": 2}, "p": "2026-W49", "n": [],
                 "b": {"h": history, "c": {}}}
        gh = FakeCI()
        gh.publish("knip", 200, _knip("a", "b"))
        knip = _read(gh, "knip")
        body, _ = report.ci_comment([], [knip], None, URL, SINCE, perf=report.PerfPart([], state, []))
        saved = report.ci_state(body)
        assert saved is not None
        self.assertIn("knip", saved["findings"])
        self.assertEqual(saved["perf"]["h"]["workflow-7.yml:wall"], [109.0, 110.0, 111.0])
        self.assertEqual(saved["perf"]["b"]["h"]["workflow-7.yml:wall"], [109.0, 110.0, 111.0])
        self.assertEqual(saved["perf"]["c"], {"workflow-1.yml:wall": 2})

    def test_a_schemathesis_scan_that_did_not_run_is_incomplete_not_clean(self):
        for summary in ({"format": "prks-schemathesis-summary-v1", "complete": False, "findings": []},
                        {"format": "prks-schemathesis-summary-v1", "findings": []}):
            with self.subTest(summary=summary):
                gh = FakeCI()
                gh.publish("schemathesis", 1, json.dumps(summary), job_conclusion="failure")
                read = _read(gh, "schemathesis")
                self.assertEqual((read.state, read.note, read.findings), ("incomplete", "the scan did not run", None))

    def test_a_tool_read_for_the_first_time_sets_its_baseline_without_notice(self):
        gh = FakeCI()
        _ci(gh)
        gh.publish("axe", 100, json.dumps({"surfaces": [{"surface": "shell", "violations": [{"rule": "region"}]}]}))
        self.assertEqual(_ci(gh), "#2: nothing new")
        self.assertIn("| new | axe | `region` | `shell` |", _sticky(gh))

    def test_a_new_master_failure_notifies_once(self):
        gh = FakeCI()
        _ci(gh)
        gh.runs["e2e-gate.yml"] = [_run(5, "failure", branch="master", hours=1)]
        self.assertEqual(_ci(gh), "#2: 1 new")
        self.assertIn("| fails on master | e2e-gate.yml | - | - |", gh.bodies(2)[-1])
        self.assertEqual(_ci(gh), "#2: nothing new")
        gh.runs["e2e-gate.yml"].insert(0, _run(6, "success", branch="master", hours=0.5))
        gh.run_jobs[6] = [_job(3, name="E2E (1/20)")]
        self.assertEqual(_ci(gh), "#2: nothing new")
        self.assertIn('"regressions":[]', _sticky(gh))
        self.assertEqual(len(gh.bodies(2)), 2)

    def test_each_scan_state_is_told_apart(self):
        clean, found = _knip(), _knip("x")
        cases = (
            ("clean", "", lambda gh: gh.publish("knip", 1, clean)),
            ("failed", "", lambda gh: gh.publish("knip", 1, found, job_conclusion="failure")),
            ("missing", "no master run", lambda gh: None),
            ("stale", "newest master run is older than the report window",
             lambda gh: gh.publish("knip", 1, clean, hours=24 * 8)),
            ("stale", "artifact expired", lambda gh: (gh.publish("knip", 1, clean),
                                                       gh.artifacts[1][0].update(expired=True))),
            ("incomplete", "run in progress", lambda gh: gh.publish("knip", 1, clean, conclusion=None)),
            ("incomplete", "run cancelled", lambda gh: gh.publish("knip", 1, clean, conclusion="cancelled")),
            ("incomplete", "no `knip-advisory` artifact", lambda gh: (gh.publish("knip", 1, clean),
                                                                       gh.artifacts.clear())),
            ("incomplete", "artifact too large", lambda gh: (gh.publish("knip", 1, clean),
                                                             gh.artifacts[1][0].update(size_in_bytes=10 ** 9))),
            ("incomplete", "no `prks-knip.json` in the artifact",
             lambda gh: (gh.publish("knip", 1, clean), gh.blobs.update({1: _zip("other.json", "{}")}))),
            ("incomplete", "partial or unreadable summary", lambda gh: gh.publish("knip", 1, clean[:-3])),
            ("incomplete", "the scan failed without a finding",
             lambda gh: gh.publish("knip", 1, clean, job_conclusion="failure")),
            ("incomplete", "no scan job in the run", lambda gh: (gh.publish("knip", 1, clean),
                                                                  gh.run_jobs[1].pop(0))),
        )
        for state, note, arrange in cases:
            with self.subTest(state=state, note=note):
                gh = FakeCI()
                arrange(gh)
                read = _read(gh, "knip")
                self.assertEqual((read.state, read.note), (state, note))
                self.assertEqual(read.findings is None, state not in ("clean", "failed"))
        self.assertEqual(set(report.SCAN_STATES), {case[0] for case in cases})

    def test_the_scan_job_minutes_are_its_own(self):
        gh = FakeCI()
        gh.publish("knip", 1, _knip())
        self.assertEqual(round(_read(gh, "knip").minutes or 0), 5)  # not the other static-analysis jobs
        gh.publish("grype", 2, json.dumps({"matches": []}))
        self.assertEqual(round(_read(gh, "grype").minutes or 0), 5)

    def test_each_advisory_summary_is_parsed(self):
        cases = {
            "grype": (json.dumps({"matches": [
                {"vulnerability": {"id": "CVE-2026-0001", "severity": "High"}, "artifact": {"name": "openssl"}},
                {"vulnerability": {"id": "CVE-2026-0002", "severity": "Low"}, "artifact": {"name": "zlib"}},
            ]}), {("CVE-2026-0001", "openssl")}),
            "schemathesis": (json.dumps({"format": "prks-schemathesis-summary-v1", "complete": True, "findings": [
                {"rule": "unexpected_status", "location": "GET /api/publishers"}]}),
                {("unexpected_status", "GET /api/publishers")}),
            "axe": (json.dumps({"surfaces": [{"surface": "shell", "violations": [{"rule": "region"}]},
                                             {"surface": "settings-dialog", "violations": []}]}),
                    {("region", "shell")}),
            "knip": (json.dumps({"issues": [{"file": "src/a.ts", "owners": [], "exports": [{"name": "x"}],
                                             "enumMembers": [{"namespace": "E", "name": "A"}],
                                             "files": [{"name": "src/a.ts"}], "duplicates": [[{"name": "a"},
                                                                                              {"name": "b"}]]}]}),
                     {("exports", "src/a.ts:x"), ("enumMembers", "src/a.ts:E.A"), ("files", "src/a.ts:src/a.ts"),
                      ("duplicates", "src/a.ts:a,b")}),
            "import-linter": ("Analyzed 2 files.\n\nLayers KEPT\nDomain stays pure BROKEN\n\n"
                              "Contracts: 1 kept, 1 broken.\n", {("Domain stays pure", ".importlinter")}),
        }
        parsers = {advisory.tool: advisory.parse for advisory in report.ADVISORIES}
        for tool, (raw, expected) in cases.items():
            with self.subTest(tool=tool):
                self.assertEqual(parsers[tool](raw.encode()), expected)
        with self.assertRaises(ValueError):
            report.parse_import_linter(b"lint-imports crashed\n")
        with self.assertRaises(ValueError):
            report.parse_schemathesis(b'{"format": "other", "findings": []}')

    def test_untrusted_text_cannot_break_the_table_or_the_state(self):
        gh = FakeCI()
        _ci(gh)
        gh.publish("import-linter", 100, "a|b`c --> <img src=x>@team BROKEN\nContracts: 0 kept, 1 broken.\n")
        _ci(gh)
        body = _sticky(gh)
        self.assertIn("| new | import-linter | `a?b?c --? ?img src=x?@team` | `.importlinter` |", body)
        self.assertEqual(body.count("-->"), 2)  # the marker and the state block only
        state = report.ci_state(body)
        assert state is not None
        # The identity is the raw finding; only its displayed text is made safe.
        raw = ("a|b`c --> <img src=x>@team", ".importlinter")
        (key,) = state["findings"]["import-linter"]
        self.assertEqual(key, report.fingerprint("import-linter", raw))
        self.assertEqual(state["texts"][key], ("a?b?c --? ?img src=x?@team", ".importlinter"))

    def test_someone_elses_state_is_ignored_and_a_dry_run_writes_nothing(self):
        gh = FakeCI()
        issue = report._create_issue(gh, report.CI_LABEL, report.CI_TITLE, "x")
        gh.request("POST", f"issues/{issue['number']}/comments", {"body": "x"})
        forged = gh.issues[issue["number"]]["comments"][0]
        gh.comments[forged] = {"id": forged, "user": {"login": "someone"}, "body":
                               '<!-- ci-report -->\n<!-- ci-report-state {"findings":{"knip":{"h":[],"t":{}}},'
                               '"regressions":[]} -->'}
        gh.publish("knip", 100, _knip("x"))
        gh.calls.clear()
        text = report.report_ci(gh, URL, "https://github.com", REPO, dry_run=True, now=NOW)
        self.assertEqual(gh.writes(), [])
        self.assertIn("| new | knip | `exports` | `src/a.ts:x` |", text)
        self.assertNotIn("CI report: 1 new", text)  # no trusted baseline, so nothing to notify

    def test_main_runs_the_ci_report(self):
        gh = FakeCI()
        env = {"GITHUB_REPOSITORY": REPO, "GITHUB_TOKEN": "t"}
        with mock.patch.dict(os.environ, env), mock.patch.object(report, "GitHubClient", lambda *a, **k: gh), \
                redirect_stdout(io.StringIO()) as out:
            self.assertEqual(report.main(["ci", "--run-id", "3", "--dry-run"]), 0)
        self.assertEqual(gh.writes(), [])
        self.assertIn("Run: https://github.com/o/r/actions/runs/3", out.getvalue())

    def test_the_artifact_download_never_sends_the_token_to_storage(self):
        sent: list[urllib.request.Request] = []

        class Opener:
            def open(self, request: urllib.request.Request, timeout: float) -> Any:
                sent.append(request)
                raise urllib.error.HTTPError(request.full_url, 302, "Found",
                                             {"Location": "https://storage.example/zip?sig=1"}, None)  # type: ignore[arg-type]

        def storage(request: urllib.request.Request, timeout: float) -> Any:
            sent.append(request)
            return io.BytesIO(b"PK" * 10)

        client = report.GitHubClient("secret", REPO)
        with mock.patch.object(urllib.request, "build_opener", lambda *a: Opener()), \
                mock.patch.object(urllib.request, "urlopen", storage):
            self.assertEqual(client.download("actions/artifacts/1/zip", 100), b"PK" * 10)
            with self.assertRaisesRegex(ApiError, "size limit"):
                client.download("actions/artifacts/1/zip", 5)
        self.assertEqual(sent[0].get_header("Authorization"), "Bearer secret")
        self.assertEqual(sent[1].full_url, "https://storage.example/zip?sig=1")
        self.assertIsNone(sent[1].get_header("Authorization"))

    def test_a_get_is_tried_again_after_a_5xx_or_a_network_error_but_never_a_write(self):
        def opener(*failures: BaseException) -> Callable[..., Any]:
            queue = list(failures)

            def urlopen(request: urllib.request.Request, timeout: float) -> Any:
                sent.append(request.get_method())
                if queue:
                    raise queue.pop(0)
                return io.BytesIO(b'{"ok": true}')

            return urlopen

        def bad_gateway() -> urllib.error.HTTPError:
            return urllib.error.HTTPError("https://api", 502, "Bad Gateway", {}, None)  # type: ignore[arg-type]

        client = report.GitHubClient("secret", REPO)
        with mock.patch.object(report.time, "sleep") as sleep:
            sent: list[str] = []
            with mock.patch.object(urllib.request, "urlopen", opener(bad_gateway(), ConnectionResetError())):
                self.assertEqual(client.request("GET", "actions/runs/1/jobs"), {"ok": True})
            self.assertEqual(sent, ["GET"] * 3)
            sent = []
            with mock.patch.object(urllib.request, "urlopen", opener(bad_gateway(), bad_gateway(), bad_gateway())), \
                    self.assertRaisesRegex(ApiError, "HTTP 502"):
                client.request("GET", "actions/runs/1/jobs")
            self.assertEqual(len(sent), report.GET_ATTEMPTS)
            for method in ("POST", "PATCH"):
                sent = []
                with self.subTest(method=method), mock.patch.object(urllib.request, "urlopen", opener(bad_gateway())), \
                        self.assertRaises(ApiError):
                    client.request(method, "issues/1/comments", {"body": "x"})
                self.assertEqual(sent, [method])
            sent = []
            missing = urllib.error.HTTPError("https://api", 404, "Not Found", {}, None)  # type: ignore[arg-type]
            with mock.patch.object(urllib.request, "urlopen", opener(missing)), self.assertRaises(ApiError):
                client.request("GET", "issues/1")
            self.assertEqual(sent, ["GET"])
        self.assertEqual(sleep.call_count, 4)

    def test_the_schemathesis_scans_write_what_the_report_reads(self):
        from scripts.ci import schemathesis_pilot

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "summary.json"
            with mock.patch.dict(os.environ, {"PRKS_SCHEMATHESIS_SUMMARY": str(path)}):
                schemathesis_pilot.write_summary([("unexpected_status", "positions"),
                                                  ("unexpected_status", "positions")])
            self.assertEqual(report.parse_schemathesis(path.read_bytes()), {("unexpected_status", "positions")})


class WorkflowWiringTests(unittest.TestCase):
    def _text(self, name: str) -> str:
        return (ROOT / ".github" / "workflows" / name).read_text(encoding="utf-8")

    def test_every_scheduled_test_workflow_is_watched(self):
        text = self._text("scheduled-report.yml")
        watched = re.search(r"workflows:\n((?:      - .+\n)+)", text)
        assert watched is not None
        names = [line.strip()[2:] for line in watched.group(1).splitlines()]
        # A new scheduled workflow must be watched here or named as not a test run.
        scheduled = []
        for path in sorted((ROOT / ".github" / "workflows").glob("*.yml")):
            body = path.read_text(encoding="utf-8")
            if "\n  schedule:" in body and path.name not in NOT_TEST_RUNS:
                scheduled.append(re.search(r"^name: (.+)$", body, re.MULTILINE).group(1))  # type: ignore[union-attr]
        self.assertEqual(sorted(names), sorted(scheduled))
        for name in NOT_TEST_RUNS:
            self.assertTrue((ROOT / ".github" / "workflows" / name).is_file(), name)
        self.assertIn("python3 scripts/ci/scheduled_report.py failure", text)
        # Only scheduled runs: a pull request run never reaches the issue token.
        self.assertIn("github.event.workflow_run.event == 'schedule'", text)
        workflow_run = yaml.safe_load(text)[True]["workflow_run"]
        self.assertEqual((workflow_run["branches"], workflow_run["types"]), (["master"], ["completed"]))
        self.assertNotIn("pull_request", text.split("jobs:", 1)[0].split("on:", 1)[1].split("permissions:", 1)[0])

    def test_only_the_non_pull_request_report_job_holds_an_issue_token(self):
        from scripts.ci.mutation_testing import reported_targets

        text = self._text("mutation-testing.yml")
        jobs = dict(re.findall(r"^  ([a-z-]+):\n(.*?)(?=^  [a-z-]+:\n|\Z)", text.split("\njobs:\n", 1)[1],
                               re.MULTILINE | re.DOTALL))
        self.assertEqual(sorted(jobs), ["mutation", "report", "report-preview", "scope"])
        self.assertNotIn("issues:", jobs["scope"])
        self.assertNotIn("issues:", jobs["mutation"])
        self.assertNotIn("issues:", jobs["report-preview"])
        self.assertIn("issues: write", jobs["report"])
        self.assertIn("github.event_name == 'schedule'", jobs["report"])
        self.assertIn("&& 'report') || github.ref }}", text)
        self.assertNotIn("pull_request", jobs["report"].split("runs-on:", 1)[0])
        self.assertIn("--dry-run", jobs["report-preview"])
        self.assertIn("github.event_name == 'pull_request'", jobs["report-preview"])
        # One output per target, each set only by its own matrix leg.
        self.assertEqual(
            re.findall(r"result-([a-z-]+): \$\{\{ steps\.run\.outputs\.result-\1 \}\}", jobs["mutation"]),
            reported_targets(),
        )
        self.assertIn('mutation_testing.py run "$TARGET" --json', jobs["mutation"])

    def _jobs(self, name: str) -> dict[str, str]:
        return dict(re.findall(r"^  ([a-z-]+):\n(.*?)(?=^  [a-z-]+:\n|\Z)", self._text(name).split("\njobs:\n", 1)[1],
                               re.MULTILINE | re.DOTALL))

    def test_the_weekly_ci_report_runs_only_on_schedule_or_by_hand_on_master(self):
        text = self._text("scheduled-report.yml")
        jobs = self._jobs("scheduled-report.yml")
        self.assertEqual(sorted(jobs), ["ci-report", "report"])
        self.assertIn('cron: "41 6 * * 1"', text)
        ci = jobs["ci-report"]
        self.assertIn("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'", ci)
        self.assertIn("github.ref == 'refs/heads/master'", ci)
        self.assertIn("issues: write", ci)
        self.assertIn("actions: read", ci)
        self.assertIn('python3 scripts/ci/scheduled_report.py ci --run-id "$RUN_ID"', ci)
        self.assertIn("CI_REPORT_KEY: ${{ secrets.CI_REPORT_KEY }}", ci)
        self.assertNotIn("secrets.", jobs["report"])
        self.assertNotIn("pull_request", text)

    def test_every_advisory_job_uploads_the_summary_the_report_reads(self):
        for advisory in report.ADVISORIES:
            with self.subTest(tool=advisory.tool):
                text = self._text(advisory.workflow)
                upload = re.search(rf"uses: actions/upload-artifact@.*\n\s+with:\n\s+name: "
                                   rf"{re.escape(advisory.artifact)}\n\s+path: (.*?)\n\s+retention-days:", text, re.DOTALL)
                assert upload is not None, advisory.artifact
                self.assertIn("/" + advisory.member, upload.group(1))
        for workflow in report.CI_WORKFLOWS:
            self.assertTrue((ROOT / ".github" / "workflows" / workflow).is_file(), workflow)

    def test_the_report_mirrors_each_gates_concurrency_group(self):
        # concurrency_group() and AGGREGATORS copy these: change them together.
        groups = {
            "test-gate.yml": "test-gate-${{ github.workflow }}-${{ github.event_name == 'schedule' && 'nightly' || "
                             "github.event.pull_request.number || github.ref }}-${{ github.run_attempt > 1 && "
                             "github.run_id || 'first' }}",
            "e2e-gate.yml": "e2e-gate-${{ github.workflow }}-${{ github.event.action == 'labeled' && "
                            "github.event.label.name != 'full-e2e' && format('label-{0}-', github.run_id) || '' }}"
                            "${{ github.event_name == 'workflow_dispatch' && "
                            "format('dispatch-j{0}-', inputs.local_jobs) || '' }}${{ github.event_name != 'workflow_dispatch' && "
                            "github.run_attempt != '1' && format('rerun-{0}-', github.event.pull_request.head.sha "
                            "|| github.sha) || '' }}${{ github.event.pull_request.number || github.ref }}",
            "static-analysis.yml": "static-analysis-${{ github.workflow }}-${{ github.event.pull_request.number "
                                   "|| github.ref }}",
            "sonarcloud.yml": "sonarcloud-${{ github.event.pull_request.number || github.ref }}",
            "e2e-classic-distribution-gate.yml": "e2e-classic-distribution-${{ github.event.action == 'labeled' && "
                                                 "github.event.label.name != 'full-e2e' && format('label-{0}-', "
                                                 "github.run_id) || '' }}${{ github.event.pull_request.number || "
                                                 "format('{0}-{1}', github.ref, inputs.packaged_mode) }}"
                                                 "${{ github.event_name == 'pull_request' && "
                                                 "github.run_attempt != '1' && format('-rerun-{0}', github.run_id) "
                                                 "|| '' }}",
            "deployment-validation.yml": "deployment-validation-${{ github.event.action == 'labeled' && "
                                         "github.event.label.name != 'full-e2e' && format('label-{0}-', github.run_id) "
                                         "|| '' }}${{ github.event.pull_request.number || github.ref }}"
                                         "-${{ github.run_attempt > 1 && github.run_id || 'first' }}",
        }
        cancels = {
            "test-gate.yml": "true", "e2e-gate.yml": "${{ github.event_name != 'workflow_dispatch' }}",
            "static-analysis.yml": "true", "sonarcloud.yml": "true",
            "e2e-classic-distribution-gate.yml": "${{ github.event_name == 'pull_request' }}",
            "deployment-validation.yml": "${{ github.event_name == 'pull_request' }}",
        }
        self.assertEqual(sorted(groups), sorted(report.CI_WORKFLOWS))
        for workflow in report.CI_WORKFLOWS:
            with self.subTest(workflow=workflow):
                block = re.search(r"\nconcurrency:\n(.*?)\n(?=[a-z])", self._text(workflow), re.DOTALL)
                assert block is not None
                self.assertIn(f"  group: {groups[workflow]}\n", block.group(1) + "\n")
                self.assertIn(f"  cancel-in-progress: {cancels[workflow]}", block.group(1))
        for workflow, names in report.AGGREGATORS.items():
            for name in names:
                with self.subTest(aggregator=name):
                    # A name is literal, or a quoted operand of the job's name expression.
                    line = rf"^    name: (?:{re.escape(name)}|\$\{{\{{ [^\n]*'{re.escape(name)}' [^\n]*\}}\}})\n"
                    job = re.search(rf"{line}(.*?)(?=^  [a-z0-9-]+:\n|\Z)",
                                    self._text(workflow), re.MULTILINE | re.DOTALL)
                    head = re.search(rf"((?:^    .*\n)*?){line}", self._text(workflow), re.MULTILINE)
                    assert job is not None and head is not None
                    text = head.group(1) + job.group(1)
                    self.assertIn("    needs:", text)
                    self.assertTrue("always()" in text or "!cancelled()" in text, text)

    def test_the_nightly_test_gate_is_a_scope_of_its_own(self):
        # run_scope() copies this: the scheduled run skips the PostgreSQL shards and their aggregator.
        text = self._text("test-gate.yml")
        self.assertIn("\n  schedule:\n", text)
        jobs = self._jobs("test-gate.yml")
        for job in ("postgres-helpers-shards", "postgres-helpers"):
            with self.subTest(job=job):
                self.assertIn("github.event_name != 'schedule'", jobs[job].split("steps:", 1)[0])
        for job in ("docs-only-plan", "unit-api-contract"):
            with self.subTest(job=job):
                self.assertNotIn("github.event_name != 'schedule'", jobs[job].split("steps:", 1)[0])
        self.assertEqual(report.run_scope("test-gate.yml", {"event": "schedule"}), "nightly-unit")
        for workflow in report.CI_WORKFLOWS:
            self.assertEqual(report.run_scope(workflow, {"event": "pull_request"}), "pull-request")
        for workflow in set(report.CI_WORKFLOWS) - {report.CLASSIC}:
            self.assertEqual(report.run_scope(workflow, {"event": "workflow_dispatch"}), "full")
        for workflow in set(report.CI_WORKFLOWS) - {"test-gate.yml"}:
            with self.subTest(workflow=workflow):
                self.assertNotIn("\n  schedule:", self._text(workflow).split("\njobs:\n", 1)[0])

    def test_the_classic_scope_comes_from_the_job_names_and_an_e2e_dispatch_runs_everything_unless_it_asks(self):
        # run_scope() reads these names; the E2E gate forces the full suite for a dispatch without push_set.
        jobs = self._jobs(report.CLASSIC)
        self.assertIn(f"    name: {report.CLASSIC_SHARD}${{{{ matrix.shard }}}}/${{{{ matrix.total }}}})\n",
                      jobs["packaged-frontend"])
        self.assertIn(f"    name: {report.CLASSIC_SMOKE}\n", jobs["packaged-smoke"])
        self.assertIn("inputs.packaged_mode == 'smoke'", jobs["packaged-smoke"])
        plan = self._text("e2e-gate.yml").split("\n  e2e-plan:\n", 1)[1].split("\n  e2e:\n", 1)[0]
        self.assertIn('if [[ "$EVENT_NAME" == "pull_request" || "$PUSH_SET" == "true" ]]; then', plan)
        self.assertIn('EVENT_NAME: ${{ github.event_name }}', plan)
        self.assertRegex(plan, r"else\n\s+# Any other workflow_dispatch .* runs the complete suite\.\n"
                               r"\s+echo \"ref=\" >> \"\$GITHUB_OUTPUT\"\n\s+echo \"force=1\"")
        on = self._text("e2e-gate.yml").split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
        self.assertEqual(re.findall(r"^  ([a-z_]+):", on, re.MULTILINE), ["pull_request", "workflow_dispatch"])

    def test_the_advisory_scans_keep_their_triggers_concurrency_and_job_names(self):
        """The weekly master run adds no trigger: pull request paths, cancellation and check names stay."""
        frozen = {
            "runtime-sbom-pilot.yml": "03a8eb20f73fda73",
            "schemathesis-readonly-pilot.yml": "282bbe46bc787654",
            "schemathesis-mutations.yml": "03ad31022bd2fee8",
            "axe-playwright-advisory.yml": "80bf868d1d51bbd9",
            "static-analysis.yml": "adb2a74a12191981",
        }
        self.assertEqual(sorted(frozen), sorted({advisory.workflow for advisory in report.ADVISORIES}))
        for workflow, expected in frozen.items():
            with self.subTest(workflow=workflow):
                text = self._text(workflow)
                on = re.search(r"\non:\n(.*?)\n(?=[a-z])", text, re.DOTALL)
                concurrency = re.search(r"\nconcurrency:\n(.*?)\n(?=[a-z])", text, re.DOTALL)
                assert on is not None and concurrency is not None
                self.assertIn("  pull_request:\n", on.group(1))
                self.assertIn("  workflow_dispatch:", on.group(1))
                self.assertNotIn("  schedule:", on.group(1))
                names = "\n".join(re.findall(r"^(?:  [a-z0-9-]+:|    name: .+)$", text.split("\njobs:\n", 1)[1],
                                             re.MULTILINE))
                digest = hashlib.sha256(f"{on.group(1)}\n--\n{concurrency.group(1)}\n--\n{names}".encode())
                self.assertEqual(digest.hexdigest()[:16], expected)

    def test_a_dispatched_schemathesis_scan_runs_on_a_disposable_test_instance(self):
        for workflow in ("schemathesis-readonly-pilot.yml", "schemathesis-mutations.yml"):
            with self.subTest(workflow=workflow):
                text = same_for_every_event(self._text(workflow))
                job = text.split("\njobs:\n", 1)[1]
                # The same job serves every trigger: only a pull request's leniency differs.
                self.assertNotIn("github.event_name", job)
                setup = job.find("        uses: ./.github/actions/postgres\n")
                scan = job.find("scripts/ci/schemathesis_")
                self.assertTrue(0 <= setup < scan, "PostgreSQL MUST start before the scan")
                self.assertIn("PRKS_TEST_DATABASE_URL: postgresql://postgres@127.0.0.1:5432/postgres", job)
                self.assertRegex(job, r"env:\n          PRKS_TESTING: \"1\"\n(?:.*\n)?        run: python "
                                      r"scripts/ci/schemathesis_(pilot|mutations)\.py\n")

    def test_the_workflow_token_is_the_only_trusted_commenter(self):
        self.assertEqual(report.REPORTER_LOGIN, "github-actions[bot]")


if __name__ == "__main__":
    unittest.main()
