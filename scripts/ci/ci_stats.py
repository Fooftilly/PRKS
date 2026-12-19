#!/usr/bin/env python3
"""CI statistics: every GitHub Actions run of a UTC day, kept for good.

``collect`` lists every run created on a day, reads the jobs of each run
that did work, and writes two files under ``--out``:

- ``runs/YYYY/MM/YYYY-MM-DD.jsonl.gz``: one JSON object per run of a
  workflow outside :data:`BOOKKEEPING`, with its
  jobs that ran (queue time, phases, failed steps, slowest step). Gate runs also get
  their class from ``scheduled_report.classify_run`` and their execution kind
  from ``ci_timing.execution_kind``.
- ``rollups/YYYY/MM/YYYY-MM-DD.json``: per workflow, run counts by event,
  conclusion and class, runner-minutes and job queue percentiles.

A stored day is never written again: ``--stored`` names the files the data
branch already holds, and ``collect`` skips those days. The ``ci-stats``
branch holds the files of the last :data:`RETAIN_DAYS` days as one commit;
``.github/workflows/ci-stats.yml`` replaces it each night.
A day is ``complete`` when no listing hit GitHub's result cap, every run
that did work had its jobs read, every gate run had its class read, and every
run had finished. The rollup's ``gaps`` counts what is missing.

Usage::

    python scripts/ci/ci_stats.py collect --out DIR [--day YYYY-MM-DD] [--days N] [--stored FILE]
"""
from __future__ import annotations

import argparse
import dataclasses
import gzip
import io
import json
import math
import os
import statistics
import sys
from collections import Counter
from collections.abc import Callable, Iterable, Mapping, Sequence
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from time import monotonic
from typing import Any
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci import ci_timing, github_api  # noqa: E402
from scripts.ci.github_api import ApiError  # noqa: E402
from scripts.ci.scheduled_report import (  # noqa: E402
    _FAILED,
    CI_WORKFLOWS,
    RUN_CAP,
    Client,
    GitHubClient,
    _Jobs,
    _paged,
    classify_run,
    deferred_attempt,
    run_scope,
)

SCHEMA = "prks-ci-stats/v1"
# Event-driven bookkeeping: thousands of runs a day, nearly all skipped. The
# rollup counts their runs; their jobs are not read.
BOOKKEEPING = frozenset({
    "integration-freshness.yml",
    "issue-dependency-writer.yml",
    "review-aware-ci-resume.yml",
    "review-event-signal.yml",
    "review-thread-signal.yml",
    "scheduled-report.yml",
    "suppress-noisy-bot-comments.yml",
})
# Job list requests per collected day. The App token has 5,000 requests an hour,
# the job token 1,000 shared with every other job of the repository.
JOB_READS = {"app": 3000, "job": 300}
# Requests per collected day for gate classes: newer-run listings and attempt reads.
CLASS_READS = {"app": 1000, "job": 150}
# Requests left in the read token's hourly quota when collection stops: the
# weekly report and the Review-aware CI resume read with the same quota.
QUOTA_RESERVE = {"app": 1000, "job": 400}
# Seconds of reading per run. The App token and the collect job both end after one hour,
# and a job that times out uploads no day.
COLLECT_SECONDS = 40 * 60
# A newer run that decides a class (the run that superseded a cancelled run, or
# a later pass of a failed SHA) starts within this time.
CONTEXT_SPAN = timedelta(days=3)
# The data branch keeps this many days. Keep equal to RETAIN_DAYS in .github/workflows/ci-stats.yml.
RETAIN_DAYS = 90
PHASES = ("setup", "install", "work", "teardown")


def _iso(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def _time(value: Any) -> datetime | None:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")) if value else None
    except ValueError:
        return None


def _seconds(start: Any, end: Any) -> int:
    a, b = _time(start), _time(end)
    return round(max(0.0, (b - a).total_seconds())) if a and b else 0


def workflow_file(run: Mapping[str, Any]) -> str:
    """The workflow file name; dynamic runs (Dependabot, CodeQL default setup) keep their path."""
    path = str(run.get("path") or "")
    path = path.split("@", 1)[0]
    return path.rsplit("/", 1)[-1] if path.startswith(".github/workflows/") else path or str(run.get("name") or "")


def list_runs(client: Client, start: datetime, end: datetime, query: str = "actions/runs?") -> tuple[list[dict[str, Any]], bool]:
    """Runs created in [start, end); True when a one-minute window still hit the result cap."""
    stamp = quote(f"{_iso(start)}..{_iso(end - timedelta(seconds=1))}", safe="")
    found = _paged(client, f"{query}created={stamp}", "workflow_runs", pages=RUN_CAP // 100)
    if len(found) < RUN_CAP:
        return found, False
    if end - start <= timedelta(minutes=1):
        return found, True
    middle = start + (end - start) / 2
    middle = middle.replace(microsecond=0)
    first, capped_first = list_runs(client, start, middle, query)
    second, capped_second = list_runs(client, middle, end, query)
    return first + second, capped_first or capped_second


def day_runs(client: Client, day: date) -> tuple[list[dict[str, Any]], bool]:
    """Every run created on ``day`` (UTC), oldest first, one listing per hour."""
    start = datetime.combine(day, time(), UTC)
    runs: dict[int, dict[str, Any]] = {}
    capped = False
    for hour in range(24):
        found, hit = list_runs(client, start + timedelta(hours=hour), start + timedelta(hours=hour + 1))
        capped = capped or hit
        for run in found:
            runs[int(run["id"])] = run
    return sorted(runs.values(), key=lambda run: (str(run.get("created_at", "")), int(run["id"]))), capped


def context_runs(client: Client, workflow: str, day: date, until: datetime) -> tuple[list[dict[str, Any]], bool]:
    """The workflow's runs from ``day`` for :data:`CONTEXT_SPAN`, at most to ``until``: the newer
    runs that tell superseded and flaky apart. The flag is True when a listing hit the cap.
    """
    start = datetime.combine(day, time(), UTC)
    return list_runs(client, start, min(until, start + CONTEXT_SPAN), f"actions/workflows/{workflow}/runs?")


def _sent(client: Client) -> int | None:
    usage = getattr(client, "usage", None)
    total = getattr(usage, "total", None)
    return total if isinstance(total, int) else None


class _Metered:
    """A client that refuses requests past ``limit``, as an ``ApiError`` of kind ``budget``.

    A retried request counts every attempt that reached GitHub.
    """

    def __init__(self, client: Client, limit: int) -> None:
        self._client = client
        self.left = limit

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        if self.left <= 0:
            raise ApiError(0, method, path, "the day's request budget is spent", kind="budget")
        before = _sent(self._client)
        reader = getattr(self._client, "reader", None)
        transport = reader if isinstance(reader, github_api.Transport) else None
        policy = transport.policy if transport is not None else None
        if before is not None and transport is not None and policy is not None:
            # The read transport retries inside one call: cap its attempts at what this budget has left.
            cap = before + self.left
            if policy.request_budget is not None:
                cap = min(cap, policy.request_budget)
            transport.policy = dataclasses.replace(policy, request_budget=cap)
        try:
            return self._client.request(method, path, body)
        finally:
            if transport is not None and policy is not None:
                transport.policy = policy
            after = _sent(self._client)
            self.left -= max(1, after - before) if before is not None and after is not None else 1


class Stopped(ApiError):
    """Collection stops: the shared quota is down to its reserve, or the run's reading time is over."""

    def __init__(self, method: str, path: str, reason: str) -> None:
        super().__init__(0, method, path, reason, kind="budget")
        self.reason = reason


class _Reserved:
    """A client that sends nothing more once the read token's last answer left fewer than ``reserve``,
    or once ``deadline`` (a ``clock`` value) passed.

    The day being read keeps what it has: its other runs stay unread. A day
    whose run listing is cut short is not stored.
    """

    def __init__(self, client: GitHubClient, reserve: int, deadline: float | None = None,
                 clock: Callable[[], float] = monotonic) -> None:
        self._client = client
        self._reserve = reserve
        self._deadline = deadline
        self._clock = clock
        self.reader = client.reader
        self.usage = client.usage
        self.reached: str | None = None

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        if self.reached is None:
            if self._client.reader.low(self._reserve):
                self.reached = "API quota at its reserve"
            elif self._deadline is not None and self._clock() >= self._deadline:
                self.reached = "reading time over"
        if self.reached is not None:
            raise Stopped(method, path, self.reached)
        return self._client.request(method, path, body)


class _Reader:
    """Each run's jobs, read once, at most ``limit`` requests: collection and scope comparisons share it.

    A failed read stays failed for the day, so a later lookup cannot give the
    run jobs that its class and kind did not see.
    """

    def __init__(self, client: Client, limit: int) -> None:
        self._metered = _Metered(client, limit)
        self._jobs = _Jobs(self._metered)
        self._failed: dict[int, ApiError] = {}

    def __call__(self, run: dict[str, Any]) -> list[dict[str, Any]]:
        run_id = int(run["id"])
        if run_id in self._failed:
            raise self._failed[run_id]
        try:
            return self._jobs(run)
        except ApiError as error:
            self._failed[run_id] = error
            raise

    def read(self, run: dict[str, Any]) -> bool:
        return self._jobs.read(run)


def own_jobs(jobs: Sequence[Mapping[str, Any]], attempts: int) -> list[Mapping[str, Any]]:
    """Each attempt's jobs once: a re-run lists the jobs it kept again, with their old times."""
    return [job for attempt in range(1, attempts + 1) for job in ci_timing.attempt_jobs(jobs, attempt)]


def job_record(job: Mapping[str, Any]) -> dict[str, Any]:
    """A job that ran. Whole seconds; ``phases`` is [setup, install, work, teardown]."""
    phases = ci_timing.job_phases(job)
    steps = [step for step in job.get("steps") or [] if step.get("started_at")]
    timed = sorted(((str(step.get("name", "")), _seconds(step.get("started_at"), step.get("completed_at")))
                    for step in steps), key=lambda item: -item[1])
    record: dict[str, Any] = {
        "name": str(job.get("name", "")),
        "attempt": int(job.get("run_attempt") or 1),
        "conclusion": job.get("conclusion"),
        "runner": ",".join(sorted(str(label) for label in job.get("labels") or [])),
        "started": job.get("started_at"),
        "queue_s": _seconds(job.get("created_at"), job.get("started_at")),
        "seconds": _seconds(job.get("started_at"), job.get("completed_at")),
        "phases": [round(phases[name]) for name in PHASES],
    }
    failed = [str(step.get("name", "")) for step in steps if step.get("conclusion") in ("failure", "timed_out")]
    if failed:
        record["failed_steps"] = failed
    if timed and timed[0][1] > 0:
        record["slowest_step"] = [timed[0][0], timed[0][1]]
    return record


def run_record(run: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": int(run["id"]),
        "workflow": workflow_file(run),
        "name": run.get("name"),
        "event": run.get("event"),
        "branch": run.get("head_branch"),
        "sha": run.get("head_sha"),
        "prs": sorted(int(pr["number"]) for pr in run.get("pull_requests") or [] if pr.get("number")),
        "attempt": int(run.get("run_attempt") or 1),
        "actor": (run.get("actor") or {}).get("login"),
        "triggered_by": (run.get("triggering_actor") or {}).get("login"),
        "created": run.get("created_at"),
        "started": run.get("run_started_at"),
        "updated": run.get("updated_at"),
        "status": run.get("status"),
        "conclusion": run.get("conclusion"),
        "class": None,
        "kind": None,
        "jobs": None,
    }


def did_work(run: Mapping[str, Any]) -> bool:
    return (workflow_file(run) not in BOOKKEEPING and run.get("status") == "completed"
            and run.get("conclusion") != "skipped")


def collect_day(client: Client, repo: str, day: date, now: datetime, reads: int,
                class_reads: int | None = None) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """The day's run records and its gaps: a listing that hit the cap (runs may
    be missing), runs whose jobs or class were not read, and runs that had not
    finished at collection time. ``reads`` bounds the job list requests, ``class_reads``
    the other requests that gate classes need.
    """
    runs, capped = day_runs(client, day)
    unfinished = sum(1 for run in runs if workflow_file(run) not in BOOKKEEPING and run.get("status") != "completed")
    jobs = _Reader(client, reads)
    metered = _Metered(client, reads if class_reads is None else class_reads)
    unread: set[int] = set()

    def failed(run: Mapping[str, Any], error: ApiError) -> None:
        if error.rate_limited:
            raise error
        unread.add(int(run["id"]))

    worked = sorted((run for run in runs if did_work(run)), key=lambda run: str(run.get("created_at", "")))
    gate_runs = [run for run in worked if workflow_file(run) in CI_WORKFLOWS]
    advisory = [run for run in worked if workflow_file(run) not in CI_WORKFLOWS]

    def read_jobs(batch: list[dict[str, Any]]) -> None:
        for run in batch:
            try:
                jobs(run)
            except ApiError as error:
                failed(run, error)

    # Gate jobs and classes first, so a spent budget or the time limit leaves advisory runs unread before gates.
    read_jobs(gate_runs)

    def deferral(run: dict[str, Any], attempt: int) -> bool | None:
        return deferred_attempt(jobs(run), attempt) if jobs.read(run) else None

    records = {int(run["id"]): run_record(run) for run in runs}
    gates = sorted({workflow_file(run) for run in runs} & set(CI_WORKFLOWS))
    for workflow in gates:
        finished = [run for run in runs if workflow_file(run) == workflow and run.get("status") == "completed"]
        for run in finished:
            if not jobs.read(run):
                continue
            try:
                records[int(run["id"])]["kind"] = ci_timing.execution_kind(
                    workflow, run, jobs(run), run_scope(workflow, run, jobs))
            except ApiError as error:
                failed(run, error)
        # Only a cancelled or failed run needs the newer runs.
        needs = {int(run["id"]) for run in finished
                 if run.get("conclusion") == "cancelled" or run.get("conclusion") in _FAILED}
        context: list[dict[str, Any]] = []
        missing: set[int] = set()
        if needs:
            try:
                context, context_capped = context_runs(metered, workflow, day, now)
                capped = capped or context_capped
            except ApiError as error:
                if error.rate_limited:
                    raise
                missing = needs
                unread.update(needs)
        for run in finished:
            if int(run["id"]) in missing:
                continue
            readable = jobs if jobs.read(run) else None
            try:
                records[int(run["id"])]["class"] = classify_run(
                    metered, workflow, repo, run, context, readable, jobs, deferral)
            except ApiError as error:
                failed(run, error)
    read_jobs(advisory)
    # Jobs are stored from the final reads: classification may have read more.
    for run in gate_runs + advisory:
        if jobs.read(run):
            records[int(run["id"])]["jobs"] = [job_record(job) for job in own_jobs(jobs(run), int(run.get("run_attempt") or 1))
                                               if ci_timing.ran(job)]
    return list(records.values()), {"capped": capped, "unread": len(unread), "unfinished": unfinished}


def is_complete(gaps: Mapping[str, Any]) -> bool:
    return not gaps["capped"] and not gaps["unread"] and not gaps["unfinished"]


def _percentile(values: Sequence[float], share: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, math.ceil(share * len(ordered)) - 1)]


def rollup(day: date, records: Iterable[Mapping[str, Any]], gaps: Mapping[str, Any]) -> dict[str, Any]:
    workflows: dict[str, dict[str, Any]] = {}
    queues: dict[str, list[float]] = {}
    for record in records:
        entry = workflows.setdefault(str(record["workflow"]), {
            "runs": 0, "events": Counter(), "conclusions": Counter(), "classes": Counter(),
            "jobs_read": 0, "runner_minutes": 0.0, "minutes_by_class": Counter(),
        })
        entry["runs"] += 1
        entry["events"][str(record.get("event"))] += 1
        entry["conclusions"][str(record.get("conclusion"))] += 1
        if record.get("class"):
            entry["classes"][str(record["class"])] += 1
        if record.get("jobs") is None:
            continue
        entry["jobs_read"] += 1
        minutes = sum(job["seconds"] for job in record["jobs"]) / 60
        entry["runner_minutes"] += minutes
        if record.get("class"):
            entry["minutes_by_class"][str(record["class"])] += minutes
        queues.setdefault(str(record["workflow"]), []).extend(
            job["queue_s"] for job in record["jobs"])
    for name, entry in workflows.items():
        waits = queues.get(name, [])
        entry["runner_minutes"] = round(entry["runner_minutes"], 1)
        entry["minutes_by_class"] = {key: round(value, 1) for key, value in sorted(entry["minutes_by_class"].items())}
        for key in ("events", "conclusions", "classes"):
            entry[key] = dict(sorted(entry[key].items()))
        entry["queue_s"] = {"jobs": len(waits), "p50": _percentile(waits, 0.5), "p90": _percentile(waits, 0.9),
                            "mean": round(statistics.fmean(waits), 1) if waits else None}
    return {"schema": SCHEMA, "day": day.isoformat(), "complete": is_complete(gaps), "gaps": dict(gaps),
            "workflows": dict(sorted(workflows.items()))}


def day_paths(day: date) -> tuple[str, str]:
    folder = f"{day:%Y}/{day:%m}"
    return f"runs/{folder}/{day.isoformat()}.jsonl.gz", f"rollups/{folder}/{day.isoformat()}.json"


def write_day(out: Path, day: date, records: list[dict[str, Any]], gaps: Mapping[str, Any]) -> None:
    runs_path, rollup_path = (out / path for path in day_paths(day))
    for path in (runs_path, rollup_path):
        if path.exists():
            raise FileExistsError(f"{path} exists: a stored day is never written again")
        path.parent.mkdir(parents=True, exist_ok=True)
    # Bookkeeping runs are thousands a day: only the rollup counts them.
    lines = "".join(json.dumps(record, separators=(",", ":"), sort_keys=True) + "\n"
                    for record in sorted(records, key=lambda record: int(record["id"]))
                    if record["workflow"] not in BOOKKEEPING)
    buffer = io.BytesIO()
    # mtime 0: the same records give the same bytes.
    with gzip.GzipFile(fileobj=buffer, mode="wb", mtime=0) as handle:
        handle.write(lines.encode("utf-8"))
    runs_path.write_bytes(buffer.getvalue())
    rollup_path.write_text(json.dumps(rollup(day, records, gaps), indent=1, sort_keys=True) + "\n",
                           encoding="utf-8")


def days_to_collect(last: date, count: int, stored: set[str]) -> list[date]:
    """Missing days, newest first: a run reads about one day, so the newest must not wait behind a backlog."""
    return [day for day in (last - timedelta(days=offset) for offset in range(count))
            if day_paths(day)[0] not in stored]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    collect = sub.add_parser("collect")
    collect.add_argument("--out", type=Path, required=True)
    collect.add_argument("--day", type=date.fromisoformat, help="the last day to collect (default: yesterday, UTC)")
    collect.add_argument("--days", type=int, default=1, help="days to collect, ending with --day")
    collect.add_argument("--stored", type=Path, help="file listing the paths the data branch already holds")
    args = parser.parse_args(argv)
    now = datetime.now(UTC)
    last = args.day or (now - timedelta(days=1)).date()
    if last >= now.date() or not 1 <= args.days <= RETAIN_DAYS:
        parser.error(f"--day must be before today (UTC) and --days from 1 to {RETAIN_DAYS}")
    stored = set(args.stored.read_text(encoding="utf-8").split()) if args.stored else set()
    repo = os.environ["GITHUB_REPOSITORY"]
    client = GitHubClient.from_env(user_agent="prks-ci-stats")
    _, _, credential = github_api.tokens_from_env()
    reserved = _Reserved(client, QUOTA_RESERVE[credential], monotonic() + COLLECT_SECONDS)
    written = 0
    try:
        for day in days_to_collect(last, args.days, stored):
            try:
                records, gaps = collect_day(reserved, repo, day, now, JOB_READS[credential],
                                            CLASS_READS[credential])
            except Stopped as stop:
                print(f"::warning title=CI statistics::{stop.reason} while listing {day}; "
                      f"{written} days collected, later days wait for the next run")
                break
            except ApiError as error:
                # The days already written are stored; the next run collects the rest.
                if not error.rate_limited or not written:
                    raise
                print(f"::warning title=CI statistics::API quota spent at {day}; "
                      f"{written} days collected, later days wait for the next run")
                break
            write_day(args.out, day, records, gaps)
            written += 1
            print(f"{day}: {len(records)} runs, {'complete' if is_complete(gaps) else f'incomplete {gaps}'}")
            if reserved.reached is not None:
                print(f"::warning title=CI statistics::{reserved.reached} at {day}; its unread runs "
                      f"are counted as gaps, later days wait for the next run")
                break
    finally:
        github_api.emit_usage(client.usage, "ci_stats collect")
    return 0


if __name__ == "__main__":
    sys.exit(main())
