"""The Work delete confirmation states the Passages the delete removes."""
import os
import shutil
import subprocess
import unittest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_TEST = os.path.join(_ROOT, "tests", "browser", "run_work_delete_confirm_selftest.js")


class WorkDeleteConfirmTests(unittest.TestCase):
    def test_browser_code_in_node(self):
        node = shutil.which("node")
        assert node is not None, "Node is required for Work delete confirmation tests"
        result = subprocess.run(
            [node, _TEST],
            cwd=_ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        self.assertIn("10 passed, 0 failed", result.stdout)


if __name__ == "__main__":
    unittest.main()
