#!/usr/bin/env python3
"""CI timing for the weekly CI report: execution kinds, phases, shards, suites, regressions.

The weekly ``ci`` report of ``scheduled_report.py`` already reads each gate
workflow's runs and the jobs of a spread sample of them. This module turns
those job lists, with their step times, into timing, without new runs and
without logs:

- each sampled run's **execution kind**: full, affected, smoke, docs-only,
  deferred, cancelled, failed, incomplete, skipped or other;
- each job's **phases**: queue (created to started), setup, install, work
  and teardown, from its step names;
- **shard imbalance**: the slowest matrix shard over the median shard;
- **suites**: test counts and the slowest modules and tests, from the one
  timing record each test job of a master run writes (``timing_record.py``).

Only master runs that ran the full gate and passed are compared with the
accepted reference (``ci_perf_reference.json``): a pull request runs a plan,
so its runs are not equivalent. ``perf_signal.py`` judges each metric.

``python scripts/ci/ci_timing.py reference --since 2026-11-30`` builds a
candidate reference from GitHub (``GITHUB_TOKEN``, ``GITHUB_REPOSITORY``).
docs/performance-monitoring.md says when to accept one.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import statistics
import sys
from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci import perf_signal, review_gate, timing_record  # noqa: E402

REFERENCE = Path(__file__).with_name("ci_perf_reference.json")
REFERENCE_SCHEMA = "prks-ci-perf-reference/v1"
KINDS = ("full", "affected", "smoke", "docs-only", "deferred", "cancelled", "failed", "incomplete", "skipped",
         "nightly-unit", "other")
PHASES = ("queue", "setup", "install", "work", "teardown")
# Job families that run tests and write a timing record on master.
TEST_JOBS = frozenset({"Unit / API / contract tests", "PostgreSQL helpers", "E2E", "Packaged classic bundles"})
# The packaged gate runs one of these: every packaged test, or the smoke set.
PACKAGED_FULL = "Packaged classic bundles"
PACKAGED_SMOKE = "Packaged classic smoke"
# Annotation reads per workflow and report: the token's hourly budget is shared.
RECORD_READS = 60
# Master runs per workflow whose records are read, newest first.
RECORD_RUNS = 5
# Weekly medians the state keeps per metric.
HISTORY = 12
# A shard this far above the median shard is worth rebalancing.
SHARD_RATIO_HINT = 1.20
QUEUE_HINT_S = 60.0
INSTALL_SHARE_HINT = 0.20
# A workflow whose manual dispatch has test options: a step that runs only with every option
# at its default, in each test job of the family, and names the job's test processes.
# Without it ran, a run's options and workers are unknown.
DEFAULT_OPTIONS_STEPS = {
    "e2e-gate.yml": ("E2E", "Export exact test timings (manual full benchmark only, "),
    "e2e-classic-distribution-gate.yml": (PACKAGED_FULL, "Export packaged test timings (manual full benchmark only, "),
}
_STEP_WORKERS = " workers per shard)"
# A master Test Gate run measures coverage, and its tests run instrumented. The set-up may fail and leave the
# tests uninstrumented; the upload runs only after a set-up that passed, so it proves the instrumentation.
COVERAGE_STEPS = ("Measure coverage for SonarCloud on master CI's run", "Upload coverage data for SonarCloud")
TAIL = perf_signal.TAIL
# Metrics a slower runner moves as much as the code: they get the control ratio.
CONTROLLED = ("wall", "runner", "work")

_TEARDOWN = re.compile(r"^(Post |Complete job|Stop containers|Upload |Report .* to Mergify|Export |Summarize |Retain )")
_INSTALL = re.compile(r"^(Install |Ensure Chromium|Cache Playwright)")
_SETUP = re.compile(r"^(Set up |Initialize containers|Checkout|Resolve |Classify |Decide |Require |Record |"
                    r"Defer expensive tests)")


def _time(value: Any) -> datetime | None:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")) if value else None
    except ValueError:
        return None


def _seconds(start: Any, end: Any) -> float:
    a, b = _time(start), _time(end)
    return max(0.0, (b - a).total_seconds()) if a and b else 0.0


def phase_of(step: str) -> str:
    if _TEARDOWN.match(step):
        return "teardown"
    if _INSTALL.match(step):
        return "install"
    if _SETUP.match(step):
        return "setup"
    return "work"


def attempt_jobs(jobs: Sequence[Mapping[str, Any]], attempt: int) -> list[Mapping[str, Any]]:
    """The jobs one attempt ran itself: a re-run relists kept jobs with their old times."""
    seen: set[tuple[str, str, str]] = set()
    own: list[Mapping[str, Any]] = []
    for number in range(1, attempt + 1):
        listed = [job for job in jobs if int(job.get("run_attempt") or 1) == number]
        keys = {(str(job.get("name")), str(job.get("started_at")), str(job.get("completed_at"))) for job in listed}
        if number == attempt:
            own = [job for job in listed
                   if (str(job.get("name")), str(job.get("started_at")), str(job.get("completed_at"))) not in seen]
        seen |= keys
    return own


def ran(job: Mapping[str, Any]) -> bool:
    return job.get("conclusion") not in (None, "skipped") and bool(job.get("started_at"))


def job_phases(job: Mapping[str, Any]) -> dict[str, float]:
    phases = {name: 0.0 for name in PHASES}
    if not ran(job):
        return phases
    phases["queue"] = _seconds(job.get("created_at"), job.get("started_at"))
    steps = job.get("steps") or []
    for step in steps:
        phases[phase_of(str(step.get("name", "")))] += _seconds(step.get("started_at"), step.get("completed_at"))
    total = _seconds(job.get("started_at"), job.get("completed_at"))
    # Runner boot before the first step counts as setup.
    phases["setup"] += max(0.0, total - sum(phases[name] for name in PHASES if name != "queue"))
    return phases


def family(name: str) -> str:
    return review_gate.job_family(name)


def shard_spread(jobs: Iterable[Mapping[str, Any]]) -> dict[str, dict[str, Any]]:
    """Per matrix family: shard count, slowest and median duration, their ratio, the slowest shard."""
    shards: dict[str, list[tuple[float, str]]] = {}
    for job in jobs:
        name = str(job.get("name", ""))
        if not ran(job) or not re.search(r"\(\d+/\d+\)$", name):
            continue
        shards.setdefault(family(name), []).append(
            (_seconds(job.get("started_at"), job.get("completed_at")), name[len(family(name)):].strip(" ()")))
    found = {}
    for name, values in shards.items():
        if len(values) < 2:
            continue
        median = statistics.median(value for value, _ in values)
        slowest, label = max(values)
        found[name] = {"shards": len(values), "max": slowest, "median": median,
                       "ratio": slowest / median if median else None, "slowest": label}
    return found


def execution_kind(workflow: str, run: Mapping[str, Any], jobs: Sequence[Mapping[str, Any]], scope: str) -> str:
    """What the run's latest attempt did. ``scope`` is ``scheduled_report.run_scope`` of the run."""
    if run.get("status") != "completed":
        return "incomplete"
    attempt = int(run.get("run_attempt") or 1)
    own = attempt_jobs(jobs, attempt)
    conclusion = run.get("conclusion")
    if conclusion == "cancelled":
        return "cancelled"
    failed = [job for job in own if job.get("conclusion") not in (None, "success", "skipped", "neutral")]
    if failed and all(job.get("conclusion") == "failure"
                      and [step.get("name") for step in job.get("steps") or []
                           if step.get("conclusion") not in (None, "success", "skipped", "neutral")]
                      == [review_gate.DEFER_STEP] for job in failed):
        return "deferred"
    if conclusion in ("failure", "timed_out", "startup_failure"):
        return "failed"
    if conclusion != "success":
        return "other"
    if scope == "nightly-unit":
        return "nightly-unit"
    marks = review_gate.scope_marks([dict(job) for job in own])
    if review_gate.SCOPE_STEP in marks or review_gate.UNIT_DOCS_STEP in marks:
        return "docs-only"
    if review_gate.AFFECTED_STEP in marks:
        return "affected"
    families = {family(str(job.get("name"))) for job in own if ran(job)}
    if scope == "smoke" or (PACKAGED_SMOKE in families and PACKAGED_FULL not in families):
        return "smoke"
    if not any(ran(job) and family(str(job.get("name"))) not in review_gate.KEPT_JOBS for job in own):
        return "skipped"
    return "full"


Widths = tuple[tuple[str, int], ...]
#: Test processes per job: (job family or suite, count) pairs.
Workers = tuple[tuple[str, int], ...]


@dataclass(frozen=True)
class RunTiming:
    workflow: str
    run_id: int
    head_sha: str
    master: bool
    kind: str
    created: str
    wall: float | None
    runner: float
    phases: dict[str, float]
    shards: dict[str, dict[str, Any]]
    attempts: int
    rerun: float
    control: float = 0.0
    jobs: int = 0
    records: tuple[dict[str, Any], ...] = ()
    scope: str = ""
    defaults: bool = True
    #: Test processes per job, per job family or suite, as the run proves them; None when unknown.
    workers: Workers | None = None


def _named_workers(name: str) -> int | None:
    """The count in a step name that ends "<count> workers per shard)"."""
    if not name.endswith(_STEP_WORKERS):
        return None
    count = name[:-len(_STEP_WORKERS)].rpartition(" ")[2].lstrip("(")
    return int(count) if count.isdigit() else None


def _option_workers(workflow: str, jobs: Sequence[Mapping[str, Any]]) -> set[int] | None:
    """The worker counts the default-options steps name; None without the step in every test job."""
    name, prefix = DEFAULT_OPTIONS_STEPS[workflow]
    tests = [job for job in jobs if ran(job) and family(str(job.get("name"))) == name]
    found: set[int] = set()
    for job in tests:
        named = [count for item in job.get("steps") or []
                 if str(item.get("name") or "").startswith(prefix) and item.get("conclusion") == "success"
                 and (count := _named_workers(str(item.get("name")))) is not None]
        if not named:
            return None
        found.add(named[0])
    return found if tests else None


def _instrumented(job: Mapping[str, Any]) -> bool:
    """False when the job tried to measure coverage and the set-up did not pass."""
    steps = {str(step.get("name")): step.get("conclusion") for step in job.get("steps") or []}
    measure, upload = COVERAGE_STEPS
    if steps.get(measure) in (None, "skipped"):
        return True
    return steps.get(upload) == "success"


def default_options(workflow: str, jobs: Sequence[Mapping[str, Any]]) -> bool:
    """Positive evidence that the run used every test option's default; absent evidence is not."""
    families = {family(str(job.get("name"))) for job in jobs if ran(job)}
    # A packaged "compare" dispatch runs the smoke set beside the full shards.
    if PACKAGED_FULL in families and PACKAGED_SMOKE in families:
        return False
    if not all(_instrumented(job) for job in jobs if ran(job)):
        return False
    return workflow not in DEFAULT_OPTIONS_STEPS or _option_workers(workflow, jobs) is not None


def step_workers(workflow: str, jobs: Sequence[Mapping[str, Any]]) -> Workers | None:
    """Workers the job list proves: a workflow without test jobs has none; a test workflow
    proves them only with default-options steps. Otherwise the timing records must tell."""
    if not any(ran(job) and family(str(job.get("name"))) in TEST_JOBS for job in jobs):
        return ()
    if workflow not in DEFAULT_OPTIONS_STEPS:
        return None
    found = _option_workers(workflow, jobs)
    if found is None or len(found) != 1:
        return None
    return tuple((DEFAULT_OPTIONS_STEPS[workflow][0], count) for count in found)


def run_timing(workflow: str, run: Mapping[str, Any], jobs: Sequence[Mapping[str, Any]], *,
               kind: str, master: bool, scope: str = "") -> RunTiming:
    attempt = int(run.get("run_attempt") or 1)
    own = attempt_jobs(jobs, attempt)
    every = [job for number in range(1, attempt + 1) for job in attempt_jobs(jobs, number)]
    phases = {name: 0.0 for name in PHASES}
    for job in own:
        for name, value in job_phases(job).items():
            phases[name] += value
    ends = [_time(job.get("completed_at")) for job in own if ran(job)]
    start = _time(run.get("run_started_at") or run.get("created_at"))
    finished = max((end for end in ends if end), default=None)
    wall = (finished - start).total_seconds() if start and finished and finished > start else None
    runner = sum(_seconds(job.get("started_at"), job.get("completed_at")) for job in every if ran(job))
    rerun = sum(_seconds(job.get("started_at"), job.get("completed_at"))
                for number in range(2, attempt + 1) for job in attempt_jobs(jobs, number) if ran(job))
    return RunTiming(workflow, int(run["id"]), str(run.get("head_sha") or ""), master, kind,
                     str(run.get("created_at") or ""), wall, runner, phases, shard_spread(own), attempt, rerun,
                     control=phases["setup"] + phases["install"], jobs=sum(1 for job in own if ran(job)), scope=scope,
                     defaults=default_options(workflow, own), workers=step_workers(workflow, own))


def with_records(timing: RunTiming, records: Sequence[dict[str, Any]]) -> RunTiming:
    """Attach the run's records; only a complete set, read from every test job, is attached.

    Workers the job list did not prove come from the records: each suite and its processes per job.
    """
    workers = timing.workers
    if workers is None and records:
        workers = tuple(sorted({(str(record["suite"]), int(record.get("workers") or 1)) for record in records}))
    return RunTiming(**{**timing.__dict__, "records": tuple(records), "workers": workers})


def experimental(timing: RunTiming) -> bool:
    """A run with non-default test options (an E2E profile or pilot), which its records name."""
    return any(record.get("config") for record in timing.records)




def shard_widths(timing: RunTiming) -> Widths:
    """Each matrix family and its shard count: a manual dispatch may choose another width."""
    return tuple(sorted((name, int(spread["shards"])) for name, spread in timing.shards.items()))


def reference_widths(meta: Mapping[str, Any]) -> dict[str, Widths]:
    """The shard widths the reference was measured with, per workflow; none when unreadable."""
    try:
        return {str(workflow): tuple(sorted((str(name), int(count)) for name, count in widths))
                for workflow, widths in (meta.get("shards") or {}).items()}
    except (TypeError, ValueError, AttributeError):
        return {}


def reference_workers(meta: Mapping[str, Any]) -> dict[str, Workers]:
    """The test processes per job the reference was measured with, per workflow; none when unreadable.

    A workflow left out has an unknown configuration: none of its runs compare until a new reference.
    """
    try:
        return {str(workflow): tuple(sorted((str(name), int(count)) for name, count in pairs))
                for workflow, pairs in (meta.get("workers") or {}).items()}
    except (TypeError, ValueError, AttributeError):
        return {}


def reference_cohorts(meta: Mapping[str, Any]) -> dict[str, str]:
    """Per workflow, the creation time of the first run with the job structure the reference measured."""
    found = meta.get("cohorts")
    if not isinstance(found, Mapping):
        return {}
    return {str(workflow): str(moment) for workflow, moment in found.items()}


# --- metrics ---------------------------------------------------------------

def suite_name(record: Mapping[str, Any]) -> str:
    """The suite and, past one, its test processes per job: ``e2e-w3`` never compares with ``e2e``."""
    workers = int(record.get("workers") or 1)
    return str(record["suite"]) if workers == 1 else f"{record['suite']}-w{workers}"


def suite_totals(records: Iterable[Mapping[str, Any]]) -> dict[str, dict[str, float]]:
    """Per suite: tests and seconds summed over a run's shards."""
    totals: dict[str, dict[str, float]] = {}
    for record in records:
        entry = totals.setdefault(suite_name(record), {"tests": 0.0, "seconds": 0.0, "shards": 0.0})
        entry["tests"] += float(record["tests"])
        entry["seconds"] += float(record["seconds"])
        entry["shards"] += 1
    return totals


def run_metrics(timing: RunTiming) -> dict[str, float]:
    """One comparable run's metrics, keyed ``<workflow>:<metric>``."""
    found: dict[str, float] = {}
    key = timing.workflow
    if timing.wall is not None:
        found[f"{key}:wall"] = timing.wall
    found[f"{key}:runner"] = timing.runner
    for name in PHASES:
        found[f"{key}:{name}"] = timing.phases[name]
    found[f"{key}:control"] = timing.control
    for name, spread in timing.shards.items():
        if spread.get("ratio"):
            found[f"{key}:shards:{name}"] = float(spread["ratio"])
    for suite, totals in suite_totals(timing.records).items():
        found[f"{key}:suite:{suite}:tests"] = totals["tests"]
        if totals["tests"]:
            found[f"{key}:suite:{suite}:ms_per_test"] = 1000 * totals["seconds"] / totals["tests"]
            # The control of exactly the runs that gave this suite a sample.
            found[f"{key}:suite:{suite}:control"] = timing.control
    return found


def collect(timings: Iterable[RunTiming]) -> dict[str, list[float]]:
    samples: dict[str, list[float]] = {}
    for timing in timings:
        for metric, value in run_metrics(timing).items():
            samples.setdefault(metric, []).append(value)
    return samples


def candidates(timings: Iterable[RunTiming]) -> list[RunTiming]:
    """Master runs that ran the full gate in one attempt, passed, and show default options.

    A re-run of failed jobs measures only those jobs, and a manual dispatch may
    choose a pilot or profile option: neither is the reference's configuration.
    """
    return [timing for timing in timings if timing.master and timing.kind == "full"
            and timing.attempts == 1 and timing.defaults and not experimental(timing)]


def comparable(timings: Iterable[RunTiming], widths: Mapping[str, Widths],
               workers: Mapping[str, Workers] | None = None,
               cohorts: Mapping[str, str] | None = None) -> list[RunTiming]:
    """The candidates measured with the reference's shard widths and, with ``workers``, its proven workers.

    A run whose workers are unknown never compares: the default-options input names a policy,
    not the worker count it had when the reference was measured. A run created before its
    workflow's cohort had another job structure, which widths and workers do not show.
    """
    cohorts = cohorts or {}
    return [timing for timing in candidates(timings)
            if timing.workflow in widths and shard_widths(timing) == widths[timing.workflow]
            and (workers is None or (timing.workflow in workers and timing.workers == workers[timing.workflow]))
            and timing.created >= cohorts.get(timing.workflow, "")]


def usual_widths(timings: Iterable[RunTiming]) -> dict[str, Widths]:
    """Each workflow's most common shard widths among the candidates; a tie leaves the workflow out."""
    counts: dict[str, Counter[Widths]] = {}
    for timing in candidates(timings):
        counts.setdefault(timing.workflow, Counter())[shard_widths(timing)] += 1
    found: dict[str, Widths] = {}
    for workflow, seen in counts.items():
        ranked = seen.most_common()
        if len(ranked) == 1 or ranked[0][1] > ranked[1][1]:
            found[workflow] = ranked[0][0]
    return found


def usual_configurations(timings: Iterable[RunTiming]) -> dict[str, tuple[Widths, Workers]]:
    """Each workflow's most common widths and workers among candidates with proven workers.

    A tie leaves the workflow out: a reference never mixes two configurations.
    """
    counts: dict[str, Counter[tuple[Widths, Workers]]] = {}
    for timing in candidates(timings):
        if timing.workers is not None:
            counts.setdefault(timing.workflow, Counter())[(shard_widths(timing), timing.workers)] += 1
    found: dict[str, tuple[Widths, Workers]] = {}
    for workflow, seen in counts.items():
        ranked = seen.most_common()
        if len(ranked) == 1 or ranked[0][1] > ranked[1][1]:
            found[workflow] = ranked[0][0]
    return found


def judged(metric: str) -> bool:
    """Counts are context. Queue time is the runner pool's. Setup and install make up the control,
    which tells a slow runner from slow code, so they are context too."""
    tail = metric.rsplit(":", 1)[-1]
    return tail not in ("tests", "control", "queue", "setup", "install")


@dataclass(frozen=True)
class Verdicts:
    current: dict[str, perf_signal.Stat]
    assessments: dict[str, perf_signal.Assessment]


def assess_week(samples: Mapping[str, Sequence[float]], reference: Mapping[str, perf_signal.Stat],
                history: Mapping[str, Sequence[float | None]], expected: Iterable[str] = ()) -> Verdicts:
    """Each judged metric's verdict. ``expected`` are metrics that must be present: absent is missing."""
    current = {metric: stat for metric, values in samples.items() if (stat := perf_signal.Stat.of(values))}
    assessments: dict[str, perf_signal.Assessment] = {}
    for metric in sorted(set(samples) | set(reference) | set(expected)):
        if not judged(metric):
            continue
        workflow, _, name = metric.partition(":")
        control = None
        if name in CONTROLLED or name.endswith(":ms_per_test"):
            key = f"{workflow}:control"
            suite = f"{metric.rsplit(':', 1)[0]}:control"
            if name.endswith(":ms_per_test") and suite in current and suite in reference:
                key = suite
            now, ref = current.get(key), reference.get(key)
            if now and ref and ref.median > 0:
                control = now.median / ref.median
        assessments[metric] = perf_signal.assess(current.get(metric), reference.get(metric),
                                                 history.get(metric, ()), control=control)
        tail = perf_signal.assess_tail(current.get(metric), reference.get(metric), control=control)
        if tail is not None:
            assessments[f"{metric}{TAIL}"] = tail
    return Verdicts(current, assessments)


# --- state and reference ---------------------------------------------------

def load_reference(path: Path = REFERENCE) -> tuple[dict[str, perf_signal.Stat], dict[str, Any]]:
    """The accepted reference's metrics and its description; none when absent or unreadable."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("schema") != REFERENCE_SCHEMA:
            return {}, {"note": "unknown reference schema"}
        metrics = {str(name): perf_signal.Stat.from_json(stat) for name, stat in data["metrics"].items()}
    except FileNotFoundError:
        return {}, {"note": "no reference file"}
    except (ValueError, KeyError, TypeError, AttributeError):
        return {}, {"note": "unreadable reference file"}
    return metrics, {key: value for key, value in data.items() if key != "metrics"}


#: A workflow enters a reference only with this many comparable runs.
REFERENCE_RUNS = 3


def build_reference(timings: Iterable[RunTiming], *, since: str, until: str, note: str = "",
                    cohorts: Mapping[str, str] | None = None) -> dict[str, Any]:
    """``cohorts`` maps a workflow to the creation time of its first run with the current job structure:
    widths and workers do not show a new job or step, so earlier runs never join the median."""
    cohorts = cohorts or {}
    timings = [timing for timing in timings if timing.created >= cohorts.get(timing.workflow, "")]
    configurations = usual_configurations(timings)
    counts = Counter(timing.workflow for timing in comparable(
        timings, {workflow: found[0] for workflow, found in configurations.items()},
        {workflow: found[1] for workflow, found in configurations.items()}))
    configurations = {workflow: found for workflow, found in configurations.items()
                      if counts[workflow] >= REFERENCE_RUNS}
    widths = {workflow: found[0] for workflow, found in configurations.items()}
    workers = {workflow: found[1] for workflow, found in configurations.items()}
    chosen = comparable(timings, widths, workers)
    samples = collect(chosen)
    runs: dict[str, list[int]] = {}
    for timing in chosen:
        runs.setdefault(timing.workflow, []).append(timing.run_id)
    return {
        "schema": REFERENCE_SCHEMA,
        "accepted": datetime.now(UTC).strftime("%Y-%m-%d"),
        "window": {"since": since, "until": until},
        "configuration": "master full-gate runs that passed (workflow_dispatch by master-ci.yml); "
                         "GitHub-hosted ubuntu runners as each workflow names them",
        "note": note,
        **({"cohorts": dict(sorted(cohorts.items()))} if cohorts else {}),
        "runs": {workflow: sorted(ids) for workflow, ids in sorted(runs.items())},
        "shards": {workflow: [list(width) for width in found] for workflow, found in sorted(widths.items())},
        "workers": {workflow: [list(pair) for pair in found] for workflow, found in sorted(workers.items())},
        "shas": sorted({timing.head_sha[:12] for timing in chosen}),
        "metrics": {metric: stat.to_json() for metric, values in sorted(samples.items())
                    if (stat := perf_signal.Stat.of(values))},
    }


#: Verdicts whose measurement may train drift: enough samples on a runner like the reference's.
_ELIGIBLE = frozenset({perf_signal.OK, perf_signal.IMPROVED, perf_signal.REGRESSED, perf_signal.DRIFTING})


def scope_of(metric: str) -> str:
    """The part of the reference a metric belongs to: its workflow, or ``app:<tier>`` for a benchmark tier."""
    head, _, rest = metric.partition(":")
    return f"{head}:{rest.split(':', 1)[0]}" if head == "app" else head


def fingerprints(reference: Mapping[str, perf_signal.Stat], meta: Mapping[str, Any]) -> dict[str, str]:
    """Per scope, a digest of the accepted reference: its metrics and the configuration they were measured in."""
    found: dict[str, str] = {}
    for scope in sorted({scope_of(metric) for metric in reference}):
        payload = {"m": {metric: stat.to_json() for metric, stat in sorted(reference.items()) if scope_of(metric) == scope},
                   "shards": (meta.get("shards") or {}).get(scope), "workers": (meta.get("workers") or {}).get(scope)}
        found[scope] = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()[:12]
    return found


def _week_index(period: str) -> int | None:
    try:
        year, week = period.split("-W")
        return date.fromisocalendar(int(year), int(week), 1).toordinal() // 7
    except (ValueError, TypeError, AttributeError):
        return None


@dataclass(frozen=True)
class State:
    history: dict[str, list[float | None]]
    counts: dict[str, int]
    #: Scopes whose accepted reference changed: their history and findings start over.
    superseded: tuple[str, ...] = ()
    #: The fingerprints of the references the state was measured against.
    refs: dict[str, str] = field(default_factory=dict)
    #: Weeks in a row that a benchmark tier was not fully judged.
    unjudged: dict[str, int] = field(default_factory=dict)


#: The benchmark tiers of every weekly run. The large tier runs once a month.
WEEKLY_TIERS = ("small", "medium")


def read_state(data: Any, period: str = "", refs: Mapping[str, str] | None = None) -> State:
    """History and finding counts from the report's state block; anything malformed starts over.

    A report for the period the state already holds starts from the state before
    that period, so publishing one week twice advances nothing twice. A week
    with no published report is a gap in the history, never an adjacent point,
    and it ends the unjudged weeks in a row of a tier that every week measures.
    A scope measured against another accepted reference (``refs``) starts over:
    its old findings are neither confirmed nor resolved by the new comparison.
    """
    try:
        stored_period = str((data or {}).get("p") or "")
        if period and stored_period == period:
            data = (data or {}).get("b") or {}
        history = {str(metric): [None if value is None else float(value) for value in values][-HISTORY:]
                   for metric, values in (data or {}).get("h", {}).items()}
        counts = {str(metric): int(value) for metric, value in (data or {}).get("c", {}).items() if int(value) > 0}
        unjudged = {str(tier): int(weeks) for tier, weeks in ((data or {}).get("u") or {}).items() if int(weeks) > 0}
        stored_refs = {str(scope): str(value) for scope, value in ((data or {}).get("r") or {}).items()}
    except (ValueError, TypeError, AttributeError):
        return State({}, {})
    now, then = _week_index(period), _week_index(stored_period)
    if now is not None and then is not None and now - then > 1:
        skipped = min(now - then - 1, HISTORY)
        history = {metric: (values + [None] * skipped)[-HISTORY:] for metric, values in history.items()}
        unjudged = {tier: weeks for tier, weeks in unjudged.items() if tier not in WEEKLY_TIERS}
    superseded: tuple[str, ...] = ()
    if refs is not None:
        stale = {scope_of(metric) for metric in (*history, *counts)} - {
            scope for scope, digest in refs.items() if stored_refs.get(scope) == digest}
        superseded = tuple(sorted(stale))
        history = {metric: values for metric, values in history.items() if scope_of(metric) not in stale}
        counts = {metric: count for metric, count in counts.items() if scope_of(metric) not in stale}
    return State(history, counts, superseded, stored_refs, unjudged)


def keep_unmeasured(counts: Mapping[str, int], latest: Mapping[str, int],
                    assessments: Mapping[str, perf_signal.Assessment]) -> dict[str, int]:
    """A repeated report of a period keeps the period's last count of each metric it could not measure.

    Without that, a repeat that cannot read a metric would rewind a confirmed finding to its count before the period.
    """
    kept = dict(counts)
    for metric in set(counts) | set(latest):
        verdict = assessments.get(metric)
        if verdict is not None and verdict.status not in perf_signal.UNKNOWN:
            continue
        if metric in latest:
            kept[metric] = latest[metric]
        else:
            kept.pop(metric, None)
    return dict(sorted(kept.items()))


def compact_state(state: Mapping[str, Any]) -> dict[str, Any]:
    """The state with each history cut to the points drift detection reads; counts and periods stay."""
    keep = perf_signal.DEFAULT_POLICY.drift_points - 1
    compact = dict(state)
    compact["h"] = {metric: values[-keep:] for metric, values in (state.get("h") or {}).items()}
    if isinstance(state.get("b"), dict):
        compact["b"] = {**state["b"], "h": {metric: values[-keep:] for metric, values in (state["b"].get("h") or {}).items()}}
    return compact


def next_state(history: Mapping[str, Sequence[float | None]], current: Mapping[str, perf_signal.Stat],
               counts: Mapping[str, int], assessments: Mapping[str, perf_signal.Assessment] | None = None,
               *, period: str = "", before: Mapping[str, int] | None = None,
               notified: Iterable[str] = (), refs: Mapping[str, str] | None = None,
               unjudged: Mapping[str, int] | None = None, unjudged_before: Mapping[str, int] | None = None) -> dict[str, Any]:
    """The state for the next report. A metric whose week was not eligible gets a gap, never a point.

    So does a kept metric with no verdict at all: its reference was unavailable this week.
    ``unjudged`` counts each benchmark tier's weeks in a row without a full judgement.
    """
    merged: dict[str, list[float | None]] = {metric: list(values) for metric, values in history.items()}
    for metric, values in merged.items():
        if metric not in current and metric not in (assessments or {}):
            values.append(None)
    for metric in sorted(set(current) | set(assessments or {})):
        verdict = (assessments or {}).get(metric)
        usable = metric in current and (verdict is None or verdict.status in _ELIGIBLE)
        merged.setdefault(metric, []).append(round(current[metric].median, 3) if usable else None)
    trimmed = {metric: values[-HISTORY:] for metric, values in sorted(merged.items())
               if any(value is not None for value in values[-HISTORY:])}
    state: dict[str, Any] = {"h": trimmed, "c": dict(sorted(counts.items()))}
    if refs is not None:
        state["r"] = dict(sorted(refs.items()))
    state["u"] = dict(sorted((unjudged or {}).items()))
    if period:
        state["p"] = period
        state["n"] = sorted(set(notified))
        state["b"] = {"h": {metric: list(values) for metric, values in sorted(history.items())},
                      "c": dict(sorted((before or {}).items())),
                      "u": dict(sorted((unjudged_before or {}).items()))}
        if refs is not None:
            state["b"]["r"] = dict(sorted(refs.items()))
    return state


# --- review-aware CI -------------------------------------------------------

def review_attempts(workflow: str, run: Mapping[str, Any], jobs: Sequence[Mapping[str, Any]]) -> list[review_gate.Attempt]:
    """``review_gate.Attempt`` rows from a run's already-read jobs (``filter=all`` lists every attempt)."""
    found = []
    path = f".github/workflows/{workflow}"
    prs = run.get("pull_requests") or []
    for number in range(1, int(run.get("run_attempt") or 1) + 1):
        own = [dict(job) for job in attempt_jobs(jobs, number)]
        starts = [t for t in (_time(job.get("started_at")) for job in own) if t]
        ends = [t for t in (_time(job.get("completed_at")) for job in own) if t]
        gate = [job for job in own if job.get("name") == review_gate.GATE_JOB]
        found.append(review_gate.Attempt(
            workflow=path, run_id=int(run["id"]), pr=prs[0].get("number") if prs else None,
            head_sha=str(run.get("head_sha") or ""), attempt=number,
            created=_time(run.get("created_at")) or datetime.now(UTC),
            started=min(starts) if starts else None, finished=max(ends) if ends else None,
            conclusion=run.get("conclusion") if number == int(run.get("run_attempt") or 1) else None,
            gate=review_gate.classify_attempt(own),
            minutes=sum(review_gate.job_minutes(job) for job in own),
            gate_minutes=sum(review_gate.job_minutes(job) for job in gate),
            kept_minutes=sum(review_gate.job_minutes(job) for job in own
                             if family(str(job.get("name"))) in review_gate.KEPT_JOBS),
            executed=frozenset(family(str(job.get("name"))) for job in own if ran(job)),
            skipped=frozenset(family(str(job.get("name"))) for job in own if job.get("conclusion") == "skipped"),
            marks=review_gate.scope_marks(own),
            failed_alone=review_gate.failed_beyond_deferral(own) is not None,
        ))
    return found


# --- report ----------------------------------------------------------------

@dataclass
class WeekTiming:
    workflow: str
    sampled: list[RunTiming] = field(default_factory=list)
    master: list[RunTiming] = field(default_factory=list)
    # The master runs the report judges: comparable, and inside the judged week.
    judged: list[RunTiming] = field(default_factory=list)
    # Master runs of the week (any result), and the runner-minutes they used.
    master_runs: int = 0
    master_minutes: float = 0.0
    missing_records: int = 0
    notes: list[str] = field(default_factory=list)


def _m(seconds: float | None) -> str:
    return "-" if seconds is None else f"{seconds / 60:,.1f}"


def _median(values: Iterable[float | None]) -> float | None:
    found = [value for value in values if value is not None]
    return statistics.median(found) if found else None


def _short(metric: str) -> str:
    return metric.replace(".yml", "")


def kind_rows(weeks: Sequence[WeekTiming]) -> list[str]:
    shown = [kind for kind in KINDS if any(timing.kind == kind for week in weeks for timing in week.sampled)]
    lines = [f"| Workflow (sampled runs) | {' | '.join(shown)} | Full: wall min | Full: runner-min | Reruns |",
             "| --- |" + " ---: |" * (len(shown) + 3)]
    for week in weeks:
        counts = [sum(1 for timing in week.sampled if timing.kind == kind) for kind in shown]
        full = [timing for timing in week.sampled if timing.kind == "full"]
        reruns = sum(1 for timing in week.sampled if timing.attempts > 1)
        lines.append(f"| {week.workflow} | {' | '.join(map(str, counts))} | "
                     f"{_m(_median(timing.wall for timing in full))} | "
                     f"{_m(_median(timing.runner for timing in full))} | {reruns} |")
    return lines


def phase_rows(weeks: Sequence[WeekTiming]) -> list[str]:
    lines = ["| Workflow (master full runs) | Runs | Wall | Runner | " + " | ".join(p.capitalize() for p in PHASES)
             + " | Slowest shard / median |", "| --- |" + " ---: |" * (len(PHASES) + 4)]
    for week in weeks:
        chosen = week.judged
        if not chosen:
            lines.append(f"| {week.workflow} | 0 | missing |" + " - |" * (len(PHASES) + 2))
            continue
        spreads = []
        for name in sorted({name for timing in chosen for name in timing.shards}):
            ratio = _median(timing.shards[name]["ratio"] for timing in chosen if name in timing.shards)
            if ratio:
                spreads.append(f"{name} {ratio:.2f}")
        phases = [_m(_median(timing.phases[p] for timing in chosen)) for p in PHASES]
        lines.append(f"| {week.workflow} | {len(chosen)} | {_m(_median(t.wall for t in chosen))} | "
                     f"{_m(_median(t.runner for t in chosen))} | {' | '.join(phases)} | {'; '.join(spreads) or '-'} |")
    return lines


def suite_rows(weeks: Sequence[WeekTiming], reference: Mapping[str, perf_signal.Stat]) -> list[str]:
    lines = ["| Suite | Runs | Tests (ref) | Seconds | ms per test (ref) |", "| --- | ---: | ---: | ---: | ---: |"]
    tops: dict[str, dict[str, list[float]]] = {"modules": {}, "cases": {}}
    for week in weeks:
        chosen = [timing for timing in week.judged if timing.records]
        suites = sorted({suite_name(record) for timing in chosen for record in timing.records})
        for suite in suites:
            per_run = [suite_totals(timing.records)[suite] for timing in chosen if suite in suite_totals(timing.records)]
            tests = _median(entry["tests"] for entry in per_run)
            seconds = _median(entry["seconds"] for entry in per_run)
            per_test = _median(1000 * entry["seconds"] / entry["tests"] for entry in per_run if entry["tests"])
            ref_tests = reference.get(f"{week.workflow}:suite:{suite}:tests")
            ref_ms = reference.get(f"{week.workflow}:suite:{suite}:ms_per_test")
            lines.append(f"| {_short(week.workflow)} {suite} | {len(per_run)} | "
                         f"{tests:,.0f} ({'-' if ref_tests is None else f'{ref_tests.median:,.0f}'}) | "
                         f"{0 if seconds is None else seconds:,.0f} | "
                         f"{'-' if per_test is None else f'{per_test:,.0f}'} "
                         f"({'-' if ref_ms is None else f'{ref_ms.median:,.0f}'}) |")
        newest = max(chosen, key=lambda timing: timing.created, default=None)
        for record in newest.records if newest else ():
            for key in ("modules", "cases"):
                for name, value in record[key]:
                    tops[key].setdefault(f"{suite_name(record)} {name}", []).append(value)
    if len(lines) == 2:
        lines.append("| no timing records | - | - | - | - |")
    for key, title in (("modules", "Slowest modules"), ("cases", "Slowest tests")):
        ranked = sorted(((max(values), name) for name, values in tops[key].items()), reverse=True)[:8]
        if ranked:
            lines += ["", f"{title} (newest master run, seconds): "
                      + "; ".join(f"`{_cell(name)}` {value:,.0f}" for value, name in ranked)]
    return lines


_UNSAFE = re.compile(r"[^A-Za-z0-9 _.,:;/@#+=()\[\]{}*~'!?$%&^-]")


def _cell(text: str) -> str:
    return _UNSAFE.sub("?", text)[:100]


def contributor_rows(weeks: Sequence[WeekTiming], runs: Mapping[str, int]) -> list[str]:
    """Runner-minutes per job family, scaled from each workflow's sample to its week of runs."""
    minutes: dict[str, float] = {}
    for week in weeks:
        if not week.sampled:
            continue
        scale = runs.get(week.workflow, len(week.sampled)) / len(week.sampled)
        for timing in week.sampled:
            for name, value in timing.phases.items():
                if name != "queue":
                    minutes[f"{week.workflow} {name}"] = minutes.get(f"{week.workflow} {name}", 0.0) + value * scale / 60
    total = sum(minutes.values())
    ranked = sorted(minutes.items(), key=lambda item: -item[1])[:8]
    if not ranked or not total:
        return []
    return ["Largest runner-minute contributors (est. per week): "
            + "; ".join(f"{_short(name)} {value:,.0f} ({value / total:.0%})" for name, value in ranked)]


def review_line(summary: Mapping[str, Any] | None, read_runs: int) -> list[str]:
    if not summary or not summary.get("attempts"):
        return ["Review-aware CI: no pull request run of a gated workflow was read."]
    def value(key: str) -> str:
        found = summary.get(key)
        return "unknown" if found is None else str(found)
    return [f"Review-aware CI (from {read_runs} read pull request runs): {value('deferred')} deferred attempts, "
            f"{value('superseded_deferred_runs')} runs avoided, est. {value('estimated_saved_runner_minutes')} "
            f"runner-min saved, gate overhead {value('gate_overhead_minutes')} min, "
            f"median resume wait {value('median_resume_wait_minutes')} min, "
            f"{value('deferred_again_after_resume')} deferred again after a resume."]


def packaged_line(week: WeekTiming | None, escapes: Sequence[str]) -> list[str]:
    if week is None:
        return []
    prs = [timing for timing in week.sampled if not timing.master]
    smoke = sum(1 for timing in prs if timing.kind == "smoke")
    full = sum(1 for timing in prs if timing.kind == "full")
    line = (f"Packaged E2E (sampled pull request runs): {smoke} smoke, {full} full, "
            f"{sum(1 for timing in prs if timing.kind == 'docs-only')} docs-only. ")
    line += (f"Master full packaged runs that failed (possible smoke escapes): {', '.join(escapes)}."
             if escapes else "No master full packaged run failed this week.")
    return [line]


def nightly_line(weeks: Sequence[WeekTiming]) -> list[str]:
    parts = [f"{_short(week.workflow)} {week.master_runs} runs {week.master_minutes:,.0f} min"
             for week in weeks if week.master_runs]
    total = sum(week.master_minutes for week in weeks)
    if not parts:
        return ["Master (nightly) validation: no master run this week."]
    return [f"Master (nightly) validation, coverage included: {total:,.0f} runner-min. " + "; ".join(parts) + "."]


def _tail_of(stat: perf_signal.Stat | None) -> perf_signal.Stat | None:
    return None if stat is None or stat.p90 is None else perf_signal.Stat(stat.n, stat.p90, 0.0)


def finding_rows(findings: Sequence[perf_signal.Finding], verdicts: Verdicts,
                 reference: Mapping[str, perf_signal.Stat]) -> list[str]:
    lines = ["| Stage | Metric | Now | Reference | Change | Band | Note |", "| --- | --- | ---: | ---: | ---: | ---: | --- |"]
    order = {perf_signal.CONFIRMED: 0, perf_signal.PERSISTENT: 1, perf_signal.SUSPECTED: 2,
             perf_signal.UNVERIFIED: 3, perf_signal.RESOLVED: 4}
    for finding in sorted(findings, key=lambda f: (order.get(f.stage, 9), f.metric)):
        base = finding.metric.removesuffix(TAIL)
        now, ref, verdict = verdicts.current.get(base), reference.get(base), finding.assessment
        if base != finding.metric:
            now, ref = _tail_of(now), _tail_of(ref)
        change = "-" if verdict.ratio is None else f"{verdict.ratio - 1:+.0%}"
        band = "-" if verdict.band is None else f"±{verdict.band:.0%}"
        lines.append(f"| {finding.stage} ({verdict.status}) | `{_short(finding.metric)}` | "
                     f"{'-' if now is None else f'{now.median:,.1f}'} | {'-' if ref is None else f'{ref.median:,.1f}'} | "
                     f"{change} | {band} | {_cell(verdict.note) or '-'} |")
    return lines if len(lines) > 2 else []


def recommendations(weeks: Sequence[WeekTiming], findings: Sequence[perf_signal.Finding]) -> list[str]:
    found: list[str] = []
    for finding in findings:
        if finding.stage in (perf_signal.CONFIRMED, perf_signal.PERSISTENT):
            found.append(f"Investigate `{_short(finding.metric)}` with a same-runner A/B "
                         "(performance monitoring guide in docs).")
    for week in weeks:
        chosen = candidates(week.master)
        for name in sorted({name for timing in chosen for name in timing.shards}):
            ratio = _median(timing.shards[name]["ratio"] for timing in chosen if name in timing.shards)
            if ratio and ratio >= SHARD_RATIO_HINT:
                found.append(f"Rebalance `{name}` shards in {_short(week.workflow)}: the slowest shard is "
                             f"{ratio - 1:.0%} above the median.")
        jobs = [timing for timing in week.sampled if timing.kind == "full"]
        queue = _median(timing.phases["queue"] / timing.jobs for timing in jobs if timing.jobs)
        if queue and queue >= QUEUE_HINT_S:
            found.append(f"{_short(week.workflow)} jobs wait {queue:.0f} s for a runner (median of full runs).")
        runner = sum(timing.runner for timing in jobs)
        install = sum(timing.phases["install"] for timing in jobs)
        if runner and install / runner >= INSTALL_SHARE_HINT:
            found.append(f"{_short(week.workflow)} spends {install / runner:.0%} of full-run runner time installing.")
    return found[:6]


def render(weeks: Sequence[WeekTiming], verdicts: Verdicts, findings: Sequence[perf_signal.Finding],
           reference: Mapping[str, perf_signal.Stat], reference_meta: Mapping[str, Any], runs: Mapping[str, int],
           review: Mapping[str, Any] | None, review_runs: int, escapes: Sequence[str]) -> list[str]:
    accepted = reference_meta.get("accepted") or "never"
    note = f" ({_cell(reference_meta['note'])})" if reference_meta.get("note") else ""
    lines = ["", "#### CI timing", "",
             f"Reference baseline: `scripts/ci/ci_perf_reference.json`, accepted {accepted}{note}. "
             "Only master full-gate runs that passed are compared with it.", "",
             *kind_rows(weeks), "", *phase_rows(weeks), "", *suite_rows(weeks, reference), ""]
    lines += contributor_rows(weeks, runs)
    lines += ["", *review_line(review, review_runs), "",
              *packaged_line(next((w for w in weeks if w.workflow == "e2e-classic-distribution-gate.yml"), None),
                             escapes), "", *nightly_line(weeks)]
    missing = [f"{_short(week.workflow)}: {week.missing_records} test jobs without a timing record"
               for week in weeks if week.missing_records]
    missing += [f"{_short(week.workflow)}: {note}" for week in weeks for note in week.notes]
    if missing:
        lines += ["", "Missing or unreliable measurements: " + "; ".join(missing) + "."]
    rows = finding_rows(findings, verdicts, reference)
    if rows:
        lines += ["", *rows]
    advice = recommendations(weeks, findings)
    if advice:
        lines += ["", "Recommendations:", *[f"- {item}" for item in advice]]
    return lines


# --- command line ----------------------------------------------------------

def _cohort(value: str) -> tuple[str, str]:
    """``WORKFLOW=TIME``, normalized to a run's ``created_at`` form so the comparison is exact."""
    workflow, _, moment = value.partition("=")
    try:
        when = datetime.fromisoformat(moment.replace("Z", "+00:00"))
    except ValueError:
        when = None
    if not workflow.endswith(".yml") or when is None or when.tzinfo is None:
        raise argparse.ArgumentTypeError("expected WORKFLOW.yml=TIME with a UTC offset, as e2e-gate.yml=2026-12-09T16:36:38Z")
    return workflow, when.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    ref = sub.add_parser("reference", help="print a candidate reference from master runs since a date")
    ref.add_argument("--since", required=True, help="ISO date: first day of the window")
    ref.add_argument("--until", default=None, help="ISO date: end of the window (default now)")
    ref.add_argument("--note", default="")
    ref.add_argument("--cohort", action="append", default=[], type=_cohort, metavar="WORKFLOW=TIME",
                     help="only runs of WORKFLOW created at or after TIME (UTC, as 2026-12-09T16:37:00Z)")
    args = parser.parse_args(argv)
    from scripts.ci import scheduled_report

    repo = os.environ["GITHUB_REPOSITORY"]
    client = scheduled_report.GitHubClient(os.environ["GITHUB_TOKEN"], repo,
                                           os.environ.get("GITHUB_API_URL", "https://api.github.com"))
    since = datetime.fromisoformat(args.since).replace(tzinfo=UTC)
    until = datetime.fromisoformat(args.until).replace(tzinfo=UTC) if args.until else datetime.now(UTC)
    timings = scheduled_report.master_timings(client, repo, since, until)
    cohorts = dict(args.cohort)
    json.dump(build_reference(timings, since=since.strftime("%Y-%m-%d"), until=until.strftime("%Y-%m-%d"),
                              note=args.note, cohorts=cohorts), sys.stdout, indent=1, sort_keys=True)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
