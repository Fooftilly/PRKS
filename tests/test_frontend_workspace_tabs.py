"""Structural + Node regressions for stacked workspace tabs."""
import os
import re
import shutil
import subprocess
import unittest


_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_INDEX = os.path.join(_FRONTEND, "index.html")
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_workspace_tabs_selftest.js")
_TAB_STATUS_WARM_RUNNER = os.path.join(
    _PROJECT_DIR, "tests", "browser", "run_workspace_tab_status_warm_selftest.js"
)
_TREE_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_workspace_tree_selftest.js")
_PERSIST_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_workspace_persistence_selftest.js")
_DRAG_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_workspace_drag_selftest.js")

_HASH_ASSIGN_RE = re.compile(r"(?:window\.)?location\.hash\s*=(?!=)")
_WINDOW_OPEN_RE = re.compile(r"\b(?:window|globalThis|self)\s*\??\.\s*open\s*(?:\?\.\s*)?\(")

_LOW_LEVEL_HASH_FILES = {
    os.path.join(_FRONTEND, "js", "navigation.js"),
    os.path.join(_FRONTEND, "js", "workspace-tabs.js"),
    os.path.join(_FRONTEND, "js", "app.js"),
}


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def _frontend_js_files():
    root = os.path.join(_FRONTEND, "js")
    out = []
    for dirpath, _dirnames, filenames in os.walk(root):
        for name in filenames:
            if name.endswith(".js"):
                out.append(os.path.join(dirpath, name))
    out.sort()
    return out


def _vue_source_files():
    root = os.path.join(_PROJECT_DIR, "frontend-app", "src")
    out = []
    for dirpath, _dirnames, filenames in os.walk(root):
        if "test-support" in dirpath:
            continue
        for name in filenames:
            if name.endswith((".ts", ".vue")) and ".test." not in name and ".stories." not in name:
                out.append(os.path.join(dirpath, name))
    out.sort()
    return out


def _line_at(src: str, index: int) -> str:
    start = src.rfind("\n", 0, index) + 1
    end = src.find("\n", index)
    if end < 0:
        end = len(src)
    return src[start:end]


class FrontendWorkspaceTabsTests(unittest.TestCase):
    def test_workspace_module_load_order(self):
        html = _read(_INDEX)
        nav_at = html.find('src="/js/navigation.js"')
        ws_at = html.find('src="/js/workspace-tabs.js"')
        tc_at = html.find('src="/js/tab-context.js"')
        hosts_at = html.find('src="/js/workspace-hosts.js"')
        model_at = html.find('src="/js/workspace-model.js"')
        tree_at = html.find('src="/js/workspace-tree.js"')
        persist_at = html.find('src="/js/workspace-persistence.js"')
        tiling_at = html.find('src="/js/workspace-tiling.js"')
        split_at = html.find('src="/js/workspace-split.js"')
        menu_at = html.find('src="/js/workspace-tab-menu.js"')
        drag_at = html.find('src="/js/workspace-drag.js"')
        coord_at = html.find('src="/js/request-coordinator.js"')
        api_at = html.find('src="/js/api.js"')
        app_at = html.find('src="/js/app.js"')
        self.assertNotEqual(nav_at, -1)
        self.assertNotEqual(hosts_at, -1)
        self.assertNotEqual(model_at, -1)
        self.assertNotEqual(ws_at, -1)
        self.assertNotEqual(tree_at, -1)
        self.assertNotEqual(persist_at, -1)
        self.assertNotEqual(tiling_at, -1)
        self.assertNotEqual(split_at, -1)
        self.assertNotEqual(menu_at, -1)
        self.assertNotEqual(drag_at, -1)
        self.assertNotEqual(coord_at, -1)
        self.assertNotEqual(api_at, -1)
        self.assertNotEqual(app_at, -1)
        # Module load-order contract: workspace-tabs, workspace-tree/tiling, workspace-split,
        # workspace-tab-menu, workspace-drag, ..., app. Drag orchestrates the other workspace
        # modules' canonical/DOM APIs, so it must load after all of them and before app.js wires
        # up initialization.
        self.assertLess(nav_at, ws_at)
        self.assertLess(hosts_at, ws_at)
        self.assertLess(model_at, tree_at)
        self.assertLess(ws_at, tc_at)
        self.assertLess(tree_at, persist_at)
        self.assertLess(persist_at, ws_at)
        self.assertLess(tree_at, ws_at)
        self.assertLess(tc_at, tiling_at)
        self.assertLess(tiling_at, split_at)
        self.assertLess(split_at, menu_at)
        self.assertLess(menu_at, drag_at)
        self.assertLess(drag_at, app_at)
        self.assertLess(tiling_at, app_at)
        self.assertLess(ws_at, app_at)
        self.assertLess(coord_at, api_at)
        self.assertLess(api_at, app_at)

    def test_no_window_open(self):
        leftovers = []
        for path in _frontend_js_files() + _vue_source_files():
            src = _read(path)
            if _WINDOW_OPEN_RE.search(src):
                leftovers.append(os.path.relpath(path, _PROJECT_DIR))
        self.assertEqual(leftovers, [], leftovers)

    def test_feature_files_do_not_assign_location_hash(self):
        leftovers = []
        for path in _frontend_js_files() + _vue_source_files():
            if path in _LOW_LEVEL_HASH_FILES:
                continue
            src = _read(path)
            for match in _HASH_ASSIGN_RE.finditer(src):
                line = _line_at(src, match.start()).strip()
                leftovers.append("%s: %s" % (os.path.relpath(path, _PROJECT_DIR), line))
        self.assertEqual(
            leftovers,
            [],
            "feature files must not assign location.hash:\n" + "\n".join(leftovers),
        )

    def test_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for workspace tab tests"
        proc = subprocess.run(
            [node, _RUNNER],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn("passed", proc.stdout)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_tab_status_recognizes_warm_suspended_contexts(self):
        """Warm-suspended tabs (mounted=false, suspended=true) must keep showing
        saving/error status; cold-parked and destroyed contexts must not."""
        node = shutil.which("node")
        assert node is not None, "node is required for workspace tab tests"
        self.assertTrue(os.path.isfile(_TAB_STATUS_WARM_RUNNER))
        proc = subprocess.run(
            [node, _TAB_STATUS_WARM_RUNNER],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn("passed", proc.stdout)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_tree_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for workspace tree tests"
        proc = subprocess.run(
            [node, _TREE_RUNNER],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn("passed", proc.stdout)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_workspace_model_differential_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for workspace model tests"
        runner = os.path.join(
            _PROJECT_DIR, "tests", "browser", "run_workspace_model_differential_selftest.js"
        )
        self.assertTrue(os.path.isfile(runner))
        proc = subprocess.run(
            [node, runner],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn("passed", proc.stdout)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_workspace_persistence_model_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for workspace persistence tests"
        runner = os.path.join(_PROJECT_DIR, "tests", "browser", "run_workspace_persistence_model_selftest.js")
        self.assertTrue(os.path.isfile(runner))
        proc = subprocess.run(
            [node, runner],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_named_workspace_pages_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for workspace persistence tests"
        runner = os.path.join(_PROJECT_DIR, "tests", "browser", "run_workspace_named_selftest.js")
        self.assertTrue(os.path.isfile(runner))
        proc = subprocess.run(
            [node, runner],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_workspace_projection_subscription_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for workspace projection tests"
        runner = os.path.join(_PROJECT_DIR, "tests", "browser", "run_workspace_projection_selftest.js")
        self.assertTrue(os.path.isfile(runner))
        proc = subprocess.run(
            [node, runner],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn("0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_only_the_persistence_module_stores_the_workspace(self):
        for name in (
            "workspace-model.js",
            "workspace-hosts.js",
            "workspace-tabs.js",
            "workspace-tree.js",
            "workspace-tiling.js",
            "workspace-split.js",
            "workspace-drag.js",
            "workspace-tab-menu.js",
            "tab-context.js",
        ):
            src = _read(os.path.join(_FRONTEND, "js", name))
            self.assertNotIn("localStorage", src, name)
            self.assertNotIn("sessionStorage", src, name)
            self.assertNotIn("indexedDB", src, name)

    def test_persistence_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for workspace persistence tests"
        proc = subprocess.run(
            [node, _PERSIST_RUNNER],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn("passed", proc.stdout)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_tiling_observer_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for workspace tiling tests"
        runner = os.path.join(_PROJECT_DIR, "tests", "browser", "run_workspace_tiling_selftest.js")
        proc = subprocess.run(
            [node, runner],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_drag_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for workspace drag tests"
        proc = subprocess.run(
            [node, _DRAG_RUNNER],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn("passed", proc.stdout)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_tiling_recursive_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for workspace tiling tests"
        runner = os.path.join(_PROJECT_DIR, "tests", "browser", "run_workspace_tiling_recursive_selftest.js")
        self.assertTrue(os.path.isfile(runner))
        proc = subprocess.run(
            [node, runner],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)


if __name__ == "__main__":
    unittest.main()
