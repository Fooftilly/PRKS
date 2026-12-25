"""Concepts: the client half, and its parity with the server."""
import pathlib
import re
import subprocess
import unittest

from backend.domain.research import concept_rules

ROOT = pathlib.Path(__file__).resolve().parents[1]
FRONTEND = ROOT / 'frontend' / 'js'

def js_string_list(source, name):
    body = source[source.index(name):]
    body = body[: body.index(']')]
    return re.findall(r"'([a-z_]+)'", body)


class ConceptSyncFrontendTests(unittest.TestCase):
    def setUp(self):
        self.store = (FRONTEND / 'local-store.js').read_text()
        self.state = (FRONTEND / 'concept-state.js').read_text()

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

    def test_the_two_sides_synchronize_the_same_fields(self):
        client = js_string_list(self.store, 'const CONCEPT_FIELDS =')
        self.assertEqual(sorted(client), sorted(concept_rules.FIELDS))
        labels = self.state[self.state.index('const LABELS = Object.freeze({'):]
        labels = labels[: labels.index('});')]
        for field in concept_rules.FIELDS:
            with self.subTest(field=field):
                self.assertRegex(labels, r'\b%s:' % field)


if __name__ == '__main__':
    unittest.main()
