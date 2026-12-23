"""Set the ``Integration freshness`` commit status of open pull requests.

A pull request's checks ran on GitHub's merge of its head into master, and
that merge's first parent is the master they tested. The run of a pull
request event reads it from the merge (``GITHUB_SHA``); each status records
it, so later runs reuse it. Without that evidence the older
``pull_request.base.sha`` stands in. When master has moved since, this module
compares master's newer changes with the pull request's own changes. The
status fails, naming the path and the rule, when

- either side changes a shared path (dependencies, schema, API contract,
  deployment, test harness, required gate workflows) and the other side
  changes a file it affects;
- both sides change files in the same module; or
- a file on one side imports a file that the other side changed.

Otherwise it passes and says that the newer master changes are unrelated.
Markdown that no code reads never counts. Every doubt fails the status.

Only trusted code runs: the workflow checks out master, and pull request
files are read as text, never executed. Git fetches the pull request head by
SHA and lists and reads its files; the API is the fallback when git cannot.
One GraphQL query lists the open pull requests with their last verdict.

Usage::

    python scripts/ci/integration_freshness.py --pr 123 [--dry-run]
    python scripts/ci/integration_freshness.py --all [--dry-run]
"""

from __future__ import annotations

import argparse
import ast
import base64
import json
import os
import posixpath
import re
import subprocess
import sys
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci.docs_only import is_approved_markdown, is_audited_config  # noqa: E402
from scripts.ci import github_api  # noqa: E402
from scripts.ci.scheduled_report import ApiError, Client, GitHubClient  # noqa: E402
from tests.e2e.policy import AFFECTED_RULES  # noqa: E402

CONTEXT = "Integration freshness"
BRANCH = "master"
_PYTHON = (".py",)
_FRONTEND = ("frontend/", "frontend-app/")
# Workflows and local actions whose checks a merge requires. A change to one
# changes the evidence that every other pull request's checks gave.
GATE_WORKFLOWS = tuple(f".github/workflows/{name}" for name in (
    "actionlint.yml", "codeql.yml", "deployment-validation.yml", "e2e-gate.yml", "static-analysis.yml",
    "test-gate.yml")) + (".github/actions/",)
# The runners, selectors and fixtures that the required gates execute.
TEST_HARNESS = ("run_tests.py", "tests/conftest.py", "scripts/test-postgres", "scripts/ci/pull_postgres.sh",
                "scripts/ci/docs_only.py", "scripts/ci/install_pinned_python.py") + tuple(f"tests/e2e/{name}.py" for name in (
                    "run", "policy", "harness", "sharding", "fixtures", "inventory", "postgres_identity",
                    "library_store", "pdf_readiness", "install_browser"))

# These choose the languages that the required CodeQL checks analyse, from every
# changed path. codeql.yml runs them from the base commit.
CODEQL_SCOPE = ("scripts/ci/codeql_scope.py", "scripts/ci/deploy_scope.py", "scripts/ci/docs_only.py")


def _policy_paths(name: str) -> tuple[str, ...]:
    """The paths of an E2E selection rule, a trailing ``/**`` as a folder prefix."""
    paths = next(tuple(rule["paths"]) for rule in AFFECTED_RULES if rule["name"] == name)
    converted = tuple(path[:-2] if path.endswith("/**") else path for path in paths)
    if any(char in path for path in converted for char in "*?["):
        raise ValueError(f"unsupported pattern in E2E rule {name}")
    return converted


# The script loaders and shell that every frontend page runs; the E2E gate
# runs its full suite for them.
FRONTEND_CORE = _policy_paths("shared-frontend-core")
# The Compose acceptance runs this document's forwarding block in the PRKS image.
FORWARDING_DOC = "docs/security-events.md"
# The proxy check runs this document's Compose override and Caddyfile in front of the PRKS image.
PROXY_DOC = "docs/https.md"
# Files that the Compose checks and the configuration reference test read together:
# a change to one can change what another one's check means.
COMPOSE_CHECKED_TOGETHER = (FORWARDING_DOC, PROXY_DOC, "docker-compose.yml", "Dockerfile", "docs/releases.md",
                            "scripts/ci/test_postgres_compose.sh", "tests/test_postgres_compose_file.py",
                            "scripts/ci/test_proxy_compose.sh", "scripts/ci/proxy_check.py",
                            "tests/test_proxy_check.py", "scripts/ci/compose_secrets.sh",
                            ".env.example", "backend/runtime/config_reference.py", "tests/test_config_reference.py",
                            "backend/runtime/security_log_follow.py")
# Shared paths, each with the files on the other side that it can affect.
SHARED: tuple[tuple[tuple[str, ...], Callable[[str], bool]], ...] = (
    (("requirements.txt", "requirements-lock.txt"),
     lambda path: path.endswith(_PYTHON)),
    (("requirements-dev.txt",),
     lambda path: path.startswith("tests/") and path.endswith(_PYTHON)),
    (("frontend-app/package.json", "frontend-app/package-lock.json", "frontend-app/vite.config.ts",
      "frontend-app/tsconfig.json"),
     lambda path: path.startswith(_FRONTEND)),
    (("backend/db/schema/", "backend/api_contract/"),
     lambda path: path.startswith(("backend/", "tests/", "frontend-app/src/", "frontend/js/", "prks_app.py"))),
    (("Dockerfile", ".dockerignore", "docker-compose.yml", "docker-entrypoint.sh",
      "docker/", "prks_app.py", FORWARDING_DOC, PROXY_DOC, "scripts/ci/test_postgres_compose.sh",
      "scripts/ci/test_proxy_compose.sh", "scripts/ci/proxy_check.py"),
     lambda path: is_code(path)),
    (COMPOSE_CHECKED_TOGETHER, lambda path: path in COMPOSE_CHECKED_TOGETHER),
    (TEST_HARNESS, lambda path: is_code(path)),
    (FRONTEND_CORE, lambda path: path.startswith(_FRONTEND)),
    (GATE_WORKFLOWS + CODEQL_SCOPE, lambda path: True),
)
PRODUCT_DIRS = ("backend/", "frontend/", "frontend-app/", "tools/")
# Folders whose subfolders are separate modules one level deeper.
DEEP_DIRS = ("frontend-app/src/features/", "backend/domain/")
CODE_SUFFIXES = (".py", ".ts", ".js", ".mjs", ".vue")
MAX_PR_FILES = 3000
# Writes per head when the record job keeps writing newer tested masters.
EVIDENCE_ROUNDS = 3
MAX_FETCHED = 200
_SHA = re.compile(r"[0-9a-f]{40}\Z")
# " [tested base..master tip/classifier revision]", each abbreviated to 7.
_STAMP = re.compile(r" \[([0-9a-f]{7})\.\.([0-9a-f]{7})/([0-9a-f]{7})\]\Z")
# Pull request events whose runs also start the required gates.
_TESTED_ACTIONS = ("opened", "reopened", "synchronize")
_JS_IMPORT = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}/[^'"]+)['"]""")
_JS_SUFFIXES = ("", ".ts", ".js", ".mjs", ".vue", "/index.ts", "/index.js")


class Unreadable(Exception):
    """A changed file that exists but cannot be read or parsed."""


def counts(path: str) -> bool:
    """A path whose change can alter some check's outcome."""
    return not (is_approved_markdown(path) or is_audited_config(path))


def _matches(path: str, patterns: tuple[str, ...]) -> bool:
    return any(path == pattern or (pattern.endswith("/") and path.startswith(pattern)) for pattern in patterns)


def shared_hit(side: set[str], other: set[str]) -> str | None:
    """A shared path on ``side`` that can affect a file on ``other``."""
    for patterns, affects in SHARED:
        hits = sorted(path for path in side if _matches(path, patterns))
        if hits and any(affects(path) for path in other):
            return hits[0]
    return None


def is_code(path: str) -> bool:
    return path.endswith(CODE_SUFFIXES)


def module(path: str) -> str:
    """The folder that counts as one product module, else the file itself.

    Product code groups by three folder levels, four in ``DEEP_DIRS``. Tests,
    scripts, workflows and documents relate only through the same file or an
    import.
    """
    parts = posixpath.dirname(path).split("/")
    if not path.startswith(PRODUCT_DIRS) or len(parts) < 2:
        return path
    return "/".join(parts[:4 if path.startswith(DEEP_DIRS) else 3])


def imports(path: str, text: str, exists: Callable[[str], bool]) -> set[str]:
    """Repository files that ``text`` (the file at ``path``) imports directly."""
    if path.endswith(".py"):
        return _python_imports(path, text, exists)
    if path.endswith(CODE_SUFFIXES):
        return _js_imports(path, text, exists)
    return set()


def _python_modules(path: str, text: str) -> Iterator[str]:
    try:
        tree = ast.parse(text, filename=path)
    except (SyntaxError, ValueError) as error:
        raise Unreadable(path) from error
    package = posixpath.dirname(path)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            yield from (alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            base = node.module or ""
            if node.level:
                parts = package.split("/") if package else []
                if node.level - 1 > len(parts):
                    continue
                anchor = ".".join(parts[:len(parts) - (node.level - 1)])
                base = ".".join(part for part in (anchor, base) if part)
            yield base
            yield from (f"{base}.{alias.name}" for alias in node.names if alias.name != "*")


def _python_imports(path: str, text: str, exists: Callable[[str], bool]) -> set[str]:
    found: set[str] = set()
    for dotted in _python_modules(path, text):
        if not dotted:
            continue
        parts = dotted.split(".")
        # Importing a submodule also runs every parent package's initializer.
        candidates = ["/".join(parts[:end]) + "/__init__.py" for end in range(1, len(parts) + 1)]
        found.update(candidate for candidate in (*candidates, "/".join(parts) + ".py") if exists(candidate))
    return found


def _js_imports(path: str, text: str, exists: Callable[[str], bool]) -> set[str]:
    found: set[str] = set()
    folder = posixpath.dirname(path)
    for spec in _JS_IMPORT.findall(text):
        target = posixpath.normpath(posixpath.join(folder, spec))
        # Every match, not the bundler's first: a path that master removed
        # meanwhile must not hide the file the import resolves to now.
        found.update(target + suffix for suffix in _JS_SUFFIXES if exists(target + suffix))
    return found


@dataclass(frozen=True)
class Verdict:
    state: str  # success, failure or error
    description: str


def _first(paths: Iterable[str]) -> str:
    return sorted(paths)[0]


def judge(intervening: Iterable[str], pr_paths: Iterable[str],
          read_pr: Callable[[str], str | None], read_master: Callable[[str], str | None],
          exists: Callable[[str], bool]) -> Verdict:
    """Compare master's newer changes with the pull request's own changes.

    A reader returns ``None`` only for a file that its side removed, and
    raises :class:`Unreadable` for any other file it cannot read.
    """
    try:
        return _judge(intervening, pr_paths, read_pr, read_master, exists)
    except Unreadable as error:
        return Verdict("error", f"Cannot read {error}; update branch or rerun")


def _judge(intervening: Iterable[str], pr_paths: Iterable[str],
           read_pr: Callable[[str], str | None], read_master: Callable[[str], str | None],
           exists: Callable[[str], bool]) -> Verdict:
    theirs = {path for path in intervening if counts(path)}
    ours = {path for path in pr_paths if counts(path)}
    if not theirs:
        return Verdict("success", "Master changed nothing that a check reads since this was tested")
    if not ours:
        return Verdict("success", "This pull request changes nothing that a check reads")
    for side, other in ((theirs, ours), (ours, theirs)):
        hit = shared_hit(side, other)
        if hit:
            owner = "master" if side is theirs else "this pull request"
            return Verdict("failure", f"Update branch: {owner} changed shared {hit}")
    shared = {module(path) for path in theirs} & {module(path) for path in ours}
    if shared:
        return Verdict("failure", f"Update branch: master also changed module {_first(shared)}")
    our_code = sorted(path for path in ours if is_code(path))
    their_code = sorted(path for path in theirs if is_code(path))
    if len(our_code) > MAX_FETCHED or len(their_code) > MAX_FETCHED:
        return Verdict("failure", "Update branch: too many changed code files to compare imports")
    for path in our_code:
        text = read_pr(path)
        if text is None:
            continue
        hit = imports(path, text, exists) & theirs
        if hit:
            return Verdict("failure", f"Update branch: {path} imports {_first(hit)}, changed on master")
    for path in their_code:
        text = read_master(path)
        if text is None:
            continue
        hit = imports(path, text, exists) & ours
        if hit:
            return Verdict("failure", f"Update branch: master's {path} imports {_first(hit)}")
    return Verdict("success", f"Master changed {len(theirs)} unrelated file(s) since this was tested")


class Repo:
    """The master checkout this workflow runs from."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def _git(self, *args: str) -> bytes | None:
        try:
            result = subprocess.run(  # nosec B603,B607 - fixed git argv, validated SHAs
                ["git", *args], cwd=self.root, capture_output=True, check=False)
        except OSError:
            return None
        return None if result.returncode else result.stdout

    def refresh(self, tip: str) -> None:
        """Fetch master when ``tip`` is newer than the checkout."""
        if self._git("cat-file", "-e", f"{tip}^{{commit}}") is None:
            self._git("fetch", "--no-tags", "--quiet", "origin", BRANCH)

    def changed(self, base: str, head: str) -> list[str] | None:
        if not (_SHA.fullmatch(base) and _SHA.fullmatch(head)):
            return None
        out = self._git("diff", "--no-renames", "--name-only", "-z", base, head, "--")
        if out is None:
            return None
        return [os.fsdecode(part) for part in out.split(b"\0") if part]

    def touched(self, base: str, head: str) -> list[str] | None:
        """Paths that ``base..head`` or any first-parent master step in it changed.

        A later step can revert an earlier one, so the net diff can grow as the
        base advances. This set never does: a pass from an older base holds
        from every newer one.
        """
        if not (_SHA.fullmatch(base) and _SHA.fullmatch(head)):
            return None
        chain = self._git("rev-list", "--first-parent", "--parents", f"{base}..{head}")
        if chain is None:
            return None
        lines = chain.decode("ascii", "replace").strip().splitlines()
        if not lines or lines[-1].split()[1:2] != [base]:
            return None
        out = self._git("log", "--first-parent", "--diff-merges=first-parent", "--no-renames",
                        "--name-only", "-z", "--format=", f"{base}..{head}", "--")
        if out is None:
            return None
        return sorted({os.fsdecode(part) for part in out.split(b"\0") if part})

    def read(self, sha: str, path: str) -> str:
        out = self._git("show", f"{sha}:{path}")
        if out is None:
            raise Unreadable(f"{path} at {sha[:12]}")
        return out.decode("utf-8", "replace")

    def name_status(self, base: str, head: str) -> list[dict[str, Any]] | None:
        """Changes from ``base`` to ``head`` with renames, shaped like the API's file list."""
        if not (_SHA.fullmatch(base) and _SHA.fullmatch(head)):
            return None
        out = self._git("diff", "--name-status", "-M", "-z", base, head, "--")
        return None if out is None else _parse_name_status(out)

    def files(self, sha: str) -> set[str] | None:
        out = self._git("ls-tree", "-r", "--name-only", "-z", sha)
        return {os.fsdecode(part) for part in out.split(b"\0") if part} if out is not None else None

    def revision(self) -> str:
        """The checked-out commit, whose classifier this run executes."""
        out = self._git("rev-parse", "HEAD")
        sha = out.decode("ascii", "replace").strip() if out is not None else ""
        return sha if _SHA.fullmatch(sha) else ""

    def parents(self, sha: str) -> list[str] | None:
        if not _SHA.fullmatch(sha):
            return None
        if self._git("cat-file", "-e", f"{sha}^{{commit}}") is None:
            self._git("fetch", "--no-tags", "--quiet", "origin", sha)
        out = self._git("cat-file", "-p", sha)
        if out is None:
            return None
        return [line.split()[1].decode("ascii", "replace")
                for line in out.splitlines() if line.startswith(b"parent ")]

    def pr_changes(self, tip: str, head: str) -> list[dict[str, Any]] | None:
        """The pull request's changed files from git, shaped like the API's file list.

        GitHub serves every pull request head from this repository, a fork's
        included, so the head is fetched by SHA. None: git cannot answer, so
        the caller reads the API.
        """
        if not (_SHA.fullmatch(tip) and _SHA.fullmatch(head)):
            return None
        if self._git("cat-file", "-e", f"{head}^{{commit}}") is None:
            self._git("fetch", "--no-tags", "--quiet", "origin", head)
        base = self.merge_base(tip, head)
        return self.name_status(base, head) if base else None

    def merge_base(self, tip: str, head: str) -> str:
        out = self._git("merge-base", tip, head)
        base = out.decode("ascii", "replace").strip() if out is not None else ""
        return base if _SHA.fullmatch(base) else ""

    def master_commit(self, prefix: str, tip: str, *, descendant: bool = False) -> str | None:
        """The commit that ``prefix`` abbreviates, if exactly one does: an ancestor of ``tip``, or with
        ``descendant`` one that ``tip`` is an ancestor of."""
        out = self._git("rev-parse", "--verify", "--quiet", f"{prefix}^{{commit}}")
        sha = out.decode("ascii", "replace").strip() if out is not None else ""
        older, newer = (tip, sha) if descendant else (sha, tip)
        if not _SHA.fullmatch(sha) or self._git("merge-base", "--is-ancestor", older, newer) is None:
            return None
        return sha


def _parse_name_status(out: bytes) -> list[dict[str, Any]] | None:
    parts = [os.fsdecode(part) for part in out.split(b"\0") if part]
    changes: list[dict[str, Any]] = []
    index = 0
    while index < len(parts):
        code = parts[index]
        if code.startswith(("R", "C")) and index + 2 < len(parts):
            old, new = parts[index + 1], parts[index + 2]
            entry: dict[str, Any] = {"filename": new, "status": "renamed" if code[0] == "R" else "copied"}
            if code[0] == "R":
                entry["previous_filename"] = old
            changes.append(entry)
            index += 3
        elif code[:1] in "AMDT" and index + 1 < len(parts):
            status = {"A": "added", "D": "removed"}.get(code[0], "modified")
            changes.append({"filename": parts[index + 1], "status": status})
            index += 2
        else:
            return None
    return changes


def pr_files(client: Client, number: int) -> list[dict[str, Any]] | None:
    found: list[dict[str, Any]] = []
    for page in range(1, MAX_PR_FILES // 100 + 1):
        batch = client.request("GET", f"pulls/{number}/files?per_page=100&page={page}") or []
        found += batch
        if len(batch) < 100:
            return found
    return None


def pr_text(client: Client, path: str, sha: str) -> str:
    try:
        body = client.request("GET", f"contents/{path}?ref={sha}") or {}
    except github_api.RateLimited:
        raise
    except ApiError as error:
        raise Unreadable(f"{path} ({error.status})") from error
    if body.get("encoding") != "base64":
        raise Unreadable(f"{path} (no inline content)")
    return base64.b64decode(body.get("content", "")).decode("utf-8", "replace")


def tested_base(repo: Repo, pr: dict[str, Any], merge: str | None, last: dict[str, Any] | None, tip: str) -> str:
    """The master commit the pull request's head was tested on.

    Evidence first: the merge this run's event tested, then the base the last
    status recorded for this head. ``pull_request.base.sha`` is never newer
    than the tested master, so it is the conservative fallback.
    """
    head = str((pr.get("head") or {}).get("sha") or "")
    event = ""
    if merge:
        parents = repo.parents(merge)
        if parents and len(parents) == 2 and parents[1] == head and _SHA.fullmatch(parents[0]):
            event = parents[0]
    recorded = _STAMP.search(str((last or {}).get("description") or ""))
    found = repo.master_commit(recorded.group(1), tip) if recorded else None
    if found and (not event or repo.master_commit(found, event, descendant=True)):
        return found
    return event or str((pr.get("base") or {}).get("sha") or "")


def newer_evidence(client: Client, repo: Repo, head: str, base: str, tip: str,
                   history: list[dict[str, Any]] | None = None) -> dict[str, Any] | None:
    """A status of this context on ``head`` whose stamp names a tested master newer than ``base``.

    Statuses are kept in order, never replaced, so a stamp that a later write
    covered is still here. ``history`` is that list when already read.
    """
    best, newest = None, base
    for status in status_history(client, head) if history is None else history:
        recorded = _STAMP.search(str(status.get("description") or "")) if status.get("context") == CONTEXT else None
        found = repo.master_commit(recorded.group(1), tip) if recorded else None
        if found and found != newest and repo.master_commit(found, newest, descendant=True):
            best, newest = status, found
    return best


def evaluate(client: Client, repo: Repo, pr: dict[str, Any], base: str, tip: str) -> Verdict:
    head = str((pr.get("head") or {}).get("sha") or "")
    if not (_SHA.fullmatch(base) and _SHA.fullmatch(head)):
        return Verdict("error", "Pull request base or head unreadable")
    if base == tip:
        return Verdict("success", "Tested on the current master")
    intervening = repo.touched(base, tip)
    if intervening is None:
        return Verdict("error", f"Cannot diff master {base[:12]}..{tip[:12]} along its first parents; update branch")
    listed = repo.pr_changes(tip, head)
    local = listed is not None
    if listed is None:
        listed = pr_files(client, int(pr["number"]))
    if listed is None:
        return Verdict("failure", "Update branch: too many changed files to compare")
    if local and len(listed) > MAX_PR_FILES:
        return Verdict("failure", "Update branch: too many changed files to compare")
    ours: set[str] = set()
    kept: set[str] = set()
    for entry in listed:
        name = str(entry.get("filename"))
        ours.add(name)
        if entry.get("status") != "removed":
            kept.add(name)
        if entry.get("previous_filename"):
            ours.add(str(entry["previous_filename"]))
    tree = repo.files(tip)
    if tree is None:
        return Verdict("error", "Cannot list master's files")
    # A path that one side removed still names a dependency of the other side.
    present = tree | ours | set(intervening)
    return judge(intervening, ours,
                 lambda path: (repo.read(head, path) if local else pr_text(client, path, head))
                 if path in kept else None,
                 lambda path: repo.read(tip, path) if path in tree else None,
                 present.__contains__)


def _stamp(base: str, tip: str, revision: str) -> str:
    """What a verdict compared and which classifier judged, so a later run can reuse it."""
    return f" [{base[:7]}..{tip[:7]}/{revision[:7]}]"


STATUS_PAGE = 100


def status_history(client: Client, head: str) -> list[dict[str, Any]]:
    """Every status on ``head``, newest first."""
    history: list[dict[str, Any]] = []
    page = 1
    while True:
        batch = client.request("GET", f"commits/{head}/statuses?per_page={STATUS_PAGE}&page={page}") or []
        history.extend(batch)
        if len(batch) < STATUS_PAGE:
            return history
        page += 1


def latest(history: list[dict[str, Any]]) -> dict[str, Any] | None:
    """The newest status of this context in ``history``."""
    return next((status for status in history if status.get("context") == CONTEXT), None)


def last_status(client: Client, head: str) -> dict[str, Any] | None:
    """The newest status of this context on ``head``."""
    return latest(status_history(client, head))


def unchanged(last: dict[str, Any] | None, stamp: str) -> bool:
    """The head already has a success or failure for the same commits and classifier."""
    return (last is not None and last.get("state") in ("success", "failure")
            and _STAMP.search(stamp) is not None
            and str(last.get("description") or "").endswith(stamp))


def publish(client: Client, pr: dict[str, Any], verdict: Verdict, stamp: str, run_url: str, dry_run: bool) -> None:
    head = pr["head"]["sha"]
    print(f"#{pr['number']} {head[:12]}: {verdict.state}: {verdict.description}")
    if dry_run:
        return
    body = {"state": verdict.state, "context": CONTEXT,
            "description": verdict.description[:140 - len(stamp)] + stamp}
    if run_url:
        body["target_url"] = run_url
    client.request("POST", f"statuses/{head}", body)


# Sweeps over the heads skipped as unchanged while master moves under them.
SWEEPS = 3


def master_tip(client: Client) -> str:
    sha = (client.request("GET", f"branches/{BRANCH}") or {}).get("commit", {}).get("sha", "")
    if not isinstance(sha, str) or not _SHA.fullmatch(sha):
        raise RuntimeError(f"unexpected {BRANCH} head: {sha!r}")
    return sha


def check(client: Client, repo: Repo, numbers: list[int] | None, run_url: str, *,
          dry_run: bool = False, tested: dict[int, str] | None = None,
          judged: list[dict[str, Any]] | None = None) -> int:
    """Evaluate and publish; re-evaluate when master moves meanwhile. Returns failures to publish.

    ``tested`` maps a pull request number to the merge commit its gates ran
    on. A head that already has a verdict for the same tested base, master
    tip and classifier revision is skipped. ``judged`` collects what each
    written verdict compared, for the shadow classifier's separate job.
    """
    lasts: dict[int, dict[str, Any] | None] = {}
    if numbers is None:
        listing = open_pulls_graphql(client)
        if listing is not None:
            prs, lasts = listing
        else:
            prs = []
            for page in range(1, 11):
                batch = client.request("GET", f"pulls?state=open&base={BRANCH}&per_page=100&page={page}") or []
                prs += batch
                if len(batch) < 100:
                    break
    else:
        prs = [client.request("GET", f"pulls/{number}") for number in numbers]
    revision = repo.revision()
    errors = 0
    # Master's tip, read once and again only after an evaluation, which takes time.
    known_tip: str | None = None
    pending = [pr for pr in prs
               if pr and pr.get("state") == "open" and (pr.get("base") or {}).get("ref") == BRANCH]
    settled: set[int] = set()
    # Statuses whose stamp names a newer tested master than the one judged: evidence, not the live verdict.
    evidence: dict[int, dict[str, Any]] = {}
    try:
        for sweep in range(SWEEPS):
            # Heads skipped as unchanged, by the tip they were compared with.
            skipped: list[tuple[dict[str, Any], str]] = []
            for pr in pending:
                for _ in range(EVIDENCE_ROUNDS):
                    verdict, stamp, known_tip, base = _check_one(client, repo, pr, lasts, evidence, tested,
                                                                 revision, known_tip)
                    if verdict is None:
                        print(f"#{pr['number']}: unchanged since the last verdict")
                        skipped.append((pr, str(known_tip)))
                        break
                    written = _publish(client, pr, verdict, stamp, run_url, dry_run)
                    errors += written
                    settled.add(int(pr["number"]))
                    if judged is not None and not dry_run and base and known_tip and not written:
                        judged.append({"pr": int(pr["number"]), "head": str(pr["head"]["sha"]), "base": base,
                                       "tip": known_tip, "state": verdict.state,
                                       "description": verdict.description})
                    if dry_run or written or not base or not known_tip:
                        break
                    # The record job writes outside this queue: a stamp it wrote before
                    # this read must not stay covered by an older one.
                    try:
                        newer = newer_evidence(client, repo, str(pr["head"]["sha"]), base, known_tip)
                    except github_api.RateLimited:
                        raise
                    except (ApiError, RuntimeError) as error:
                        # The verdict may cover a newer record, so it never stays.
                        print(f"#{pr['number']}: status history not read: {error}", file=sys.stderr)
                        errors += _publish(client, pr, Verdict("error", "Freshness check failed: status history "
                                                               f"not read ({type(error).__name__})"),
                                           _stamp("", "", ""), run_url, dry_run)
                        break
                    if newer is None:
                        break
                    evidence[int(pr["number"])] = newer
                    # The verdict just written is now the live status; the next round reads it.
                    lasts.pop(int(pr["number"]), None)
                else:
                    # The last round's verdict is older than the evidence it found.
                    if judged and judged[-1]["pr"] == int(pr["number"]):
                        judged.pop()
                    errors += _publish(client, pr, Verdict("error", "Newer test records kept arriving during the check"),
                                       _stamp("", "", ""), run_url, dry_run)
            if not skipped:
                break
            try:
                known_tip = master_tip(client)
            except github_api.RateLimited:
                raise
            except (ApiError, RuntimeError) as error:
                pending, failure = [pr for pr, _ in skipped], f"Freshness check failed: {type(error).__name__}"
            else:
                settled.update(int(pr["number"]) for pr, tip in skipped if tip == known_tip)
                pending = [pr for pr, tip in skipped if tip != known_tip]
                failure = "Master kept moving during the check" if sweep == SWEEPS - 1 else ""
            if failure:
                # A skip that the live tip no longer confirms never stays green.
                for pr in pending:
                    errors += _publish(client, pr, Verdict("error", failure), _stamp("", "", ""), run_url, dry_run)
                    settled.add(int(pr["number"]))
                break
            if not pending:
                break
    except github_api.RateLimited as error:
        # No write goes out with a rate-limited token: the next run judges these heads.
        left = sorted({int(pr["number"]) for pr in prs if pr} - settled)
        print(f"Stopped: {error} Not judged against the live master: "
              + (", ".join(f"#{n}" for n in left) or "none"), file=sys.stderr)
        raise
    return errors


def _check_one(client: Client, repo: Repo, pr: dict[str, Any], lasts: dict[int, dict[str, Any] | None],
               evidence: dict[int, dict[str, Any]], tested: dict[int, str] | None, revision: str,
               known_tip: str | None) -> tuple[Verdict | None, str, str | None, str]:
    """The pull request's verdict (None: unchanged), its stamp, master's tip as last read, and the tested base."""
    verdict = Verdict("error", "Master kept moving during the check")
    stamp = _stamp("", "", "")
    base = ""
    for _ in range(3):
        try:
            tip = known_tip or master_tip(client)
            known_tip = tip
            number = int(pr["number"])
            head = str(pr["head"]["sha"])
            history = None
            if number in lasts:
                last = lasts[number]
            else:
                history = status_history(client, head)
                last = latest(history)
            repo.refresh(tip)
            merge = (tested or {}).get(number)
            base = tested_base(repo, pr, merge, last, tip)
            if number not in evidence and unchanged(last, _stamp(base, tip, revision)):
                # The listing may predate a record written since; a skip trusts only the history.
                if history is None:
                    history = status_history(client, head)
                    last = latest(history)
                    base = tested_base(repo, pr, merge, last, tip)
                # Its writer may have stopped before the post-write history read, over a newer record.
                newer = newer_evidence(client, repo, head, base, tip, history)
                if newer is not None:
                    evidence[number] = newer
            if number in evidence:
                recovered = tested_base(repo, pr, merge, evidence[number], tip)
                if recovered != base and repo.master_commit(recovered, base, descendant=True):
                    base = recovered
            stamp = _stamp(base, tip, revision)
            if unchanged(last, stamp):
                return None, stamp, tip, base
            current = evaluate(client, repo, pr, base, tip)
            known_tip = master_tip(client)
        except github_api.RateLimited:
            raise
        except (ApiError, KeyError, RuntimeError, TypeError, ValueError) as error:
            return Verdict("error", f"Freshness check failed: {type(error).__name__}"), stamp, None, ""
        if known_tip == tip:
            return current, stamp, known_tip, base
    return verdict, stamp, known_tip, ""


def _publish(client: Client, pr: dict[str, Any], verdict: Verdict, stamp: str, run_url: str,
             dry_run: bool) -> int:
    try:
        publish(client, pr, verdict, stamp, run_url, dry_run)
    except github_api.RateLimited:
        raise
    except ApiError as error:
        print(f"#{pr.get('number')}: status not written: {error}", file=sys.stderr)
        return 1
    return 0


OPEN_PULLS_QUERY = """
query($owner: String!, $name: String!, $base: String!, $context: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, baseRefName: $base, first: 50, after: $after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        baseRefName
        baseRefOid
        headRefOid
        commits(last: 1) { nodes { commit { oid status { context(name: $context) { state description } } } } }
      }
    }
  }
}
"""


def open_pulls_graphql(client: Client) -> tuple[list[dict[str, Any]], dict[int, dict[str, Any] | None]] | None:
    """Every open pull request to master and its head's last verdict, in one query per 50.

    Shaped like the REST answers. None when the client has no GraphQL or the
    answer is incomplete or malformed: the caller then reads the REST API.
    """
    graphql = getattr(client, "graphql", None)
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    if graphql is None or "/" not in repo:
        return None
    owner, name = repo.split("/", 1)
    prs: list[dict[str, Any]] = []
    lasts: dict[int, dict[str, Any] | None] = {}
    cursor = None
    total = None
    for _ in range(20):
        try:
            data = graphql(OPEN_PULLS_QUERY, {"owner": owner, "name": name, "base": BRANCH, "context": CONTEXT,
                                              "after": cursor})
            page = data["repository"]["pullRequests"]
            total = page["totalCount"]
            nodes = page["nodes"]
            info = page["pageInfo"]
        except github_api.RateLimited as error:
            # A spent GraphQL quota leaves REST free; any other limit asks the client to stop.
            if error.kind == "primary-rate-limit" and error.resource == "graphql":
                return None
            raise
        except (ApiError, KeyError, TypeError):
            return None
        if not isinstance(nodes, list) or type(total) is not int:
            return None
        for node in nodes:
            pr, last = _graphql_pull(node)
            if pr is None:
                return None
            prs.append(pr)
            lasts[int(pr["number"])] = last
        if not isinstance(info, dict) or not info.get("hasNextPage"):
            break
        cursor = info.get("endCursor")
        if not isinstance(cursor, str):
            return None
    else:
        return None
    return (prs, lasts) if len(prs) == total else None


def _graphql_pull(node: Any) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    try:
        number, base_ref = node["number"], node["baseRefName"]
        base_sha, head_sha = node["baseRefOid"], node["headRefOid"]
        commits = node["commits"]["nodes"]
    except (KeyError, TypeError):
        return None, None
    if type(number) is not int or not all(isinstance(v, str) for v in (base_ref, base_sha, head_sha)):
        return None, None
    pr = {"number": number, "state": "open", "base": {"ref": base_ref, "sha": base_sha}, "head": {"sha": head_sha}}
    last = None
    commit = (commits[0] or {}).get("commit") if isinstance(commits, list) and commits else None
    if isinstance(commit, dict) and commit.get("oid") == head_sha:
        context = (commit.get("status") or {}).get("context")
        if isinstance(context, dict) and isinstance(context.get("state"), str):
            last = {"state": context["state"].lower(), "description": str(context.get("description") or "")}
    return pr, last


def _event() -> dict[str, Any] | None:
    if os.environ.get("GITHUB_EVENT_NAME") != "pull_request":
        return None
    try:
        with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8") as handle:
            event = json.load(handle)
    except (KeyError, OSError, ValueError):
        return None
    return event if isinstance(event, dict) else None


def event_merge() -> dict[int, str]:
    """The merge commit that a pull request event's gates check out, by pull request number."""
    event = _event()
    try:
        action, number = event["action"], int(event["number"])  # type: ignore[index]
    except (KeyError, TypeError, ValueError):
        return {}
    merge = os.environ.get("GITHUB_SHA", "")
    return {number: merge} if action in _TESTED_ACTIONS and _SHA.fullmatch(merge) else {}


def record(client: Client, repo: Repo, dry_run: bool = False) -> None:
    """Record, as a pending status on the head, the master that this event's gates test.

    The check job waits in one queue, and a newer run replaces a waiting one
    together with its event's merge. This job runs outside that queue, so a
    later run still finds the tested master in the head's last status. It
    never writes over evidence of the same or a newer tested master, and a
    pending status never lets a merge through.
    """
    event = _event() or {}
    merges = event_merge()
    head = str(((event.get("pull_request") or {}).get("head") or {}).get("sha") or "")
    if not merges or not _SHA.fullmatch(head):
        print("No tested merge in this event; nothing recorded.")
        return
    merge = next(iter(merges.values()))
    parents = repo.parents(merge)
    if not parents or len(parents) != 2 or parents[1] != head or not _SHA.fullmatch(parents[0]):
        print(f"{merge[:12]} is not a merge of {head[:12]}; nothing recorded.")
        return
    base = parents[0]
    last = last_status(client, head)
    recorded = _STAMP.search(str((last or {}).get("description") or ""))
    if recorded:
        found = repo.master_commit(recorded.group(1), base, descendant=True)
        if found:
            print(f"{head[:12]} already names tested master {found[:12]}; nothing recorded.")
            return
    stamp = _stamp(base, base, repo.revision())
    print(f"{head[:12]}: tested on master {base[:12]}")
    if not dry_run:
        client.request("POST", f"statuses/{head}", {"state": "pending", "context": CONTEXT,
                                                    "description": "Waiting for the freshness check" + stamp})


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--pr", type=int)
    target.add_argument("--all", action="store_true")
    target.add_argument("--record", action="store_true",
                        help="record the master that this pull request event's gates test")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--judged", metavar="JSONL",
                        help="append what each written verdict compared, for the shadow classifier")
    args = parser.parse_args(argv)
    client = GitHubClient(os.environ["GITHUB_TOKEN"], os.environ["GITHUB_REPOSITORY"],
                          os.environ.get("GITHUB_API_URL") or "https://api.github.com")
    run_url = ""
    if os.environ.get("GITHUB_RUN_ID"):
        run_url = (f"{os.environ.get('GITHUB_SERVER_URL', 'https://github.com')}/"
                   f"{os.environ['GITHUB_REPOSITORY']}/actions/runs/{os.environ['GITHUB_RUN_ID']}")
    numbers = None if args.all else [args.pr]
    judged: list[dict[str, Any]] | None = [] if args.judged else None
    try:
        if args.record:
            record(client, Repo(Path.cwd()), args.dry_run)
            return 0
        failed = check(client, Repo(Path.cwd()), numbers, run_url, dry_run=args.dry_run, tested=event_merge(),
                       judged=judged)
    finally:
        github_api.emit_usage(client.usage, "integration_freshness")
        if judged:
            with open(args.judged, "a", encoding="utf-8") as handle:  # NOSONAR pythonsecurity:S8707 -- the workflow's runner temp file
                handle.writelines(json.dumps(item, sort_keys=True) + "\n" for item in judged)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
