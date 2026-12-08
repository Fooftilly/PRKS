"""Decide whether Dependency Review needs its scan, and why a scan did not complete.

``scope`` compares the pull request merge with its first parent (master) in
git, with no API request. The scan runs when a dependency manifest or the
Dockerfile changed, or when a workflow or local action changed an action or
reusable workflow reference (job and step ``uses``, an action's ``runs``
steps and image). An edit that keeps every reference changes no dependency
that the dependency graph tracks, so it needs no scan. Any doubt runs it: no
YAML parser, a file that does not parse, or a shape it does not know.

``quota`` reads ``GET /rate_limit`` (free for the primary limit) and says
whether the job token has quota left for the scan.

``incomplete`` names why the scan did not complete. ``quota`` means a later
re-run can complete it: the quota check stopped the scan, the quota is spent
now, or the scan failed on its first attempt with quota left (a secondary rate
limit leaves no trace in the core quota). Any other failure is ``other``.

Each writes its answer to ``GITHUB_OUTPUT`` and the job summary.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from collections.abc import Callable, Iterable
from typing import Any

# The fewest core requests the scan may start with. It sends a few.
RESERVE = 20
WORKFLOW_FILES = re.compile(r"^\.github/(workflows/[^/]+\.ya?ml|actions/.+/action\.ya?ml)$")
MANIFESTS = re.compile(
    r"(^|/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|requirements[^/]*\.txt|pyproject\.toml"
    r"|poetry\.lock)$|^Dockerfile$"
)

Git = Callable[..., str | None]


def _git(*args: str) -> str | None:
    try:
        result = subprocess.run(  # nosec B603,B607 - fixed git argv
            ["git", *args], capture_output=True, check=False, text=True)
    except OSError:
        return None
    return None if result.returncode else result.stdout


class Unreadable(ValueError):
    pass


def _steps(steps: Any) -> list[str]:
    if steps is None:
        return []
    if not isinstance(steps, list) or not all(isinstance(step, dict) for step in steps):
        raise Unreadable("a steps list has an unexpected shape")
    return [str(step["uses"]) for step in steps if "uses" in step]


def uses(text: str | None) -> list[str]:
    """The action and reusable workflow references of a workflow or an action, sorted.

    Raises Unreadable when that cannot be proved: no parser, no parse, or a shape it does not know.
    """
    if text is None:
        return []
    try:
        import yaml
    except ImportError as error:
        raise Unreadable("no YAML parser") from error
    try:
        tree = yaml.safe_load(text)
    except yaml.YAMLError as error:
        raise Unreadable("the YAML does not parse") from error
    if tree is None:
        return []
    if not isinstance(tree, dict):
        raise Unreadable("the file is not a mapping")
    found: list[str] = []
    jobs = tree.get("jobs")
    if jobs is not None:
        if not isinstance(jobs, dict) or not all(isinstance(job, dict) for job in jobs.values()):
            raise Unreadable("the jobs have an unexpected shape")
        for job in jobs.values():
            if "uses" in job:
                found.append(str(job["uses"]))
            found += _steps(job.get("steps"))
    runs = tree.get("runs")
    if runs is not None:
        if not isinstance(runs, dict):
            raise Unreadable("runs has an unexpected shape")
        found += _steps(runs.get("steps"))
        if "image" in runs:
            found.append(str(runs["image"]))
    return sorted(found)


def needs_scan(changed: Iterable[str], before: Callable[[str], str | None],
               after: Callable[[str], str | None]) -> tuple[bool, str]:
    """(scan, reason). ``before``/``after`` read a file at the base and merge; None when absent."""
    workflows = []
    for path in changed:
        if MANIFESTS.search(path):
            return True, f"{path} changed"
        if WORKFLOW_FILES.match(path):
            workflows.append(path)
    for path in workflows:
        try:
            changed_uses = uses(before(path)) != uses(after(path))
        except Unreadable as error:
            return True, f"{path}: {error}, so the scan runs"
        if changed_uses:
            return True, f"{path} changed a uses: reference"
    if workflows:
        return False, "workflow changes keep every uses: reference"
    return False, "no dependency manifest changed"


def scope(git: Git = _git) -> tuple[bool, str]:
    head = (git("rev-parse", "HEAD") or "").strip()
    parents = (git("rev-list", "--parents", "-n", "1", "HEAD") or "").split()
    if len(parents) != 3 or parents[0] != head:
        return True, "the checkout is not a merge with its base, so the scan runs"
    base = parents[1]
    listed = git("diff", "--name-only", "-z", "--no-renames", base, head, "--")
    if listed is None:
        return True, "git could not list the changes, so the scan runs"

    def reader(sha: str) -> Callable[[str], str | None]:
        return lambda path: git("show", f"{sha}:{path}")

    return needs_scan([p for p in listed.split("\0") if p], reader(base), reader(head))


def rate_limit(token: str, api_url: str, opener: Callable[..., Any] = urllib.request.urlopen) -> dict[str, Any]:
    if not api_url.startswith("https://"):
        raise ValueError("the API URL must use https")
    request = urllib.request.Request(f"{api_url.rstrip('/')}/rate_limit", headers={
        "Accept": "application/vnd.github+json", "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "prks-dependency-review"})
    with opener(request, timeout=20) as response:  # nosec B310 - https checked above
        core = json.loads(response.read())["resources"]["core"]
    if not all(isinstance(core.get(key), int) for key in ("remaining", "limit", "reset")):
        raise ValueError("the rate limit answer is malformed")
    return core


def _read(read: Callable[[], dict[str, Any]]) -> tuple[dict[str, Any] | None, str]:
    try:
        core = read()
    except (OSError, ValueError, KeyError, TypeError) as error:
        return None, f"the quota could not be read ({type(error).__name__})"
    reset = time.strftime("%H:%M UTC", time.gmtime(core["reset"]))
    return core, f"{core['remaining']} of {core['limit']} core requests left; the quota resets at {reset}"


def quota_state(read: Callable[[], dict[str, Any]]) -> tuple[bool, str]:
    """(enough, text). An unreadable quota lets the scan try: the scan itself reports a failure."""
    core, text = _read(read)
    if core is None:
        return True, text + "; the scan tries"
    return core["remaining"] >= RESERVE, text


def incomplete(stopped: bool, attempt: int, read: Callable[[], dict[str, Any]]) -> tuple[str, str]:
    """(reason, text) for a scan that did not complete.

    ``stopped`` is the quota check's own answer: a quota read later may have
    renewed. A failed scan is read against the quota now; the first attempt
    is retried even with quota left, because a secondary rate limit does not
    show in the core quota and the step outcome carries no error text.
    """
    if stopped:
        return "quota", "the quota check stopped the scan"
    core, text = _read(read)
    if core is not None and core["remaining"] < RESERVE:
        return "quota", "the scan failed and the quota is spent (" + text + ")"
    if attempt <= 1:
        return "quota", "the scan failed with quota left, possibly a secondary rate limit; one re-run follows (" + text + ")"
    return "other", "the scan failed again with quota left (" + text + ")"


def _write(outputs: dict[str, str], summary: str) -> None:
    for env, text in (("GITHUB_OUTPUT", "".join(f"{k}={v}\n" for k, v in outputs.items())),
                      ("GITHUB_STEP_SUMMARY", summary + "\n")):
        path = os.environ.get(env)
        if path:
            with open(path, "a", encoding="utf-8") as handle:
                handle.write(text)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("scope", "quota", "incomplete"))
    args = parser.parse_args(argv)
    if args.command == "scope":
        scan, reason = scope()
        _write({"scan": "true" if scan else "false"},
               f"Dependency review: {'scan' if scan else 'no scan needed'} ({reason}).")
        print(reason)
        return 0
    token = os.environ.get("GITHUB_TOKEN", "")
    api_url = os.environ.get("GITHUB_API_URL") or "https://api.github.com"

    def read() -> dict[str, Any]:
        return rate_limit(token, api_url)

    if args.command == "quota":
        enough, text = quota_state(read)
        _write({"enough": "true" if enough else "false"}, f"API quota for the scan: {text}.")
        print(text)
        return 0
    stopped = os.environ.get("QUOTA_ENOUGH") == "false"
    try:
        attempt = int(os.environ.get("GITHUB_RUN_ATTEMPT", "1"))
    except ValueError:
        attempt = 1
    reason, text = incomplete(stopped, attempt, read)
    _write({"reason": reason}, "Dependency review did not complete: " + text
           + ("; the review-aware CI resume sweep re-runs it after the quota allows." if reason == "quota"
              else "; read the scan step log."))
    print(reason, text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
