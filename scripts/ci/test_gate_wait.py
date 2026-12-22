"""Hold the browser tests of a pull request until its Test Gate run ends.

``e2e-gate.yml`` runs this between its plan and its shards, with a read-only
token and from the pull request's base commit. A Test Gate run with a failed
test step holds the shards, and the required ``Full E2E gate`` check then
fails. Every other case runs them: a pass, a Test Gate that review threads
deferred or whose setup failed, a cancelled or missing run, a refused lookup,
or a wait that is too long. A lookup that a server or network error broke is
tried again at the next poll.

Usage::

    python3 -I scripts/ci/test_gate_wait.py --head <40-hex head SHA> --pr <number>
"""

from __future__ import annotations

import argparse
import os
import re
import sys
import time
import urllib.parse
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
POLICY = github_api.Policy(max_attempts=3, wait_budget=30.0)

Get = Callable[[str], Any]
_SHA = re.compile(r"[0-9a-f]{40}\Z")


@dataclass(frozen=True)
class Decision:
    hold: bool
    reason: str


class LookupFailed(Exception):
    pass


def newest_run(payload: Any, head: str, pr: int) -> dict[str, Any] | None:
    """This pull request's newest Test Gate run for ``head``."""
    runs = payload.get("workflow_runs") if isinstance(payload, dict) else None
    if not isinstance(runs, list) or not all(isinstance(run, dict) for run in runs):
        raise LookupFailed("the run list is malformed")
    found = []
    for run in runs:
        # A fork's run lists no pull request. Another pull request can have the same head.
        linked = [item.get("number") for item in run.get("pull_requests") or [] if isinstance(item, dict)]
        if run.get("head_sha") == head and run.get("event") == "pull_request" and (not linked or pr in linked):
            found.append(run)
    return max(found, key=lambda run: (str(run.get("created_at") or ""), run.get("id") or 0), default=None)


def tests_failed(payload: Any) -> bool:
    """Whether a test step failed, and not only a setup step or a job that ran no tests."""
    jobs = payload.get("jobs") if isinstance(payload, dict) else None
    if not isinstance(jobs, list) or not all(isinstance(job, dict) for job in jobs):
        raise LookupFailed("the job list is malformed")
    return any(step.get("name") in TEST_STEPS and step.get("conclusion") == "failure"
               for job in jobs for step in job.get("steps") or [])


def _result(get: Get, run: dict[str, Any]) -> Decision:
    conclusion = run.get("conclusion")
    if conclusion == "success":
        return Decision(False, "Test Gate passed.")
    if conclusion != "failure":
        return Decision(False, f"Test Gate ended as {conclusion}, so the browser tests run.")
    if tests_failed(get(f"actions/runs/{int(run['id'])}/jobs?filter=latest&per_page=100")):
        return Decision(True, f"Test Gate failed: {run.get('html_url')}")
    return Decision(False, "No Test Gate test failed, so the browser tests run.")


def wait(get: Get, head: str, pr: int, *, sleep: Callable[[float], None] = time.sleep,
         clock: Callable[[], float] = time.monotonic) -> Decision:
    started = clock()
    query = urllib.parse.urlencode({"head_sha": head, "event": "pull_request", "per_page": 20})
    while True:
        missing = False
        try:
            run = newest_run(get(f"actions/workflows/{WORKFLOW}/runs?{query}"), head, pr)
            if run is not None and run.get("status") == "completed":
                return _result(get, run)
            missing = run is None
        except (github_api.ApiError, LookupFailed) as error:
            if isinstance(error, github_api.ApiError) and not (error.transient or error.kind == "malformed"):
                raise
            print(f"Lookup failed, next try in {POLL_SECONDS:.0f} s: {' '.join(str(error).split())[:300]}")
        waited = clock() - started
        if missing and waited >= MISSING_SECONDS:
            return Decision(False, "This head has no Test Gate run, so the browser tests run.")
        if waited + POLL_SECONDS > MAX_WAIT_SECONDS:
            return Decision(False, "No Test Gate result in time, so the browser tests run.")
        sleep(POLL_SECONDS)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--head", required=True)
    parser.add_argument("--pr", type=int, required=True)
    args = parser.parse_args(argv)
    if not _SHA.match(args.head):
        parser.error("--head must be a full commit SHA")

    token = os.environ.get("GITHUB_TOKEN", "")
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    usage = github_api.Usage()
    client = github_api.Transport(token, api_url=os.environ.get("GITHUB_API_URL") or "https://api.github.com",
                                  user_agent="prks-test-gate-wait", policy=POLICY, usage=usage)
    try:
        decision = wait(lambda path: client.call("GET", f"repos/{repo}/{path}").json(), args.head, args.pr)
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
