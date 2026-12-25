"""Structural + Node regressions for hash-route navigation."""
import os
import shutil
import subprocess
import unittest


_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_INDEX = os.path.join(_FRONTEND, "index.html")
_SELFTEST = os.path.join(_PROJECT_DIR, "tests", "browser", "navigation_selftest.js")
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_navigation_selftest.js")
_MISSING_LEAVE_RUNNER = os.path.join(
    _PROJECT_DIR, "tests", "browser", "run_missing_tab_leave_selftest.js"
)
_BACK_LOCALE_RUNNER = os.path.join(
    _PROJECT_DIR, "tests", "browser", "run_contextual_back_locale_selftest.js"
)
_FIXTURE = os.path.join(_PROJECT_DIR, "tests", "browser", "navigation.html")


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class FrontendNavigationTests(unittest.TestCase):
    def test_navigation_module_loads_before_app(self):
        html = _read(_INDEX)
        nav_at = html.find('src="/js/navigation.js"')
        app_at = html.find('src="/js/app.js"')
        self.assertNotEqual(nav_at, -1)
        self.assertNotEqual(app_at, -1)
        self.assertLess(nav_at, app_at)

    def test_fixture_loads_production_navigation(self):
        html = _read(_FIXTURE)
        self.assertIn("/frontend/js/navigation.js", html)
        self.assertIn("/tests/browser/navigation_selftest.js", html)
        self.assertTrue(os.path.isfile(_SELFTEST))

    def test_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for navigation parser tests"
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

    def test_missing_tab_leave_script_cancels_direct_route(self):
        node = shutil.which("node")
        assert node is not None, "node is required for the missing leave-script test"
        proc = subprocess.run(
            [node, _MISSING_LEAVE_RUNNER],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_mounted_back_link_follows_the_language(self):
        node = shutil.which("node")
        assert node is not None, "node is required for the Back label test"
        proc = subprocess.run(
            [node, _BACK_LOCALE_RUNNER],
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
