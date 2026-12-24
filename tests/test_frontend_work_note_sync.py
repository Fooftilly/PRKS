"""Work notes on the client: whole-document aggregate family's selftests."""
import pathlib
import subprocess
import tempfile
import unittest

from backend.domain.works import note_rules

ROOT = pathlib.Path(__file__).resolve().parents[1]
FRONTEND = ROOT / 'frontend' / 'js'


class WorkNoteSyncFrontendTests(unittest.TestCase):
    def test_runtime_selftests(self):
        result = subprocess.run(
            ['node', str(ROOT / 'tests/browser/run_work_note_sync_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('Work note checks passed', result.stdout)

    def test_overlapping_diagnostics_renders_list_each_change_once(self):
        result = subprocess.run(
            ['node', str(ROOT / 'tests/browser/run_sync_diagnostics_render_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('OK 24 passed, 0 failed', result.stdout)

    def test_reminders_status_survives_a_language_change(self):
        result = subprocess.run(
            ['node', str(ROOT / 'tests/browser/run_private_notes_status_locale_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('private notes status locale selftest: ok', result.stdout)

    def test_a_restore_on_a_carried_session_is_acknowledged(self):
        result = subprocess.run(
            ['node', str(ROOT / 'tests/browser/run_private_note_restore_generation_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('private note restore generation selftest: ok', result.stdout)

    def test_research_notes_refusal_survives_a_language_change(self):
        result = subprocess.run(
            ['node', str(ROOT / 'tests/browser/run_research_notes_refusal_locale_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(', 0 failed', result.stdout)

    def test_byte_limits_match_on_both_sides(self):
        js = """
        require(process.argv[1] + '/frontend/js/local-store.js');
        require(process.argv[1] + '/frontend/js/work-notes-state.js');
        process.stdout.write(JSON.stringify({
            storeResearch: globalThis.PRKS_LOCAL_WORK_RESEARCH_NOTE_BYTES,
            storePrivate: globalThis.PRKS_LOCAL_WORK_PRIVATE_NOTE_BYTES,
            stateResearch: globalThis.PRKS_MAX_RESEARCH_NOTE_BYTES,
            statePrivate: globalThis.PRKS_MAX_PRIVATE_NOTE_BYTES,
        }));
        """
        proc = subprocess.run(['node', '-e', js, str(ROOT)],
                              cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        import json
        client = json.loads(proc.stdout)
        self.assertEqual(client['storeResearch'], note_rules.MAX_RESEARCH_NOTE_UTF8_BYTES)
        self.assertEqual(client['storePrivate'], note_rules.MAX_PRIVATE_NOTE_UTF8_BYTES)
        self.assertEqual(client['stateResearch'], note_rules.MAX_RESEARCH_NOTE_UTF8_BYTES)
        self.assertEqual(client['statePrivate'], note_rules.MAX_PRIVATE_NOTE_UTF8_BYTES)


if __name__ == '__main__':
    unittest.main()
