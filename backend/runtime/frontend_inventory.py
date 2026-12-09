"""The file inventory of a packaged frontend.

A distribution (the runtime image, the runnable release archive, the packaged
E2E checkout) has no source build stamp. Its ``frontend/`` holds
``DISTRIBUTION.json``: the sha256 of every other file. The inventory marks the
directory as a distribution and lets the server check it without Node.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

INVENTORY = "DISTRIBUTION.json"
SCHEMA = 1


def files(frontend: Path) -> dict[str, str]:
    """The sha256 of every file under ``frontend`` except the inventory."""
    found: dict[str, str] = {}
    for path in sorted(frontend.rglob("*")):
        rel = path.relative_to(frontend).as_posix()
        if rel != INVENTORY and path.is_file():
            found[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
    return found


def write(frontend: Path) -> None:
    text = json.dumps({"schema": SCHEMA, "files": files(frontend)}, indent=2, sort_keys=True) + "\n"
    (frontend / INVENTORY).write_text(text, encoding="utf-8", newline="\n")


def is_distribution(frontend: Path) -> bool:
    return (frontend / INVENTORY).exists()


def problems(frontend: Path) -> list[str]:
    """Every way ``frontend`` differs from its inventory (empty when complete)."""
    try:
        inventory = json.loads((frontend / INVENTORY).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return [f"unreadable: {INVENTORY}"]
    if not isinstance(inventory, dict) or inventory.get("schema") != SCHEMA:
        return [f"unreadable: {INVENTORY}"]
    listed = inventory.get("files")
    if not isinstance(listed, dict) or not listed:
        return [f"unreadable: {INVENTORY}"]
    actual = files(frontend)
    found = [f"missing: {rel}" for rel in sorted(listed.keys() - actual.keys())]
    found += [f"changed: {rel}" for rel in sorted(listed.keys() & actual.keys()) if listed[rel] != actual[rel]]
    found += [f"extra: {rel}" for rel in sorted(actual.keys() - listed.keys())]
    return found
