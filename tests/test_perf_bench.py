"""Application benchmarks (scripts/perf/): fixtures, results, records and the weekly report's verdicts."""

from __future__ import annotations

import io
import json
import os
import subprocess
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from scripts.ci import perf_signal
from scripts.ci import scheduled_report as report
from scripts.perf import library, results

ROOT = Path(__file__).resolve().parents[1]
MASTER = {"CI": "true", "GITHUB_ACTIONS": "true", "GITHUB_EVENT_NAME": "schedule", "GITHUB_REF": "refs/heads/master"}


def _result(medians: dict[str, float], *, failures: tuple[str, ...] = (), tier: str = "small") -> dict[str, Any]:
    metrics = {}
    for name, median in medians.items():
        samples = [median * factor for factor in (0.98, 1.0, 1.02, 0.99, 1.01)]
        stat = perf_signal.Stat.of(samples)
        assert stat is not None
        metrics[f"{tier}:{name}"] = {**stat.to_json(), "samples": samples}
    return {"schema": results.SCHEMA, "created": "2026-12-08T00:00:00Z",
            "identity": {"sha": "a" * 40}, "configuration": {}, "fixtures": {tier: library.shape(tier).to_json()},
            "complete": not failures, "failures": list(failures), "metrics": metrics, "context": {}}


BASE = {"api:works_catalog:ms": 90.0, "api:search_any:ms": 40.0, "calibration:cpu:ms": 50.0,
        "calibration:sql:ms": 20.0, "jobs:backup_size:kb": 900.0}


def _stats(data: dict[str, Any]) -> dict[str, perf_signal.Stat]:
    return results.stats_of(data)


class LibraryTests(unittest.TestCase):
    def test_a_tier_always_has_the_same_shape(self):
        self.assertEqual(library.shape("medium"), library.shape("medium"))
        self.assertEqual([library.shape(tier).works for tier in results.TIERS], [150, 1_000, 10_000])
        self.assertEqual(tuple(library.TIERS), results.TIERS)

    def test_generated_bibtex_is_deterministic_with_unique_identifiers(self):
        text = library.bibtex(0, 600)
        self.assertEqual(text, library.bibtex(0, 600))
        dois = [line for line in text.splitlines() if "doi =" in line]
        keys = [line for line in text.splitlines() if line.startswith("@article{")]
        self.assertEqual(len(set(dois)), 600)
        self.assertEqual(len(set(keys)), 600)
        self.assertNotEqual(library.bibtex(600, 1), library.bibtex(0, 1))


class CompareTests(unittest.TestCase):
    def test_a_planted_regression_is_found(self):
        reference = _stats(_result(BASE))
        slow = _stats(_result({**BASE, "api:works_catalog:ms": 150.0}))
        verdicts = results.compare(slow, reference)
        self.assertEqual(verdicts["small:api:works_catalog:ms"].status, perf_signal.REGRESSED)
        self.assertEqual(verdicts["small:api:search_any:ms"].status, perf_signal.OK)

    def test_a_slower_machine_is_infrastructure(self):
        reference = _stats(_result(BASE))
        slower = _stats(_result({name: value * 1.6 for name, value in BASE.items()}))
        verdict = results.compare(slower, reference)["small:api:works_catalog:ms"]
        self.assertEqual(verdict.status, perf_signal.INFRASTRUCTURE)

    def test_a_slower_machine_never_excuses_more_sql_statements(self):
        base = {**BASE, "api:works_catalog:sql_calls": 20.0}
        slower = {name: value * 1.6 for name, value in base.items()}
        slower["api:works_catalog:sql_calls"] = 30.0
        verdicts = results.compare(_stats(_result(slower)), _stats(_result(base)))
        self.assertEqual(verdicts["small:api:works_catalog:sql_calls"].status, perf_signal.REGRESSED)
        self.assertEqual(verdicts["small:api:works_catalog:ms"].status, perf_signal.INFRASTRUCTURE)

    def test_a_missing_tier_or_scenario_is_missing_not_a_pass(self):
        reference = _stats(_result(BASE))
        self.assertTrue(all(v.status == perf_signal.MISSING for v in results.compare({}, reference).values()))
        partial = _stats(_result({k: v for k, v in BASE.items() if k != "api:search_any:ms"}))
        self.assertEqual(results.compare(partial, reference)["small:api:search_any:ms"].status, perf_signal.MISSING)

    def test_a_metric_without_a_baseline_is_no_baseline_not_a_pass(self):
        reference = _stats(_result({k: v for k, v in BASE.items() if k != "api:search_any:ms"}))
        verdicts = results.compare(_stats(_result(BASE)), reference)
        self.assertEqual(verdicts["small:api:search_any:ms"].status, perf_signal.NO_BASELINE)
        self.assertTrue(all(v.status == perf_signal.NO_BASELINE for v in results.compare(_stats(_result(BASE)), {}).values()))
        self.assertNotIn("small:calibration:cpu:ms", results.compare(_stats(_result(BASE)), {}))

    def test_a_baseline_from_several_runs_holds_their_spread(self):
        first, second = _result(BASE), _result({**BASE, "api:works_catalog:ms": 120.0})
        second["metrics"]["small:memory:growth:mb"] = {"n": 1, "median": 4.0, "mad": 0.0, "samples": [4.0]}
        alone = results.stats_of({"metrics": results.baseline_from([first], "small", "")["metrics"]})
        pooled = results.stats_of({"metrics": results.baseline_from([first, second], "small", "")["metrics"]})
        name = "small:api:works_catalog:ms"
        self.assertEqual(results.compare(_stats(second), alone)[name].status, perf_signal.REGRESSED)
        self.assertEqual(results.compare(_stats(second), pooled)[name].status, perf_signal.OK)
        self.assertEqual(pooled[name].n, 10)
        self.assertEqual(pooled["small:memory:growth:mb"].n, 1)

    def test_calibration_and_sizes_are_context(self):
        verdicts = results.compare(_stats(_result(BASE)), _stats(_result(BASE)))
        self.assertNotIn("small:calibration:cpu:ms", verdicts)
        self.assertNotIn("small:jobs:backup_size:kb", verdicts)


class RecordTests(unittest.TestCase):
    def _annotations(self, data: dict[str, Any]) -> list[dict[str, Any]]:
        out = io.StringIO()
        results.emit_records(data, stream=out, environ=MASTER)
        annotations = []
        for line in out.getvalue().splitlines():
            title, _, message = line.removeprefix("::notice title=").partition("::")
            annotations.append({"title": title, "message": message})
        return annotations

    def test_records_round_trip_and_name_an_incomplete_tier(self):
        data = _result(BASE, failures=("small:api:search_any:ms: HTTP 500",))
        (annotation,) = self._annotations(data)
        parsed = results.parse_records([annotation])["small"]
        self.assertFalse(parsed["complete"])
        self.assertEqual(parsed["metrics"]["small:api:works_catalog:ms"].median, 90.0)

    def test_a_record_keeps_the_tail_of_a_long_metric(self):
        samples = [100.0 + i for i in range(12)]
        stat = perf_signal.Stat.of(samples)
        assert stat is not None and stat.p90 is not None
        data = _result(BASE)
        data["metrics"]["small:api:works_catalog:ms"] = {**stat.to_json(), "samples": samples}
        parsed = results.parse_records(self._annotations(data))["small"]["metrics"]
        self.assertEqual(parsed["small:api:works_catalog:ms"].p90, stat.p90)
        self.assertIsNone(parsed["small:api:search_any:ms"].p90)
        tail = results.compare(parsed, results.stats_of(data))["small:api:works_catalog:ms" + perf_signal.TAIL]
        self.assertEqual(tail.status, perf_signal.OK)

    def test_pull_requests_and_local_runs_write_no_record(self):
        for environ in ({}, {**MASTER, "GITHUB_EVENT_NAME": "pull_request"}, {**MASTER, "GITHUB_REF": "refs/heads/x"}):
            out = io.StringIO()
            results.emit_records(_result(BASE), stream=out, environ=environ)
            self.assertEqual(out.getvalue(), "")

    def test_an_a_b_round_writes_no_record(self):
        out = io.StringIO()
        results.emit_records(_result(BASE), stream=out, environ={**MASTER, results.AB_ROUND: "1"})
        self.assertEqual(out.getvalue(), "")

    def test_malformed_records_are_left_out(self):
        good = self._annotations(_result(BASE))[0]
        bad = [{"title": results.RECORD_TITLE, "message": "{"},
               {"title": results.RECORD_TITLE, "message": json.dumps({"schema": results.RECORD_SCHEMA, "tier": "huge"})},
               {"title": "other", "message": good["message"]}]
        self.assertEqual(results.parse_records(bad), {})

    def test_a_malformed_metric_leaves_the_rest_of_its_tier(self):
        good = self._annotations(_result(BASE))[0]
        for value in ("[3,1e309,0]", "[3,-1,0]", "[3]", '"x"', "[3,1,0,-1]", "[3,1,0,1,1]"):
            message = good["message"].replace('"m":{', '"m":{"x:ms":%s,' % value)
            parsed = results.parse_records([{"title": results.RECORD_TITLE, "message": message}])["small"]
            self.assertNotIn("small:x:ms", parsed["metrics"])
            self.assertIn("small:api:works_catalog:ms", parsed["metrics"])


class BaselineScopeTests(unittest.TestCase):
    def test_a_new_baseline_starts_over_only_its_own_tier(self):
        from scripts.ci import ci_timing

        small = {"app:" + name: stat for name, stat in _stats(_result(BASE)).items()}
        medium = {"app:" + name: stat for name, stat in _stats(_result(BASE, tier="medium")).items()}
        moved = {"app:" + name: stat for name, stat in _stats(_result({**BASE, "api:works_catalog:ms": 120.0},
                                                                       tier="medium")).items()}
        old, new = ci_timing.fingerprints({**small, **medium}, {}), ci_timing.fingerprints({**small, **moved}, {})
        self.assertEqual(sorted(old), ["app:medium", "app:small"])
        stored = {"h": {"app:small:api:works_catalog:ms": [90.0], "app:medium:api:works_catalog:ms": [90.0]},
                  "c": {"app:medium:api:works_catalog:ms": 1}, "r": old}
        state = ci_timing.read_state(stored, refs=new)
        self.assertEqual(state.superseded, ("app:medium",))
        self.assertEqual(list(state.history), ["app:small:api:works_catalog:ms"])
        self.assertEqual(state.counts, {})


class RunSummaryTests(unittest.TestCase):
    def test_a_run_is_judged_on_the_tiers_it_measured(self):
        from unittest import mock

        from scripts.perf import run

        baselines = {**_stats(_result(BASE)), **_stats(_result(BASE, tier="medium"))}
        with mock.patch.object(run, "load_baselines", return_value=baselines):
            verdicts = run._verdicts(_result(BASE))
        self.assertIn("small:api:works_catalog:ms", verdicts)
        self.assertFalse(any(name.startswith("medium:") for name in verdicts))


class SettleTests(unittest.TestCase):
    def test_a_failed_job_fails_the_measurement(self):
        from unittest import mock

        from scripts.perf import run

        failed = {"queue": [{"kind": "pdf.page_labels", "state": "failed", "count": 1}]}
        with mock.patch.object(run, "_json", return_value=failed), self.assertRaisesRegex(RuntimeError, "pdf.page_labels"):
            run.settle("http://x")
        with mock.patch.object(run, "_json", return_value={"queue": []}):
            self.assertGreaterEqual(run.settle("http://x"), 0.0)


class RecorderTests(unittest.TestCase):
    def test_a_failed_scenario_keeps_no_samples(self):
        from scripts.perf import run

        rec = run.Recorder("small")

        class Stats:
            def reset(self) -> None:
                pass

            def rollup(self) -> tuple[int, float]:
                return 3, 1.0

        def action(index: int) -> None:
            if index == 5:
                raise RuntimeError("HTTP 500")

        run.scenario(rec, Stats(), "api:works_catalog", action, repetitions=7)  # type: ignore[arg-type]
        run.scenario(rec, Stats(), "api:tags", lambda index: None, repetitions=3)  # type: ignore[arg-type]
        self.assertEqual(sorted(rec.samples), ["small:api:tags:db_ms", "small:api:tags:ms", "small:api:tags:sql_calls"])
        self.assertEqual(len(rec.failures), 1)


class ReportTests(unittest.TestCase):
    def _bench(self, medians: dict[str, float]) -> report.BenchWeek:
        data = _result(medians)
        tiers = {"small": {"sha": "a" * 12, "complete": True, "metrics": _stats(data)}}
        return report.BenchWeek("https://github.com/o/r/actions/runs/1", "a" * 12, tiers)

    def _part(self, previous: dict[str, Any] | None, period: str, bench: report.BenchWeek | None) -> report.PerfPart:
        return report.perf_part([], previous, {}, {}, period, bench, _stats(_result(BASE)))

    def test_an_app_regression_notifies_once_when_confirmed(self):
        slow = self._bench({**BASE, "api:works_catalog:ms": 150.0})
        first = self._part(None, "2026-W49", slow)
        self.assertEqual(first.notices, [])
        second = self._part({"perf": first.state}, "2026-W50", slow)
        self.assertEqual([change for change, _ in second.notices], ["perf:app:small:api:works_catalog:ms"])
        again = self._part({"perf": second.state}, "2026-W50", slow)
        self.assertEqual(again.notices, [])
        third = self._part({"perf": second.state}, "2026-W51", slow)
        self.assertEqual(third.notices, [])

    def test_a_week_without_a_benchmark_run_is_missing(self):
        part = self._part(None, "2026-W49", None)
        text = "\n".join(part.lines)
        self.assertIn("No benchmark data", text)
        self.assertIn("app:small:api:works_catalog:ms", text)
        self.assertEqual(part.notices, [])


class WeekSelectionTests(unittest.TestCase):
    class Client:
        def __init__(self, runs: list[dict[str, Any]], jobs: dict[int, list[dict[str, Any]]],
                     annotations: list[dict[str, Any]]) -> None:
            self.runs, self.jobs, self.annotations = runs, jobs, annotations

        def request(self, method: str, path: str, body: Any = None) -> Any:
            if "/runs?" in path:
                return {"workflow_runs": self.runs}
            if path.startswith("actions/runs/"):
                return {"jobs": self.jobs[int(path.split("/")[2])]}
            return self.annotations

    def test_an_a_b_dispatch_is_not_the_week_s_measurement(self):
        def run(run_id: int) -> dict[str, Any]:
            return {"id": run_id, "head_sha": f"{run_id:040x}", "head_branch": "master", "event": "workflow_dispatch",
                    "head_repository": {"full_name": "o/r"}}

        def job(run_id: int, measured: bool) -> list[dict[str, Any]]:
            steps = [{"name": report.BENCH_STEP, "conclusion": "success" if measured else "skipped"},
                     {"name": "Compare two commits on this runner", "conclusion": "skipped" if measured else "success"}]
            return [{"id": run_id * 10, "steps": steps}]

        out = io.StringIO()
        results.emit_records(_result(BASE), stream=out, environ=MASTER)
        title, _, message = out.getvalue().strip().removeprefix("::notice title=").partition("::")
        client = self.Client([run(2), run(1)], {2: job(2, False), 1: job(1, True)},
                             [{"title": title, "message": message}])
        window = (datetime(2026, 12, 7, tzinfo=UTC), datetime(2026, 12, 14, tzinfo=UTC))
        week = report.benchmark_week(client, "o/r", "https://github.com", window)  # type: ignore[arg-type]
        assert week is not None
        self.assertTrue(week.url.endswith("/runs/1"))
        self.assertIn("small", week.tiers)
        client.jobs[1] = job(1, False)
        self.assertIsNone(report.benchmark_week(client, "o/r", "https://github.com", window))  # type: ignore[arg-type]

    def test_the_report_names_the_workflow_step_that_measures(self):
        text = (ROOT / ".github" / "workflows" / "performance-benchmarks.yml").read_text()
        self.assertIn(f"- name: {report.BENCH_STEP}\n", text)


class WrapperTests(unittest.TestCase):
    def test_the_bench_mode_refuses_a_given_database(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": tmp,
                   "PRKS_TEST_DATABASE_URL": "postgresql://postgres@127.0.0.1:1/postgres"}
            done = subprocess.run(["bash", str(ROOT / "scripts" / "test-postgres"), "--bench", "run"],
                                  cwd=ROOT, env=env, capture_output=True, text=True, timeout=60, check=False)
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("refuses PRKS_TEST_DATABASE_URL", done.stderr)


if __name__ == "__main__":
    unittest.main()
