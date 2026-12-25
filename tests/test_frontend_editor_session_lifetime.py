"""Editor sessions are non-suspendable owner resources with captured tickets."""
import subprocess
import unittest
from pathlib import Path

_PROJECT = Path(__file__).resolve().parents[1]


class EditorSessionLifetimeContractTests(unittest.TestCase):
    def test_runtime_editor_session_lifetime(self):
        proc = subprocess.run(
            ["node", str(_PROJECT / "tests" / "browser" / "run_editor_session_lifetime_selftest.js")],
            cwd=_PROJECT,
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("checks passed", proc.stdout)
        self.assertIn("0 failed", proc.stdout)


if __name__ == "__main__":
    unittest.main()
