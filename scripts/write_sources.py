#!/usr/bin/env python3
"""Write (or ``--check``) the browser's copy of the outside sources' address rules.

``backend/domain/sources/registry.py`` is the one place that has them
(``docs/sources.md``). Run this after a change of a source.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

ARTIFACT = ROOT / "frontend-app" / "src" / "domain" / "generated" / "sources.ts"


def render() -> str:
    from backend.domain.sources.registry import SOURCES

    rules = json.dumps([source.rules() for source in SOURCES.values()], indent=2)
    return ("// Written by scripts/write_sources.py from backend/domain/sources. Do not edit.\n"
            "import type { SourceRules } from '../sources'\n\n"
            f"export const SOURCES: readonly SourceRules[] = {rules}\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Write or check the browser's copy of the source rules.")
    parser.add_argument("--check", action="store_true", help="fail when the checked-in file differs")
    args = parser.parse_args(argv)
    text = render()
    if args.check:
        if not ARTIFACT.is_file() or ARTIFACT.read_text(encoding="utf-8") != text:
            print(f"{ARTIFACT.relative_to(ROOT)} is stale: run python scripts/write_sources.py", file=sys.stderr)
            return 1
        return 0
    ARTIFACT.parent.mkdir(parents=True, exist_ok=True)
    ARTIFACT.write_text(text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
