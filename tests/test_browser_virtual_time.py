"""The clock that the Node selftests use in place of real waiting."""
import pathlib
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


class VirtualTimeTests(unittest.TestCase):
    def test_timers_fire_in_order_after_all_running_work(self):
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_virtual_time_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('Virtual time checks passed', proc.stdout)


if __name__ == '__main__':
    unittest.main()
