"""Folder hierarchy switcher: script order and Node selftests."""
from __future__ import annotations

import os
import subprocess
import unittest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_INDEX = os.path.join(_ROOT, "frontend", "index.html")
_NAV = os.path.join(_ROOT, "frontend", "js", "folder-hierarchy-nav.js")
_RUNNER = os.path.join(_ROOT, "tests", "browser", "run_folder_hierarchy_nav_selftest.js")
_REFRESH_RUNNER = os.path.join(
    _ROOT, "tests", "browser", "run_folder_hierarchy_refresh_selftest.js"
)
_TAG_OPTIONS_RUNNER = os.path.join(
    _ROOT, "tests", "browser", "run_folder_tag_options_selftest.js"
)
_DELETE_CONFIRM_RUNNER = os.path.join(
    _ROOT, "tests", "browser", "run_folder_delete_confirm_selftest.js"
)


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class FrontendFolderHierarchyNavTests(unittest.TestCase):
    def test_module_loads_before_folders_component(self):
        html = _read(_INDEX)
        nav_at = html.find('src="/js/folder-hierarchy-nav.js"')
        folders_at = html.find('src="/js/components/folders.js"')
        self.assertNotEqual(nav_at, -1)
        self.assertNotEqual(folders_at, -1)
        self.assertLess(nav_at, folders_at)
        self.assertTrue(os.path.isfile(_NAV))

    def test_runtime_selftests(self):
        proc = subprocess.run(
            ["node", _RUNNER],
            cwd=_ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            self.fail(proc.stdout + "\n" + proc.stderr)

    def test_hierarchy_refresh_generation_selftests(self):
        """#161: overlapping same-route live refills must not commit stale topology."""
        self.assertTrue(os.path.isfile(_REFRESH_RUNNER))
        proc = subprocess.run(
            ["node", _REFRESH_RUNNER],
            cwd=_ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            self.fail(proc.stdout + "\n" + proc.stderr)

    def test_pending_create_folder_tag_options_are_local(self):
        """A Folder not yet acknowledged has known, empty Tag options: no 404 read."""
        proc = subprocess.run(
            ["node", _TAG_OPTIONS_RUNNER],
            cwd=_ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            self.fail(proc.stdout + "\n" + proc.stderr)

    def test_delete_confirm_names_reminders_and_tags_node(self):
        proc = subprocess.run(
            ["node", _DELETE_CONFIRM_RUNNER],
            cwd=_ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            self.fail(proc.stdout + "\n" + proc.stderr)


if __name__ == "__main__":
    unittest.main()
