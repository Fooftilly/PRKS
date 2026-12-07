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
import http.client
import json
import os
import statistics
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Iterable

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


class GitHub:
    def __init__(
        self,
        token: str,
        repo: str,
        *,
        api: str = "https://api.github.com",
        graphql_url: str = "https://api.github.com/graphql",
        opener: Callable[..., Any] | None = None,
    ) -> None:
        if not token:
            raise ReviewLookupError("no token")
        self.token = token
        self.repo = repo
        self.api = api.rstrip("/")
        self.graphql_url = graphql_url
        self.opener = opener

    def _send(self, method: str, url: str, body: Any = None) -> tuple[int, Any]:
        data = None if body is None else json.dumps(body).encode("utf-8")
        request = urllib.request.Request(url, data=data, method=method)
        request.add_header("Authorization", "Bearer " + self.token)
        request.add_header("Accept", "application/vnd.github+json")
        request.add_header("X-GitHub-Api-Version", "2022-11-28")
        request.add_header("User-Agent", "prks-review-aware-ci")
        if data is not None:
            request.add_header("Content-Type", "application/json")
        try:
            with (self.opener or urllib.request.urlopen)(
                request, timeout=20
            ) as response:
                raw = response.read()
                status = response.status
        except urllib.error.HTTPError as exc:
            exc.close()
            return exc.code, None
        except (urllib.error.URLError, OSError, http.client.HTTPException) as exc:
            raise ReviewLookupError("GitHub did not answer (%s)" % exc) from exc
        if not raw:
            return status, None
        try:
            return status, json.loads(raw)
        except ValueError as exc:
            raise ReviewLookupError("GitHub sent no JSON") from exc

    def get(self, path: str, **query: Any) -> Any:
        url = "%s/repos/%s/%s" % (self.api, self.repo, path)
        if query:
            url += "?" + urllib.parse.urlencode(query)
        status, payload = self._send("GET", url)
        if status != 200 or payload is None:
            raise ReviewLookupError("GET %s answered %s" % (path, status))
        return payload

    def rerun_failed_jobs(self, run_id: int) -> int:
        url = "%s/repos/%s/actions/runs/%d/rerun-failed-jobs" % (
            self.api,
            self.repo,
            run_id,
        )
        status, _ = self._send("POST", url, {})
        return status

    def threads(self, number: int) -> Threads:
        owner, name = self.repo.split("/", 1)

        def page(cursor: str | None) -> Any:
            variables = {
                "owner": owner,
                "name": name,
                "number": number,
                "after": cursor,
            }
            status, payload = self._send(
                "POST",
                self.graphql_url,
                {"query": THREADS_QUERY, "variables": variables},
            )
            if status != 200:
                raise ReviewLookupError("GraphQL answered %s" % status)
            return payload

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
    if workflow_path(run) not in GATED_WORKFLOWS:
        return "the workflow is not gated"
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


def latest_run(client: GitHub, workflow: str, pr: dict) -> dict | None:
    """The newest run of the workflow for this pull request's current head.

    Another pull request can have the same head SHA, so its runs are left out.
    """
    name = workflow.rsplit("/", 1)[-1]
    runs = client.get(
        "actions/workflows/%s/runs" % name,
        event="pull_request",
        head_sha=(pr.get("head") or {}).get("sha") or "",
        per_page=100,
    ).get("workflow_runs")
    if not isinstance(runs, list):
        raise ReviewLookupError("the run list is malformed")
    runs = [
        r
        for r in runs
        if isinstance(r, dict) and run_belongs_to(r, pr, client.repo) is None
    ]
    return max(
        runs, key=lambda r: (r.get("created_at") or "", r.get("id") or 0), default=None
    )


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
    deferred: list[dict] = []
    for workflow in GATED_WORKFLOWS:
        try:
            run = latest_run(client, workflow, pr)
            if run is None or run.get("conclusion") != "failure":
                continue
            state, detail = deferral_state(run, run_jobs(client, run["id"]), now)
        except ReviewLookupError as exc:
            outcomes.append(Outcome(number, workflow, None, "error", str(exc)))
            continue
        if state == "deferred":
            deferred.append(run)
        elif state == "stuck":
            outcomes.append(Outcome(number, workflow, run["id"], "stuck", detail))
    if not deferred:
        return outcomes
    # Outside enforce mode a re-run runs its tests, so every deferral resumes.
    if mode == "enforce":
        try:
            threads = client.threads(number)
            waited = 0.0
            while threads.unresolved and waited < wait_seconds:
                sleep(POLL_SECONDS)
                waited += POLL_SECONDS
                threads = client.threads(number)
        except ReviewLookupError as exc:
            for run in deferred:
                outcomes.append(
                    Outcome(
                        number,
                        workflow_path(run),
                        run["id"],
                        "error",
                        "thread lookup: %s" % exc,
                    )
                )
            return outcomes
        if threads.unresolved:
            for run in deferred:
                outcomes.append(
                    Outcome(
                        number,
                        workflow_path(run),
                        run["id"],
                        "waiting",
                        "%d unresolved review threads" % threads.unresolved,
                    )
                )
            return outcomes
    for run in deferred:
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
        newest = latest_run(client, workflow, current)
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


def _client() -> GitHub:
    return GitHub(
        os.environ.get("GITHUB_TOKEN", ""),
        os.environ.get("GITHUB_REPOSITORY", ""),
        api=os.environ.get("GITHUB_API_URL") or "https://api.github.com",
        graphql_url=os.environ.get("GITHUB_GRAPHQL_URL")
        or "https://api.github.com/graphql",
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
            threads = _client().threads(args.pr)
        except (ReviewLookupError, ValueError) as exc:
            error = str(exc)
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


def command_resume(args: argparse.Namespace) -> int:
    mode = mode_from(os.environ.get(MODE_VARIABLE))
    client = _client()
    now = dt.datetime.now(dt.timezone.utc)
    outcomes: list[Outcome] = []
    try:
        if args.pr:
            prs = [client.get("pulls/%d" % args.pr)]
        else:
            prs = open_pull_requests(client)
    except ReviewLookupError as exc:
        print("::error title=Review-aware CI resume::%s" % _output_value(str(exc)))
        return 1
    wait = min(max(args.wait, 0), MAX_WAIT_SECONDS) if args.pr else 0
    for pr in prs:
        outcomes.extend(
            resume_pull_request(
                client, pr, mode=mode, dry_run=args.dry_run, now=now, wait_seconds=wait
            )
        )
    text = outcome_summary(mode, outcomes)
    _append("GITHUB_STEP_SUMMARY", text)
    print(text)
    errors = [o for o in outcomes if o.action == "error"]
    for o in errors:
        print(
            "::warning title=Review-aware CI resume::PR #%d %s: %s"
            % (o.pr, o.workflow, _output_value(o.detail))
        )
    return 1 if errors else 0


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
