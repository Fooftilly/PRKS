"""A PRKS tree without Git metadata, for tests that run a non-testing start.

``serve``, ``worker`` and ``migrate`` refuse a Git checkout outside ``--testing``
(ASVS 13.4.1). A release archive holds the same files without ``.git``; this
tree links to the checkout's files and copies ``prks_app.py``, so Python puts
the tree, not the checkout, first on ``sys.path``.
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

PROJECT_DIR = Path(__file__).resolve().parents[1]


def install_tree(directory: str | os.PathLike[str]) -> Path:
    """Fill ``directory`` with the tree and return it."""
    tree = Path(directory)
    tree.mkdir(parents=True, exist_ok=True)
    for entry in PROJECT_DIR.iterdir():
        if entry.name in {".git", "prks_app.py", "__pycache__"}:
            continue
        link = tree / entry.name
        if not link.is_symlink():
            link.symlink_to(entry, target_is_directory=entry.is_dir())
    shutil.copy2(PROJECT_DIR / "prks_app.py", tree / "prks_app.py")
    return tree
