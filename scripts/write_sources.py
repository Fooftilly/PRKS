#!/usr/bin/env python3
"""Write (or ``--check``) the browser's copy of the rules for addresses and numbers.

The server owns them: ``backend/domain/sources/registry.py`` for the outside
sources (``docs/sources.md``) and ``backend/domain/identifiers/schemes.json``
for the identifiers. Run this after a change of either.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Callable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

GENERATED = ROOT / "frontend-app" / "src" / "domain" / "generated"


def _sources() -> str:
    from backend.domain.sources.registry import SOURCES

    rules = json.dumps([source.rules() for source in SOURCES.values()], indent=2)
    return ("// Written by scripts/write_sources.py from backend/domain/sources. Do not edit.\n"
            "import type { SourceRules } from '../sources'\n\n"
            f"export const SOURCES: readonly SourceRules[] = {rules}\n")


def _identifier_schemes() -> str:
    from backend.domain.identifiers.schemes import rules

    data = json.dumps([{name: value for name, value in rule.items() if name != "docs"} for rule in rules()], indent=2)
    return ("// Written by scripts/write_sources.py from backend/domain/identifiers/schemes.json. Do not edit.\n"
            f"export const SCHEMES = {data} as const\n")


ARTIFACTS: dict[Path, Callable[[], str]] = {
    GENERATED / "sources.ts": _sources,
    GENERATED / "identifier-schemes.ts": _identifier_schemes,
}


def stale() -> list[Path]:
    """The checked-in files that differ from the rules of the server."""
    return [path for path, render in ARTIFACTS.items() if not path.is_file() or path.read_text(encoding="utf-8") != render()]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Write or check the browser's copy of the rules for addresses.")
    parser.add_argument("--check", action="store_true", help="fail when a checked-in file differs")
    args = parser.parse_args(argv)
    if args.check:
        for path in stale():
            print(f"{path.relative_to(ROOT)} is stale: run python scripts/write_sources.py", file=sys.stderr)
        return 1 if stale() else 0
    GENERATED.mkdir(parents=True, exist_ok=True)
    for path, render in ARTIFACTS.items():
        path.write_text(render(), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
