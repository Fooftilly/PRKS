"""Review-aware CI: the policy, the resume rules and the gated workflows."""

from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import email.message
import http.client
import io
import json
import os
import re
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

import yaml

from scripts.ci import review_gate as rg

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github/workflows"
RESUME = WORKFLOWS / "review-aware-ci-resume.yml"
SIGNAL = ".github/workflows/review-thread-signal.yml"
REPO = "Fooftilly/PRKS"
NOW = dt.datetime(2026, 12, 7, 12, 0, tzinfo=dt.timezone.utc)
HEAD = "a" * 40
# Required checks (master ruleset) produced by the gated workflows.
REQUIRED_JOBS = {
    "test-gate.yml": {"unit-api-contract", "postgres-helpers"},
    "e2e-gate.yml": {"e2e-result"},
    "deployment-validation.yml": {"gate"},
    "e2e-classic-distribution-gate.yml": set(),
}
# The whole condition of each required job: nothing that a deferral sets may
# skip it before it fails at its deferral step.
REQUIRED_CONDITIONS = {
    "unit-api-contract": "${{ !cancelled() }}",
    "postgres-helpers": "${{ always() && !cancelled() && github.event_name != 'schedule' }}",
    "e2e-result": "always() && !cancelled() && (github.event.action != 'labeled' || github.event.label.name == 'full-e2e')",
    "gate": "!cancelled() && (github.event.action != 'labeled' || github.event.label.name == 'full-e2e')",
}
# Cheap jobs that run while tests are deferred.
UNGATED_JOBS = {
    "test-gate.yml": {"docs-only-plan", "interaction-report"},
    "e2e-gate.yml": {"e2e-plan"},
    "deployment-validation.yml": {"scope"},
    "e2e-classic-distribution-gate.yml": {"packaged-frontend", "packaged-smoke"},
}


def _load(path: Path) -> dict:
    flow = yaml.safe_load(path.read_text(encoding="utf-8"))
    flow["on"] = flow.pop(True, flow.get("on"))
    return flow


def _threads_page(nodes, *, total=None, cursor=None, errors=None):
    payload = {
        "data": {
            "repository": {
                "pullRequest": {
                    "reviewThreads": {
                        "totalCount": len(nodes) if total is None else total,
                        "pageInfo": {
                            "hasNextPage": cursor is not None,
                            "endCursor": cursor,
                        },
                        "nodes": [{"isResolved": r, "isOutdated": o} for r, o in nodes],
                    }
                }
            }
        }
    }
    if errors:
        payload["errors"] = errors
    return payload


def _run(**changes):
    run = {
        "id": 101,
        "path": ".github/workflows/test-gate.yml",
        "event": "pull_request",
        "status": "completed",
        "conclusion": "failure",
        "run_attempt": 1,
        "created_at": "2026-12-07T10:00:00Z",
        "head_sha": HEAD,
        "head_branch": "feature",
        "repository": {"full_name": REPO},
        "head_repository": {"full_name": REPO},
        "pull_requests": [
            {"number": 7, "head": {"sha": HEAD}, "base": {"ref": "master"}},
        ],
    }
    run.update(changes)
    return run


def _pr(**changes):
    pr = {
        "number": 7,
        "state": "open",
        "head": {"sha": HEAD, "ref": "feature", "repo": {"full_name": REPO}},
        "base": {"ref": "master", "repo": {"full_name": REPO}},
    }
    pr.update(changes)
    return pr


def _step(name, conclusion):
    return {"name": name, "status": "completed", "conclusion": conclusion}


def _job(name, conclusion, steps=()):
    return {
        "name": name,
        "status": "completed",
        "conclusion": conclusion,
        "steps": list(steps),
    }


def _deferred_jobs():
    return [
        _job(
            rg.GATE_JOB,
            "failure",
            [
                _step("Checkout the base commit's policy", "success"),
                _step("Decide", "success"),
                _step(rg.OBSERVE_STEP, "skipped"),
                _step(rg.DEFER_STEP, "failure"),
            ],
        ),
        _job("PostgreSQL docs-only scope", "success", [_step("Classify", "success")]),
        _job(
            "Unit / API / contract tests",
            "failure",
            [_step(rg.DEFER_STEP, "failure"), _step("Checkout repository", "skipped")],
        ),
        _job("PostgreSQL helpers (1/4)", "skipped"),
        _job("PostgreSQL helper tests", "failure", [_step(rg.DEFER_STEP, "failure")]),
    ]


class FakeGitHub(rg.GitHub):
    def __init__(
        self,
        *,
        runs=None,
        jobs=None,
        threads=None,
        pr=None,
        pr_now=None,
        fresh=None,
        post=201,
        runs_then=None,
        quota=(5000, 0.0),
    ):
        super().__init__("token", REPO)
        self.runs = runs or {}
        self.runs_then = runs_then
        self.listed: dict[str, int] = {}
        self.jobs = jobs or {}
        self.thread_answer = threads
        self.pr = pr or _pr()
        self.pr_now = pr_now or self.pr
        self.fresh = fresh
        self.post = post
        self.quota = quota
        self.calls: list[tuple[str, str]] = []

    def get(self, path, **query):
        self.calls.append(("GET", path))
        if path == "actions/runs" and "head_sha" in query:
            self.listed["head"] = self.listed.get("head", 0) + 1
            runs = self.runs
            if self.runs_then is not None and self.listed["head"] > 1:
                runs = self.runs_then
            found = [
                r
                for name, listed in runs.items()
                for r in listed
                if r.get("head_sha") == query["head_sha"]
            ]
            return {"total_count": len(found), "workflow_runs": found}
        if path.startswith("actions/workflows/"):
            name = path.split("/")[2]
            return {"workflow_runs": [r for r in self.runs.get(name, [])]}
        if path == "actions/runs":
            found = [
                r
                for listed in self.runs.values()
                for r in listed
                if r.get("conclusion") == query.get("status")
            ]
            return {"total_count": len(found), "workflow_runs": found}
        if path.startswith("pulls") and path != "pulls/7" and "state" in query:
            return [self.pr] if query.get("page") == 1 else []
        match = re.fullmatch(r"actions/runs/(\d+)/attempts/(\d+)/jobs", path)
        if match:
            return {"jobs": self.jobs[(int(match.group(1)), int(match.group(2)))]}
        match = re.fullmatch(r"actions/runs/(\d+)/jobs", path)
        if match:
            found = self.jobs[int(match.group(1))]
            return {"total_count": len(found), "jobs": found}
        match = re.fullmatch(r"actions/runs/(\d+)", path)
        if match:
            if self.fresh is not None:
                return self.fresh
            for runs in self.runs.values():
                for run in runs:
                    if run["id"] == int(match.group(1)):
                        return run
        if path == "pulls/7":
            return self.pr_now
        raise AssertionError("unexpected GET " + path)

    def threads(self, number: int) -> rg.Threads:
        self.calls.append(("GRAPHQL", "reviewThreads %d" % number))
        if isinstance(self.thread_answer, Exception):
            raise self.thread_answer
        if not isinstance(self.thread_answer, rg.Threads):
            raise AssertionError("no thread answer configured")
        return self.thread_answer

    def job_quota(self):
        self.calls.append(("GET", "rate_limit"))
        if isinstance(self.quota, Exception):
            raise self.quota
        return self.quota

    def rerun_failed_jobs(self, run_id):
        self.calls.append(("POST", "actions/runs/%d/rerun-failed-jobs" % run_id))
        answer = self.post.pop(0) if isinstance(self.post, list) else self.post
        if isinstance(answer, Exception):
            raise answer
        return answer

    def posts(self):
        return [path for method, path in self.calls if method == "POST"]


class DecisionTests(unittest.TestCase):
    def decide(self, **changes):
        args = {
            "mode": "enforce",
            "event": "pull_request",
            "run_attempt": 1,
            "triggering_actor": "someone",
            "threads": rg.Threads(3, 2, 1),
            "lookup_error": None,
        }
        args.update(changes)
        return rg.decide(**args)

    def test_enforce_defers_while_a_thread_is_unresolved(self):
        decision = self.decide()
        self.assertTrue(decision.defer)
        self.assertTrue(decision.would_defer)
        self.assertIn(
            "2 of 3 review threads are unresolved (1 outdated)", decision.reason
        )

    def test_an_outdated_unresolved_thread_still_defers(self):
        self.assertTrue(self.decide(threads=rg.Threads(1, 1, 1)).defer)

    def test_resolved_threads_run_the_tests(self):
        self.assertFalse(self.decide(threads=rg.Threads(4, 0, 0)).would_defer)

    def test_observation_mode_only_records(self):
        decision = self.decide(mode="observe")
        self.assertFalse(decision.defer)
        self.assertTrue(decision.would_defer)

    def test_off_or_unknown_modes_run_the_tests(self):
        for value in (None, "", "off", "true", "on"):
            with self.subTest(value=value):
                self.assertFalse(self.decide(mode=rg.mode_from(value)).would_defer)

    def test_mode_from_accepts_only_known_words(self):
        self.assertEqual(rg.mode_from(" Enforce\n"), "enforce")
        self.assertEqual(rg.mode_from("observe"), "observe")
        for value in (None, "", "true", "1", "enforced"):
            self.assertEqual(rg.mode_from(value), "off")

    def test_other_events_always_run_the_tests(self):
        for event in ("workflow_dispatch", "schedule", "push", "merge_group"):
            with self.subTest(event=event):
                self.assertFalse(self.decide(event=event).would_defer)

    def test_a_lookup_failure_or_missing_result_runs_the_tests(self):
        for error in ("GraphQL answered 502", None):
            with self.subTest(error=error):
                decision = self.decide(threads=None, lookup_error=error)
                self.assertFalse(decision.defer)
                self.assertFalse(decision.would_defer)

    def test_a_person_rerunning_overrides_but_a_bot_rerun_decides_again(self):
        self.assertFalse(self.decide(run_attempt=2, triggering_actor="Fooftilly").defer)
        for bot in ("github-actions[bot]", "mergify[bot]", "dependabot[bot]"):
            with self.subTest(bot=bot):
                self.assertTrue(self.decide(run_attempt=2, triggering_actor=bot).defer)
        self.assertTrue(self.decide(run_attempt=1, triggering_actor="Fooftilly").defer)
        self.assertTrue(self.decide(run_attempt=2, triggering_actor="").defer)


class ThreadPageTests(unittest.TestCase):
    def test_counts_every_page(self):
        pages = {
            None: _threads_page([(True, False), (False, True)], total=3, cursor="c1"),
            "c1": _threads_page([(False, False)], total=3),
        }
        threads = rg.count_threads(lambda cursor: pages[cursor])
        self.assertEqual(threads, rg.Threads(3, 2, 1))

    def test_no_threads(self):
        self.assertEqual(
            rg.count_threads(lambda cursor: _threads_page([])), rg.Threads(0, 0, 0)
        )

    def test_refuses_doubtful_answers(self):
        missing_pr = {"data": {"repository": {"pullRequest": None}}}
        bad_flag = _threads_page([(True, False)])
        bad_flag["data"]["repository"]["pullRequest"]["reviewThreads"]["nodes"][0][
            "isResolved"
        ] = None
        cases = {
            "errors": _threads_page([], errors=[{"message": "rate limited"}]),
            "no data": {"data": None},
            "no pull request": missing_pr,
            "not an object": [],
            "no resolved flag": bad_flag,
            "short page": _threads_page([(True, False)], total=2),
        }
        for name, payload in cases.items():
            with self.subTest(name=name), self.assertRaises(rg.ReviewLookupError):
                rg.count_threads(lambda cursor, payload=payload: payload)

    def test_refuses_a_next_page_without_cursor(self):
        page = _threads_page([(True, False)], total=2, cursor="x")
        page["data"]["repository"]["pullRequest"]["reviewThreads"]["pageInfo"][
            "endCursor"
        ] = None
        with self.assertRaises(rg.ReviewLookupError):
            rg.count_threads(lambda cursor: page)

    def test_refuses_threads_that_change_while_read(self):
        pages = {
            None: _threads_page([(True, False)], total=2, cursor="c"),
            "c": _threads_page([(True, False)], total=3),
        }
        with self.assertRaises(rg.ReviewLookupError):
            rg.count_threads(lambda cursor: pages[cursor])

    def test_stops_after_the_page_limit(self):
        with self.assertRaises(rg.ReviewLookupError):
            rg.count_threads(
                lambda cursor: _threads_page(
                    [(True, False)], total=10**6, cursor="again"
                )
            )


class Response(io.BytesIO):
    def __init__(self, status, payload):
        super().__init__(json.dumps(payload).encode())
        self.status = status


class DecideCommandTests(unittest.TestCase):
    def run_decide(self, opener, *, mode="enforce", attempt="1", actor="author"):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp, "out")
            summary = Path(tmp, "summary")
            env = {
                "PRKS_REVIEW_AWARE_CI": mode,
                "GITHUB_EVENT_NAME": "pull_request",
                "GITHUB_RUN_ATTEMPT": attempt,
                "PRKS_TRIGGERING_ACTOR": actor,
                "GITHUB_TOKEN": "t",
                "GITHUB_REPOSITORY": REPO,
                "GITHUB_OUTPUT": str(output),
                "GITHUB_STEP_SUMMARY": str(summary),
            }
            with (
                mock.patch.dict(os.environ, env, clear=True),
                mock.patch("urllib.request.urlopen", opener),
                mock.patch("sys.stdout", io.StringIO()),
            ):
                self.assertEqual(rg.main(["decide", "--pr", "7"]), 0)
            lines = output.read_text().splitlines()
            return dict(line.split("=", 1) for line in lines), summary.read_text()

    def test_unresolved_threads_defer_in_enforce_mode(self):
        outputs, summary = self.run_decide(
            lambda request, timeout: Response(200, _threads_page([(False, False)]))
        )
        self.assertEqual(outputs["defer"], "true")
        self.assertIn("| enforce | 1 | 1 of 1 | yes |", summary)

    def test_http_and_network_failures_run_the_tests(self):
        def http_error(request, timeout):
            raise urllib.error.HTTPError(
                request.full_url, 502, "bad", email.message.Message(), None
            )

        def offline(request, timeout):
            raise urllib.error.URLError("down")

        def not_json(request, timeout):
            return _Raw(b"<html>")

        def truncated(request, timeout):
            answer = _Raw(b"")
            answer.read = mock.Mock(side_effect=http.client.IncompleteRead(b"{"))
            return answer

        for opener in (http_error, offline, not_json, truncated):
            with self.subTest(opener=opener.__name__):
                outputs, _ = self.run_decide(opener)
                self.assertEqual(outputs["defer"], "false")
                self.assertEqual(outputs["would_defer"], "false")

    def test_no_decision_is_written_when_the_summary_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp, "out")
            env = {
                "PRKS_REVIEW_AWARE_CI": "enforce",
                "GITHUB_EVENT_NAME": "pull_request",
                "GITHUB_TOKEN": "t",
                "GITHUB_REPOSITORY": REPO,
                "GITHUB_OUTPUT": str(output),
                "GITHUB_STEP_SUMMARY": tmp,
            }
            page = _threads_page([(False, False)])
            with (
                mock.patch.dict(os.environ, env, clear=True),
                mock.patch(
                    "urllib.request.urlopen",
                    lambda request, timeout: Response(200, page),
                ),
                mock.patch("sys.stdout", io.StringIO()),
                self.assertRaises(OSError),
            ):
                rg.main(["decide", "--pr", "7"])
            self.assertFalse(output.exists())

    def test_graphql_errors_run_the_tests(self):
        payload = _threads_page([(False, False)], errors=[{"message": "x"}])
        outputs, _ = self.run_decide(lambda request, timeout: Response(200, payload))
        self.assertEqual(outputs["defer"], "false")

    def test_a_person_rerun_needs_no_lookup(self):
        def refuse(request, timeout):
            raise AssertionError("no lookup expected")

        outputs, summary = self.run_decide(refuse, attempt="2", actor="Fooftilly")
        self.assertEqual(outputs["defer"], "false")
        self.assertIn("GitHub API: 0 requests", summary)

    def test_off_needs_no_lookup(self):
        def refuse(request, timeout):
            raise AssertionError("no lookup expected")

        outputs, summary = self.run_decide(refuse, mode="")
        self.assertEqual(outputs["defer"], "false")
        self.assertIn("GitHub API: 0 requests", summary)

    def test_the_lookup_sends_the_paginated_thread_query(self):
        seen = []

        def opener(request, timeout):
            seen.append(json.loads(request.data))
            cursor = seen[-1]["variables"]["after"]
            if cursor is None:
                return Response(
                    200, _threads_page([(True, False)], total=2, cursor="n")
                )
            return Response(200, _threads_page([(False, True)], total=2))

        outputs, _ = self.run_decide(opener)
        self.assertEqual(outputs["defer"], "true")
        self.assertEqual([s["variables"]["after"] for s in seen], [None, "n"])
        self.assertEqual(seen[0]["variables"]["number"], 7)
        self.assertIn("isResolved", seen[0]["query"])


class _Raw(io.BytesIO):
    status = 200


class RunProofTests(unittest.TestCase):
    def test_a_deferred_run_is_resumable(self):
        self.assertEqual(
            rg.deferral_state(_run(), _deferred_jobs(), NOW)[0], "deferred"
        )

    def test_runs_that_were_not_deferred_are_left_alone(self):
        jobs = _deferred_jobs()
        jobs[0]["steps"][-1]["conclusion"] = "skipped"
        jobs[0]["conclusion"] = "success"
        cases = {
            "in progress": (
                _run(status="in_progress", conclusion=None),
                _deferred_jobs(),
            ),
            "passed": (_run(conclusion="success"), _deferred_jobs()),
            "cancelled": (_run(conclusion="cancelled"), _deferred_jobs()),
            "no deferral": (_run(), jobs),
            "no gate": (_run(), _deferred_jobs()[1:]),
        }
        for name, (run, found) in cases.items():
            with self.subTest(name=name):
                self.assertEqual(rg.deferral_state(run, found, NOW)[0], "none")

    def test_a_gate_that_failed_elsewhere_is_not_a_deferral(self):
        jobs = _deferred_jobs()
        jobs[0]["steps"][1]["conclusion"] = "failure"
        self.assertEqual(rg.deferral_state(_run(), jobs, NOW)[0], "none")

    def test_a_real_failure_beside_a_deferral_is_never_retried(self):
        jobs = _deferred_jobs()
        jobs[1] = _job(
            "PostgreSQL docs-only scope", "failure", [_step("Classify", "failure")]
        )
        self.assertEqual(
            rg.deferral_state(_run(), jobs, NOW),
            ("stuck", "job 'PostgreSQL docs-only scope' failed as well"),
        )
        jobs = _deferred_jobs()
        jobs[2]["steps"].append(_step("Run tests", "failure"))
        self.assertEqual(rg.deferral_state(_run(), jobs, NOW)[0], "stuck")

    def test_attempt_and_age_limits(self):
        self.assertEqual(
            rg.deferral_state(_run(run_attempt=rg.MAX_ATTEMPTS), _deferred_jobs(), NOW)[
                0
            ],
            "stuck",
        )
        old = (NOW - rg.MAX_RUN_AGE).strftime("%Y-%m-%dT%H:%M:%SZ")
        self.assertEqual(
            rg.deferral_state(_run(created_at=old), _deferred_jobs(), NOW)[0], "stuck"
        )
        self.assertEqual(
            rg.deferral_state(_run(created_at=None), _deferred_jobs(), NOW)[0], "stuck"
        )
        self.assertEqual(
            rg.deferral_state(_run(run_attempt="2"), _deferred_jobs(), NOW)[0], "stuck"
        )

    def test_the_run_must_be_this_pull_requests_current_head(self):
        cases = {
            "other repository": (_run(repository={"full_name": "x/y"}), _pr()),
            "ungated workflow": (
                _run(path=".github/workflows/static-analysis.yml"),
                _pr(),
            ),
            "push run": (_run(event="push"), _pr()),
            "older head": (_run(head_sha="b" * 40), _pr()),
            "closed": (_run(), _pr(state="closed")),
            "other base": (
                _run(),
                _pr(base={"ref": "release", "repo": {"full_name": REPO}}),
            ),
            "other pull request": (
                _run(
                    pull_requests=[
                        {"number": 8, "head": {"sha": HEAD}, "base": {"ref": "master"}}
                    ]
                ),
                _pr(),
            ),
            "fork branch mismatch": (
                _run(pull_requests=[], head_branch="other"),
                _pr(),
            ),
            "no head": (_run(), _pr(head={})),
        }
        for name, (run, pr) in cases.items():
            with self.subTest(name=name):
                self.assertIsNotNone(rg.run_belongs_to(run, pr, REPO))
        fork = _pr(
            head={"sha": HEAD, "ref": "feature", "repo": {"full_name": "fork/PRKS"}}
        )
        self.assertIsNone(
            rg.run_belongs_to(
                _run(pull_requests=[], head_repository={"full_name": "fork/PRKS"}),
                fork,
                REPO,
            )
        )
        self.assertIsNone(
            rg.run_belongs_to(
                _run(path=".github/workflows/e2e-gate.yml@refs/pull/7/merge"),
                _pr(),
                REPO,
            )
        )


class ResumeTests(unittest.TestCase):
    def client(self, **changes):
        args = {
            "runs": {
                "test-gate.yml": [_run()],
                "e2e-gate.yml": [
                    _run(
                        id=102,
                        path=".github/workflows/e2e-gate.yml",
                        conclusion="success",
                    )
                ],
            },
            "jobs": {101: _deferred_jobs()},
            "threads": rg.Threads(2, 0, 0),
        }
        args.update(changes)
        return FakeGitHub(**args)

    def resume(self, client, mode="enforce", dry_run=False):
        return rg.resume_pull_request(
            client, client.pr, mode=mode, dry_run=dry_run, now=NOW
        )

    def test_resolved_threads_resume_the_deferred_run_once(self):
        client = self.client()
        outcomes = self.resume(client)
        self.assertEqual([(o.run_id, o.action) for o in outcomes], [(101, "resumed")])
        self.assertEqual(client.posts(), ["actions/runs/101/rerun-failed-jobs"])

    def test_a_later_run_for_another_label_does_not_hide_the_deferred_run(self):
        path = ".github/workflows/e2e-gate.yml"
        deferred = _run(id=101, path=path)
        other = _run(id=103, path=path, conclusion="skipped", created_at="2027-01-01T00:00:00Z")
        client = self.client(runs={"e2e-gate.yml": [deferred, other]})
        self.assertEqual([(o.run_id, o.action) for o in self.resume(client)], [(101, "resumed")])

    def test_a_wait_resumes_once_the_threads_are_resolved(self):
        client = self.client()
        answers = [rg.Threads(2, 1, 0), rg.Threads(2, 1, 0), rg.Threads(2, 0, 0)]

        def threads(number: int) -> rg.Threads:
            client.calls.append(("GRAPHQL", "reviewThreads"))
            return answers.pop(0)

        client.threads = threads
        sleeps = []
        outcomes = rg.resume_pull_request(
            client,
            client.pr,
            mode="enforce",
            dry_run=False,
            now=NOW,
            wait_seconds=60,
            sleep=sleeps.append,
        )
        self.assertEqual([o.action for o in outcomes], ["resumed"])
        self.assertEqual(sleeps, [rg.POLL_SECONDS, rg.POLL_SECONDS])

    def test_a_wait_ends_at_its_limit(self):
        client = self.client(threads=rg.Threads(2, 1, 0))
        sleeps = []
        outcomes = rg.resume_pull_request(
            client,
            client.pr,
            mode="enforce",
            dry_run=False,
            now=NOW,
            wait_seconds=50,
            sleep=sleeps.append,
        )
        self.assertEqual([o.action for o in outcomes], ["waiting"])
        self.assertEqual(sum(sleeps), 60)
        self.assertEqual(client.posts(), [])

    def test_no_deferred_run_means_no_wait(self):
        client = self.client(runs={"test-gate.yml": [_run(conclusion="success")]})
        sleeps = []
        rg.resume_pull_request(
            client,
            client.pr,
            mode="enforce",
            dry_run=False,
            now=NOW,
            wait_seconds=120,
            sleep=sleeps.append,
        )
        self.assertEqual(sleeps, [])

    def test_open_threads_keep_waiting(self):
        client = self.client(threads=rg.Threads(2, 1, 0))
        self.assertEqual([o.action for o in self.resume(client)], ["waiting"])
        self.assertEqual(client.posts(), [])

    def test_a_lookup_failure_resumes_nothing(self):
        client = self.client(threads=rg.ReviewLookupError("GraphQL answered 502"))
        self.assertEqual([o.action for o in self.resume(client)], ["error"])
        self.assertEqual(client.posts(), [])

    def test_a_real_test_failure_is_neither_awaited_nor_an_error(self):
        failed = [_job(rg.GATE_JOB, "success"), _job("Unit / API / contract tests", "failure",
                                                     [_step("Run unit tests", "failure")])]
        sleeps = []
        for threads in (rg.Threads(2, 1, 0), rg.ReviewLookupError("GraphQL answered 502")):
            with self.subTest(threads=threads):
                client = self.client(jobs={101: failed}, threads=threads)
                outcomes = rg.resume_pull_request(client, client.pr, mode="enforce", dry_run=False, now=NOW,
                                                  wait_seconds=120, sleep=sleeps.append)
                self.assertEqual([o.action for o in outcomes], [])
                self.assertEqual(client.posts(), [])
        self.assertEqual(sleeps, [])

    def test_a_sweep_names_an_unchecked_run_while_threads_are_open(self):
        client = self.client(threads=rg.Threads(2, 1, 0))
        (outcome,) = self.resume(client)
        self.assertEqual(outcome.action, "waiting")
        self.assertIn("deferral not checked", outcome.detail)
        self.assertNotIn(("GET", "actions/runs/101/jobs"), client.calls)

    def test_dry_run_resumes_nothing(self):
        client = self.client()
        self.assertEqual(
            [o.action for o in self.resume(client, dry_run=True)], ["would-resume"]
        )
        self.assertEqual(client.posts(), [])

    def test_off_and_observe_resume_without_a_lookup(self):
        for mode in ("off", "observe"):
            with self.subTest(mode=mode):
                client = self.client(threads=AssertionError("no lookup"))
                self.assertEqual(
                    [o.action for o in self.resume(client, mode=mode)], ["resumed"]
                )
                self.assertNotIn("GRAPHQL", [method for method, _ in client.calls])

    def test_no_deferred_run_needs_no_lookup(self):
        client = self.client(
            runs={"test-gate.yml": [_run(conclusion="success")]},
            threads=AssertionError("no lookup"),
        )
        self.assertEqual(self.resume(client), [])

    def test_the_run_is_checked_again_just_before_the_rerun(self):
        cases = {
            "re-run by another actor": {"fresh": _run(run_attempt=2)},
            "running again": {"fresh": _run(status="in_progress", conclusion=None)},
            "head moved": {
                "pr_now": _pr(
                    head={
                        "sha": "c" * 40,
                        "ref": "feature",
                        "repo": {"full_name": REPO},
                    }
                )
            },
            "closed meanwhile": {"pr_now": _pr(state="closed")},
            "passed meanwhile": {"fresh": _run(conclusion="success")},
            "another run": {"fresh": _run(created_at="2026-12-07T11:00:00Z")},
            "newer run of the same head": {
                "runs_then": {
                    "test-gate.yml": [
                        _run(),
                        _run(id=103, created_at="2026-12-07T11:00:00Z"),
                    ]
                }
            },
        }
        for name, change in cases.items():
            with self.subTest(name=name):
                client = self.client(**change)
                outcomes = self.resume(client)
                self.assertEqual([o.action for o in outcomes], ["skipped"])
                self.assertEqual(client.posts(), [])

    def test_the_resume_command_fails_after_an_error(self):
        for post, status in ((201, 0), (403, 1)):
            with self.subTest(post=post):
                client = self.client(post=post)
                env = {"PRKS_REVIEW_AWARE_CI": "enforce"}
                with (
                    mock.patch.dict(os.environ, env, clear=True),
                    mock.patch.object(rg, "_client", return_value=client),
                    mock.patch("sys.stdout", io.StringIO()),
                ):
                    self.assertEqual(rg.main(["resume", "--pr", "7"]), status)
                self.assertEqual(len(client.posts()), 1)

    def test_a_refused_rerun_is_reported(self):
        client = self.client(post=403)
        self.assertEqual(
            [(o.action, o.detail) for o in self.resume(client)],
            [("error", "re-run answered 403")],
        )

    def test_stuck_runs_are_reported_and_left_alone(self):
        client = self.client(
            runs={"test-gate.yml": [_run(run_attempt=rg.MAX_ATTEMPTS)]}
        )
        self.assertEqual([o.action for o in self.resume(client)], ["stuck"])
        self.assertEqual(client.posts(), [])

    def test_another_pull_requests_run_of_the_same_sha_is_ignored(self):
        other = _run(
            id=103,
            created_at="2026-12-07T11:00:00Z",
            conclusion="success",
            head_branch="copy",
            pull_requests=[
                {"number": 8, "head": {"sha": HEAD}, "base": {"ref": "master"}}
            ],
        )
        client = self.client(runs={"test-gate.yml": [_run(), other]})
        self.assertEqual([o.action for o in self.resume(client)], ["resumed"])

    def test_a_lost_rerun_answer_does_not_stop_the_sweep(self):
        second = _run(id=102, path=".github/workflows/e2e-gate.yml")
        client = self.client(
            runs={"test-gate.yml": [_run()], "e2e-gate.yml": [second]},
            jobs={101: _deferred_jobs(), 102: _deferred_jobs()},
            post=[rg.ReviewLookupError("GitHub did not answer (reset)"), 201],
        )
        outcomes = self.resume(client)
        self.assertEqual([o.action for o in outcomes], ["error", "resumed"])
        self.assertEqual(len(client.posts()), 2)

    def test_only_the_newest_run_of_the_head_counts(self):
        newer = _run(id=103, created_at="2026-12-07T11:00:00Z", conclusion="success")
        client = self.client(runs={"test-gate.yml": [_run(), newer]})
        self.assertEqual(self.resume(client), [])

    def test_summary_lists_each_outcome(self):
        text = rg.outcome_summary(
            "enforce",
            [
                rg.Outcome(
                    7, ".github/workflows/test-gate.yml", 101, "resumed", "attempt 2"
                )
            ],
        )
        self.assertIn("| #7 | test-gate.yml | 101 | resumed | attempt 2 |", text)
        self.assertIn("No deferred run was found.", rg.outcome_summary("observe", []))


def _scan_jobs(failed_steps=(rg.QUOTA_STEP, "Review dependency changes")):
    steps = [_step("Decide whether dependencies changed", "success")]
    steps += [_step(name, "failure") for name in failed_steps]
    return [
        _job("Review new dependency vulnerabilities (advisory)", "failure", steps),
        _job("Dependency impact summary (advisory)", "success"),
    ]


SCAN = ".github/workflows/dependency-review.yml"


class RequestCountTests(unittest.TestCase):
    """The resume reads as little as its checks allow."""

    def gets(self, client, prefix):
        return [path for method, path in client.calls if method == "GET" and path.startswith(prefix)]

    def test_one_run_list_covers_every_gated_workflow(self):
        runs = {
            name: [_run(id=200 + i, path=".github/workflows/" + name, conclusion="success")]
            for i, name in enumerate(REQUIRED_JOBS)
        }
        client = FakeGitHub(runs=runs, threads=AssertionError("no lookup"))
        self.assertEqual(rg.resume_pull_request(client, client.pr, mode="enforce", dry_run=False, now=NOW), [])
        self.assertEqual(client.calls, [("GET", "actions/runs")])

    def test_open_threads_need_no_job_list(self):
        client = FakeGitHub(runs={"test-gate.yml": [_run()]}, threads=rg.Threads(3, 1, 0))
        outcomes = rg.resume_pull_request(client, client.pr, mode="enforce", dry_run=False, now=NOW)
        self.assertEqual([o.action for o in outcomes], ["waiting"])
        self.assertEqual(self.gets(client, "actions/runs/"), [])
        self.assertEqual(client.usage.avoided, {"job lists while threads are open": 1})

    def test_a_resume_checks_the_run_again_before_the_rerun(self):
        client = FakeGitHub(runs={"test-gate.yml": [_run()]}, jobs={101: _deferred_jobs()},
                            threads=rg.Threads(1, 0, 0))
        outcomes = rg.resume_pull_request(client, client.pr, mode="enforce", dry_run=False, now=NOW)
        self.assertEqual([o.action for o in outcomes], ["resumed"])
        self.assertEqual(
            [call for call in client.calls if call[0] == "GET"],
            [("GET", "actions/runs"), ("GET", "actions/runs/101/jobs"), ("GET", "actions/runs/101"),
             ("GET", "pulls/7"), ("GET", "actions/runs")],
        )

    def _sweep(self, client, prs):
        env = {"PRKS_REVIEW_AWARE_CI": "enforce"}
        out = io.StringIO()
        with (
            mock.patch.dict(os.environ, env, clear=True),
            mock.patch.object(rg, "_client", return_value=client),
            mock.patch.object(rg, "open_pull_requests", return_value=prs),
            mock.patch("sys.stdout", out),
        ):
            status = rg.main(["resume"])
        return status, out.getvalue()

    def test_the_sweep_reads_only_pull_requests_with_a_failed_run(self):
        prs = [_pr(number=n, head={"sha": str(n) * 40, "ref": "b%d" % n, "repo": {"full_name": REPO}})
               for n in (1, 2, 3, 4, 5)]
        prs.append(_pr())
        client = FakeGitHub(runs={"test-gate.yml": [_run()]}, jobs={101: _deferred_jobs()},
                            threads=rg.Threads(1, 0, 0))
        status, _ = self._sweep(client, prs)
        self.assertEqual(status, 0)
        self.assertEqual(client.posts(), ["actions/runs/101/rerun-failed-jobs"])
        # One failed-run list, then the one pull request it names.
        self.assertEqual(client.listed["head"], 2)
        self.assertEqual(client.usage.avoided, {"run lists of pull requests without a failed run": 5})

    def test_a_spent_quota_stops_the_sweep_and_fails_visibly(self):
        prs = [_pr(), _pr(number=8)]
        client = FakeGitHub(runs={"test-gate.yml": [_run()]})
        exhausted = rg.QuotaExhausted("GitHub API core quota exhausted; it resets at 11:00:00 UTC.")
        with mock.patch.object(rg, "failed_heads", return_value=None), \
                mock.patch.object(rg, "latest_runs", side_effect=exhausted) as listing:
            status, text = self._sweep(client, prs)
        self.assertEqual(status, 1)
        self.assertEqual(listing.call_count, 1)
        self.assertIn("| #7 | - | - | deferred |", text)
        self.assertIn("| #8 | - | - | deferred |", text)
        self.assertIn("::error title=Review-aware CI resume::GitHub API core quota exhausted", text)
        self.assertEqual(client.usage.deferred, {"pull requests not checked": 2})
        self.assertEqual(client.posts(), [])

    def test_an_incomplete_failed_run_list_reads_every_pull_request(self):
        client = FakeGitHub()
        client.get = lambda path, **query: {"total_count": 250, "workflow_runs": [_run()] * 100} \
            if query.get("page") == 1 else {"total_count": 250, "workflow_runs": []}
        self.assertIsNone(rg.failed_heads(client, NOW))
        client.get = lambda path, **query: {"workflow_runs": []}
        self.assertIsNone(rg.failed_heads(client, NOW))

    def test_a_scan_stopped_by_the_quota_is_rerun_once_the_quota_allows(self):
        scan = _run(id=301, path=SCAN)
        client = FakeGitHub(runs={"dependency-review.yml": [scan]}, jobs={301: _scan_jobs()},
                            threads=AssertionError("a scan waits for no thread"))
        outcomes = rg.resume_pull_request(client, client.pr, mode="enforce", dry_run=False, now=NOW)
        self.assertEqual([(o.run_id, o.action) for o in outcomes], [(301, "resumed")])
        self.assertEqual(client.posts(), ["actions/runs/301/rerun-failed-jobs"])

    def test_a_stopped_scan_waits_while_the_job_token_is_short(self):
        scan = _run(id=301, path=SCAN)
        for quota in ((rg.QUOTA_RESERVE - 1, NOW.timestamp()), rg.ReviewLookupError("down")):
            with self.subTest(quota=quota):
                client = FakeGitHub(runs={"dependency-review.yml": [scan]}, jobs={301: _scan_jobs()},
                                    quota=quota)
                outcomes = rg.resume_pull_request(client, client.pr, mode="off", dry_run=False, now=NOW)
                self.assertEqual([o.action for o in outcomes], ["waiting"])
                self.assertEqual(client.posts(), [])

    def test_a_spent_quota_on_the_quota_read_stops_the_resume(self):
        scan = _run(id=301, path=SCAN)
        client = FakeGitHub(runs={"dependency-review.yml": [scan]}, jobs={301: _scan_jobs()},
                            quota=rg.QuotaExhausted("GitHub API core quota exhausted"))
        with self.assertRaises(rg.QuotaExhausted):
            rg.resume_pull_request(client, client.pr, mode="off", dry_run=False, now=NOW)
        self.assertEqual(client.posts(), [])

    def test_only_a_scan_stopped_by_the_quota_is_rerun(self):
        scan = _run(id=301, path=SCAN)
        for steps in (("Review dependency changes",), ("Dependency review could not complete",),
                      (rg.QUOTA_STEP, "Checkout the merge and its base")):
            with self.subTest(steps=steps):
                client = FakeGitHub(runs={"dependency-review.yml": [scan]}, jobs={301: _scan_jobs(steps)})
                self.assertEqual(rg.resume_pull_request(client, client.pr, mode="off", dry_run=False, now=NOW),
                                 [])
                self.assertEqual(client.posts(), [])
        client = FakeGitHub(runs={"dependency-review.yml": [_run(id=301, path=SCAN, run_attempt=rg.MAX_ATTEMPTS)]},
                            jobs={301: _scan_jobs()})
        outcomes = rg.resume_pull_request(client, client.pr, mode="off", dry_run=False, now=NOW)
        self.assertEqual([o.action for o in outcomes], ["stuck"])


class ApiSurfaceTests(unittest.TestCase):
    def test_the_script_writes_through_one_endpoint_only(self):
        source = (ROOT / "scripts/ci/review_gate.py").read_text(encoding="utf-8")
        self.assertEqual(len(re.findall(r'\.call\(\s*"POST"', source)), 2)
        self.assertIn("/actions/runs/%d/rerun-failed-jobs", source)
        for word in (
            "resolveReviewThread",
            "merge",
            "approve",
            "/reviews",
            "/labels",
            "/comments",
            "cancel",
            "addPullRequestReview",
        ):
            with self.subTest(word=word):
                self.assertNotIn(
                    word,
                    re.sub(r"(?m)^\s*#.*$|\"\"\"[\s\S]*?\"\"\"", "", source).replace(
                        "merge_commit", ""
                    ),
                )

    def test_the_graphql_query_only_reads(self):
        self.assertTrue(rg.THREADS_QUERY.lstrip().startswith("query("))
        self.assertNotIn("mutation", rg.THREADS_QUERY)


class AttemptSummaryTests(unittest.TestCase):
    def attempt(self, **changes):
        base = {
            "workflow": ".github/workflows/e2e-gate.yml",
            "run_id": 1,
            "pr": 7,
            "head_sha": HEAD,
            "attempt": 1,
            "created": NOW,
            "started": NOW,
            "finished": NOW + dt.timedelta(minutes=1),
            "conclusion": "failure",
            "gate": "deferred",
            "minutes": 2.0,
            "gate_minutes": 0.5,
        }
        base.update(changes)
        return rg.Attempt(**base)

    def test_measures_savings_waits_and_duplicates(self):
        later = NOW + dt.timedelta(minutes=30)
        attempts = [
            self.attempt(),
            self.attempt(
                run_id=2,
                head_sha="b" * 40,
                created=later,
                started=later,
                finished=later,
                gate="ran",
                minutes=40,
                conclusion="success",
            ),
            self.attempt(
                run_id=3, head_sha="c" * 40, pr=8, gate="deferred", conclusion="failure"
            ),
            self.attempt(
                run_id=3,
                head_sha="c" * 40,
                pr=8,
                attempt=2,
                gate="deferred",
                started=NOW + dt.timedelta(minutes=16),
                finished=NOW + dt.timedelta(minutes=17),
            ),
            self.attempt(
                run_id=3,
                head_sha="c" * 40,
                pr=8,
                attempt=3,
                gate="ran",
                started=NOW + dt.timedelta(minutes=32),
                conclusion="success",
                minutes=44.0,
            ),
        ]
        summary = rg.summarize_attempts(attempts)
        self.assertEqual(summary["deferred"], 4 - 1)
        self.assertEqual(summary["superseded_deferred_runs"], 1)
        # Attempt 3 is a re-run, so it is no baseline.
        self.assertEqual(summary["estimated_saved_runner_minutes"], 40 - 2)
        self.assertEqual(summary["superseded_observed_runs"], 0)
        self.assertEqual(summary["potential_saved_runner_minutes"], 0)
        self.assertEqual(summary["deferred_again_after_resume"], 1)
        self.assertEqual(summary["median_resume_wait_minutes"], 15.0)

    def test_keeps_observed_savings_apart_from_avoided_tests(self):
        later = NOW + dt.timedelta(minutes=30)
        newer = {"run_id": 9, "head_sha": "b" * 40, "created": later, "gate": "off"}
        observed = rg.summarize_attempts(
            [
                self.attempt(gate="would-defer", minutes=30.0, kept_minutes=3.5),
                self.attempt(**newer),
            ]
        )
        self.assertEqual(observed["potential_saved_runner_minutes"], 30 - 3.5)
        self.assertEqual(observed["estimated_saved_runner_minutes"], 0)
        unknown = rg.summarize_attempts([self.attempt(), self.attempt(**newer)])
        self.assertEqual(unknown["superseded_deferred_runs"], 1)
        self.assertIsNone(unknown["estimated_saved_runner_minutes"])

    def test_a_resumed_run_saved_nothing_and_a_run_counts_once(self):
        later = NOW + dt.timedelta(minutes=60)
        newer = {"run_id": 9, "head_sha": "b" * 40, "created": later, "gate": "off"}
        ran = {"gate": "ran", "conclusion": "success", "minutes": 40.0}
        resumed = rg.summarize_attempts(
            [self.attempt(), self.attempt(attempt=2, **ran), self.attempt(**newer)]
        )
        self.assertEqual(resumed["superseded_deferred_runs"], 0)
        self.assertEqual(resumed["estimated_saved_runner_minutes"], 0)
        twice = rg.summarize_attempts(
            [
                self.attempt(),
                self.attempt(attempt=2),
                self.attempt(run_id=5, head_sha="c" * 40, pr=8, **ran),
                self.attempt(**newer),
            ]
        )
        self.assertEqual(twice["superseded_deferred_runs"], 1)
        self.assertEqual(twice["estimated_saved_runner_minutes"], 40 - 2 * 2)

    def test_a_run_that_skipped_the_held_jobs_is_no_baseline(self):
        later = NOW + dt.timedelta(minutes=60)
        newer = {"run_id": 9, "head_sha": "b" * 40, "created": later, "gate": "off"}
        held = {"skipped": frozenset({"Docker deployment", "Compose deployment"})}
        tested = {
            "run_id": 5,
            "head_sha": "c" * 40,
            "pr": 8,
            "gate": "ran",
            "conclusion": "success",
        }
        scope_only = rg.summarize_attempts(
            [
                self.attempt(**held),
                self.attempt(**tested, minutes=1.0, executed=frozenset({"Scope"})),
                self.attempt(**newer),
            ]
        )
        self.assertIsNone(scope_only["estimated_saved_runner_minutes"])
        both = frozenset({"Scope", "Docker deployment", "Compose deployment"})
        full = rg.summarize_attempts(
            [
                self.attempt(**held),
                self.attempt(**tested, minutes=30.0, executed=both),
                self.attempt(**newer),
            ]
        )
        self.assertEqual(full["estimated_saved_runner_minutes"], 30 - 2)
        self.assertEqual(rg.job_family("E2E (${{ matrix.shard }}/8)"), "E2E")

    def test_a_narrow_scope_compares_with_narrow_runs(self):
        later = NOW + dt.timedelta(minutes=60)
        newer = {"run_id": 9, "head_sha": "b" * 40, "created": later, "gate": "off"}
        jobs = frozenset(
            {"Docker runtime startup and API smoke", "PostgreSQL Compose acceptance"}
        )
        tested = {"run_id": 5, "head_sha": "c" * 40, "pr": 8, "gate": "ran"}
        full = self.attempt(
            **tested,
            conclusion="success",
            minutes=30.0,
            executed=frozenset({"Deployment scope", *jobs}),
        )
        narrow_pass = self.attempt(
            run_id=6,
            head_sha="d" * 40,
            pr=8,
            gate="ran",
            conclusion="success",
            minutes=2.5,
            executed=frozenset({"Deployment scope"}),
            skipped=jobs,
            marks=frozenset({rg.SCOPE_STEP}),
        )
        held = self.attempt(skipped=jobs, marks=frozenset({rg.SCOPE_STEP}))
        only_full = rg.summarize_attempts([held, full, self.attempt(**newer)])
        self.assertIsNone(only_full["estimated_saved_runner_minutes"])
        both = rg.summarize_attempts([held, full, narrow_pass, self.attempt(**newer)])
        self.assertEqual(both["estimated_saved_runner_minutes"], 2.5 - 2)
        wide = rg.summarize_attempts(
            [self.attempt(skipped=jobs), full, narrow_pass, self.attempt(**newer)]
        )
        self.assertEqual(wide["estimated_saved_runner_minutes"], 30 - 2)
        marked = _job("Deployment scope", "success", [_step(rg.SCOPE_STEP, "success")])
        self.assertEqual(rg.scope_marks([marked]), {rg.SCOPE_STEP})
        unmarked = _job(
            "Deployment scope", "success", [_step(rg.SCOPE_STEP, "skipped")]
        )
        self.assertEqual(rg.scope_marks([unmarked]), frozenset())
        affected = frozenset({rg.AFFECTED_STEP})
        e2e = frozenset({"E2E"})
        held_affected = self.attempt(skipped=e2e, marks=affected)
        full_e2e = self.attempt(
            **tested, conclusion="success", minutes=60.0, executed=e2e
        )
        affected_pass = self.attempt(
            run_id=7,
            head_sha="e" * 40,
            pr=8,
            gate="ran",
            conclusion="success",
            minutes=12.0,
            executed=e2e,
            marks=affected,
        )
        self.assertIsNone(
            rg.summarize_attempts([held_affected, full_e2e, self.attempt(**newer)])[
                "estimated_saved_runner_minutes"
            ]
        )
        self.assertEqual(
            rg.summarize_attempts(
                [held_affected, full_e2e, affected_pass, self.attempt(**newer)]
            )["estimated_saved_runner_minutes"],
            12 - 2,
        )

    def test_the_scope_step_marks_the_scope_that_skips_the_scoped_jobs(self):
        scoped = set()
        for path in rg.GATED_WORKFLOWS:
            jobs = _load(ROOT / path)["jobs"]
            marks = {
                key: " ".join(str(step.get("if", "")).split())
                for key, job in jobs.items()
                for step in job.get("steps", [])
                if step.get("name") == rg.SCOPE_STEP
            }
            for job in jobs.values():
                if rg.job_family(str(job.get("name"))) not in rg.SCOPED_JOBS:
                    continue
                scoped.add(rg.job_family(str(job.get("name"))))
                condition = " ".join(str(job.get("if", "")).split())
                self.assertEqual(len(marks), 1, path)
                ((key, mark),) = marks.items()
                self.assertIn(f"needs.{key}.outputs.", condition)
                output = re.search(r"steps\.[\w-]+\.outputs\.(\w+)", mark)
                self.assertIsNotNone(output, mark)
                assert output is not None
                self.assertIn(f"needs.{key}.outputs.{output.group(1)}", condition)
        self.assertEqual(scoped, set(rg.SCOPED_JOBS))
        plan = _load(WORKFLOWS / "e2e-gate.yml")["jobs"]["e2e-plan"]["steps"]
        (affected,) = [step for step in plan if step.get("name") == rg.AFFECTED_STEP]
        self.assertEqual(affected["if"], "steps.plan.outputs.mode == 'affected'")

    def test_the_plan_marks_the_unit_jobs_own_docs_scope(self):
        jobs = _load(WORKFLOWS / "test-gate.yml")["jobs"]
        plan = {
            s.get("id") or s.get("name"): s for s in jobs["docs-only-plan"]["steps"]
        }
        unit = {
            s.get("id") or s.get("name"): s for s in jobs["unit-api-contract"]["steps"]
        }
        self.assertEqual(plan["unit-scope"]["uses"], unit["docs-scope"]["uses"])
        self.assertEqual(plan["unit-scope"].get("with"), unit["docs-scope"].get("with"))
        self.assertEqual(
            plan[rg.UNIT_DOCS_STEP]["if"],
            "steps.unit-scope.outputs.docs_only == 'true'",
        )
        later = NOW + dt.timedelta(minutes=60)
        newer = {"run_id": 9, "head_sha": "b" * 40, "created": later, "gate": "off"}
        unit_job = frozenset({"Unit / API / contract tests"})
        docs = frozenset({rg.UNIT_DOCS_STEP})
        held = self.attempt(skipped=unit_job, marks=docs)
        full = self.attempt(
            run_id=5,
            head_sha="c" * 40,
            pr=8,
            gate="ran",
            conclusion="success",
            minutes=25.0,
            executed=unit_job,
        )
        summary = rg.summarize_attempts([held, full, self.attempt(**newer)])
        self.assertIsNone(summary["estimated_saved_runner_minutes"])

    def test_off_and_observed_passes_are_baselines(self):
        later = NOW + dt.timedelta(minutes=60)
        newer = {"run_id": 9, "head_sha": "b" * 40, "created": later, "gate": "off"}
        jobs = frozenset({"Docker runtime startup and API smoke"})
        for gate in ("off", "would-defer", "ran"):
            tested = self.attempt(
                run_id=5,
                head_sha="c" * 40,
                pr=8,
                gate=gate,
                conclusion="success",
                minutes=40.0,
                executed=jobs,
            )
            summary = rg.summarize_attempts(
                [self.attempt(skipped=jobs), tested, self.attempt(**newer)]
            )
            self.assertEqual(summary["estimated_saved_runner_minutes"], 40 - 2, gate)

    def test_pointer_capture_is_not_required_of_a_baseline(self):
        later = NOW + dt.timedelta(minutes=60)
        newer = {"run_id": 9, "head_sha": "b" * 40, "created": later, "gate": "off"}
        held = self.attempt(skipped=frozenset({"E2E", "E2E pointer capture"}))
        tested = self.attempt(
            run_id=5,
            head_sha="c" * 40,
            pr=8,
            gate="ran",
            conclusion="success",
            minutes=60.0,
            executed=frozenset({"E2E plan", "E2E"}),
        )
        summary = rg.summarize_attempts([held, tested, self.attempt(**newer)])
        self.assertEqual(summary["estimated_saved_runner_minutes"], 60 - 2)

    def test_a_partial_rerun_is_no_baseline(self):
        later = NOW + dt.timedelta(minutes=60)
        newer = {"run_id": 9, "head_sha": "b" * 40, "created": later, "gate": "off"}
        e2e = frozenset({"E2E"})
        rerun = self.attempt(
            run_id=5,
            head_sha="c" * 40,
            pr=8,
            gate="ran",
            attempt=2,
            conclusion="success",
            minutes=11.0,
            executed=e2e,
        )
        held = self.attempt(skipped=e2e)
        summary = rg.summarize_attempts([held, rerun, self.attempt(**newer)])
        self.assertIsNone(summary["estimated_saved_runner_minutes"])

    def test_one_packaged_mode_is_a_baseline(self):
        later = NOW + dt.timedelta(minutes=60)
        newer = {"run_id": 9, "head_sha": "b" * 40, "created": later, "gate": "off"}
        held = {"skipped": frozenset({"Packaged E2E plan", *rg.ALTERNATIVE_JOBS[0]})}
        tested = {"run_id": 5, "head_sha": "c" * 40, "pr": 8, "gate": "ran"}
        smoke = frozenset({"Packaged E2E plan", "Packaged classic smoke"})
        summary = rg.summarize_attempts(
            [
                self.attempt(**held),
                self.attempt(
                    **tested, conclusion="success", minutes=12.0, executed=smoke
                ),
                self.attempt(**newer),
            ]
        )
        self.assertEqual(summary["estimated_saved_runner_minutes"], 12 - 2)
        self.assertFalse(
            rg.runs_held_jobs(held["skipped"], frozenset({"Packaged E2E plan"}))
        )

    def test_alternative_jobs_exclude_each_other_in_the_workflow(self):
        jobs = _load(WORKFLOWS / "e2e-classic-distribution-gate.yml")["jobs"]
        pull_mode = re.compile(r"needs\.packaged-plan\.outputs\.mode == '(\w+)'")
        for group in rg.ALTERNATIVE_JOBS:
            modes = [
                pull_mode.findall(" ".join(str(job.get("if", "")).split()))
                for job in jobs.values()
                if rg.job_family(str(job.get("name"))) in group
            ]
            self.assertEqual(len(modes), len(group))
            self.assertEqual(len({m for found in modes for m in found}), len(group))

    def test_each_held_rerun_counts_once(self):
        attempts = [self.attempt(attempt=n) for n in range(1, 7)]
        self.assertEqual(
            rg.summarize_attempts(attempts)["deferred_again_after_resume"], 5
        )

    def test_a_plan_that_failed_on_its_own_avoided_nothing(self):
        def timed(job, minutes):
            return {
                **job,
                "run_attempt": 1,
                "started_at": "2026-12-07T10:00:00Z",
                "completed_at": "2026-12-07T10:%02d:00Z" % minutes,
            }

        def report(plan):
            held = [
                timed(_deferred_jobs()[0], 1),
                timed(_job("E2E plan", plan, [_step("Plan", plan)]), 1),
                timed(_job("E2E (1/8)", "skipped"), 0),
            ]
            tested = [
                timed(_job(rg.GATE_JOB, "success"), 1),
                timed(_job("E2E plan", "success"), 1),
                timed(_job("E2E (1/8)", "success"), 38),
            ]
            run = {"run_attempt": 1, "pull_requests": [{"number": 7}]}
            runs = [
                {**run, "id": 1, "head_sha": HEAD, "conclusion": "failure"},
                {**run, "id": 2, "head_sha": "b" * 40, "conclusion": "success"},
            ]
            runs[0]["created_at"] = "2026-12-07T10:00:00Z"
            runs[1]["created_at"] = "2026-12-07T11:00:00Z"
            fake = FakeGitHub(
                runs={"e2e-gate.yml": runs}, jobs={(1, 1): held, (2, 1): tested}
            )
            out = io.StringIO()
            with (
                mock.patch.object(rg, "_client", return_value=fake),
                contextlib.redirect_stdout(out),
            ):
                rg.command_report(argparse.Namespace(since="2026-12-07T00:00:00Z"))
            return json.loads(out.getvalue())

        deferred = report("success")
        self.assertEqual(deferred["superseded_deferred_runs"], 1)
        self.assertEqual(deferred["estimated_saved_runner_minutes"], 40 - 2)
        failed = report("failure")
        self.assertEqual(failed["deferred"], 1)
        self.assertEqual(failed["superseded_deferred_runs"], 0)
        self.assertEqual(failed["estimated_saved_runner_minutes"], 0)

    def test_the_report_counts_a_job_once_and_only_held_jobs_as_potential(self):
        def timed(job, start, minutes, attempt=None):
            found = {
                **job,
                "started_at": "2026-12-07T10:%02d:00Z" % start,
                "completed_at": "2026-12-07T10:%02d:00Z" % (start + minutes),
            }
            if attempt is not None:
                found["run_attempt"] = attempt
            return found

        observe = _job(
            rg.GATE_JOB,
            "success",
            [_step(rg.OBSERVE_STEP, "success"), _step(rg.DEFER_STEP, "skipped")],
        )
        plan = timed(_job("E2E plan", "success"), 0, 3)
        first = [
            timed(observe, 0, 1, 1),
            plan,
            timed(_job("E2E (1/8)", "failure"), 3, 20, 1),
        ]
        # The re-run lists the plan it kept with the old times.
        second = [
            timed(observe, 30, 1, 2),
            plan,
            timed(_job("E2E (1/8)", "success"), 31, 20, 2),
        ]
        run = {"pull_requests": [{"number": 7}], "conclusion": "success"}
        runs = [
            {**run, "id": 1, "run_attempt": 2, "head_sha": HEAD},
            {**run, "id": 2, "run_attempt": 1, "head_sha": "b" * 40},
        ]
        runs[0]["created_at"] = "2026-12-07T10:00:00Z"
        runs[1]["created_at"] = "2026-12-07T11:00:00Z"
        fake = FakeGitHub(
            runs={"e2e-gate.yml": runs},
            jobs={(1, 1): first, (1, 2): second, (2, 1): []},
        )
        out = io.StringIO()
        with (
            mock.patch.object(rg, "_client", return_value=fake),
            contextlib.redirect_stdout(out),
        ):
            rg.command_report(argparse.Namespace(since="2026-12-07T00:00:00Z"))
        summary = json.loads(out.getvalue())
        self.assertEqual(summary["would_defer"], 2)
        self.assertEqual(summary["held_runner_minutes"], 24 + 21)
        self.assertEqual(summary["potential_saved_runner_minutes"], 20 + 20)

    def test_classifies_gate_jobs(self):
        self.assertEqual(rg.classify_attempt(_deferred_jobs()), "deferred")
        observed = [
            _job(
                rg.GATE_JOB,
                "success",
                [_step(rg.OBSERVE_STEP, "success"), _step(rg.DEFER_STEP, "skipped")],
            )
        ]
        self.assertEqual(rg.classify_attempt(observed), "would-defer")
        self.assertEqual(rg.classify_attempt([_job(rg.GATE_JOB, "skipped")]), "off")
        self.assertEqual(rg.classify_attempt([]), "no-gate")


# Every gated workflow but test-gate.yml also runs when a label is added.
LABEL_CONDITION = "(github.event.action != 'labeled' || github.event.label.name == 'full-e2e')"


def _held_by_deferral(jobs: dict, name: str) -> bool:
    if name == "review-gate":
        return False
    job = jobs[name]
    needs = job.get("needs", [])
    needs = [needs] if isinstance(needs, str) else needs
    condition = str(job.get("if", ""))
    return (
        any(step.get("name") == rg.DEFER_STEP for step in job["steps"])
        or "needs.review-gate.outputs.defer" in condition
        # always() runs a job whatever its needs concluded.
        or (
            "always()" not in condition
            and any(_held_by_deferral(jobs, need) for need in needs)
        )
    )


def _ancestors(jobs: dict, name: str) -> set[str]:
    found: set[str] = set()
    todo = [name]
    while todo:
        needs = jobs[todo.pop()].get("needs", [])
        for need in [needs] if isinstance(needs, str) else needs:
            if need not in found:
                found.add(need)
                todo.append(need)
    return found


class WorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.flows = {Path(path).name: _load(ROOT / path) for path in rg.GATED_WORKFLOWS}

    def test_every_gated_workflow_has_the_same_gate_job(self):
        jobs = []
        for name, flow in self.flows.items():
            job = dict(flow["jobs"]["review-gate"])
            labelled = "labeled" in flow["on"]["pull_request"].get("types", [])
            self.assertEqual((labelled, job["if"].startswith(LABEL_CONDITION)), (name != "test-gate.yml",) * 2, name)
            job["if"] = job["if"].removeprefix(LABEL_CONDITION + " && ")
            jobs.append(job)
        for job in jobs[1:]:
            self.assertEqual(job, jobs[0])
        others = [
            path.name
            for path in WORKFLOWS.glob("*.yml")
            if "review-gate:" in path.read_text(encoding="utf-8")
            and path.name not in self.flows
        ]
        self.assertEqual(others, [])

    def test_the_gate_job_reads_only_and_never_runs_pull_request_code(self):
        job = next(iter(self.flows.values()))["jobs"]["review-gate"]
        self.assertEqual(job["name"], rg.GATE_JOB)
        self.assertEqual(
            job["permissions"], {"contents": "read", "pull-requests": "read"}
        )
        self.assertIn("github.event_name == 'pull_request'", job["if"])
        # The resume handles pull requests to the default branch only.
        self.assertEqual(rg.DEFAULT_BRANCH, "master")
        self.assertIn("github.event.pull_request.base.ref == 'master'", job["if"])
        self.assertIn("vars.%s == 'enforce'" % rg.MODE_VARIABLE, job["if"])
        checkout = job["steps"][0]
        self.assertEqual(
            checkout["with"]["ref"], "${{ github.event.pull_request.base.sha }}"
        )
        self.assertIs(checkout["with"]["persist-credentials"], False)
        self.assertEqual(
            checkout["with"]["sparse-checkout"].split(),
            ["scripts/ci/review_gate.py", "scripts/ci/github_api.py"],
        )
        decide = job["steps"][1]
        self.assertIn("python3 -I scripts/ci/review_gate.py decide", decide["run"])
        self.assertNotIn("set -e", decide["run"])
        names = [step["name"] for step in job["steps"]]
        self.assertEqual(names[-2:], [rg.OBSERVE_STEP, rg.DEFER_STEP])
        self.assertEqual(job["steps"][-1]["if"], "steps.decide.outputs.defer == 'true'")
        self.assertIs(job["steps"][-1].get("continue-on-error", False), False)
        self.assertIn("exit 1", job["steps"][-1]["run"])

    def test_the_weekly_report_knows_the_deferral(self):
        from scripts.ci import scheduled_report

        self.assertEqual(scheduled_report.DEFER_STEP, rg.DEFER_STEP)
        self.assertEqual(
            scheduled_report.DEFERRING,
            {path.rsplit("/", 1)[-1] for path in rg.GATED_WORKFLOWS},
        )

    def test_jobs_after_the_gate_never_use_implicit_success(self):
        # A skipped review gate (switch off, or a dispatch) would skip every
        # job whose condition implies success() of all its ancestors.
        status = re.compile(r"always\(\)|cancelled\(\)|failure\(\)|success\(\)")
        for name, flow in self.flows.items():
            jobs = flow["jobs"]

            for job_name, job in jobs.items():
                if "review-gate" in _ancestors(jobs, job_name):
                    with self.subTest(workflow=name, job=job_name):
                        self.assertRegex(str(job.get("if", "")), status)

    def test_the_report_knows_the_jobs_a_deferral_runs_in_full(self):
        kept = {
            rg.job_family(job["name"])
            for flow in self.flows.values()
            for name, job in flow["jobs"].items()
            if not _held_by_deferral(flow["jobs"], name)
        }
        self.assertEqual(kept, rg.KEPT_JOBS)

    def test_required_jobs_fail_while_deferred_and_are_never_skipped_for_it(self):
        for name, flow in self.flows.items():
            for job_name in REQUIRED_JOBS[name]:
                job = flow["jobs"][job_name]
                with self.subTest(workflow=name, job=job_name):
                    self.assertIn("review-gate", job["needs"])
                    self.assertEqual(job["if"].strip(), REQUIRED_CONDITIONS[job_name])
                    first = job["steps"][0]
                    self.assertEqual(first["name"], rg.DEFER_STEP)
                    self.assertIs(first.get("continue-on-error", False), False)
                    self.assertIs(job.get("continue-on-error", False), False)
                    self.assertEqual(
                        first["if"], "needs.review-gate.outputs.defer == 'true'"
                    )
                    self.assertIn("exit 1", first["run"])

    def test_expensive_jobs_wait_and_cheap_jobs_run(self):
        for name, flow in self.flows.items():
            for job_name, job in flow["jobs"].items():
                if job_name == "review-gate" or job_name in REQUIRED_JOBS[name]:
                    continue
                needs = job.get("needs") or []
                needs = [needs] if isinstance(needs, str) else needs
                with self.subTest(workflow=name, job=job_name):
                    if job_name in UNGATED_JOBS[name]:
                        self.assertNotIn("review-gate", needs)
                        continue
                    self.assertIn("review-gate", needs)
                    condition = job["if"]
                    self.assertIn("!cancelled()", condition)
                    self.assertIn(
                        "needs.review-gate.outputs.defer != 'true'", condition
                    )
                    for need in needs:
                        if need != "review-gate":
                            self.assertRegex(
                                condition, r"needs\.%s\.result [!=]= 'success'" % need
                            )

    def test_steps_after_a_deferral_do_not_run(self):
        unit = self.flows["test-gate.yml"]["jobs"]["unit-api-contract"]
        for step in unit["steps"][1:]:
            condition = str(step.get("if", ""))
            if re.search(r"always\(\)|failure\(\)|!cancelled\(\)", condition):
                with self.subTest(step=step["name"]):
                    self.assertIn(
                        "needs.review-gate.outputs.defer != 'true'", condition
                    )

    def test_reruns_never_cancel_a_newer_head(self):
        resumed = {Path(path).name: _load(ROOT / path) for path in rg.RESUMABLE_WORKFLOWS}
        for name, flow in resumed.items():
            with self.subTest(workflow=name):
                group = flow["concurrency"]["group"]
                self.assertTrue(
                    "github.run_attempt > 1 && github.run_id || 'first'" in group
                    or "format('rerun-{0}-', github.event.pull_request.head.sha"
                    in group
                    or "github.run_attempt != '1' && format('-rerun-{0}', github.run_id)"
                    in group
                )


class RerunTests(unittest.TestCase):
    def test_a_rate_limited_rerun_is_not_sent_again_for_a_newer_attempt(self):
        sent = []

        def urlopen(request, timeout=None):
            sent.append(request.full_url)
            headers = email.message.Message()
            headers["Retry-After"] = "1"
            raise urllib.error.HTTPError(request.full_url, 403, "x", headers, io.BytesIO(b'{"message":"x"}'))

        client = rg.GitHub("t", REPO, policy=rg.RESUME_POLICY)
        with mock.patch("urllib.request.urlopen", urlopen), mock.patch("time.sleep"):
            with self.assertRaises(rg.QuotaExhausted):
                client.rerun_failed_jobs(101)
        self.assertEqual(sent, ["https://api.github.com/repos/%s/actions/runs/101/rerun-failed-jobs" % REPO])


class ResumeWorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.flow = _load(RESUME)
        cls.text = RESUME.read_text(encoding="utf-8")

    def test_triggers(self):
        on = self.flow["on"]
        self.assertEqual(on["schedule"], [{"cron": "*/15 * * * *"}])
        self.assertEqual(
            on["workflow_run"]["workflows"],
            [
                "Review event signal",
                "Review thread signal",
                "PRKS Test Gate",
                "PRKS Full E2E Gate",
                "Deployment validation",
                "E2E Classic Production Distribution Gate",
            ],
        )
        names = {
            _load(ROOT / path)["name"]
            for path in (
                *rg.GATED_WORKFLOWS,
                ".github/workflows/review-event-signal.yml",
                SIGNAL,
            )
        }
        self.assertEqual(names, set(on["workflow_run"]["workflows"]))
        condition = " ".join(self.flow["jobs"]["resume"]["if"].split())
        # A gated run starts a check only when it failed; a thread reply only when it was a reply.
        self.assertIn(
            "(github.event.workflow_run.event == 'pull_request' && "
            "github.event.workflow_run.conclusion == 'failure')",
            condition,
        )
        self.assertIn(
            "(github.event.workflow_run.event == 'pull_request_review_comment' && "
            "github.event.workflow_run.conclusion == 'success')",
            condition,
        )
        self.assertEqual(set(on["workflow_dispatch"]["inputs"]), {"pr", "dry_run"})
        self.assertNotIn("pull_request_target", on)

    def test_only_a_thread_reply_waits_for_the_resolve(self):
        run = self.flow["jobs"]["resume"]["steps"][-1]["run"]
        self.assertIn(
            'if [[ "$SIGNAL_EVENT" == "pull_request_review_comment" ]]; then', run
        )
        self.assertIn("args+=(--wait 120)", run)
        self.assertLessEqual(120, rg.MAX_WAIT_SECONDS)

    def test_the_thread_signal_holds_nothing(self):
        flow = _load(ROOT / SIGNAL)
        self.assertEqual(
            flow["on"], {"pull_request_review_comment": {"types": ["created"]}}
        )
        self.assertEqual(flow["permissions"], {})
        job = flow["jobs"]["signal"]
        self.assertIn("github.event.comment.in_reply_to_id", job["if"])
        self.assertIn("vars.%s == 'enforce'" % rg.MODE_VARIABLE, job["if"])
        self.assertNotIn("permissions", job)
        self.assertEqual([set(step) for step in job["steps"]], [{"name", "run"}])

    def test_least_privilege_and_default_branch_code_only(self):
        self.assertEqual(self.flow["permissions"], {})
        job = self.flow["jobs"]["resume"]
        self.assertEqual(
            job["permissions"],
            {"actions": "write", "contents": "read", "pull-requests": "read"},
        )
        self.assertIn("github.ref == 'refs/heads/master'", job["if"])
        checkout = job["steps"][0]
        self.assertNotIn("ref", checkout["with"])
        self.assertIs(checkout["with"]["persist-credentials"], False)
        # The only secret is the App key, held by a master-only environment.
        self.assertEqual(set(re.findall(r"secrets\.([A-Z_]+)", self.text)), {"PRKS_CI_APP_PRIVATE_KEY"})
        self.assertEqual(job["environment"], {"name": "prks-ci-app", "deployment": False})
        self.assertIn('[[ ! "$pr" =~ ^[1-9][0-9]*$ ]]', job["steps"][-1]["run"])

    def test_runs_queue_per_pull_request_instead_of_cancelling(self):
        self.assertIs(self.flow["concurrency"]["cancel-in-progress"], False)
        self.assertEqual(self.flow["concurrency"]["queue"], "max")
        self.assertEqual(
            self.flow["concurrency"]["group"],
            "review-aware-ci-resume-${{ github.event.workflow_run.pull_requests[0].number || inputs.pr || 'all' }}",
        )

    def test_the_mode_switch_is_one_variable(self):
        for path in [RESUME, ROOT / SIGNAL, *(ROOT / p for p in rg.GATED_WORKFLOWS)]:
            names = set(
                re.findall(r"vars\.([A-Z_]+)", path.read_text(encoding="utf-8"))
            )
            with self.subTest(path=path.name):
                self.assertEqual(names - {"PRKS_CI_APP_CLIENT_ID"}, {rg.MODE_VARIABLE})


if __name__ == "__main__":
    unittest.main()
