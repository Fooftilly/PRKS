"""Bulk work selection: script order and Node selftest."""
import os
import shutil
import subprocess
import unittest


_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_INDEX = os.path.join(_FRONTEND, "index.html")
_SEL = os.path.join(_FRONTEND, "js", "work-selection.js")
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_work_selection_selftest.js")


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class FrontendWorkSelectionTests(unittest.TestCase):
    def test_selection_module_loads_before_app(self):
        html = _read(_INDEX)
        sel_at = html.find('src="/js/work-selection.js"')
        app_at = html.find('src="/js/app.js"')
        cards_at = html.find('src="/js/components/work-cards.js"')
        self.assertNotEqual(sel_at, -1)
        self.assertNotEqual(app_at, -1)
        self.assertLess(cards_at, sel_at)
        self.assertLess(sel_at, app_at)
        self.assertTrue(os.path.isfile(_SEL))

    def test_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for work-selection tests"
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


if __name__ == "__main__":
    unittest.main()
