"""Checks and helpers of the release workflow (``.github/workflows/release.yml``).

Commands::

    release.py candidate --sha SHA --version VERSION   # the candidate may be released
    release.py gate --workflow WORKFLOW --sha SHA      # that gate passed on exactly SHA
    release.py notes --version VERSION                 # release notes from CHANGELOG.md, on stdout
    release.py oci                                     # digests of ./prks-image.oci.tar
    release.py published --version V --manifest DIGEST # ./ holds exactly the published files
    release.py environment --name release              # publishing needs a reviewer

Each check prints why it failed and exits 1. ``candidate`` and ``oci`` write
their results to ``GITHUB_OUTPUT`` when it is set.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tarfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci.master_ci import WORKFLOWS, dispatched_runs, master_head, run_workflow  # noqa: E402
from scripts.ci.scheduled_report import ApiError, Client, GitHubClient  # noqa: E402

VERSION = re.compile(r"(?P<core>\d+\.\d+\.\d+)(?P<pre>rc\d+)?\Z")
SHA = re.compile(r"[0-9a-f]{40}\Z")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")
VERSION_FILE = "backend/version.py"
IMAGE_ARCHIVE = "prks-image.oci.tar"
CHANGELOG = "CHANGELOG.md"
_VERSION_LINE = re.compile(r'^PRKS_VERSION = "([^"]+)"$', re.MULTILINE)
# The maintainer, who alone may approve a publish.
MAINTAINER_ID = 46610174


class ReleaseError(Exception):
    pass


def _git(*args: str, root: Path = ROOT) -> str:
    result = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, check=False)  # nosec B603,B607
    if result.returncode:
        raise ReleaseError(f"git {' '.join(args)}: {result.stderr.strip()}")
    return result.stdout


def changelog_section(text: str, version: str) -> str | None:
    """The body under ``## <version>``, up to the next ``## `` heading."""
    match = re.search(rf"^## {re.escape(version)}(?:[ \t].*)?$", text, re.MULTILINE)
    if match is None:
        return None
    rest = text[match.end():]
    following = re.search(r"^## ", rest, re.MULTILINE)
    body = (rest[:following.start()] if following else rest).strip()
    return body or None


def check_candidate(client: Client, sha: str, version: str, *, root: Path = ROOT) -> dict[str, str]:
    """Refuse a candidate that is not an exact, versioned, unreleased master commit."""
    if not SHA.fullmatch(sha):
        raise ReleaseError(f"the candidate must be a full 40-character commit SHA, not {sha!r}")
    parsed = VERSION.fullmatch(version)
    if parsed is None:
        raise ReleaseError(f"version {version!r} is not X.Y.Z or X.Y.ZrcN")
    source = _git("show", f"{sha}:{VERSION_FILE}", root=root)
    declared = _VERSION_LINE.search(source)
    if declared is None or declared.group(1) != version:
        found = declared.group(1) if declared else "nothing"
        raise ReleaseError(f"{VERSION_FILE} at {sha[:12]} declares {found}, not {version}")
    head = master_head(client)
    if sha != head:
        raise ReleaseError(f"the candidate {sha[:12]} is not master's head {head[:12]}; every gate "
                           "must run on the exact commit, so release master's head")
    if changelog_section(_git("show", f"{sha}:{CHANGELOG}", root=root), version) is None:
        raise ReleaseError(f"{CHANGELOG} at {sha[:12]} has no section '## {version}'")
    tag = f"v{version}"
    try:
        client.request("GET", f"git/ref/tags/{tag}")
    except ApiError as error:
        if error.status != 404:
            raise
    else:
        raise ReleaseError(f"tag {tag} exists already; a version is released once")
    return {"tag": tag, "prerelease": "true" if parsed.group("pre") else "false"}


def check_gate(client: Client, workflow: str, sha: str, *,
               sleep: Callable[[float], None] = time.sleep) -> str:
    """Run ``workflow`` on master's head as master CI does, and require a pass on exactly ``sha``."""
    if workflow not in WORKFLOWS:
        raise ReleaseError(f"{workflow} is not a gate workflow")
    if master_head(client) != sha:
        raise ReleaseError(f"master moved away from the candidate {sha[:12]}")
    passed, message = run_workflow(client, workflow, sleep=sleep)
    runs = dispatched_runs(client, workflow)
    newest = runs[0] if runs else {}
    if not passed or newest.get("head_sha") != sha or newest.get("conclusion") != "success":
        raise ReleaseError(f"{message}; the gate did not pass on exactly {sha[:12]}")
    return message


def release_notes(version: str, *, root: Path = ROOT) -> str:
    text = (root / CHANGELOG).read_text(encoding="utf-8")
    body = changelog_section(text, version)
    if body is None:
        raise ReleaseError(f"{CHANGELOG} has no section '## {version}'")
    repo = os.environ.get("GITHUB_REPOSITORY", "Fooftilly/PRKS")
    image = f"ghcr.io/{repo.lower()}"
    return (f"{body}\n\n## Install or upgrade\n\n"
            f"The image is `{image}:{version}`. Pin it by the digest in `image-digest.txt`. "
            "Follow [Install and upgrade a release](https://github.com/"
            f"{repo}/blob/v{version}/docs/releases.md) and back up each Library before an upgrade.\n\n"
            "## Verify\n\n"
            f"```sh\ngh attestation verify oci://{image}@<digest> --repo {repo}\n"
            f"gh attestation verify prks-runtime.spdx.json --repo {repo}\n"
            "sha256sum --check --strict SHA256SUMS\n```\n")


def oci_digests(archive: Path) -> dict[str, str]:
    """The single image manifest digest and its config digest in an OCI image archive."""
    with tarfile.open(archive) as tar:
        def blob(name: str) -> dict[str, Any]:
            member = tar.extractfile(name)
            if member is None:
                raise ReleaseError(f"{name} missing from {archive.name}")
            return json.loads(member.read())

        index = blob("index.json")
        manifests = index.get("manifests") or []
        if len(manifests) != 1:
            raise ReleaseError(f"{archive.name} must hold exactly one image, not {len(manifests)}")
        digest = str(manifests[0].get("digest", ""))
        if not DIGEST.fullmatch(digest):
            raise ReleaseError(f"bad manifest digest {digest!r}")
        manifest = blob("blobs/sha256/" + digest.split(":", 1)[1])
        config = str((manifest.get("config") or {}).get("digest", ""))
        if not DIGEST.fullmatch(config):
            raise ReleaseError(f"bad config digest {config!r}")
    return {"manifest": digest, "config": config}


def published_files(version: str) -> tuple[str, ...]:
    """The files of a GitHub Release that ``SHA256SUMS`` covers."""
    return (f"prks-{version}-source.tar.gz", "image-digest.txt", "prks-runtime.spdx.json")


def check_published(folder: Path, version: str, manifest: str) -> str:
    """``folder`` holds exactly the published files, ``SHA256SUMS`` covers each, and the digest is ``manifest``."""
    if VERSION.fullmatch(version) is None:
        raise ReleaseError(f"version {version!r} is not X.Y.Z or X.Y.ZrcN")
    expected = set(published_files(version))
    files = {path.name: path for path in folder.iterdir()}
    found = set(files)
    if found != expected | {"SHA256SUMS"}:
        raise ReleaseError(f"the release holds {sorted(found)}, not {sorted(expected | {'SHA256SUMS'})}")
    listed: dict[str, str] = {}
    for line in files["SHA256SUMS"].read_text(encoding="utf-8").splitlines():
        digest, _, name = line.partition("  ")
        if not re.fullmatch(r"[0-9a-f]{64}", digest) or name in listed:
            raise ReleaseError(f"bad SHA256SUMS line {line!r}")
        listed[name] = digest
    if set(listed) != expected:
        raise ReleaseError(f"SHA256SUMS lists {sorted(listed)}, not {sorted(expected)}")
    for name, digest in listed.items():
        if hashlib.sha256(files[name].read_bytes()).hexdigest() != digest:
            raise ReleaseError(f"{name} does not match SHA256SUMS")
    recorded = files["image-digest.txt"].read_text(encoding="utf-8").strip()
    if recorded != manifest:
        raise ReleaseError(f"image-digest.txt holds {recorded!r}, not the built image {manifest}")
    return f"the release holds exactly the {len(expected)} files SHA256SUMS lists"


def check_environment(client: Client, name: str) -> str:
    """Publishing MUST wait for the maintainer's review, and only master may deploy to the environment.

    GitHub creates a missing environment without protection on first use, so
    the publish job would otherwise run unreviewed.
    """
    try:
        environment = client.request("GET", f"environments/{name}") or {}
    except ApiError as error:
        raise ReleaseError(f"environment {name!r} is not readable ({error.status}); it must exist with a "
                           "required reviewer before a publish") from None
    rules = [rule for rule in environment.get("protection_rules") or [] if rule.get("type") == "required_reviewers"]
    reviewers = [(entry.get("reviewer") or {}).get("id") for rule in rules for entry in rule.get("reviewers") or []]
    if MAINTAINER_ID not in reviewers:
        raise ReleaseError(f"environment {name!r} does not require the maintainer's review")
    # Any one listed reviewer can approve, so the maintainer must be the only one.
    if set(reviewers) != {MAINTAINER_ID} or len(rules) != 1:
        raise ReleaseError(f"environment {name!r} lets a reviewer other than the maintainer approve")
    # The maintainer starts every publish and is its only reviewer.
    if any(rule.get("prevent_self_review") for rule in rules):
        raise ReleaseError(f"environment {name!r} prevents self-review, so the maintainer cannot approve")
    policy = environment.get("deployment_branch_policy") or {}
    if not policy.get("custom_branch_policies") or policy.get("protected_branches"):
        raise ReleaseError(f"environment {name!r} must allow selected branches only: master")
    try:
        listed = client.request("GET", f"environments/{name}/deployment-branch-policies?per_page=100") or {}
    except ApiError as error:
        raise ReleaseError(f"the branch policies of environment {name!r} are not readable ({error.status})") from None
    branches = sorted((entry.get("type") or "branch", entry.get("name")) for entry in listed.get("branch_policies") or [])
    if branches != [("branch", "master")]:
        raise ReleaseError(f"environment {name!r} allows {branches}, not only the branch master")
    return f"environment {name!r} requires the maintainer's review and allows only master"


def _output(values: dict[str, str]) -> None:
    path = os.environ.get("GITHUB_OUTPUT")
    lines = "".join(f"{key}={value}\n" for key, value in values.items())
    if path:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(lines)
    print(lines, end="")


def _client() -> GitHubClient:
    return GitHubClient(os.environ["GITHUB_TOKEN"], os.environ["GITHUB_REPOSITORY"],
                        os.environ.get("GITHUB_API_URL", "https://api.github.com"))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    candidate = commands.add_parser("candidate")
    candidate.add_argument("--sha", required=True)
    candidate.add_argument("--version", required=True)
    gate = commands.add_parser("gate")
    gate.add_argument("--workflow", required=True)
    gate.add_argument("--sha", required=True)
    notes = commands.add_parser("notes")
    notes.add_argument("--version", required=True)
    commands.add_parser("oci")
    published = commands.add_parser("published")
    published.add_argument("--version", required=True)
    published.add_argument("--manifest", required=True)
    environment = commands.add_parser("environment")
    environment.add_argument("--name", required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "candidate":
            _output(check_candidate(_client(), args.sha, args.version))
        elif args.command == "gate":
            print(check_gate(_client(), args.workflow, args.sha))
        elif args.command == "notes":
            sys.stdout.write(release_notes(args.version))
        elif args.command == "oci":
            _output(oci_digests(Path(IMAGE_ARCHIVE)))
        elif args.command == "published":
            print(check_published(Path.cwd(), args.version, args.manifest))
        else:
            print(check_environment(_client(), args.name))
    except ReleaseError as error:
        print(f"release: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
