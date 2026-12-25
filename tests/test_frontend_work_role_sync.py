"""Work-Person roles on the client: parity with the server's contract."""
import pathlib
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
FRONTEND = ROOT / 'frontend' / 'js'


class WorkRoleSyncFrontendTests(unittest.TestCase):
    def test_runtime_selftests(self):
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_work_role_sync_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=180)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('checks passed', proc.stdout)

    def test_the_overlay_never_decides_the_displayed_credit(self):
        """The precedence rule -- Authors, then author_text, then Editor --
        lives in the card helper. A second copy inside the overlay would drift,
        and the overlay is exactly where a pending change could silently
        reorder it."""
        source = (FRONTEND / 'work-role-state.js').read_text()
        for forbidden in ('author_text', 'Author: ', 'Editor: '):
            self.assertNotIn(forbidden, source, forbidden)
