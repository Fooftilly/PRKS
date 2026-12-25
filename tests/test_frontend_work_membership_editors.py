"""Work tag, folder, and playlist edits recheck the owner before the durable call."""
import subprocess
import unittest
from pathlib import Path

_PROJECT = Path(__file__).resolve().parents[1]


class WorkMembershipEditorContractTests(unittest.TestCase):
    def test_runtime_stale_membership_does_not_write(self):
        proc = subprocess.run(
            ["node", str(_PROJECT / "tests" / "browser" / "run_work_membership_editor_selftest.js")],
            cwd=_PROJECT,
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)


if __name__ == "__main__":
    unittest.main()
