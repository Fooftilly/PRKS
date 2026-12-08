#!/usr/bin/env python3
"""Find the Test Gate run on master whose coverage SonarCloud imports.

The Test Gate's master run (``workflow_dispatch`` on master) measures Python
coverage while it runs the tests. The SonarCloud scan MUST import coverage of
exactly the commit it analyses, from a run whose tests passed. Master CI
starts the scan only after that run passed; a release gate starts both at
once, so this waits for the Test Gate run of the commit to finish. A pass
whose coverage expired gets a new run from the release's Test Gate job.

Usage::

    python3 scripts/ci/sonar_coverage_source.py --sha <commit>

Writes ``run_id=<id>`` to ``$GITHUB_OUTPUT``.
"""
from __future__ import annotations

import argparse
import os
import re
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci import github_api  # noqa: E402
from scripts.ci.scheduled_report import Client, GitHubClient  # noqa: E402

WORKFLOW = "test-gate.yml"
ARTIFACTS = frozenset({"sonar-coverage-unit", *(f"sonar-coverage-pg-{shard}" for shard in range(1, 5))})
POLL_SECONDS = 60
# The Test Gate's master run takes about 10 minutes.
WAIT_SECONDS = 45 * 60
# How long a pass with expired coverage waits for the run that replaces it to appear.
EXPIRED_WAIT_SECONDS = 10 * 60
_SHA = re.compile(r"[0-9a-f]{40}\Z")


class NoCoverage(RuntimeError):
    pass


def runs_of(client: Client, sha: str) -> list[dict[str, Any]]:
    page = client.request(
        "GET",
        f"actions/workflows/{WORKFLOW}/runs?branch=master&event=workflow_dispatch&head_sha={sha}&per_page=20",
    )
    return [run for run in (page or {}).get("workflow_runs", []) if run.get("head_sha") == sha]


def has_coverage(client: Client, run_id: int) -> bool:
    """Whether every coverage artifact of the run is still kept."""
    page = client.request("GET", f"actions/runs/{run_id}/artifacts?per_page=100")
    kept = {artifact.get("name") for artifact in (page or {}).get("artifacts", []) if not artifact.get("expired")}
    return ARTIFACTS <= kept


def _passed(runs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [run for run in runs if run.get("status") == "completed" and run.get("conclusion") == "success"]


def _first_covered(client: Client, passed: list[dict[str, Any]],
                   lacking: set[tuple[int, int]] | None = None) -> int | None:
    """``lacking`` keeps the attempts already read without coverage: a finished attempt gains no artifact.

    A re-run keeps the run ID, so the key is the attempt.
    """
    for run in passed:
        run_id = int(run["id"])
        attempt = run.get("run_attempt")
        key = (run_id, attempt) if isinstance(attempt, int) else None
        if lacking is not None and key in lacking:
            continue
        if has_coverage(client, run_id):
            return run_id
        if lacking is not None and key is not None:
            lacking.add(key)
    return None


def covered_run(client: Client, sha: str) -> int | None:
    """The newest passed Test Gate master run of ``sha`` whose coverage is kept, without waiting."""
    return _first_covered(client, _passed(runs_of(client, sha)))


def find(client: Client, sha: str, *, sleep: Callable[[float], None] = time.sleep,
         clock: Callable[[], float] = time.monotonic,
         wait_seconds: float = WAIT_SECONDS, expired_wait_seconds: float = EXPIRED_WAIT_SECONDS) -> int:
    """The newest passed Test Gate master run of ``sha`` whose coverage is kept; waits while one may still pass."""
    if not _SHA.match(sha):
        raise NoCoverage(f"not a commit: {sha!r}")
    start = clock()
    lacking: set[tuple[int, int]] = set()
    while True:
        runs = runs_of(client, sha)
        passed = _passed(runs)
        covered = _first_covered(client, passed, lacking)
        if covered is not None:
            return covered
        waited = clock() - start
        if passed and waited >= expired_wait_seconds and all(run.get("status") == "completed" for run in runs):
            raise NoCoverage(f"the coverage of {WORKFLOW} run {passed[0].get('id')} on {sha[:12]} is gone; "
                             "master CI runs the Test Gate again when SonarCloud needs it")
        if waited >= wait_seconds:
            seen = ", ".join(f"{run.get('id')} {run.get('status')}/{run.get('conclusion')}" for run in runs)
            raise NoCoverage(f"no passed {WORKFLOW} run on master tested {sha[:12]} ({seen or 'no run'})")
        sleep(min(POLL_SECONDS, wait_seconds - waited))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--sha", required=True)
    args = parser.parse_args(argv)
    client = GitHubClient(
        os.environ["GITHUB_TOKEN"], os.environ["GITHUB_REPOSITORY"],
        os.environ.get("GITHUB_API_URL", "https://api.github.com"),
    )
    try:
        run_id = find(client, args.sha)
    except NoCoverage as error:
        print(f"::error title=SonarCloud coverage::{error}")
        return 1
    finally:
        github_api.emit_usage(client.usage, "sonar_coverage_source")
    print(f"Coverage from Test Gate run {run_id}")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as fh:
        fh.write(f"run_id={run_id}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
