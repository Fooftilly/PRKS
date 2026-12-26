"""Operation dependencies: ordering, outcome and retention."""
import pathlib
import re
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
FRONTEND = ROOT / 'frontend' / 'js'


class OperationDependencyTests(unittest.TestCase):
    def test_runtime_selftests(self):
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_operation_dependency_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=180)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('checks passed', proc.stdout)

    def test_work_merged_selftests(self):
        # #826: WORK_MERGED settles once for every family and blocks dependents.
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_work_merged_sync_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('work merged sync checks passed', proc.stdout)

    def test_person_merged_selftests(self):
        # #807: PERSON_MERGED settles once as a conflict and blocks dependents.
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_person_merged_sync_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('person merged sync checks passed', proc.stdout)

    def test_refused_create_selftests(self):
        # #370: a refused create leaves every list, and is named where it belongs.
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_refused_create_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('refused create checks passed', proc.stdout)

    def test_claim_lease_selftests(self):
        # #1072: without Web Locks a new tab never recovers a live tab's claim.
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_sync_claim_lease_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('sync claim lease checks passed', proc.stdout)

    def test_turn_selftests(self):
        # #510 #512 #559 #1089: which queued change goes next, and what a stalled answer costs.
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_sync_turns_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('ok aFailingEditDoesNotTakeEveryTurn', proc.stdout)

    def test_the_server_and_client_agree_on_the_refusal_code(self):
        # The envelope refuses malformed dependencies; the ledger in
        # protocol.py refuses unsatisfied ones (UNSATISFIED_DEPENDENCY).
        backend = ''.join((ROOT / 'backend' / 'sync' / name).read_text()
                          for name in ('envelope.py', 'protocol.py'))
        codes = set(re.findall(r'"code": "([A-Z_]+)"', backend))
        runtime = (FRONTEND / 'sync-runtime.js').read_text()
        listed = runtime[runtime.index('const PROTOCOL_ERRORS'):]
        listed = set(re.findall(r"'([A-Z_]+)'", listed[: listed.index(';')]))
        # A code that the coordinator does not know is retried forever.
        dependency = {code for code in codes if 'DEPENDENC' in code}
        self.assertTrue(dependency)
        self.assertLessEqual(dependency, listed)
