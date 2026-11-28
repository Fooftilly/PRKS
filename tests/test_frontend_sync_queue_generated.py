"""Generated browser sync queue sequences (#1465)."""
import pathlib
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


class GeneratedSyncQueueTests(unittest.TestCase):
    def test_generated_sequences(self):
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_sync_queue_generated_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=180)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('generated sync queue sequences passed', proc.stdout)


if __name__ == '__main__':
    unittest.main()
