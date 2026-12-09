"""Research Projects: the client half, and its parity with the server."""
import pathlib
import re
import subprocess
import unittest

from backend.domain.projects import rules
from backend.sync import envelope

ROOT = pathlib.Path(__file__).resolve().parents[1]
FRONTEND = ROOT / 'frontend' / 'js'

FAMILIES = {
    'CREATE_PROJECT', 'SET_PROJECT_FIELDS', 'DELETE_PROJECT',
    'CREATE_PROJECT_QUESTION', 'SET_PROJECT_QUESTION_FIELDS', 'MOVE_PROJECT_QUESTION', 'DELETE_PROJECT_QUESTION',
    'CREATE_PROJECT_LINK', 'SET_PROJECT_LINK_FIELDS', 'MOVE_PROJECT_LINK', 'DELETE_PROJECT_LINK',
}


def block(source, start, end):
    at = source.index(start)
    return source[at: source.index(end, at)]


def js_list(source, name):
    return re.findall(r"'([a-z_]+)'", block(source, 'const %s = ' % name, ']'))


class ProjectSyncFrontendTests(unittest.TestCase):
    def setUp(self):
        self.store = (FRONTEND / 'local-store.js').read_text()
        self.state = (FRONTEND / 'project-state.js').read_text()

    def test_runtime_selftests(self):
        for runner, passed in (('run_project_sync_selftest.js', 'project checks passed'),
                               ('run_project_ack_order_selftest.js', 'ACK ordering checks passed')):
            with self.subTest(runner=runner):
                proc = subprocess.run(['node', str(ROOT / 'tests' / 'browser' / runner)],
                                      cwd=ROOT, capture_output=True, text=True, timeout=300)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertIn(passed, proc.stdout)

    def test_every_family_is_registered_on_both_sides(self):
        server = {name for name in envelope.supported_operations() if '_PROJECT' in name}
        self.assertEqual(server, FAMILIES)
        runtime = (FRONTEND / 'sync-runtime.js').read_text()
        diagnostics = (FRONTEND / 'sync-diagnostics.js').read_text()
        registered = dict(re.findall(r'\b([A-Z_]*_PROJECT[A-Z_]*): root\.(prksProject\w+),', runtime))
        # A record the server refused to create, or a refused move, cannot take what waits for it.
        self.assertEqual(registered, {
            family: 'prksProjectCreateSyncHandler' if family.startswith('CREATE_')
            else 'prksProjectMoveSyncHandler' if family == 'MOVE_PROJECT_LINK' else 'prksProjectSyncHandler'
            for family in FAMILIES})
        for family in sorted(FAMILIES):
            with self.subTest(family=family):
                self.assertTrue("'%s'" % family in self.store)
                self.assertTrue("'%s'" % family in diagnostics)
                self.assertTrue("'%s'" % family in self.state)

    def test_the_two_sides_accept_the_same_choices(self):
        self.assertEqual(tuple(js_list(self.store, 'PROJECT_STATES')), rules.PROJECT_STATES)
        self.assertEqual(tuple(js_list(self.store, 'QUESTION_KINDS')), rules.QUESTION_KINDS)
        self.assertEqual(tuple(js_list(self.store, 'QUESTION_STATES')), rules.QUESTION_STATES)
        self.assertEqual(tuple(js_list(self.store, 'LINK_ROLES')), rules.LINK_ROLES)
        targets = block(self.store, 'const LINK_TARGET_CREATES = ', '});')
        self.assertEqual(sorted(re.findall(r'(\w+): \[', targets)), sorted(rules.TARGET_TYPES))

    def test_the_two_sides_edit_the_same_fields(self):
        fields = block(self.store, 'const PROJECT_RECORD_FIELDS = ', '\n        });')
        rows = dict(re.findall(r"'?(project(?:-question|-link)?)'?: Object\.freeze\(\{(.*?)\}\)", fields, re.S))
        names = {kind: sorted(re.findall(r'(\w+):', body)) for kind, body in rows.items()}
        self.assertEqual(names, {
            'project': sorted(rules.PROJECT_FIELDS),
            # A move carries the parent: no Save does.
            'project-question': sorted(set(rules.QUESTION_FIELDS) - {'parent_question_id'}),
            'project-link': sorted(rules.LINK_FIELDS),
        })

    def test_construction_mints_permanent_distributed_ids(self):
        for prefix, function in (('RP', 'createProject'), ('RQ', 'createProjectQuestion'), ('RL', 'queueProjectLinkIn')):
            with self.subTest(function=function):
                body = block(self.store, 'function %s(' % function, '\n        /**')
                self.assertIn("generateEntityId('%s', uuid)" % prefix, body)

    def test_the_page_loads_the_state_module_before_the_runtime(self):
        index = (ROOT / 'frontend' / 'index.html').read_text()
        self.assertLess(index.index('/js/project-state.js'), index.index('/js/sync-runtime.js'))


if __name__ == '__main__':
    unittest.main()
