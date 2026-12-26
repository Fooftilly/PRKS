"""Review-aware CI: hold expensive pull request tests while review threads are open.

`decide` runs in each gated pull request workflow with a read-only token.
`resume` runs from the default branch and re-runs deferred runs once every
review thread is resolved. `report` measures a time window. The rules and
the rollback path are in docs/review-aware-ci.md.

A deferral only ever makes checks fail. Any doubt runs the tests.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import statistics
import sys
import time
import urllib.parse
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.ci import github_api  # noqa: E402

MODES = ("off", "observe", "enforce")
MODE_VARIABLE = "PRKS_REVIEW_AWARE_CI"
GATE_JOB = "Review-aware CI"
DEFER_STEP = "Defer expensive tests"
OBSERVE_STEP = "Record observed deferral"
SCOPE_STEP = "Record a scope that skips expensive jobs"
AFFECTED_STEP = "Record a plan that runs affected tests only"
# Plan steps whose run marks the work a run does; a baseline must carry the same marks.
UNIT_DOCS_STEP = "Record a documentation-only unit scope"
SCOPE_MARKS = (SCOPE_STEP, AFFECTED_STEP, UNIT_DOCS_STEP)
GATED_WORKFLOWS = (
    ".github/workflows/test-gate.yml",
    ".github/workflows/e2e-gate.yml",
    ".github/workflows/e2e-classic-distribution-gate.yml",
    ".github/workflows/deployment-validation.yml",
)
# Advisory workflows whose scan stops at QUOTA_STEP when the job token's API
# quota is spent. The resume sweep re-runs them once the quota allows.
QUOTA_RETRY_WORKFLOWS = (".github/workflows/dependency-review.yml",)
QUOTA_STEP = "Retry after the API quota resets"
# Steps that fail with QUOTA_STEP when the quota stops a scan.
QUOTA_FAILED_STEPS = frozenset({QUOTA_STEP, "Review dependency changes"})
# Core requests the job token must have left before a stopped scan re-runs.
QUOTA_RESERVE = 100
RESUMABLE_WORKFLOWS = GATED_WORKFLOWS + QUOTA_RETRY_WORKFLOWS
DEFAULT_BRANCH = "master"
# GitHub refuses re-runs after 30 days or 50 attempts.
MAX_RUN_AGE = dt.timedelta(days=29)
MAX_ATTEMPTS = 6
MAX_THREAD_PAGES = 50
POLL_SECONDS = 20
MAX_WAIT_SECONDS = 180
PASSING_JOB_CONCLUSIONS = ("success", "skipped", "neutral")

THREADS_QUERY = """
query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { isResolved isOutdated }
      }
    }
  }
}
"""


class ReviewLookupError(Exception):
    pass


@dataclass(frozen=True)
class Threads:
    total: int
    unresolved: int
    unresolved_outdated: int


@dataclass(frozen=True)
class Decision:
    defer: bool
    would_defer: bool
    reason: str


def mode_from(value: str | None) -> str:
    mode = (value or "").strip().lower()
    return mode if mode in MODES else "off"


def is_person(login: str | None) -> bool:
    return bool(login) and not str(login).endswith("[bot]")


def decide(
    *,
    mode: str,
    event: str,
    run_attempt: int,
    triggering_actor: str | None,
    threads: Threads | None,
    lookup_error: str | None = None,
) -> Decision:
    if mode not in ("observe", "enforce"):
        return Decision(False, False, "Review-aware CI is off.")
    if event != "pull_request":
        return Decision(False, False, "A %s run always runs the tests." % event)
    if run_attempt > 1 and is_person(triggering_actor):
        return Decision(
            False, False, "%s re-ran this run, so the tests run." % triggering_actor
        )
    if threads is None:
        return Decision(
            False,
            False,
            "The review thread lookup failed (%s), so the tests run."
            % (lookup_error or "no result"),
        )
    if threads.unresolved == 0:
        return Decision(False, False, "No review thread is unresolved.")
    reason = "%d of %d review threads are unresolved (%d outdated)." % (
        threads.unresolved,
        threads.total,
        threads.unresolved_outdated,
    )
    if mode == "observe":
        return Decision(False, True, reason + " Observation mode: the tests run.")
    return Decision(
        True,
        True,
        reason + " The expensive tests wait until every thread is resolved.",
    )


def thread_page(payload: Any) -> tuple[list[tuple[bool, bool]], int, str | None]:
    """Validate one GraphQL page: (isResolved, isOutdated) pairs, total, next cursor."""
    if not isinstance(payload, dict):
        raise ReviewLookupError("the answer is not an object")
    if payload.get("errors"):
        raise ReviewLookupError(
            "GraphQL errors: %s" % json.dumps(payload["errors"])[:300]
        )
    try:
        threads = payload["data"]["repository"]["pullRequest"]["reviewThreads"]
        total = threads["totalCount"]
        info = threads["pageInfo"]
        nodes = threads["nodes"]
    except (KeyError, TypeError) as exc:
        raise ReviewLookupError("the answer has no review threads (%s)" % exc) from exc
    if type(total) is not int or total < 0 or not isinstance(nodes, list):
        raise ReviewLookupError("the review thread page is malformed")
    flags = []
    for node in nodes:
        if not isinstance(node, dict):
            raise ReviewLookupError("a review thread is malformed")
        resolved = node.get("isResolved")
        outdated = node.get("isOutdated")
        if type(resolved) is not bool or type(outdated) is not bool:
            raise ReviewLookupError("a review thread has no resolved state")
        flags.append((resolved, outdated))
    if not isinstance(info, dict) or type(info.get("hasNextPage")) is not bool:
        raise ReviewLookupError("the review thread page has no page info")
    cursor = None
    if info["hasNextPage"]:
        cursor = info.get("endCursor")
        if not isinstance(cursor, str) or not cursor:
            raise ReviewLookupError("the next review thread page has no cursor")
    return flags, total, cursor


def count_threads(fetch_page: Callable[[str | None], Any]) -> Threads:
    flags: list[tuple[bool, bool]] = []
    totals = set()
    cursor = None
    for _ in range(MAX_THREAD_PAGES):
        page, total, cursor = thread_page(fetch_page(cursor))
        flags.extend(page)
        totals.add(total)
        if cursor is None:
            break
    else:
        raise ReviewLookupError("more than %d review thread pages" % MAX_THREAD_PAGES)
    if len(totals) != 1 or len(flags) != totals.pop():
        raise ReviewLookupError("the review threads changed while they were read")
    unresolved = [outdated for resolved, outdated in flags if not resolved]
    return Threads(len(flags), len(unresolved), sum(unresolved))


class QuotaExhausted(ReviewLookupError):
    """The API quota is spent past the run's wait budget: stop and leave the rest to a later run."""


# A gate decision must not hold a pull request run: one quick retry, then the tests run.
DECIDE_POLICY = github_api.Policy(max_attempts=2, wait_budget=10.0)
RESUME_POLICY = github_api.Policy(max_attempts=3, wait_budget=60.0, request_budget=600)


class GitHub:
    """Reads with ``read_token`` (the PRKS CI GitHub App's, when minted); re-runs with ``token``."""

    def __init__(
        self,
        token: str,
        repo: str,
        *,
        api: str = "https://api.github.com",
        graphql_url: str = "https://api.github.com/graphql",
        read_token: str | None = None,
        read_credential: str = "app",
        policy: github_api.Policy | None = None,
    ) -> None:
        if not token:
            raise ReviewLookupError("no token")
        self.repo = repo
        self.graphql_url = graphql_url
        self.usage = github_api.Usage()
        self.writer = github_api.Transport(
            token,
            api_url=api,
            user_agent="prks-review-aware-ci",
            credential="job",
            policy=policy,
            usage=self.usage,
        )
        self.reader = self.writer
        if read_token and read_token != token:
            self.reader = github_api.Transport(
                read_token,
                api_url=api,
                user_agent="prks-review-aware-ci",
                credential=read_credential,
                policy=policy,
                usage=self.usage,
            )

    def _json(self, transport: github_api.Transport, method: str, url: str, **kwargs: Any) -> Any:
        try:
            return transport.call(method, url, **kwargs).json()
        except github_api.RateLimited as exc:
            raise QuotaExhausted(str(exc)) from exc
        except github_api.ApiError as exc:
            if exc.kind in ("network", "malformed"):
                raise ReviewLookupError("GitHub did not answer (%s)" % exc) from exc
            raise ReviewLookupError("%s %s answered %s" % (exc.method, exc.path, exc.status)) from exc

    def get(self, path: str, **query: Any) -> Any:
        url = "repos/%s/%s" % (self.repo, path)
        if query:
            url += "?" + urllib.parse.urlencode(query)
        payload = self._json(self.reader, "GET", url)
        if payload is None:
            raise ReviewLookupError("GET %s answered nothing" % path)
        return payload

    def rerun_failed_jobs(self, run_id: int) -> int:
        """The answer's status. Raises ReviewLookupError when the outcome is unknown."""
        url = "repos/%s/actions/runs/%d/rerun-failed-jobs" % (self.repo, run_id)
        try:
            # Another re-run can start during a rate-limit wait: the next sweep reads the new attempt.
            return self.writer.call("POST", url, {}, repeat_limited=False).status
        except github_api.RateLimited as exc:
            raise QuotaExhausted(str(exc)) from exc
        except github_api.ApiError as exc:
            if exc.uncertain or exc.kind in ("network", "malformed"):
                raise ReviewLookupError("GitHub did not answer (%s)" % exc) from exc
            return exc.status

    def job_quota(self) -> tuple[int, float]:
        """The job token's core (remaining, reset). GET /rate_limit uses no primary quota."""
        core = (self._json(self.writer, "GET", "rate_limit") or {}).get("resources", {}).get("core")
        if not isinstance(core, dict) or type(core.get("remaining")) is not int or not isinstance(
            core.get("reset"), (int, float)
        ):
            raise ReviewLookupError("the rate limit answer is malformed")
        return core["remaining"], float(core["reset"])

    def threads(self, number: int) -> Threads:
        owner, name = self.repo.split("/", 1)

        def page(cursor: str | None) -> Any:
            variables = {
                "owner": owner,
                "name": name,
                "number": number,
                "after": cursor,
            }
            try:
                return self.reader.call(
                    "POST",
                    self.graphql_url,
                    {"query": THREADS_QUERY, "variables": variables},
                    idempotent=True,
                    graphql=True,
                ).json()
            except github_api.RateLimited as exc:
                raise QuotaExhausted(str(exc)) from exc
            except github_api.ApiError as exc:
                if exc.kind in ("network", "malformed"):
                    raise ReviewLookupError("GitHub did not answer (%s)" % exc) from exc
                raise ReviewLookupError("GraphQL answered %s" % exc.status) from exc

        return count_threads(page)


def _time(value: Any) -> dt.datetime | None:
    if not isinstance(value, str):
        return None
    try:
        return dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def workflow_path(run: dict) -> str:
    return str(run.get("path") or "").split("@", 1)[0]


def run_belongs_to(run: dict, pr: dict, repo: str) -> str | None:
    """Return why a run is not this pull request's run for its current head, else None."""
    if (run.get("repository") or {}).get("full_name") != repo:
        return "the run belongs to another repository"
    if workflow_path(run) not in RESUMABLE_WORKFLOWS:
        return "the workflow is not resumable"
    if run.get("event") != "pull_request":
        return "the run is not a pull_request run"
    if pr.get("state") != "open":
        return "the pull request is not open"
    base = pr.get("base") or {}
    if (
        base.get("ref") != DEFAULT_BRANCH
        or (base.get("repo") or {}).get("full_name") != repo
    ):
        return "the pull request does not target %s" % DEFAULT_BRANCH
    head = pr.get("head") or {}
    if not head.get("sha") or run.get("head_sha") != head.get("sha"):
        return "the run is not for the current head"
    linked = [p for p in run.get("pull_requests") or [] if isinstance(p, dict)]
    if linked:
        match = [p for p in linked if p.get("number") == pr.get("number")]
        if not match:
            return "the run belongs to another pull request"
        if any((p.get("head") or {}).get("sha") != head.get("sha") for p in match):
            return "the run's pull request head differs"
        if any((p.get("base") or {}).get("ref") != DEFAULT_BRANCH for p in match):
            return "the run's pull request base differs"
    elif (run.get("head_repository") or {}).get("full_name") != (
        head.get("repo") or {}
    ).get("full_name") or run.get("head_branch") != head.get("ref"):
        return "the run is not from the pull request branch"
    return None


def deferral_state(run: dict, jobs: list[dict], now: dt.datetime) -> tuple[str, str]:
    """Classify a completed run: "deferred" (resumable), "stuck" (needs a person) or "none"."""
    if run.get("status") != "completed" or run.get("conclusion") != "failure":
        return "none", "the run is %s" % (run.get("conclusion") or run.get("status"))
    gates = [j for j in jobs if j.get("name") == GATE_JOB]
    if len(gates) != 1 or not _failed_at_deferral(gates[0]):
        return "none", "the run was not deferred"
    if other := failed_beyond_deferral(jobs):
        return "stuck", "job %r failed as well" % other
    attempt = run.get("run_attempt")
    if type(attempt) is not int or attempt < 1:
        return "stuck", "the run has no attempt number"
    if attempt >= MAX_ATTEMPTS:
        return "stuck", "the run reached %d attempts" % MAX_ATTEMPTS
    created = _time(run.get("created_at"))
    if created is None or now - created >= MAX_RUN_AGE:
        return "stuck", "the run is too old to re-run"
    return "deferred", "attempt %d" % attempt


def quota_state(run: dict, jobs: list[dict], now: dt.datetime) -> tuple[str, str]:
    """Classify a failed advisory run: "retry" (the quota stopped it), "stuck" or "none"."""
    if run.get("status") != "completed" or run.get("conclusion") != "failure":
        return "none", "the run is %s" % (run.get("conclusion") or run.get("status"))
    failed = [j for j in jobs if j.get("conclusion") not in PASSING_JOB_CONCLUSIONS]
    if not failed or not all(_stopped_by_quota(j) for j in failed):
        return "none", "the run did not stop at the API quota"
    attempt = run.get("run_attempt")
    if type(attempt) is not int or attempt < 1:
        return "stuck", "the run has no attempt number"
    if attempt >= MAX_ATTEMPTS:
        return "stuck", "the run reached %d attempts" % MAX_ATTEMPTS
    created = _time(run.get("created_at"))
    if created is None or now - created >= MAX_RUN_AGE:
        return "stuck", "the run is too old to re-run"
    return "retry", "attempt %d" % attempt


def _stopped_by_quota(job: dict) -> bool:
    if job.get("status") != "completed" or job.get("conclusion") != "failure":
        return False
    failed = {
        s.get("name")
        for s in job.get("steps") or []
        if s.get("conclusion") not in PASSING_JOB_CONCLUSIONS
    }
    return QUOTA_STEP in failed and failed <= QUOTA_FAILED_STEPS


def failed_beyond_deferral(jobs: list[dict]) -> str | None:
    """The name of a job that failed for a reason other than the deferral."""
    for job in jobs:
        if job.get(
            "conclusion"
        ) not in PASSING_JOB_CONCLUSIONS and not _failed_at_deferral(job):
            return str(job.get("name"))
    return None


def _failed_at_deferral(job: dict) -> bool:
    if job.get("status") != "completed" or job.get("conclusion") != "failure":
        return False
    failed = [
        s
        for s in job.get("steps") or []
        if s.get("conclusion") not in PASSING_JOB_CONCLUSIONS
    ]
    return (
        len(failed) == 1
        and failed[0].get("name") == DEFER_STEP
        and failed[0].get("conclusion") == "failure"
    )


@dataclass(frozen=True)
class Outcome:
    pr: int
    workflow: str
    run_id: int | None
    action: str
    detail: str


MAX_RUN_PAGES = 5


def latest_runs(client: GitHub, pr: dict) -> dict[str, dict]:
    """The newest run of each gated workflow for this pull request's current head.

    One run list holds every workflow's runs of the head. Another pull
    request can have the same head SHA, so its runs are left out. A run
    whose every job was skipped (another label's E2E run) tested nothing.
    """
    head = (pr.get("head") or {}).get("sha") or ""
    found: list[dict] = []
    for page in range(1, MAX_RUN_PAGES + 1):
        answer = client.get(
            "actions/runs",
            event="pull_request",
            head_sha=head,
            per_page=100,
            page=page,
        )
        runs = answer.get("workflow_runs") if isinstance(answer, dict) else None
        total = answer.get("total_count") if isinstance(answer, dict) else None
        if not isinstance(runs, list) or type(total) is not int:
            raise ReviewLookupError("the run list is malformed")
        found.extend(r for r in runs if isinstance(r, dict))
        if len(found) >= total or len(runs) < 100:
            break
    else:
        raise ReviewLookupError("the head has more than %d runs" % (100 * MAX_RUN_PAGES))
    if len(found) < total:
        raise ReviewLookupError("the run list is incomplete")
    newest: dict[str, dict] = {}
    for run in found:
        if run_belongs_to(run, pr, client.repo) is not None or run.get("conclusion") == "skipped":
            continue
        key = workflow_path(run)
        if key not in newest or (run.get("created_at") or "", run.get("id") or 0) > (
            newest[key].get("created_at") or "",
            newest[key].get("id") or 0,
        ):
            newest[key] = run
    return newest


def run_jobs(client: GitHub, run_id: int) -> list[dict]:
    jobs = client.get("actions/runs/%d/jobs" % run_id, filter="latest", per_page=100)
    found = jobs.get("jobs")
    if not isinstance(found, list) or jobs.get("total_count") != len(found):
        raise ReviewLookupError("the job list is incomplete")
    return found


def resume_pull_request(
    client: GitHub,
    pr: dict,
    *,
    mode: str,
    dry_run: bool,
    now: dt.datetime,
    wait_seconds: float = 0,
    sleep: Callable[[float], None] = time.sleep,
) -> list[Outcome]:
    """Re-run the deferred runs of one pull request whose threads are resolved.

    ``wait_seconds`` keeps reading the threads for a while: a reply in a
    thread usually comes just before the thread is resolved.
    """
    number = pr.get("number")
    if type(number) is not int:
        return []
    outcomes: list[Outcome] = []
    try:
        newest = latest_runs(client, pr)
    except QuotaExhausted:
        raise
    except ReviewLookupError as exc:
        return [Outcome(number, "-", None, "error", str(exc))]
    stopped = [
        newest[workflow]
        for workflow in QUOTA_RETRY_WORKFLOWS
        if workflow in newest and newest[workflow].get("conclusion") == "failure"
    ]
    if stopped:
        outcomes.extend(_retry_stopped_scans(client, pr, stopped, dry_run=dry_run, now=now))
    failed = [
        newest[workflow]
        for workflow in GATED_WORKFLOWS
        if workflow in newest and newest[workflow].get("conclusion") == "failure"
    ]
    if not failed:
        return outcomes
    # Outside enforce mode a re-run runs its tests, so every deferral resumes.
    # In enforce mode the threads come before the gated job lists: an open thread
    # with no wait needs none. A wait happens only after they confirm a deferral.
    threads: Threads | None = None
    lookup: ReviewLookupError | None = None
    if mode == "enforce":
        try:
            threads = client.threads(number)
        except QuotaExhausted:
            raise
        except ReviewLookupError as exc:
            lookup = exc
        if threads is not None and threads.unresolved and wait_seconds <= 0:
            client.usage.avoid("job lists while threads are open", len(failed))
            for run in failed:
                outcomes.append(Outcome(number, workflow_path(run), run["id"], "waiting",
                                        "%d unresolved review threads; deferral not checked" % threads.unresolved))
            return outcomes
    deferred: list[dict] = []
    for run in failed:
        workflow = workflow_path(run)
        try:
            state, detail = deferral_state(run, run_jobs(client, run["id"]), now)
        except QuotaExhausted:
            raise
        except ReviewLookupError as exc:
            outcomes.append(Outcome(number, workflow, run["id"], "error", str(exc)))
            continue
        if state == "deferred":
            deferred.append(run)
        elif state == "stuck":
            outcomes.append(Outcome(number, workflow, run["id"], "stuck", detail))
    if mode == "enforce" and deferred:
        try:
            if threads is None:
                raise lookup or ReviewLookupError("no thread state")
            waited = 0.0
            while threads.unresolved and waited < wait_seconds:
                sleep(POLL_SECONDS)
                waited += POLL_SECONDS
                threads = client.threads(number)
        except QuotaExhausted:
            raise
        except ReviewLookupError as exc:
            for run in deferred:
                outcomes.append(Outcome(number, workflow_path(run), run["id"], "error", "thread lookup: %s" % exc))
            return outcomes
        if threads.unresolved:
            for run in deferred:
                outcomes.append(Outcome(number, workflow_path(run), run["id"], "waiting",
                                        "%d unresolved review threads" % threads.unresolved))
            return outcomes
    for run in deferred:
        outcomes.append(_resume(client, pr, run, dry_run=dry_run))
    return outcomes


def _retry_stopped_scans(
    client: GitHub, pr: dict, runs: list[dict], *, dry_run: bool, now: dt.datetime
) -> list[Outcome]:
    """Re-run advisory scans that the API quota stopped, once the job token has quota again."""
    number = pr["number"]
    outcomes: list[Outcome] = []
    retry: list[dict] = []
    for run in runs:
        workflow = workflow_path(run)
        try:
            state, detail = quota_state(run, run_jobs(client, run["id"]), now)
        except QuotaExhausted:
            raise
        except ReviewLookupError as exc:
            outcomes.append(Outcome(number, workflow, run["id"], "error", str(exc)))
            continue
        if state == "retry":
            retry.append(run)
        elif state == "stuck":
            outcomes.append(Outcome(number, workflow, run["id"], "stuck", detail))
    if not retry:
        return outcomes
    why = ""
    try:
        left = client.job_quota()
    except QuotaExhausted:
        raise
    except ReviewLookupError as exc:
        left = None
        why = "the job token's quota could not be read (%s)" % exc
    if left is not None and left[0] < QUOTA_RESERVE:
        why = "the job token has %d core requests left until %s" % (
            left[0],
            time.strftime("%H:%M UTC", time.gmtime(left[1])),
        )
    for run in retry:
        if why:
            outcomes.append(Outcome(number, workflow_path(run), run["id"], "waiting", why))
        else:
            outcomes.append(_resume(client, pr, run, dry_run=dry_run))
    return outcomes


def _resume(client: GitHub, pr: dict, run: dict, *, dry_run: bool) -> Outcome:
    number = pr["number"]
    workflow = workflow_path(run)
    if dry_run:
        return Outcome(
            number,
            workflow,
            run["id"],
            "would-resume",
            "attempt %d" % run["run_attempt"],
        )
    try:
        fresh = client.get("actions/runs/%d" % run["id"])
        current = client.get("pulls/%d" % number)
        newest = latest_runs(client, current).get(workflow)
    except QuotaExhausted:
        raise
    except ReviewLookupError as exc:
        return Outcome(number, workflow, run["id"], "error", str(exc))
    why = run_belongs_to(fresh, current, client.repo)
    if why is None and (newest is None or newest.get("id") != run["id"]):
        why = "a newer run exists"
    if why is None and fresh.get("run_attempt") != run.get("run_attempt"):
        why = "another actor re-ran it"
    if why is None and fresh.get("status") != "completed":
        why = "the run is %s" % fresh.get("status")
    if why is None and fresh.get("conclusion") != "failure":
        why = "the run concluded %s" % fresh.get("conclusion")
    if why is None and _time(fresh.get("created_at")) != _time(run.get("created_at")):
        why = "the run changed"
    if why is not None:
        return Outcome(number, workflow, run["id"], "skipped", why)
    try:
        status = client.rerun_failed_jobs(run["id"])
    except QuotaExhausted:
        raise
    except ReviewLookupError as exc:
        # GitHub may have accepted the re-run before the connection failed,
        # so it is not repeated: the next sweep reads the run again.
        return Outcome(number, workflow, run["id"], "error", "re-run: %s" % exc)
    if status == 201:
        return Outcome(
            number,
            workflow,
            run["id"],
            "resumed",
            "attempt %d" % (run["run_attempt"] + 1),
        )
    return Outcome(number, workflow, run["id"], "error", "re-run answered %s" % status)


def open_pull_requests(client: GitHub) -> list[dict]:
    found: list[dict] = []
    for page in range(1, 11):
        batch = client.get(
            "pulls", state="open", base=DEFAULT_BRANCH, per_page=100, page=page
        )
        if not isinstance(batch, list):
            raise ReviewLookupError("the pull request list is malformed")
        found.extend(p for p in batch if isinstance(p, dict))
        if len(batch) < 100:
            return found
    raise ReviewLookupError("more than 1000 open pull requests")


def outcome_summary(mode: str, outcomes: Iterable[Outcome]) -> str:
    rows = list(outcomes)
    lines = ["## Review-aware CI resume", "", "Mode: `%s`." % mode, ""]
    if not rows:
        lines.append("No deferred run was found.")
        return "\n".join(lines) + "\n"
    lines += ["| PR | Workflow | Run | Action | Detail |", "|---|---|---|---|---|"]
    for o in rows:
        lines.append(
            "| #%d | %s | %s | %s | %s |"
            % (o.pr, o.workflow.rsplit("/", 1)[-1], o.run_id or "-", o.action, o.detail)
        )
    return "\n".join(lines) + "\n"


def _client(policy: github_api.Policy | None = None) -> GitHub:
    read, write, credential = github_api.tokens_from_env()
    return GitHub(
        write,
        os.environ.get("GITHUB_REPOSITORY", ""),
        api=os.environ.get("GITHUB_API_URL") or "https://api.github.com",
        graphql_url=os.environ.get("GITHUB_GRAPHQL_URL")
        or "https://api.github.com/graphql",
        read_token=read,
        read_credential=credential,
        policy=policy,
    )


def _append(env_name: str, text: str) -> None:
    path = os.environ.get(env_name)
    if path:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(text)


def _output_value(value: str) -> str:
    return " ".join(value.split())


def command_decide(args: argparse.Namespace) -> int:
    mode = mode_from(os.environ.get(MODE_VARIABLE))
    event = os.environ.get("GITHUB_EVENT_NAME", "")
    try:
        attempt = int(os.environ.get("GITHUB_RUN_ATTEMPT", "1"))
    except ValueError:
        attempt = 1
    actor = os.environ.get("PRKS_TRIGGERING_ACTOR", "")
    threads = None
    error = None
    needs_lookup = mode in ("observe", "enforce") and event == "pull_request"
    if needs_lookup and not (attempt > 1 and is_person(actor)):
        try:
            client = _client(DECIDE_POLICY)
            try:
                threads = client.threads(args.pr)
            finally:
                github_api.emit_usage(client.usage, "review_gate decide")
        except (ReviewLookupError, ValueError) as exc:
            error = str(exc)
    else:
        # Known zero use: the usage report treats a job without a record as unread.
        github_api.emit_usage(github_api.Usage(), "review_gate decide")
    decision = decide(
        mode=mode,
        event=event,
        run_attempt=attempt,
        triggering_actor=actor,
        threads=threads,
        lookup_error=error,
    )
    if error:
        print("::warning title=Review thread lookup failed::%s" % _output_value(error))
    summary = [
        "## Review-aware CI",
        "",
        "| Mode | Attempt | Unresolved threads | Defer |",
        "|---|---|---|---|",
        "| %s | %d | %s | %s |"
        % (
            mode,
            attempt,
            "-"
            if threads is None
            else "%d of %d" % (threads.unresolved, threads.total),
            "yes" if decision.defer else ("would" if decision.would_defer else "no"),
        ),
        "",
        decision.reason,
        "",
    ]
    _append("GITHUB_STEP_SUMMARY", "\n".join(summary))
    print(decision.reason)
    # Last: a failure before this line leaves no output, so the tests run.
    _append(
        "GITHUB_OUTPUT",
        "defer=%s\nwould_defer=%s\nreason=%s\n"
        % (
            "true" if decision.defer else "false",
            "true" if decision.would_defer else "false",
            _output_value(decision.reason),
        ),
    )
    return 0


MAX_FAILED_PAGES = 10


def failed_heads(client: GitHub, now: dt.datetime) -> set[str] | None:
    """Head SHAs of failed pull request runs of the gated workflows young enough to re-run.

    One repository-wide list replaces a run list per open pull request.
    None: the list is incomplete, so every open pull request is read.
    """
    since = (now - MAX_RUN_AGE - dt.timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    heads: set[str] = set()
    seen = 0
    for page in range(1, MAX_FAILED_PAGES + 1):
        answer = client.get(
            "actions/runs",
            event="pull_request",
            status="failure",
            created=">=" + since,
            per_page=100,
            page=page,
        )
        runs = answer.get("workflow_runs") if isinstance(answer, dict) else None
        total = answer.get("total_count") if isinstance(answer, dict) else None
        if not isinstance(runs, list) or type(total) is not int:
            return None
        seen += len(runs)
        heads.update(
            str(r.get("head_sha"))
            for r in runs
            if isinstance(r, dict) and workflow_path(r) in RESUMABLE_WORKFLOWS and r.get("head_sha")
        )
        if seen >= total:
            return heads
        if len(runs) < 100:
            return None
    return None


def command_resume(args: argparse.Namespace) -> int:
    mode = mode_from(os.environ.get(MODE_VARIABLE))
    client = _client(RESUME_POLICY)
    try:
        return _resume_all(client, args, mode)
    finally:
        github_api.emit_usage(client.usage, "review_gate resume")


def _resume_all(client: GitHub, args: argparse.Namespace, mode: str) -> int:
    now = dt.datetime.now(dt.timezone.utc)
    outcomes: list[Outcome] = []
    try:
        if args.pr:
            prs = [client.get("pulls/%d" % args.pr)]
        else:
            prs = open_pull_requests(client)
            heads = failed_heads(client, now)
            if heads is not None:
                kept = [p for p in prs if (p.get("head") or {}).get("sha") in heads]
                client.usage.avoid("run lists of pull requests without a failed run", len(prs) - len(kept))
                prs = kept
    except ReviewLookupError as exc:
        print("::error title=Review-aware CI resume::%s" % _output_value(str(exc)))
        return 1
    wait = min(max(args.wait, 0), MAX_WAIT_SECONDS) if args.pr else 0
    exhausted: QuotaExhausted | None = None
    for index, pr in enumerate(prs):
        try:
            outcomes.extend(
                resume_pull_request(
                    client, pr, mode=mode, dry_run=args.dry_run, now=now, wait_seconds=wait
                )
            )
        except QuotaExhausted as exc:
            exhausted = exc
            left = prs[index:]
            client.usage.defer("pull requests not checked", len(left))
            outcomes.extend(
                Outcome(int(p.get("number") or 0), "-", None, "deferred", str(exc)) for p in left
            )
            break
    text = outcome_summary(mode, outcomes)
    _append("GITHUB_STEP_SUMMARY", text)
    print(text)
    if exhausted is not None:
        print(
            "::error title=Review-aware CI resume::%s The next run checks the pull requests left."
            % _output_value(str(exhausted))
        )
    errors = [o for o in outcomes if o.action == "error"]
    for o in errors:
        print(
            "::warning title=Review-aware CI resume::PR #%d %s: %s"
            % (o.pr, o.workflow, _output_value(o.detail))
        )
    return 1 if errors or exhausted is not None else 0


@dataclass(frozen=True)
class Attempt:
    workflow: str
    run_id: int
    pr: int | None
    head_sha: str
    attempt: int
    created: dt.datetime
    started: dt.datetime | None
    finished: dt.datetime | None
    conclusion: str | None
    gate: str
    minutes: float
    gate_minutes: float
    kept_minutes: float = 0.0
    executed: frozenset[str] = frozenset()
    skipped: frozenset[str] = frozenset()
    marks: frozenset[str] = frozenset()
    failed_alone: bool = False

    @property
    def narrow(self) -> bool:
        return SCOPE_STEP in self.marks


# A pull request runs one job of each group, chosen by a plan the deferral skips.
ALTERNATIVE_JOBS = (frozenset({"Packaged classic bundles", "Packaged classic smoke"}),)
# Jobs that a narrow scope (SCOPE_STEP ran) skips whether or not the run defers.
SCOPED_JOBS = frozenset(
    {
        "Docker runtime startup and API smoke",
        "PostgreSQL Compose acceptance",
        "PostgreSQL helpers",
        "E2E",
        "E2E pointer capture",
    }
)
# Jobs that run in full while a deferral holds the rest.
KEPT_JOBS = frozenset(
    {
        GATE_JOB,
        "PostgreSQL docs-only scope",
        "E2E plan",
        "Deployment scope",
        "Interaction report",
    }
)
# The plan also picks this job when it runs browser tests, so a held run may not need it.
PLAN_OPTIONAL_JOBS = frozenset({"E2E pointer capture"})


def job_family(name: str) -> str:
    """A job's name without its matrix suffix: a skipped matrix job is not expanded."""
    return name.split(" (", 1)[0]


def runs_held_jobs(held: frozenset[str], executed: frozenset[str]) -> bool:
    for group in ALTERNATIVE_JOBS:
        if held & group:
            if not executed & group:
                return False
            held -= group
    return held <= executed


def scope_marks(jobs: list[dict]) -> frozenset[str]:
    return frozenset(
        str(step.get("name"))
        for job in jobs
        for step in job.get("steps") or []
        if step.get("name") in SCOPE_MARKS and step.get("conclusion") == "success"
    )


def classify_attempt(jobs: list[dict]) -> str:
    gates = [j for j in jobs if j.get("name") == GATE_JOB]
    if not gates:
        return "no-gate"
    steps = {s.get("name"): s.get("conclusion") for s in gates[0].get("steps") or []}
    if steps.get(DEFER_STEP) == "failure":
        return "deferred"
    if steps.get(OBSERVE_STEP) == "success":
        return "would-defer"
    if gates[0].get("conclusion") == "skipped":
        return "off"
    return "ran"


def _job_key(job: dict) -> tuple[str, str, str] | None:
    if not job.get("started_at") or not job.get("completed_at"):
        return None
    return (
        str(job.get("name")),
        str(job.get("started_at")),
        str(job.get("completed_at")),
    )


def job_minutes(job: dict) -> float:
    start, end = _time(job.get("started_at")), _time(job.get("completed_at"))
    if start is None or end is None or end < start:
        return 0.0
    return (end - start).total_seconds() / 60


def summarize_attempts(attempts: list[Attempt]) -> dict[str, Any]:
    by_pr_heads: dict[int, list[tuple[dt.datetime, str]]] = {}
    for a in attempts:
        if a.pr is not None:
            by_pr_heads.setdefault(a.pr, []).append((a.created, a.head_sha))

    def superseded(a: Attempt) -> bool:
        return a.pr is not None and any(
            when > a.created and sha != a.head_sha for when, sha in by_pr_heads[a.pr]
        )

    held = [a for a in attempts if a.gate in ("deferred", "would-defer")]
    observed = [a for a in held if a.gate == "would-defer" and superseded(a)]
    runs: dict[tuple[str, int], list[Attempt]] = {}
    for a in attempts:
        runs.setdefault((a.workflow, a.run_id), []).append(a)
    avoided = [
        tries
        for tries in runs.values()
        # A job that failed on its own may skip the held jobs without the deferral.
        if all(a.gate == "deferred" and not a.failed_alone for a in tries)
        and superseded(tries[0])
    ]
    # A re-run runs only the jobs that failed, so only a first attempt shows the
    # cost of the whole workflow.
    passing = [
        a
        for a in attempts
        if a.attempt == 1 and a.gate != "deferred" and a.conclusion == "success"
    ]

    def baseline(tries: list[Attempt]) -> float | None:
        # Comparable runs executed every job the deferral held, so a run whose
        # scope skipped those jobs is not a baseline.
        held = tries[0]
        held_jobs = held.skipped - {job_family(GATE_JOB)} - PLAN_OPTIONAL_JOBS
        if held.narrow:
            held_jobs -= SCOPED_JOBS
        found = [
            a.minutes
            for a in passing
            if a.workflow == held.workflow
            and a.marks == held.marks
            and runs_held_jobs(held_jobs, a.executed)
        ]
        return statistics.median(found) if found else None

    estimates = [
        max(0.0, full - sum(a.minutes for a in tries))
        for tries in avoided
        if (full := baseline(tries)) is not None
    ]
    resumed = {}
    for a in attempts:
        if a.attempt > 1:
            resumed.setdefault((a.workflow, a.run_id), []).append(a)
    waits = []
    duplicates = len([a for a in attempts if a.attempt > 1 and a.gate == "deferred"])
    for a in attempts:
        if a.gate != "deferred":
            continue
        later = sorted(
            (
                b
                for b in resumed.get((a.workflow, a.run_id), [])
                if b.attempt > a.attempt
            ),
            key=lambda b: b.attempt,
        )
        if later and a.finished and later[0].started:
            waits.append((later[0].started - a.finished).total_seconds() / 60)
    greens = [
        (a.finished - a.created).total_seconds() / 60
        for a in attempts
        if a.conclusion == "success" and a.finished
    ]
    return {
        "attempts": len(attempts),
        "deferred": len([a for a in held if a.gate == "deferred"]),
        "would_defer": len([a for a in held if a.gate == "would-defer"]),
        "held_runner_minutes": round(sum(a.minutes for a in held), 1),
        "superseded_observed_runs": len(observed),
        "potential_saved_runner_minutes": round(
            sum(a.minutes - a.kept_minutes for a in observed), 1
        ),
        "superseded_deferred_runs": len(avoided),
        "estimated_saved_runner_minutes": round(sum(estimates), 1)
        if len(estimates) == len(avoided)
        else None,
        "gate_overhead_minutes": round(sum(a.gate_minutes for a in attempts), 1),
        "deferred_again_after_resume": duplicates,
        "median_resume_wait_minutes": round(statistics.median(waits), 1)
        if waits
        else None,
        "median_time_to_green_minutes": round(statistics.median(greens), 1)
        if greens
        else None,
    }


def command_report(args: argparse.Namespace) -> int:
    client = _client()
    since = _time(args.since)
    if since is None:
        raise SystemExit("--since needs an ISO 8601 time")
    attempts: list[Attempt] = []
    for workflow in GATED_WORKFLOWS:
        name = workflow.rsplit("/", 1)[-1]
        for page in range(1, 11):
            runs = (
                client.get(
                    "actions/workflows/%s/runs" % name,
                    event="pull_request",
                    created=">=" + since.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    per_page=100,
                    page=page,
                ).get("workflow_runs")
                or []
            )
            for run in runs:
                earlier: set[tuple[str, str, str] | None] = set()
                for number in range(1, int(run.get("run_attempt") or 1) + 1):
                    found = (
                        client.get(
                            "actions/runs/%d/attempts/%d/jobs" % (run["id"], number),
                            per_page=100,
                        ).get("jobs")
                        or []
                    )
                    # A re-run lists the jobs it kept from the attempt before
                    # under its own attempt number, with their old times.
                    own = [
                        j
                        for j in found
                        if (key := _job_key(j)) is None or key not in earlier
                    ]
                    earlier = {_job_key(j) for j in found} - {None}
                    gate = [j for j in own if j.get("name") == GATE_JOB]
                    starts = [t for t in (_time(j.get("started_at")) for j in own) if t]
                    ends = [t for t in (_time(j.get("completed_at")) for j in own) if t]
                    prs = run.get("pull_requests") or []
                    attempts.append(
                        Attempt(
                            workflow=workflow,
                            run_id=run["id"],
                            pr=prs[0].get("number") if prs else None,
                            head_sha=run.get("head_sha") or "",
                            attempt=number,
                            created=_time(run.get("created_at")) or since,
                            started=min(starts) if starts else None,
                            finished=max(ends) if ends else None,
                            conclusion=run.get("conclusion")
                            if number == run.get("run_attempt")
                            else None,
                            gate=classify_attempt(own),
                            minutes=sum(job_minutes(j) for j in own),
                            gate_minutes=sum(job_minutes(j) for j in gate),
                            kept_minutes=sum(
                                job_minutes(j)
                                for j in own
                                if job_family(str(j.get("name"))) in KEPT_JOBS
                            ),
                            executed=frozenset(
                                job_family(str(j.get("name")))
                                for j in own
                                if j.get("conclusion") not in (None, "skipped")
                            ),
                            skipped=frozenset(
                                job_family(str(j.get("name")))
                                for j in own
                                if j.get("conclusion") == "skipped"
                            ),
                            marks=scope_marks(own),
                            failed_alone=failed_beyond_deferral(own) is not None,
                        )
                    )
            if len(runs) < 100:
                break
    print(json.dumps(summarize_attempts(attempts), indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    gate = sub.add_parser(
        "decide", help="Decide whether this pull request run defers its tests."
    )
    gate.add_argument("--pr", type=int, required=True)
    gate.set_defaults(handler=command_decide)
    resume = sub.add_parser(
        "resume", help="Re-run deferred runs whose review threads are resolved."
    )
    resume.add_argument("--pr", type=int)
    resume.add_argument("--dry-run", action="store_true")
    resume.add_argument(
        "--wait",
        type=int,
        default=0,
        help="Seconds to keep reading the threads of --pr (at most %d)."
        % MAX_WAIT_SECONDS,
    )
    resume.set_defaults(handler=command_resume)
    report = sub.add_parser("report", help="Measure deferrals since a time.")
    report.add_argument("--since", required=True)
    report.set_defaults(handler=command_report)
    args = parser.parse_args(argv)
    return args.handler(args)


if __name__ == "__main__":
    sys.exit(main())
