"""Master CI after merges: start each full workflow only when master's head needs it."""

from __future__ import annotations

import contextlib
import io
import re
import unittest
from datetime import UTC, date, datetime
from unittest import mock
from urllib.parse import unquote
from pathlib import Path
from typing import Any

from scripts.ci import master_ci
from scripts.ci.sonar_coverage_source import ARTIFACTS

ROOT = Path(__file__).resolve().parents[1]
HEAD = "a" * 40
OLD = "b" * 40
NEW = "c" * 40
BOT = {"login": "github-actions[bot]"}
PERSON = {"login": "someone"}


def _run(run_id: int, sha: str, status: str = "completed", conclusion: str | None = "success",
         actor: dict[str, str] = BOT) -> dict[str, Any]:
    return {"id": run_id, "head_sha": sha, "status": status, "conclusion": conclusion,
            "actor": actor, "triggering_actor": actor, "html_url": f"https://example.test/runs/{run_id}"}


class FakeActions:
    def __init__(self, runs: list[dict[str, Any]], new_conclusion="success", head=HEAD, ran_on=HEAD):
        self.runs = runs
        self.new_conclusion = new_conclusion
        self.head = head
        self.ran_on = ran_on
        self.dispatched: list[tuple[str, Any]] = []
        self.polls = 0
        self.pages_read = 0
        self.actor_filtered = False

    def request(self, method, path, body=None):
        if path == "branches/master":
            return {"commit": {"sha": self.head}}
        if method == "POST":
            self.dispatched.append((path, body))
            self.runs.insert(0, _run(900, self.ran_on, status="queued", conclusion=None))
            return None
        if path.startswith("actions/runs/"):
            self.polls += 1
            run = next(r for r in self.runs if r["id"] == int(path.rsplit("/", 1)[1]))
            if self.polls >= 2:
                run.update(status="completed", conclusion=run["conclusion"] or self.new_conclusion)
            return dict(run)
        assert "event=workflow_dispatch" in path and "branch=master" in path, path
        query = dict(part.split("=", 1) for part in path.split("?", 1)[1].split("&"))
        per_page, page = int(query["per_page"]), int(query.get("page", "1"))
        runs = self.runs
        if "actor" in query:
            self.actor_filtered = True
            runs = [r for r in runs if r["actor"]["login"] == unquote(query["actor"])]
        if query.get("status") == "success":
            runs = [r for r in runs if r["conclusion"] == "success"]
        else:
            self.pages_read = max(self.pages_read, page)
        return {"workflow_runs": [dict(r) for r in runs[(page - 1) * per_page:page * per_page]]}


def _no_sleep(_seconds):
    pass


class PollTests(unittest.TestCase):
    def test_one_list_reads_several_waiting_runs(self):
        runs = [dict(_run(n, HEAD, status="in_progress", conclusion=None), created_at=f"2026-12-08T01:0{n}:00Z")
                for n in (1, 2, 3)]
        sent: list[str] = []

        class Client:
            def request(self, method, path, body=None):
                sent.append(path)
                return {"workflow_runs": [dict(runs[0], status="completed", conclusion="success"), runs[2],
                                          _run(9, HEAD, actor=PERSON)]}

        listed = master_ci.poll_runs(Client(), runs)
        self.assertEqual(sorted(listed), [1, 3])
        self.assertEqual(listed[1]["conclusion"], "success")
        self.assertEqual(len(sent), 1)
        self.assertIn("created=%3E%3D2026-12-08T01%3A01%3A00Z", sent[0])
        self.assertEqual(master_ci.poll_runs(Client(), runs[:1]), {})

    def test_a_rate_limited_list_is_not_followed_by_single_reads(self):
        from scripts.ci.github_api import RateLimited

        runs = [dict(_run(n, HEAD, status="in_progress", conclusion=None), created_at=f"2026-12-08T01:0{n}:00Z")
                for n in (1, 2)]

        class Limited:
            def request(self, method, path, body=None):
                raise RateLimited(403, "GET", path, kind="secondary-rate-limit", retry_at=4_000_000_030.0)

        with self.assertRaises(RateLimited):
            master_ci.poll_runs(Limited(), runs)

        gh = FakeActions([_run(1, OLD)])
        events: list[str] = []
        original = gh.request

        def request(method, path, body=None):
            if path.startswith("actions/runs/"):
                events.append("read")
            return original(method, path, body)

        gh.request = request  # type: ignore[method-assign]
        limited = RateLimited(403, "GET", "actions/runs", kind="secondary-rate-limit", retry_at=4_000_000_030.0)
        with mock.patch.object(master_ci, "poll_runs", side_effect=[limited, {}, {}, {}]), \
                mock.patch.object(master_ci.time, "time", return_value=4_000_000_000.0):
            passed, _ = master_ci.run_workflow(gh, "e2e-gate.yml", sleep=lambda s: events.append(f"sleep {s:.0f}"))
        self.assertTrue(passed)
        self.assertEqual(events[:3], ["sleep 60", "sleep 60", "read"])

    def test_a_spent_quota_is_not_polled_before_its_reset(self):
        from scripts.ci.github_api import RateLimited

        gh = FakeActions([_run(1, OLD)])
        polls = {"n": 0}
        original = gh.request

        def request(method, path, body=None):
            if path.startswith("actions/runs/") and polls["n"] == 0:
                polls["n"] += 1
                raise RateLimited(403, "GET", path, kind="primary-rate-limit", retry_at=4_000_000_000.0)
            return original(method, path, body)

        gh.request = request  # type: ignore[method-assign]
        slept: list[float] = []
        with mock.patch.object(master_ci.time, "time", return_value=3_999_999_700.0):
            passed, _ = master_ci.run_workflow(gh, "e2e-gate.yml", sleep=slept.append)
        self.assertTrue(passed)
        self.assertEqual(slept[:2], [master_ci.POLL_SECONDS, 300.0])

    def test_short_limits_count_toward_the_wait_budget(self):
        from scripts.ci.github_api import RateLimited

        gh = FakeActions([_run(1, OLD)])
        original = gh.request
        clock = {"now": 4_000_000_000.0}

        def request(method, path, body=None):
            if path.startswith("actions/runs/"):
                raise RateLimited(403, "GET", path, kind="secondary-rate-limit", retry_at=clock["now"] + 30)
            return original(method, path, body)

        def sleep(seconds: float) -> None:
            slept.append(seconds)
            clock["now"] += seconds

        gh.request = request  # type: ignore[method-assign]
        slept: list[float] = []
        with mock.patch.object(master_ci.time, "time", side_effect=lambda: clock["now"]), \
                mock.patch.object(master_ci, "annotate"):
            passed, _ = master_ci.run_workflow(gh, "e2e-gate.yml", sleep=sleep)
        self.assertFalse(passed)
        self.assertLessEqual(sum(slept[1:]), master_ci.QUOTA_WAIT_SECONDS)
        self.assertEqual(len(slept), 1 + master_ci.QUOTA_WAIT_SECONDS // master_ci.POLL_SECONDS)

    def test_a_far_reset_stops_the_night_without_a_pass(self):
        from scripts.ci.github_api import RateLimited

        gh = FakeActions([_run(1, OLD)])
        original = gh.request

        def request(method, path, body=None):
            if path.startswith("actions/runs/"):
                raise RateLimited(403, "GET", path, kind="primary-rate-limit", retry_at=4_000_003_000.0)
            return original(method, path, body)

        gh.request = request  # type: ignore[method-assign]
        slept: list[float] = []
        with mock.patch.object(master_ci.time, "time", return_value=4_000_000_000.0), \
                mock.patch.object(master_ci, "annotate") as annotate:
            passed, messages = master_ci.run_workflow(gh, "e2e-gate.yml", sleep=slept.append)
        self.assertFalse(passed)
        self.assertEqual(slept, [master_ci.POLL_SECONDS])
        self.assertIn("not read to its end, because the API quota resets at", messages)
        annotate.assert_called()


class DecideTests(unittest.TestCase):
    def test_decisions(self):
        self.assertEqual(master_ci.decide(None, HEAD)[0], "start")
        self.assertEqual(master_ci.decide(_run(1, OLD), HEAD)[0], "start")
        self.assertEqual(master_ci.decide(_run(1, HEAD), HEAD)[0], "done")
        self.assertEqual(master_ci.decide(_run(1, HEAD, status="in_progress", conclusion=None), HEAD)[0], "wait")
        for conclusion in ("failure", "timed_out", "cancelled"):
            with self.subTest(conclusion=conclusion):
                action, reason = master_ci.decide(_run(1, HEAD, conclusion=conclusion), HEAD)
                self.assertEqual(action, "start")
                self.assertIn(conclusion, reason)


class RunWorkflowTests(unittest.TestCase):
    def test_nothing_new_since_a_passing_run_starts_nothing(self):
        gh = FakeActions([_run(1, HEAD)])
        passed, message = master_ci.run_workflow(gh, "e2e-gate.yml", sleep=_no_sleep)
        self.assertTrue(passed)
        self.assertIn("skipped", message)
        self.assertEqual(gh.dispatched, [])

    def test_new_merges_start_a_run_and_its_failure_fails_the_job(self):
        gh = FakeActions([_run(1, OLD)], new_conclusion="failure")
        passed, message = master_ci.run_workflow(gh, "e2e-gate.yml", sleep=_no_sleep)
        self.assertEqual(gh.dispatched, [("actions/workflows/e2e-gate.yml/dispatches", {"ref": "master"})])
        self.assertFalse(passed)
        self.assertIn("failure", message)
        self.assertIn("runs/900", message)

    def test_a_persons_manual_run_is_not_ours(self):
        gh = FakeActions([_run(2, HEAD, actor=PERSON), _run(1, OLD)])
        passed, _ = master_ci.run_workflow(gh, "test-gate.yml", sleep=_no_sleep)
        self.assertEqual(len(gh.dispatched), 1)
        self.assertTrue(passed)

    def test_a_run_of_this_commit_in_progress_is_awaited_not_restarted(self):
        gh = FakeActions([_run(5, HEAD, status="in_progress", conclusion=None)])
        passed, _ = master_ci.run_workflow(gh, "zizmor.yml", sleep=_no_sleep)
        self.assertEqual(gh.dispatched, [])
        self.assertTrue(passed)

    def test_dry_run_starts_nothing(self):
        gh = FakeActions([_run(1, OLD)])
        passed, message = master_ci.run_workflow(gh, "codeql.yml", dry_run=True, sleep=_no_sleep)
        self.assertTrue(passed)
        self.assertIn("would start", message)
        self.assertEqual(gh.dispatched, [])

    def test_a_run_that_never_appears_fails(self):
        class Silent(FakeActions):
            def request(self, method, path, body=None):
                if method == "POST":
                    return None
                return super().request(method, path, body)

        passed, message = master_ci.run_workflow(Silent([_run(1, OLD)]), "e2e-gate.yml", sleep=_no_sleep)
        self.assertFalse(passed)
        self.assertIn("could not start: e2e-gate.yml: the dispatched run did not appear", message)

    def test_a_person_rerunning_our_run_keeps_it_ours(self):
        rerun = _run(1, HEAD)
        rerun["triggering_actor"] = PERSON
        gh = FakeActions([rerun])
        passed, message = master_ci.run_workflow(gh, "e2e-gate.yml", sleep=_no_sleep)
        self.assertEqual(gh.dispatched, [])
        self.assertIn("skipped", message)

    def test_static_analysis_diffs_against_the_last_checked_commit(self):
        gh = FakeActions([_run(1, OLD)])
        master_ci.run_workflow(gh, "static-analysis.yml", sleep=_no_sleep)
        self.assertEqual(gh.dispatched[0][1], {"ref": "master", "inputs": {"diff_base": OLD}})
        first = FakeActions([])
        master_ci.run_workflow(first, "static-analysis.yml", sleep=_no_sleep)
        self.assertEqual(first.dispatched[0][1], {"ref": "master"})

    def test_retrying_a_failed_static_check_keeps_the_last_passing_base(self):
        # A passed, B failed on a new violation; B unchanged: the retry still diffs against A.
        gh = FakeActions([_run(2, HEAD, conclusion="failure"), _run(1, OLD)])
        master_ci.run_workflow(gh, "static-analysis.yml", sleep=_no_sleep)
        self.assertEqual(gh.dispatched[0][1], {"ref": "master", "inputs": {"diff_base": OLD}})

    def test_without_a_passing_static_check_the_first_checked_commit_stays_the_base(self):
        first = "d" * 40
        gh = FakeActions([_run(3, HEAD, conclusion="failure"), _run(2, OLD, conclusion="failure"),
                          _run(1, first, conclusion="timed_out")])
        master_ci.run_workflow(gh, "static-analysis.yml", sleep=_no_sleep)
        self.assertEqual(gh.dispatched[0][1]["inputs"], {"diff_base": first})

    def test_a_last_pass_behind_many_failures_is_still_the_base(self):
        # 1500 failed nights at HEAD, past GitHub's 1000-result cap, bury the pass at OLD.
        failures = [_run(5000 - i, HEAD, conclusion="failure") for i in range(1500)]
        gh = FakeActions(failures + [_run(1, OLD)])
        master_ci.run_workflow(gh, "static-analysis.yml", sleep=_no_sleep)
        self.assertEqual(gh.dispatched[0][1]["inputs"], {"diff_base": OLD})
        self.assertEqual(gh.pages_read, 1)  # the decision's page; the last pass was asked for directly

    def test_runs_are_filtered_by_actor_on_githubs_side(self):
        # A person's runs must not use up the 1000-result cap.
        people = [_run(900 - i, OLD, actor=PERSON) for i in range(20)]
        first = "d" * 40
        gh = FakeActions(people + [_run(2, HEAD, conclusion="failure"), _run(1, first, conclusion="failure")])
        self.assertEqual(master_ci.diff_base(gh, "static-analysis.yml"), first)
        self.assertTrue(gh.actor_filtered)

    def test_a_history_without_end_is_refused(self):
        gh = FakeActions([_run(1, HEAD, conclusion="failure")])
        with mock.patch.object(master_ci, "HISTORY_PER_PAGE", 1), mock.patch.object(master_ci, "HISTORY_PAGES", 1):
            with self.assertRaisesRegex(RuntimeError, "none passed"):
                master_ci.diff_base(gh, "static-analysis.yml")

    def test_only_static_analysis_gets_a_diff_base(self):
        gh = FakeActions([_run(1, OLD)])
        master_ci.run_workflow(gh, "e2e-gate.yml", sleep=_no_sleep)
        self.assertEqual(gh.dispatched[0][1], {"ref": "master"})

    def test_master_moving_during_the_dispatch_is_named(self):
        newer = "c" * 40
        gh = FakeActions([_run(1, OLD)], ran_on=newer)
        passed, message = master_ci.run_workflow(gh, "e2e-gate.yml", sleep=_no_sleep)
        self.assertTrue(passed)
        self.assertIn("master moved from aaaaaaaa", message)

    def test_a_malformed_head_is_refused(self):
        with self.assertRaisesRegex(RuntimeError, "unexpected master head"):
            master_ci.run_workflow(FakeActions([], head="--x"), "e2e-gate.yml", sleep=_no_sleep)


MONDAY = date(2026, 11, 30)


class PerWorkflow(FakeActions):
    """Each workflow keeps its own runs; a dispatch adds a queued run to that workflow only."""

    def __init__(self, seed: list[dict[str, Any]] | None = None) -> None:
        super().__init__([])
        self.seed = seed or []
        self.by_workflow: dict[str, list[dict[str, Any]]] = {}

    def request(self, method, path, body=None):
        if path.startswith("actions/workflows/"):
            self.runs = self.by_workflow.setdefault(path.split("/")[2], [dict(run) for run in self.seed])
        return super().request(method, path, body)


class Several(FakeActions):
    """Runs per workflow with their own ids; each dispatched run ends with that workflow's conclusion."""

    def __init__(self, seed: dict[str, list[dict[str, Any]]], conclusions: dict[str, str] | None = None) -> None:
        super().__init__([])
        self.by_workflow = {name: [dict(run) for run in runs] for name, runs in seed.items()}
        self.conclusions = conclusions or {}
        self.next_id = 1000
        self.events: list[str] = []
        self.missing: dict[int, set[str]] = {}
        self.cancelled: list[int] = []

    def request(self, method, path, body=None):
        if path == "branches/master":
            return {"commit": {"sha": self.head}}
        if method == "POST" and path.startswith("actions/runs/") and path.endswith("/cancel"):
            run_id = int(path.split("/")[2])
            self.cancelled.append(run_id)
            for runs in self.by_workflow.values():
                for run in runs:
                    if run["id"] == run_id:
                        run.update(status="completed", conclusion="cancelled")
            return None
        if path.startswith("actions/runs/") and "/artifacts?" in path:
            run_id = int(path.split("/")[2])
            return {"artifacts": [{"name": name, "expired": False}
                                  for name in sorted(ARTIFACTS - self.missing.get(run_id, set()))]}
        if path.startswith("actions/runs/"):
            self.polls += 1
            self.events.append("poll")
            run_id = int(path.rsplit("/", 1)[1])
            for name, runs in self.by_workflow.items():
                for run in runs:
                    if run["id"] == run_id:
                        if self.polls >= 2 and run["status"] != "completed":
                            run.update(status="completed", conclusion=self.conclusions.get(name, "success"))
                        return dict(run)
            raise AssertionError(path)
        name = path.split("/")[2]
        self.runs = self.by_workflow.setdefault(name, [])
        if method == "POST":
            self.dispatched.append((path, body))
            self.events.append("dispatch")
            self.next_id += 1
            self.runs.insert(0, _run(self.next_id, self.ran_on, status="queued", conclusion=None))
            return None
        return super().request(method, path, body)


class RunAllTests(unittest.TestCase):
    def test_every_workflow_that_needs_a_run_starts_before_any_is_awaited(self):
        gh = Several({name: [_run(i, OLD)] for i, name in enumerate(master_ci.WORKFLOWS)})
        passed_on: dict[str, str] = {}
        passed, messages = master_ci.run_all(gh, sleep=_no_sleep, passed_on=passed_on)
        self.assertTrue(passed, messages)
        self.assertEqual(master_ci.passed_commit(passed_on), HEAD)
        independent = [name for name in master_ci.WORKFLOWS if name not in master_ci.AFTER]
        self.assertEqual([path for path, _ in gh.dispatched],
                         [f"actions/workflows/{name}/dispatches" for name in independent + list(master_ci.AFTER)])
        self.assertEqual(len(messages), len(master_ci.WORKFLOWS))
        self.assertTrue(all(": success at aaaaaaaa" in message for message in messages), messages)
        first_poll = gh.events.index("poll")
        self.assertEqual(gh.events[:first_poll], ["dispatch"] * len(independent))

    def test_a_rate_limited_read_starts_no_held_workflow_before_the_reset(self):
        from scripts.ci.github_api import RateLimited

        gh = Several({name: [_run(i, OLD)] for i, name in enumerate(("test-gate.yml", "e2e-gate.yml", "sonarcloud.yml"))})
        original = gh.request
        sent: list[str] = []

        def request(method, path, body=None):
            sent.append(path)
            if method == "GET" and path.startswith("actions/runs/") and "/artifacts" not in path:
                raise RateLimited(403, "GET", path, kind="primary-rate-limit", retry_at=4_000_003_000.0)
            return original(method, path, body)

        def poll(client, runs):
            # The test gate run completes in the list; the other run needs its own read.
            first = gh.by_workflow["test-gate.yml"][0]
            return {int(first["id"]): dict(first, status="completed", conclusion="success")}

        gh.request = request  # type: ignore[method-assign]
        with mock.patch.object(master_ci, "poll_runs", side_effect=poll), \
                mock.patch.object(master_ci.time, "time", return_value=4_000_000_000.0), \
                mock.patch.object(master_ci, "annotate"):
            passed, messages = master_ci.run_all(gh, ("test-gate.yml", "e2e-gate.yml", "sonarcloud.yml"),
                                                 sleep=_no_sleep)
        self.assertFalse(passed)
        limited = next(i for i, path in enumerate(sent) if path.startswith("actions/runs/"))
        self.assertNotIn("branches/master", sent[limited:])
        self.assertTrue(any("sonarcloud.yml: not started, because the API quota resets" in m for m in messages))

    def test_sonarcloud_starts_only_after_the_test_gate_run_passed(self):
        gh = Several({"test-gate.yml": [_run(1, OLD)], "sonarcloud.yml": [_run(2, OLD)]})
        passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep)
        self.assertTrue(passed, messages)
        self.assertEqual(gh.events[0], "dispatch")
        sonar = gh.events.index("dispatch", 1)
        self.assertIn("poll", gh.events[1:sonar])
        self.assertEqual(gh.dispatched[1][0], "actions/workflows/sonarcloud.yml/dispatches")

    def test_a_failed_test_gate_run_leaves_sonarcloud_unstarted_and_named(self):
        gh = Several({"test-gate.yml": [_run(1, OLD)], "sonarcloud.yml": [_run(2, OLD)]},
                     conclusions={"test-gate.yml": "failure"})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep)
        self.assertFalse(passed)
        self.assertEqual(gh.dispatched, [("actions/workflows/test-gate.yml/dispatches", {"ref": "master"})])
        self.assertIn("sonarcloud.yml: not started, because test-gate.yml did not pass", messages)
        self.assertIn("::error title=Master CI workflow::sonarcloud.yml: not started, because "
                      "test-gate.yml did not pass", out.getvalue())

    def test_a_test_gate_that_cannot_start_leaves_sonarcloud_unstarted(self):
        class Refusing(Several):
            def request(self, method, path, body=None):
                if method == "POST" and "/test-gate.yml/" in path:
                    raise RuntimeError("HTTP 500")
                return super().request(method, path, body)

        gh = Refusing({"test-gate.yml": [_run(1, OLD)], "sonarcloud.yml": [_run(2, OLD)]})
        passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep)
        self.assertFalse(passed)
        self.assertEqual(gh.dispatched, [])
        self.assertIn("sonarcloud.yml: not started, because test-gate.yml did not pass", messages)

    def test_a_test_gate_that_passed_on_this_commit_lets_sonarcloud_start_at_once(self):
        gh = Several({"test-gate.yml": [_run(1, HEAD)], "sonarcloud.yml": [_run(2, HEAD, conclusion="failure")]})
        passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep)
        self.assertTrue(passed, messages)
        self.assertEqual(gh.events[0], "dispatch")
        self.assertEqual(gh.dispatched, [("actions/workflows/sonarcloud.yml/dispatches", {"ref": "master"})])

    def test_master_moving_after_the_test_gate_run_leaves_sonarcloud_for_the_next_night(self):
        class Moving(Several):
            def request(self, method, path, body=None):
                if path == "branches/master" and self.dispatched:
                    return {"commit": {"sha": NEW}}
                return super().request(method, path, body)

        gh = Moving({"test-gate.yml": [_run(1, OLD)], "sonarcloud.yml": [_run(2, OLD)]})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            passed_on: dict[str, str] = {}
            passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep,
                                                 passed_on=passed_on)
        self.assertTrue(passed, messages)
        self.assertEqual(passed_on, {"test-gate.yml": HEAD})
        self.assertEqual(gh.dispatched, [("actions/workflows/test-gate.yml/dispatches", {"ref": "master"})])
        self.assertIn("sonarcloud.yml: not started, because master moved from aaaaaaaa to cccccccc after "
                      "test-gate.yml tested it; the next night tests the new head", messages)
        self.assertNotIn("::error", out.getvalue())

    def test_a_test_gate_pass_without_all_its_coverage_leaves_sonarcloud_unstarted_and_named(self):
        class Dropping(Several):
            def request(self, method, path, body=None):
                answer = super().request(method, path, body)
                if method == "POST" and "/test-gate.yml/" in path:
                    self.missing[self.next_id] = {sorted(ARTIFACTS)[0]}
                return answer

        gh = Dropping({"test-gate.yml": [_run(1, OLD)], "sonarcloud.yml": [_run(2, OLD)]})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep)
        self.assertFalse(passed)
        self.assertEqual([path for path, _ in gh.dispatched], ["actions/workflows/test-gate.yml/dispatches"])
        self.assertIn("::error title=Master CI workflow::sonarcloud.yml: not started, because no passed "
                      "test-gate.yml run of aaaaaaaa keeps every artifact sonarcloud.yml reads "
                      "(https://example.test/runs/1001 lacks one)", out.getvalue())

    def test_an_incomplete_refresh_lets_sonarcloud_read_an_earlier_complete_pass_of_the_commit(self):
        class Dropping(Several):
            def request(self, method, path, body=None):
                answer = super().request(method, path, body)
                if method == "POST" and "/test-gate.yml/" in path:
                    self.missing[self.next_id] = {sorted(ARTIFACTS)[0]}
                return answer

        old = dict(_run(1, HEAD), created_at="2024-01-01T00:00:00Z")
        gh = Dropping({"test-gate.yml": [old], "sonarcloud.yml": [_run(2, HEAD, conclusion="failure")]})
        passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep,
                                             now=datetime(2024, 1, 3, 1, tzinfo=UTC))
        self.assertTrue(passed, messages)
        self.assertEqual([path for path, _ in gh.dispatched],
                         ["actions/workflows/test-gate.yml/dispatches", "actions/workflows/sonarcloud.yml/dispatches"])

    def test_a_test_gate_retry_without_coverage_does_not_fail_a_night_whose_scan_already_passed(self):
        class Dropping(Several):
            def request(self, method, path, body=None):
                answer = super().request(method, path, body)
                if method == "POST" and "/test-gate.yml/" in path:
                    self.missing[self.next_id] = {sorted(ARTIFACTS)[0]}
                return answer

        gh = Dropping({"test-gate.yml": [_run(1, HEAD, conclusion="failure")], "sonarcloud.yml": [_run(2, HEAD)]})
        passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep)
        self.assertTrue(passed, messages)
        self.assertEqual([path for path, _ in gh.dispatched], ["actions/workflows/test-gate.yml/dispatches"])
        self.assertIn("sonarcloud.yml: skipped (this commit already passed)", messages)

    def test_master_moving_after_the_last_read_cancels_the_sonarcloud_run_for_the_next_night(self):
        class MovingAtDispatch(Several):
            def request(self, method, path, body=None):
                if method == "POST" and "/sonarcloud.yml/" in path:
                    self.ran_on = NEW
                return super().request(method, path, body)

        gh = MovingAtDispatch({"test-gate.yml": [_run(1, OLD)], "sonarcloud.yml": [_run(2, OLD)]})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep)
        self.assertTrue(passed, messages)
        scan = gh.by_workflow["sonarcloud.yml"][0]
        self.assertEqual(gh.cancelled, [scan["id"]])
        self.assertIn(f"sonarcloud.yml: cancelled {scan['html_url']}, because master moved from aaaaaaaa to "
                      "cccccccc before its dispatch; the next night tests the new head", messages)
        self.assertNotIn("::error", out.getvalue())
        self.assertEqual(master_ci.decide(scan, NEW)[0], "start")

    def test_a_sonarcloud_run_on_another_commit_that_cannot_be_cancelled_fails_the_night(self):
        class Uncancellable(Several):
            def request(self, method, path, body=None):
                if method == "POST" and "/sonarcloud.yml/" in path:
                    self.ran_on = NEW
                if path.endswith("/cancel"):
                    raise RuntimeError("HTTP 409")
                return super().request(method, path, body)

        gh = Uncancellable({"test-gate.yml": [_run(1, OLD)], "sonarcloud.yml": [_run(2, OLD)]})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep)
        self.assertFalse(passed)
        self.assertIn("::error title=Master CI workflow::sonarcloud.yml: https://example.test/runs/1002 started on "
                      "cccccccc, which test-gate.yml did not test, and could not be cancelled: HTTP 409",
                      out.getvalue())

    def test_an_unreadable_head_leaves_sonarcloud_unstarted_and_fails_the_night(self):
        class Unreadable(Several):
            def request(self, method, path, body=None):
                if path == "branches/master" and self.dispatched:
                    raise RuntimeError("HTTP 502")
                return super().request(method, path, body)

        gh = Unreadable({"test-gate.yml": [_run(1, OLD)], "sonarcloud.yml": [_run(2, OLD)]})
        with contextlib.redirect_stdout(io.StringIO()):
            passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep)
        self.assertFalse(passed)
        self.assertEqual(len(gh.dispatched), 1)
        self.assertTrue(any("master's head could not be read" in message for message in messages), messages)

    def test_a_test_gate_pass_too_old_for_its_coverage_runs_again_when_sonarcloud_needs_it(self):
        old_pass = dict(_run(1, HEAD), created_at="2026-12-01T00:00:00Z")
        gh = Several({"test-gate.yml": [old_pass], "sonarcloud.yml": [_run(2, HEAD, conclusion="failure")]})
        passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep,
                                             now=datetime(2026, 12, 4, tzinfo=UTC))
        self.assertTrue(passed, messages)
        self.assertEqual([path for path, _ in gh.dispatched], ["actions/workflows/test-gate.yml/dispatches",
                                                               "actions/workflows/sonarcloud.yml/dispatches"])
        gh = Several({"test-gate.yml": [old_pass], "sonarcloud.yml": [_run(2, HEAD)]})
        passed, messages = master_ci.run_all(gh, ("test-gate.yml", "sonarcloud.yml"), sleep=_no_sleep,
                                             now=datetime(2026, 12, 4, tzinfo=UTC))
        self.assertTrue(passed, messages)
        self.assertEqual(gh.dispatched, [])

    def test_a_release_test_gate_job_refreshes_an_old_pass_when_sonarcloud_needs_a_run(self):
        old_pass = dict(_run(1, HEAD), created_at="2026-12-01T00:00:00Z")
        gh = Several({"test-gate.yml": [old_pass], "sonarcloud.yml": [_run(2, HEAD, conclusion="failure")]})
        passed, message = master_ci.run_workflow(gh, "test-gate.yml", sleep=_no_sleep,
                                                 now=datetime(2026, 12, 4, tzinfo=UTC))
        self.assertTrue(passed, message)
        self.assertEqual([path for path, _ in gh.dispatched], ["actions/workflows/test-gate.yml/dispatches"])
        gh = Several({"test-gate.yml": [old_pass], "sonarcloud.yml": [_run(2, HEAD)]})
        passed, message = master_ci.run_workflow(gh, "test-gate.yml", sleep=_no_sleep,
                                                 now=datetime(2026, 12, 4, tzinfo=UTC))
        self.assertTrue(passed, message)
        self.assertEqual(gh.dispatched, [])

    def test_unreadable_sonarcloud_runs_still_let_every_other_workflow_run(self):
        class Unreadable(Several):
            def request(self, method, path, body=None):
                if method == "GET" and "/sonarcloud.yml/" in path:
                    raise RuntimeError("HTTP 503")
                return super().request(method, path, body)

        old_pass = dict(_run(1, HEAD), created_at="2026-12-01T00:00:00Z")
        gh = Unreadable({"test-gate.yml": [old_pass], "e2e-gate.yml": [_run(2, OLD)]})
        with contextlib.redirect_stdout(io.StringIO()):
            passed, messages = master_ci.run_all(gh, ("e2e-gate.yml", "test-gate.yml", "sonarcloud.yml"),
                                                 sleep=_no_sleep, now=datetime(2026, 12, 4, tzinfo=UTC))
        self.assertFalse(passed)
        self.assertEqual([path for path, _ in gh.dispatched], ["actions/workflows/e2e-gate.yml/dispatches",
                                                               "actions/workflows/test-gate.yml/dispatches"])
        self.assertIn("sonarcloud.yml: could not start: HTTP 503", messages)
        self.assertTrue(any(m.startswith("e2e-gate.yml: success") for m in messages), messages)

    def test_a_recent_test_gate_pass_without_all_its_coverage_runs_again_when_sonarcloud_needs_it(self):
        for workflows in (("test-gate.yml", "sonarcloud.yml"), ("test-gate.yml",)):
            with self.subTest(workflows=workflows):
                recent_pass = dict(_run(1, HEAD), created_at="2026-12-04T00:00:00Z")
                gh = Several({"test-gate.yml": [recent_pass], "sonarcloud.yml": [_run(2, HEAD, conclusion="failure")]})
                gh.missing[1] = {"sonar-coverage-pg-4"}
                with contextlib.redirect_stdout(io.StringIO()):
                    passed, messages = master_ci.run_all(gh, workflows, sleep=_no_sleep,
                                                         now=datetime(2026, 12, 4, 1, tzinfo=UTC))
                self.assertTrue(passed, messages)
                self.assertEqual([path for path, _ in gh.dispatched][0], "actions/workflows/test-gate.yml/dispatches")
                gh = Several({"test-gate.yml": [dict(recent_pass)],
                              "sonarcloud.yml": [_run(2, HEAD, conclusion="failure")]})
                with contextlib.redirect_stdout(io.StringIO()):
                    master_ci.run_all(gh, workflows, sleep=_no_sleep, now=datetime(2026, 12, 4, 1, tzinfo=UTC))
                self.assertNotIn("actions/workflows/test-gate.yml/dispatches", [path for path, _ in gh.dispatched])

    def test_one_failure_fails_the_night_and_names_its_workflow(self):
        gh = Several({name: [_run(i, OLD)] for i, name in enumerate(master_ci.WORKFLOWS)},
                     conclusions={"test-gate.yml": "failure"})
        passed, messages = master_ci.run_all(gh, sleep=_no_sleep)
        self.assertFalse(passed)
        self.assertEqual([m for m in messages if "failure" in m][0].split(":")[0], "test-gate.yml")

    def test_the_night_names_a_commit_only_when_every_workflow_passed_on_it(self):
        every: dict[str, str] = {name: HEAD for name in master_ci.WORKFLOWS}
        self.assertEqual(master_ci.passed_commit(every), HEAD)
        self.assertEqual(master_ci.passed_commit({**every, "codeql.yml": NEW}), "")
        self.assertEqual(master_ci.passed_commit({name: HEAD for name in every if name != "codeql.yml"}), "")
        self.assertEqual(master_ci.passed_commit({}), "")

    def test_only_a_passed_workflow_is_named_with_its_commit(self):
        def passed_on(gh: Several, **options: Any) -> dict[str, str]:
            found: dict[str, str] = {}
            with contextlib.redirect_stdout(io.StringIO()):
                master_ci.run_all(gh, ("e2e-gate.yml", "test-gate.yml"), sleep=_no_sleep, passed_on=found, **options)
            return found

        seed = {"e2e-gate.yml": [_run(1, HEAD)], "test-gate.yml": [_run(2, OLD)]}
        self.assertEqual(passed_on(Several(seed)), {"e2e-gate.yml": HEAD, "test-gate.yml": HEAD})
        self.assertEqual(passed_on(Several(seed, {"test-gate.yml": "failure"})), {"e2e-gate.yml": HEAD})
        self.assertEqual(passed_on(Several(seed), dry_run=True), {})

    def test_an_up_to_date_workflow_is_not_awaited(self):
        gh = Several({"e2e-gate.yml": [_run(1, HEAD)], "test-gate.yml": [_run(2, OLD)]})
        passed, messages = master_ci.run_all(gh, ("e2e-gate.yml", "test-gate.yml"), sleep=_no_sleep)
        self.assertTrue(passed)
        self.assertEqual(gh.dispatched, [("actions/workflows/test-gate.yml/dispatches", {"ref": "master"})])
        self.assertIn("e2e-gate.yml: skipped", messages[0])
        self.assertFalse(any("e2e-gate.yml: success" in m for m in messages))

    def test_a_run_in_progress_is_awaited_with_the_new_ones(self):
        gh = Several({"e2e-gate.yml": [_run(1, HEAD, status="in_progress", conclusion=None)],
                      "test-gate.yml": [_run(2, OLD)]}, conclusions={"e2e-gate.yml": "failure"})
        passed, messages = master_ci.run_all(gh, ("e2e-gate.yml", "test-gate.yml"), sleep=_no_sleep)
        self.assertFalse(passed)
        self.assertEqual(len(gh.dispatched), 1)
        self.assertIn("e2e-gate.yml: failure at aaaaaaaa https://example.test/runs/1", messages)

    def test_a_workflow_that_cannot_start_fails_the_night_but_the_others_still_run(self):
        class Refusing(Several):
            def request(self, method, path, body=None):
                if method == "POST" and "/e2e-gate.yml/" in path:
                    raise RuntimeError("HTTP 500")
                return super().request(method, path, body)

        gh = Refusing({"e2e-gate.yml": [_run(1, OLD)], "test-gate.yml": [_run(2, OLD)]})
        passed, messages = master_ci.run_all(gh, ("e2e-gate.yml", "test-gate.yml"), sleep=_no_sleep)
        self.assertFalse(passed)
        self.assertEqual(gh.dispatched, [("actions/workflows/test-gate.yml/dispatches", {"ref": "master"})])
        self.assertIn("e2e-gate.yml: could not start: HTTP 500", messages)
        self.assertTrue(any(m.startswith("test-gate.yml: success") for m in messages), messages)

    def test_a_run_that_cannot_be_read_fails_the_night_but_the_others_are_still_awaited(self):
        class Unreadable(Several):
            def request(self, method, path, body=None):
                run = super().request(method, path, body)
                if path.startswith("actions/runs/") and run is not None and run["id"] == 1:
                    raise RuntimeError("HTTP 502")
                return run

        gh = Unreadable({"e2e-gate.yml": [_run(1, HEAD, status="in_progress", conclusion=None)],
                         "test-gate.yml": [_run(2, OLD)]})
        passed, messages = master_ci.run_all(gh, ("e2e-gate.yml", "test-gate.yml"), sleep=_no_sleep)
        self.assertFalse(passed)
        self.assertIn("e2e-gate.yml: unknown (HTTP 502) at aaaaaaaa https://example.test/runs/1", messages)
        self.assertTrue(any(m.startswith("test-gate.yml: success") for m in messages), messages)

    def test_each_workflow_that_did_not_pass_leaves_an_error_annotation(self):
        class Refusing(Several):
            def request(self, method, path, body=None):
                if method == "POST" and "/test-gate.yml/" in path:
                    raise RuntimeError("HTTP 503")
                return super().request(method, path, body)

        # The last test-gate run passed on the old head: the report must still name it.
        gh = Refusing({"e2e-gate.yml": [_run(1, HEAD, status="in_progress", conclusion=None)],
                       "test-gate.yml": [_run(2, OLD)], "static-analysis.yml": [_run(3, OLD)]},
                      conclusions={"e2e-gate.yml": "failure"})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            passed, _ = master_ci.run_all(gh, ("e2e-gate.yml", "test-gate.yml", "static-analysis.yml"),
                                          sleep=_no_sleep)
        self.assertFalse(passed)
        annotations = [line for line in out.getvalue().splitlines() if line.startswith("::error")]
        self.assertEqual(annotations, [
            "::error title=Master CI workflow::test-gate.yml: could not start: HTTP 503",
            "::error title=Master CI workflow::e2e-gate.yml: failure at aaaaaaaa https://example.test/runs/1",
        ])

    def test_a_failure_is_annotated_before_the_other_workflows_finish(self):
        class Stuck(Several):
            def request(self, method, path, body=None):
                if path == "actions/runs/2":
                    return _run(2, HEAD, status="in_progress", conclusion=None)
                return super().request(method, path, body)

        class TimedOut(Exception):
            pass

        sleeps = []

        def sleep(seconds):
            sleeps.append(seconds)
            if len(sleeps) > 2:
                raise TimedOut

        gh = Stuck({"e2e-gate.yml": [_run(1, HEAD, status="in_progress", conclusion=None)],
                    "test-gate.yml": [_run(2, HEAD, status="in_progress", conclusion=None)]},
                   conclusions={"e2e-gate.yml": "failure"})
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(TimedOut):
            master_ci.run_all(gh, ("e2e-gate.yml", "test-gate.yml"), sleep=sleep)
        annotations = [line for line in out.getvalue().splitlines() if line.startswith("::error")]
        self.assertEqual(annotations, [
            "::error title=Master CI workflow::e2e-gate.yml: failure at aaaaaaaa https://example.test/runs/1"])

    def test_an_annotation_keeps_a_message_on_one_line(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            master_ci.annotate("a: 100%\nb")
        self.assertEqual(out.getvalue(), "::error title=Master CI workflow::a: 100%25%0Ab\n")


class WeeklyScanTests(unittest.TestCase):
    def test_on_monday_every_advisory_scan_starts_on_master_without_waiting(self):
        gh = PerWorkflow([_run(1, OLD)])
        messages = master_ci.weekly_scans(gh, MONDAY, sleep=_no_sleep)
        self.assertEqual(gh.dispatched, [(f"actions/workflows/{name}/dispatches", {"ref": "master"})
                                         for name in master_ci.WEEKLY])
        self.assertEqual(gh.polls, 0)  # it never waits for a scan to finish
        self.assertTrue(all("started" in message for message in messages), messages)

    def test_on_other_days_nothing_starts_unless_asked(self):
        for day in range(1, 7):
            with self.subTest(day=day):
                gh = PerWorkflow()
                today = date(2026, 12, day)
                self.assertNotEqual(today.weekday(), 0)
                self.assertIn("skipped", master_ci.weekly_scans(gh, today, sleep=_no_sleep)[0])
                self.assertEqual(gh.dispatched, [])
        gh = PerWorkflow()
        master_ci.weekly_scans(gh, date(2026, 12, 2), any_day=True, sleep=_no_sleep)
        self.assertEqual(len(gh.dispatched), len(master_ci.WEEKLY))

    def test_a_scan_in_progress_is_not_started_again_and_a_dry_run_starts_nothing(self):
        gh = FakeActions([_run(1, HEAD, status="in_progress", conclusion=None)])
        messages = master_ci.weekly_scans(gh, MONDAY, sleep=_no_sleep)
        self.assertEqual(gh.dispatched, [])
        self.assertTrue(all("in progress" in message for message in messages))
        gh = FakeActions([])
        self.assertIn("would start", master_ci.weekly_scans(gh, MONDAY, dry_run=True)[0])
        self.assertEqual(gh.dispatched, [])

    def test_the_weekly_scans_are_the_advisory_scans_the_ci_report_reads(self):
        from scripts.ci import scheduled_report

        read = {advisory.workflow for advisory in scheduled_report.ADVISORIES} | {scheduled_report.BENCH_WORKFLOW}
        self.assertEqual(set(master_ci.WEEKLY) | set(master_ci.REFRESH_DAYS), read)
        self.assertFalse(set(master_ci.WEEKLY) & set(master_ci.WORKFLOWS))
        self.assertLess(max(master_ci.REFRESH_DAYS.values()) + 1, scheduled_report.CI_DAYS)

    def test_a_quiet_master_still_refreshes_static_analysis_for_the_report(self):
        now = datetime(2026, 11, 30, 1, 0, tzinfo=UTC)
        for age, starts in (("2026-11-26T01:00:00Z", False), ("2026-11-24T23:00:00Z", True)):
            with self.subTest(age=age):
                gh = FakeActions([dict(_run(1, HEAD), created_at=age)])
                master_ci.run_workflow(gh, "static-analysis.yml", sleep=_no_sleep, now=now)
                self.assertEqual(bool(gh.dispatched), starts)
        gh = FakeActions([dict(_run(1, HEAD), created_at="2026-11-01T00:00:00Z")])
        master_ci.run_workflow(gh, "e2e-gate.yml", sleep=_no_sleep, now=now)
        self.assertEqual(gh.dispatched, [])


class WiringTests(unittest.TestCase):
    def _text(self, name):
        return (ROOT / ".github" / "workflows" / name).read_text(encoding="utf-8")

    def test_one_job_runs_every_workflow_and_each_is_dispatchable_and_not_run_on_push(self):
        text = self._text("master-ci.yml")
        self.assertNotIn("matrix:", text)
        # The other job publishes the image of the night.
        self.assertEqual(re.findall(r"\n  ([a-z_-]+):\n    name:", text), ["run", "nightly"])
        self.assertIn("        run: python3 scripts/ci/master_ci.py --all\n", text)
        for name in master_ci.WORKFLOWS:
            with self.subTest(workflow=name):
                triggers = re.search(r"\non:\n(.*?)\n(?=[a-z])", self._text(name), re.DOTALL).group(1)  # type: ignore[union-attr]
                self.assertIn("workflow_dispatch:", triggers)
                self.assertNotIn("push:", triggers)

    def test_the_job_starts_the_advisory_scans_first_with_the_least_permissions(self):
        text = self._text("master-ci.yml")
        job = text.split("\n  run:\n", 1)[1]
        self.assertIn("    if: ${{ github.ref == 'refs/heads/master' }}", job)
        self.assertIn("permissions:\n      contents: read\n      actions: write", job)
        self.assertNotIn("issues:", job)
        self.assertIn("uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1", job)
        weekly = job.index('if [[ "$EVENT" == "workflow_dispatch" ]]; then\n'
                           "            python3 scripts/ci/master_ci.py --weekly --any-day\n"
                           "          else\n            python3 scripts/ci/master_ci.py --weekly\n")
        full = job.index("python3 scripts/ci/master_ci.py --all")
        self.assertLess(weekly, full)
        # A failed scan start must not stop the full workflows.
        self.assertIn("if: ${{ !cancelled() }}", job[weekly:full])
        for name in master_ci.WEEKLY:
            with self.subTest(workflow=name):
                triggers = re.search(r"\non:\n(.*?)\n(?=[a-z])", self._text(name), re.DOTALL).group(1)  # type: ignore[union-attr]
                self.assertIn("workflow_dispatch:", triggers)
                self.assertNotIn("push:", triggers)
                self.assertNotIn("schedule:", triggers)

    def test_a_failed_night_is_reported(self):
        self.assertIn("      - Master CI after merges\n", self._text("scheduled-report.yml"))


if __name__ == "__main__":
    unittest.main()
