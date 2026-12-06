"""Build the committed frontend outputs from their lockfiles and compare them.

For each npm island this script removes the outputs the island owns, runs
``npm ci`` and the island build, and then requires every output file to be
byte-identical to the file that was there before. A missing, extra or
changed file fails the run and puts the previous outputs back.

The Docker ``frontend-builder`` stage runs it, so a release image serves
freshly built files that also match Git. Maintainers can run it locally.

``--write`` is the maintainer refresh after a manifest or lockfile change.
It keeps the new outputs, runs the repository dependency gate, and fails
when the build changed a file outside the declared outputs. It needs Git.

Usage::

    python scripts/build_frontend.py [--write] [--island NAME ...]
"""

from __future__ import annotations

import argparse
import hashlib
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

_FRONTEND_APP_JS = tuple(
    f"frontend/js/{name}.js"
    for name in (
        "workspace-model",
        "work-route-projection",
        "search-query-codec",
        "tab-leave",
        "owner-resource",
        "editor-recovery",
        "route-model",
        "sync-reconcile",
        "note-save",
        "i18n",
        "i18n-english",
    )
)


@dataclass(frozen=True)
class Island:
    name: str
    directory: str
    outputs: tuple[str, ...]
    lifecycle_scripts: bool = False
    guard: bool = False


ISLANDS = (
    Island(
        "frontend-vendor",
        "tools/frontend-vendor",
        tuple(
            f"frontend/vendor/{name}"
            for name in ("dompurify", "easymde", "codemirror", "lucide", "citeproc", "idb", "swagger-ui")
        ),
    ),
    Island("research-graph", "tools/research-graph", ("frontend/vendor/cytoscape",)),
    # EmbedPDF applies the reviewed patches in its postinstall script.
    Island(
        "pdf-viewer",
        "tools/pdf-viewer",
        ("frontend/vendor/prks-pdf-viewer",),
        lifecycle_scripts=True,
        guard=True,
    ),
    Island("frontend-app", "frontend-app", ("frontend/vue", *_FRONTEND_APP_JS)),
)

# Every island build rewrites these, but they also hold hand-written text, so
# they are compared and never removed.
SHARED_OUTPUTS = (
    "frontend/vendor/DEPENDENCY-MANIFEST.json",
    "frontend/sw.js",
    "frontend-app/THIRD_PARTY_LICENSES.md",
)


def _files(root: Path, rel: str) -> dict[str, str]:
    path = root / rel
    if path.is_file():
        return {rel: hashlib.sha256(path.read_bytes()).hexdigest()}
    found: dict[str, str] = {}
    if path.is_dir():
        for child in sorted(path.rglob("*")):
            if child.is_file():
                found[child.relative_to(root).as_posix()] = hashlib.sha256(child.read_bytes()).hexdigest()
    return found


def snapshot(root: Path, islands: tuple[Island, ...]) -> dict[str, str]:
    found: dict[str, str] = {}
    for rel in (*(out for island in islands for out in island.outputs), *SHARED_OUTPUTS):
        found.update(_files(root, rel))
    return found


def differences(before: dict[str, str], after: dict[str, str]) -> list[str]:
    lines = [f"missing: {path}" for path in sorted(before.keys() - after.keys())]
    lines += [f"extra: {path}" for path in sorted(after.keys() - before.keys())]
    lines += [f"changed: {path}" for path in sorted(before.keys() & after.keys()) if before[path] != after[path]]
    return lines


def remove_outputs(root: Path, island: Island) -> None:
    for rel in island.outputs:
        path = root / rel
        if path.is_dir():
            shutil.rmtree(path)
        elif path.exists():
            path.unlink()


def build(root: Path, island: Island, npm: str) -> None:
    prefix = str(root / island.directory)
    install = [npm, "ci", "--no-audit", "--no-fund", "--prefix", prefix]
    if not island.lifecycle_scripts:
        install.insert(2, "--ignore-scripts")
    steps = [install, [npm, "run", "build", "--prefix", prefix]]
    if island.guard:
        steps.append([npm, "run", "guard", "--prefix", prefix])
    for argv in steps:
        print("+", " ".join(argv[:-2] + [island.directory]), flush=True)
        subprocess.run(argv, cwd=root, check=True)  # nosec B603 - fixed argv


def _dirty(root: Path) -> dict[str, str | None]:
    """Changed and untracked paths with their content hash (None when deleted)."""
    listed = subprocess.run(  # nosec B603,B607 - fixed git argv
        ["git", "status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"],
        cwd=root, capture_output=True, check=True,
    ).stdout.split(b"\0")
    found: dict[str, str | None] = {}
    for entry in filter(None, listed):
        rel = entry[3:].decode("utf-8")
        path = root / rel
        found[rel] = hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None
    return found


def _declared(rel: str, islands: tuple[Island, ...]) -> bool:
    owned = (*(out for island in islands for out in island.outputs), *SHARED_OUTPUTS)
    return any(rel == out or rel.startswith(out + "/") for out in owned)


def _copy(source: Path, target: Path) -> None:
    if source.is_dir():
        shutil.copytree(source, target)
    elif source.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)


def rebuild(root: Path, islands: tuple[Island, ...], npm: str, keep: Callable[[], bool]) -> None:
    """Rebuild each island from empty outputs.

    The old outputs come back when a build fails or ``keep`` rejects the new ones.
    """
    owned = (*(out for island in islands for out in island.outputs), *SHARED_OUTPUTS)
    with tempfile.TemporaryDirectory() as backup:
        for rel in owned:
            _copy(root / rel, Path(backup) / rel)

        def restore() -> None:
            for rel in owned:
                if (root / rel).is_dir():
                    shutil.rmtree(root / rel)
                elif (root / rel).exists():
                    (root / rel).unlink()
                _copy(Path(backup) / rel, root / rel)

        try:
            for island in islands:
                remove_outputs(root, island)
                build(root, island, npm)
            kept = keep()
        except BaseException:
            restore()
            raise
        if not kept:
            restore()


def write(root: Path, islands: tuple[Island, ...], npm: str) -> int:
    before = _dirty(root)
    rebuild(root, islands, npm, keep=lambda: True)
    after = _dirty(root)
    touched = sorted(rel for rel in before.keys() | after.keys() if before.get(rel, "") != after.get(rel, ""))
    undeclared = [rel for rel in touched if not _declared(rel, islands)]
    if undeclared:
        print("The build changed files outside its declared outputs:", file=sys.stderr)
        for rel in undeclared:
            print(f"  {rel}", file=sys.stderr)
        return 1
    gate = subprocess.run(  # nosec B603 - fixed argv
        [sys.executable, str(root / "scripts" / "dependency_gate.py"), "--repo"], cwd=root, check=False
    )
    for rel in touched:
        print(f"rebuilt: {rel}")
    return gate.returncode


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build the frontend outputs from their lockfiles and compare them with Git.")
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--island", action="append", choices=[island.name for island in ISLANDS])
    parser.add_argument("--write", action="store_true", help="keep the new outputs instead of comparing them")
    args = parser.parse_args(argv)
    root = args.root.resolve()
    islands = tuple(island for island in ISLANDS if not args.island or island.name in args.island)
    npm = shutil.which("npm")
    if npm is None:
        print("npm is not on PATH", file=sys.stderr)
        return 2

    if args.write:
        return write(root, islands, npm)

    before = snapshot(root, islands)
    diff: list[str] = []

    def matches() -> bool:
        diff.extend(differences(before, snapshot(root, islands)))
        return not diff

    rebuild(root, islands, npm, keep=matches)
    if diff:
        print("Fresh frontend build differs from the committed outputs:", file=sys.stderr)
        for line in diff:
            print(f"  {line}", file=sys.stderr)
        return 1
    print(f"Fresh frontend build matches {len(before)} committed files.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
