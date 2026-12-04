#!/usr/bin/env python3
"""Read-only dependency impact report; never waives CI checks or approves a PR."""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
from collections.abc import Sequence
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# Each entry: area, source changes, validation, maintainer repair command.
RULES = (
    ("Python runtime", ("requirements.txt",),
     "Unit/API, dependency gate, backend parity and affected E2E",
     "python -m unittest tests.test_dependency_gate"),
    ("Python test/browser tools", ("requirements-dev.txt",),
     "Pinned dependency install and browser E2E where relevant",
     "python -m unittest tests.test_dependency_gate"),
    ("Vue app", ("frontend-app/package.json", "frontend-app/package-lock.json"),
     "Typecheck, Vitest, reproducible production assets and affected E2E",
     "npm ci --ignore-scripts --no-audit --prefix frontend-app && npm run build --prefix frontend-app"),
    ("Frontend vendor", ("tools/frontend-vendor/package.json", "tools/frontend-vendor/package-lock.json"),
     "Vendored asset reproducibility, dependency gate and browser E2E",
     "npm ci --ignore-scripts --no-audit --prefix tools/frontend-vendor && npm run build --prefix tools/frontend-vendor"),
    ("PDF viewer", ("tools/pdf-viewer/package.json", "tools/pdf-viewer/package-lock.json"),
     "EmbedPDF build/guard, vendor hashes and PDF/browser E2E",
     "npm ci --no-audit --prefix tools/pdf-viewer && npm run build --prefix tools/pdf-viewer && npm run guard --prefix tools/pdf-viewer"),
    ("Research graph", ("tools/research-graph/package.json", "tools/research-graph/package-lock.json"),
     "Cytoscape vendor build, dependency gate and graph/browser E2E",
     "npm ci --ignore-scripts --no-audit --prefix tools/research-graph && npm run build --prefix tools/research-graph"),
    ("GitHub automation", (".github/workflows/", ".github/actions/", ".github/dependabot.yml"),
     "actionlint, ShellCheck, zizmor and affected workflow execution",
     "Inspect pinned actions and relevant workflow runs"),
    ("Docker", ("Dockerfile",),
     "Build production container and run its smoke checks",
     "Verify pinned base image and container smoke test"),
)
DERIVED = {
    "Vue app": ("frontend/vue/", "frontend-app/THIRD_PARTY_LICENSES.md",
                "frontend/vendor/DEPENDENCY-MANIFEST.json", "frontend/sw.js"),
    "Frontend vendor": ("frontend/vendor/", "frontend/sw.js"),
    "PDF viewer": ("frontend/vendor/prks-pdf-viewer/", "frontend/sw.js"),
    "Research graph": ("frontend/vendor/cytoscape/", "frontend/sw.js"),
}


def matches(path: str, pattern: str) -> bool:
    return path == pattern or (pattern.endswith("/") and path.startswith(pattern))


def classify(paths: set[str]) -> list[tuple[str, str, str, bool]]:
    """Select validation lanes and detect absence of potentially derived files."""
    results = []
    for name, sources, checks, command in RULES:
        if any(matches(path, p) for path in paths for p in sources):
            derived = DERIVED.get(name, ())
            present = any(matches(path, target) for path in paths for target in derived)
            results.append((name, checks, command, present))
    return results


_PIN = re.compile(r"^\s*([A-Za-z0-9][A-Za-z0-9_.\-]*)\s*==\s*([^\s;#]+)", re.MULTILINE)
_FROM = re.compile(r"^\s*FROM\s+(?:--\S+\s+)*([^\s@:]+):(\S+)(?:\s+AS\s+(\S+))?", re.MULTILINE | re.IGNORECASE)
_USES = re.compile(r"^\s*(?:-\s+)?uses:\s*['\"]?([^\s@'\"]+)@([^\s'\"#]+)['\"]?(?:[ \t]+#[ \t]*(\S+))?", re.MULTILINE)
# Only a leading version counts (after an optional npm range operator), so
# "sha256" in a digest and "1" in "github:org/tool#branch-1" carry none.
_LEADING_VERSION = re.compile(r"(?:[\^~]|[<>]=?|=)?\s*v?(\d+(?:\.\d+)*)")
_ACTION_VERSION = re.compile(r"v?\d+(?:\.\d+)*")


def pins(path: str, text: str) -> dict[str, str]:
    """Direct version pins that a manifest declares."""
    if not text:
        return {}
    if path.endswith("package.json"):
        data = json.loads(text)
        if not isinstance(data, dict):
            raise ValueError("package.json is not an object")
        sections = {"dependencies": "", "devDependencies": " (dev)", "peerDependencies": " (peer)",
                    "optionalDependencies": " (optional)"}
        declared: dict[str, str] = {}
        for section, suffix in sections.items():
            entries = data.get(section, {})
            if not isinstance(entries, dict):
                raise ValueError(f"{section} is not an object")
            for name, version in entries.items():
                if not isinstance(version, str):
                    raise ValueError(f"{section}.{name} is not a string")
                declared[name + suffix] = version
        return declared
    if path == "Dockerfile":
        stages = _FROM.findall(text)
        # Key by stage: several stages MAY share one image with different pins.
        return {f"{image} ({alias or ('final' if index == len(stages) - 1 else f'stage {index + 1}')})": tag
                for index, (image, tag, alias) in enumerate(stages)}
    if is_workflow(path):
        found: dict[str, set[str]] = {}
        for action, ref, note in _USES.findall(text):
            if _is_action_version(note):
                value = f"{note} @{ref[:12]}"
            else:
                value = ref if _is_action_version(ref) else f"@{ref}"
            found.setdefault(action, set()).add(value)
        return {action: " + ".join(sorted(refs)) for action, refs in found.items()}
    return dict(_PIN.findall(text))


def _is_action_version(text: str) -> bool:
    return _ACTION_VERSION.fullmatch(text) is not None and re.fullmatch(r"[0-9a-fA-F]{40}", text) is None


def _version(value: str) -> list[int] | None:
    """Leading version of a pin, without its digest or ref; None when the pin names none."""
    if value.startswith("@") or " + " in value:
        return None
    match = _LEADING_VERSION.match(value.split("@", 1)[0].strip())
    return [int(part) for part in match.group(1).split(".")] if match else None


def update_type(old: str, new: str) -> str:
    """Semver step between two pins; "unknown" when either has no readable version."""
    a, b = _version(old), _version(new)
    if a is None or b is None:
        return "unknown"
    for index, label in enumerate(("major", "minor", "patch")):
        left = a[index] if index < len(a) else 0
        right = b[index] if index < len(b) else 0
        if left != right:
            return label if right > left else "downgrade"
    return "other"


def is_workflow(path: str) -> bool:
    return re.fullmatch(r"\.github/(workflows/[^/]+|actions/.+/action)\.ya?ml", path) is not None


def is_lockfile(path: str) -> bool:
    return path == "requirements-lock.txt" or path == "package-lock.json" or path.endswith("/package-lock.json")


def is_manifest(path: str) -> bool:
    return (path == "Dockerfile" or path.endswith("package.json") or is_workflow(path)
            or re.fullmatch(r"requirements(-dev)?\.txt", path) is not None)


def version_changes(old: dict[str, str], new: dict[str, str]) -> list[tuple[str, str, str, str]]:
    return [
        (name, old.get(name, "(new)"), new.get(name, "(removed)"),
         update_type(old[name], new[name]) if name in old and name in new
         else "removed" if name in old else "added" if _version(new[name]) is not None else "unknown")
        for name in sorted(old.keys() | new.keys())
        if old.get(name) != new.get(name)
    ]


def _show(root: Path, revision: str, path: str) -> str:
    result = subprocess.run(  # nosec B603,B607 - fixed git argv
        ["git", "show", f"{revision}:{path}"], cwd=root, capture_output=True, check=False)
    return result.stdout.decode("utf-8") if result.returncode == 0 else ""


def manifest_changes(paths: set[str], root: Path = ROOT) -> list[tuple[str, str, str, str, str]]:
    """Each changed direct pin as (manifest, name, old, new, update type)."""
    base = _merge_parents(root)[1]
    rows = []
    for path in sorted(p for p in paths if is_manifest(p)):
        try:
            old = pins(path, _show(root, base, path))
            new = pins(path, _show(root, "HEAD", path))
            changes = version_changes(old, new)
        except (ValueError, AttributeError, TypeError):
            rows.append((path, "(unreadable manifest)", "?", "?", "unknown"))
            continue
        rows += [(path, *change) for change in changes]
    return rows


def _merge_parents(root: Path) -> list[str]:
    parents = subprocess.run(
        ["git", "rev-list", "--parents", "-n", "1", "HEAD"],
        cwd=root, capture_output=True, check=True, text=True,
    ).stdout.split()
    if len(parents) != 3 or any(
        re.fullmatch(r"[0-9a-fA-F]{40}", part) is None for part in parents
    ):
        raise ValueError("dependency report requires a two-parent PR merge commit")
    return parents


def changed_paths(root: Path = ROOT) -> set[str]:
    """Diff against the *actual* base of the checked-out PR merge commit.

    Event base.sha can be stale when a workflow is rerun after master moves.
    GitHub pull_request checkout normally has HEAD = two-parent merge commit.
    Fail closed if checkout is not that shape; never inflate the report with
    unrelated master commits.
    """
    parents = _merge_parents(root)
    result = subprocess.run(
        ["git", "diff", "--name-only", "-z", parents[1], "HEAD", "--"],
        cwd=root, capture_output=True, check=True,
    )
    return {part.decode("utf-8") for part in result.stdout.split(b"\0") if part}


def runtime_migration(manifest: str, name: str, old: str, new: str) -> bool:
    """A Python base image that changes its major or minor series."""
    if manifest != "Dockerfile" or name.split(" (", 1)[0].rsplit("/", 1)[-1] != "python":
        return False
    before, after = _version(old), _version(new)
    return before is not None and after is not None and before[:2] != after[:2]


def _cell(text: str) -> str:
    return " ".join(text.split()).replace("|", "\\|")


def render(paths: set[str], changes: Sequence[tuple[str, str, str, str, str]] = ()) -> str:
    lanes = classify(paths)
    rows = [
        "## Dependency PR impact (advisory)",
        "",
        "The following are validation suggestions, not proof of passing CI, "
        "security approval, or merge readiness.",
        "",
        "| Dependency area | Checks to inspect | Maintainer action |",
        "| --- | --- | --- |",
    ]
    if not lanes:
        rows.append("| No tracked dependency scope | Follow normal PR checks | None |")
    for name, checks, command, _ in lanes:
        rows.append(f"| {name} | {checks} | {command} |")
    absent = [name for name, _, _, has_output in lanes
              if name in DERIVED and not has_output]
    if absent:
        rows.extend([
            "",
            "**No derived assets in diff:** " + ", ".join(absent) + ". "
            "Run the corresponding build and compare outputs; some dev-only "
            "updates legitimately generate identical bytes.",
        ])
    locks = sorted(path for path in paths if is_lockfile(path))
    if locks:
        rows.extend(["", "**Lockfile changes (transitive versions not classified, inspect by hand):** "
                     + ", ".join(locks) + "."])
    if changes:
        rows.extend(["", "| Manifest | Dependency | From | To | Update |", "| --- | --- | --- | --- | --- |"])
        rows.extend("| " + " | ".join(_cell(cell) for cell in change) + " |" for change in changes)
        majors = sorted({name for _, name, _, _, kind in changes if kind == "major"})
        unknown = sorted({name for _, name, _, _, kind in changes if kind == "unknown"})
        downgrades = sorted({name for _, name, _, _, kind in changes if kind == "downgrade"})
        runtime = sorted({name for manifest, name, old, new, _ in changes if runtime_migration(manifest, name, old, new)})
        rows.append("")
        if majors:
            rows.append("**Major updates (migration work, not routine):** " + ", ".join(majors) + ".")
        if runtime:
            rows.append("**Python runtime migration (not routine):** " + ", ".join(runtime) + ".")
        if downgrades:
            rows.append("**Downgrades (compatibility review, not routine):** " + ", ".join(downgrades) + ".")
        if unknown:
            rows.append("**Unclassified updates (partial summary, inspect by hand):** " + ", ".join(unknown) + ".")
        if not (majors or runtime or downgrades or unknown):
            rows.append("No major update among the direct pins: routine maintenance."
                        + (" The lockfile changes above are not covered." if locks else ""))
    rows.extend([
        "",
        f"Changed files: {len(paths)}. Required checks, review findings and "
        "explicit maintainer merge approval remain authoritative.",
    ])
    return "\n".join(rows) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args(argv)
    paths = changed_paths()
    output = render(paths, manifest_changes(paths))
    print(output)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as stream:
            stream.write(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
