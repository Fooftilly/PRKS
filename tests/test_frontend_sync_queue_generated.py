"""Generated browser sync queue sequences (#1465)."""
import json
import pathlib
import subprocess
import unittest

from backend.sync import protocol

ROOT = pathlib.Path(__file__).resolve().parents[1]
SELFTEST = ROOT / 'tests' / 'browser' / 'run_sync_queue_generated_selftest.js'
# The server double decides revisions itself, and no sequence edits a parent.
NOT_GENERATED = {'REVISION_CONFLICT', 'FUTURE_REVISION', 'PARENT_NOT_FOUND', 'PARENT_CYCLE'}


class GeneratedSyncQueueTests(unittest.TestCase):
    def test_generated_sequences(self):
        proc = subprocess.run(
            ['node', str(SELFTEST)],
            cwd=ROOT, capture_output=True, text=True, timeout=180)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('generated sync queue sequences passed', proc.stdout)

    def test_final_refusals_are_the_declared_ones(self):
        """The sequences meet every refusal that the server declares for their operations."""
        proc = subprocess.run(['node', str(SELFTEST), '--final-refusals'],
                              cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        generated = json.loads(proc.stdout)
        self.assertGreater(len(generated), 10)
        for operation, codes in generated.items():
            with self.subTest(operation=operation):
                self.assertEqual(set(codes), protocol.refusals(operation) - NOT_GENERATED)


if __name__ == '__main__':
    unittest.main()
