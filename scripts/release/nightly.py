#!/usr/bin/env python3
"""Checks and helpers of the nightly image (``.github/workflows/nightly.yml``).

Commands::

    nightly.py plan --sha SHA [--passed SHA | --rehearse]   # what this night builds, publishes and deletes
    nightly.py stamp --version VERSION       # backend/version.py of this checkout says VERSION
    nightly.py page --output FILE            # nightly.json: the newest nightly image

``plan`` writes to ``GITHUB_OUTPUT`` when it is set. It decides and changes nothing:

- ``build``: no nightly image of this commit exists;
- ``publish``: every gate of master CI passed on exactly this commit, and the tag
  ``nightly`` is not on its image yet;
- ``first``: no image has the tag ``nightly``;
- ``delete``: the package versions of nightly images older than ``KEEP_DAYS``. The image
  with the tag ``nightly``, the image of this commit, and each version that a tag of
  another form reaches, stay. Nothing is deleted when a gate did not pass.

The registry holds the only state: each image has a tag with its date and commit.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any, NamedTuple

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.version import PRKS_VERSION  # noqa: E402
from scripts.ci import github_api  # noqa: E402
from scripts.ci.master_ci import WORKFLOWS, dispatched_runs  # noqa: E402
from scripts.ci.scheduled_report import ApiError, Client, GitHubClient  # noqa: E402

IMAGE = "ghcr.io/fooftilly/prks"
PACKAGE = "users/Fooftilly/packages/container/prks/versions"
LATEST = "nightly"
#: ``nightly.yml`` refuses every other form before a push.
TAG = re.compile(r"nightly-(\d{8})-([0-9a-f]{12})\Z")
SHA = re.compile(r"[0-9a-f]{40}\Z")
VERSION = re.compile(r"\d+\.\d+\.\d+\.dev\d{8}\+[0-9a-f]{12}\Z")
KEEP_DAYS = 14
PER_PAGE = 100


class NightlyError(Exception):
    """The registry or a run is not as this script expects."""


class Stored(NamedTuple):
    """One version of the package: an image, a list of images or an attestation."""

    id: int
    digest: str
    tags: tuple[str, ...]

    @property
    def nightly(self) -> tuple[date, str] | None:
        """The day and the short commit in the tag of a nightly list."""
        for tag in self.tags:
            if found := TAG.match(tag):
                return datetime.strptime(found[1], "%Y%m%d").date(), found[2]
        return None


class Plan(NamedTuple):
    build: bool
    publish: bool
    tag: str
    version: str
    first: bool
    delete: tuple[int, ...]
    why: str


def stored_versions(transport: github_api.Transport) -> list[Stored]:
    """Every version of the package; none while the package does not exist."""
    found: list[Stored] = []
    page = 1
    while True:
        try:
            entries = transport.call("GET", f"{PACKAGE}?per_page={PER_PAGE}&page={page}").json()
        except ApiError as error:
            if error.status == 404 and page == 1:
                return []
            raise
        found += [Stored(int(entry["id"]), str(entry["name"]), tuple(entry["metadata"]["container"]["tags"]))
                  for entry in entries]
        if len(entries) < PER_PAGE:
            return found
        page += 1


def read_manifest(digest: str) -> dict[str, Any]:
    done = subprocess.run(["skopeo", "inspect", "--raw", f"docker://{IMAGE}@{digest}"],
                          capture_output=True, text=True, check=False)
    if done.returncode:
        raise NightlyError(f"cannot read {digest}: {done.stderr.strip()}")
    return json.loads(done.stdout)


def _named(manifest: dict[str, Any]) -> set[str]:
    return {str(entry["digest"]) for entry in manifest.get("manifests") or []}


def expired(stored: list[Stored], today: date, commit: str,
            read: Callable[[str], dict[str, Any]]) -> tuple[int, ...]:
    """Ids of the images that only nightly lists older than ``KEEP_DAYS`` name, then of those lists.

    A list is the only record of its images, so it goes last: a run that stops between
    them leaves the list for the next night.
    """
    oldest = today - timedelta(days=KEEP_DAYS)
    old = [entry for entry in stored
           if entry.nightly and entry.nightly[0] < oldest and entry.nightly[1] != commit
           and all(TAG.match(tag) for tag in entry.tags)]
    if not old:
        return ()
    kept = [entry for entry in stored if entry.tags and entry not in old]
    needed = {entry.digest for entry in kept}.union(*(_named(read(entry.digest)) for entry in kept))
    unneeded = set[str]().union(*(_named(read(entry.digest)) for entry in old)) - needed
    return (*(entry.id for entry in stored if entry.digest in unneeded and not entry.tags),
            *(entry.id for entry in old))


def failed_gate(client: Client, sha: str) -> str | None:
    """Why ``sha`` did not pass every gate of master CI, or None."""
    for workflow in WORKFLOWS:
        newest = next((run for run in dispatched_runs(client, workflow) if run.get("head_sha") == sha), None)
        if newest is None:
            return f"GitHub lists no run of {workflow} on {sha[:12]}"
        if newest.get("conclusion") != "success":
            return f"{workflow}: {newest.get('conclusion') or newest.get('status')} on {sha[:12]}"
    return None


def make_plan(sha: str, today: date, stored: list[Stored], refusal: str | None,
              read: Callable[[str], dict[str, Any]]) -> Plan:
    if not SHA.match(sha):
        raise NightlyError(f"{sha!r} is not a full commit SHA")
    commit = sha[:12]
    core = re.match(r"\d+\.\d+\.\d+", PRKS_VERSION)
    assert core is not None
    day = f"{today:%Y%m%d}"
    tag, version = f"{LATEST}-{day}-{commit}", f"{core[0]}.dev{day}+{commit}"
    first = not any(LATEST in entry.tags for entry in stored)
    if refusal:
        return Plan(False, False, tag, version, first, (), refusal)
    delete = expired(stored, today, commit, read)
    same = next((entry for entry in stored if entry.nightly and entry.nightly[1] == commit), None)
    if same is None:
        return Plan(True, True, tag, version, first, delete, f"{commit} has no nightly image")
    tag = next(name for name in same.tags if TAG.match(name))
    if LATEST in same.tags:
        return Plan(False, False, tag, version, first, delete, f"{tag} is the newest nightly image already")
    return Plan(False, True, tag, version, first, delete, f"{tag} exists without the tag {LATEST}")


def stamp(version: str, root: Path = ROOT) -> None:
    if not VERSION.match(version):
        raise NightlyError(f"{version!r} is not the version of a nightly image")
    path = root / "backend/version.py"
    text, count = re.subn(r'^PRKS_VERSION = "[^"]+"$', f'PRKS_VERSION = "{version}"',
                          path.read_text(encoding="utf-8"), flags=re.MULTILINE)
    if count != 1:
        raise NightlyError("backend/version.py declares no single PRKS_VERSION")
    path.write_text(text, encoding="utf-8")


def newest(stored: list[Stored], read: Callable[[str], dict[str, Any]]) -> dict[str, str] | None:
    """What ``nightly.json`` says, or None while no nightly image exists."""
    entry = next((entry for entry in stored if LATEST in entry.tags), None)
    if entry is None:
        return None
    labels = read(entry.digest).get("annotations") or {}
    version = str(labels.get("org.opencontainers.image.version"))
    commit = str(labels.get("org.opencontainers.image.revision"))
    if entry.nightly is None or not VERSION.match(version) or not SHA.match(commit):
        raise NightlyError(f"{entry.digest} has the tag {LATEST} and is no nightly image")
    return {"version": version, "commit": commit, "digest": entry.digest, "date": entry.nightly[0].isoformat()}


def _transport() -> github_api.Transport:
    return github_api.Transport(os.environ["GITHUB_TOKEN"],
                                api_url=os.environ.get("GITHUB_API_URL", "https://api.github.com"),
                                user_agent="prks-nightly-image", credential="job")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    plan = commands.add_parser("plan")
    plan.add_argument("--sha", required=True)
    plan.add_argument("--passed", default="", help="the commit on which the night saw every gate pass; "
                      "empty: read the newest run of each gate")
    plan.add_argument("--rehearse", action="store_true", help="build this commit; read no gate and no registry")
    commands.add_parser("stamp").add_argument("--version", required=True)
    commands.add_parser("page").add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "stamp":
            stamp(args.version)
        elif args.command == "page":
            found = newest(stored_versions(_transport()), read_manifest)
            if found is None:
                print("No nightly image exists yet.")
            else:
                args.output.write_text(json.dumps(found, indent=2) + "\n", encoding="utf-8")
                print(json.dumps(found))
        else:
            today = datetime.now(UTC).date()
            if args.rehearse:
                made = make_plan(args.sha, today, [], None, read_manifest)._replace(publish=False, why="rehearsal")
            else:
                client = GitHubClient(os.environ["GITHUB_TOKEN"], os.environ["GITHUB_REPOSITORY"],
                                      os.environ.get("GITHUB_API_URL", "https://api.github.com"))
                made = make_plan(args.sha, today, stored_versions(_transport()),
                                 None if args.passed == args.sha else failed_gate(client, args.sha), read_manifest)
            lines = (f"build={str(made.build).lower()}\npublish={str(made.publish).lower()}\ntag={made.tag}\n"
                     f"version={made.version}\nfirst={str(made.first).lower()}\ndelete={' '.join(map(str, made.delete))}\n")
            if path := os.environ.get("GITHUB_OUTPUT"):
                with open(path, "a", encoding="utf-8") as handle:
                    handle.write(lines)
            print(f"{made.why}\n{lines}", end="")
    except (NightlyError, ApiError) as error:
        print(f"nightly: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
