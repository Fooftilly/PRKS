"""E2E selection accuracy report: join shadow selections with the gate's failed tests."""

from __future__ import annotations

import datetime as dt
import email.message
import http.server
import io
import json
import re
import threading
import unittest
import urllib.error
import zipfile
from pathlib import Path
from typing import Any

from scripts.ci import e2e_selection_accuracy as acc

ROOT = Path(__file__).resolve().parents[1]
A = "tests.e2e.test_a.A.test_one"
B = "tests.e2e.test_b.B.test_two"


def _zip(name: str, payload: Any) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr(name, json.dumps(payload))
    return buffer.getvalue()


def _raw(mode: str, selected=(), plan_mode="full", tests=None) -> dict[str, Any]:
    selection = {"mode": mode, "tests": len(selected) if tests is None else tests, "total": 861,
                 "files": {}}
    if mode == "subset":
        selection["selected"] = list(selected)
    return {"plan": {"mode": plan_mode, "test_count": 40}, "shadow": selection}


def _shadow(*args, **kwargs) -> dict[str, Any]:
    return acc.clean_report(_raw(*args, **kwargs))


def _run(conclusion="failure", **extra) -> dict[str, Any]:
    return {"id": 7, "html_url": "https://run/7", "head_sha": "a" * 40, "conclusion": conclusion,
            "pull_requests": [{"number": 12}], **extra}


class CompareTests(unittest.TestCase):
    def test_a_failure_outside_the_subset_is_a_miss(self):
        row = acc.compare(_run(), _shadow("subset", [A]), {A, B}, True)
        self.assertEqual(row["missed"], [B])
        self.assertEqual(row["status"], "miss")
        self.assertEqual(row["title"], "#12")

    def test_a_failure_inside_the_subset_is_caught(self):
        row = acc.compare(_run(), _shadow("subset", [A, B]), {A}, True)
        self.assertEqual((row["missed"], row["status"]), ([], "ok"))

    def test_a_full_map_selection_misses_nothing(self):
        row = acc.compare(_run(), _shadow("full", tests=861), {A}, True)
        self.assertEqual(row["missed"], [])

    def test_a_skip_misses_every_failure(self):
        row = acc.compare(_run(), _shadow("skip"), {A}, True)
        self.assertEqual(row["missed"], [A])

    def test_an_affected_gate_run_is_compared_only_when_it_shows_a_miss(self):
        quiet = acc.compare(_run("success"), _shadow("subset", [A], plan_mode="affected"), set(), True)
        caught = acc.compare(_run(), _shadow("subset", [A], plan_mode="affected"), {A}, True)
        missed = acc.compare(_run(), _shadow("subset", [A], plan_mode="affected"), {B}, True)
        full = acc.compare(_run("success"), _shadow("subset", [A]), set(), True)
        self.assertEqual([row["status"] for row in (quiet, caught, missed, full)],
                         [acc._PARTIAL, acc._PARTIAL, "miss", "ok"])
        text = acc.summary_comment([quiet, caught, missed, full], 7, "https://run")
        self.assertIn("pull requests: 4; compared with a coverage-map selection: 2 ", text)
        self.assertIn("the map would not have run: **1**", text)
        self.assertIn("cannot show one): 2", text)

    def test_an_affected_gate_run_with_unknown_failures_is_counted_as_not_all_known(self):
        row = acc.compare(_run(), _shadow("subset", [A], plan_mode="affected"), set(), False)
        self.assertEqual(row["status"], "failed, test IDs incomplete")
        text = acc.summary_comment([row], 7, "https://run")
        self.assertIn("compared with a coverage-map selection: 0 ", text)
        self.assertIn("failed tests are not all known: 1", text)
        self.assertNotIn("showed no miss", text)

    def test_gate_tests_follow_the_plan_mode(self):
        self.assertEqual(acc.compare(_run("success"), _shadow("skip", plan_mode="affected"), set(), True)
                         ["gate_tests"], 40)
        self.assertEqual(acc.compare(_run("success"), _shadow("skip", plan_mode="skip"), set(), True)
                         ["gate_tests"], 0)
        self.assertEqual(acc.compare(_run("success"), _shadow("skip", plan_mode="full"), set(), True)
                         ["gate_tests"], 861)

    def test_a_failure_without_every_shards_ids_is_not_called_ok(self):
        row = acc.compare(_run(), _shadow("subset", [A]), {A}, False)
        self.assertEqual(row["status"], "failed, test IDs incomplete")

    def test_no_report_or_no_map_is_not_compared(self):
        self.assertEqual(acc.compare(_run(), None, set(), True)["status"], "no shadow report")
        no_map = acc.clean_report({"plan": {"mode": "full"}, "shadow": None})
        self.assertEqual(acc.compare(_run(), no_map, set(), True)["status"], "no map")

    def test_a_merged_pull_request_is_named_by_a_safe_title(self):
        row = acc.compare(_run(pull_requests=[], display_title="Fix | @someone `table` <b>[x](u)" + "x" * 60),
                          None, set(), True)
        self.assertNotRegex(row["title"], r"[|`<>@\[\]()]")
        self.assertLessEqual(len(row["title"]), 50)


class CleanReportTests(unittest.TestCase):
    def test_pull_request_written_fields_are_checked_before_they_reach_a_comment(self):
        for bad in (
            {"plan": {"mode": "full"}, "shadow": {"mode": "<!-- e2e-selection-miss:7 -->", "tests": 1, "total": 2}},
            {"plan": {"mode": "full"}, "shadow": {"mode": "subset", "tests": "@x", "total": 2}},
            {"plan": {"mode": "full"}, "shadow": {"mode": "subset", "tests": 1, "total": 2,
                                                  "selected": ["tests.e2e.a\n@someone"]}},
            {"plan": {"mode": "**everything**"}, "shadow": None},
            ["not", "an", "object"],
        ):
            with self.assertRaises(ValueError, msg=bad):
                acc.clean_report(bad)

    def test_keeps_only_the_checked_fields(self):
        cleaned = acc.clean_report({**_raw("subset", [A]), "extra": "<b>"})
        self.assertEqual(cleaned, {"gate_mode": "full", "gate_test_count": 40,
                                   "selection": {"mode": "subset", "tests": 1, "total": 861, "selected": [A]}})


def _artifact(artifact_id: int, name: str, at: str = "2026-11-21T12:10:00Z") -> dict[str, Any]:
    return {"id": artifact_id, "name": name, "created_at": at}


def _job(name: str, conclusion: str) -> dict[str, Any]:
    # The latest attempt ran 12:00-12:10; an upload may land just after the job ends.
    return {"name": name, "conclusion": conclusion, "started_at": "2026-11-21T12:00:00Z",
            "completed_at": "2026-11-21T12:09:30Z"}


def _deferred(name: str, failed_step: str = "Defer expensive tests") -> dict[str, Any]:
    return {**_job(name, "failure"), "steps": [
        {"name": "Set up job", "conclusion": "success"},
        {"name": failed_step, "conclusion": "failure"},
        {"name": "Complete job", "conclusion": "success"}]}


class ReviewDeferredTests(unittest.TestCase):
    def test_a_deferral_fails_the_gate_and_summary_only_at_the_deferral_step(self):
        self.assertTrue(acc.held_back([
            _deferred("Review-aware CI"), _job("E2E plan", "success"), _job("E2E (1/8)", "skipped"),
            _deferred("Full E2E gate")]))

    def test_a_run_held_by_a_failed_test_gate_is_held_back(self):
        self.assertTrue(acc.held_back([
            _job("Review-aware CI", "success"), _job("E2E plan", "success"), _deferred("Wait for Test Gate"),
            _job("E2E (1/8)", "skipped"), _deferred("Full E2E gate")]))

    def test_any_other_failure_is_not_a_deferral(self):
        plan, skipped = _job("E2E plan", "success"), _job("E2E (1/8)", "skipped")
        for jobs in (
            # The review gate failed while it set up, so it never decided to defer.
            [_deferred("Review-aware CI", "Checkout the base commit's policy"), plan, skipped,
             _job("Full E2E gate", "success")],
            [{**_job("Review-aware CI", "timed_out"), "steps": [
                {"name": "Decide from the live review threads (any doubt runs the tests)",
                 "conclusion": "cancelled"}]}, plan, skipped],
            [_deferred("Review-aware CI"), plan, skipped, _deferred("Full E2E gate", "Aggregate shard outcomes")],
            [_job("Review-aware CI", "failure"), plan, skipped, _job("Full E2E gate", "failure")],
            [_deferred("Review-aware CI"), _job("E2E plan", "failure"), skipped, _deferred("Full E2E gate")],
            [_deferred("Review-aware CI"), plan, _job("E2E (1/8)", "success"), _deferred("Full E2E gate")],
            [plan, skipped, _deferred("Full E2E gate")],
        ):
            with self.subTest(jobs=[(j["name"], j["conclusion"]) for j in jobs]):
                self.assertFalse(acc.held_back(jobs))


class _Api:
    def __init__(self, routes: dict[str, Any]):
        self.routes = routes
        self.calls: list[tuple[str, str, Any]] = []

    def request(self, method, path, body=None):
        self.calls.append((method, path, body))
        for pattern, value in self.routes.items():
            if re.fullmatch(pattern, f"{method} {path}"):
                return value(body) if callable(value) else value
        raise AssertionError(f"unexpected {method} {path}")


class GateFailureTests(unittest.TestCase):
    def test_reads_every_failing_shards_ids_and_ignores_the_rest(self):
        api = _Api({
            r"GET actions/runs/7/artifacts.*": {"artifacts": [
                _artifact(1, "e2e-shard-2-of-8-log"),
                _artifact(2, "e2e-shard-5-of-8-log"),
                _artifact(3, "e2e-timings-1-of-8"),
                {**_artifact(4, "e2e-shard-6-of-8-log"), "expired": True},
            ]},
            r"GET actions/runs/7/jobs.*": {"jobs": [
                _job("E2E (2/8)", "failure"), _job("E2E (5/8)", "timed_out"), _job("E2E (1/8)", "success"),
                _job("Full E2E gate", "failure"),
            ]},
        })
        blobs = {1: _zip("e2e-last-failed.json", {"test_ids": [A, "unittest.loader._FailedTest.x"]}),
                 2: _zip("e2e-last-failed.json", {"test_ids": [B]})}
        ids, complete = acc.gate_failures(api, blobs.__getitem__, 7)
        self.assertEqual(ids, {A, B})
        self.assertTrue(complete)

    def test_a_failing_shard_without_ids_leaves_the_result_incomplete(self):
        api = _Api({
            r"GET actions/runs/7/artifacts.*": {"artifacts": [_artifact(1, "e2e-shard-2-of-8-log")]},
            r"GET actions/runs/7/jobs.*": {"jobs": [_job("E2E (2/8)", "failure"), _job("E2E (3/8)", "failure")]},
        })
        ids, complete = acc.gate_failures(api, {1: _zip("e2e-last-failed.json", {"test_ids": [A]})}.__getitem__, 7)
        self.assertEqual(ids, {A})
        self.assertFalse(complete)

    def test_a_malformed_failure_log_leaves_the_result_incomplete(self):
        api = _Api({
            r"GET actions/runs/7/artifacts.*": {"artifacts": [
                _artifact(1, "e2e-shard-2-of-8-log"), _artifact(2, "e2e-shard-3-of-8-log")]},
            r"GET actions/runs/7/jobs.*": {"jobs": [_job("E2E (2/8)", "failure"), _job("E2E (3/8)", "failure")]},
        })
        for bad in (None, 123, "x", [A, 5], {"x": 1}):
            blobs = {1: _zip("e2e-last-failed.json", {"test_ids": bad}),
                     2: _zip("e2e-last-failed.json", {"test_ids": [B]})}
            with self.subTest(bad=bad):
                self.assertEqual(acc.gate_failures(api, blobs.__getitem__, 7), ({B}, False))

    def test_a_non_shard_failure_is_incomplete(self):
        api = _Api({r"GET actions/runs/7/artifacts.*": {"artifacts": []},
                    r"GET actions/runs/7/jobs.*": {"jobs": [_job("E2E plan", "failure")]}})
        self.assertEqual(acc.gate_failures(api, {}.__getitem__, 7), (set(), False))

    def test_a_failed_summary_job_alone_is_incomplete(self):
        api = _Api({r"GET actions/runs/7/artifacts.*": {"artifacts": []},
                    r"GET actions/runs/7/jobs.*": {"jobs": [_job("E2E (1/8)", "success"),
                                                             _job("Full E2E gate", "failure")]}})
        self.assertEqual(acc.gate_failures(api, {}.__getitem__, 7), (set(), False))

    def test_a_pointer_failure_beside_a_shard_failure_is_incomplete(self):
        api = _Api({
            r"GET actions/runs/7/artifacts.*": {"artifacts": [_artifact(1, "e2e-shard-2-of-8-log")]},
            r"GET actions/runs/7/jobs.*": {"jobs": [_job("E2E (2/8)", "failure"),
                                                     _job("E2E pointer capture", "failure")]},
        })
        ids, complete = acc.gate_failures(api, {1: _zip("e2e-last-failed.json", {"test_ids": [A]})}.__getitem__, 7)
        self.assertEqual((ids, complete), ({A}, False))

    def test_an_earlier_attempts_shard_log_is_not_this_attempts(self):
        # Attempt 1 failed shards 1 and 2; the rerun passed shard 1 and failed shard 2 again.
        api = _Api({
            r"GET actions/runs/7/artifacts.*": {"artifacts": [
                _artifact(1, "e2e-shard-1-of-8-log", at="2026-11-21T10:05:00Z"),
                _artifact(2, "e2e-shard-2-of-8-log", at="2026-11-21T10:06:00Z"),
                _artifact(3, "e2e-shard-2-of-8-log"),
            ]},
            r"GET actions/runs/7/jobs.*": {"jobs": [_job("E2E (1/8)", "success"), _job("E2E (2/8)", "failure")]},
        })
        blobs = {1: _zip("e2e-last-failed.json", {"test_ids": [A]}),
                 2: _zip("e2e-last-failed.json", {"test_ids": [A]}),
                 3: _zip("e2e-last-failed.json", {"test_ids": [B]})}
        self.assertEqual(acc.gate_failures(api, blobs.__getitem__, 7), ({B}, True))


    def test_a_refused_shard_download_keeps_the_other_shards_misses(self):
        api = _Api({
            r"GET actions/runs/7/artifacts.*": {"artifacts": [
                _artifact(1, "e2e-shard-2-of-8-log"), _artifact(2, "e2e-shard-3-of-8-log")]},
            r"GET actions/runs/7/jobs.*": {"jobs": [_job("E2E (2/8)", "failure"), _job("E2E (3/8)", "failure")]},
        })
        refused = urllib.error.HTTPError("https://storage", 503, "Egress is over the account limit.",
                                         email.message.Message(), None)
        for refused_id, kept_id in ((1, 2), (2, 1)):
            def download(artifact_id: int, refused_id=refused_id) -> bytes:
                if artifact_id == refused_id:
                    raise refused
                return _zip("e2e-last-failed.json", {"test_ids": [B]})

            with self.subTest(refused=refused_id):
                self.assertEqual(acc.gate_failures(api, download, 7), ({B}, False))
                row = acc.compare(_run(), _shadow("subset", [A]), *acc.gate_failures(api, download, 7))
                self.assertEqual(row["missed"], [B])

    def test_a_shard_log_cut_short_keeps_the_other_shards_misses(self):
        good = _zip("e2e-last-failed.json", {"test_ids": [B]})

        class Artifacts(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                body = good[:10] if "/artifacts/1/" in self.path else good
                self.send_response(200)
                self.send_header("Content-Length", str(len(good)))
                self.end_headers()
                self.wfile.write(body)
                self.close_connection = True

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Artifacts)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        api_url = f"http://127.0.0.1:{server.server_address[1]}"
        api = _Api({
            r"GET actions/runs/7/artifacts.*": {"artifacts": [
                _artifact(1, "e2e-shard-2-of-8-log"), _artifact(2, "e2e-shard-3-of-8-log")]},
            r"GET actions/runs/7/jobs.*": {"jobs": [_job("E2E (2/8)", "failure"), _job("E2E (3/8)", "failure")]},
        })
        failures = acc.gate_failures(api, lambda artifact_id: acc._download("tok", api_url, "o/r", artifact_id), 7)
        self.assertEqual(failures, ({B}, False))
        self.assertEqual(acc.compare(_run(), _shadow("subset", [A]), *failures)["missed"], [B])

class CollectTests(unittest.TestCase):
    def test_joins_each_gate_run_with_the_shadow_run_on_its_head(self):
        api = _Api({
            r"GET actions/workflows/e2e-selection-shadow\.yml/runs\?.*created=%3E%3D2026-11-14T03:00:00Z&.*": {
                "workflow_runs": [{"id": 50, "head_sha": "a" * 40}, {"id": 40, "head_sha": "a" * 40}]},
            r"GET actions/workflows/e2e-gate\.yml/runs\?event=pull_request.*": {"workflow_runs": [
                _run("success"), {**_run("cancelled"), "id": 8}, {**_run("success"), "id": 9, "head_sha": "b" * 40}]},
            r"GET actions/runs/50/artifacts.*": {"artifacts": [{"id": 5, "name": "e2e-selection-shadow"}]},
        })
        rows = acc.collect(api, {5: _zip("e2e-selection-shadow.json", _raw("subset", [A]))}.__getitem__,
                           7, dt.datetime(2026, 11, 21, 3, 0, tzinfo=dt.timezone.utc))
        self.assertEqual([(r["run_id"], r["status"]) for r in rows], [(7, "ok"), (9, "no shadow report")])
        # The newest shadow run on a head is the one read; the older one is never fetched.
        self.assertNotIn(("GET", "actions/runs/40/artifacts?per_page=100", None), api.calls)

    def test_an_unreadable_report_is_one_row_not_a_failed_job(self):
        api = _Api({
            r"GET actions/workflows/e2e-selection-shadow\.yml/runs.*": {"workflow_runs": [{"id": 50, "head_sha": "a" * 40}]},
            r"GET actions/workflows/e2e-gate\.yml/runs.*": {"workflow_runs": [_run("failure")]},
            r"GET actions/runs/50/artifacts.*": {"artifacts": [{"id": 5, "name": "e2e-selection-shadow"}]},
            r"GET actions/runs/[0-9]+/jobs.*": {"jobs": [_job("E2E (1/8)", "failure")]},
        })
        rows = acc.collect(api, {5: _zip("e2e-selection-shadow.json", {"plan": {"mode": "<b>"}})}.__getitem__,
                           7, dt.datetime(2026, 11, 21, tzinfo=dt.timezone.utc))
        self.assertEqual(rows[0]["status"], "unreadable shadow report (ValueError)")
        # No selection to compare with: the gate's failure logs are not fetched.
        self.assertFalse(any("actions/runs/7/artifacts" in path for _m, path, _b in api.calls))

    def test_a_refused_download_is_one_row_and_the_summary_counts_it(self):
        api = _Api({
            r"GET actions/workflows/e2e-selection-shadow\.yml/runs.*": {"workflow_runs": [
                {"id": 50, "head_sha": "a" * 40}, {"id": 51, "head_sha": "b" * 40}]},
            r"GET actions/workflows/e2e-gate\.yml/runs.*": {"workflow_runs": [
                _run("failure"), {**_run("failure"), "id": 8, "head_sha": "b" * 40}]},
            r"GET actions/runs/50/artifacts.*": {"artifacts": [{"id": 5, "name": "e2e-selection-shadow"}]},
            r"GET actions/runs/51/artifacts.*": {"artifacts": [{"id": 6, "name": "e2e-selection-shadow"}]},
            r"GET actions/runs/8/artifacts.*": {"artifacts": [_artifact(2, "e2e-shard-2-of-8-log")]},
            r"GET actions/runs/8/jobs.*": {"jobs": [_job("E2E (2/8)", "failure")]},
            r"GET actions/runs/[0-9]+/jobs.*": {"jobs": [_job("E2E (1/8)", "failure")]},
        })
        refused = urllib.error.HTTPError("https://storage", 503, "Egress is over the account limit.",
                                         email.message.Message(), None)

        def download(artifact_id: int) -> bytes:
            if artifact_id == 6:
                return _zip("e2e-selection-shadow.json", _raw("subset", [A]))
            raise refused

        rows = acc.collect(api, download, 7, dt.datetime(2026, 11, 21, tzinfo=dt.timezone.utc))
        self.assertEqual([(r["run_id"], r["status"]) for r in rows],
                         [(7, "shadow report not downloaded (HTTP 503)"), (8, "failed, test IDs incomplete")])
        self.assertIn("did not let this run download: 1", acc.summary_comment(rows, 7, "u"))

    def test_a_malformed_failure_log_is_one_incomplete_row(self):
        api = _Api({
            r"GET actions/workflows/e2e-selection-shadow\.yml/runs.*": {"workflow_runs": [
                {"id": 50, "head_sha": "a" * 40}, {"id": 51, "head_sha": "b" * 40}]},
            r"GET actions/workflows/e2e-gate\.yml/runs.*": {"workflow_runs": [
                _run("failure"), {**_run("failure"), "id": 8, "head_sha": "b" * 40}]},
            r"GET actions/runs/5[01]/artifacts.*": {"artifacts": [{"id": 5, "name": "e2e-selection-shadow"}]},
            r"GET actions/runs/7/artifacts.*": {"artifacts": [_artifact(1, "e2e-shard-2-of-8-log")]},
            r"GET actions/runs/8/artifacts.*": {"artifacts": [_artifact(2, "e2e-shard-2-of-8-log")]},
            r"GET actions/runs/[78]/jobs.*": {"jobs": [_job("E2E (2/8)", "failure")]},
        })
        blobs = {5: _zip("e2e-selection-shadow.json", _raw("subset", [A])),
                 1: _zip("e2e-last-failed.json", {"test_ids": None}),
                 2: _zip("e2e-last-failed.json", {"test_ids": [A]})}
        rows = acc.collect(api, blobs.__getitem__, 7, dt.datetime(2026, 11, 21, tzinfo=dt.timezone.utc))
        self.assertEqual([(r["run_id"], r["status"]) for r in rows],
                         [(7, "failed, test IDs incomplete"), (8, "ok")])


    def test_a_run_held_back_by_review_aware_ci_is_not_compared(self):
        held = [_deferred("Review-aware CI"), _job("E2E (1/8)", "skipped"), _deferred("Full E2E gate")]
        api = _Api({
            r"GET actions/workflows/e2e-selection-shadow\.yml/runs.*": {"workflow_runs": [
                {"id": 50, "head_sha": "a" * 40}, {"id": 51, "head_sha": "b" * 40}]},
            r"GET actions/workflows/e2e-gate\.yml/runs.*": {"workflow_runs": [
                _run("failure"), {**_run("failure"), "id": 8, "head_sha": "b" * 40}]},
            r"GET actions/runs/5[01]/artifacts.*": {"artifacts": [{"id": 5, "name": "e2e-selection-shadow"}]},
            r"GET actions/runs/7/jobs.*": {"jobs": held},
            r"GET actions/runs/8/artifacts.*": {"artifacts": []},
            r"GET actions/runs/8/jobs.*": {"jobs": [_job("Review-aware CI", "failure"),
                                                     _job("E2E (1/8)", "failure"), _job("Full E2E gate", "failure")]},
        })
        rows = acc.collect(api, {5: _zip("e2e-selection-shadow.json", _raw("full"))}.__getitem__,
                           7, dt.datetime(2026, 11, 21, tzinfo=dt.timezone.utc))
        self.assertEqual([(r["run_id"], r["status"]) for r in rows],
                         [(7, "held back, no tests ran"), (8, "failed, test IDs incomplete")])
        summary = acc.summary_comment(rows, 7, "u")
        self.assertIn("held back (no tests ran, not compared): 1", summary)
        self.assertIn("whose failed tests are not all known: 1", summary)
        self.assertIn("with a coverage-map selection: 1 ", summary)


    def test_a_hold_counts_without_a_map_selection(self):
        held = [_job("Review-aware CI", "success"), _deferred("Wait for Test Gate"), _job("E2E (1/8)", "skipped"),
                _deferred("Full E2E gate")]
        no_map = _zip("e2e-selection-shadow.json", {**_raw("full"), "shadow": None})

        def refused(artifact_id: int) -> bytes:
            raise OSError("down")

        for download, shadow_runs, refusals in (
            ({5: no_map}.__getitem__, [{"id": 50, "head_sha": "a" * 40}], 0),
            (refused, [{"id": 50, "head_sha": "a" * 40}], 1),
            (refused, [], 0),
        ):
            with self.subTest(shadow_runs=shadow_runs, refusals=refusals):
                api = _Api({
                    r"GET actions/workflows/e2e-selection-shadow\.yml/runs.*": {"workflow_runs": shadow_runs},
                    r"GET actions/workflows/e2e-gate\.yml/runs.*": {"workflow_runs": [_run("failure")]},
                    r"GET actions/runs/50/artifacts.*": {"artifacts": [{"id": 5, "name": "e2e-selection-shadow"}]},
                    r"GET actions/runs/7/jobs.*": {"jobs": held},
                })
                rows = acc.collect(api, download, 7, dt.datetime(2026, 11, 21, tzinfo=dt.timezone.utc))
                summary = acc.summary_comment(rows, 7, "u")
                self.assertIn("held back (no tests ran, not compared): 1", summary)
                self.assertEqual(f"did not let this run download: {refusals}" in summary, bool(refusals))


class ReportTests(unittest.TestCase):
    def _api(self, comments):
        posted: list[str] = []
        edited: list[str] = []
        api = _Api({
            r"GET issues\?state=open&labels=e2e-selection-report.*": [
                {"number": 3, "title": acc.TITLE}],
            r"GET issues/3/comments.*": comments,
            r"POST issues/3/comments": lambda body: posted.append(body["body"]),
            r"PATCH issues/comments/91": lambda body: edited.append(body["body"]),
        })
        return api, posted, edited

    def test_each_miss_is_posted_once_and_the_summary_is_edited(self):
        miss = acc.compare(_run(), _shadow("subset", [A]), {A, B}, True)
        old_miss = {**miss, "run_id": 6}
        ours = {"login": "github-actions[bot]"}
        api, posted, edited = self._api([
            {"id": 91, "user": ours, "body": "<!-- e2e-selection-accuracy:summary -->\nold"},
            {"id": 92, "user": ours, "body": acc.miss_comment(old_miss, [B])},
            # Someone else's marker is not state.
            {"id": 93, "user": {"login": "someone"}, "body": "<!-- e2e-selection-miss:7 -->"},
        ])
        self.assertEqual(acc.report(api, [miss, old_miss], 7, "https://run/1"), "#3: 2 gate runs, 1 new misses")
        self.assertEqual(len(posted), 1)
        self.assertIn("<!-- e2e-selection-miss:7 -->", posted[0])
        self.assertIn(f"`{B}`", posted[0])
        self.assertEqual(len(edited), 1)
        self.assertIn("would not have run: **2**", edited[0])

    def test_a_closed_report_is_reopened_with_its_history(self):
        reopened: list[Any] = []
        miss = acc.compare(_run(), _shadow("subset", [A]), {A, B}, True)
        api = _Api({
            r"GET issues\?state=open&labels=e2e-selection-report.*": [],
            r"GET issues\?state=closed&labels=e2e-selection-report.*": [{"number": 3, "title": acc.TITLE}],
            r"PATCH issues/3": lambda body: reopened.append(body),
            r"GET issues/3/comments.*": [{"id": 92, "user": {"login": "github-actions[bot]"},
                                           "body": acc.miss_comment(miss, [B])}],
            r"POST issues/3/comments": None,
        })
        self.assertEqual(acc.report(api, [miss], 7, "u"), "#3: 1 gate runs, 0 new misses")
        self.assertEqual(reopened, [{"state": "open"}])
        self.assertFalse(any(m == "POST" and p == "issues" for m, p, _b in api.calls))

    def test_a_miss_found_after_a_refused_download_is_posted_once(self):
        C = "tests.e2e.test_c.C.test_three"
        partial = acc.compare(_run(), _shadow("subset", [A]), {B}, False)
        recovered = acc.compare(_run(), _shadow("subset", [A]), {B, C}, True)
        ours = {"login": "github-actions[bot]"}
        summary = {"id": 91, "user": ours, "body": "<!-- e2e-selection-accuracy:summary -->\nold"}
        first = {"id": 92, "user": ours, "body": acc.miss_comment(partial, [B])}
        api, posted, _edited = self._api([summary, first])
        self.assertEqual(acc.report(api, [recovered], 7, "u"), "#3: 1 gate runs, 1 new misses")
        self.assertEqual(len(posted), 1)
        self.assertIn(f"`{C}`", posted[0])
        self.assertNotIn(f"`{B}`", posted[0])
        # The next day nothing new: no comment, so no notification.
        second = {"id": 94, "user": ours, "body": posted[0]}
        api, posted, _edited = self._api([summary, first, second])
        self.assertEqual(acc.report(api, [recovered], 7, "u"), "#3: 1 gate runs, 0 new misses")
        self.assertEqual(posted, [])
        # A later incomplete read posts nothing and leaves the earlier comments as they are.
        api, posted, _edited = self._api([summary, first, second])
        acc.report(api, [partial], 7, "u")
        self.assertEqual(posted, [])
        self.assertFalse(any(m == "PATCH" and p != "issues/comments/91" for m, p, _b in api.calls))

    def test_a_first_run_posts_the_summary(self):
        api, posted, edited = self._api([])
        acc.report(api, [], 7, "https://run/1")
        self.assertEqual(len(posted), 1)
        self.assertTrue(posted[0].startswith("<!-- e2e-selection-accuracy:summary -->"))
        self.assertEqual(edited, [])


class SummaryTests(unittest.TestCase):
    def test_counts_and_lists_only_compared_runs(self):
        rows = [acc.compare(_run("success"), _shadow("subset", [A, B], plan_mode="full"), set(), True),
                acc.compare({**_run("success"), "id": 9}, None, set(), True)]
        text = acc.summary_comment(rows, 7, "https://run/1")
        self.assertIn("Gate runs on pull requests: 2; compared with a coverage-map selection: 1", text)
        self.assertIn("Tests selected (planned, not timed): the gate 861; the map 2", text)
        self.assertIn("| #12 | [success](https://run/7) | 861 | subset | 2 | ok |", text)
        self.assertNotIn("https://run/9", text)


class WiringTests(unittest.TestCase):
    def test_only_the_non_pull_request_job_holds_an_issue_token(self):
        text = (ROOT / ".github/workflows/e2e-selection-accuracy.yml").read_text(encoding="utf-8")
        jobs = dict(re.findall(r"^  ([a-z-]+):\n(.*?)(?=^  [a-z-]+:\n|\Z)", text.split("\njobs:\n", 1)[1],
                               re.MULTILINE | re.DOTALL))
        self.assertEqual(sorted(jobs), ["preview", "report"])
        self.assertIn("issues: write", jobs["report"])
        self.assertNotIn("pull_request", jobs["report"].split("runs-on:", 1)[0])
        self.assertNotIn("issues:", jobs["preview"])
        self.assertIn("--dry-run", jobs["preview"])
        self.assertIn("E2E selection accuracy (advisory)",
                      (ROOT / ".github/workflows/scheduled-report.yml").read_text(encoding="utf-8"))
        self.assertNotIn("e2e_selection", (ROOT / ".github/workflows/e2e-gate.yml").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
