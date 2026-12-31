#!/usr/bin/env python3
"""Turn scheduled test results into GitHub issues, so nobody has to read the Actions page.

Two reports, both stdlib-only and driven by the workflow's ``GITHUB_TOKEN``:

``failure``
    The last job of a scheduled workflow. When the run failed, it opens the
    issue "Scheduled check failing: <workflow>" (label ``scheduled-check``)
    with the run link and the failed jobs, or comments on that issue when it
    is already open. When the run passed and the issue is open, it comments
    that the check passes again and closes it. One issue per workflow, never
    one per run.

``mutation``
    Mutation testing never fails on survivors, so each target keeps one
    comment, edited in place, on the standing issue "Mutation testing report"
    (label ``mutation-report``). Editing does not notify anyone. A new comment,
    which does notify, is posted only when a target has more survivors than
    its last report. The matrix legs hold no issue token: each hands its
    result to one report job as the step output ``result-<target>``, and that
    job (never run for a pull request) updates the issue. On pull requests a
    dry run checks that every target handed over a result. The planted
    PostgreSQL defects (``pg-planted``) keep one comment per defect set,
    with the job time, and count only survivors without a recorded
    equivalence reason.

``ci``
    Once a week, one comment, edited in place, on the standing issue "CI cost
    and failure report" (label ``ci-report``): the last seven days of runs of
    each gate workflow in ``CI_WORKFLOWS``, by class, with job-minutes, and the
    findings of each advisory job in ``ADVISORIES``, read from the summary
    artifact of its newest master run, as clean, failed, missing, stale or
    incomplete. A cancelled run with a newer run in its concurrency group is
    superseded: the expected cost of fast feedback, never a failure. A run
    whose only failures are review deferrals (docs/review-aware-ci.md) is
    deferred, never failed or flaky.
    A finding is (tool, rule, location); the comment keeps the last findings in
    a hidden state block, so each one is new, persistent or resolved. A new
    comment, which notifies, is posted only for a new finding or a workflow
    that newly fails on master. Its "CI timing" section (``ci_timing.py``)
    compares master full runs with the accepted reference; a slowdown
    notifies once, when a second report in a row confirms it.

Usage::

    python scripts/ci/scheduled_report.py failure --workflow NAME --run-id ID --conclusion failure
    MUTATION_OUTPUTS='{...}' python scripts/ci/scheduled_report.py mutation --run-id ID [--dry-run]
    python scripts/ci/scheduled_report.py ci --run-id ID [--dry-run]
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import http.client
import io
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.request
import zipfile
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci import api_usage, ci_timing, github_api, perf_signal, review_gate, timing_record  # noqa: E402
from scripts.ci.github_api import API_VERSION, ApiError  # noqa: E402,F401
from scripts.perf import results as bench_results  # noqa: E402
FAILURE_LABEL = "scheduled-check"
MUTATION_LABEL = "mutation-report"
MUTATION_TITLE = "Mutation testing report"
CI_LABEL = "ci-report"
CI_TITLE = "CI cost and failure report"
MASTER_CI = "Master CI after merges"
# Only the workflow token's own comments are state; anyone else's marker is ignored.
REPORTER_LOGIN = "github-actions[bot]"
_LABEL_COLORS = {FAILURE_LABEL: "d73a4a", MUTATION_LABEL: "fbca04", CI_LABEL: "5319e7"}
_FOOTER = "\n\n---\n_Posted by `scripts/ci/scheduled_report.py`._"
_TARGET = re.compile(r"[a-z0-9-]{1,40}\Z")
_STATE = re.compile(r"<!-- mutation-report:([a-z0-9-]+) survived=(\d+) -->")


GET_ATTEMPTS = 3


class Client(Protocol):
    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any: ...


class ArtifactClient(Client, Protocol):
    def download(self, path: str, limit: int) -> bytes: ...


class ReportClient(ArtifactClient, Protocol):
    def writes_low(self, reserve: int) -> bool: ...

    def reads_spend_write_quota(self) -> bool: ...


class GitHubClient:
    """Minimal REST client; ``path`` is relative to ``repos/<owner>/<repo>``.

    Reads use ``read_token`` (the PRKS CI GitHub App's, when the workflow
    minted one); writes always use ``token``, the job's ``GITHUB_TOKEN``.
    """

    def __init__(self, token: str, repo: str, api_url: str = "https://api.github.com", *,
                 read_token: str | None = None, read_credential: str = "app",
                 policy: github_api.Policy | None = None, usage: github_api.Usage | None = None,
                 user_agent: str = "prks-scheduled-report") -> None:
        self.usage = usage if usage is not None else github_api.Usage()
        policy = policy or github_api.Policy(max_attempts=GET_ATTEMPTS)
        self._base = f"repos/{repo}"
        self.writer = github_api.Transport(token, api_url=api_url, user_agent=user_agent, credential="job",
                                           policy=policy, usage=self.usage)
        self.reader = self.writer
        if read_token and read_token != token:
            self.reader = github_api.Transport(read_token, api_url=api_url, user_agent=user_agent,
                                               credential=read_credential, policy=policy, usage=self.usage)

    @classmethod
    def from_env(cls, repo: str | None = None, api_url: str | None = None, **kwargs: Any) -> GitHubClient:
        read, write, credential = github_api.tokens_from_env()
        return cls(write, repo or os.environ["GITHUB_REPOSITORY"],
                   api_url or os.environ.get("GITHUB_API_URL") or "https://api.github.com",
                   read_token=read, read_credential=credential, **kwargs)

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        transport = self.reader if method == "GET" else self.writer
        return transport.call(method, f"{self._base}/{path.lstrip('/')}", body).json()

    def writes_low(self, reserve: int) -> bool:
        """True when the write token's last answers left fewer than ``reserve`` requests."""
        return self.writer.low(reserve)

    def reads_spend_write_quota(self) -> bool:
        return self.reader is self.writer

    def graphql(self, query: str, variables: dict[str, Any]) -> Any:
        """A GraphQL query (never a mutation) with the read token. Raises ApiError on any GraphQL error."""
        payload = self.reader.call("POST", "graphql", {"query": query, "variables": variables},
                                   idempotent=True, graphql=True).json()
        if not isinstance(payload, dict) or payload.get("errors") or not isinstance(payload.get("data"), dict):
            raise ApiError(200, "POST", "graphql", "the GraphQL answer has errors or no data", kind="malformed")
        return payload["data"]

    def download(self, path: str, limit: int) -> bytes:
        """The bytes behind a redirecting endpoint (an artifact zip), at most ``limit``."""
        answer = self.reader.call("GET", f"{self._base}/{path.lstrip('/')}", redirect=False)
        if 200 <= answer.status < 300:
            return _bounded_bytes(answer.body, limit, path)
        location = (answer.headers.get("Location", "") if answer.headers is not None else "") or ""
        if not location.startswith("https://"):
            raise ApiError(answer.status, "GET", path, "no https redirect to the artifact")
        for attempt in range(1, GET_ATTEMPTS + 1):
            # The token is for the API only: the storage URL it redirects to is signed.
            storage = urllib.request.Request(location, headers={"User-Agent": "prks-scheduled-report"})
            try:
                with urllib.request.urlopen(storage, timeout=60) as response:  # nosec B310
                    return _bounded(response, limit, path)
            except urllib.error.HTTPError as error:
                failure = ApiError(error.code, "GET", path, "artifact storage")
            except (OSError, http.client.HTTPException):
                failure = ApiError(0, "GET", path, "artifact storage", kind="network")
            if not failure.transient or attempt == GET_ATTEMPTS:
                raise failure
            time.sleep(2.0 * attempt)
        raise AssertionError("unreachable")


def _bounded_bytes(raw: bytes, limit: int, path: str) -> bytes:
    if len(raw) > limit:
        raise ApiError(0, "GET", path, "the download exceeds its size limit", kind="invalid")
    return raw


def _bounded(response: Any, limit: int, path: str) -> bytes:
    return _bounded_bytes(bytes(response.read(limit + 1)), limit, path)


def _find_issue(client: Client, label: str, title: str, state: str = "open") -> dict[str, Any] | None:
    """The issue (not pull request) with ``label`` and exactly ``title``: oldest open, or latest closed."""
    order = "sort=created&direction=asc" if state == "open" else "sort=updated&direction=desc"
    issues = client.request("GET", f"issues?state={state}&labels={label}&per_page=100&{order}")
    for issue in issues or []:
        if "pull_request" not in issue and issue.get("title") == title:
            return issue
    return None


def _open_issue(client: Client, label: str, title: str) -> dict[str, Any] | None:
    return _find_issue(client, label, title)


def _ensure_label(client: Client, label: str) -> None:
    try:
        client.request("POST", "labels", {"name": label, "color": _LABEL_COLORS[label]})
    except ApiError as error:
        if error.status != 422:  # 422: the label already exists
            raise


def _create_issue(client: Client, label: str, title: str, body: str) -> dict[str, Any]:
    _ensure_label(client, label)
    return client.request("POST", "issues", {"title": title, "body": body, "labels": [label]})


# --- failure issues ---------------------------------------------------------


def _master_ci_failures(client: Client, run_id: int) -> list[str]:
    """What the master CI run recorded for each workflow that did not pass.

    One job waits for every workflow, so its job name does not say which one
    failed. The job leaves one error annotation per such workflow.
    """
    root = str(Path(__file__).resolve().parents[2])
    if root not in sys.path:
        sys.path.insert(0, root)
    from scripts.ci.master_ci import ANNOTATION_TITLE

    jobs = client.request("GET", f"actions/runs/{run_id}/jobs?filter=latest&per_page=100")
    failing = []
    for job in (jobs or {}).get("jobs", []):
        annotations = client.request("GET", f"check-runs/{job['id']}/annotations?per_page=100")
        failing += [str(a["message"]) for a in annotations or [] if a.get("title") == ANNOTATION_TITLE]
    return failing


def failure_title(workflow: str) -> str:
    return f"Scheduled check failing: {workflow}"


def failed_jobs(client: Client, run_id: int) -> list[str]:
    jobs = client.request("GET", f"actions/runs/{run_id}/jobs?filter=latest&per_page=100")
    return sorted(
        str(job["name"]) for job in (jobs or {}).get("jobs", [])
        if job.get("conclusion") in ("failure", "timed_out")
    )


def failure_text(workflow: str, run_url: str, jobs: list[str], workflows: list[str] | None = None,
                 workflows_error: str | None = None) -> str:
    lines = [f"The scheduled run of **{workflow}** failed: {run_url}", ""]
    if jobs:
        lines += ["Failed jobs:", *(f"- {name}" for name in jobs)]
    else:
        lines.append("No job reported a failure; open the run for the reason.")
    if workflows:
        lines += ["", "Workflows that did not pass in this run:", *(f"- {name}" for name in workflows)]
    if workflows_error:
        lines += ["", f"Could not read which workflows failed ({workflows_error}); open the run for them."]
    lines += ["", "This issue closes itself when the next scheduled run passes."]
    return "\n".join(lines) + _FOOTER


def report_failure(client: Client, workflow: str, run_id: int, run_url: str, conclusion: str) -> str:
    """Open, comment on or close the workflow's failure issue. Returns what it did."""
    title = failure_title(workflow)
    issue = _open_issue(client, FAILURE_LABEL, title)
    if conclusion == "success":
        if issue is None:
            return "nothing to do"
        client.request("POST", f"issues/{issue['number']}/comments",
                       {"body": f"The scheduled run passes again: {run_url}" + _FOOTER})
        client.request("PATCH", f"issues/{issue['number']}", {"state": "closed", "state_reason": "completed"})
        return f"closed #{issue['number']}"
    workflows, workflows_error = None, None
    if workflow == MASTER_CI:
        try:
            workflows = _master_ci_failures(client, run_id)
        except Exception as error:  # noqa: BLE001 - the details are optional, the issue is not
            workflows_error = f"{type(error).__name__}: {error}"
    text = failure_text(workflow, run_url, failed_jobs(client, run_id), workflows, workflows_error)
    if issue is None:
        # A failure that comes back reopens its old issue, keeping the history in one place.
        closed = _find_issue(client, FAILURE_LABEL, title, state="closed")
        if closed is not None:
            client.request("PATCH", f"issues/{closed['number']}", {"state": "open"})
            client.request("POST", f"issues/{closed['number']}/comments", {"body": "Failing again.\n\n" + text})
            return f"reopened #{closed['number']}"
        created = _create_issue(client, FAILURE_LABEL, title, text)
        return f"opened #{created['number']}"
    client.request("POST", f"issues/{issue['number']}/comments", {"body": "Failed again.\n\n" + text})
    return f"commented on #{issue['number']}"


# --- mutation report --------------------------------------------------------


_PLANTED_SETS = ("high-risk", "all")
_NOT_RESULTS = ("infrastructure", "timeout", "invalid_not_applied", "invalid_syntax", "baseline_failed")


@dataclass(frozen=True)
class MutationResult:
    target: str
    stats: dict[str, int]
    survivors: tuple[tuple[str, int], ...]
    # Planted defects only: the defect set, the run's seconds and the
    # survivors with a recorded equivalence reason (name, reason).
    selection: str = ""
    seconds: int = 0
    equivalent: tuple[tuple[str, str], ...] = ()

    @property
    def key(self) -> str:
        """The sticky comment's name: one per target, and one per planted defect set."""
        return f"{self.target}-{self.selection}" if self.selection else self.target

    @property
    def open_survivors(self) -> int:
        """Survivors that still need a test: equivalent ones are explained."""
        return self.stats["survived"] - len(self.equivalent)

    @property
    def complete(self) -> bool:
        """False for a planted run in which a defect gave no result: its counts are partial.

        A mutant that times out is a result: the runner hands over only complete mutant runs.
        """
        return not self.selection or not any(self.stats.get(key, 0) for key in _NOT_RESULTS)


def parse_result(text: str) -> MutationResult:
    """One ``result-<target>`` output of ``mutation_testing.py run --json``."""
    data = json.loads(text)
    target = data["target"]
    if not isinstance(target, str) or not _TARGET.fullmatch(target):
        raise ValueError("invalid mutation target name")
    stats = {str(key): int(value) for key, value in data["stats"].items()}
    survivors = tuple((str(name), int(count)) for name, count in data["survivors_by_function"])
    if data.get("kind", "mutants") == "mutants":
        return MutationResult(target, stats, survivors)
    if data["kind"] != "planted" or data.get("set") not in _PLANTED_SETS:
        raise ValueError("invalid planted defect result")
    equivalent = tuple((str(name), str(reason)) for name, reason in data["equivalent"])
    for name, _ in survivors + equivalent:
        if not _TARGET.fullmatch(name):
            raise ValueError("invalid planted defect name")
    return MutationResult(target, stats, survivors, data["set"], int(data["seconds"]), equivalent)


def results_from_outputs(outputs: str, targets: list[str]) -> tuple[list[MutationResult], list[str]]:
    """The results in the mutation job's merged outputs (JSON), and the targets without one."""
    merged = json.loads(outputs or "{}")
    found: list[MutationResult] = []
    missing: list[str] = []
    for target in targets:
        text = merged.get(f"result-{target}") if isinstance(merged, dict) else None
        if not text:
            missing.append(target)
            continue
        result = parse_result(text)
        if result.target != target:
            raise ValueError(f"result-{target} holds the result of {result.target}")
        found.append(result)
    return found, missing


def previous_survivors(body: str, target: str) -> int | None:
    for name, count in _STATE.findall(body or ""):
        if name == target:
            return int(count)
    return None


def planted_comment(result: MutationResult, run_url: str, previous: int | None) -> str:
    stats = result.stats
    change = "" if previous is None else f" (last report: {previous})"
    # An incomplete run proves no change: the marker keeps the last complete baseline.
    if result.complete:
        state = f"survived={result.open_survivors}"
    else:
        state = "incomplete" if previous is None else f"survived={previous}"
    lines = [
        f"<!-- mutation-report:{result.key} {state} -->",
        f"### `{result.target}`: planted PostgreSQL defects, `{result.selection}` set",
        "",
    ]
    if not result.complete:
        lines += ["**Incomplete run:** some defects gave no result, so these counts are partial. "
                  "The survivor baseline stays at the last complete run.", ""]
    lines += [
        f"{stats['total']} defects in {result.seconds / 60:.1f} min: {stats['killed']} killed "
        f"({stats['killed_assertion']} by an assertion, {stats['killed_error']} by an error), "
        f"**{result.open_survivors} survived**{change}, {len(result.equivalent)} equivalent, "
        f"{stats['infrastructure']} infrastructure, {stats['timeout']} timed out. Run: {run_url}",
    ]
    invalid = stats["invalid_not_applied"] + stats["invalid_syntax"] + stats["baseline_failed"]
    if invalid:
        lines += ["", f"{invalid} defects did not run (stale text, a syntax error or a failing baseline); "
                      "the run failed."]
    if result.survivors:
        lines += ["", "| Surviving defect |", "| --- |"]
        lines += [f"| `{name}` |" for name, _ in result.survivors]
    if result.equivalent:
        lines += ["", "| Equivalent defect | Reason |", "| --- | --- |"]
        lines += [f"| `{name}` | {reason} |" for name, reason in result.equivalent]
    return "\n".join(lines) + _FOOTER


def mutation_comment(result: MutationResult, run_url: str, previous: int | None) -> str:
    if result.selection:
        return planted_comment(result, run_url, previous)
    stats = result.stats
    change = "" if previous is None else f" (last report: {previous})"
    lines = [
        f"<!-- mutation-report:{result.target} survived={stats['survived']} -->",
        f"### `{result.target}`",
        "",
        f"{stats['total']} mutants: {stats['killed']} killed, **{stats['survived']} survived**{change}, "
        f"{stats['no_tests']} not reached by the tests, {stats['timeout']} timed out. Run: {run_url}",
    ]
    if result.survivors:
        lines += ["", "| Surviving mutants in | Count |", "| --- | ---: |"]
        lines += [f"| `{func}` | {count} |" for func, count in result.survivors]
    return "\n".join(lines) + _FOOTER


MUTATION_BODY = (
    "The weekly **Mutation testing (advisory)** workflow keeps one comment per target "
    "below, edited in place each run (an edit sends no notification).\n\n"
    "A new comment, which does notify, appears only when a target has more surviving "
    "mutants than its last report. A survivor is a change no test noticed: add an "
    "assertion, or note it as equivalent. Reproduce with "
    "`python scripts/ci/mutation_testing.py run TARGET --keep DIR`.\n\n"
    "`pg-planted` runs the planted PostgreSQL defects of `scripts/ci/planted_defects.py`: "
    "the high-risk set weekly, every defect on manual dispatch, one comment per set.\n\n"
    "An incomplete run opens a separate `scheduled-check` issue." + _FOOTER
)


def ensure_mutation_issue(client: Client) -> int:
    issue = _open_issue(client, MUTATION_LABEL, MUTATION_TITLE)
    if issue is None:
        issue = _create_issue(client, MUTATION_LABEL, MUTATION_TITLE, MUTATION_BODY)
    return int(issue["number"])


def _comments(client: Client, number: int) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    page = 1
    while True:
        batch = client.request("GET", f"issues/{number}/comments?per_page=100&page={page}") or []
        found += batch
        if len(batch) < 100:
            return found
        page += 1


def report_mutation(client: Client, number: int, result: MutationResult, run_url: str) -> str:
    """Edit the target's sticky comment; post a new one if survivors went up."""
    marker = f"<!-- mutation-report:{result.key} "
    sticky = next(
        (c for c in _comments(client, number)
         if str(c.get("body", "")).startswith(marker)
         and (c.get("user") or {}).get("login") == REPORTER_LOGIN),
        None,
    )
    previous = previous_survivors(sticky["body"], result.key) if sticky else None
    body = mutation_comment(result, run_url, previous)
    survived = result.open_survivors
    rose = result.complete and previous is not None and survived > previous
    if rose:
        # Notify before the sticky comment moves the baseline: if this post
        # fails, the next run still sees the old count and notifies again.
        client.request("POST", f"issues/{number}/comments", {
            "body": f"**`{result.key}`: survivors went from {previous} to {survived}.** "
                    f"The target's comment lists them. Run: {run_url}" + _FOOTER,
        })
    if sticky is None:
        client.request("POST", f"issues/{number}/comments", {"body": body})
    else:
        client.request("PATCH", f"issues/comments/{sticky['id']}", {"body": body})
    if rose:
        return f"{result.key}: survivors up {previous} -> {survived}"
    if not result.complete:
        return f"{result.key}: incomplete, {survived} survivors seen; baseline kept"
    return f"{result.key}: {survived} survivors"


# --- CI report --------------------------------------------------------------

# The gate workflows a pull request waits for (master CI runs them too).
CI_WORKFLOWS = (
    "test-gate.yml",
    "e2e-gate.yml",
    "static-analysis.yml",
    "sonarcloud.yml",
    "e2e-classic-distribution-gate.yml",
    "deployment-validation.yml",
)
# Jobs that only check their dependencies' results (``needs`` with
# ``always()`` or ``!cancelled()``): their failure follows the failure of a dependency.
E2E_PUSH_SET = "E2E push set (the label full-e2e runs all tests)"
AGGREGATORS = {
    "deployment-validation.yml": frozenset({"Deployment validation gate",
                                            "Deployment validation (waits for the label full-e2e)"}),
    "e2e-gate.yml": frozenset({"Full E2E gate", E2E_PUSH_SET}),
    "test-gate.yml": frozenset({"PostgreSQL helper tests"}),
}
CI_DAYS = 7
# A gate runs several hundred times a week: job-minutes come from this many
# runs per workflow, spread evenly over the week, to stay inside the token's
# hourly request budget.
CI_SAMPLE = 60
# Failed runs per workflow whose jobs are read to find infrastructure failures.
CI_FAILED_READ = 60
# Pull request runs per workflow whose jobs are read to find review deferrals.
CI_DEFERRAL_READ = 60
# GitHub returns at most this many runs for one filtered run search.
RUN_CAP = 1000
BRANCH = "master"
# Runs of master itself. A pull request (a fork's ``master`` branch included)
# is never one.
MASTER_EVENTS = frozenset({"push", "schedule", "workflow_dispatch"})
CI_CLASSES = ("passed", "superseded", "deferred", "unread", "cancelled", "infrastructure", "flaky", "regression",
              "failed", "other")
# Keep equal to DEFER_STEP and GATED_WORKFLOWS in scripts/ci/review_gate.py.
DEFER_STEP = "Defer expensive tests"
# The workflows that a label also starts.
LABELLED = frozenset({"e2e-gate.yml", "e2e-classic-distribution-gate.yml", "deployment-validation.yml"})
DEFERRING = frozenset({"test-gate.yml", "e2e-gate.yml", "e2e-classic-distribution-gate.yml",
                       "deployment-validation.yml"})
_FAILED = frozenset({"failure", "timed_out", "startup_failure"})
_SETUP_STEP = re.compile(r"(Set up job|Initialize containers|Set ?up\b|Checkout\b|Install\b)", re.IGNORECASE)
_CI_MARKER = "<!-- ci-report -->"
_CI_STATE = re.compile(r"<!-- ci-report-state (\{.*?\}) -->", re.DOTALL)
_UNSAFE = re.compile(r"[^A-Za-z0-9 _.,:;/@#+=()\[\]{}*~'!?$%&^-]")
_HASH = re.compile(r"[0-9a-f]{12}\Z")
# The state keeps every finding as a short hash, and the text of only this
# many per tool: a comment holds at most 65536 characters.
MAX_TEXT = 40
MAX_ROWS = 40
MAX_COMMENT = 65_000
MAX_ARTIFACT_BYTES = 40 * 1024 * 1024
MAX_SUMMARY_BYTES = 24 * 1024 * 1024
_GRYPE_SEVERITIES = frozenset({"Critical", "High"})
# A scan's state in the report. Only clean and failed are read results.
SCAN_STATES = ("clean", "failed", "missing", "stale", "incomplete")

Finding = tuple[str, str]


def _text(value: Any, limit: int) -> str:
    """A rule or location as one safe table cell: no Markdown, HTML or comment end."""
    return _UNSAFE.sub("?", " ".join(str(value).split()))[:limit] or "-"


def _finding(rule: Any, location: Any) -> Finding:
    """A finding as the tool reports it: its identity, never cut or rewritten."""
    return str(rule), str(location)


def display(finding: Finding) -> Finding:
    """The bounded, safe text of a finding, for the report only."""
    return _text(finding[0], 60), _text(finding[1], 100)


def fingerprint(tool: str, finding: Finding, key: bytes | None = None) -> str:
    """The finding's identity, from the complete tool, rule and location.

    With ``key`` it is an HMAC: the state block is public, and an unkeyed hash
    of a CVE id and a package name can be found again by trying them all.
    """
    payload = json.dumps([tool, *finding]).encode()
    digest = hmac.new(key, payload, hashlib.sha256) if key else hashlib.sha256(payload)
    return digest.hexdigest()[:12]


def key_version(key: bytes | None) -> str | None:
    """A non-secret name of the key: a new key takes a fresh baseline, not a flood of notices."""
    return hmac.new(key, b"prks-ci-report-key-version", hashlib.sha256).hexdigest()[:8] if key else None


def parse_grype(raw: bytes) -> set[Finding]:
    matches = json.loads(raw)["matches"]
    return {
        _finding(match["vulnerability"]["id"], match["artifact"]["name"])
        for match in matches
        if match["vulnerability"].get("severity") in _GRYPE_SEVERITIES
    }


class ScanDidNotRun(ValueError):
    """The summary says the scan stopped before it tested anything."""


def parse_schemathesis(raw: bytes) -> set[Finding]:
    data = json.loads(raw)
    if data.get("format") != "prks-schemathesis-summary-v1":
        raise ValueError("unknown Schemathesis summary format")
    if data.get("complete") is not True:
        raise ScanDidNotRun("the scan did not run")
    return {_finding(item["rule"], item["location"]) for item in data["findings"]}


def parse_axe(raw: bytes) -> set[Finding]:
    return {
        _finding(rule["rule"], surface["surface"])
        for surface in json.loads(raw)["surfaces"] for rule in surface["violations"]
    }


def parse_knip(raw: bytes) -> set[Finding]:
    found: set[Finding] = set()
    for row in json.loads(raw)["issues"]:
        for kind, items in row.items():
            if kind in ("file", "owners") or not isinstance(items, list):
                continue
            for item in items:
                group = item if isinstance(item, list) else [item]
                names = ",".join(f"{entry.get('namespace') or ''}{'.' if entry.get('namespace') else ''}"
                                 f"{entry.get('name') or ''}" for entry in group)
                found.add(_finding(kind, f"{row['file']}:{names}" if names else row["file"]))
    return found


def parse_import_linter(raw: bytes) -> set[Finding]:
    text = raw.decode("utf-8", "replace")
    if not re.search(r"^Contracts: \d+ kept, \d+ broken\.$", text, re.MULTILINE):
        raise ValueError("the Import Linter output has no contract summary")
    return {_finding(name, ".importlinter") for name in re.findall(r"^(.+) BROKEN$", text, re.MULTILINE)}


@dataclass(frozen=True)
class Advisory:
    tool: str
    workflow: str
    artifact: str
    member: str
    parse: Callable[[bytes], set[Finding]]
    # The scan's job, when its workflow runs other jobs too.
    job: str | None = None
    # Vulnerability and request details never go in a public issue (AGENTS.md,
    # SECURITY.md): the comment shows counts only, and the state keyed hashes.
    private: bool = False


ADVISORIES = (
    Advisory("grype", "runtime-sbom-pilot.yml", "prks-runtime-grype-advisory",
             "prks-runtime.grype.json", parse_grype, private=True),
    Advisory("schemathesis", "schemathesis-readonly-pilot.yml", "schemathesis-readonly-summary",
             "prks-schemathesis-summary.json", parse_schemathesis, private=True),
    Advisory("schemathesis-mutations", "schemathesis-mutations.yml", "schemathesis-mutations-summary",
             "prks-schemathesis-summary.json", parse_schemathesis, private=True),
    Advisory("axe", "axe-playwright-advisory.yml", "synthetic-axe-advisory", "prks-axe-advisory.json", parse_axe),
    Advisory("knip", "static-analysis.yml", "knip-advisory", "prks-knip.json", parse_knip,
             job="Knip unused code (advisory)"),
    Advisory("import-linter", "static-analysis.yml", "import-linter-advisory",
             "prks-import-linter.txt", parse_import_linter, job="Import Linter layer contracts (advisory)"),
)


@dataclass(frozen=True)
class AdvisoryRead:
    tool: str
    state: str
    run_url: str | None = None
    findings: frozenset[Finding] | None = None
    note: str = ""
    minutes: float | None = None


def _time(value: Any) -> datetime | None:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")) if value else None
    except ValueError:
        return None


def _paged(client: Client, path: str, key: str, pages: int = 20) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    for page in range(1, pages + 1):
        batch = (client.request("GET", f"{path}&per_page=100&page={page}") or {}).get(key) or []
        found += batch
        if len(batch) < 100:
            break
    return found


def on_master(run: dict[str, Any], repo: str) -> bool:
    """A run of this repository's master itself, not a pull request from a branch named master."""
    return (run.get("head_branch") == BRANCH and run.get("event") in MASTER_EVENTS
            and (run.get("head_repository") or {}).get("full_name") == repo)


def concurrency_group(workflow: str, run: dict[str, Any]) -> str | None:
    """The run's concurrency group as its workflow names it, or None when no newer run cancels it."""
    event = run.get("event")
    attempt = int(run.get("run_attempt") or 1)
    if event == "pull_request":
        numbers = [pr.get("number") for pr in run.get("pull_requests") or []]
        # A fork's pull request lists no number: its repository and branch name it.
        key = f"pr-{numbers[0]}" if numbers else \
            f"pr-{(run.get('head_repository') or {}).get('full_name')}:{run.get('head_branch')}"
    else:
        key = f"ref-{run.get('head_branch')}"
    if workflow == "test-gate.yml":
        lane = "nightly" if event == "schedule" else key
        return f"{lane}-{run.get('id') if attempt > 1 else 'first'}"
    # A run that skipped every job is another label's, in a group of its own.
    if workflow in LABELLED and run.get("conclusion") == "skipped":
        return None
    if workflow == "e2e-gate.yml":
        if event == "workflow_dispatch":
            return None
        return (f"rerun-{run.get('head_sha')}-" if attempt > 1 else "") + key
    if workflow == "e2e-classic-distribution-gate.yml":
        return (key + (f"-rerun-{run.get('id')}" if attempt > 1 else "")
                if event == "pull_request" else None)
    if workflow == "deployment-validation.yml":
        return f"{key}-{run.get('id') if attempt > 1 else 'first'}" if event == "pull_request" else None
    return key


CLASSIC = "e2e-classic-distribution-gate.yml"
CLASSIC_SHARD = "Packaged classic bundles ("
CLASSIC_SMOKE = "Packaged classic smoke"
E2E = "e2e-gate.yml"
E2E_SHARD = "E2E ("

Jobs = Callable[[dict[str, Any]], list[dict[str, Any]]]


def run_scope(workflow: str, run: dict[str, Any], jobs: Jobs | None = None) -> str:
    """What the run tests: a pass proves nothing about a run that tested more.

    A pull request runs a plan (docs-only, affected E2E, packaged smoke) that
    may skip part of the gate. The nightly test gate repeats the unit tests and
    skips the PostgreSQL shards. A classic distribution dispatch may run only
    the packaged smoke, and an E2E dispatch only the push set. The run API does
    not show a run's inputs, so its jobs say it. A pass whose scope
    is unknown clears nothing; a failure whose tests never ran counts as full.
    """
    if run.get("event") == "pull_request":
        return "pull-request"
    if workflow == "test-gate.yml" and run.get("event") == "schedule":
        return "nightly-unit"
    if workflow not in (CLASSIC, E2E):
        return "full"
    attempt = int(run.get("run_attempt") or 1)
    ran = {str(job.get("name", "")) for job in (jobs(run) if jobs else [])
           if int(job.get("run_attempt") or attempt) == attempt
           and job.get("conclusion") not in (None, "skipped")}
    if workflow == E2E and E2E_PUSH_SET in ran:
        return "push-set"
    if any(name.startswith(E2E_SHARD if workflow == E2E else CLASSIC_SHARD) for name in ran):
        return "full"
    if CLASSIC_SMOKE in ran:
        return "smoke"
    return "unknown" if run.get("conclusion") == "success" else "full"


def job_minutes(jobs: list[dict[str, Any]]) -> float:
    total = 0.0
    for job in jobs:
        start, end = _time(job.get("started_at")), _time(job.get("completed_at"))
        if start and end and end > start:
            total += (end - start).total_seconds() / 60
    return total


def infrastructure_failure(jobs: list[dict[str, Any]], attempt: int, aggregators: frozenset[str] = frozenset()) -> bool:
    """Every failed job of the attempt timed out, lost its runner or failed in a setup step.

    An aggregator fails because a dependency failed, so it follows that
    dependency; an aggregator that failed alone failed on its own.
    """
    failed = [job for job in jobs if job.get("run_attempt", attempt) == attempt
              and job.get("conclusion") in ("failure", "timed_out")]
    if any(job.get("name") not in aggregators for job in failed):
        failed = [job for job in failed if job.get("name") not in aggregators]
    for job in failed:
        if job.get("conclusion") == "timed_out":
            continue
        if job.get("name") in aggregators:
            return False
        steps = [step for step in job.get("steps") or [] if step.get("conclusion") in ("failure", "timed_out")]
        if steps and not _SETUP_STEP.match(str(steps[0].get("name", ""))):
            return False
    return bool(failed)


def failed_only_at_deferral(job: dict[str, Any]) -> bool:
    """The job failed, and the review deferral step is its only step that did not pass."""
    steps = [step.get("name") for step in job.get("steps") or []
             if step.get("conclusion") not in (None, "success", "skipped", "neutral")]
    return job.get("conclusion") == "failure" and steps == [DEFER_STEP]


def deferred_attempt(jobs: list[dict[str, Any]], attempt: int) -> bool:
    """Every failed job of the attempt failed only at the review deferral step."""
    failed = [job for job in jobs if job.get("run_attempt", attempt) == attempt
              and job.get("conclusion") not in (None, "success", "skipped", "neutral")]
    return bool(failed) and all(failed_only_at_deferral(job) for job in failed)


class _Jobs:
    """Each run's jobs, all attempts, read once."""

    def __init__(self, client: Client) -> None:
        self._client = client
        self._cache: dict[int, list[dict[str, Any]]] = {}

    def __call__(self, run: dict[str, Any]) -> list[dict[str, Any]]:
        run_id = int(run["id"])
        if run_id not in self._cache:
            self._cache[run_id] = _paged(self._client, f"actions/runs/{run_id}/jobs?filter=all", "jobs")
        return self._cache[run_id]

    def read(self, run: dict[str, Any]) -> bool:
        return int(run["id"]) in self._cache


def _started(run: dict[str, Any]) -> str:
    return str(run.get("run_started_at") or run.get("created_at") or "")


def _superseded(workflow: str, run: dict[str, Any], runs: list[dict[str, Any]]) -> bool:
    """A newer run started in the cancelled run's concurrency group."""
    group = concurrency_group(workflow, run)
    if group is None:
        return False
    return any(other["id"] != run["id"] and _started(other) > _started(run)
               and concurrency_group(workflow, other) == group for other in runs)


def _passed_later(workflow: str, run: dict[str, Any], runs: list[dict[str, Any]], jobs: Jobs | None) -> bool:
    """A later run of the same SHA and the same scope passed."""
    created = str(run.get("created_at", ""))
    scope = run_scope(workflow, run, jobs)
    return any(other["id"] != run["id"] and str(other.get("created_at", "")) > created
               and other.get("head_sha") == run.get("head_sha") and other.get("conclusion") == "success"
               and run_scope(workflow, other, jobs) == scope for other in runs)


Deferral = Callable[[dict[str, Any], int], bool | None]


def classify_run(client: Client, workflow: str, repo: str, run: dict[str, Any], runs: list[dict[str, Any]],
                 jobs: Jobs | None, scope_jobs: Jobs | None = None, deferral: Deferral | None = None) -> str:
    """One completed run's class. ``jobs`` is None when the failed-run read budget is spent.

    ``scope_jobs`` reads the jobs that tell a classic run's scope; it is read
    only for the classic gate, so the job reads stay bounded. ``deferral``
    tells whether an attempt of a pull request run of a gated workflow only
    deferred its tests, or None when its jobs could not be read: such a run is
    ``unread``, never a failure or a flake.
    """
    conclusion = run.get("conclusion")
    attempt = int(run.get("run_attempt") or 1)
    deferring = deferral if run.get("event") == "pull_request" and workflow in DEFERRING else None
    if conclusion == "success":
        for previous in range(attempt - 1, 0, -1):
            earlier = client.request("GET", f"actions/runs/{run['id']}/attempts/{previous}") or {}
            if earlier.get("conclusion") not in _FAILED:
                continue
            only_deferred = deferring(run, previous) if deferring is not None else False
            if only_deferred is None:
                return "unread"
            if not only_deferred:
                return "flaky"
        return "passed"
    if conclusion == "cancelled":
        return "superseded" if _superseded(workflow, run, runs) else "cancelled"
    if conclusion not in _FAILED:
        # skipped, neutral, stale, action_required: neither a pass nor a failure.
        return "other"
    if conclusion == "failure" and deferring is not None:
        only_deferred = deferring(run, attempt)
        if only_deferred is None:
            return "unread"
        if only_deferred:
            return "deferred"
    aggregators = AGGREGATORS.get(workflow, frozenset())
    if conclusion == "startup_failure" or (jobs is not None and infrastructure_failure(jobs(run), attempt, aggregators)):
        return "infrastructure"
    if _passed_later(workflow, run, runs, scope_jobs):
        return "flaky"
    if on_master(run, repo):
        return "regression"
    return "failed"


@dataclass(frozen=True)
class WorkflowCost:
    workflow: str
    counts: dict[str, int]
    measured_runs: int
    measured_minutes: dict[str, float]
    # None: runs completed, but no sampled run's jobs could be read.
    weekly_minutes: float | None
    regressing: bool
    # The run search hit GitHub's result cap: the week's totals are incomplete.
    capped: bool = False
    timing: ci_timing.WeekTiming | None = None
    # Review-aware CI attempts of the pull request runs whose jobs were read.
    review: list[review_gate.Attempt] = field(default_factory=list)
    review_runs: int = 0
    # Master runs of the packaged gate that ran every packaged test and failed.
    escapes: tuple[int, ...] = ()


def workflow_cost(client: Client, workflow: str, repo: str, since: datetime, *,
                  widths: Mapping[str, ci_timing.Widths] | None = None,
                  workers: Mapping[str, ci_timing.Workers] | None = None,
                  cohorts: Mapping[str, str] | None = None,
                  window: tuple[datetime, datetime] | None = None) -> WorkflowCost:
    """Every run of the week, pull requests included, by class; job-minutes from a spread sample.

    ``window`` is the fixed week whose master runs the timing section judges, against
    the reference's shard ``widths``; its runs before ``since`` are read for timing only.
    """
    start = min(since, window[0]) if window else since
    stamp = quote(">=" + start.strftime("%Y-%m-%dT%H:%M:%SZ"), safe="")
    fetched = _paged(client, f"actions/workflows/{workflow}/runs?created={stamp}", "workflow_runs")
    # Runs come newest first: a fetch that reached a run from before ``since`` holds the whole rolling week.
    capped = len(fetched) >= RUN_CAP and all((_time(run.get("created_at")) or since) >= since for run in fetched)
    runs = [run for run in fetched if (_time(run.get("created_at")) or since) >= since]
    earlier = [run for run in fetched if run.get("status") == "completed" and on_master(run, repo)
               and (created := _time(run.get("created_at"))) is not None and start <= created < since]
    completed = sorted((run for run in runs if run.get("status") == "completed"),
                       key=lambda run: str(run.get("created_at", "")), reverse=True)
    jobs = _Jobs(client)
    deferral_read: set[int] = set()

    def deferral(run: dict[str, Any], attempt: int) -> bool | None:
        if int(run["id"]) not in deferral_read:
            if len(deferral_read) >= CI_DEFERRAL_READ:
                return None
            deferral_read.add(int(run["id"]))
        try:
            return deferred_attempt(jobs(run), attempt)
        except ApiError:
            return None

    classes: dict[int, str] = {}
    failed_read = 0
    for run in completed:
        budget = jobs if failed_read < CI_FAILED_READ else None
        classes[int(run["id"])] = classify_run(client, workflow, repo, run, runs, budget, jobs, deferral)
        if run.get("conclusion") in _FAILED and classes[int(run["id"])] not in ("deferred", "unread"):
            failed_read += 1
    counts = {name: 0 for name in CI_CLASSES}
    for name in classes.values():
        counts[name] += 1
    step = max(1, math.ceil(len(completed) / CI_SAMPLE))
    sample = completed[::step]
    minutes = {name: 0.0 for name in CI_CLASSES}
    measured_runs = 0
    for run in sample:
        try:
            spent = job_minutes(jobs(run))
        except ApiError:
            # An unread run is left out of the sample; its minutes are not zero.
            continue
        minutes[classes[int(run["id"])]] += spent
        measured_runs += 1
    measured = sum(minutes.values())
    weekly = (measured * len(completed) / measured_runs if measured_runs
              else None if completed else 0.0)
    # The newest comparable master run of each scope decides: a nightly unit
    # pass never clears a full gate's failure.
    newest: dict[str, str] = {}
    for run in completed:
        if on_master(run, repo) and classes[int(run["id"])] not in ("superseded", "cancelled", "other"):
            try:
                scope = run_scope(workflow, run, jobs)
            except ApiError:
                scope = "unknown"
            if scope != "unknown":
                newest.setdefault(scope, classes[int(run["id"])])
    regressing = "regression" in newest.values()
    timing = ci_timing.WeekTiming(workflow)
    for run in sample:
        if jobs.read(run):
            timed = _run_timing(workflow, repo, run, jobs)
            if timed is not None:
                timing.sampled.append(timed)
    master_week(client, workflow, repo, completed, jobs, timing, widths=widths, workers=workers, cohorts=cohorts,
                window=window, earlier=earlier)
    review: list[review_gate.Attempt] = []
    review_runs = 0
    if workflow in DEFERRING:
        for run in completed:
            if run.get("event") == "pull_request" and jobs.read(run):
                review += ci_timing.review_attempts(workflow, run, jobs(run))
                review_runs += 1
    escapes = smoke_escapes(workflow, timing.master, classes)
    return WorkflowCost(workflow, counts, measured_runs, minutes, weekly, regressing, capped, timing, review,
                        review_runs, escapes)


def smoke_escapes(workflow: str, master: list[ci_timing.RunTiming], classes: dict[int, str]) -> tuple[int, ...]:
    """Master packaged runs that ran every packaged test and failed: what the PR smoke set may have missed."""
    return tuple(timed.run_id for timed in master
                 if workflow == CLASSIC and timed.kind == "failed" and timed.scope == "full"
                 and classes.get(timed.run_id) in ("regression", "failed"))


def _run_timing(workflow: str, repo: str, run: dict[str, Any], jobs: Jobs) -> ci_timing.RunTiming | None:
    try:
        listed = jobs(run)
        scope = run_scope(workflow, run, jobs)
    except ApiError:
        return None
    kind = ci_timing.execution_kind(workflow, run, listed, scope)
    return ci_timing.run_timing(workflow, run, listed, kind=kind, master=on_master(run, repo), scope=scope)


def _records(client: Client, timed: ci_timing.RunTiming, listed: list[dict[str, Any]],
             budget: list[int]) -> tuple[list[dict[str, Any]], int, bool]:
    """The run's test jobs' timing records, the count of test jobs without one, and whether the budget ran out."""
    records: list[dict[str, Any]] = []
    missing = 0
    attempt = max((int(job.get("run_attempt") or 1) for job in listed), default=1)
    for job in ci_timing.attempt_jobs(listed, attempt):
        if not ci_timing.ran(job) or ci_timing.family(str(job.get("name"))) not in ci_timing.TEST_JOBS:
            continue
        if budget[0] <= 0:
            return records, missing, True
        found: list[dict[str, Any]] = []
        if job.get("id") is not None:
            budget[0] -= 1
            try:
                found = timing_record.parse(
                    client.request("GET", f"check-runs/{int(job['id'])}/annotations?per_page=50") or [])
            except ApiError:
                pass
        if not found:
            missing += 1
        records += found
    return records, missing, False


def master_week(client: Client, workflow: str, repo: str, completed: list[dict[str, Any]], jobs: Jobs,
                timing: ci_timing.WeekTiming, *, record_runs: int = ci_timing.RECORD_RUNS,
                record_reads: int = ci_timing.RECORD_READS, widths: Mapping[str, ci_timing.Widths] | None = None,
                workers: Mapping[str, ci_timing.Workers] | None = None, cohorts: Mapping[str, str] | None = None,
                window: tuple[datetime, datetime] | None = None, earlier: Sequence[dict[str, Any]] = ()) -> None:
    """The week's master runs: their timing, runner-minutes, and the newest judged runs' timing records.

    Without ``widths`` (a new reference) each workflow's usual widths are used.
    With ``workers``, a judged run must also prove the reference's test processes per job;
    with ``cohorts``, it must also be created at or after its workflow's cohort.
    Records are read for at most ``record_runs`` runs of a workflow whose steps prove its workers;
    other workflows need them to prove workers, so their runs are read up to the read budget.
    ``earlier`` runs count only towards the judged ``window``, not the week's totals.
    """
    week_ids = {int(run["id"]) for run in completed}
    for run in [*completed, *earlier]:
        if not on_master(run, repo):
            continue
        timed = _run_timing(workflow, repo, run, jobs)
        if timed is None:
            timing.notes.append(f"jobs of master run {int(run['id'])} unread")
            continue
        if int(run["id"]) in week_ids:
            timing.master_runs += 1
            timing.master_minutes += timed.runner / 60
        timing.master.append(timed)
    chosen_widths = ci_timing.usual_widths(timing.master) if widths is None else widths

    def inside() -> list[ci_timing.RunTiming]:
        return [timed for timed in timing.master if window is None
                or ((created := _time(timed.created)) is not None and window[0] <= created < window[1])]

    def judged(configuration: Mapping[str, ci_timing.Workers] | None = None) -> list[ci_timing.RunTiming]:
        return ci_timing.comparable(inside(), chosen_widths, configuration, cohorts)

    # Reads go to runs that can be judged: a reference candidate reads every configuration and
    # chooses after; a weekly run whose steps prove its workers must already match the reference.
    if widths is None:
        readable = ci_timing.candidates(inside())
    else:
        readable = judged(workers if workflow in ci_timing.DEFAULT_OPTIONS_STEPS else None)
    budget = [record_reads]
    newest = sorted(readable, key=lambda timed: timed.created, reverse=True)
    limit = record_runs if workflow in ci_timing.DEFAULT_OPTIONS_STEPS else len(newest)
    chosen = {timed.run_id for timed in newest[:limit]}
    for index, timed in enumerate(timing.master):
        if timed.run_id not in chosen:
            continue
        records, missing, spent = _records(client, timed, jobs({"id": timed.run_id}), budget)
        # A partial set would judge a suite by the shards that happened to be read.
        if not missing and not spent:
            timing.master[index] = ci_timing.with_records(timed, records)
        timing.missing_records += missing
        if spent:
            timing.notes.append("timing record read budget spent")
            break
    # Records may name a non-default option, or prove the workers the steps could not.
    timing.judged = judged(workers)


BENCH_WORKFLOW = "performance-benchmarks.yml"
# The step that measures the tiers; an A/B dispatch skips it.
BENCH_STEP = "Measure the synthetic tiers"


@dataclass
class BenchWeek:
    """The week's newest master benchmark run, and each tier's newest records with the run that wrote them."""

    url: str
    sha: str
    tiers: dict[str, dict[str, Any]]
    note: str = ""
    sources: dict[str, str] = field(default_factory=dict)


def benchmark_week(client: Client, repo: str, server: str, window: tuple[datetime, datetime],
                   workloads: Mapping[str, str] | None = None) -> BenchWeek | None:
    """Each tier's newest measurement among the judged week's completed master benchmark runs; None when there is none.

    A dispatch may measure fewer tiers than the weekly run: a tier it skipped keeps an older run's
    measurement. An A/B dispatch skips the measuring step, and its rounds write no record. A measurement of the
    accepted baseline's workload wins over a newer one of another workload, which is kept only when none matches.
    """
    def matches(tier: str, records: Mapping[str, Any]) -> bool:
        return workloads is None or tier not in workloads or records.get("workload") == workloads[tier]

    last = window[1] - timedelta(seconds=1)
    stamp = quote(f"{window[0]:%Y-%m-%dT%H:%M:%SZ}..{last:%Y-%m-%dT%H:%M:%SZ}", safe="")
    try:
        listed = client.request("GET", f"actions/workflows/{BENCH_WORKFLOW}/runs?branch={BRANCH}"
                                       f"&status=completed&created={stamp}&per_page=20") or {}
    except ApiError:
        return BenchWeek("", "", {}, "benchmark runs unread")
    week = BenchWeek("", "", {})
    for run in (run for run in listed.get("workflow_runs") or [] if on_master(run, repo)):
        try:
            jobs = (client.request("GET", f"actions/runs/{int(run['id'])}/jobs?per_page=20") or {}).get("jobs") or []
        except (ApiError, KeyError, TypeError, ValueError):
            week.note = "benchmark jobs unread"
            break
        if not any(step.get("name") == BENCH_STEP and step.get("conclusion") not in (None, "skipped")
                   for job in jobs for step in job.get("steps") or []):
            continue
        found = _bench_records(client, server, repo, run, jobs)
        if not week.url:
            week.url, week.sha = found.url, found.sha
        week.note = week.note or found.note
        for tier, records in found.tiers.items():
            if tier not in week.tiers or (not matches(tier, week.tiers[tier]) and matches(tier, records)):
                week.tiers[tier] = records
                week.sources[tier] = found.url
        if all(tier in week.tiers and matches(tier, week.tiers[tier]) for tier in bench_results.TIERS):
            break
    return week if week.url or week.note else None


def _bench_records(client: Client, server: str, repo: str, run: dict[str, Any],
                   jobs: list[dict[str, Any]]) -> BenchWeek:
    week = BenchWeek(f"{server}/{repo}/actions/runs/{int(run['id'])}", str(run.get("head_sha") or "")[:12], {})
    try:
        for job in jobs:
            annotations = client.request("GET", f"check-runs/{int(job['id'])}/annotations?per_page=50") or []
            week.tiers.update(bench_results.parse_records(annotations))
    except (ApiError, KeyError, TypeError, ValueError):
        week.note = "benchmark records unread"
    return week


def bench_lines(bench: BenchWeek | None, verdicts: dict[str, perf_signal.Assessment]) -> list[str]:
    """The application benchmark block: the run, each tier's state, the verdict counts, the slowest calls."""
    lines = ["", "#### Application benchmarks", ""]
    if bench is None or not bench.url:
        note = bench.note if bench is not None else "no master benchmark run this week"
        return lines + [f"No benchmark data: {note}. Every benchmark metric counts as missing."]
    states = []
    for tier in bench_results.TIERS:
        found = bench.tiers.get(tier)
        source = bench.sources.get(tier, bench.url)
        states.append(f"{tier} " + ("no record" if found is None else "complete" if found["complete"] else "INCOMPLETE")
                      + (f" ({source})" if source != bench.url else ""))
    lines.append(f"Run: {bench.url} on `{bench.sha}`. Tiers: {', '.join(states)}."
                 + (f" {bench.note}." if bench.note else ""))
    for tier in bench_results.TIERS:
        failed = (bench.tiers.get(tier) or {}).get("failed") or []
        if failed:
            lines.append(f"Failed scenarios in {tier}: " + ", ".join(f"`{name}`" for name in failed) + ".")
    counts: dict[str, int] = {}
    for verdict in verdicts.values():
        counts[verdict.status] = counts.get(verdict.status, 0) + 1
    if counts:
        lines.append("Verdicts against `scripts/perf/baselines/`: "
                     + ", ".join(f"{status} {count}" for status, count in sorted(counts.items())) + ".")
    largest = next((tier for tier in reversed(bench_results.TIERS) if tier in bench.tiers), None)
    if largest is not None:
        metrics = bench.tiers[largest]["metrics"]
        slow = sorted(((name.split(":")[2], stat.median) for name, stat in metrics.items()
                       if name.startswith(f"{largest}:api:") and name.endswith(":ms")), key=lambda row: -row[1])[:5]
        if slow:
            lines.append(f"Slowest API calls on {largest}: " + ", ".join(f"{name} {ms:,.0f} ms" for name, ms in slow) + ".")
        growth = [f"{name.split(':')[1]} {metrics[f'{largest}:{name}'].median:+.1f} MB"
                  for name in ("memory:server_rss_growth:mb", "browser:js_heap_growth:mb") if f"{largest}:{name}" in metrics]
        if growth:
            lines.append("Resource growth over the run: " + ", ".join(growth) + ".")
    return lines


def master_timings(client: Client, repo: str, since: datetime, until: datetime) -> list[ci_timing.RunTiming]:
    """Every master run of each gate workflow in the window, with records: input for a new reference."""
    stamp = quote(f"{since:%Y-%m-%dT%H:%M:%SZ}..{until:%Y-%m-%dT%H:%M:%SZ}", safe="")
    found: list[ci_timing.RunTiming] = []
    for workflow in CI_WORKFLOWS:
        runs = _paged(client, f"actions/workflows/{workflow}/runs?branch={BRANCH}&created={stamp}", "workflow_runs")
        completed = [run for run in runs if run.get("status") == "completed"]
        timing = ci_timing.WeekTiming(workflow)
        jobs = _Jobs(client)
        master_week(client, workflow, repo, completed, jobs, timing, record_runs=len(completed),
                    record_reads=40 * max(1, len(completed)))
        found += timing.master
    return found


def read_advisory(client: ArtifactClient, advisory: Advisory, server: str, repo: str,
                  since: datetime) -> AdvisoryRead:
    """The scan's state and findings, from the summary artifact of its newest master run."""
    listed = client.request("GET", f"actions/workflows/{advisory.workflow}/runs?branch={BRANCH}"
                                   "&event=workflow_dispatch&per_page=20") or {}
    run = next((run for run in listed.get("workflow_runs") or [] if on_master(run, repo)), None)
    if run is None:
        return AdvisoryRead(advisory.tool, "missing", note="no master run")
    run_url = f"{server}/{repo}/actions/runs/{int(run['id'])}"

    def result(state: str, note: str = "", findings: frozenset[Finding] | None = None,
               minutes: float | None = None) -> AdvisoryRead:
        return AdvisoryRead(advisory.tool, state, run_url, findings, note, minutes)

    if run.get("status") != "completed":
        return result("incomplete", "run in progress")
    if run.get("conclusion") not in ("success", "failure", "timed_out"):
        return result("incomplete", f"run {_text(run.get('conclusion'), 20)}")
    if (_time(run.get("created_at")) or since) < since:
        return result("stale", "newest master run is older than the report window")
    jobs = _paged(client, f"actions/runs/{int(run['id'])}/jobs?filter=all", "jobs")
    if advisory.job is not None:
        jobs = [job for job in jobs if job.get("name") == advisory.job]
        if not jobs:
            return result("incomplete", "no scan job in the run")
    minutes = job_minutes(jobs)
    latest = max((int(job.get("run_attempt") or 1) for job in jobs), default=1)
    job_failed = any(job.get("conclusion") in ("failure", "timed_out") for job in jobs
                     if int(job.get("run_attempt") or 1) == latest)
    artifacts = (client.request("GET", f"actions/runs/{int(run['id'])}/artifacts?name={advisory.artifact}")
                 or {}).get("artifacts") or []
    artifact = next((item for item in artifacts if item.get("name") == advisory.artifact), None)
    if artifact is None:
        return result("incomplete", f"no `{advisory.artifact}` artifact", minutes=minutes)
    if artifact.get("expired"):
        return result("stale", "artifact expired", minutes=minutes)
    if int(artifact.get("size_in_bytes") or 0) > MAX_ARTIFACT_BYTES:
        return result("incomplete", "artifact too large", minutes=minutes)
    try:
        archive = zipfile.ZipFile(io.BytesIO(client.download(f"actions/artifacts/{int(artifact['id'])}/zip",
                                                             MAX_ARTIFACT_BYTES)))
        member = next((info for info in archive.infolist()
                       if info.filename.rsplit("/", 1)[-1] == advisory.member), None)
        if member is None:
            return result("incomplete", f"no `{advisory.member}` in the artifact", minutes=minutes)
        if member.file_size > MAX_SUMMARY_BYTES:
            return result("incomplete", "summary too large", minutes=minutes)
        findings = frozenset(advisory.parse(archive.read(member)))
    except ApiError as error:
        return result("incomplete", f"download failed (HTTP {error.status})", minutes=minutes)
    except ScanDidNotRun:
        return result("incomplete", "the scan did not run", minutes=minutes)
    except (zipfile.BadZipFile, ValueError, KeyError, TypeError, AttributeError):
        return result("incomplete", "partial or unreadable summary", minutes=minutes)
    if findings:
        return result("failed", findings=findings, minutes=minutes)
    if job_failed:
        return result("incomplete", "the scan failed without a finding", minutes=minutes)
    return result("clean", findings=findings, minutes=minutes)


def ci_state(body: str) -> dict[str, Any] | None:
    """The findings and regressions of the last report, from its hidden state block."""
    match = _CI_STATE.search(body or "")
    if not match:
        return None
    try:
        data = json.loads(match.group(1))
        findings: dict[str, set[str]] = {}
        texts: dict[str, Finding] = {}
        for tool, entry in data["findings"].items():
            hashes = {str(value) for value in entry["h"]}
            if not all(_HASH.fullmatch(value) for value in hashes):
                return None
            findings[str(tool)] = hashes
            for value, (rule, location) in entry["t"].items():
                texts[str(value)] = (str(rule), str(location))
        regressions = {str(name) for name in data["regressions"]}
        version = data.get("kv")
        if version is not None and not re.fullmatch(r"[0-9a-f]{8}", str(version)):
            return None
        generation = data.get("gen", 0)
        if type(generation) is not int or generation < 0:
            return None
    except (ValueError, KeyError, TypeError, AttributeError):
        return None
    return {"findings": findings, "texts": texts, "regressions": regressions, "kv": version,
            "gen": generation, "perf": data.get("perf")}


def _minutes(value: float) -> str:
    return f"{value:,.0f}"


def _share(part: float, total: float) -> str:
    return f"{part / total:.0%}" if total else "-"


def _private_summary(tool: str, findings: frozenset[Finding]) -> str:
    """Counts only: Grype above its severity floor, Schemathesis by failure category."""
    if tool == "grype":
        return f"{len(findings)} Critical/High"
    counts: dict[str, int] = {}
    for rule, _ in findings:
        counts[_text(rule, 60)] = counts.get(_text(rule, 60), 0) + 1
    return f"{len(findings)}: " + ", ".join(f"`{rule}` {count}" for rule, count in sorted(counts.items()))


def _private_scan(read: AdvisoryRead, before: set[str], key: bytes | None, source: str,
                  minutes: str) -> tuple[str, set[str] | None, int]:
    """A private scan's row, its keyed fingerprints (None without a key) and its count of new findings."""
    findings = read.findings or frozenset()
    summary = _private_summary(read.tool, findings) if findings else "0"
    if key is None:
        kept = f"; {len(before)} kept from the last report" if before else ""
        return (f"| {read.tool} | {read.state} (no fingerprint key{kept}) | {source} | {minutes} | "
                f"{summary} | - | - | - |"), None, 0
    keys = {fingerprint(read.tool, finding, key) for finding in findings}
    new_count = len(keys - before)
    return (f"| {read.tool} | {read.state} | {source} | {minutes} | {summary} | {new_count} | "
            f"{len(keys & before)} | {len(before - keys)} |"), keys, new_count


def _workflow_cell(cost: WorkflowCost) -> str:
    return f"{cost.workflow} (incomplete: {RUN_CAP:,}-run cap)" if cost.capped else cost.workflow


def _cost_tables(costs: list[WorkflowCost]) -> list[str]:
    """The runs-by-class table and the job-minutes table."""
    header = " | ".join(name.capitalize() for name in CI_CLASSES)
    lines = [f"| Workflow | Runs | {header} |", "| --- | ---: |" + " ---: |" * len(CI_CLASSES)]
    for cost in costs:
        cells = " | ".join(str(cost.counts[name]) for name in CI_CLASSES)
        lines.append(f"| {_workflow_cell(cost)} | {sum(cost.counts.values())} | {cells} |")
    lines += [
        "",
        "| Workflow | Runs measured | Job-min measured | Job-min per week (est.) | Superseded | Not passed |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
    ]
    for cost in costs:
        total = sum(cost.measured_minutes.values())
        superseded = cost.measured_minutes["superseded"]
        not_passed = sum(cost.measured_minutes[name] for name in ("infrastructure", "flaky", "regression", "failed"))
        lines.append(f"| {_workflow_cell(cost)} | {cost.measured_runs} | {_minutes(total)} | "
                     f"{'unknown' if cost.weekly_minutes is None else _minutes(cost.weekly_minutes)} | {_share(superseded, total)} | {_share(not_passed, total)} |")
    return lines


_APP = "app:"


@dataclass(frozen=True)
class PerfPart:
    """The CI timing section, its state for the next report, and its notices as (change, row)."""

    lines: list[str]
    state: dict[str, Any]
    notices: list[tuple[str, str]]


#: The tiers of every weekly run. The large tier runs once a month, so only a week with its record counts for it.
WEEKLY_TIERS = ("small", "medium")
UNJUDGED_WEEKS = 2


def unjudged_tiers(bench: BenchWeek | None, reference: Mapping[str, perf_signal.Stat],
                   other_workload: Sequence[str]) -> dict[str, str | None]:
    """Each tier due this week, with the reason why it was not fully judged; None for one that was."""
    found = bench.tiers if bench is not None else {}
    reasons: dict[str, str | None] = {}
    for tier in bench_results.TIERS:
        record = found.get(tier)
        if record is None:
            if tier in WEEKLY_TIERS:
                reasons[tier] = "no record"
        elif not any(name.startswith(f"{tier}:") for name in reference):
            reasons[tier] = "no accepted baseline"
        elif tier in other_workload:
            reasons[tier] = "another workload than the accepted baseline"
        else:
            reasons[tier] = None if record["complete"] else "incomplete"
    return reasons


def perf_part(costs: list[WorkflowCost], previous: dict[str, Any] | None,
              reference: dict[str, perf_signal.Stat], reference_meta: dict[str, Any], period: str = "",
              bench: BenchWeek | None = None,
              bench_reference: dict[str, perf_signal.Stat] | None = None,
              bench_workloads: Mapping[str, str] | None = None) -> PerfPart:
    """Judge the week's master full runs and benchmark run against their references; a regression notifies once, confirmed.

    A tier measured with another workload than its baseline's (``bench_workloads``) is not judged.

    ``period`` names the judged week: a second report for the same week starts
    from the state before that week, and notifies no metric the week already notified.
    """
    weeks = [cost.timing for cost in costs if cost.timing is not None]
    stored = (previous or {}).get("perf")
    # An unavailable reference replaces nothing: its scopes keep their fingerprints and findings.
    available = bool(reference)
    app_reference = {_APP + name: stat for name, stat in (bench_reference or {}).items()}
    judged_reference = {**reference, **app_reference}
    loaded = ci_timing.fingerprints(judged_reference, reference_meta)
    kept = {scope: digest for scope, digest in ci_timing.read_state(stored, period).refs.items()
            if scope not in loaded and (scope.startswith(_APP) or not available)}
    refs = {**kept, **loaded}
    state = ci_timing.read_state(stored, period, refs)
    history, before = state.history, state.counts
    repeat = bool(period) and isinstance(stored, dict) and stored.get("p") == period
    notified = {str(metric) for metric in stored.get("n") or ()
                if ci_timing.scope_of(str(metric)) not in state.superseded} if repeat and isinstance(stored, dict) else set()
    samples = ci_timing.collect(timed for week in weeks for timed in week.judged) if available else {}
    verdicts = ci_timing.assess_week(samples, reference, history)
    measured = {tier: str(found.get("workload") or "") for tier, found in (bench.tiers.items() if bench else ())}
    other_workload = sorted(tier for tier, digest in measured.items()
                            if bench_workloads is not None and tier in bench_workloads and bench_workloads[tier] != digest)
    hidden = tuple(f"{tier}:" for tier in other_workload)
    app_current = {name: stat for tier, found in (bench.tiers.items() if bench else ()) if tier not in other_workload
                   for name, stat in found["metrics"].items()}
    app_history = {name[len(_APP):]: values for name, values in history.items() if name.startswith(_APP)}
    app = bench_results.compare(app_current, {name: stat for name, stat in (bench_reference or {}).items()
                                              if not name.startswith(hidden)} if hidden else bench_reference or {},
                                app_history)
    # Calibration and size metrics are context: they get no verdict, so they keep no history.
    verdicts = ci_timing.Verdicts({**verdicts.current, **{_APP + name: stat for name, stat in app_current.items()
                                                          if bench_results.judged(name)}},
                                  {**verdicts.assessments, **{_APP + name: verdict for name, verdict in app.items()}})
    reference = judged_reference
    counts, findings = perf_signal.advance(before, verdicts.assessments)
    if repeat:
        counts = ci_timing.keep_unmeasured(counts, ci_timing.read_state(stored, "", refs).counts, verdicts.assessments)
    attempts = [attempt for cost in costs for attempt in cost.review]
    review = review_gate.summarize_attempts(attempts) if attempts else None
    runs = {cost.workflow: sum(cost.counts.values()) for cost in costs}
    escapes = [f"run {run_id}" for cost in costs for run_id in cost.escapes]
    lines = ci_timing.render(weeks, verdicts, findings, reference, reference_meta, runs, review,
                             sum(cost.review_runs for cost in costs), escapes)
    if period:
        lines.insert(4, f"Judged week: {period} (master runs created Monday to Sunday, UTC).")
    lines += bench_lines(bench, app)
    if other_workload:
        lines.append("Not judged: " + ", ".join(other_workload) + " measured another workload than the accepted "
                     "baseline (fixture, configuration or protocol). Their findings stay unverified until a matching "
                     "baseline is accepted.")
    if not available:
        lines += ["", f"No CI reference to judge against ({reference_meta.get('note') or 'empty reference'}): "
                  "no CI verdicts this week. Earlier CI findings are kept, unverified."]
    if state.superseded:
        lines += ["", "New accepted reference for " + ", ".join(f"`{scope}`" for scope in state.superseded)
                  + ": their history and findings start over. Earlier findings there are unverified, not resolved."]
    unmeasured = sorted(metric for metric, verdict in verdicts.assessments.items()
                        if verdict.status in (perf_signal.MISSING, perf_signal.INSUFFICIENT, perf_signal.NO_BASELINE))
    if unmeasured:
        lines += ["", f"No verdict this week: missing, too few samples or no reference ({len(unmeasured)} metrics): "
                  + ", ".join(f"`{metric}`" for metric in unmeasured[:12])
                  + (" …" if len(unmeasured) > 12 else "") + "."]
    reasons = unjudged_tiers(bench, bench_reference or {}, other_workload)
    # A repeated report that cannot read a tier keeps the count that the week already published.
    published = ci_timing.read_state(stored).unjudged if repeat else state.unjudged
    unjudged = {tier: weeks for tier, weeks in published.items() if tier not in reasons}
    unjudged |= {tier: state.unjudged.get(tier, 0) + 1 for tier, reason in reasons.items() if reason}
    blind = {f"{_APP}{tier}:unjudged": (tier, reasons[tier]) for tier, weeks in unjudged.items()
             if weeks == UNJUDGED_WEEKS and reasons.get(tier)}
    fresh = [finding for finding in perf_signal.notices(findings) if finding.metric not in notified]
    notices = [(f"perf:{finding.metric}",
                f"| confirmed slowdown | {finding.metric} | "
                f"{'-' if finding.assessment.ratio is None else f'{finding.assessment.ratio - 1:+.0%}'} | "
                f"band {'-' if finding.assessment.band is None else f'±{finding.assessment.band:.0%}'} |")
               for finding in fresh]
    notices += [(f"perf:{key}", f"| benchmark not judged | {_APP}{tier} | {UNJUDGED_WEEKS} weeks in a row | {reason} |")
                for key, (tier, reason) in blind.items() if key not in notified]
    return PerfPart(lines, ci_timing.next_state(history, verdicts.current, counts, verdicts.assessments,
                                                period=period, before=before, refs=refs,
                                                notified=notified | {finding.metric for finding in fresh} | set(blind),
                                                unjudged=unjudged, unjudged_before=state.unjudged), notices)


def ci_comment(costs: list[WorkflowCost], reads: list[AdvisoryRead], previous: dict[str, Any] | None,
               run_url: str, since: datetime, key: bytes | None = None,
               perf: PerfPart | None = None, api: list[str] | None = None) -> tuple[str, list[tuple[str, str]]]:
    """The standing comment, and the notifying comment's rows as (change, row) (empty: no notice).

    A change names what is new: a scan's fingerprints, or a gate that newly fails.

    The hidden state shares the comment's size limit. The timing history is first cut
    to the points drift detection reads. A scan whose state still does not fit
    loses its lifecycle for this report, largest first: its row stays,
    it sends no notice, and its next report takes a fresh baseline, so nothing
    it dropped counts as resolved.
    """
    unavailable: set[str] = set()
    while True:
        body, notices, sizes = _ci_comment(costs, reads, previous, run_url, since, key, frozenset(unavailable), perf,
                                           api)
        if len(body) <= MAX_COMMENT:
            return body, notices
        if perf is not None and not unavailable:
            compact = ci_timing.compact_state(perf.state)
            if compact != perf.state:
                perf = PerfPart(perf.lines, compact, perf.notices)
                continue
        if not sizes:
            raise ValueError(f"the CI report has {len(body)} characters; a comment holds {MAX_COMMENT}")
        unavailable.add(max(sizes, key=lambda tool: (sizes[tool], tool)))


def _baseline(previous: dict[str, Any] | None, version: str | None, private: set[str],
              unavailable: frozenset[str]) -> dict[str, set[str]]:
    """The last report's fingerprints this report compares with.

    A new key, or a state that no longer fits, starts that scan from a fresh baseline.
    """
    old: dict[str, set[str]] = dict(previous["findings"]) if previous else {}
    if previous is not None and version is not None and previous.get("kv") != version:
        for tool in private:
            old.pop(tool, None)
    for tool in unavailable:
        old.pop(tool, None)
    return old


def _public_scan(read: AdvisoryRead, before: set[str], old_texts: dict[str, Finding], source: str,
                 minutes: str) -> tuple[str, dict[str, Any], list[tuple[int, str]], list[tuple[str, str]]]:
    """A public scan's row, state entry, finding rows and new-finding notice rows."""
    current = {fingerprint(read.tool, finding): display(finding) for finding in read.findings or ()}
    fresh = sorted(current.keys() - before, key=lambda h: current[h])
    new = [current[h] for h in fresh]
    persistent = sorted(current[h] for h in current.keys() & before)
    resolved = sorted(old_texts.get(h, ("(not kept)", h)) for h in before - current.keys())
    shown = sorted(current, key=lambda h: (h in before, current[h]))[:MAX_TEXT]
    entry = {"h": sorted(current), "t": {h: list(current[h]) for h in sorted(shown)}}
    row = (f"| {read.tool} | {read.state} | {source} | {minutes} | {len(current)} | {len(new)} | "
           f"{len(persistent)} | {len(resolved)} |")
    finding_rows = [(rank, f"| {status} | {read.tool} | `{rule}` | `{location}` |")
                    for rank, status, items in ((0, "new", new), (1, "resolved", resolved),
                                                (2, "persistent", persistent))
                    for rule, location in items]
    notices = [(f"{read.tool}:{h}", f"| new finding | {read.tool} | `{current[h][0]}` | `{current[h][1]}` |")
               for h in fresh]
    return row, entry, finding_rows, notices


def _ci_comment(costs: list[WorkflowCost], reads: list[AdvisoryRead], previous: dict[str, Any] | None,
                run_url: str, since: datetime, key: bytes | None,
                unavailable: frozenset[str], perf: PerfPart | None = None,
                api: list[str] | None = None) -> tuple[str, list[tuple[str, str]], dict[str, int]]:
    private = {advisory.tool for advisory in ADVISORIES if advisory.private}
    version = key_version(key)
    old = _baseline(previous, version, private, unavailable)
    old_texts: dict[str, Finding] = previous["texts"] if previous else {}
    state: dict[str, dict[str, Any]] = {}
    for tool, hashes in old.items():
        state[tool] = {"h": sorted(hashes), "t": {h: list(old_texts[h]) for h in sorted(hashes) if h in old_texts}}
    tool_rows: list[str] = []
    finding_rows: list[tuple[int, str]] = []
    notices: list[tuple[str, str]] = []
    for read in reads:
        before = old.get(read.tool, set())
        source = f"[run]({read.run_url})" if read.run_url else "-"
        minutes = _minutes(read.minutes) if read.minutes is not None else "-"
        if read.findings is None:
            kept = f"; {len(before)} kept from the last report" if before else ""
            if read.tool in unavailable:
                kept = "; lifecycle unavailable: state too large"
            tool_rows.append(f"| {read.tool} | {read.state} ({read.note}{kept}) | {source} | {minutes} "
                             f"| - | - | - | - |")
            continue
        if read.tool in unavailable:
            tool_rows.append(f"| {read.tool} | {read.state} (lifecycle unavailable: state too large) | {source} | "
                             f"{minutes} | {len(read.findings)} | - | - | - |")
            continue
        if read.tool in private:
            row, keys, new_count = _private_scan(read, before, key, source, minutes)
            tool_rows.append(row)
            if keys is not None:
                state[read.tool] = {"h": sorted(keys), "t": {}}
            if previous is not None and read.tool in old and keys and new_count:
                notices.append((f"{read.tool}:{','.join(sorted(keys - before))}",
                                f"| new findings | {read.tool} | {new_count} new | - |"))
            continue
        row, state[read.tool], rows, new_notices = _public_scan(read, before, old_texts, source, minutes)
        tool_rows.append(row)
        finding_rows += rows
        if previous is not None and read.tool in old:
            notices += new_notices
    regressing = sorted(cost.workflow for cost in costs if cost.regressing)
    if previous is not None:
        notices = [(f"regression:{name}", f"| fails on {BRANCH} | {name} | - | - |") for name in regressing
                   if name not in previous["regressions"]] + notices
        if perf is not None:
            notices += perf.notices

    lines = [
        _CI_MARKER,
        f"### CI report: runs since {since:%Y-%m-%d %H:%M} UTC",
        "",
        f"Run: {run_url}",
        "",
        *_cost_tables(costs),
        *(perf.lines if perf is not None else []),
        *(api or []),
        "",
        "| Advisory scan | State | Newest master run | Job-min | Findings | New | Persistent | Resolved |",
        "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |",
        *tool_rows,
    ]
    finding_rows.sort(key=lambda row: row[0])
    if finding_rows:
        lines += ["", "| Status | Tool | Rule | Location |", "| --- | --- | --- | --- |"]
        lines += [row for _, row in finding_rows[:MAX_ROWS]]
        if len(finding_rows) > MAX_ROWS:
            lines.append(f"| … {len(finding_rows) - MAX_ROWS} more | | | |")
    kept_version = version if version is not None else (previous or {}).get("kv")
    # One more on each report that lands: a notice is the same notice only against the same baseline.
    generation = (previous or {}).get("gen", 0) + 1
    saved: dict[str, Any] = {"findings": state, "regressions": regressing, "kv": kept_version, "gen": generation}
    if perf is not None:
        saved["perf"] = perf.state
    encoded = json.dumps(saved, sort_keys=True, separators=(",", ":"))
    lines += ["", f"<!-- ci-report-state {encoded} -->"]
    sizes = {tool: len(json.dumps(entry, separators=(",", ":"))) for tool, entry in state.items()
             if tool not in unavailable}
    return "\n".join(lines) + _FOOTER, notices, sizes


# Job-token requests the optional API section leaves for publication: other jobs spend the same quota.
PUBLISH_RESERVE = 200


CI_BODY = (
    "The weekly **CI report** keeps one comment below, edited in place each week (an edit sends "
    "no notification): the gate workflows' runs by class, their job-minutes, and the findings of "
    "the advisory jobs on master, and CI timing against an accepted reference "
    "(see the performance monitoring guide in docs).\n\n"
    "A superseded run (cancelled because a newer run started in its concurrency group) is the expected cost "
    "of fast feedback, not a failure. A deferred run held its tests while review threads were open. "
    "A new comment, which does notify, appears only for a new "
    "advisory finding, a workflow that newly fails on master, or a confirmed slowdown." + _FOOTER
)


def report_ci(client: ReportClient, run_url: str, server: str, repo: str, *, dry_run: bool = False,
              now: datetime | None = None, key: bytes | None = None,
              reference_path: Path = ci_timing.REFERENCE,
              bench_baselines: Path = bench_results.BASELINES) -> str:
    """Build the week's report; edit the standing comment, and notify for what is new."""
    moment = now or datetime.now(UTC)
    since = moment - timedelta(days=CI_DAYS)
    # Timing judges the last whole ISO week: reports in one week share its evidence and its period.
    end = datetime(moment.year, moment.month, moment.day, tzinfo=UTC) - timedelta(days=moment.weekday())
    start = end - timedelta(days=7)
    reference, reference_meta = ci_timing.load_reference(reference_path)
    widths = ci_timing.reference_widths(reference_meta)
    workers = ci_timing.reference_workers(reference_meta)
    cohorts = ci_timing.reference_cohorts(reference_meta)
    costs = [workflow_cost(client, workflow, repo, since, widths=widths, workers=workers, cohorts=cohorts,
                           window=(start, end))
             for workflow in CI_WORKFLOWS]
    reads = [read_advisory(client, advisory, server, repo, since) for advisory in ADVISORIES]
    issue = _open_issue(client, CI_LABEL, CI_TITLE)
    ours: list[dict[str, Any]] = []
    if issue is not None:
        ours = [c for c in _comments(client, int(issue["number"]))
                if (c.get("user") or {}).get("login") == REPORTER_LOGIN]
    sticky = next((c for c in ours if str(c.get("body", "")).startswith(_CI_MARKER)), None)
    previous = ci_state(sticky["body"]) if sticky else None
    week = start.isocalendar()
    workloads = bench_results.load_workloads(bench_baselines)
    perf = perf_part(costs, previous, reference, reference_meta, f"{week.year}-W{week.week:02d}",
                     benchmark_week(client, repo, server, (start, end), workloads),
                     bench_results.load_baselines(bench_baselines), workloads)
    api = api_usage.section(client.request, since, CI_DAYS,
                            reserve=lambda: client.writes_low(PUBLISH_RESERVE))
    if api.limited is not None and client.reads_spend_write_quota():
        # The writes below would use the rate-limited token: the next run publishes.
        raise api.limited
    body, notices = ci_comment(costs, reads, previous, run_url, since, key, perf, api.lines)
    notice = ""
    posted = False
    if notices:
        # The same change against the same baseline is the same notice: if the
        # standing comment failed to move after it was posted, it is not posted again.
        # A finding that comes back after a report that landed is a new notice.
        changes = sorted(change for change, _ in notices)
        change = hashlib.sha256(json.dumps([(previous or {}).get("gen", 0), changes]).encode()).hexdigest()[:16]
        marker = f"<!-- ci-report-notice {change} -->"
        posted = any(marker in str(c.get("body", "")) for c in ours)
        notice = "\n".join([f"**CI report: {len(notices)} new.** Run: {run_url}", "",
                            "| What | Where | Rule | Location |", "| --- | --- | --- | --- |",
                            *[row for _, row in notices[:MAX_ROWS]], "", marker]) + _FOOTER
    if dry_run:
        return body + ("\n\n" + notice if notice else "")
    if issue is None:
        issue = _create_issue(client, CI_LABEL, CI_TITLE, CI_BODY)
    number = int(issue["number"])
    if notice and not posted:
        # Notify before the standing comment moves the baseline: if this post
        # fails, the next run still sees the old state and notifies again.
        client.request("POST", f"issues/{number}/comments", {"body": notice})
    if sticky is None:
        client.request("POST", f"issues/{number}/comments", {"body": body})
    else:
        client.request("PATCH", f"issues/comments/{sticky['id']}", {"body": body})
    return f"#{number}: {len(notices)} new" if notices else f"#{number}: nothing new"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    failure = sub.add_parser("failure")
    failure.add_argument("--workflow", required=True)
    failure.add_argument("--run-id", type=int, required=True)
    failure.add_argument("--conclusion", choices=("success", "failure"), required=True)
    mutation = sub.add_parser("mutation")
    mutation.add_argument("--run-id", type=int, required=True)
    mutation.add_argument("--dry-run", action="store_true",
                          help="only check that every target handed over a result (pull requests)")
    ci = sub.add_parser("ci")
    ci.add_argument("--run-id", type=int, required=True)
    ci.add_argument("--dry-run", action="store_true", help="print the report; write nothing")
    args = parser.parse_args(argv)

    results: list[MutationResult] = []
    missing: list[str] = []
    if args.command == "mutation":
        root = str(Path(__file__).resolve().parents[2])
        if root not in sys.path:
            sys.path.insert(0, root)
        from scripts.ci.mutation_testing import reported_targets

        results, missing = results_from_outputs(os.environ.get("MUTATION_OUTPUTS", ""), reported_targets())
        for target in missing:
            print(f"{target}: no result (incomplete run; the failure issue reports it)")
        if args.dry_run:
            for result in results:
                print(f"{result.key}: would report {result.open_survivors} survivors")
            return 1 if missing else 0
    repo = os.environ["GITHUB_REPOSITORY"]
    server = os.environ.get("GITHUB_SERVER_URL", "https://github.com")
    read, write, credential = github_api.tokens_from_env()
    client = GitHubClient(write, repo, os.environ.get("GITHUB_API_URL") or "https://api.github.com",
                          read_token=read, read_credential=credential)
    try:
        return _run(client, args, results, missing, repo, server)
    finally:
        github_api.emit_usage(client.usage, f"scheduled_report {args.command}")


def _run(client: GitHubClient, args: argparse.Namespace, results: list[MutationResult], missing: list[str],
         repo: str, server: str) -> int:
    run_url = f"{server}/{repo}/actions/runs/{args.run_id}"
    if args.command == "failure":
        print(report_failure(client, args.workflow, args.run_id, run_url, args.conclusion))
        return 0
    if args.command == "ci":
        key = os.environ.get("CI_REPORT_KEY", "").encode() or None
        print(report_ci(client, run_url, server, repo, dry_run=args.dry_run, key=key))
        return 0
    number = ensure_mutation_issue(client)
    for result in results:
        print(report_mutation(client, number, result, run_url))
    # A missing result fails this job, so the workflow fails and the failure
    # issue says so instead of leaving that target's comment silently stale.
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
