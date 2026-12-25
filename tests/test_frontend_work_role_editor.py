"""Work role controls stay on the durable API and refuse a replaced owner."""
import subprocess
import unittest
from pathlib import Path

_PROJECT = Path(__file__).resolve().parents[1]


class WorkRoleEditorContractTests(unittest.TestCase):
    def test_runtime_owner_and_paint(self):
        proc = subprocess.run(
            ["node", str(_PROJECT / "tests" / "browser" / "run_work_role_editor_selftest.js")],
            cwd=_PROJECT,
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)


if __name__ == "__main__":
    unittest.main()
