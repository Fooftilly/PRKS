"""Passages: the client half, and its parity with the server."""
import pathlib
import re
import subprocess
import unittest

from backend.domain.passages import operations, rules
from backend.sync import envelope

ROOT = pathlib.Path(__file__).resolve().parents[1]
FRONTEND = ROOT / 'frontend' / 'js'
FAMILIES = ('CREATE_PASSAGE', 'SET_PASSAGE_FIELDS', 'DELETE_PASSAGE')


class PassageSyncFrontendTests(unittest.TestCase):
    def setUp(self):
        self.store = (FRONTEND / 'local-store.js').read_text()
        self.state = (FRONTEND / 'passage-state.js').read_text()

    def constant(self, name):
        found = re.search(r'const %s = ([0-9_ *]+);' % name, self.store)
        if found is None:
            self.fail(name)
        value = 1
        for factor in found.group(1).split('*'):
            value *= int(factor.strip())
        return value

    def test_runtime_selftests(self):
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_passage_sync_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=180)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('checks passed', proc.stdout)

    def test_every_family_is_registered_on_both_sides(self):
        self.assertTrue(set(FAMILIES) <= set(envelope.supported_operations()))
        runtime = (FRONTEND / 'sync-runtime.js').read_text()
        diagnostics = (FRONTEND / 'sync-diagnostics.js').read_text()
        for family in FAMILIES:
            with self.subTest(family=family):
                self.assertIn("'%s'" % family, self.store)
                self.assertIn('%s:' % family, runtime)
                self.assertIn(family, diagnostics)

    def test_the_store_refuses_what_the_server_rules_refuse(self):
        for name, value in (('PASSAGE_QUOTE_MAX', rules.QUOTE_MAX), ('PASSAGE_CONTEXT_MAX', rules.CONTEXT_MAX),
                            ('PASSAGE_TITLE_MAX', rules.TITLE_MAX), ('PASSAGE_PAGES_MAX', rules.PAGES_MAX),
                            ('PASSAGE_RECTS_MAX', rules.RECTS_MAX),
                            ('PASSAGE_COORDINATE_MAX', int(rules.COORDINATE_MAX)),
                            ('PASSAGE_DETAIL_BYTES_MAX', rules.DETAIL_BYTES_MAX)):
            with self.subTest(name=name):
                self.assertEqual(self.constant(name), value)
        methods = self.store[self.store.index('const PASSAGE_CAPTURE_METHODS ='):]
        methods = re.findall(r"'([a-z_]+)'", methods[: methods.index(']')])
        self.assertEqual(tuple(methods), rules.CAPTURE_METHODS)

    def test_a_capture_sends_the_keys_the_server_takes(self):
        at = self.store.index('function passageEnvelope(')
        body = self.store[at: self.store.index('\n        /**', at)]
        payload = body[body.index('payload = {'): body.index('const labels = {')]
        self.assertEqual(set(re.findall(r'\b([a-z_]+):', payload)), set(operations.CREATE_KEYS))
        for writer in ('function createPassage(', 'function createPassageWithProjectLink('):
            at = self.store.index(writer)
            body = self.store[at: self.store.index('\n        /**', at)]
            self.assertIn("generateEntityId('%s', uuid)" % operations.PREFIX, body, writer)

    def test_every_create_refusal_has_words(self):
        codes = self.state[self.state.index('const CREATE_REFUSALS ='):]
        codes = re.findall(r"'([A-Z_]+)'", codes[: codes.index(']')])
        diagnostics = (FRONTEND / 'sync-diagnostics.js').read_text()
        family = diagnostics[diagnostics.index('passage: Object.freeze({'):]
        family = family[: family.index('})')]
        for code in codes:
            with self.subTest(code=code):
                self.assertRegex(family, r'\b%s:' % code)


if __name__ == '__main__':
    unittest.main()
