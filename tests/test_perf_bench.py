"""Application benchmarks (scripts/perf/): fixtures, results, records and the weekly report's verdicts."""

from __future__ import annotations

import io
import json
import os
import re
import subprocess
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from unittest import mock

import yaml

from scripts import b5_browser_baselines as b5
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
            "identity": {"sha": "a" * 40}, "protocol": results.PROTOCOL, "configuration": {}, "fixtures": {tier: library.shape(tier).to_json()},
            "complete": not failures, "failures": list(failures), "metrics": metrics, "context": {}}


BASE = {"api:works_catalog:ms": 90.0, "api:search_any:ms": 40.0, "calibration:cpu:ms": 50.0,
        "calibration:sql:ms": 20.0, "jobs:backup_size:kb": 900.0}


def _stats(data: dict[str, Any]) -> dict[str, perf_signal.Stat]:
    return results.stats_of(data)


class LibraryTests(unittest.TestCase):
    def test_a_tier_always_has_the_same_shape(self):
        first = library.shape("medium")
        self.assertEqual(library.shape("medium"), first)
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
        self.assertEqual(parsed["failed"], ["api:search_any:ms"])
        annotation["message"] = annotation["message"].replace('"f":["api:search_any:ms"]', '"f":["a|b","ok:x",3]')
        self.assertEqual(results.parse_records([annotation])["small"]["failed"], ["ok:x"])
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


    def test_a_missing_baseline_file_keeps_its_tier_findings(self):
        from scripts.ci import ci_timing, perf_signal
        from scripts.ci import scheduled_report as report

        ci = {"w.yml:work": perf_signal.Stat(6, 100.0, 1.0)}
        small, medium = _stats(_result(BASE)), _stats(_result(BASE, tier="medium"))
        refs = ci_timing.fingerprints({**ci, **{"app:" + k: v for k, v in {**small, **medium}.items()}}, {})
        stored = {"h": {"app:medium:api:works_catalog:ms": [90.0]}, "c": {"app:medium:api:works_catalog:ms": 2},
                  "r": refs, "p": "2026-W49"}
        part = report.perf_part([], {"perf": stored}, ci, {}, "2026-W50", bench=None, bench_reference=small)
        self.assertEqual(part.state["c"]["app:medium:api:works_catalog:ms"], 2)
        self.assertEqual(part.state["r"]["app:medium"], refs["app:medium"])
        self.assertEqual(part.state["h"]["app:medium:api:works_catalog:ms"], [90.0, None])
        self.assertFalse(any("New accepted reference" in line for line in part.lines))


def _verdicts_of(run: Any) -> tuple[dict[str, perf_signal.Assessment], list[str]]:
    return run._verdicts(_result(BASE))


class RunSummaryTests(unittest.TestCase):
    def test_a_run_is_judged_on_the_tiers_it_measured(self):
        from scripts.perf import run

        baselines = {**_stats(_result(BASE)), **_stats(_result(BASE, tier="medium"))}
        workloads = {tier: results.baseline_from([_result(BASE, tier=tier)], tier, "")["workload"]
                     for tier in ("small", "medium")}
        with mock.patch.object(run, "load_baselines", return_value=baselines), \
                mock.patch.object(run, "load_workloads", return_value=workloads):
            verdicts, other = run._verdicts(_result(BASE))
            self.assertIn("small:api:works_catalog:ms", verdicts)
            self.assertFalse(any(name.startswith("medium:") for name in verdicts))
            self.assertEqual(other, [])
            with mock.patch.object(run, "load_workloads", return_value={**workloads, "small": "older"}):
                verdicts, other = run._verdicts(_result(BASE))
                self.assertEqual((verdicts, other), ({}, ["small"]))
                self.assertIn("Unverified: small measured another workload", results.summary(_result(BASE), *_verdicts_of(run)))

    def test_a_tier_without_a_baseline_gets_no_baseline_verdicts(self):
        from scripts.perf import run

        data = _result(BASE, tier="large")
        with mock.patch.object(run, "load_baselines", return_value=_stats(_result(BASE))), \
                mock.patch.object(run, "load_workloads",
                                  return_value={"small": results.baseline_from([_result(BASE)], "small", "")["workload"]}):
            verdicts, other = run._verdicts(data)
            text = results.summary(data, verdicts, other)
        self.assertEqual(other, [])
        self.assertTrue(verdicts)
        self.assertTrue(all(name.startswith("large:") for name in verdicts))
        self.assertEqual({verdict.status for verdict in verdicts.values()}, {perf_signal.NO_BASELINE})
        self.assertIn(f"| large:api:works_catalog:ms | {BASE['api:works_catalog:ms']:g} | no-baseline |", text)
        self.assertIn(f"{len(verdicts)} without a verdict", text)


class SettleTests(unittest.TestCase):
    def test_a_failed_job_fails_the_measurement(self):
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

    def test_a_scenario_without_a_counted_sql_call_fails(self):
        from scripts.perf import run

        rec = run.Recorder("small")
        stats = mock.Mock()
        stats.rollup.return_value = (0, 0.0)
        run.scenario(rec, stats, "api:tags", lambda index: None, repetitions=3)
        self.assertEqual((rec.samples, len(rec.failures)), ({}, 1))
        self.assertIn("no SQL call was counted", str(rec.failures))


class BrowserStepTests(unittest.TestCase):
    def test_a_failed_step_leaves_the_others_measured(self):
        calls: list[str] = []

        def gone() -> None:
            raise TimeoutError("the button is gone")

        def unreachable() -> None:
            calls.append("recover")
            raise RuntimeError("the page did not open")

        failures = b5.run_steps([("first", lambda: calls.append("first")), ("broken", gone),
                                 ("last", lambda: calls.append("last"))],
                                reset=lambda: calls.append("reset"), recover=unreachable)
        self.assertEqual(calls, ["reset", "first", "reset", "recover", "reset", "last"])
        self.assertEqual(failures, {"broken": "TimeoutError: the button is gone"})

    def test_only_a_page_with_more_tabs_needs_tab_cleanup(self):
        tabs = 1
        opened: list[str] = []

        def evaluate(script: str, *_: Any) -> Any:
            if "prksWorkspaceCloseOtherTabs" in script:
                raise RuntimeError("prksWorkspaceCloseOtherTabs is not a function")
            return tabs if ".tabs || []).length" in script else None

        def goto(url: str, **_: Any) -> None:
            nonlocal tabs
            opened.append(url)
            tabs = 1

        def split() -> None:
            nonlocal tabs
            tabs = 2

        real = b5.run_steps
        page = mock.Mock()
        page.evaluate.side_effect = evaluate
        page.goto.side_effect = goto
        seed = {key: key for key in ("work_a", "work_b", "library_id", "batch_id")}
        for steps, visits in (([("one", mock.Mock()), ("two", mock.Mock())], 0), ([("split", split), ("after", mock.Mock())], 2)):
            opened.clear()
            with (self.subTest(visits=visits), mock.patch.object(b5, "_http_json"),
                  mock.patch.object(b5, "run_steps", lambda _, steps=steps, **kept: real(steps, **kept))):
                measured = b5.measure(page, "http://127.0.0.1:1", seed, mock.Mock())
                self.assertEqual((measured["failures"], len(opened)), ({}, visits))

    def _measure(self, failures: dict[str, str]) -> tuple[list[str], dict[str, Any]]:
        """The names of the steps, and the result when the page and the server are gone at the end."""
        names: list[str] = []

        def record(steps: Any, **_: Any) -> dict[str, str]:
            names.extend(name for name, _ in steps)
            return failures

        page = mock.Mock()
        page.evaluate.side_effect = RuntimeError("the page crashed")
        seed = {key: key for key in ("work_a", "work_b", "library_id", "batch_id")}
        with (mock.patch.object(b5, "run_steps", record),
              mock.patch.object(b5, "_http_json", side_effect=OSError("no server"))):
            return names, b5.measure(page, "http://127.0.0.1:1", seed, mock.Mock())

    def test_a_page_that_is_gone_at_the_end_keeps_the_measurements(self):
        _, measured = self._measure({"workAToB": "TimeoutError"})
        self.assertEqual(measured["failures"], {"workAToB": "TimeoutError"})
        self.assertIsNone(measured["serverDiagnostics"])

    def test_a_change_to_a_source_of_a_scenario_runs_the_benchmark(self):
        names, _ = self._measure({})
        self.assertEqual(sorted(b5.SCENARIO_SOURCES), sorted(names))
        workflow = yaml.safe_load((ROOT / ".github/workflows/performance-benchmarks.yml").read_text(encoding="utf-8"))
        # PyYAML reads the bare key `on` as True.
        paths = workflow[True]["pull_request"]["paths"]
        sources = {path for found in b5.SCENARIO_SOURCES.values() for path in found}
        self.assertEqual({path for path in paths if path.startswith(("frontend", "tools/"))}, sources)
        self.assertEqual([path for path in sorted(sources) if not (ROOT / path).is_file()], [])


class ReportTests(unittest.TestCase):
    def _bench(self, medians: dict[str, float]) -> report.BenchWeek:
        tiers = {tier: {"sha": "a" * 12, "complete": True, "metrics": _stats(_result(values, tier=tier))}
                 for tier, values in (("small", medians), ("medium", BASE))}
        return report.BenchWeek("https://github.com/o/r/actions/runs/1", "a" * 12, tiers)

    def _part(self, previous: dict[str, Any] | None, period: str, bench: report.BenchWeek | None) -> report.PerfPart:
        return report.perf_part([], previous, {}, {}, period, bench,
                                {**_stats(_result(BASE)), **_stats(_result(BASE, tier="medium"))})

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

    def test_a_tier_without_a_judgement_notifies_once_after_two_weeks(self):
        good, broken = self._bench(BASE), self._bench(BASE)
        broken.tiers["small"].update(complete=False, failed=["browser:searchBatch"])
        previous, notices = None, []
        for week, bench in enumerate((good, broken, broken, broken, broken, good, broken, None, broken), 40):
            for _ in range(2):  # a second report for one week counts nothing twice
                part = self._part(previous, f"2026-W{week}", bench)
                notices += [(week, change) for change, _ in part.notices]
                previous = {"perf": json.loads(json.dumps(part.state))}
        self.assertEqual(notices, [(42, "perf:app:small:unjudged"), (47, "perf:app:small:unjudged")])
        self.assertIn("Failed scenarios in small: `browser:searchBatch`.", self._part(None, "2026-W40", broken).lines)

    def test_a_repeated_report_without_the_large_tier_does_not_notify_again(self):
        broken = self._bench(BASE)
        broken.tiers["large"] = {**broken.tiers["small"], "complete": False}
        previous, notices = None, []
        # The large tier has no record in week 41 of its second report, nor in the weeks 42 and 43.
        for week, bench in ((40, broken), (41, broken), (41, None), (42, None), (43, None), (44, broken)):
            reference = {**_stats(_result(BASE)), **_stats(_result(BASE, tier="medium")), **_stats(_result(BASE, tier="large"))}
            part = report.perf_part([], previous, {}, {}, f"2026-W{week}", bench, reference)
            notices += [(week, change) for change, _ in part.notices if "large" in change]
            previous = {"perf": json.loads(json.dumps(part.state))}
        self.assertEqual(notices, [(41, "perf:app:large:unjudged")])

    def _unjudged(self, weeks: list[tuple[int, report.BenchWeek | None]]) -> tuple[list[tuple[int, str]], dict[str, int]]:
        previous: dict[str, Any] | None = None
        notices = []
        for week, bench in weeks:
            part = self._part(previous, f"2026-W{week}", bench)
            notices += [(week, change) for change, _ in part.notices]
            previous = {"perf": json.loads(json.dumps(part.state))}
        assert previous is not None
        return notices, previous["perf"]["u"]

    def test_a_repeated_report_that_cannot_read_the_records_keeps_the_judgement(self):
        good, broken = self._bench(BASE), self._bench(BASE)
        broken.tiers["small"].update(complete=False, failed=["browser:searchBatch"])
        unread = report.BenchWeek("", "", {}, "benchmark runs unread")
        self.assertEqual(self._unjudged([(40, broken), (41, good), (41, unread)]), ([], {}))
        self.assertEqual(self._unjudged([(40, broken), (40, unread)]), ([], {"small": 1}))

    def test_a_week_without_a_report_ends_the_row_of_a_weekly_tier(self):
        broken = self._bench(BASE)
        broken.tiers["small"].update(complete=False, failed=["browser:searchBatch"])
        self.assertEqual(self._unjudged([(40, broken), (42, broken)]), ([], {"small": 1}))
        self.assertEqual(self._unjudged([(40, broken), (42, broken), (43, broken)]),
                         ([(43, "perf:app:small:unjudged")], {"small": 2}))

    def test_the_reason_why_a_tier_is_not_judged(self):
        bench = self._bench(BASE)
        small = _stats(_result(BASE))
        self.assertEqual(report.unjudged_tiers(bench, small, ()), {"small": None, "medium": "no accepted baseline"})
        self.assertEqual(report.unjudged_tiers(bench, small, ("small",))["small"],
                         "another workload than the accepted baseline")
        self.assertEqual(report.unjudged_tiers(None, small, ()), {"small": "no record", "medium": "no record"})
        bench.tiers["large"] = {**bench.tiers["small"], "complete": False}
        self.assertEqual(report.unjudged_tiers(bench, _stats(_result(BASE, tier="large")), ())["large"], "incomplete")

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

    def test_a_newer_measurement_of_another_workload_does_not_hide_the_matching_one(self):
        def run(run_id: int) -> dict[str, Any]:
            return {"id": run_id, "head_sha": f"{run_id:040x}", "head_branch": "master", "event": "workflow_dispatch",
                    "head_repository": {"full_name": "o/r"}}

        def annotations(data: dict[str, Any]) -> list[dict[str, Any]]:
            out = io.StringIO()
            results.emit_records(data, stream=out, environ=MASTER)
            return [{"title": title, "message": message} for line in out.getvalue().splitlines()
                    for title, _, message in [line.removeprefix("::notice title=").partition("::")]]

        manual = _result(BASE)
        manual["configuration"] = {**manual["configuration"], "browser": not manual["configuration"].get("browser")}

        class Client:
            def request(self, method: str, path: str, body: Any = None) -> Any:
                if "/runs?" in path:
                    return {"workflow_runs": [run(2), run(1)]}
                if path.startswith("actions/runs/"):
                    run_id = int(path.split("/")[2])
                    return {"jobs": [{"id": run_id * 10, "steps": [{"name": report.BENCH_STEP, "conclusion": "success"}]}]}
                return annotations(manual if path.startswith("check-runs/20/") else _result(BASE))

        accepted = {"small": results.baseline_from([_result(BASE)], "small", "")["workload"]}
        self.assertNotEqual(results.workload_of(manual, "small"), accepted["small"])
        window = (datetime(2026, 12, 7, tzinfo=UTC), datetime(2026, 12, 14, tzinfo=UTC))
        week = report.benchmark_week(Client(), "o/r", "https://github.com", window, accepted)  # type: ignore[arg-type]
        assert week is not None
        self.assertTrue(week.sources["small"].endswith("/runs/1"))
        self.assertEqual(week.tiers["small"]["workload"], accepted["small"])
        alone = report.benchmark_week(Client(), "o/r", "https://github.com", window)  # type: ignore[arg-type]
        assert alone is not None
        self.assertTrue(alone.sources["small"].endswith("/runs/2"))

    def test_a_later_partial_dispatch_keeps_the_weekly_run_s_other_tiers(self):
        def run(run_id: int) -> dict[str, Any]:
            return {"id": run_id, "head_sha": f"{run_id:040x}", "head_branch": "master", "event": "workflow_dispatch",
                    "head_repository": {"full_name": "o/r"}}

        def annotations(*tiers: str) -> list[dict[str, Any]]:
            out = io.StringIO()
            for tier in tiers:
                results.emit_records(_result(BASE, tier=tier), stream=out, environ=MASTER)
            return [{"title": title, "message": message} for line in out.getvalue().splitlines()
                     for title, _, message in [line.removeprefix("::notice title=").partition("::")]]

        class Client:
            def request(self, method: str, path: str, body: Any = None) -> Any:
                if "/runs?" in path:
                    return {"workflow_runs": [run(2), run(1)]}
                if path.startswith("actions/runs/"):
                    run_id = int(path.split("/")[2])
                    return {"jobs": [{"id": run_id * 10, "steps": [{"name": report.BENCH_STEP, "conclusion": "success"}]}]}
                return annotations("small") if path.startswith("check-runs/20/") else annotations("small", "medium")

        window = (datetime(2026, 12, 7, tzinfo=UTC), datetime(2026, 12, 14, tzinfo=UTC))
        week = report.benchmark_week(Client(), "o/r", "https://github.com", window)  # type: ignore[arg-type]
        assert week is not None
        self.assertEqual(sorted(week.tiers), ["medium", "small"])
        self.assertTrue(week.sources["small"].endswith("/runs/2"))
        self.assertTrue(week.sources["medium"].endswith("/runs/1"))
        line = next(line for line in report.bench_lines(week, {}) if line.startswith("Run:"))
        self.assertIn("medium complete (https://github.com/o/r/actions/runs/1)", line)

    def test_the_report_names_the_workflow_step_that_measures(self):
        text = (ROOT / ".github" / "workflows" / "performance-benchmarks.yml").read_text()
        self.assertIn(f"- name: {report.BENCH_STEP}\n", text)


class RunLifecycleTests(unittest.TestCase):
    def test_a_tier_whose_server_fails_to_start_returns_an_incomplete_result(self):
        from scripts.perf import run

        server = mock.Mock()
        server.start.side_effect = RuntimeError("readiness timed out")
        with mock.patch("tests.e2e.harness.AppServer", return_value=server), \
                mock.patch.object(run, "verify_cluster"):
            found = run.run_tier("medium", repetitions=3, browser=False, nonce="0" * 32)
        self.assertEqual(found["samples"], {})
        self.assertIn("readiness timed out", " ".join(found["failures"]))
        server.stop.assert_called_once()
        done = run.result([{"tier": "small", "fixture": {}, "samples": {"small:api:tags:ms": [1.0, 2.0, 3.0]},
                            "failures": [], "context": {}}, found], repetitions=3, browser=False)
        self.assertFalse(done["complete"])
        self.assertIn("small:api:tags:ms", done["metrics"])


    def test_an_unproven_cluster_is_refused_before_provisioning(self):
        from scripts.perf import run

        maintenance = mock.MagicMock()
        maintenance.__enter__.return_value = maintenance
        maintenance.execute.return_value.fetchone.return_value = {"cluster_name": "someone-elses-server"}
        harness = mock.Mock(_admin_conninfo="postgresql://127.0.0.1:1/postgres")
        with mock.patch("tests.e2e.harness.AppServer") as server, \
                mock.patch("tests.pg.harness.get_harness", return_value=harness), \
                mock.patch("psycopg.connect", return_value=maintenance) as connect:
            found = run.run_tier("small", repetitions=3, browser=False, nonce="0" * 32)
        self.assertEqual(found["samples"], {})
        self.assertIn("small:preflight: RuntimeError", " ".join(found["failures"]))
        self.assertIn("not this disposable profile cluster", " ".join(found["failures"]))
        connect.assert_called_once()
        self.assertEqual(connect.call_args.args[0], harness._admin_conninfo)
        server.assert_not_called()
        harness.create_database.assert_not_called()

    def test_a_later_preflight_failure_keeps_the_completed_tiers(self):
        from scripts.perf import run

        small = {"tier": "small", "fixture": {}, "samples": {"small:api:tags:ms": [1.0, 2.0, 3.0]},
                 "failures": [], "context": {}}
        real_run_tier = run.run_tier

        def run_tier(tier, **kwargs):
            return small if tier == "small" else real_run_tier(tier, **kwargs)

        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(run, "run_tier", side_effect=run_tier), \
                mock.patch.object(run, "verify_cluster", side_effect=OSError("connection refused")), \
                mock.patch.dict(os.environ, {"PRKS_PG_PROFILE_NONCE": "0" * 32}), \
                mock.patch.object(run, "emit_records") as emit, \
                mock.patch("tests.e2e.harness.AppServer") as server:
            output = Path(tmp, "result.json")
            code = run.main(["run", "--tiers", "small,medium", "--output", str(output)])
            data = json.loads(output.read_text())
        self.assertEqual(code, 1)
        self.assertFalse(data["complete"])
        self.assertIn("small:api:tags:ms", data["metrics"])
        self.assertIn("medium:preflight: OSError: connection refused", data["failures"])
        emit.assert_called_once()
        server.assert_not_called()


class ABTests(unittest.TestCase):
    def _trees(self, tmp: str, candidate_pins: str) -> tuple[Path, Path]:
        base, cand = Path(tmp, "base"), Path(tmp, "cand")
        for tree, text in ((base, "a==1\n"), (cand, candidate_pins)):
            tree.mkdir()
            (tree / "requirements.txt").write_text(text)
        return base, cand

    def test_both_sides_get_the_browser_option(self):
        from scripts.perf import run

        with tempfile.TemporaryDirectory() as tmp:
            base, cand = self._trees(tmp, "a==1\n")
            with mock.patch.object(run.subprocess, "run", return_value=mock.Mock(returncode=1)) as called, \
                    mock.patch.object(run, "_git", return_value="0" * 40):
                run.ab(base, cand, tier="small", rounds=1, repetitions=3, output=Path(tmp), browser=True)
            commands = [call.args[0] for call in called.call_args_list]
            self.assertEqual([call.kwargs["cwd"] for call in called.call_args_list], [base, cand])
            self.assertTrue(all("--browser" in command for command in commands))

    def test_commits_with_different_pins_are_refused(self):
        from scripts.perf import run

        with tempfile.TemporaryDirectory() as tmp:
            base, cand = self._trees(tmp, "a==2\n")
            with mock.patch.object(run.subprocess, "run") as called:
                status = run.ab(base, cand, tier="small", rounds=1, repetitions=3, output=Path(tmp))
            self.assertEqual(status, 2)
            called.assert_not_called()
            self.assertIn("requirements.txt", Path(tmp, "ab.md").read_text())


    def test_sides_with_different_workloads_are_refused(self):
        from scripts.perf import run

        older = {key: value for key, value in _result(BASE).items() if key != "protocol"}
        with tempfile.TemporaryDirectory() as tmp:
            base, cand = self._trees(tmp, "a==1\n")

            def fake(command, *, cwd, env, check):
                Path(command[command.index("--output") + 1]).write_text(
                    json.dumps(older if cwd == base else _result(BASE)))
                return mock.Mock(returncode=0)

            with mock.patch.object(run.subprocess, "run", side_effect=fake), \
                    mock.patch.object(run, "_git", return_value="0" * 40):
                status = run.ab(base, cand, tier="small", rounds=2, repetitions=3, output=Path(tmp))
            self.assertEqual(status, 2)
            self.assertIn("different workloads", Path(tmp, "ab.md").read_text())
            self.assertFalse(Path(tmp, "ab.json").exists())


class WorkloadTests(unittest.TestCase):
    def test_accept_refuses_one_tier_with_two_fixture_shapes(self):
        from scripts.perf import run

        older, newer = _result(BASE), _result(BASE)
        older["fixtures"]["small"] = {**older["fixtures"]["small"], "works": 120}
        with tempfile.TemporaryDirectory() as tmp:
            paths = [Path(tmp, name) for name in ("1.json", "2.json")]
            for path, data in zip(paths, (older, newer), strict=True):
                path.write_text(json.dumps(data))
            self.assertEqual(run.main(["accept", *map(str, paths)]), 2)

    def test_accept_refuses_results_of_an_older_protocol(self):
        from scripts.perf import run

        older = {key: value for key, value in _result(BASE).items() if key != "protocol"}
        self.assertEqual(results.protocol_of(older), 1)
        self.assertNotEqual(results.workload_of(older, "small"), results.workload_of(_result(BASE), "small"))
        with tempfile.TemporaryDirectory() as tmp:
            paths = [Path(tmp, name) for name in ("1.json", "2.json")]
            for path, data in zip(paths, (older, _result(BASE)), strict=True):
                path.write_text(json.dumps(data))
            self.assertEqual(run.main(["accept", *map(str, paths)]), 2)

    def test_a_record_and_a_baseline_carry_the_same_workload(self):
        data = _result(BASE)
        out = io.StringIO()
        results.emit_records(data, stream=out, environ=MASTER)
        title, _, message = out.getvalue().strip().removeprefix("::notice title=").partition("::")
        parsed = results.parse_records([{"title": title, "message": message}])
        self.assertEqual(parsed["small"]["workload"], results.baseline_from([data], "small", "")["workload"])
        bigger = _result(BASE)
        bigger["fixtures"]["small"] = {**bigger["fixtures"]["small"], "works": 120}
        self.assertNotEqual(results.workload(bigger["fixtures"]["small"], {}), parsed["small"]["workload"])

    def test_the_week_does_not_judge_a_tier_measured_with_another_workload(self):
        slow = _result({**BASE, "api:works_catalog:ms": 150.0})
        week = report.BenchWeek("https://github.com/o/r/actions/runs/1", "a" * 12, {
            "small": {"sha": "a" * 12, "complete": True, "workload": "other", "metrics": _stats(slow)}})
        from scripts.ci import ci_timing

        refs = ci_timing.fingerprints({"app:" + name: stat for name, stat in _stats(_result(BASE)).items()}, {})
        stored = {"h": {"app:small:api:works_catalog:ms": [90.0]}, "c": {"app:small:api:works_catalog:ms": 1}, "r": refs}
        part = report.perf_part([], {"perf": stored}, {}, {}, "2026-W50", week, _stats(_result(BASE)),
                                {"small": results.baseline_from([_result(BASE)], "small", "")["workload"]})
        self.assertTrue(any(line.startswith("Not judged: small") for line in part.lines))
        self.assertEqual(part.state["c"], {"app:small:api:works_catalog:ms": 1})
        self.assertEqual(part.notices, [])


    def test_context_metrics_keep_no_history(self):
        from scripts.ci import ci_timing

        workload = results.baseline_from([_result(BASE)], "small", "")["workload"]
        week = report.BenchWeek("https://github.com/o/r/actions/runs/1", "a" * 12, {
            "small": {"sha": "a" * 12, "complete": True, "workload": workload, "metrics": _stats(_result(BASE))}})
        refs = ci_timing.fingerprints({"app:" + name: stat for name, stat in _stats(_result(BASE)).items()}, {})
        part = report.perf_part([], {"perf": {"h": {}, "c": {}, "r": refs}}, {}, {}, "2026-W50", week,
                                _stats(_result(BASE)), {"small": workload})
        self.assertIn("app:small:api:works_catalog:ms", part.state["h"])
        self.assertFalse(any("calibration" in name or name.endswith(":kb") for name in part.state["h"]))


class ImportTrialTests(unittest.TestCase):
    def test_a_planted_import_slowdown_is_a_regression(self):
        from scripts.perf import run

        def trials(seconds: float) -> perf_signal.Stat:
            rec = run.Recorder("medium")
            clock = iter(value for trial in range(3) for value in (trial * 100.0, trial * 100.0 + seconds))
            created = {"created": [{"work_id": str(i)} for i in range(library.IMPORT_CHUNK)]}
            with mock.patch.object(run.library, "post", return_value=created) as post, \
                    mock.patch.object(run, "settle", return_value=0.0), \
                    mock.patch.object(run.time, "perf_counter", side_effect=lambda: next(clock)):
                run.import_trials(rec, "http://x")
            dois = {call.args[2]["text"].split("doi = {", 1)[1][:24] for call in post.call_args_list}
            self.assertEqual(len(dois), 3)
            stat = perf_signal.Stat.of(rec.samples["medium:jobs:import_500:ms"])
            assert stat is not None
            return stat

        baseline = perf_signal.Stat.of([2000.0, 2040.0, 1980.0])
        assert baseline is not None
        verdicts = results.compare({"medium:jobs:import_500:ms": trials(3.0)},
                                   {"medium:jobs:import_500:ms": baseline})
        self.assertEqual(verdicts["medium:jobs:import_500:ms"].status, perf_signal.REGRESSED)
        self.assertEqual(trials(2.0).n, 3)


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
