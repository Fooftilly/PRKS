"""Folders: the client half, and its parity with the server."""
import pathlib
import re
import subprocess
import unittest

from backend.domain.organization import folder_rules
from backend.sync import envelope

ROOT = pathlib.Path(__file__).resolve().parents[1]
FRONTEND = ROOT / 'frontend' / 'js'


def js_string_list(source, name):
    body = source[source.index(name):]
    body = body[: body.index(']')]
    return re.findall(r"'([a-z_]+)'", body)


class FolderSyncFrontendTests(unittest.TestCase):
    def setUp(self):
        self.store = (FRONTEND / 'local-store.js').read_text()
        self.state = (FRONTEND / 'folder-state.js').read_text()

    def test_runtime_selftests(self):
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_folder_sync_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=180)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('checks passed', proc.stdout)

    def test_private_note_save_contract_selftests(self):
        """Folder Reminders recovery (#534) needs each save to name its exact
        row and an acknowledgement it can match to one row and one text."""
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_folder_private_note_save_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=180)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('folder private-note save checks passed', proc.stdout)

    def test_private_notes_limit_and_canonical_form_match_the_server(self):
        self.assertIn('const MAX_FOLDER_TEXT_BYTES = %d;' % folder_rules.MAX_TEXT_BYTES, self.state)
        backend = (ROOT / 'backend' / 'domain' / 'organization' / 'folder_rules.py').read_text()
        self.assertIn('text = ("" if value is None else str(value)).strip()', backend)
        runtime = (FRONTEND / 'offline-runtime.js').read_text()
        at = runtime.index('async function reconcileFolderField(')
        body = runtime[at: runtime.index('\n        /**', at)]
        # ACKs for all non-pointer fields use one canonicalizer, not only
        # private notes; parent IDs retain pointer semantics.
        self.assertIn("field !== 'parent_id'", body)
        self.assertIn("field === 'parent_id' ? (raw || null)", body)
        self.assertIn("typeof root.prksCanonicalFolderFieldValue !== 'function'", body)
        self.assertIn('root.prksCanonicalFolderFieldValue(field, raw)', body)
        self.assertNotIn("field === 'private_notes' &&", body)

    def test_canonical_form_and_byte_limit_agree_with_the_server_for_every_character(self):
        """The client states what the server stores (an acknowledgement's
        `stored`, the cached body) and refuses what it would refuse. Python's
        `str.strip()` and JavaScript's `trim()` drop different characters, so
        both sides are run on the same inputs."""
        samples = [
            '\ufeffmemo', 'memo\u0085', '\u001cmemo\u001f', ' \u3000memo\u2029 ', '\u200bmemo\u200b',
            '', '   ', 'a' * 4000, 'a' * 4001, '\u00e9' * 2000, '\u00e9' * 2000 + 'a',
            '\u00e9' * 2000 + ' \u0085\u001f', '\ufeff' + 'a' * 3998, ' \u0085' + 'a' * 4000 + '\u3000',
        ]
        script = r"""
            require('./frontend/js/folder-state.js');
            const canonical = globalThis.prksCanonicalFolderFieldValue;
            const limit = globalThis.PRKS_MAX_FOLDER_TEXT_BYTES;
            const bytes = (t) => new TextEncoder().encode(t).length;
            const input = JSON.parse(require('fs').readFileSync(0).toString('utf8'));
            const stripped = [];
            for (let cp = 0; cp <= 0x10ffff; cp++) {
                if (cp >= 0xd800 && cp <= 0xdfff) continue;
                const ch = String.fromCodePoint(cp);
                if (canonical('private_notes', ch + 'x' + ch) === 'x') stripped.push(cp);
            }
            process.stdout.write(JSON.stringify({
                stripped,
                samples: input.map((t) => {
                    const c = canonical('private_notes', t);
                    return { canonical: c, tooLong: bytes(c) > limit };
                }),
            }));
        """
        import json
        proc = subprocess.run(['node', '-e', script], cwd=ROOT, input=json.dumps(samples),
                              capture_output=True, text=True, timeout=180)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        server_space = [cp for cp in range(0x110000)
                        if not 0xd800 <= cp <= 0xdfff and folder_rules.canonical_wire('private_notes', chr(cp) + 'x' + chr(cp)) == 'x']
        self.assertEqual(out['stripped'], server_space)
        for text, client in zip(samples, out['samples']):
            with self.subTest(text=text[:12], length=len(text)):
                self.assertEqual(client['canonical'], folder_rules.canonical_wire('private_notes', text))
                try:
                    folder_rules.validate_field_value('private_notes', text)
                    refused = False
                except folder_rules.FolderRuleError:
                    refused = True
                self.assertEqual(client['tooLong'], refused)

    def test_the_two_sides_synchronize_the_same_fields(self):
        client = js_string_list(self.store, 'const FOLDER_FIELDS =')
        self.assertEqual(sorted(client), sorted(folder_rules.FIELDS))
        labels = self.state[self.state.index('const LABELS = Object.freeze({'):]
        labels = labels[: labels.index('});')]
        for field in folder_rules.FIELDS:
            with self.subTest(field=field):
                self.assertRegex(labels, r'\b%s:' % field)

    def test_every_family_is_registered_on_both_sides(self):
        families = {'CREATE_FOLDER', 'SET_FOLDER_FIELD', 'DELETE_FOLDER', 'SET_WORK_FOLDER'}
        self.assertTrue(families <= set(envelope.supported_operations()))
        runtime = (FRONTEND / 'sync-runtime.js').read_text()
        diagnostics = (FRONTEND / 'sync-diagnostics.js').read_text()
        for family in families:
            with self.subTest(family=family):
                self.assertIn("'%s'" % family, self.store)
                self.assertIn('%s:' % family, runtime)
                self.assertIn(family, diagnostics)

    def test_construction_mints_a_permanent_distributed_id(self):
        at = self.store.index('function createFolder(')
        body = self.store[at: self.store.index('\n        /**', at)]
        self.assertIn("generateEntityId('F', uuid)", body)
        self.assertIn('base_revision: null', body)
        self.assertIn('is_distributed(op["entity_id"], "F")',
                      (ROOT / 'backend' / 'domain' / 'organization' / 'folder_rules.py').read_text())

    def test_moving_a_folder_is_a_field_not_a_structure(self):
        """The hierarchy is a parent pointer on ONE row, so a move changes one
        value. Modelling it as an aggregate would make an unrelated rename
        conflict with it."""
        self.assertIn('parent_id', folder_rules.FIELDS)
        self.assertEqual(folder_rules.FIELD_SCOPE_TYPE, 'folder-field')
        backend = (ROOT / 'backend' / 'domain' / 'organization' / 'folders.py').read_text()
        at = backend.index('\ndef set_field(')
        body = backend[at: backend.index('\ndef ', at + 5)]
        self.assertIn('_assert_parent_usable(scope, folder_id, desired)', body)
        # A title is unique WITHIN its parent, so a move can collide exactly as
        # a rename can -- both fields are judged together.
        self.assertIn('_assert_title_free(', body)

    def test_a_works_folder_is_a_scalar_on_the_work(self):
        """A Work is in at most one folder, so filing, moving and clearing are
        one operation with different values -- not membership of a set."""
        self.assertEqual(folder_rules.WORK_SCOPE_TYPE, 'work-folder')
        at = self.store.index('function setWorkFolder(')
        body = self.store[at: self.store.index('\n        /**', at)]
        self.assertIn('base_revision: observed.revision', body)
        self.assertIn("if (desired === observed.folder_id) { setResult(null); return; }", body)
        api = (FRONTEND / 'api.js').read_text()
        # Both historical wrapper names reach the one family.
        for fn in ('async function addWorkToFolder(', 'async function patchWorkFolder('):
            at = api.index(fn)
            self.assertIn('prksFileWorkInFolder(', api[at: api.index('\n}', at)])

    def test_deletion_cancels_only_what_was_never_sent(self):
        at = self.store.index('function deleteFolder(')
        body = self.store[at: self.store.index('\n        /**', at)]
        self.assertIn('base_revision: null', body)
        self.assertIn('const neverSent =', body)
        self.assertIn('depends_on: waitFor', body)
        # A file filed INTO the folder counts as naming it: the deletion would
        # fail otherwise, because a folder holding files is protected.
        at = self.store.index('function operationsNamingFolder(')
        self.assertIn("row.operation === 'SET_WORK_FOLDER'",
                      self.store[at: self.store.index('\n    }', at)])

    def test_the_empty_only_rule_stays_canonical(self):
        backend = (ROOT / 'backend' / 'domain' / 'organization' / 'folders.py').read_text()
        at = backend.index('\ndef delete(')
        body = backend[at: backend.index('\ndef ', at + 5)]
        self.assertIn('"FOLDER_NOT_EMPTY"', body)
        self.assertIn('"FOLDER_HAS_SUBFOLDERS"', body)

    def test_the_base_is_acknowledged_and_unknown_is_not_empty(self):
        at = self.state.index('async function acknowledgedFolderBase(')
        body = self.state[at: self.state.index('\n    }', at)]
        self.assertIn('if (!state) return null', body)
        self.assertIn('catalogRowFromOp(creating)', body)
        self.assertIn('newFolderState(folderId)', body)

    def test_a_pending_deletion_is_a_tombstone(self):
        at = self.state.index('function effectiveFolders(')
        body = self.state[at: self.state.index('\n    /**', at)]
        self.assertIn('pendingDeletions(operations).forEach', body)
        # The count moves between TWO folders and this projection sees only the
        # hierarchy, so it is deliberately left as the server stated it.
        self.assertIn('work_count', body)
        self.assertNotIn('work_count: Math.max', body)

    def test_a_pending_filing_is_hydrated_with_the_other_overlays(self):
        """A card renders synchronously. An overlay that had to await the store
        could only correct itself after the first paint."""
        app = (FRONTEND / 'app.js').read_text()
        at = app.index('async function prksHydratePendingWorkMetadata(')
        body = app[at: app.index('\n}', at)]
        self.assertIn('prksRefreshPendingWorkFolders', body)
        at = app.index('function prksEffectiveWorkRows(')
        rows = app[at: app.index('\n}', at)]
        self.assertIn('prksApplyPendingWorkFolders(', rows)


if __name__ == '__main__':
    unittest.main()
