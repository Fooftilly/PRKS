"""INV-ALLOWLIST-001: every boundary allowlist entry names live production code.

A stale entry exempts nothing, so it hides that a rule's reviewed home moved
or that the rule now guards nothing.
"""
from __future__ import annotations

import ast
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

from . import boundaries
from .code_rules import check_source, iter_production_python
from .findings import Finding, REPO_ROOT


BOUNDARIES_RELPATH = "scripts/invariants/boundaries.py"
# Checked as if it were in no allowlist and outside the HTTP adapter.
_PROBE_RELPATH = "<allowlist-probe>.py"


@dataclass(frozen=True)
class Entry:
    """One allowlist entry.

    ``qualname`` names a function or class in ``path``; ``None`` names the
    file. A ``path`` ending in ``/`` names a package directory. ``exempts`` is the finding code the file MUST still produce
    without its entry; ``None`` checks only that the file exists.
    """

    source: str
    path: str
    line: int
    qualname: str | None = None
    exempts: str | None = None


def _constant_lines(tree: ast.Module) -> dict[str, dict[str, int]]:
    """Line of each string constant, per top-level assigned name."""
    lines: dict[str, dict[str, int]] = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            target, value = node.targets[0], node.value
        elif isinstance(node, ast.AnnAssign) and node.value is not None:
            target, value = node.target, node.value
        else:
            continue
        if not isinstance(target, ast.Name):
            continue
        found: dict[str, int] = {}
        for child in ast.walk(value):
            if isinstance(child, ast.Constant) and isinstance(child.value, str):
                found.setdefault(child.value, child.lineno)
        lines[target.id] = found
    return lines


def boundary_entries(boundaries_source: str | None = None) -> list[Entry]:
    """Every file and function entry in ``boundaries``."""
    if boundaries_source is None:
        boundaries_source = (REPO_ROOT / BOUNDARIES_RELPATH).read_text(encoding="utf-8")
    lines = _constant_lines(ast.parse(boundaries_source))

    def files(source: str, paths: Iterable[str], exempts: str | None) -> list[Entry]:
        return [
            Entry(source, path, lines.get(source, {}).get(path, 1), exempts=exempts)
            for path in sorted(paths)
        ]

    return [
        *files("OS_REPLACE_ALLOWLIST", boundaries.OS_REPLACE_ALLOWLIST, "INV-DURABILITY-001"),
        *files("OS_FSYNC_ALLOWLIST", boundaries.OS_FSYNC_ALLOWLIST, "INV-DURABILITY-002"),
        *files(
            "MANAGED_OBJECT_PATH_ALLOWLIST", boundaries.MANAGED_OBJECT_PATH_ALLOWLIST, "INV-STORAGE-002"
        ),
        *files(
            "MANAGED_OBJECT_PATH_ALLOWLIST", boundaries.MANAGED_OBJECT_PATH_ALLOWLIST, "INV-STORAGE-005"
        ),
        *files("HTTP_ADAPTER_MODULE", [boundaries.HTTP_ADAPTER_MODULE], None),
        *files("HTTP_ADAPTER_PACKAGES", boundaries.HTTP_ADAPTER_PACKAGES, None),
    ]


def _qualnames(tree: ast.Module) -> set[str]:
    names: set[str] = set()

    def visit(body: list[ast.stmt], prefix: str) -> None:
        for node in body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                qualname = f"{prefix}{node.name}"
                names.add(qualname)
                if isinstance(node, ast.ClassDef):
                    visit(node.body, f"{qualname}.")

    visit(tree.body, "")
    return names


def _entry_miss(entry: Entry, sources: dict[str, str]) -> str | None:
    if entry.path.endswith("/"):
        if any(path.startswith(entry.path) for path in sources):
            return None
        return f"{entry.path} has no production Python"
    source = sources.get(entry.path)
    if source is None:
        return f"{entry.path} does not exist"
    if entry.qualname is not None:
        try:
            defined = _qualnames(ast.parse(source))
        except SyntaxError:
            return None
        if entry.qualname not in defined:
            return f"{entry.qualname} is not defined in {entry.path}"
    if entry.exempts is not None and not any(
        f.code == entry.exempts for f in check_source(source, _PROBE_RELPATH)
    ):
        return f"{entry.path} no longer needs the {entry.exempts} exemption"
    return None


def check_allowlist_entries(root: Path, entries: Iterable[Entry]) -> list[Finding]:
    """A finding for each entry whose file or function is gone or unused."""
    sources = {
        path.relative_to(root).as_posix(): path.read_text(encoding="utf-8")
        for path in iter_production_python(root)
    }
    findings: list[Finding] = []
    for entry in entries:
        miss = _entry_miss(entry, sources)
        if miss is not None:
            findings.append(
                Finding(
                    "INV-ALLOWLIST-001",
                    BOUNDARIES_RELPATH,
                    entry.line,
                    f"{entry.source}: {miss}. Delete the entry with the code it named",
                )
            )
    return findings


def check_allowlists(root: Path = REPO_ROOT) -> list[Finding]:
    return check_allowlist_entries(root, boundary_entries())
