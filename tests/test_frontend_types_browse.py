"""File types browse model: grouping stays in the classic helper Vue paints."""
import os
import shutil
import subprocess
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_types_browse_selftest.js")


class FrontendTypesBrowseTests(unittest.TestCase):
    def test_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for the types browse model"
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


if __name__ == "__main__":
    unittest.main()
