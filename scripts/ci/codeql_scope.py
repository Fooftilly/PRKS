"""Name the CodeQL languages that a pull request cannot affect.

Prints a JSON list of matrix languages to skip. A language is skipped only
when CodeQL's extractor for it reads none of the changed files. Every doubt
analyses: a file type that :data:`UNREAD` does not name, or an empty or
unreadable diff. Old and new paths both count, so a rename or delete of a
source file analyses its language.

The workflow runs this file from the pull request base, never from the pull
request itself: a pull request cannot narrow its own scope. Scheduled and
manual runs analyse every language.

Usage::

    python3 -I scripts/ci/codeql_scope.py --base <40-hex event base SHA>
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Iterable
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.ci.deploy_scope import changed_paths  # noqa: E402
from scripts.ci.docs_only import effective_base  # noqa: E402

_SHA = re.compile(r"[0-9a-fA-F]{40}\Z")
_NEVER_READ = frozenset({".md", ".css", ".sql", ".png", ".svg", ".pdf", ".woff2", ".txt", ".toml", ".sh"})
_JS = frozenset({".js", ".cjs", ".mjs", ".ts", ".tsx", ".vue"})
# YAML is absent: Actions and JavaScript read it, and codeql.yml itself is YAML.
# The JavaScript extractor also reads JSON and HTML.
UNREAD: dict[str, frozenset[str]] = {
    "python": _NEVER_READ | _JS | {".json"},
    "javascript-typescript": _NEVER_READ | {".py"},
    "actions": _NEVER_READ | _JS | {".json", ".html", ".py"},
}


def skipped_languages(paths: Iterable[str]) -> list[str]:
    suffixes = {PurePosixPath(path).suffix for path in paths}
    return [language for language, unread in UNREAD.items() if suffixes and suffixes <= unread]


def decide(root: Path, base: str) -> list[str]:
    if not _SHA.fullmatch(base):
        return []
    return skipped_languages(changed_paths(root, effective_base(root, base)) or ())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    args = parser.parse_args(argv)
    print(json.dumps(decide(Path.cwd(), args.base)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
