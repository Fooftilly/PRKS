"""Concepts: the client half, and its parity with the server."""
import pathlib
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


class ConceptSyncFrontendTests(unittest.TestCase):
    def test_runtime_selftests(self):
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_concept_sync_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=180)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('checks passed', proc.stdout)

    def test_concept_detail_skips_catalogue_only_without_pending_hierarchy(self):
        """Real app.js fast path preserves parent-intent, conflict and stale guards."""
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' /
                         'run_concept_detail_catalogue_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('catalogue fast-path checks passed', proc.stdout)


if __name__ == '__main__':
    unittest.main()
