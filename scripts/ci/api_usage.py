"""The weekly CI report's "GitHub API" section.

Each PRKS script that calls the API prints one ``PRKS API usage`` notice per
run (``github_api.emit_usage``). This module reads those notices from a sample
of each instrumented job's runs in the report window, and sums them.

Measured numbers come from the sampled records. Estimated numbers scale the
sampled mean per run to every run of the workflow in the window. Third-party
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


SOURCES = (
    Source("review-aware-ci-resume.yml", ("Resume deferred tests",)),
    Source("integration-freshness.yml", ("Freshness check",)),
    Source("test-gate.yml", ("Review-aware CI",)),
    Source("e2e-gate.yml", ("Review-aware CI",)),
    Source("deployment-validation.yml", ("Review-aware CI",)),
    Source("e2e-classic-distribution-gate.yml", ("Review-aware CI",)),
    Source("master-ci.yml", ("Run the full workflows on master",)),
    Source("sonarcloud.yml", ("SonarCloud scan",)),
    Source("scheduled-report.yml", ("Weekly CI report", "Report scheduled result")),
    Source("mutation-testing.yml", ("Update the mutation report issue",)),
)
# Requests no usage record counts, by who sends them.
UNMEASURED = (
    "actions/dependency-review-action (Dependency Review)",
    "github/codeql-action (CodeQL)",
    "zizmor online audits",
    "actions/create-github-app-token",
    "artifact actions (upload-artifact, download-artifact)",
    "actions/github-script steps (noisy bot comment minimizer, Project #3 automation, issue dependency writer)",
    "gh CLI steps (release, wiki publishing)",
)
# Runs read per workflow. Each costs a jobs read and, where the job ran, an annotations read.
SAMPLE = 6


@dataclass
class SourceUsage:
    workflow: str
    runs: int | None = None
    sampled: int = 0
    records: list[dict[str, Any]] = field(default_factory=list)
    unread: int = 0
    error: str | None = None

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


def read_source(request: Request, source: Source, since: datetime, sample: int = SAMPLE) -> SourceUsage:
    """One workflow's usage records from its ``sample`` newest runs since ``since``."""
    usage = SourceUsage(source.workflow)
    created = quote(">=" + since.strftime("%Y-%m-%dT%H:%M:%SZ"))
    try:
        page = request("GET", f"actions/workflows/{source.workflow}/runs?created={created}&per_page={sample}")
    except github_api.ApiError as error:
        usage.error = f"runs not listed ({error.kind})"
        return usage
    total = (page or {}).get("total_count")
    usage.runs = total if isinstance(total, int) else None
    for run in ((page or {}).get("workflow_runs") or [])[:sample]:
        if run.get("status") != "completed":
            continue
        try:
            jobs = (request("GET", f"actions/runs/{int(run['id'])}/jobs?per_page=100") or {}).get("jobs") or []
            found: list[dict[str, Any]] = []
            for job in jobs:
                if job.get("name") in source.jobs and _ran(job):
                    annotations = request("GET", f"check-runs/{int(job['id'])}/annotations?per_page=50") or []
                    found += [record for a in annotations if a.get("title") == github_api.USAGE_TITLE
                              for record in [github_api.parse_usage(str(a.get("message") or ""))] if record]
        except github_api.ApiError:
            usage.unread += 1
            continue
        usage.sampled += 1
        usage.records += found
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
        sampled = f"{usage.sampled}" + (f" ({usage.unread} unread)" if usage.unread else "")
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


def section(request: Request, since: datetime, days: int) -> list[str]:
    return render([read_source(request, source, since) for source in SOURCES], days)
