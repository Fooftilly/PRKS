"""The weekly CI report's "GitHub API" section.

Each PRKS script that calls the API prints one ``PRKS API usage`` notice per
run (``github_api.emit_usage``). This module reads those notices from a sample
of each instrumented job's runs in the report window, and sums them.

Measured numbers come from the sampled records, every attempt of a run
included. A run whose job list is incomplete, or whose executed job has no
valid record, is unread: its use is unknown, never zero. Estimated numbers
scale the sampled mean per run to every run of the workflow in the window. A
rate limit, or a quota below the caller's reserve, stops the reading: the
records read so far stay, and the rest is not read. Third-party
actions and other workflows send requests that no record counts: the section
names them instead of guessing.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any
from urllib.parse import quote

from scripts.ci import github_api

Request = Callable[..., Any]


@dataclass(frozen=True)
class Source:
    workflow: str
    jobs: tuple[str, ...]
    # Only runs of this event can print a record: the sample and the run count both keep to it.
    event: str | None = None


SOURCES = (
    Source("review-aware-ci-resume.yml", ("Resume deferred tests",)),
    Source("integration-freshness.yml", ("Record the tested master", "Freshness check")),
    Source("test-gate.yml", ("Review-aware CI",)),
    Source("e2e-gate.yml", ("Review-aware CI", "Wait for Test Gate")),
    Source("deployment-validation.yml", ("Review-aware CI",)),
    Source("e2e-classic-distribution-gate.yml", ("Review-aware CI",)),
    Source("master-ci.yml", ("Run the full workflows on master",)),
    Source("sonarcloud.yml", ("SonarCloud scan",), event="workflow_dispatch"),
    Source("scheduled-report.yml", ("Weekly CI report", "Report scheduled result")),
    Source("mutation-testing.yml", ("Update the mutation report issue",)),
    Source("ci-stats.yml", ("Collect CI statistics",)),
)
# Requests no usage record counts, by who sends them.
UNMEASURED = (
    "actions/dependency-review-action (Dependency Review)",
    "github/codeql-action (CodeQL)",
    "zizmor online audits",
    "actions/create-github-app-token",
    "artifact actions (upload-artifact, download-artifact)",
    "actions/github-script steps (noisy bot comment minimizer, issue dependency writer)",
    "gh CLI steps (release, wiki publishing)",
    "scripts/ci/e2e_selection_accuracy.py (E2E selection accuracy report)",
)
# Runs read per workflow. Each costs a jobs read and, where the job ran, an annotations read.
SAMPLE = 6


# Pages of a run's job list, every attempt included.
JOB_PAGES = 3


class Stopped(Exception):
    """The reader stopped: a rate limit, or the caller's quota reserve. No further request goes out."""

    def __init__(self, reason: str, error: github_api.RateLimited | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.error = error
        self.usage: SourceUsage | None = None


@dataclass
class SourceUsage:
    workflow: str
    runs: int | None = None
    sampled: int = 0
    records: list[dict[str, Any]] = field(default_factory=list)
    unread: int = 0
    error: str | None = None
    stopped: str | None = None

    @property
    def requests(self) -> int:
        return sum(int(r.get("requests") or 0) for r in self.records)

    def estimate(self) -> float | None:
        """Requests of every run in the window: the sampled mean per run times the run count."""
        if self.runs is None or self.sampled == 0:
            return None
        return self.requests / self.sampled * self.runs


def _ran(job: dict[str, Any]) -> bool:
    return job.get("conclusion") not in (None, "skipped")


def _jobs(request: Request, run_id: int) -> list[dict[str, Any]] | None:
    """Every attempt's jobs of the run; None when the list is incomplete."""
    jobs: list[dict[str, Any]] = []
    for page in range(1, JOB_PAGES + 1):
        answer = request("GET", f"actions/runs/{run_id}/jobs?filter=all&per_page=100&page={page}") or {}
        batch, total = answer.get("jobs"), answer.get("total_count")
        if not isinstance(batch, list) or not isinstance(total, int):
            return None
        jobs += batch
        if len(jobs) >= total or not batch:
            return jobs if len(jobs) >= total else None
    return None


def _run_records(request: Request, source: Source, run_id: int) -> list[dict[str, Any]] | None:
    """The run's usage records over every attempt; None when one executed job's record is missing."""
    jobs = _jobs(request, run_id)
    if jobs is None:
        return None
    found: list[dict[str, Any]] = []
    for job in jobs:
        if job.get("name") not in source.jobs or not _ran(job):
            continue
        annotations = request("GET", f"check-runs/{int(job['id'])}/annotations?per_page=50") or []
        records = [github_api.parse_usage(str(a.get("message") or "")) for a in annotations
                   if isinstance(a, dict) and a.get("title") == github_api.USAGE_TITLE]
        # A job that ran prints one record per script run; none, or a malformed one, is unknown use.
        if not records or any(record is None for record in records):
            return None
        found += [record for record in records if record is not None]
    return found


def read_source(request: Request, source: Source, since: datetime, sample: int = SAMPLE) -> SourceUsage:
    """One workflow's usage records from its ``sample`` newest runs since ``since``.

    Raises Stopped on a rate limit, so the caller sends nothing more. The stop
    carries the records read before it; the runs it did not finish are unread.
    """
    usage = SourceUsage(source.workflow)
    created = quote(">=" + since.strftime("%Y-%m-%dT%H:%M:%SZ"))
    event = f"&event={source.event}" if source.event else ""
    try:
        page = request("GET", f"actions/workflows/{source.workflow}/runs?created={created}&per_page={sample}{event}")
    except github_api.RateLimited as error:
        raise Stopped(error.kind, error) from error
    except github_api.ApiError as error:
        usage.error = f"runs not listed ({error.kind})"
        return usage
    total = (page or {}).get("total_count")
    usage.runs = total if isinstance(total, int) else None
    runs = [run for run in ((page or {}).get("workflow_runs") or [])[:sample] if run.get("status") == "completed"]
    for index, run in enumerate(runs):
        try:
            records = _run_records(request, source, int(run["id"]))
        except (Stopped, github_api.RateLimited) as error:
            stop = error if isinstance(error, Stopped) else Stopped(error.kind, error)
            usage.unread += len(runs) - index
            usage.stopped = f"stopped: {stop.reason}"
            stop.usage = usage
            if stop is error:
                raise
            raise stop from error
        except github_api.ApiError:
            records = None
        if records is None:
            usage.unread += 1
            continue
        usage.sampled += 1
        usage.records += records
    return usage


def _sum(records: Iterable[dict[str, Any]], key: str) -> int:
    return sum(int(r.get(key) or 0) for r in records)


def _counts(records: Iterable[dict[str, Any]], key: str) -> dict[str, int]:
    total: dict[str, int] = {}
    for record in records:
        for name, count in (record.get(key) or {}).items():
            if isinstance(count, int):
                total[str(name)] = total.get(str(name), 0) + count
    return total


def lowest_quota(records: Iterable[dict[str, Any]]) -> dict[str, tuple[int, int]]:
    """The lowest remaining quota seen per credential and resource, as (remaining, limit)."""
    lowest: dict[str, tuple[int, int]] = {}
    for record in records:
        for key, quota in (record.get("quota") or {}).items():
            remaining, limit = (quota or {}).get("remaining"), (quota or {}).get("limit")
            if isinstance(remaining, int) and isinstance(limit, int):
                if key not in lowest or remaining < lowest[key][0]:
                    lowest[key] = (remaining, limit)
    return lowest


def _number(value: float | None) -> str:
    return "-" if value is None else f"{value:,.0f}"


def render(usages: list[SourceUsage], days: int) -> list[str]:
    records = [r for u in usages for r in u.records]
    lines = ["", "#### GitHub API", "",
             f"Measured: the `PRKS API usage` records of up to {SAMPLE} sampled runs per workflow. "
             "Estimated: the sampled mean per run times the workflow's runs in the window.", "",
             "| Workflow | Runs | Sampled | Measured requests | Per run | Estimated requests | Retries "
             "| Rate-limited | Failed |",
             "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"]
    estimated = 0.0
    unknown = []
    for usage in usages:
        if usage.error:
            lines.append(f"| {usage.workflow} | - | - | {usage.error} | - | - | - | - | - |")
            unknown.append(usage.workflow)
            continue
        estimate = usage.estimate()
        if estimate is None:
            unknown.append(usage.workflow)
        else:
            estimated += estimate
        per_run = usage.requests / usage.sampled if usage.sampled else None
        notes = [f"{usage.unread} unread"] if usage.unread else []
        notes += [usage.stopped] if usage.stopped else []
        sampled = f"{usage.sampled}" + (f" ({', '.join(notes)})" if notes else "")
        limited = _sum(usage.records, "primary_limited") + _sum(usage.records, "secondary_limited")
        lines.append(f"| {usage.workflow} | {_number(usage.runs)} | {sampled} | {usage.requests:,} | "
                     f"{'-' if per_run is None else f'{per_run:.1f}'} | {_number(estimate)} | "
                     f"{_sum(usage.records, 'retries')} | {limited} | {_sum(usage.records, 'failed')} |")
    hours = days * 24
    lines += ["", f"Estimated total: about {estimated:,.0f} requests in {days} days, "
                  f"{estimated / hours:,.0f} an hour" + (f" ({len(unknown)} workflows unknown)" if unknown else "")
              + ". Measured REST and GraphQL in the sample: "
              f"{_sum(records, 'rest'):,} and {_sum(records, 'graphql'):,}."]
    credentials = _counts(records, "credentials")
    if credentials:
        lines.append("Measured requests by credential: "
                     + ", ".join(f"{name} {count:,}" for name, count in sorted(credentials.items())) + ".")
    lowest = lowest_quota(records)
    if lowest:
        lines.append("Lowest quota seen: " + ", ".join(
            f"{key} {remaining:,} of {limit:,}" for key, (remaining, limit) in sorted(lowest.items())) + ".")
    deferred, avoided = _counts(records, "deferred"), _counts(records, "avoided")
    if deferred or avoided:
        lines.append("Work deferred for quota: " + (", ".join(f"{k} {v}" for k, v in sorted(deferred.items())) or "none")
                     + ". Requests avoided: " + (", ".join(f"{k} {v}" for k, v in sorted(avoided.items())) or "none")
                     + ".")
    lines.append("Not measured: " + "; ".join(UNMEASURED) + ".")
    return lines


@dataclass
class Section:
    lines: list[str]
    limited: github_api.RateLimited | None = None


def section(request: Request, since: datetime, days: int, *,
            reserve: Callable[[], bool] = lambda: False) -> Section:
    """The section's lines, and the rate limit that stopped the reading, if one did.

    ``reserve`` is True when the caller's remaining quota is at its reserve:
    the reading then stops before the next request.
    """

    def guarded(method: str, path: str, *args: Any) -> Any:
        if reserve():
            raise Stopped("quota reserve")
        return request(method, path, *args)

    usages: list[SourceUsage] = []
    for index, source in enumerate(SOURCES):
        try:
            usages.append(read_source(guarded, source, since))
        except Stopped as stop:
            if stop.usage is not None:
                usages.append(stop.usage)
                index += 1
            usages += [SourceUsage(left.workflow, error=f"not read: {stop.reason}") for left in SOURCES[index:]]
            return Section(render(usages, days), stop.error)
    return Section(render(usages, days))
