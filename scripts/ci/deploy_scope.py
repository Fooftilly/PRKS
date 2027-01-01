"""Decide whether a pull request must run the deployment validation (#339).

Prints ``run`` or ``skip``. Every doubt prints ``run``: a path outside the
pull request diff format, an empty or unreadable diff, a Dockerfile copy
source this module cannot bound, or a missing Dockerfile.

A change is deployment-relevant when any old or new path is

- a build-context source that the Dockerfile copies into an image stage or
  bind-mounts into a ``RUN`` step, or
- a deployment file: the Dockerfile, Compose stack, entry points and the
  validation harness itself.

The image sources come from HEAD's Dockerfile, so a new ``COPY`` widens the
scope in the same pull request. Renames count as a delete plus an add, so
both paths are checked.

The workflow runs this file from the pull request base, never from the pull
request itself: a pull request cannot narrow its own scope.

With ``--python-series`` it prints ``changed`` or ``same`` instead: whether
the Python series of the image stages differs between the base and HEAD. A
change is a Python migration, and the workflow then upgrades a Library from
the base image to the new one.

Usage::

    python scripts/ci/deploy_scope.py --base <40-hex event base SHA>
    python scripts/ci/deploy_scope.py --base <40-hex event base SHA> --python-series
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci.docs_only import effective_base  # noqa: E402

DEPLOYMENT_FILES = frozenset({
    ".dockerignore",
    "Dockerfile.dockerignore",
    ".github/workflows/deployment-validation.yml",
    "Dockerfile",
    "docker-build.sh",
    "docker-compose.yml",
    "docker-entrypoint.sh",
    "docs/https.md",
    "docs/security-events.md",
    "scripts/ci/check_runtime_smoke.py",
    "scripts/ci/compose_secrets.sh",
    "scripts/ci/deploy_scope.py",
    "scripts/ci/disposable_tls.sh",
    "scripts/ci/passkey_client.py",
    "scripts/ci/passkey_client.sh",
    "scripts/ci/proxy_check.py",
    "scripts/ci/pull_postgres.sh",
    "scripts/ci/runtime_smoke.sh",
    "scripts/ci/docs_only.py",
    "scripts/ci/test_postgres_compose.sh",
    "scripts/ci/test_proxy_compose.sh",
    "scripts/release/upgrade_check.sh",
    "tests/browser/assets/minimal.pdf",
    "tests/restricted_probe_child.py",
    "tests/software_authenticator.py",
    "tests/test_restricted_process.py",
})
DEPLOYMENT_DIRS = ("docker/",)
_UNBOUNDED = frozenset("*?[$")
_ESCAPE_DIRECTIVE = re.compile(r"#\s*escape\s*=", re.IGNORECASE)
_SHA = re.compile(r"[0-9a-fA-F]{40}\Z")
_PYTHON_FROM = re.compile(r"(?im)^\s*FROM\s+(?:--\S+\s+)*(?:\S+/)?python:(\d+)\.(\d+)")


def _is_plain_relative(path: str) -> bool:
    return bool(path) and not (
        path.startswith("/") or "\\" in path
        or any(part in (".", "..", "") for part in path.split("/")))


class Unbounded(ValueError):
    """A Dockerfile copy whose sources cannot be listed as plain paths."""


def _instructions(dockerfile: str) -> list[str]:
    lines: list[str] = []
    current = ""
    for raw in dockerfile.splitlines():
        stripped = raw.strip()
        if not lines and not current and _ESCAPE_DIRECTIVE.match(stripped):
            raise Unbounded(stripped)
        # Docker drops comment and empty lines, also inside a continued instruction.
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.endswith("\\"):
            current += stripped[:-1] + " "
            continue
        current += stripped
        lines.append(current)
        current = ""
    if current:
        lines.append(current)
    return lines


def _normalize(source: str) -> str:
    while source.startswith("./"):
        source = source[2:]
    source = source.rstrip("/")
    if not source or any(char in _UNBOUNDED for char in source) or not _is_plain_relative(source):
        raise Unbounded(source)
    return source


def _bind_mount_sources(rest: str) -> set[str]:
    """Context paths that ``RUN --mount`` binds; a bind mount defaults to the whole context."""
    try:
        tokens = shlex.split(rest)
    except ValueError as error:
        raise Unbounded(rest) from error
    sources: set[str] = set()
    for token in tokens:
        if not token.startswith("--mount="):
            continue
        options: dict[str, str] = {}
        for part in token[len("--mount="):].split(","):
            key, _, value = part.partition("=")
            options[key] = value
        if options.get("type", "bind") != "bind" or "from" in options:
            continue
        sources.add(_normalize(options.get("source") or options.get("src") or "."))
    return sources


def image_sources(dockerfile: str) -> frozenset[str]:
    """Build-context paths that ``COPY``, ``ADD`` and ``RUN --mount`` bind mounts read.

    Raises :class:`Unbounded` for ``.``, globs, variables, URLs, an escape
    directive or a form this parser does not read; the caller then treats
    every path as relevant.
    """
    sources: set[str] = set()
    for line in _instructions(dockerfile):
        parts = line.split(None, 1)
        keyword = parts[0].upper()
        rest = parts[1].strip() if len(parts) > 1 else ""
        if keyword == "RUN":
            sources |= _bind_mount_sources(rest)
            continue
        if keyword not in ("COPY", "ADD"):
            continue
        if rest.startswith("["):
            try:
                args = json.loads(rest)
            except ValueError as error:
                raise Unbounded(rest) from error
            flags: list[str] = []
        else:
            try:
                tokens = shlex.split(rest)
            except ValueError as error:
                raise Unbounded(rest) from error
            flags = [token for token in tokens if token.startswith("--")]
            args = [token for token in tokens if not token.startswith("--")]
            if any(token.startswith("<<") for token in args):
                raise Unbounded(rest)
        if not isinstance(args, list) or len(args) < 2 or not all(isinstance(a, str) for a in args):
            raise Unbounded(rest)
        if any(flag.startswith("--from=") for flag in flags):
            continue
        for source in args[:-1]:
            if "://" in source or source.startswith("git@"):
                raise Unbounded(source)
            sources.add(_normalize(source))
    if not sources:
        raise Unbounded("no COPY sources")
    return frozenset(sources)


def is_relevant(path: str, sources: frozenset[str]) -> bool:
    if path in DEPLOYMENT_FILES or path.startswith(DEPLOYMENT_DIRS):
        return True
    return any(path == source or path.startswith(source + "/") for source in sources)


def changed_paths(root: Path, base: str) -> tuple[str, ...] | None:
    """Every old and new path between ``base`` and HEAD, or None when unreadable."""
    try:
        result = subprocess.run(  # nosec B603,B607 - fixed git argv, validated SHA
            ["git", "diff", "--no-ext-diff", "--no-renames", "--name-status", "-z", base, "HEAD", "--"],
            cwd=root, capture_output=True, check=False)
    except OSError:
        return None
    if result.returncode or not result.stdout or not result.stdout.endswith(b"\0"):
        return None
    fields = result.stdout[:-1].split(b"\0")
    if len(fields) % 2:
        return None
    paths = []
    for index in range(0, len(fields), 2):
        if fields[index] not in (b"A", b"M", b"D", b"T"):
            return None
        path = os.fsdecode(fields[index + 1])
        if not _is_plain_relative(path):
            return None
        paths.append(path)
    return tuple(paths)


def dockerfile_at(root: Path, rev: str) -> str | None:
    try:
        result = subprocess.run(  # nosec B603,B607 - fixed git argv, validated revision
            ["git", "show", f"{rev}:Dockerfile"], cwd=root, capture_output=True, check=False)
    except OSError:
        return None
    if result.returncode:
        return None
    try:
        return result.stdout.decode("utf-8")
    except UnicodeDecodeError:
        return None


def decide(root: Path, base: str) -> tuple[str, str]:
    """``run`` or ``skip``, and why."""
    if not _SHA.fullmatch(base):
        return "run", "no valid pull request base"
    dockerfile = dockerfile_at(root, "HEAD")
    if dockerfile is None:
        return "run", "Dockerfile unreadable at HEAD"
    try:
        sources = image_sources(dockerfile)
    except Unbounded as error:
        return "run", f"Dockerfile copy source cannot be bounded: {error}"
    paths = changed_paths(root, effective_base(root, base))
    if not paths:
        return "run", "diff empty or unreadable"
    relevant = [path for path in paths if is_relevant(path, sources)]
    if relevant:
        shown = ", ".join(relevant[:5]) + (" ..." if len(relevant) > 5 else "")
        return "run", f"{len(relevant)} deployment path(s): {shown}"
    return "skip", f"none of {len(paths)} changed path(s) reaches the image or the deployment files"


def python_series(root: Path, base: str) -> tuple[str, str]:
    """``changed`` or ``same``: the Python series of the image stages at ``base`` and HEAD.

    Any doubt prints ``changed``, which runs the upgrade from the base image.
    """
    if not _SHA.fullmatch(base):
        return "changed", "no valid pull request base"
    before, after = dockerfile_at(root, base), dockerfile_at(root, "HEAD")
    if before is None or after is None:
        return "changed", "Dockerfile unreadable at the base or HEAD"
    old, new = _python_stages(before), _python_stages(after)
    if not old or old != new:
        return "changed", f"image Python {_series(old)} -> {_series(new)}"
    return "same", f"image Python stays {_series(new)}"


def _python_stages(dockerfile: str) -> tuple[str, ...]:
    return tuple(f"{major}.{minor}" for major, minor in _PYTHON_FROM.findall(dockerfile))


def _series(stages: tuple[str, ...]) -> str:
    return ", ".join(stages) or "none"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    parser.add_argument("--python-series", action="store_true",
                        help="print changed or same for the image Python series instead")
    args = parser.parse_args(argv)
    check = python_series if args.python_series else decide
    decision, reason = check(Path.cwd(), args.base)
    print(reason, file=sys.stderr)
    print(decision)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
