"""CI timing in the weekly CI report (scripts/ci/ci_timing.py, timing_record.py, timed_unittest.py)."""

from __future__ import annotations

import io
import argparse
import json
import re
import subprocess
import sys
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest import mock

from scripts.ci import ci_timing, perf_signal, review_gate, timing_record, timed_unittest
from scripts.ci import scheduled_report as report
from tests.test_scheduled_report import BOT, FakeCI

ROOT = Path(__file__).resolve().parents[1]
REPO = "o/r"
NOW = datetime(2026, 12, 14, 6, 0, tzinfo=UTC)


def _stamp(at: datetime) -> str:
    return at.strftime("%Y-%m-%dT%H:%M:%SZ")


def _job(job_id: int, name: str, start: datetime, steps: list[tuple[str, float]], *, queue: float = 5,
         conclusion: str = "success", attempt: int = 1, failed_step: str | None = None) -> dict[str, Any]:
    rows, at = [], start
    for number, (step, seconds) in enumerate(steps, 1):
        rows.append({"number": number, "name": step, "started_at": _stamp(at),
                     "completed_at": _stamp(at + timedelta(seconds=seconds)),
                     "conclusion": "failure" if step == failed_step else "success"})
        at += timedelta(seconds=seconds)
    return {"id": job_id, "name": name, "created_at": _stamp(start - timedelta(seconds=queue)),
            "started_at": _stamp(start), "completed_at": _stamp(at), "conclusion": conclusion,
            "run_attempt": attempt, "steps": rows}


def _e2e_jobs(run_id: int, start: datetime, *, work: float, setup: float = 10, install: float = 30,
              shards: tuple[float, ...] = (1.0, 1.0), defaults: bool = True, workers: int = 1) -> list[dict[str, Any]]:
    jobs = [_job(run_id * 10, "E2E plan", start, [("Set up job", 2), ("Decide E2E gate mode", 3)])]
    marker = [_options_step("e2e-gate.yml", workers)] if defaults else []
    for index, weight in enumerate(shards, 1):
        jobs.append(_job(run_id * 10 + index, f"E2E ({index}/{len(shards)})", start + timedelta(seconds=10), [
            ("Set up job", setup), ("Install runtime and E2E dependencies", install),
            ("Run E2E selection shard", work * weight), *[(step, 0) for step in marker],
            ("Post Checkout repository", 2), ("Complete job", 1)]))
    return jobs


def _options_step(workflow: str, workers: int) -> str:
    return f"{ci_timing.DEFAULT_OPTIONS_STEPS[workflow][1]}{workers} workers per shard)"


def _master(run_id: int, hours: float, now: datetime = NOW) -> dict[str, Any]:
    created = now - timedelta(hours=hours)
    return {"id": run_id, "status": "completed", "conclusion": "success", "head_branch": "master",
            "head_sha": f"{run_id:040x}", "created_at": _stamp(created), "run_started_at": _stamp(created),
            "run_attempt": 1, "event": "workflow_dispatch", "head_repository": {"full_name": REPO},
            "pull_requests": []}


def _record(suite: str, tests: int, seconds: float, workers: int = 1) -> dict[str, Any]:
    message = json.dumps(timing_record.record(suite, tests=tests, seconds=seconds, workers=workers,
                                              modules={"tests.e2e.test_slow": seconds / 2},
                                              cases={"tests.e2e.test_slow.Case.test_one": seconds / 4}))
    return {"title": timing_record.TITLE, "message": message, "annotation_level": "notice"}


class WeekCI(FakeCI):
    """Three master E2E runs a week, each with two shard jobs that wrote a timing record."""

    def week(self, now: datetime, *, work: float, setup: float = 10, install: float = 30,
             records: bool = True, first_id: int = 100, count: int = 3) -> None:
        self.runs = {workflow: [] for workflow in report.CI_WORKFLOWS}
        self.run_jobs, self.annotations = {}, {}
        for offset, run_id in enumerate(range(first_id, first_id + count)):
            start = now - timedelta(hours=10 + offset * 12)
            self.runs["e2e-gate.yml"].append(_master(run_id, 10 + offset * 12, now))
            self.run_jobs[run_id] = _e2e_jobs(run_id, start, work=work, setup=setup, install=install)
            for job in self.run_jobs[run_id]:
                if job["name"].startswith("E2E ("):
                    self.annotations[job["id"]] = [_record("e2e", 400, work)] if records else []

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        if re.fullmatch(r"check-runs/\d+/annotations", path.split("?", 1)[0]):
            self.calls.append((method, "annotations"))
        return super().request(method, path, body)


def _reference(path: Path, work: float = 300.0) -> None:
    timings = []
    for run_id, offset in ((1, 0.0), (2, 6.0), (3, -6.0), (4, 3.0), (5, -3.0)):
        start = NOW - timedelta(days=30)
        run = _master(run_id, 24 * 30)
        jobs = _e2e_jobs(run_id, start, work=work + offset)
        timed = ci_timing.run_timing("e2e-gate.yml", run, jobs, kind="full", master=True)
        timings.append(ci_timing.with_records(timed, timing_record.parse([_record("e2e", 400, work + offset)] * 2)))
    path.write_text(json.dumps(ci_timing.build_reference(timings, since="2026-11-01", until="2026-11-08")))


class PhaseTests(unittest.TestCase):
    def test_steps_fall_into_phases_and_runner_boot_is_setup(self):
        start = NOW
        job = _job(1, "E2E (1/2)", start, [("Set up job", 4), ("Checkout repository", 2),
                                            ("Install runtime and E2E dependencies", 30),
                                            ("Run E2E selection shard", 300), ("Upload shard failure log", 1),
                                            ("Post Checkout repository", 1), ("Complete job", 1)], queue=12)
        job["completed_at"] = _stamp(start + timedelta(seconds=345))
        phases = ci_timing.job_phases(job)
        self.assertEqual(phases, {"queue": 12, "setup": 12, "install": 30, "work": 300, "teardown": 3})

    def test_a_rerun_does_not_count_the_jobs_it_kept(self):
        first = _job(1, "E2E (1/2)", NOW, [("Run E2E selection shard", 60)])
        failed = _job(2, "E2E (2/2)", NOW, [("Run E2E selection shard", 60)], conclusion="failure")
        kept = dict(first, id=3, run_attempt=2)
        retried = _job(4, "E2E (2/2)", NOW + timedelta(minutes=5), [("Run E2E selection shard", 90)], attempt=2)
        jobs = [first, failed, kept, retried]
        self.assertEqual([job["id"] for job in ci_timing.attempt_jobs(jobs, 2)], [4])
        run = dict(_master(9, 1), run_attempt=2)
        timed = ci_timing.run_timing("e2e-gate.yml", run, jobs, kind="full", master=True)
        self.assertEqual((timed.runner, timed.rerun, timed.attempts), (210, 90, 2))

    def test_shard_spread_names_the_slowest_shard(self):
        jobs = _e2e_jobs(1, NOW, work=100, shards=(1.0, 1.5, 1.0))
        spread = ci_timing.shard_spread(jobs)["E2E"]
        self.assertEqual((spread["shards"], spread["slowest"]), (3, "2/3"))
        self.assertAlmostEqual(spread["ratio"], 193 / 143)


class KindTests(unittest.TestCase):
    def _kind(self, jobs, *, conclusion="success", scope="full", workflow="e2e-gate.yml", status="completed"):
        run = dict(_master(1, 1), conclusion=conclusion, status=status)
        return ci_timing.execution_kind(workflow, run, jobs, scope)

    def test_each_kind(self):
        full = _e2e_jobs(1, NOW, work=10)
        self.assertEqual(self._kind(full), "full")
        self.assertEqual(self._kind(full, status="in_progress"), "incomplete")
        self.assertEqual(self._kind(full, conclusion="cancelled"), "cancelled")
        self.assertEqual(self._kind(full, conclusion="failure"), "failed")
        self.assertEqual(self._kind(full, scope="smoke"), "smoke")
        smoke = [_job(9, "Packaged E2E plan", NOW, [("Decide the packaged test set", 1)]),
                 _job(8, "Packaged classic smoke", NOW, [("Run", 60)]),
                 dict(_job(7, "Packaged classic bundles (1/8)", NOW, []), conclusion="skipped")]
        self.assertEqual(self._kind(smoke, scope="pull-request", workflow="e2e-classic-distribution-gate.yml"),
                         "smoke")
        self.assertEqual(self._kind(full, scope="nightly-unit", workflow="test-gate.yml"), "nightly-unit")
        affected = full + [_job(9, "E2E plan", NOW, [(review_gate.AFFECTED_STEP, 1)])]
        self.assertEqual(self._kind(affected), "affected")
        docs = [_job(9, "Deployment scope", NOW, [(review_gate.SCOPE_STEP, 1)])]
        self.assertEqual(self._kind(docs, workflow="deployment-validation.yml"), "docs-only")
        deferred = [_job(9, "E2E (1/2)", NOW, [(review_gate.DEFER_STEP, 1)], conclusion="failure",
                         failed_step=review_gate.DEFER_STEP)]
        self.assertEqual(self._kind(deferred, conclusion="failure"), "deferred")
        skipped = [dict(_job(9, "E2E (1/2)", NOW, []), conclusion="skipped"),
                   _job(8, "E2E plan", NOW, [("Decide E2E gate mode", 1)])]
        self.assertEqual(self._kind(skipped), "skipped")


class TimingRecordTests(unittest.TestCase):
    ENV = {"GITHUB_ACTIONS": "true", "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/master"}

    def test_a_record_round_trips_through_an_annotation(self):
        out = io.StringIO()
        timing_record.emit("pg", tests=12, seconds=3.456, modules={"tests.pg.test_a": 2.0},
                           cases={"tests.pg.test_a.C.test_%\n": 1.5}, shard="2/4", stream=out, environ=self.ENV)
        line = out.getvalue()
        self.assertTrue(line.startswith("::notice title=PRKS timing record::"))
        self.assertEqual(line.count("\n"), 1)
        message = line.split("::", 2)[2].rstrip("\n").replace("%0A", "\n").replace("%0D", "\r").replace("%25", "%")
        (parsed,) = timing_record.parse([{"title": timing_record.TITLE, "message": message}])
        self.assertEqual((parsed["suite"], parsed["tests"], parsed["seconds"], parsed["shard"]), ("pg", 12, 3.46, "2/4"))
        self.assertEqual(parsed["cases"], [("tests.pg.test_a.C.test_%\n", 1.5)])

    def test_pull_requests_branches_and_local_runs_write_nothing(self):
        for environ in ({}, {"GITHUB_ACTIONS": "true", "GITHUB_EVENT_NAME": "pull_request"},
                        {"GITHUB_ACTIONS": "true", "GITHUB_EVENT_NAME": "workflow_dispatch",
                         "GITHUB_REF": "refs/heads/feature"}):
            out = io.StringIO()
            timing_record.emit("unit", tests=1, seconds=1, stream=out, environ=environ)
            self.assertEqual(out.getvalue(), "")

    def test_malformed_or_foreign_annotations_are_left_out(self):
        good = {"title": timing_record.TITLE, "message": json.dumps(timing_record.record("e2e", tests=1, seconds=1))}
        rows = [{"title": "Master CI workflow", "message": "x"}, {"title": timing_record.TITLE, "message": "{"},
                {"title": timing_record.TITLE, "message": json.dumps({"schema": "other"})},
                {"title": timing_record.TITLE, "message": json.dumps({**json.loads(good["message"]), "tests": -1})},
                good]
        self.assertEqual(len(timing_record.parse(rows)), 1)

    def test_non_finite_numbers_are_left_out(self):
        for tests, seconds in (("1e309", 1), (1, "Infinity"), (1, "NaN")):
            message = '{"schema":"%s","suite":"e2e","tests":%s,"seconds":%s}' % (timing_record.SCHEMA, tests, seconds)
            with self.subTest(tests=tests, seconds=seconds):
                self.assertEqual(timing_record.parse([{"title": timing_record.TITLE, "message": message}]), [])

    def test_a_record_names_non_default_options(self):
        out = io.StringIO()
        timing_record.emit("e2e", tests=1, seconds=1, config=("profile",), stream=out, environ=self.ENV)
        message = out.getvalue().split("::", 2)[2].strip()
        (parsed,) = timing_record.parse([{"title": timing_record.TITLE, "message": message}])
        self.assertEqual(parsed["config"], ["profile"])

    def test_a_record_names_its_test_processes_and_they_name_the_suite(self):
        records = []
        for workers in (1, 3, 65):
            out = io.StringIO()
            timing_record.emit("e2e", tests=10, seconds=20, workers=workers, stream=out, environ=self.ENV)
            message = out.getvalue().split("::", 2)[2].strip()
            records += timing_record.parse([{"title": timing_record.TITLE, "message": message}])
        self.assertEqual([record["workers"] for record in records], [1, 3])
        self.assertEqual(sorted(ci_timing.suite_totals(records)), ["e2e", "e2e-w3"])

    def test_the_runners_write_their_worker_counts(self):
        self.assertIn("workers=jobs", (ROOT / "tests" / "e2e" / "run.py").read_text())
        self.assertIn("workers=count", (ROOT / "scripts" / "ci" / "unit_workers.py").read_text())

    def test_modules_come_from_test_ids(self):
        self.assertEqual(timing_record.by_module({"tests.e2e.test_a.C.test_x": 1, "tests.e2e.test_a.C.test_y": 2,
                                                  "tests.e2e.test_b.C.test_z": 4}),
                         {"tests.e2e.test_a": 3, "tests.e2e.test_b": 4})

    def test_the_unittest_wrapper_keeps_unittest_exit_codes(self):
        self.assertEqual(timed_unittest.case_seconds([("test_x (tests.pg.test_a.C.test_x)", 1.0)]),
                         {"tests.pg.test_a.C.test_x": 1.0})
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "test_pass.py").write_text("import unittest\nclass T(unittest.TestCase):\n"
                                                 "    def test_ok(self): pass\n")
            Path(tmp, "test_fail.py").write_text("import unittest\nclass T(unittest.TestCase):\n"
                                                 "    def test_bad(self): self.fail()\n")
            run = lambda *args: subprocess.run(  # noqa: E731
                [sys.executable, "-m", "scripts.ci.timed_unittest", *args], cwd=ROOT, capture_output=True,
                text=True, env={"PYTHONPATH": f"{ROOT}:{tmp}", "GITHUB_ACTIONS": "true",
                                "GITHUB_EVENT_NAME": "schedule", "GITHUB_REF": "refs/heads/master", "PATH": "/usr/bin:/bin"}).returncode
            self.assertEqual(run("test_pass"), 0)
            self.assertEqual(run("test_fail"), 1)
            self.assertEqual(run("discover", "-s", tmp, "-p", "nothing_*.py"), 5)
            out = subprocess.run([sys.executable, "-m", "scripts.ci.timed_unittest", "-v", "test_pass"], cwd=ROOT,
                                 capture_output=True, text=True,
                                 env={"PYTHONPATH": f"{ROOT}:{tmp}", "GITHUB_ACTIONS": "true",
                                      "GITHUB_EVENT_NAME": "schedule", "GITHUB_REF": "refs/heads/master", "PATH": "/usr/bin:/bin"})
            self.assertIn("test_ok (test_pass.T.test_ok) ... ok", out.stderr)
            self.assertIn('"suite":"pg"', out.stdout)
            self.assertIn('"tests":1', out.stdout)

    def test_the_postgresql_wrapper_runs_tests_through_the_timed_runner(self):
        script = (ROOT / "scripts" / "test-postgres").read_text()
        self.assertNotIn("-m unittest", script)
        self.assertEqual(script.count("-m scripts.ci.timed_unittest"), 2)
        self.assertIn('-m scripts.ci.pg_workers "${modules[@]}"', script)


def _timed(run_id: int, *, attempt: int = 1, shards: tuple[float, ...] = (1.0, 1.0), config: tuple[str, ...] = (),
           records: bool = True, setup: float = 10, work: float = 300, tests: int = 400,
           defaults: bool = True, workers: int = 1) -> ci_timing.RunTiming:
    run = dict(_master(run_id, 24), run_attempt=attempt)
    jobs = [dict(job, run_attempt=attempt)
            for job in _e2e_jobs(run_id, NOW, work=work, shards=shards, setup=setup, defaults=defaults,
                                 workers=workers)]
    timed = ci_timing.run_timing("e2e-gate.yml", run, jobs, kind="full", master=True)
    message = json.dumps(timing_record.record("e2e", tests=tests, seconds=work, config=config, workers=workers))
    if not records:
        return timed
    return ci_timing.with_records(timed, timing_record.parse([{"title": timing_record.TITLE, "message": message}] * len(shards)))


TWO = {"e2e-gate.yml": (("E2E", 2),)}


class ComparableTests(unittest.TestCase):
    def test_only_first_attempts_with_the_reference_shards_and_default_options_compare(self):
        usual = [_timed(1), _timed(2), _timed(3)]
        rerun = _timed(4, attempt=2)
        wider = _timed(5, shards=(1.0, 1.0, 1.0))
        profiled = _timed(6, config=("profile",))
        chosen = ci_timing.comparable([*usual, rerun, wider, profiled], TWO)
        self.assertEqual([timed.run_id for timed in chosen], [1, 2, 3])
        self.assertEqual(ci_timing.comparable(usual, {}), [])

    def test_a_run_without_evidence_of_default_options_is_left_out(self):
        # Outside the annotation window, or with unread records: the steps still tell.
        unread = _timed(7, defaults=False, records=False)
        self.assertFalse(unread.defaults)
        self.assertEqual(ci_timing.comparable([_timed(1), unread], TWO), [_timed(1)])
        self.assertTrue(ci_timing.run_timing("test-gate.yml", _master(8, 24), [], kind="full", master=True).defaults)
        measure, upload = ci_timing.COVERAGE_STEPS
        for outcome, expected in (("success", True), ("skipped", False)):
            unit = _job(80, "Unit / API / contract tests", NOW, [(measure, 5), ("Run", 60), (upload, 1)])
            unit["steps"][-1]["conclusion"] = outcome
            timed = ci_timing.run_timing("test-gate.yml", _master(8, 24), [unit], kind="full", master=True)
            self.assertEqual(timed.defaults, expected)
        marker = _options_step(report.CLASSIC, 3)
        full = [_job(90 + n, f"{ci_timing.PACKAGED_FULL} ({n}/2)", NOW, [("Run", 60), (marker, 0)]) for n in (1, 2)]
        # Another local_jobs value skips the export step: the shard width alone cannot tell.
        other_workers = [_job(90 + n, f"{ci_timing.PACKAGED_FULL} ({n}/2)", NOW, [("Run", 60)]) for n in (1, 2)]
        smoke = _job(99, ci_timing.PACKAGED_SMOKE, NOW, [("Run", 60)])
        packaged = [ci_timing.run_timing(report.CLASSIC, _master(9, 24), jobs, kind="full", master=True)
                    for jobs in (full, other_workers, [*full, smoke])]
        self.assertEqual([timed.defaults for timed in packaged], [True, False, False])

    def test_a_majority_of_other_widths_does_not_replace_the_reference_widths(self):
        runs = [_timed(1), _timed(2), *[_timed(n, shards=(1.0, 1.0, 1.0)) for n in (3, 4, 5)]]
        self.assertEqual([timed.run_id for timed in ci_timing.comparable(runs, TWO)], [1, 2])
        self.assertEqual(ci_timing.usual_widths(runs), {"e2e-gate.yml": (("E2E", 3),)})
        self.assertEqual(ci_timing.usual_widths(runs[:4]), {})
        built = ci_timing.build_reference(runs, since="a", until="b")
        self.assertEqual(built["shards"], {"e2e-gate.yml": [["E2E", 3]]})
        self.assertEqual(ci_timing.reference_widths(built), {"e2e-gate.yml": (("E2E", 3),)})

    def test_a_same_width_run_with_another_worker_count_does_not_compare(self):
        one = {"e2e-gate.yml": (("E2E", 1),)}
        runs = [_timed(1), _timed(2, workers=3), _timed(3, records=False)]
        self.assertEqual([timed.workers for timed in runs], [(("E2E", 1),), (("E2E", 3),), (("E2E", 1),)])
        # The default-options step proves an unread run's workers; it gives no suite sample.
        self.assertEqual([timed.run_id for timed in ci_timing.comparable(runs, TWO, one)], [1, 3])
        self.assertNotIn("e2e-gate.yml:suite:e2e:ms_per_test", ci_timing.run_metrics(runs[2]))
        self.assertEqual(ci_timing.comparable(runs, TWO, {}), [])
        built = ci_timing.build_reference([_timed(n, workers=3) for n in (4, 5)] + [_timed(6), _timed(7, workers=3, records=False)],
                                          since="a", until="b")
        self.assertEqual(ci_timing.reference_workers(built), {"e2e-gate.yml": (("E2E", 3),)})
        self.assertEqual(built["runs"], {"e2e-gate.yml": [4, 5, 7]})

    def test_a_tie_across_a_worker_policy_change_builds_no_reference(self):
        runs = [*[_timed(n) for n in (1, 2, 3)], *[_timed(n, workers=3) for n in (4, 5, 6)]]
        self.assertEqual(ci_timing.usual_configurations(runs), {})
        built = ci_timing.build_reference(runs, since="a", until="b")
        self.assertEqual((built["runs"], built["shards"], built["workers"], built["metrics"]), ({}, {}, {}, {}))

    def test_a_test_workflow_proves_its_workers_only_with_records(self):
        def pg(run_id: int, workers: int | None) -> ci_timing.RunTiming:
            jobs = [_job(run_id * 10 + n, f"PostgreSQL helpers ({n}/2)", NOW, [("Run", 60)]) for n in (1, 2)]
            timed = ci_timing.run_timing("test-gate.yml", _master(run_id, 24), jobs, kind="full", master=True)
            if workers is None:
                return timed
            message = json.dumps(timing_record.record("pg", tests=10, seconds=60, workers=workers))
            return ci_timing.with_records(timed, timing_record.parse([{"title": timing_record.TITLE, "message": message}] * 2))

        widths = {"test-gate.yml": (("PostgreSQL helpers", 2),)}
        reference = {"test-gate.yml": (("pg", 1),)}
        runs = [pg(1, 1), pg(2, 4), pg(3, None)]
        self.assertIsNone(runs[2].workers)
        self.assertEqual([timed.run_id for timed in ci_timing.comparable(runs, widths, reference)], [1])
        bare = ci_timing.run_timing("static-analysis.yml", _master(4, 24), [_job(40, "Ruff", NOW, [("Run", 30)])],
                                    kind="full", master=True)
        self.assertEqual(bare.workers, ())

    def test_the_shipped_reference_judges_only_the_workers_it_proved(self):
        meta = ci_timing.load_reference()[1]
        workers = ci_timing.reference_workers(meta)
        self.assertEqual(workers["e2e-gate.yml"], (("E2E", 3),))
        self.assertEqual(workers["test-gate.yml"], (("pg", 4), ("unit", 4)))
        self.assertEqual(workers["deployment-validation.yml"], ())
        width = {"e2e-gate.yml": ci_timing.reference_widths(meta)["e2e-gate.yml"]}
        shards = tuple(1.0 for _ in range(dict(width["e2e-gate.yml"])["E2E"]))
        self.assertEqual(len(ci_timing.comparable([_timed(1, shards=shards, workers=3)], width, workers)), 1)
        self.assertEqual(ci_timing.comparable([_timed(1, shards=shards, workers=1)], width, workers), [])

    def test_a_suite_is_judged_by_the_control_of_its_own_runs(self):
        runs = [_timed(1, setup=100), _timed(2, setup=100), _timed(3, setup=300, records=False),
                _timed(4, setup=300, records=False), _timed(5, setup=300, tests=0)]
        samples = ci_timing.collect(runs)
        self.assertEqual(samples["e2e-gate.yml:suite:e2e:control"], [runs[0].control, runs[1].control])
        self.assertEqual(len(samples["e2e-gate.yml:control"]), 5)
        reference = {metric: stat for metric, values in ci_timing.collect([_timed(n, setup=100) for n in (6, 7, 8)]).items()
                     if (stat := perf_signal.Stat.of(values)) is not None}
        slow = [_timed(n, setup=100, work=450) for n in (1, 2, 9)] + [
            _timed(n, setup=900, records=False) for n in (3, 4, 10, 11)] + [_timed(5, setup=900, tests=0)]
        verdicts = ci_timing.assess_week(ci_timing.collect(slow), reference, {})
        self.assertGreater(verdicts.current["e2e-gate.yml:control"].median, 2 * reference["e2e-gate.yml:control"].median)
        self.assertEqual(verdicts.assessments["e2e-gate.yml:suite:e2e:ms_per_test"].status, perf_signal.REGRESSED)

    def test_a_tail_is_judged_apart_from_the_median(self):
        stat = perf_signal.Stat.of([100] * 9 + [105] * 3)
        assert stat is not None
        reference = {"w:work": stat}
        verdicts = ci_timing.assess_week({"w:work": [70] * 9 + [200] * 3}, reference, {})
        self.assertEqual(verdicts.assessments["w:work"].status, perf_signal.IMPROVED)
        self.assertEqual(verdicts.assessments["w:work:p90"].status, perf_signal.REGRESSED)
        verdicts = ci_timing.assess_week({"w:work": [100] * 3}, reference, {})
        self.assertEqual(verdicts.assessments["w:work:p90"].status, perf_signal.INSUFFICIENT)

    def test_weeks_without_a_published_report_are_gaps_across_a_year_boundary(self):
        state = {"p": "2026-W52", "h": {"m:work": [100.0]}, "c": {}}
        self.assertEqual(ci_timing.read_state(state, "2027-W02").history["m:work"], [100.0, None, None])
        self.assertEqual(ci_timing.read_state(state, "2026-W52").history, {})
        self.assertEqual(ci_timing.read_state(state, "2026-W53").history["m:work"], [100.0])

    def test_a_short_or_noisy_week_leaves_a_gap_in_the_drift_history(self):
        stat = perf_signal.Stat(1, 101.0, 0.0)
        state = ci_timing.next_state({"m:work": [100.0]}, {"m:work": stat},
                                     {}, {"m:work": perf_signal.Assessment(perf_signal.INSUFFICIENT)})
        self.assertEqual(state["h"]["m:work"], [100.0, None])
        history = ci_timing.read_state(state).history
        self.assertEqual(history["m:work"], [100.0, None])


class EscapeTests(unittest.TestCase):
    def test_only_a_failed_full_packaged_run_is_an_escape(self):
        def timed(run_id: int, scope: str) -> ci_timing.RunTiming:
            run = dict(_master(run_id, 24), conclusion="failure")
            return ci_timing.run_timing(report.CLASSIC, run, [], kind="failed", master=True, scope=scope)

        master = [timed(1, "full"), timed(2, "smoke")]
        self.assertEqual(report.smoke_escapes(report.CLASSIC, master, {1: "regression", 2: "regression"}), (1,))


class ReferenceTests(unittest.TestCase):
    def test_only_master_full_runs_make_a_reference(self):
        run = _master(1, 1)
        jobs = _e2e_jobs(1, NOW, work=100)
        full = [ci_timing.run_timing("e2e-gate.yml", dict(run, id=n), jobs, kind="full", master=True) for n in (1, 4, 5)]
        pull = ci_timing.run_timing("e2e-gate.yml", dict(run, id=2), jobs, kind="full", master=False)
        smoke = ci_timing.run_timing("e2e-gate.yml", dict(run, id=3), jobs, kind="affected", master=True)
        built = ci_timing.build_reference([*full, pull, smoke], since="a", until="b")
        self.assertEqual(built["runs"], {"e2e-gate.yml": [1, 4, 5]})
        self.assertEqual(built["metrics"]["e2e-gate.yml:work"]["median"], 200)

    def test_a_workflow_enters_a_reference_only_with_three_runs_of_its_cohort(self):
        def static(run_id: int, hours: float) -> ci_timing.RunTiming:
            return ci_timing.run_timing("static-analysis.yml", _master(run_id, hours),
                                        [_job(run_id * 10, "Ruff", NOW, [("Run", 30)])], kind="full", master=True)

        e2e = [_timed(n) for n in (1, 2, 3)]
        older = [static(n, 48) for n in (4, 5, 6)]
        newer = [static(n, 2) for n in (7, 8)]
        cutoff = _stamp(NOW - timedelta(hours=24))
        built = ci_timing.build_reference([*e2e, *older, *newer], since="a", until="b",
                                          cohorts={"static-analysis.yml": cutoff})
        self.assertEqual(built["runs"], {"e2e-gate.yml": [1, 2, 3]})
        self.assertNotIn("static-analysis.yml", built["workers"])
        self.assertFalse(any(metric.startswith("static-analysis.yml") for metric in built["metrics"]))
        self.assertEqual(built["cohorts"], {"static-analysis.yml": cutoff})
        self.assertEqual(ci_timing._cohort("e2e-gate.yml=2026-12-09T17:36:38+01:00"),
                         ("e2e-gate.yml", "2026-12-09T16:36:38Z"))
        for bad in ("e2e-gate.yml", "e2e-gate.yml=2026-12-09", "e2e-gate.yml=yesterday", "=2026-12-09T16:36:38Z"):
            with self.subTest(bad=bad), self.assertRaises(argparse.ArgumentTypeError):
                ci_timing._cohort(bad)
        mixed = ci_timing.build_reference([*older, *newer], since="a", until="b")
        self.assertEqual(mixed["runs"], {"static-analysis.yml": [4, 5, 6, 7, 8]})

    def test_an_unreadable_reference_is_no_reference(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp, "ref.json")
            self.assertEqual(ci_timing.load_reference(path)[0], {})
            path.write_text("{")
            self.assertEqual(ci_timing.load_reference(path)[1]["note"], "unreadable reference file")
            path.write_text(json.dumps({"schema": ci_timing.REFERENCE_SCHEMA, "metrics": {"a:wall": {"n": 0}}}))
            self.assertEqual(ci_timing.load_reference(path)[0], {})

    def test_the_checked_in_reference_loads(self):
        metrics, meta = ci_timing.load_reference()
        self.assertTrue(metrics)
        self.assertTrue(all(name.split(":", 1)[0] in report.CI_WORKFLOWS for name in metrics))
        self.assertIn("runs", meta)

    def test_counts_controls_and_queue_are_context_not_findings(self):
        self.assertFalse(ci_timing.judged("e2e-gate.yml:suite:e2e:tests"))
        self.assertFalse(ci_timing.judged("e2e-gate.yml:control"))
        self.assertFalse(ci_timing.judged("e2e-gate.yml:queue"))
        self.assertFalse(ci_timing.judged("e2e-gate.yml:install"))
        self.assertTrue(ci_timing.judged("e2e-gate.yml:suite:e2e:ms_per_test"))

    def test_more_tests_at_the_same_cost_per_test_is_not_a_regression(self):
        stat = perf_signal.Stat.of([750, 760, 740])
        assert stat is not None
        reference = {"w:suite:e2e:ms_per_test": stat}
        samples = {"w:suite:e2e:tests": [800, 800, 800], "w:suite:e2e:ms_per_test": [752, 748, 755]}
        verdicts = ci_timing.assess_week(samples, reference, {})
        self.assertEqual(verdicts.assessments["w:suite:e2e:ms_per_test"].status, perf_signal.OK)
        self.assertNotIn("w:suite:e2e:tests", verdicts.assessments)


class ReportFlowTests(unittest.TestCase):
    """The weekly report end to end, on planted weeks of master runs."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.reference = Path(tmp.name, "reference.json")
        _reference(self.reference)
        self.gh = WeekCI()
        # These weeks have no benchmark run; tests/test_perf_bench.py covers the notice for that.
        due = mock.patch.object(report, "unjudged_tiers", return_value={})
        due.start()
        self.addCleanup(due.stop)

    def _report(self, week: int) -> str:
        return report.report_ci(self.gh, f"https://github.com/o/r/actions/runs/{week}", "https://github.com", REPO,
                                now=NOW + timedelta(days=7 * week), reference_path=self.reference)

    def _sticky(self) -> str:
        (issue,) = self.gh.issues.values()
        return next(body for body in self.gh.bodies(issue["number"]) if body.startswith("<!-- ci-report -->"))

    def _notices(self) -> list[str]:
        (issue,) = self.gh.issues.values()
        return [body for body in self.gh.bodies(issue["number"]) if body.startswith("**CI report:")]

    def _week(self, week: int, **kwargs: Any) -> str:
        self.gh.week(NOW + timedelta(days=7 * week), first_id=100 + 10 * week, **kwargs)
        return self._report(week)

    def test_a_planted_slowdown_is_suspected_then_notified_once_then_persistent(self):
        self._week(0, work=300)
        self.assertIn("| e2e-gate.yml | 3 | 5.9 |", self._sticky())
        self.assertNotIn("suspected", self._sticky())
        self._week(1, work=450)
        self.assertIn("suspected (regressed)", self._sticky())
        self.assertEqual(self._notices(), [])
        self._week(2, work=450)
        self.assertIn("confirmed (regressed)", self._sticky())
        (notice,) = self._notices()
        self.assertIn("confirmed slowdown | e2e-gate.yml:work", notice)
        self._week(3, work=450)
        self.assertIn("persistent (regressed)", self._sticky())
        self.assertEqual(len(self._notices()), 1)

    def test_a_repeated_report_after_a_failed_edit_posts_no_second_notice(self):
        self._week(0, work=300)
        self._week(1, work=450)
        before = self._sticky()
        self._week(2, work=450)
        self.assertEqual(len(self._notices()), 1)
        # The notice landed but the standing comment kept last week's state.
        (comment_id,) = [cid for cid, c in self.gh.comments.items() if c["body"] == self._sticky()]
        self.gh.comments[comment_id]["body"] = before
        self._week(2, work=450)
        self.assertEqual(len(self._notices()), 1)

    def test_a_slower_runner_is_infrastructure_and_never_notifies(self):
        self._week(0, work=300)
        for week in (1, 2, 3):
            self._week(week, work=450, setup=15, install=45)
            self.assertNotIn("(regressed)", self._sticky())
        self.assertEqual(self._notices(), [])

    def test_a_week_without_measurements_is_missing_not_a_pass(self):
        self._week(0, work=300)
        self._week(1, work=450)
        self.gh.runs = {workflow: [] for workflow in report.CI_WORKFLOWS}
        self._report(2)
        body = self._sticky()
        self.assertIn("unverified (missing)", body)
        self.assertIn("No verdict this week", body)
        self.assertIn("| e2e-gate.yml | 0 | missing |", body)
        self.assertEqual(self._notices(), [])
        # The suspicion was kept, not cleared: the next bad week confirms it.
        self._week(3, work=450)
        self.assertEqual(len(self._notices()), 1)

    def test_a_second_report_for_the_same_week_advances_nothing(self):
        self._week(0, work=300)
        self._week(1, work=450)
        self.assertIn("suspected (regressed)", self._sticky())
        self._week(1, work=450)
        self.assertIn("suspected (regressed)", self._sticky())
        self.assertEqual(self._notices(), [])
        self._week(2, work=450)
        self.assertIn("confirmed (regressed)", self._sticky())
        self._week(2, work=450)
        self.assertEqual(len(self._notices()), 1)

    def test_reports_on_either_side_of_a_week_boundary_never_reuse_runs(self):
        self._week(0, work=300)
        self._week(1, work=450)
        self.assertIn("suspected (regressed)", self._sticky())
        sunday = NOW + timedelta(days=14) - timedelta(hours=6, minutes=5)
        for moment in (sunday, sunday + timedelta(minutes=10)):
            report.report_ci(self.gh, "https://github.com/o/r/actions/runs/9", "https://github.com", REPO,
                             now=moment, reference_path=self.reference)
            self.assertNotIn("confirmed", self._sticky())
        self.assertIn("unverified (missing)", self._sticky())
        self.assertEqual(self._notices(), [])

    def test_a_confirmation_that_comes_back_in_the_same_week_notifies_once(self):
        self._week(0, work=300)
        self._week(1, work=450)
        self._week(2, work=450)
        self.assertEqual(len(self._notices()), 1)
        runs = self.gh.runs
        self.gh.runs = {workflow: [] for workflow in report.CI_WORKFLOWS}
        self._report(2)
        self.assertIn("unverified (missing)", self._sticky())
        self.gh.runs = runs
        self._report(2)
        self.assertIn("confirmed (regressed)", self._sticky())
        self.assertEqual(len(self._notices()), 1)

    def test_an_unmeasured_repeat_keeps_the_week_s_confirmed_count(self):
        self._week(0, work=300)
        self._week(1, work=450)
        self._week(2, work=450)
        self.assertEqual(len(self._notices()), 1)
        self.gh.runs = {workflow: [] for workflow in report.CI_WORKFLOWS}
        self._report(2)
        state = report.ci_state(self._sticky())
        assert state is not None
        self.assertEqual(state["perf"]["c"]["e2e-gate.yml:work"], 2)
        self._week(3, work=450)
        self.assertIn("persistent (regressed)", self._sticky())
        self.assertEqual(len(self._notices()), 1)

    def test_a_new_reference_starts_the_lifecycle_over(self):
        self._week(0, work=300)
        self._week(1, work=450)
        self.assertIn("suspected (regressed)", self._sticky())
        _reference(self.reference, work=450)
        self._week(2, work=600)
        body = self._sticky()
        self.assertIn("New accepted reference for `e2e-gate.yml`", body)
        self.assertIn("suspected (regressed)", body)
        self.assertNotIn("confirmed", body)
        self.assertEqual(self._notices(), [])

    def test_a_week_without_a_published_report_breaks_a_creep(self):
        for week, work in ((0, 300), (1, 312), (2, 324)):
            self._week(week, work=work)
        self._week(4, work=336)
        self.assertNotIn("drifting", self._sticky())
        state = report.ci_state(self._sticky())
        assert state is not None
        self.assertEqual(state["perf"]["h"]["e2e-gate.yml:work"], [600.0, 624.0, 648.0, None, 672.0])
        work = perf_signal.Stat(6, 672.0, 0.0)
        reference = perf_signal.Stat(6, 600.0, 3.0)
        self.assertEqual(perf_signal.assess(work, reference, [600.0, 624.0, 648.0]).status, perf_signal.DRIFTING)

    def _cohort(self, specs: list[tuple[int, float, int, int]]) -> None:
        """Master E2E runs as (id, hours ago, shards, workers), each with complete records."""
        self.gh.runs = {workflow: [] for workflow in report.CI_WORKFLOWS}
        self.gh.run_jobs, self.gh.annotations = {}, {}
        for run_id, hours, count, workers in specs:
            self.gh.runs["e2e-gate.yml"].append(_master(run_id, hours))
            jobs = _e2e_jobs(run_id, NOW - timedelta(hours=hours), work=300, shards=(1.0,) * count, workers=workers)
            self.gh.run_jobs[run_id] = jobs
            for job in jobs:
                if job["name"].startswith("E2E ("):
                    self.gh.annotations[job["id"]] = [_record("e2e", 400, 300, workers)]

    def test_record_reads_go_to_runs_of_the_reference_configuration(self):
        self._cohort([*[(n, 100.0 + n, 2, 1) for n in (1, 2, 3)], *[(n, 10.0 + n, 2, 3) for n in (4, 5, 6, 7, 8)]])
        timing = ci_timing.WeekTiming("e2e-gate.yml")
        report.master_week(self.gh, "e2e-gate.yml", REPO, self.gh.runs["e2e-gate.yml"], report._Jobs(self.gh), timing,
                           widths=TWO, workers={"e2e-gate.yml": (("E2E", 1),)})
        samples = ci_timing.collect(timing.judged)
        self.assertEqual(len(samples["e2e-gate.yml:suite:e2e:ms_per_test"]), 3)
        self.assertEqual(sum(1 for call in self.gh.calls if call == ("GET", "annotations")), 6)

    def test_a_week_across_a_cohort_cutoff_judges_only_the_runs_after_it(self):
        self._cohort([*[(n, 100.0 + n, 2, 1) for n in (1, 2, 3)], *[(n, 10.0 + n, 2, 1) for n in (4, 5, 6)]])
        timing = ci_timing.WeekTiming("e2e-gate.yml")
        cutoff = _stamp(NOW - timedelta(hours=50))
        report.master_week(self.gh, "e2e-gate.yml", REPO, self.gh.runs["e2e-gate.yml"], report._Jobs(self.gh), timing,
                           widths=TWO, workers={"e2e-gate.yml": (("E2E", 1),)}, cohorts={"e2e-gate.yml": cutoff})
        self.assertEqual(sorted(timed.run_id for timed in timing.judged), [4, 5, 6])
        self.assertEqual(timing.master_runs, 6)
        self.assertEqual(ci_timing.reference_cohorts({"cohorts": {"e2e-gate.yml": cutoff}}), {"e2e-gate.yml": cutoff})
        self.assertEqual(ci_timing.reference_cohorts({"cohorts": ["e2e-gate.yml"]}), {})

    def test_a_reference_reads_every_configuration_before_it_chooses(self):
        self._cohort([(1, 30, 2, 1), (2, 31, 2, 1), (3, 32, 2, 3), (4, 33, 2, 3),
                      (5, 34, 3, 3), (6, 35, 3, 3), (7, 36, 3, 3)])
        timings = report.master_timings(self.gh, REPO, NOW - timedelta(days=7), NOW)
        built = ci_timing.build_reference(timings, since="a", until="b")
        self.assertEqual(built["shards"], {"e2e-gate.yml": [["E2E", 3]]})
        self.assertEqual(built["workers"], {"e2e-gate.yml": [["E2E", 3]]})
        self.assertEqual(built["metrics"]["e2e-gate.yml:suite:e2e-w3:ms_per_test"]["n"], 3)

    def test_an_unavailable_reference_keeps_findings_and_fingerprints(self):
        self._week(0, work=300)
        self._week(1, work=450)
        self._week(2, work=450)
        self.assertEqual(len(self._notices()), 1)
        valid = self.reference.read_text()
        self.reference.write_text("{")
        self._week(3, work=450)
        body = self._sticky()
        self.assertIn("No CI reference to judge against (unreadable reference file)", body)
        self.assertNotIn("New accepted reference", body)
        state = report.ci_state(body)
        assert state is not None
        self.assertEqual(state["perf"]["c"]["e2e-gate.yml:work"], 2)
        self.assertEqual(state["perf"]["h"]["e2e-gate.yml:work"][-1], None)
        self.reference.write_text(valid)
        self._week(4, work=450)
        body = self._sticky()
        self.assertNotIn("New accepted reference", body)
        self.assertIn("persistent (regressed)", body)
        self.assertEqual(len(self._notices()), 1)

    def test_workflow_samples_are_not_limited_by_the_record_reads(self):
        self.gh.week(NOW, work=300, count=12)
        timing = ci_timing.WeekTiming("e2e-gate.yml")
        completed = self.gh.runs["e2e-gate.yml"]
        widths = ci_timing.reference_widths(ci_timing.load_reference(self.reference)[1])
        workers = ci_timing.reference_workers(ci_timing.load_reference(self.reference)[1])
        report.master_week(self.gh, "e2e-gate.yml", REPO, completed, report._Jobs(self.gh), timing,
                           widths=widths, workers=workers)
        samples = ci_timing.collect(timing.judged)
        self.assertEqual(len(samples["e2e-gate.yml:work"]), 12)
        self.assertEqual(len(samples["e2e-gate.yml:suite:e2e:ms_per_test"]), ci_timing.RECORD_RUNS)

    def test_a_run_with_a_missing_shard_record_is_not_judged_by_its_suite(self):
        self._week(0, work=300)
        self.gh.week(NOW + timedelta(days=7), first_id=110, work=300)
        for run_id in (110, 111, 112):
            self.gh.annotations[run_id * 10 + 2] = []
        self._report(1)
        body = self._sticky()
        self.assertIn("3 test jobs without a timing record", body)
        state = report.ci_state(body)
        assert state is not None
        self.assertEqual(state["perf"]["h"]["e2e-gate.yml:suite:e2e:ms_per_test"][-1], None)

    def test_the_reference_note_is_shown(self):
        data = json.loads(self.reference.read_text())
        self.reference.write_text(json.dumps(dict(data, note="provisional")))
        self._week(0, work=300)
        self.assertIn("(provisional)", self._sticky())

    def test_test_jobs_without_a_record_are_reported_missing(self):
        self._week(0, work=300, records=False)
        self.assertIn("6 test jobs without a timing record", self._sticky())

    def test_the_state_keeps_a_bounded_history(self):
        for week in range(ci_timing.HISTORY + 3):
            self._week(week, work=300)
        state = report.ci_state(self._sticky())
        assert state is not None
        self.assertEqual(len(state["perf"]["h"]["e2e-gate.yml:work"]), ci_timing.HISTORY)

    def test_record_reads_stay_inside_the_budget(self):
        self._week(0, work=300)
        reads = sum(1 for call in self.gh.calls if call == ("GET", "annotations"))
        self.assertLessEqual(reads, ci_timing.RECORD_READS * len(report.CI_WORKFLOWS))
        self.assertEqual(reads, 6)


class ReviewAttemptTests(unittest.TestCase):
    def test_review_attempts_read_from_the_jobs_list_match_the_review_report(self):
        run = {"id": 5, "run_attempt": 2, "conclusion": "success", "head_sha": "a", "created_at": _stamp(NOW),
               "pull_requests": [{"number": 7}]}
        gate1 = _job(1, review_gate.GATE_JOB, NOW, [(review_gate.DEFER_STEP, 1)], conclusion="failure",
                     failed_step=review_gate.DEFER_STEP)
        held = dict(_job(2, "E2E (1/2)", NOW, []), conclusion="skipped")
        gate2 = _job(3, review_gate.GATE_JOB, NOW + timedelta(minutes=3), [("Decide", 1)], attempt=2)
        tests = _job(4, "E2E (1/2)", NOW + timedelta(minutes=4), [("Run E2E selection shard", 120)], attempt=2)
        attempts = ci_timing.review_attempts("e2e-gate.yml", run, [gate1, held, gate2, tests])
        self.assertEqual([a.gate for a in attempts], ["deferred", "ran"])
        summary = review_gate.summarize_attempts(attempts)
        self.assertEqual(summary["deferred"], 1)
        self.assertEqual(summary["median_resume_wait_minutes"], 3.0)


class WorkflowTests(unittest.TestCase):
    def test_the_weekly_report_may_read_check_run_annotations(self):
        text = (ROOT / ".github" / "workflows" / "scheduled-report.yml").read_text()
        job = text.split("  ci-report:", 1)[1]
        self.assertIn("checks: read", job)


if __name__ == "__main__":
    unittest.main()
