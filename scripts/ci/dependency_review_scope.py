"""Decide whether Dependency Review needs its scan, and why a scan did not complete.

``scope`` compares the pull request merge with its first parent (master) in
git, with no API request. The scan runs when a dependency manifest or the
Dockerfile changed, or when a workflow or local action changed a ``uses:``
reference. A workflow edit that keeps every reference changes no dependency
that the dependency graph tracks, so it needs no scan. Any doubt runs it.

``quota`` reads ``GET /rate_limit`` (free for the primary limit) and says
whether the job token has quota left for the scan.

``incomplete`` names why the scan did not complete: ``quota`` when the token's
quota is spent, so a later re-run can complete it, else ``other``.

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
USES = re.compile(r"""^\s*(?:-\s+)?uses:\s*(['"]?)([^'"\s#]+)\1""", re.MULTILINE)

Git = Callable[..., str | None]


def _git(*args: str) -> str | None:
    try:
        result = subprocess.run(  # nosec B603,B607 - fixed git argv
            ["git", *args], capture_output=True, check=False, text=True)
    except OSError:
        return None
    return None if result.returncode else result.stdout


def uses(text: str | None) -> list[str]:
    return sorted(match.group(2) for match in USES.finditer(text or ""))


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
        if uses(before(path)) != uses(after(path)):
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


def quota_state(read: Callable[[], dict[str, Any]]) -> tuple[bool, str]:
    """(enough, text). An unreadable quota lets the scan try: the scan itself reports a failure."""
    try:
        core = read()
    except (OSError, ValueError, KeyError, TypeError) as error:
        return True, f"the quota could not be read ({type(error).__name__}); the scan tries"
    reset = time.strftime("%H:%M UTC", time.gmtime(core["reset"]))
    text = f"{core['remaining']} of {core['limit']} core requests left; the quota resets at {reset}"
    return core["remaining"] >= RESERVE, text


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
    enough, text = quota_state(lambda: rate_limit(token, api_url))
    if args.command == "quota":
        _write({"enough": "true" if enough else "false"}, f"API quota for the scan: {text}.")
        print(text)
        return 0
    reason = "other" if enough else "quota"
    _write({"reason": reason}, "Dependency review did not complete: "
           + ("the API quota is spent; the review-aware CI resume sweep re-runs it after the reset"
              if reason == "quota" else "see the scan step log") + f" ({text}).")
    print(reason)
    return 0


if __name__ == "__main__":
    sys.exit(main())
