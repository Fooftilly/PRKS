"""ACK reconcilers keep the row while a required cache write fails (#1509)."""
import pathlib
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


class AckProjectionWriteTests(unittest.TestCase):
    def test_failed_projection_write_keeps_the_row(self):
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_ack_projection_write_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('ACK projection write cases passed', proc.stdout)


if __name__ == '__main__':
    unittest.main()
