"""Classic message lookups beside the current and a cached older runtime."""
import pathlib
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


class ClassicI18nTests(unittest.TestCase):
    def test_classic_lookups_survive_a_cached_runtime(self):
        result = subprocess.run(
            ['node', str(ROOT / 'tests/browser/run_classic_cached_runtime_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('0 failed', result.stdout)


if __name__ == '__main__':
    unittest.main()
