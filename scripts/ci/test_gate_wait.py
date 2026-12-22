"""Hold the browser tests of a pull request until its Test Gate run ends.

``e2e-gate.yml`` runs this between its plan and its shards, with a read-only
token and from the pull request's base commit. A Test Gate run with a failed
test step holds the shards, and the required ``Full E2E gate`` check then
fails. Every other case runs them: a pass, a Test Gate that review threads
deferred or whose setup failed, a cancelled or missing run, a refused lookup,
or a wait that is too long. A lookup that a server or network error broke is
tried again at the next poll.

Usage::

    python3 -I scripts/ci/test_gate_wait.py --head <40-hex head SHA> --pr <number> \
        --head-repo <owner/name> --head-branch <name>
"""

from __future__ import annotations

import argparse
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.ci import github_api  # noqa: E402

WORKFLOW = "test-gate.yml"
TEST_STEPS = frozenset({
    "Run PRKS unit, API, structural, and Node tests",
    "Run PostgreSQL helper and harness tests",
})
POLL_SECONDS = 60.0
# Both workflows start on the same event, so a run missing for this long never started.
MISSING_SECONDS = 180.0
# Shorter than the job's timeout-minutes, so a long queue ends in a decision.
MAX_WAIT_SECONDS = 25 * 60.0
# The last poll starts this long before the limit, so that its answer can still count.
LAST_POLL_SECONDS = 15.0
# The next poll is the retry.
POLICY = github_api.Policy(max_attempts=1)

# Reads a path within the seconds that are left.
Get = Callable[[str, float], Any]
_SHA = re.compile(r"[0-9a-f]{40}\Z")


@dataclass(frozen=True)
class Decision:
    hold: bool
    reason: str


@dataclass(frozen=True)
class PullRequest:
    number: int
    head: str
    repo: str
    branch: str


class LookupFailed(Exception):
    pass


def newest_run(payload: Any, pr: PullRequest) -> dict[str, Any] | None:
    """This pull request's newest Test Gate run for its head."""
    runs = payload.get("workflow_runs") if isinstance(payload, dict) else None
    if not isinstance(runs, list) or not all(isinstance(run, dict) for run in runs):
        raise LookupFailed("the run list is malformed")
    found = []
    for run in runs:
        if run.get("head_sha") != pr.head or run.get("event") != "pull_request":
            continue
        # A fork's run lists no pull request. Another pull request can have the same head.
        linked = [item.get("number") for item in run.get("pull_requests") or [] if isinstance(item, dict)]
        source = ((run.get("head_repository") or {}).get("full_name"), run.get("head_branch"))
        if pr.number in linked if linked else source == (pr.repo, pr.branch):
            found.append(run)
    return max(found, key=lambda run: (str(run.get("created_at") or ""), run.get("id") or 0), default=None)


def tests_failed(payload: Any) -> bool:
    """Whether a test step failed, and not only a setup step or a job that ran no tests."""
    jobs = payload.get("jobs") if isinstance(payload, dict) else None
    if not isinstance(jobs, list) or not all(isinstance(job, dict) for job in jobs):
        raise LookupFailed("the job list is malformed")
    return any(step.get("name") in TEST_STEPS and step.get("conclusion") == "failure"
               for job in jobs for step in job.get("steps") or [])


def _result(get: Get, run: dict[str, Any], seconds: float) -> Decision:
    conclusion = run.get("conclusion")
    if conclusion == "success":
        return Decision(False, "Test Gate passed.")
    if conclusion != "failure":
        return Decision(False, f"Test Gate ended as {conclusion}, so the browser tests run.")
    if tests_failed(get(f"actions/runs/{int(run['id'])}/jobs?filter=latest&per_page=100", seconds)):
        return Decision(True, f"Test Gate failed: {run.get('html_url')}")
    return Decision(False, "No Test Gate test failed, so the browser tests run.")


def wait(get: Get, pr: PullRequest, *, sleep: Callable[[float], None] = time.sleep,
         clock: Callable[[], float] = time.monotonic) -> Decision:
    started = clock()
    deadline = started + MAX_WAIT_SECONDS
    late = Decision(False, "No Test Gate result in time, so the browser tests run.")
    query = urllib.parse.urlencode({"head_sha": pr.head, "event": "pull_request", "per_page": 20})
    while True:
        missing = False
        try:
            run = newest_run(get(f"actions/workflows/{WORKFLOW}/runs?{query}", deadline - clock()), pr)
            if run is not None and run.get("status") == "completed":
                left = deadline - clock()
                if left <= 0:
                    return late
                decision = _result(get, run, left)
                return decision if clock() < deadline else late
            missing = run is None
        except (github_api.ApiError, LookupFailed) as error:
            if isinstance(error, github_api.ApiError) and not (error.transient or error.kind == "malformed"):
                raise
            print(f"Lookup failed: {' '.join(str(error).split())[:300]}")
        now = clock()
        if missing and now - started >= MISSING_SECONDS:
            return Decision(False, "This head has no Test Gate run, so the browser tests run.")
        left = deadline - LAST_POLL_SECONDS - now
        if left <= 0:
            return late
        sleep(min(POLL_SECONDS, left))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--head", required=True)
    parser.add_argument("--pr", type=int, required=True)
    parser.add_argument("--head-repo", required=True)
    parser.add_argument("--head-branch", required=True)
    args = parser.parse_args(argv)
    if not _SHA.match(args.head):
        parser.error("--head must be a full commit SHA")

    token = os.environ.get("GITHUB_TOKEN", "")
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    usage = github_api.Usage()

    def get(path: str, seconds: float) -> Any:
        def opener(request: urllib.request.Request, timeout: float) -> Any:
            # Transport accepts only https URLs.
            return urllib.request.urlopen(request, timeout=min(timeout, seconds))  # nosec B310

        client = github_api.Transport(token, api_url=os.environ.get("GITHUB_API_URL") or "https://api.github.com",
                                      user_agent="prks-test-gate-wait", policy=POLICY, usage=usage, opener=opener)
        return client.call("GET", f"repos/{repo}/{path}", repeat_limited=False).json()

    try:
        decision = wait(get, PullRequest(args.pr, args.head, args.head_repo, args.head_branch))
    except (github_api.ApiError, LookupFailed, KeyError, TypeError, ValueError) as error:
        decision = Decision(False, "The Test Gate lookup failed, so the browser tests run.")
        print(f"::warning title=Wait for Test Gate::{type(error).__name__}: {' '.join(str(error).split())[:300]}")
    finally:
        github_api.emit_usage(usage, "test_gate_wait")
    print(decision.reason)
    output = os.environ.get("GITHUB_OUTPUT")
    if output:
        with open(output, "a", encoding="utf-8") as handle:
            handle.write(f"hold={'true' if decision.hold else 'false'}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
