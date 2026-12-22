"""The E2E gate's wait for Test Gate: only a failed Test Gate holds the browser tests."""

from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stdout
from email.message import Message
from pathlib import Path
from typing import Any
from unittest import mock

import yaml

from scripts.ci import ci_timing, github_api, review_gate, scheduled_report
from scripts.ci import test_gate_wait as wait

ROOT = Path(__file__).resolve().parents[1]
HEAD = "a" * 40
PR = 7


def _run(**fields: Any) -> dict[str, Any]:
    return {"id": 1, "head_sha": HEAD, "event": "pull_request", "status": "completed", "conclusion": "success",
            "created_at": "2026-12-18T10:00:00Z", "pull_requests": [{"number": PR}],
            "html_url": "https://github.com/o/r/actions/runs/1", **fields}


def _decide(answers: list[Any], jobs: Any = None) -> tuple[wait.Decision, float]:
    """The decision for a list of successive run lists, and the time it took. The last list repeats."""
    now = [0.0]
    lists = list(answers)

    def get(path: str) -> Any:
        if "/jobs?" in path:
            return jobs
        answer = lists.pop(0) if len(lists) > 1 else lists[0]
        if isinstance(answer, Exception):
            raise answer
        return {"workflow_runs": answer}

    def sleep(seconds: float) -> None:
        now[0] += seconds

    return wait.wait(get, HEAD, PR, sleep=sleep, clock=lambda: now[0]), now[0]


FAILED_JOBS = {"jobs": [
    {"name": review_gate.GATE_JOB, "conclusion": "success", "steps": []},
    {"name": "Unit / API / contract tests", "conclusion": "failure",
     "steps": [{"name": "Run PRKS unit, API, structural, and Node tests", "conclusion": "failure"}]},
]}
DEFERRED_JOBS = {"jobs": [
    {"name": review_gate.GATE_JOB, "conclusion": "failure",
     "steps": [{"name": review_gate.DEFER_STEP, "conclusion": "failure"}]},
]}


def _error(kind: str) -> github_api.ApiError:
    return github_api.ApiError(0, "GET", "runs", kind=kind)


class DecisionTests(unittest.TestCase):
    def test_a_pass_starts_the_tests_as_soon_as_it_is_seen(self):
        running = [_run(status="in_progress", conclusion=None)]
        decision, waited = _decide([running, running, [_run()]])
        self.assertFalse(decision.hold)
        self.assertEqual(waited, 2 * wait.POLL_SECONDS)

    def test_a_failed_test_gate_holds_the_tests(self):
        decision, _ = _decide([[_run(conclusion="failure")]], FAILED_JOBS)
        self.assertTrue(decision.hold)
        self.assertIn("/actions/runs/1", decision.reason)

    def test_a_deferred_or_unfinished_test_gate_never_holds(self):
        self.assertFalse(_decide([[_run(conclusion="failure")]], DEFERRED_JOBS)[0].hold)
        for conclusion in ("cancelled", "skipped", "startup_failure", "stale", None):
            with self.subTest(conclusion=conclusion):
                self.assertFalse(_decide([[_run(conclusion=conclusion)]])[0].hold)

    def test_a_failure_outside_the_test_steps_never_holds(self):
        for step in ("Install pinned runtime dependencies", "Build the frontend", "Set up PostgreSQL"):
            jobs = {"jobs": [{"name": "Unit / API / contract tests", "conclusion": "failure", "steps": [
                {"name": step, "conclusion": "failure"},
                *({"name": name, "conclusion": "skipped"} for name in wait.TEST_STEPS)]}]}
            with self.subTest(step=step):
                self.assertFalse(_decide([[_run(conclusion="failure")]], jobs)[0].hold)

    def test_a_broken_lookup_is_tried_again_at_the_next_poll(self):
        for broken in (_error("server"), _error("network"), _error("malformed"), None):
            with self.subTest(broken=broken), redirect_stdout(io.StringIO()):
                decision, waited = _decide([broken, [_run(conclusion="failure")]], FAILED_JOBS)
                self.assertTrue(decision.hold)
                self.assertEqual(waited, wait.POLL_SECONDS)
                decision, waited = _decide([broken])
                self.assertFalse(decision.hold)
                self.assertGreater(waited, wait.MISSING_SECONDS)
                self.assertLessEqual(waited, wait.MAX_WAIT_SECONDS)

    def test_a_refused_lookup_is_not_tried_again(self):
        for kind in ("auth", "forbidden", "not-found", "primary-rate-limit", "secondary-rate-limit", "budget"):
            with self.subTest(kind=kind), self.assertRaises(github_api.ApiError):
                _decide([_error(kind), [_run()]])

    def test_the_wait_is_bounded(self):
        decision, waited = _decide([[]])
        self.assertFalse(decision.hold)
        self.assertEqual(waited, wait.MISSING_SECONDS)
        decision, waited = _decide([[_run(status="queued", conclusion=None)]])
        self.assertFalse(decision.hold)
        self.assertLessEqual(waited, wait.MAX_WAIT_SECONDS)

    def test_only_this_heads_newest_run_counts(self):
        old = _run(id=1, conclusion="failure")
        new = _run(id=2, created_at="2026-12-18T11:00:00Z")
        self.assertFalse(_decide([[old, new]], FAILED_JOBS)[0].hold)
        for other in (
            _run(conclusion="failure", head_sha="b" * 40),
            _run(conclusion="failure", event="workflow_dispatch"),
            _run(conclusion="failure", pull_requests=[{"number": 8}]),
        ):
            with self.subTest(other=other):
                self.assertFalse(_decide([[other]], FAILED_JOBS)[0].hold)
        fork = _run(conclusion="failure", pull_requests=[])
        self.assertTrue(_decide([[fork]], FAILED_JOBS)[0].hold)

    def test_a_malformed_answer_is_refused(self):
        for payload in (None, [], {}, {"workflow_runs": None}, {"workflow_runs": [1]}):
            with self.subTest(payload=payload), self.assertRaises(wait.LookupFailed):
                wait.newest_run(payload, HEAD, PR)
        with self.assertRaises(wait.LookupFailed):
            wait.tests_failed({"jobs": None})


class CommandTests(unittest.TestCase):
    def _main(self, urlopen: Any) -> str:
        with tempfile.TemporaryDirectory() as raw:
            output = Path(raw) / "output"
            env = {"GITHUB_TOKEN": "t", "GITHUB_REPOSITORY": "o/r", "GITHUB_OUTPUT": str(output)}
            with mock.patch.dict(os.environ, env, clear=True), mock.patch("time.sleep"), \
                    mock.patch("urllib.request.urlopen", urlopen), redirect_stdout(io.StringIO()):
                self.assertEqual(wait.main(["--head", HEAD, "--pr", str(PR)]), 0)
            return output.read_text(encoding="utf-8")

    def test_a_refused_lookup_runs_the_tests(self):
        def refuse(request: Any, timeout: Any = None) -> Any:
            raise urllib.error.HTTPError(request.full_url, 401, "Bad credentials", Message(), io.BytesIO(b"{}"))

        self.assertEqual(self._main(refuse), "hold=false\n")

    def test_a_failed_test_gate_sets_the_output(self):
        def answer(request: Any, timeout: Any = None) -> Any:
            body = FAILED_JOBS if "/jobs?" in request.full_url else {"workflow_runs": [_run(conclusion="failure")]}
            return io.BytesIO(json.dumps(body).encode())

        self.assertEqual(self._main(answer), "hold=true\n")


class WorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.jobs = yaml.safe_load((ROOT / ".github/workflows/e2e-gate.yml").read_text(encoding="utf-8"))["jobs"]

    def test_the_shards_and_pointer_capture_start_after_the_wait(self):
        for name in ("e2e", "e2e-pointer"):
            with self.subTest(job=name):
                self.assertIn("test-gate-wait", self.jobs[name]["needs"])
                # Not the job's result: a runner failure in the wait runs the tests.
                self.assertIn("needs.test-gate-wait.outputs.hold != 'true'", self.jobs[name]["if"])
                self.assertNotIn("needs.test-gate-wait.result", self.jobs[name]["if"])

    def test_a_hold_fails_the_required_check(self):
        gate = self.jobs["e2e-result"]
        self.assertIn("test-gate-wait", gate["needs"])
        held = [step for step in gate["steps"] if "test-gate-wait" in str(step.get("if"))]
        self.assertEqual([step["name"] for step in held], [review_gate.DEFER_STEP])
        self.assertEqual(held[0]["if"], "needs.test-gate-wait.outputs.hold == 'true'")
        self.assertIn("exit 1", held[0]["run"])

    def test_the_wait_reads_only_and_runs_the_base_commits_code(self):
        job = self.jobs["test-gate-wait"]
        self.assertEqual(job["permissions"], {"actions": "read", "contents": "read"})
        checkout = job["steps"][0]["with"]
        self.assertEqual(checkout["ref"], "${{ github.event.pull_request.base.sha }}")
        self.assertIs(checkout["persist-credentials"], False)
        self.assertEqual(checkout["sparse-checkout"].split(), [
            "scripts/ci/test_gate_wait.py", "scripts/ci/github_api.py"])
        self.assertGreater(job["timeout-minutes"] * 60, wait.MAX_WAIT_SECONDS + wait.POLL_SECONDS)

    def test_a_rerun_and_a_manual_run_do_not_wait(self):
        self.assertEqual(
            self.jobs["test-gate-wait"]["if"].split(),
            ("!cancelled() && github.event_name == 'pull_request' && github.run_attempt == '1' && "
             "needs.review-gate.outputs.defer != 'true' && needs.e2e-plan.result == 'success' && "
             "needs.e2e-plan.outputs.run == 'true'").split())

    def test_the_test_steps_exist_in_the_test_gate(self):
        gate = yaml.safe_load((ROOT / ".github/workflows" / wait.WORKFLOW).read_text(encoding="utf-8"))
        names = {step.get("name") for job in gate["jobs"].values() for step in job["steps"]}
        self.assertLessEqual(wait.TEST_STEPS, names)

    def test_the_reports_class_a_held_run_as_deferred(self):
        def job(name: str, conclusion: str, steps: list[dict[str, str]]) -> dict[str, Any]:
            return {"name": name, "conclusion": conclusion, "status": "completed", "steps": steps, "run_attempt": 1,
                    "started_at": "2026-12-18T10:00:00Z", "completed_at": "2026-12-18T10:01:00Z"}

        step = [{"name": review_gate.DEFER_STEP, "conclusion": "failure"}]
        jobs = [job("Wait for Test Gate", "failure", step), job("Full E2E gate", "failure", step),
                job("E2E plan", "success", []), job(review_gate.GATE_JOB, "success", [])]
        self.assertTrue(scheduled_report.deferred_attempt(jobs, 1))
        run = {"status": "completed", "conclusion": "failure", "run_attempt": 1}
        self.assertEqual(ci_timing.execution_kind("e2e-gate.yml", run, jobs, "full"), "deferred")
        # The resume re-runs only what review threads held.
        run["created_at"] = "2026-12-18T10:00:00Z"
        now = review_gate.dt.datetime(2026, 12, 18, 11, tzinfo=review_gate.dt.UTC)
        self.assertEqual(review_gate.deferral_state(run, jobs, now)[0], "none")


if __name__ == "__main__":
    unittest.main()
