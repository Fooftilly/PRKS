#!/usr/bin/env python3
"""Run master's full CI on a schedule, only when something was merged since the last run.

Pull requests already pass the full gates before they merge, so master no
longer reruns them on every push. Once a night, one ``master-ci.yml`` job
calls this script, which looks at each workflow in ``WORKFLOWS``: it finds the
last run of that workflow it started (a ``workflow_dispatch`` run on master by
``github-actions[bot]``) and decides:

- it tested an older commit, or there is none: start one;
- it tested this commit and passed: nothing to do;
- it tested this commit and is still running: wait for it;
- it tested this commit and failed, timed out or was cancelled: start one
  again, so a flaky failure gets its retry and a real one keeps reporting.

A workflow in ``AFTER`` starts only once the run it reads has passed:
SonarCloud imports the coverage of the Test Gate run.

The job then waits for every run it started or found and fails when any of
them fails, so the scheduled "Master CI after merges" run fails too and
``scheduled-report.yml`` opens (or updates, or closes) the issue "Scheduled
check failing: Master CI after merges", naming each failed workflow and its
run from this job's annotations (``ANNOTATION_TITLE``).

On Monday night the same job starts each advisory scan in ``WEEKLY`` on
master, without waiting for it, for the weekly CI report.

Usage::

    python scripts/ci/master_ci.py --all [--dry-run]
    python scripts/ci/master_ci.py --weekly [--any-day] [--dry-run]
"""
from __future__ import annotations

import argparse
import calendar
import os
import re
import sys
import time
from urllib.parse import quote
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci import github_api  # noqa: E402
from scripts.ci.scheduled_report import ApiError, Client, GitHubClient  # noqa: E402
from scripts.ci.sonar_coverage_source import covered_run  # noqa: E402

BRANCH = "master"
DISPATCHER = "github-actions[bot]"
# The full gates a merge could break, plus the scanners whose master results
# pull requests are compared against.
WORKFLOWS = (
    "e2e-gate.yml",
    "test-gate.yml",
    "static-analysis.yml",
    "codeql.yml",
    "zizmor.yml",
    # Coverage for SonarCloud is measured here only, not on pull requests.
    "sonarcloud.yml",
    # Most pull requests run only the packaged smoke; master runs every test there.
    "e2e-classic-distribution-gate.yml",
    "deployment-validation.yml",
)
# Advisory scans that pull requests run only when their paths change. On the
# Monday night run master-ci.yml starts each on master, whatever merged, so
# the Monday CI report (scheduled_report.py ci, 06:41) reads fresh findings
# before their 7-day artifacts expire. A finding is advisory: the job starts
# the scan and does not wait for it or fail on it.
WEEKLY_DAY = calendar.MONDAY
# Knip and Import Linter run inside static analysis, whose artifacts expire
# after 7 days: a quiet master still gets a run this often, so the weekly CI
# report never reads a run older than its window.
REFRESH_DAYS = {"static-analysis.yml": 5}
# SonarCloud reads the coverage that the Test Gate's master run measured on
# the same commit, so it starts only after that run passed.
AFTER = {"sonarcloud.yml": "test-gate.yml"}
# The run a workflow in AFTER reads keeps its artifacts 3 days: an older pass
# runs again when that workflow needs a run.
PRODUCER_DAYS = {"test-gate.yml": 2}
# Whether a passed producer run of a commit still holds every artifact its reader needs.
# Its coverage steps may fail without failing the run.
PRODUCER_KEEPS: dict[str, Callable[[Client, str], bool]] = {
    "test-gate.yml": lambda client, sha: covered_run(client, sha) is not None,
}
# master-ci.yml's schedule is in this zone, so its Monday is this zone's.
WEEKLY_ZONE = "Europe/Podgorica"
WEEKLY = (
    "runtime-sbom.yml",
    "schemathesis-readonly.yml",
    "schemathesis-mutations.yml",
    "performance-benchmarks.yml",
)
POLL_SECONDS = 60
# The most a night waits, in total, for spent API quotas to reset. A longer
# reset stops the night: its runs go on, and the next night reads them.
QUOTA_WAIT_SECONDS = 15 * 60
# How long a dispatched run may take to appear in the run list.
APPEAR_SECONDS = 300
# Before any run has passed, diff_base() reads the whole history for the
# first run. GitHub lists at most 1000 runs per filter: nearly three years
# of nightly failures, after which it refuses rather than guess.
HISTORY_PER_PAGE = 100
HISTORY_PAGES = 10
_SHA = re.compile(r"[0-9a-f]{40}\Z")


def _ours(run: dict[str, Any]) -> bool:
    # A person's manual dispatch (a benchmark, say) is not one of ours. The
    # actor is whoever started the run; a person re-running ours changes only
    # the triggering actor, so the run stays ours.
    return (run.get("actor") or {}).get("login") == DISPATCHER


def dispatched_runs(client: Client, workflow: str) -> list[dict[str, Any]]:
    """This script's master runs of ``workflow``, newest first."""
    page = client.request("GET", _runs_query(workflow, "&per_page=30"))
    return [run for run in (page or {}).get("workflow_runs", []) if _ours(run)]


def poll_runs(client: Client, runs: list[dict[str, Any]]) -> dict[int, dict[str, Any]]:
    """The listed state of several of this script's runs from one request, by run id.

    A run the one page does not hold is left out; the caller reads it alone.
    """
    if len(runs) < 2:
        return {}
    created = sorted(str(run.get("created_at") or "") for run in runs)[0]
    if not created:
        return {}
    try:
        page = client.request("GET", f"actions/runs?branch={BRANCH}&event=workflow_dispatch"
                                     f"&actor={quote(DISPATCHER)}&created={quote('>=' + created)}&per_page=100")
    except github_api.RateLimited:
        raise
    except Exception:  # noqa: BLE001 - each run is then read alone
        return {}
    wanted = {run.get("id") for run in runs}
    found = (page or {}).get("workflow_runs") if isinstance(page, dict) else None
    if not isinstance(found, list):
        return {}
    return {int(run["id"]): run for run in found
            if isinstance(run, dict) and run.get("id") in wanted and _ours(run)}


def decide(run: dict[str, Any] | None, head: str) -> tuple[str, str]:
    """``start``, ``wait`` or ``done``, and why."""
    if run is None:
        return "start", "no earlier run"
    if run.get("head_sha") != head:
        return "start", f"new merges since {str(run.get('head_sha'))[:8]}"
    if run.get("status") != "completed":
        return "wait", "a run of this commit is in progress"
    if run.get("conclusion") == "success":
        return "done", "this commit already passed"
    return "start", f"retrying this commit after {run.get('conclusion')}"


def _runs_query(workflow: str, extra: str = "") -> str:
    # Filtered by actor on GitHub's side: the run list returns at most 1000
    # results per filter, and a person's dispatches would otherwise use them up.
    return (f"actions/workflows/{workflow}/runs?branch={BRANCH}&event=workflow_dispatch"
            f"&actor={quote(DISPATCHER)}{extra}")


def _sha(run: dict[str, Any]) -> str | None:
    sha = run.get("head_sha")
    return sha if isinstance(sha, str) and _SHA.match(sha) else None


def diff_base(client: Client, workflow: str) -> str | None:
    """The commit static analysis last passed on, else the first one master CI checked.

    Never the commit of a failed run: retrying a failed commit against
    itself would show the diff-aware guards an empty diff and pass. Until
    one run passes, every run keeps the first checked commit as its base.
    The last pass is asked for directly (``status=success``), so no run of
    failures can push it out of view.
    """
    passed = (client.request("GET", _runs_query(workflow, "&status=success&per_page=10")) or {})
    for run in passed.get("workflow_runs", []):
        if _ours(run) and run.get("conclusion") == "success" and _sha(run):
            return _sha(run)
    # Nothing has passed yet: the oldest run is the first commit checked.
    oldest = None
    for page in range(1, HISTORY_PAGES + 1):
        runs = (client.request("GET", _runs_query(workflow, f"&per_page={HISTORY_PER_PAGE}&page={page}"))
                or {}).get("workflow_runs", [])
        for run in runs:
            if _ours(run) and _sha(run):
                oldest = _sha(run)
        if len(runs) < HISTORY_PER_PAGE:
            return oldest
    raise RuntimeError(f"{workflow}: more than {HISTORY_PAGES * HISTORY_PER_PAGE} runs and none passed")


def dispatch_body(client: Client, workflow: str) -> dict[str, Any]:
    body: dict[str, Any] = {"ref": BRANCH}
    base = diff_base(client, workflow) if workflow == "static-analysis.yml" else None
    if base:
        # Its diff-aware guards then see everything merged since that check.
        body["inputs"] = {"diff_base": base}
    return body


def master_head(client: Client) -> str:
    sha = (client.request("GET", f"branches/{BRANCH}") or {}).get("commit", {}).get("sha", "")
    if not isinstance(sha, str) or not _SHA.match(sha):
        raise RuntimeError(f"unexpected {BRANCH} head: {sha!r}")
    return sha


def start(client: Client, workflow: str, known: set[int], body: dict[str, Any], *,
          sleep: Callable[[float], None] = time.sleep) -> dict[str, Any]:
    """Dispatch ``workflow`` on master and return the new run."""
    client.request("POST", f"actions/workflows/{workflow}/dispatches", body)
    waited = 0.0
    while True:
        for run in dispatched_runs(client, workflow):
            if run.get("id") not in known:
                return run
        if waited >= APPEAR_SECONDS:
            raise RuntimeError(f"{workflow}: the dispatched run did not appear")
        sleep(10)
        waited += 10


def _time(value: Any) -> datetime | None:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")) if value else None
    except ValueError:
        return None


def begin(client: Client, workflow: str, head: str, *, dry_run: bool = False,
          sleep: Callable[[float], None] = time.sleep, now: datetime | None = None,
          fresh_days: int | None = None) -> tuple[dict[str, Any] | None, str]:
    """Bring ``workflow`` toward master's ``head``: the run to wait for (None: nothing to wait for) and why.

    ``fresh_days`` replaces the workflow's ``REFRESH_DAYS``.
    """
    runs = dispatched_runs(client, workflow)
    previous = runs[0] if runs else None
    action, reason = decide(previous, head)
    days = fresh_days if fresh_days is not None else REFRESH_DAYS.get(workflow)
    if action == "done" and previous and days is not None:
        started = _time(previous.get("created_at"))
        if started and (now or datetime.now(UTC)) - started > timedelta(days=days):
            action, reason = "start", f"refreshing a pass older than {days} days"
    if dry_run or action == "done":
        return None, f"{workflow}: {'would ' + action if dry_run else 'skipped'} ({reason})"
    run = previous if action == "wait" and previous else start(
        client, workflow, {r["id"] for r in runs}, dispatch_body(client, workflow), sleep=sleep)
    return run, f"{workflow}: {'waiting for' if action == 'wait' else 'started'} {run.get('html_url')} ({reason})"


ANNOTATION_TITLE = "Master CI workflow"


def annotate(message: str) -> None:
    """An error annotation on this job: the failure report reads which workflows failed from it."""
    data = message.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
    print(f"::error title={ANNOTATION_TITLE}::{data}", flush=True)


def _lacks_artifacts(client: Client, producer: str, head: str) -> bool:
    """Whether ``head`` has a producer pass but none that keeps every artifact its reader needs; True when unreadable."""
    try:
        runs = dispatched_runs(client, producer)
        previous = runs[0] if runs else None
        if previous is None or decide(previous, head)[0] != "done":
            return False
        return not PRODUCER_KEEPS[producer](client, head)
    except Exception as error:  # noqa: BLE001 - one workflow's failure must not stop the others
        print(f"{producer}: the artifacts of its pass could not be read ({error}); it runs again", flush=True)
        return True


def _withdraw(client: Client, workflow: str, run: dict[str, Any], tested: str, first: str) -> tuple[bool, str]:
    """Cancel a run that started on a commit ``first`` did not test. Returns (cancelled, message)."""
    ran_on = str(run.get("head_sha"))[:8]
    try:
        client.request("POST", f"actions/runs/{run['id']}/cancel")
    except Exception as error:  # noqa: BLE001 - one workflow's failure must not stop the others
        return False, (f"{workflow}: {run.get('html_url')} started on {ran_on}, which {first} did not test, "
                       f"and could not be cancelled: {error}")
    return True, (f"{workflow}: cancelled {run.get('html_url')}, because master moved from {tested[:8]} "
                  f"to {ran_on} before its dispatch; the next night tests the new head")


def run_all(client: Client, workflows: tuple[str, ...] = WORKFLOWS, *, dry_run: bool = False,
            sleep: Callable[[float], None] = time.sleep, now: datetime | None = None,
            passed_on: dict[str, str] | None = None) -> tuple[bool, list[str]]:
    """Bring every workflow up to date with master's head, then wait for all. Returns (passed, messages).

    ``passed_on`` receives the commit that each passed workflow tested.

    The head is read live once, not from the scheduled run's own commit,
    because a dispatch always runs on the branch's current head: deciding and
    dispatching on the same commit keeps every workflow of one night on it.
    """
    head = master_head(client)
    messages: list[str] = []
    pending: dict[str, dict[str, Any]] = {}
    finished: dict[str, str] = {}
    passed = True

    def finish(workflow: str, run: dict[str, Any]) -> None:
        # Annotated as soon as it is seen: the job may time out waiting for the others.
        nonlocal passed
        conclusion = run.get("conclusion")
        tested = str(run.get("head_sha"))
        note = "" if tested == head else f" (master moved from {head[:8]} during the dispatch)"
        finished[workflow] = f"{workflow}: {conclusion} at {tested[:8]} {run.get('html_url')}{note}"
        if conclusion != "success":
            passed = False
            annotate(finished[workflow])
        elif passed_on is not None:
            passed_on[workflow] = tested

    held: list[str] = []
    failed_to_start: set[str] = set()
    fresh: dict[str, int] = {}
    # A release gate runs each workflow in its own job, so the producer reads
    # whether its reader needs a run even when that reader runs elsewhere.
    for later, first in AFTER.items():
        if first in workflows and first in PRODUCER_DAYS and not dry_run:
            try:
                runs = dispatched_runs(client, later)
                needed = decide(runs[0] if runs else None, head)[0] != "done"
            except Exception as error:  # noqa: BLE001 - one workflow's failure must not stop the others
                print(f"{first}: the runs of {later} could not be read ({error}); "
                      f"a pass older than {PRODUCER_DAYS[first]} days runs again", flush=True)
                needed = True
            if needed:
                fresh[first] = 0 if _lacks_artifacts(client, first, head) else PRODUCER_DAYS[first]

    def launch(workflow: str, tested: str | None = None) -> None:
        nonlocal passed
        try:
            run, message = begin(client, workflow, tested or head, dry_run=dry_run, sleep=sleep, now=now,
                                 fresh_days=fresh.get(workflow))
        except Exception as error:  # noqa: BLE001 - one workflow's failure must not stop the others
            passed = False
            message, run = f"{workflow}: could not start: {error}", None
            failed_to_start.add(workflow)
            annotate(message)
        if run is None and workflow not in failed_to_start and not dry_run and passed_on is not None:
            passed_on[workflow] = tested or head
        if run is not None and tested is not None and run.get("head_sha") != tested:
            # The dispatch takes master's head when GitHub receives it, so it can move after the last read.
            cancelled, message = _withdraw(client, workflow, run, tested, AFTER[workflow])
            run = None
            if not cancelled:
                passed = False
                annotate(message)
        print(message, flush=True)
        if run is None:
            messages.append(message)
        else:
            pending[workflow] = run
            if run.get("status") == "completed":
                finish(workflow, run)

    def _needs_run(workflow: str, tested: str) -> bool:
        try:
            runs = dispatched_runs(client, workflow)
        except Exception:  # noqa: BLE001 - launch() then reports the read failure
            return True
        return decide(runs[0] if runs else None, tested)[0] != "done"

    def _keeps(producer: str, sha: str) -> bool:
        try:
            return PRODUCER_KEEPS[producer](client, sha)
        except Exception as error:  # noqa: BLE001 - the reader then reports what it could not find
            print(f"{producer}: the artifacts of its runs of {sha[:8]} could not be read ({error})", flush=True)
            return True

    def release_held() -> None:
        nonlocal passed
        for workflow in list(held):
            first = AFTER[workflow]
            if first in pending and first not in finished:
                continue
            held.remove(workflow)
            if first in failed_to_start or (first in finished and pending[first].get("conclusion") != "success"):
                passed = False
                message = f"{workflow}: not started, because {first} did not pass"
                annotate(message)
                print(message, flush=True)
                messages.append(message)
                continue
            # A dispatch runs on master's current head, which must be the commit the first run tested.
            tested = str(pending[first].get("head_sha")) if first in pending else head
            try:
                moved = master_head(client)
            except Exception as error:  # noqa: BLE001 - one workflow's failure must not stop the others
                passed = False
                message = f"{workflow}: not started, because master's head could not be read: {error}"
                annotate(message)
                print(message, flush=True)
                messages.append(message)
                continue
            if moved != tested:
                message = (f"{workflow}: not started, because master moved from {tested[:8]} to {moved[:8]} "
                           f"after {first} tested it; the next night tests the new head")
                print(message, flush=True)
                messages.append(message)
            elif (first in pending and first in PRODUCER_KEEPS and _needs_run(workflow, tested)
                  and not _keeps(first, tested)):
                passed = False
                message = (f"{workflow}: not started, because no passed {first} run of {tested[:8]} keeps every "
                           f"artifact {workflow} reads ({pending[first].get('html_url')} lacks one)")
                annotate(message)
                print(message, flush=True)
                messages.append(message)
            else:
                launch(workflow, tested)

    for workflow in workflows:
        if AFTER.get(workflow) in workflows and not dry_run:
            held.append(workflow)
        else:
            launch(workflow)
    release_held()
    blocked_until = 0.0
    limited = False
    quota_waited = 0.0
    while held or len(finished) < len(pending):
        # A spent quota is not polled again before it resets.
        wait = max(POLL_SECONDS, blocked_until - time.time())
        if limited:
            limited = False
            if quota_waited + wait > QUOTA_WAIT_SECONDS:
                passed = False
                reset = time.strftime("%H:%M UTC", time.gmtime(blocked_until))
                for workflow, run in pending.items():
                    if workflow not in finished:
                        finished[workflow] = (f"{workflow}: run {run.get('id')} not read to its end, because the "
                                              f"API quota resets at {reset}; the next night reads it "
                                              f"{run.get('html_url')}")
                        annotate(finished[workflow])
                for workflow in held:
                    message = (f"{workflow}: not started, because the API quota resets at {reset}, "
                               f"before {AFTER[workflow]} could be read to its end")
                    annotate(message)
                    messages.append(message)
                held.clear()
                break
            quota_waited += wait
        sleep(wait)
        waiting = {workflow: run for workflow, run in pending.items() if workflow not in finished}
        try:
            listed = poll_runs(client, list(waiting.values()))
        except github_api.RateLimited as error:
            print(f"the waiting runs were not listed ({error}); read again after the reset", flush=True)
            blocked_until = max(blocked_until, error.retry_at or time.time() + POLL_SECONDS)
            limited = True
            continue
        for workflow, run in waiting.items():
            try:
                pending[workflow] = listed.get(int(run["id"])) or client.request("GET", f"actions/runs/{run['id']}")
            except ApiError as error:
                if error.rate_limited:
                    print(f"{workflow}: run {run['id']} not read ({error}); read again after the reset", flush=True)
                    blocked_until = max(blocked_until, error.retry_at or time.time() + POLL_SECONDS)
                    limited = True
                    break
                pending[workflow] = dict(run, status="completed", conclusion=f"unknown ({error})")
            except Exception as error:  # noqa: BLE001 - one workflow's failure must not stop the others
                pending[workflow] = dict(run, status="completed", conclusion=f"unknown ({error})")
            if pending[workflow].get("status") == "completed":
                finish(workflow, pending[workflow])
        if not limited:
            # Starting a held workflow reads master's head: not before the reset.
            release_held()
    messages += [finished[workflow] for workflow in pending]
    return passed, messages


def run_workflow(client: Client, workflow: str, *, dry_run: bool = False,
                 sleep: Callable[[float], None] = time.sleep, now: datetime | None = None) -> tuple[bool, str]:
    """:func:`run_all` for one workflow (a release gate job). Returns (passed, message)."""
    passed, messages = run_all(client, (workflow,), dry_run=dry_run, sleep=sleep, now=now)
    return passed, messages[0]


def passed_commit(passed_on: dict[str, str]) -> str:
    """The commit on which every workflow in ``WORKFLOWS`` passed, or an empty text."""
    commits = {passed_on.get(workflow, "") for workflow in WORKFLOWS}
    return commits.pop() if len(commits) == 1 else ""


def start_weekly(client: Client, workflow: str, *, dry_run: bool = False,
                 sleep: Callable[[float], None] = time.sleep) -> str:
    """Start the weekly master run of an advisory scan, unless one is in progress."""
    runs = dispatched_runs(client, workflow)
    if runs and runs[0].get("status") != "completed":
        return f"{workflow}: skipped (a run is in progress: {runs[0].get('html_url')})"
    if dry_run:
        return f"{workflow}: would start (weekly advisory scan)"
    run = start(client, workflow, {r["id"] for r in runs}, {"ref": BRANCH}, sleep=sleep)
    return f"{workflow}: started {run.get('html_url')} (weekly advisory scan)"


def weekly_scans(client: Client, today: date, *, any_day: bool = False, dry_run: bool = False,
                 sleep: Callable[[float], None] = time.sleep) -> list[str]:
    """On ``WEEKLY_DAY``, or on any day when ``any_day``, start every scan in ``WEEKLY``."""
    if not any_day and today.weekday() != WEEKLY_DAY:
        return [f"weekly advisory scans: skipped (they start on {calendar.day_name[WEEKLY_DAY]})"]
    return [start_weekly(client, workflow, dry_run=dry_run, sleep=sleep) for workflow in WEEKLY]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    which = parser.add_mutually_exclusive_group(required=True)
    which.add_argument("--all", action="store_true", help="start and wait for every full workflow")
    which.add_argument("--weekly", action="store_true", help="start the advisory scans on master on Monday")
    parser.add_argument("--any-day", action="store_true", help="with --weekly: start them whatever the day")
    parser.add_argument("--dry-run", action="store_true", help="print the decision, start nothing")
    args = parser.parse_args(argv)
    client = GitHubClient(
        os.environ["GITHUB_TOKEN"], os.environ["GITHUB_REPOSITORY"],
        os.environ.get("GITHUB_API_URL", "https://api.github.com"),
    )
    try:
        if args.weekly:
            today = datetime.now(ZoneInfo(WEEKLY_ZONE)).date()
            passed, messages = True, weekly_scans(client, today, any_day=args.any_day, dry_run=args.dry_run)
        else:
            passed_on: dict[str, str] = {}
            passed, messages = run_all(client, dry_run=args.dry_run, passed_on=passed_on)
            if output := os.environ.get("GITHUB_OUTPUT"):
                with open(output, "a", encoding="utf-8") as fh:
                    fh.write(f"passed={passed_commit(passed_on)}\n")
    finally:
        github_api.emit_usage(client.usage, "master_ci")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    for message in messages:
        print(message)
        if summary:
            with open(summary, "a", encoding="utf-8") as fh:
                fh.write(f"- {message}\n")
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
