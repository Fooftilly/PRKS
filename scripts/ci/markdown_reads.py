"""Fail the unit suite when it opens Markdown that the docs-only scope skips.

The docs-only classifier skips full CI for any Markdown file outside its read
sets. A test that opens such a file would then miss changes to it, so the unit
runner records every repository Markdown file it opens.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

from scripts.build_frontend import build_outputs
from scripts.ci.docs_only import is_approved_markdown

_WIKI_LINK_TEST = os.path.join("tests", "test_wiki_source_links.py")


def _published_wiki_page(relative: str) -> bool:
    parts = relative.split("/")
    return len(parts) == 3 and parts[:2] == ["docs", "wiki"] and parts[2] != "README.md"


def _exempt(relative: str) -> bool:
    """A copy, or a wiki link check the docs validator repeats on docs-only PRs."""
    wiki = _published_wiki_page(relative)
    frame = sys._getframe(2)
    while frame is not None:
        code = frame.f_code
        if code.co_name == "copyfile" and os.path.basename(code.co_filename) == "shutil.py":
            return True
        if wiki and code.co_filename.endswith(_WIKI_LINK_TEST):
            return True
        frame = frame.f_back
    return False


_watchers: list[tuple[str, set[str]]] = []
_busy = False


def _hook(event: str, args: tuple) -> None:
    global _busy
    if event != "open" or _busy or not args or not isinstance(args[0], (str, os.PathLike)):
        return
    target = os.fspath(args[0])
    if not isinstance(target, str) or not target.endswith(".md"):
        return
    _busy = True
    try:
        full = os.path.abspath(target)
        for prefix, opened in _watchers:
            if full.startswith(prefix):
                relative = full[len(prefix):].replace(os.sep, "/")
                if not _exempt(relative):
                    opened.add(relative)
    finally:
        _busy = False


def watch(root: str) -> set[str]:
    """Record repository Markdown opened from now on in this process."""
    if not _watchers:
        # An audit hook cannot be removed, so one hook serves every watcher.
        sys.addaudithook(_hook)
    opened: set[str] = set()
    _watchers.append((os.path.abspath(root) + os.sep, opened))
    return opened


def skipped_reads(root: str, opened: set[str]) -> list[str]:
    """Opened files that a docs-only PR would change without running the suite.

    Frontend build outputs are not reported: a PR cannot change them, and
    their sources are not docs-only.
    """
    generated = build_outputs()
    return sorted(
        path for path in opened
        if is_approved_markdown(path)
        and not any(path == output or path.startswith(output + "/") for output in generated)
        and Path(root, path).is_file()
    )
