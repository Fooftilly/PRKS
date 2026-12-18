#!/usr/bin/env python3
"""Build the CI statistics dashboard from a checkout of the ci-stats branch.

``build --data DIR --out SITE`` reads the last ``--days`` days of
``runs/`` and ``rollups/`` (``scripts/ci/ci_stats.py``) and writes
``SITE/index.html``, ``SITE/app.js``, ``SITE/style.css`` and ``SITE/data.json``. The page draws every view from
``data.json`` and needs no server. ``scripts/ci/ci_changes.json`` lists the
dated CI changes that every view marks.

Usage::

    python scripts/ci/ci_stats_site.py build --data DIR --out SITE [--days 90]
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import shutil
import statistics
import sys
from collections import Counter, defaultdict
from collections.abc import Collection, Iterable, Mapping, Sequence
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci.ci_stats import RETAIN_DAYS  # noqa: E402
from scripts.ci.scheduled_report import CI_WORKFLOWS  # noqa: E402

SITE = Path(__file__).with_name("ci_stats_site")
CHANGES = Path(__file__).with_name("ci_changes.json")
SCHEMA = "prks-ci-stats-site/v1"
# Class groups for the runner-minute view: three series, so color stays readable.
USEFUL = ("passed",)
WASTE = ("superseded", "cancelled", "deferred", "unread", "other")
FAILURES = ("failed", "flaky", "infrastructure", "regression")
PLAN_KINDS = ("full", "affected", "docs-only")
# Conclusions of a gate run that ran to its end.
ENDED = ("success", "failure", "timed_out", "startup_failure")
RECENT_DAYS = 7
# The gate runs of one push start within this time of each other.
PUSH_SPREAD = timedelta(minutes=10)
# Classes that say nothing of when the push was tested, or that are unknown.
UNCOUNTED = frozenset({None, "unread", "deferred", "superseded", "cancelled"})
QUEUE_DAYS = 14


def _time(value: Any) -> datetime | None:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")) if value else None
    except ValueError:
        return None


def _percentile(values: Sequence[float], share: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, math.ceil(share * len(ordered)) - 1)]


def read_days(data: Path, days: Sequence[date]) -> tuple[dict[date, dict[str, Any]], dict[date, list[dict[str, Any]]]]:
    rollups: dict[date, dict[str, Any]] = {}
    runs: dict[date, list[dict[str, Any]]] = {}
    for day in days:
        folder = f"{day:%Y}/{day:%m}"
        rollup = data / "rollups" / folder / f"{day.isoformat()}.json"
        raw = data / "runs" / folder / f"{day.isoformat()}.jsonl.gz"
        if rollup.is_file():
            rollups[day] = json.loads(rollup.read_text(encoding="utf-8"))
        if raw.is_file():
            with gzip.open(raw, "rt", encoding="utf-8") as handle:
                runs[day] = [json.loads(line) for line in handle if line.strip()]
    return rollups, runs


def executions(gates: Iterable[Mapping[str, Any]]) -> list[list[Mapping[str, Any]]]:
    """One SHA's gate runs grouped by trigger: a run created within
    :data:`PUSH_SPREAD` of a group's first run belongs to it. A reopened pull
    request runs every gate again on the same SHA, later. A group in which a
    gate ran twice had two triggers close together; it is left out, because
    its runs cannot be told apart."""
    moments = [(_time(run.get("created")), run) for run in gates]
    # A run without a time could belong to any group, so no group can be trusted.
    if any(moment is None for moment, _ in moments):
        return []
    timed = sorted(((moment, run) for moment, run in moments if moment is not None), key=lambda pair: pair[0])
    groups: list[list[Mapping[str, Any]]] = []
    first: datetime | None = None
    for moment, run in timed:
        if first is None or moment - first > PUSH_SPREAD:
            groups.append([])
            first = moment
        groups[-1].append(run)
    return [group for group in groups if len({run.get("workflow") for run in group}) == len(group)]


def push_waits(runs: Iterable[Mapping[str, Any]], recent_from: str = "",
               listed: Collection[str] | None = None) -> dict[str, Any]:
    """Pull request push to its last gate's end, first attempts only, by the push's day.

    A push counts only when every gate run of its execution finished on its
    first attempt with a known class, and none was cancelled, superseded or
    deferred. ``recent`` is over the pushes of the days from ``recent_from`` on.
    With ``listed``, a push counts only when the days from :data:`PUSH_SPREAD`
    before its start to :data:`PUSH_SPREAD` after it are in it: on another day a
    gate run can be missing, and a missing run can change how runs group.
    """
    by_sha: dict[str, list[Mapping[str, Any]]] = defaultdict(list)
    for run in runs:
        if run.get("event") == "pull_request" and run.get("workflow") in CI_WORKFLOWS and run.get("sha"):
            by_sha[str(run["sha"])].append(run)
    trusted = set(listed) if listed is not None else None
    waits: dict[str, list[float]] = defaultdict(list)
    last: Counter[str] = Counter()
    for gates in (execution for found in by_sha.values() for execution in executions(found)):
        if any(run.get("attempt") != 1 or run.get("status") != "completed"
               or run.get("conclusion") not in ENDED or run.get("class") in UNCOUNTED
               for run in gates):
            continue
        starts = [_time(run.get("created")) for run in gates]
        ends = [(_time(run.get("updated")), str(run["workflow"])) for run in gates]
        if any(moment is None for moment in starts) or any(moment is None for moment, _ in ends):
            continue
        start = min(moment for moment in starts if moment is not None)
        # Runs that group with this push start within PUSH_SPREAD of it, so these days hold them all.
        near = {(start + offset).date().isoformat() for offset in (-PUSH_SPREAD, timedelta(0), PUSH_SPREAD)}
        if trusted is not None and not near <= trusted:
            continue
        end, workflow = max((moment, name) for moment, name in ends if moment is not None)
        waits[start.date().isoformat()].append((end - start).total_seconds() / 60)
        last[workflow] += 1
    recent = [wait for day, values in waits.items() if day >= recent_from for wait in values]
    return {
        "days": {day: {"pushes": len(values), "p50": round(statistics.median(values), 1),
                       "p90": round(_percentile(values, 0.9) or 0.0, 1)} for day, values in sorted(waits.items())},
        "recent": {"pushes": len(recent), "p50": round(statistics.median(recent), 1) if recent else None},
        "last_gate": [[name, count] for name, count in last.most_common()],
    }


GROUPS = ("useful", "waste", "failures", "unclassified")


def _group(cls: Any) -> str:
    if cls in USEFUL:
        return "useful"
    if cls in WASTE:
        return "waste"
    if cls in FAILURES:
        return "failures"
    return "unclassified"


def minutes_by_group(runs_by_day: Mapping[date, Iterable[Mapping[str, Any]]]) -> dict[str, dict[str, dict[str, Any]]]:
    """Per gate (and ``all``): measured runner-minutes per day by class group, to 0.1 minute.

    The job seconds are summed before the conversion, so short jobs keep their
    time. ``unclassified`` is measured time of runs whose class is unknown;
    ``unmeasured`` counts the runs that did work but whose jobs were not read.
    """
    found: dict[str, dict[str, dict[str, Any]]] = defaultdict(dict)
    for day, runs in sorted(runs_by_day.items()):
        seconds: dict[str, dict[str, float]] = {name: dict.fromkeys(GROUPS, 0.0) for name in (*CI_WORKFLOWS, "all")}
        ran: Counter[str] = Counter()
        measured: Counter[str] = Counter()
        for run in runs:
            workflow = run.get("workflow")
            # A skipped run started no job, so its cost is known: zero.
            if workflow not in CI_WORKFLOWS or run.get("conclusion") == "skipped":
                continue
            for name in (str(workflow), "all"):
                ran[name] += 1
            if run.get("jobs") is None:
                continue
            spent = sum(float(job.get("seconds") or 0) for job in run["jobs"])
            for name in (str(workflow), "all"):
                measured[name] += 1
                seconds[name][_group(run.get("class"))] += spent
        for name, groups in seconds.items():
            # Runs that did work but whose jobs were not read have an unknown cost: not zero.
            unknown = ran[name] > 0 and measured[name] == 0
            values: dict[str, Any] = {key: None if unknown else round(value / 60, 1) for key, value in groups.items()}
            values["unmeasured"] = ran[name] - measured[name]
            found[name][day.isoformat()] = values
    return dict(found)


def queue_by_hour(runs: Iterable[Mapping[str, Any]], first: date, last: date) -> list[dict[str, Any]]:
    """Queue seconds of the gate jobs that started from ``first`` to ``last`` (UTC), by start hour.

    Runs are stored by creation day, and a re-run can start days later, so
    ``runs`` must include the days before ``first``.
    """
    hours: dict[int, list[float]] = defaultdict(list)
    for run in runs:
        if run.get("workflow") not in CI_WORKFLOWS:
            continue
        for job in run.get("jobs") or []:
            started = _time(job.get("started"))
            if started is not None and first <= started.date() <= last:
                hours[started.hour].append(float(job.get("queue_s") or 0))
    return [{"hour": hour, "jobs": len(hours[hour]), "p50": _percentile(hours[hour], 0.5),
             "p90": _percentile(hours[hour], 0.9)} for hour in range(24)]


def e2e_plans(runs_by_day: Mapping[date, Iterable[Mapping[str, Any]]]) -> dict[str, dict[str, int]]:
    """Passed pull request runs of the E2E gate by execution kind, per day.

    ``unknown`` holds runs whose jobs were not read, so their kind is not known.
    """
    found: dict[str, dict[str, int]] = {}
    for day, runs in sorted(runs_by_day.items()):
        counts = {kind: 0 for kind in (*PLAN_KINDS, "other", "unknown")}
        for run in runs:
            if run.get("workflow") == "e2e-gate.yml" and run.get("event") == "pull_request" \
                    and run.get("conclusion") == "success":
                kind = run.get("kind")
                counts["unknown" if not kind else kind if kind in PLAN_KINDS else "other"] += 1
        found[day.isoformat()] = counts
    return found


def triggers(rollups: Mapping[date, Mapping[str, Any]]) -> dict[str, dict[str, int]]:
    """Gate runs per day by event: pull request, manual dispatch, everything else."""
    found: dict[str, dict[str, int]] = {}
    for day, rollup in sorted(rollups.items()):
        counts = {"pull_request": 0, "workflow_dispatch": 0, "other": 0}
        for workflow in CI_WORKFLOWS:
            for event, count in ((rollup.get("workflows", {}).get(workflow) or {}).get("events") or {}).items():
                counts[event if event in counts else "other"] += int(count)
        found[day.isoformat()] = counts
    return found


def pushes_per_pr(runs: Iterable[Mapping[str, Any]]) -> dict[str, Any]:
    """Test Gate pull request runs per pull request: one per push, a return to an earlier SHA included.

    A re-run is another attempt of the same run, so it is not a push.
    """
    pushes: dict[int, set[int]] = defaultdict(set)
    for run in runs:
        if run.get("workflow") == "test-gate.yml" and run.get("event") == "pull_request":
            for number in run.get("prs") or []:
                pushes[int(number)].add(int(run["id"]))
    counts = [len(values) for values in pushes.values()]
    return {"prs": len(counts), "p50": _percentile(counts, 0.5), "p90": _percentile(counts, 0.9)}


def reliability(rollups: Mapping[date, Mapping[str, Any]]) -> dict[str, dict[str, int]]:
    """Gate runs per day that were flaky or failed on infrastructure."""
    found: dict[str, dict[str, int]] = {}
    for day, rollup in sorted(rollups.items()):
        counts = {"flaky": 0, "infrastructure": 0}
        for workflow in CI_WORKFLOWS:
            classes = (rollup.get("workflows", {}).get(workflow) or {}).get("classes") or {}
            for name in counts:
                counts[name] += int(classes.get(name, 0))
        found[day.isoformat()] = counts
    return found


def build(data: Path, last: date, days: int, changes: Sequence[Mapping[str, str]]) -> dict[str, Any]:
    window = [last - timedelta(days=offset) for offset in range(days - 1, -1, -1)]
    # The queue and recent-wait figures have fixed periods, so they read every retained day:
    # a run is stored on its creation day, and a re-run can start days later.
    history = [last - timedelta(days=offset) for offset in range(max(days, RETAIN_DAYS) - 1, -1, -1)]
    all_rollups, all_runs_by_day = read_days(data, history)
    rollups = {day: rollup for day, rollup in all_rollups.items() if day >= window[0]}
    runs_by_day = {day: runs for day, runs in all_runs_by_day.items() if day >= window[0]}
    window_runs = [run for day in sorted(runs_by_day) for run in runs_by_day[day]]
    history_runs = [run for day in sorted(all_runs_by_day) for run in all_runs_by_day[day]]

    def listed(found: Mapping[date, Mapping[str, Any]]) -> set[str]:
        # A capped listing can miss a push's gate run, so its waits would be short.
        return {day.isoformat() for day, rollup in found.items() if not rollup.get("gaps", {}).get("capped", True)}

    recent_from = (last - timedelta(days=RECENT_DAYS - 1)).isoformat()
    waits = push_waits(window_runs, recent_from, listed(rollups))
    waits["recent"] = {**push_waits(history_runs, recent_from, listed(all_rollups))["recent"], "days": RECENT_DAYS}
    first = window[0].isoformat()
    return {
        "schema": SCHEMA,
        "first": first,
        "last": last.isoformat(),
        "stored_days": len(rollups),
        "incomplete_days": sorted(day.isoformat() for day, rollup in rollups.items() if not rollup.get("complete")),
        "changes": [change for change in changes if first <= change["date"] <= last.isoformat()],
        "gates": list(CI_WORKFLOWS),
        "waits": waits,
        "minutes": minutes_by_group(runs_by_day),
        "queue": {"days": QUEUE_DAYS,
                  "hours": queue_by_hour(history_runs, last - timedelta(days=QUEUE_DAYS - 1), last)},
        "plans": e2e_plans(runs_by_day),
        "triggers": triggers(rollups),
        "pushes_per_pr": pushes_per_pr(window_runs),
        "reliability": reliability(rollups),
    }


def latest_day(data: Path) -> date | None:
    days = [date.fromisoformat(path.name.removesuffix(".json")) for path in data.glob("rollups/*/*/*.json")]
    return max(days) if days else None


def load_changes(path: Path = CHANGES) -> list[dict[str, str]]:
    changes = json.loads(path.read_text(encoding="utf-8"))
    for change in changes:
        date.fromisoformat(change["date"])
        if not isinstance(change.get("label"), str) or not change["label"]:
            raise ValueError(f"{path}: every change needs a label")
    return sorted(changes, key=lambda change: change["date"])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    command = sub.add_parser("build")
    command.add_argument("--data", type=Path, required=True, help="a checkout of the ci-stats branch")
    command.add_argument("--out", type=Path, required=True)
    command.add_argument("--days", type=int, default=90)
    args = parser.parse_args(argv)
    if args.days < 1:
        parser.error("--days must be at least 1")
    # With no stored day the site still replaces the old deployment, which may show expired days.
    last = latest_day(args.data) or datetime.now(UTC).date()
    args.out.mkdir(parents=True, exist_ok=True)
    payload = build(args.data, last, args.days, load_changes())
    (args.out / "data.json").write_text(json.dumps(payload, separators=(",", ":"), sort_keys=True) + "\n",
                                        encoding="utf-8")
    for name in ("index.html", "app.js", "style.css"):
        shutil.copyfile(SITE / name, args.out / name)
    print(f"Built {payload['first']}..{payload['last']}: {payload['stored_days']} stored days")
    return 0


if __name__ == "__main__":
    sys.exit(main())
