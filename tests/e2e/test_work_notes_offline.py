"""Local-first Work notes: two independent whole-document aggregates.

Research Notes and Reminders each have one revision. The browser never parses
research markup; the server still does on ACK.

Deterministic cancel / private-fence / compact-conflict shape contracts live in
Node (`run_work_note_sync_selftest.js`) and Python (`test_work_note_sync.py`).
This module keeps the Chromium boundaries: real editor reload/remount and a
thin reconnect conflict park, and browser-local recovery of Research Notes
(#466 slices 2-3) and Work Reminders (#474) text across a reload or a closed tab.
"""
import os
import re
import time
import unittest
import zipfile
from typing import TYPE_CHECKING
from urllib.parse import urlparse
from xml.etree import ElementTree

from tests.e2e import test_offline as o
from tests.e2e.fixtures import PERSON_DISPLAY, PERSON_LAST, WORK_A_TITLE, WORK_B_TITLE, seed_library, seed_page_labels_library
from tests.e2e.pdf_readiness import _wait_pdf_viewer
from tests.e2e.harness import AppServer, choose_video, open_app_page, require_chromium, unlink_person, wait_for_async
from tests.e2e.library_store import library_for
from tests.narrowing import require


SYNC = '/api/sync/operations'


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get('PRKS_E2E') == '1' else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close(); _PW.stop()


# The checker sees these page mixins as TestCases; at runtime they stay plain mixins.
if TYPE_CHECKING:
    _PageBase = unittest.TestCase
else:
    _PageBase = object


class _WorkNotesPage(_PageBase):
    def start(self, without_locks=False, seed_fn=seed_library):
        server = AppServer(seed_fn=seed_fn)
        self.addCleanup(server.stop_later); server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers='allow')
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        if without_locks:
            # The LAN/HTTP deployment is an insecure context: no Web Locks.
            context.add_init_script(_WITHOUT_WEB_LOCKS)
            page.reload(wait_until='domcontentloaded')
            page.wait_for_selector('#sidebar')
            self.assertFalse(page.evaluate('() => !!navigator.locks'))
        o._wait_sw_active(page)
        o._open_work_from_home(page, WORK_A_TITLE)
        o._wait_entity_cached(page, 'work', server.ids['work_a'])
        page.wait_for_selector('.CodeMirror')
        return server, page, context

    def pending(self, page, operation, count):
        wait_for_async(
            page,
            """([op, n]) => prksSync.store.listOperations().then(rows => {
                const matched = rows.filter(r => r.operation === op);
                return matched.length === n && !matched.some(r => r.status === 'syncing');
            })""",
            arg=[operation, count],
            timeout=25000,
            message='Sync did not settle')

    def conflicts(self, page, operation, count):
        wait_for_async(
            page,
            """([op, n]) => prksSync.store.listOperations().then(rows => {
                const matched = rows.filter(r => r.operation === op);
                return matched.length === n
                    && matched.every(r => r.status === 'conflict' && !!r.server_result);
            })""",
            arg=[operation, count],
            timeout=25000,
            message='No conflict settled')

    def offline(self, page, context):
        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")

    def reconnect(self, page, context):
        context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'")

    def db_for(self, server):
        return library_for(server)

    def other_device_writes_research(self, server, work, text):
        """Another device's acknowledged Research Note, through the store's own writer."""
        from backend.domain.works import notes

        self.db_for(server).command(
            lambda scope: notes.set_note(scope, work, notes.RESEARCH, text))

    def other_device_writes_reminder(self, server, work, text):
        from backend.domain.works import notes

        self.db_for(server).command(
            lambda scope: notes.set_note(scope, work, notes.PRIVATE, text))

    def server_text(self, server, work):
        from backend.domain.works import work_commands
        return require(self.db_for(server).run(work_commands.detail, work))['text_content']

    def set_notes(self, page, text):
        page.evaluate(
            """(text) => {
                const ctx = window.prksGetFocusedTabContext();
                const notes = ctx.getResource('workNotes');
                notes.editor.value(text);
            }""",
            text,
        )
        page.locator('[data-prks-role="editor-status"]', has_text='Drafting').wait_for()
        page.evaluate("""() => {
            const ctx = window.prksGetFocusedTabContext();
            window.prksFlushPendingWorkResearchNotes(ctx);
        }""")

    def editor_text(self, page):
        return page.evaluate("""() => {
            const ctx = window.prksGetFocusedTabContext();
            return ctx.getResource('workNotes').editor.value();
        }""")

    def cached_work(self, page, work_id):
        return page.evaluate(
            "id => window.createPrksOfflineStore().getEntity('work', id).then(row => row && row.value)",
            work_id)

    def wait_cached_field(self, page, work_id, field, expected):
        """Until the cached Work holds `expected`. An ACK whose cached Work
        was read after the edit was made cannot prove that copy, so it drops
        it and the open editor's corrective read stores the server's Work."""
        wait_for_async(
            page,
            """([id, field, expected]) => window.createPrksOfflineStore().getEntity('work', id)
                .then(row => !!(row && row.value && row.value[field] === expected))""",
            arg=[work_id, field, expected], timeout=8000,
            message="the cached Work never held the acknowledged note")


class OfflineWorkNotesTests(_WorkNotesPage, unittest.TestCase):

    def test_offline_research_note_survives_reload_and_creates_a_concept_on_ack(self):
        from backend.domain.works import work_commands
        server, page, context = self.start()
        work = server.ids['work_a']
        original = require(self.db_for(server).run(work_commands.detail, work))['text_content']
        self.offline(page, context)
        self.set_notes(page, 'See [[concept:Culture Industry]].')
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 1)
        self.assertEqual(require(self.db_for(server).run(work_commands.detail, work))['text_content'],
                         original)

        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')
        self.assertEqual(self.editor_text(page), 'See [[concept:Culture Industry]].')
        status = page.locator('[data-prks-role="editor-status"]')
        status.filter(has_text='Offline').wait_for(timeout=9000)

        offline_editor = page.locator('.CodeMirror').element_handle()
        self.reconnect(page, context)
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)
        # The page draws again after the sync: the new editor must say it too.
        page.wait_for_function(
            "(old) => !old.isConnected && !!document.querySelector('.CodeMirror')", arg=offline_editor)
        self.assertEqual(self.editor_text(page), 'See [[concept:Culture Industry]].')
        status.filter(has_text='All changes saved').wait_for(timeout=9000)
        self.assertEqual(require(self.db_for(server).run(work_commands.detail, work))['text_content'],
                         'See [[concept:Culture Industry]].')
        names = {row['name'] for row in self.db_for(server).query(
            postgres='SELECT name FROM prks.concepts')}
        self.assertIn('Culture Industry', names)
        self.wait_cached_field(page, work, 'text_content', 'See [[concept:Culture Industry]].')

    def test_the_preview_links_a_new_concept_and_a_person(self):
        server, page, _context = self.start()
        page.wait_for_function(
            "() => (window.prksGetFocusedTabContext().getResource('wikiPersonList') || []).length > 0")
        self.set_notes(page, 'See [[concept:Natality]] in [[%s]].' % PERSON_LAST)
        page.locator('.editor-toolbar button.preview').click()
        preview = page.locator('.editor-preview-active')
        preview.locator('a.wiki-link-internal[href^="#/concepts/"]', has_text='Natality').wait_for()
        preview.locator('a.wiki-link-internal', has_text=PERSON_LAST).click()
        page.wait_for_url('**/#/people/*')
        page.get_by_role('heading', name=PERSON_DISPLAY).first.wait_for()

    def test_offline_the_editor_offers_the_cached_people_and_a_person_created_offline(self):
        _server, page, context = self.start()
        offered = ("(name) => (window.prksGetFocusedTabContext()?.getResource('wikiPersonList') || [])"
                   ".some(row => row.title.includes(name))")
        page.wait_for_function(offered, arg=PERSON_LAST)
        self.offline(page, context)
        page.evaluate("() => prksCreatePersonDurably({first_name: 'Hannah', last_name: 'Arendt'})")
        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')
        page.wait_for_function(offered, arg=PERSON_LAST)
        page.wait_for_function(offered, arg='Arendt')

    def test_the_palette_shortcut_in_the_editor_leaves_the_note_alone(self):
        _server, page, _context = self.start()
        page.locator('.CodeMirror').click()
        page.keyboard.press('Control+Home')
        before = self.editor_text(page)
        page.keyboard.press('Control+k')
        page.locator('#prks-command-palette').wait_for()
        page.keyboard.press('Escape')
        page.locator('#prks-command-palette').wait_for(state='hidden')
        self.assertEqual(self.editor_text(page), before)
        page.keyboard.type('Here ')
        self.assertEqual(self.editor_text(page), 'Here ' + before)

    def test_private_notes_are_independent_of_research_and_do_not_create_concepts(self):
        from backend.domain.works import work_commands
        server, page, context = self.start()
        work = server.ids['work_a']
        selector = '#prks-private-notes-work-' + work
        page.locator(selector).wait_for()
        self.assertEqual(page.get_by_role('textbox', name='Reminders', exact=True).get_attribute('id'),
                         'prks-private-notes-work-' + work)
        self.assertEqual(page.locator('[data-prks-role="editor-status"]').get_attribute('role'), 'status')
        self.offline(page, context)
        self.set_notes(page, 'Research B')
        page.locator(selector).fill('Remind me: [[concept:Should Not Exist]].')
        page.locator(selector).blur()
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 1)
        self.pending(page, 'SET_WORK_PRIVATE_NOTE', 1)

        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')
        page.locator(selector).wait_for()
        page.wait_for_function(
            """([sel, text]) => (document.querySelector(sel) || {}).value === text""",
            arg=[selector, 'Remind me: [[concept:Should Not Exist]].'],
        )
        self.assertEqual(self.editor_text(page), 'Research B')
        self.assertEqual(page.locator(selector).input_value(),
                         'Remind me: [[concept:Should Not Exist]].')

        self.reconnect(page, context)
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)
        self.pending(page, 'SET_WORK_PRIVATE_NOTE', 0)
        db = self.db_for(server)
        self.assertEqual(require(db.run(work_commands.detail, work))['text_content'], 'Research B')
        self.assertEqual(require(db.run(work_commands.detail, work))['private_notes'],
                         'Remind me: [[concept:Should Not Exist]].')
        names = {row['name'] for row in db.query(postgres='SELECT name FROM prks.concepts')}
        self.assertNotIn('Should Not Exist', names)

    def test_text_typed_behind_a_failed_save_is_saved_after_recovery(self):
        """#465: A is attempted and fails, B is refused with scope_busy.

        Once A recovers, B is sent without another keystroke, the status never
        reads "All changes saved" before B is acknowledged, and a reload keeps
        B. The browser stays "online": only the sync POST is refused.
        """
        from backend.domain.works import work_commands
        server, page, context = self.start()
        work = server.ids['work_a']
        page.wait_for_function(
            "() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        page.route('**/api/sync/operations', lambda route: route.abort('connectionrefused'))
        self.set_notes(page, 'Body A')
        wait_for_async(
            page,
            """() => prksSync.store.listOperations().then(rows => rows.some(r =>
                r.operation === 'SET_WORK_RESEARCH_NOTE' && r.attempt_count > 0
                && r.status === 'pending'))""",
            timeout=15000,
            message='A was never attempted')

        self.set_notes(page, 'Body A then B')
        page.locator('[data-prks-role="editor-status"]', has_text='Still syncing').wait_for()
        rows = page.evaluate("""() => prksSync.store.listOperations().then(rows => rows
            .filter(r => r.operation === 'SET_WORK_RESEARCH_NOTE').map(r => r.payload.text))""")
        self.assertEqual(rows, ['Body A'], 'B is refused while attempted A holds the note')
        page.evaluate("""() => {
            const el = document.querySelector('[data-prks-role="editor-status"]');
            window.__notesStatusLog = [el.innerText];
            new MutationObserver(() => window.__notesStatusLog.push(el.innerText))
                .observe(el, { childList: true, characterData: true, subtree: true });
        }""")

        page.unroute('**/api/sync/operations')
        page.evaluate('() => prksSync.wake()')
        wait_for_async(
            page,
            """(id) => fetch('/api/works/' + encodeURIComponent(id), { cache: 'no-store' })
                .then(r => r.json()).then(w => w.text_content === 'Body A then B')""",
            arg=work,
            timeout=70000,
            message='B never reached the server')
        page.locator('[data-prks-role="editor-status"]', has_text='All changes saved').wait_for()
        log = page.evaluate('() => window.__notesStatusLog')
        self.assertIn('Saving...', log, 'B was re-sent by the retry: %r' % log)
        last_saving = len(log) - 1 - log[::-1].index('Saving...')
        self.assertNotIn('All changes saved', log[:last_saving],
                         'saved was claimed while B was unsent: %r' % log)
        self.assertEqual(require(self.db_for(server).run(work_commands.detail, work))['text_content'], 'Body A then B')

        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')
        self.assertEqual(self.editor_text(page), 'Body A then B')

    def hold_answers(self, page, path):
        """The server answers requests for `path`; the page gets each answer after `release_answers`."""
        page.evaluate(
            """(path) => {
                const real = window.fetch;
                const held = window.__heldAnswers ||= {};
                const gate = held[path] = { count: 0 };
                gate.open = new Promise(resolve => { gate.release = resolve; });
                window.fetch = async function (input, init) {
                    const answer = await real.call(window, input, init);
                    if (new URL(input.url || input, location.href).pathname === path) {
                        gate.count += 1;
                        await gate.open;
                    }
                    return answer;
                };
            }""", path)

    def wait_held_answers(self, page, path):
        page.wait_for_function('path => window.__heldAnswers[path].count > 0', arg=path)

    def release_answers(self, page, path):
        page.evaluate('path => window.__heldAnswers[path].release()', path)

    def open_work(self, page, work, text):
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", work)
        page.wait_for_function(
            """([id, text]) => {
                const ctx = window.prksGetFocusedTabContext();
                const work = ctx && ctx.getEntity('work');
                const notes = ctx && ctx.getResource('workNotes');
                return !!(work && work.id === id && notes && notes.editor && notes.editor.value() === text);
            }""",
            arg=[work, text])

    def write_here_then_on_another_device(self, server, page):
        """This page shows its own note and waits for the answer; the server has a newer one."""
        work = server.ids['work_a']
        self.hold_answers(page, SYNC)
        self.set_notes(page, 'This device wrote first')
        self.wait_held_answers(page, SYNC)
        self.other_device_writes_research(server, work, 'The other device wrote last')
        self.open_work(page, server.ids['work_b'], 'Related notes.')
        self.open_work(page, work, 'This device wrote first')
        self.wait_cached_field(page, work, 'text_content', 'The other device wrote last')
        return work

    def test_an_answer_that_comes_after_newer_text_leaves_the_newer_text(self):
        server, page, _context = self.start()
        work = self.write_here_then_on_another_device(server, page)

        self.release_answers(page, SYNC)
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)
        page.wait_for_function(
            "text => window.prksGetFocusedTabContext().getResource('workNotes').editor.value() === text",
            arg='The other device wrote last')
        self.wait_cached_field(page, work, 'text_content', 'The other device wrote last')

        self.set_notes(page, 'Written on the newer text')
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)
        self.assertEqual(self.server_text(server, work), 'Written on the newer text')

    def test_an_answer_that_comes_on_another_page_leaves_the_newer_text(self):
        server, page, _context = self.start()
        work = self.write_here_then_on_another_device(server, page)

        self.open_work(page, server.ids['work_b'], 'Related notes.')
        self.release_answers(page, SYNC)
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)
        self.assertEqual(self.editor_text(page), 'Related notes.')
        self.open_work(page, work, 'The other device wrote last')

    def test_an_answer_that_comes_after_a_newer_reminder_leaves_the_newer_reminder(self):
        server, page, _context = self.start()
        work = server.ids['work_a']
        reminders = page.locator('#prks-private-notes-work-' + work)
        self.hold_answers(page, SYNC)
        reminders.fill('First reminder')
        reminders.blur()
        self.wait_held_answers(page, SYNC)
        self.other_device_writes_reminder(server, work, 'Last reminder')
        self.open_work(page, server.ids['work_b'], 'Related notes.')
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", work)
        self.wait_cached_field(page, work, 'private_notes', 'Last reminder')
        shows = "([id, text]) => document.querySelector('#prks-private-notes-work-' + id)?.value === text"
        page.wait_for_function(shows, arg=[work, 'First reminder'])

        self.release_answers(page, SYNC)
        page.wait_for_function(shows, arg=[work, 'Last reminder'])
        self.pending(page, 'SET_WORK_PRIVATE_NOTE', 0)

    def test_a_repair_that_ends_on_another_page_changes_only_its_own_file(self):
        server, page, _context = self.start()
        work = self.write_here_then_on_another_device(server, page)
        other = server.ids['work_b']

        self.other_device_writes_research(server, work, 'The other device wrote again')
        read = '/api/works/' + work
        self.hold_answers(page, read)
        self.release_answers(page, SYNC)
        self.wait_held_answers(page, read)
        self.open_work(page, other, 'Related notes.')
        self.release_answers(page, read)
        self.wait_cached_field(page, work, 'text_content', 'The other device wrote again')
        self.assertEqual(page.evaluate("""() => {
            const ctx = window.prksGetFocusedTabContext();
            const work = ctx.getEntity('work');
            return [work.id, work.text_content, ctx.getResource('workNotes').editor.value()];
        }"""), [other, 'Related notes.', 'Related notes.'])
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)
        self.open_work(page, work, 'The other device wrote again')
        self.wait_cached_field(page, other, 'text_content', 'Related notes.')
        self.open_work(page, other, 'Related notes.')

    def test_a_stale_research_revision_is_a_conflict(self):
        """Thin reconnect boundary: a stale base parks as conflict.

        Compact conflict shape (no note body fields) is owned by Node
        `handlerContract` and Python `test_compact_conflict_results_omit_note_bodies`.
        """
        from backend.domain.works import work_commands
        server, page, context = self.start()
        work = server.ids['work_a']
        self.offline(page, context)
        self.set_notes(page, 'This device wrote B')
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 1)
        self.other_device_writes_research(server, work, 'Other device wrote C')
        self.reconnect(page, context)
        self.conflicts(page, 'SET_WORK_RESEARCH_NOTE', 1)
        result = page.evaluate("""() => prksSync.store.listOperations().then(rows => {
            const row = rows.find(r => r.operation === 'SET_WORK_RESEARCH_NOTE');
            return row && row.server_result;
        })""")
        self.assertEqual(result['code'], 'REVISION_CONFLICT')
        self.assertEqual(require(self.db_for(server).run(work_commands.detail, work))['text_content'],
                         'Other device wrote C')

    def test_typing_after_a_remount_onto_a_conflict_still_conflicts(self):
        """#1491: the remount rebuilds the base from the newer server note."""
        from backend.domain.works import work_commands
        server, page, context = self.start()
        work = server.ids['work_a']
        self.offline(page, context)
        self.set_notes(page, 'This device wrote B')
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 1)
        self.other_device_writes_research(server, work, 'Other device wrote C')
        self.reconnect(page, context)
        self.conflicts(page, 'SET_WORK_RESEARCH_NOTE', 1)
        o._open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector('.CodeMirror')
        self.assertEqual(self.editor_text(page), 'This device wrote B')
        self.set_notes(page, 'This device wrote B, then more')

        page.locator('button.settings-btn').click()
        page.locator('#prks-settings-tab-diagnostics').click()
        panel = page.locator('#prks-settings-panel-diagnostics')
        panel.get_by_role('button', name='Discard local change', exact=True).click()
        wait_for_async(
            page,
            """() => prksSync.store.listOperations().then(rows => rows.length === 1
                && rows[0].status === 'conflict' && rows[0].payload.text === 'This device wrote B, then more')""",
            timeout=25000, message='the newer typing was not refused')
        self.assertEqual(require(self.db_for(server).run(work_commands.detail, work))['text_content'],
                         'Other device wrote C')

    def test_discarding_a_conflict_never_saves_the_discarded_text_over_the_newer_note(self):
        """#1491: the open editor still holds the discarded body after Discard."""
        from backend.domain.works import work_commands
        server, page, context = self.start()
        work = server.ids['work_a']
        self.offline(page, context)
        self.set_notes(page, 'This device wrote B')
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 1)
        self.other_device_writes_research(server, work, 'Other device wrote C')
        self.reconnect(page, context)
        self.conflicts(page, 'SET_WORK_RESEARCH_NOTE', 1)

        page.locator('button.settings-btn').click()
        page.locator('#prks-settings-tab-diagnostics').click()
        panel = page.locator('#prks-settings-panel-diagnostics')
        panel.get_by_role('button', name='Discard local change', exact=True).click()
        wait_for_async(page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)")
        page.keyboard.press('Escape')
        page.wait_for_function(
            "() => window.prksGetFocusedTabContext().getResource('workNotes').editor.value() === 'Other device wrote C'",
            timeout=10000)
        # A same-Work remount must not bring the discarded text back.
        o._open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector('.CodeMirror')
        self.assertEqual(self.editor_text(page), 'Other device wrote C')

        self.set_notes(page, 'Other device wrote C, then this device')
        page.locator('[data-prks-role="editor-status"]', has_text='All changes saved').wait_for()
        self.assertEqual(require(self.db_for(server).run(work_commands.detail, work))['text_content'],
                         'Other device wrote C, then this device')

    def reminders_conflict(self):
        """Reminders typed offline on the open Work, refused once another device saved C."""
        from backend.domain.works import notes
        server, page, context = self.start()
        work = server.ids['work_a']
        field = page.locator('#prks-private-notes-work-' + work)
        field.wait_for()
        self.offline(page, context)
        field.fill('This device wrote B')
        field.blur()
        self.pending(page, 'SET_WORK_PRIVATE_NOTE', 1)
        self.db_for(server).command(
            lambda scope: notes.set_note(scope, work, notes.PRIVATE, 'Other device wrote C'))
        self.reconnect(page, context)
        self.conflicts(page, 'SET_WORK_PRIVATE_NOTE', 1)
        return server, page, context, work, field

    def discard_button(self, page):
        page.locator('button.settings-btn').click()
        page.locator('#prks-settings-tab-diagnostics').click()
        button = page.locator('#prks-settings-panel-diagnostics').get_by_role(
            'button', name='Discard local change', exact=True)
        button.wait_for()
        return button

    def discard_in_diagnostics(self, page):
        self.discard_button(page).click()

    def saved_reminders(self, page, server, work, before):
        """The stored Reminders once the server serves other text than `before`: the edit's save landed."""
        from backend.domain.works import work_commands
        wait_for_async(
            page,
            """([id, before]) => fetch('/api/works/' + encodeURIComponent(id), { cache: 'no-store' })
                .then(r => r.json()).then(w => w.private_notes !== before)""",
            arg=[work, before], timeout=25000, message='the Reminders edit was never saved')
        return require(self.db_for(server).run(work_commands.detail, work))['private_notes']

    def edit_reminders_after_discard(self, page, server, work, field):
        """The field shows C; an edit of it saves on C's revision."""
        page.wait_for_function(
            "sel => (document.querySelector(sel) || {}).value === 'Other device wrote C'",
            arg='#prks-private-notes-work-' + work, timeout=10000)
        field.fill('Other device wrote C, then this device')
        field.blur()
        self.assertEqual(self.saved_reminders(page, server, work, 'Other device wrote C'),
                         'Other device wrote C, then this device')

    def test_save_lines_show_refusals_in_danger_and_conflicts_calmly(self):
        server, page, _context = self.start()
        work = server.ids['work_a']
        page.locator('#prks-private-notes-work-' + work).wait_for()
        page.locator('.document-view--work .work-editor-status').wait_for(state='attached')
        shown = page.evaluate(
            """id => {
                const probe = document.createElement('span')
                document.body.append(probe)
                const token = name => {
                    probe.style.color = 'var(' + name + ')'
                    return getComputedStyle(probe).color
                }
                const tokens = {
                    danger: token('--text-danger'),
                    warning: token('--text-warning'),
                    secondary: token('--text-secondary'),
                    tertiary: token('--text-tertiary'),
                }
                probe.remove()
                const line = (el, paint, key) => {
                    paint(el, key)
                    const dot = getComputedStyle(el, '::before')
                    return {
                        text: getComputedStyle(el).color,
                        dot: dot.content === 'none' ? null : dot.backgroundColor,
                    }
                }
                const reminders = document.getElementById('prks-private-notes-status-work-' + id)
                const research = document.querySelector('.document-view--work .work-editor-status')
                const shown = { tokens }
                for (const key of ['saved', 'drafting', 'conflict', 'refused', 'failed']) {
                    shown[key] = line(reminders, prksPrivateNotesPaintStatus, 'notes.reminders.' + key)
                }
                for (const key of ['conflict', 'refused']) {
                    shown['work.' + key] = line(research, prksSetResearchNotesStatusKey, 'work.notes.' + key)
                }
                return shown
            }""",
            work,
        )
        tokens = shown['tokens']
        self.assertEqual(shown['saved'], {'text': tokens['tertiary'], 'dot': None})
        self.assertEqual(shown['drafting'], {'text': tokens['tertiary'], 'dot': None})
        self.assertEqual(shown['conflict'], {'text': tokens['secondary'], 'dot': tokens['warning']})
        for key in ('refused', 'failed', 'work.refused'):
            self.assertEqual(shown[key], {'text': tokens['danger'], 'dot': tokens['danger']}, key)
        self.assertEqual(shown['work.conflict'], {'text': tokens['secondary'], 'dot': tokens['warning']})

    def test_discarding_a_reminders_conflict_shows_the_newer_note_in_the_open_field(self):
        """#466: Discard left the refused Reminders text in the open field."""
        server, page, context, work, field = self.reminders_conflict()
        self.discard_in_diagnostics(page)
        wait_for_async(page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)")
        page.keyboard.press('Escape')
        self.edit_reminders_after_discard(page, server, work, field)

    def test_a_reminders_discard_never_pairs_a_stale_overlay_with_the_newer_revision(self):
        """#466: a queue read taken before Discard left B on C's revision."""
        server, page, context, work, field = self.reminders_conflict()
        discard = self.discard_button(page)
        # Until the Work has been read from the server again, queue reads answer
        # with the rows from before Discard: an overlay refresh slower than the server.
        page.evaluate("""async (id) => {
            const store = prksSync.store;
            const read = store.listOperations.bind(store);
            const before = await read();
            window.__staleQueue = true;
            store.listOperations = (...args) => window.__staleQueue ? Promise.resolve(before) : read(...args);
            const fetchOriginal = window.fetch.bind(window);
            window.fetch = async (input, init) => {
                const response = await fetchOriginal(input, init);
                const url = typeof input === 'string' ? input : input.url;
                if (new URL(url, location.href).pathname === '/api/works/' + encodeURIComponent(id)) {
                    window.__staleQueue = false;
                }
                return response;
            };
        }""", work)
        discard.click()
        page.wait_for_function('() => window.__staleQueue === false', timeout=10000)
        # The queue changes again after the Work read.
        page.evaluate('() => prksSync.changed()')
        wait_for_async(page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)")
        page.keyboard.press('Escape')
        # The server note and its revision become the field's base.
        page.wait_for_function(
            """(id) => {
                const slot = (prksGetFocusedTabContext().getResource('workNotesObserved') || {}).private;
                return !!slot && slot.value === 'Other device wrote C' && slot.source === 'server'
                    && !prksPendingWorkNoteRows(id, 'work-private-note').length;
            }""",
            arg=work, timeout=10000)
        field.fill(field.input_value() + ', then this device')
        field.blur()
        self.assertEqual(self.saved_reminders(page, server, work, 'Other device wrote C'),
                         'Other device wrote C, then this device')

_WITHOUT_WEB_LOCKS = """
    Object.defineProperty(Navigator.prototype, 'locks', { configurable: true, get() { return undefined; } });
"""

_RECOVERY_RECORDS = """
    async (workId) => {
        const store = window.prksEditorRecovery.runtime().store;
        const out = [];
        for (const row of await store.listByEntity('work-research-note', workId)) {
            const body = await store.getBody(row.draftId);
            out.push({ draftId: row.draftId, generation: row.generation, owner: row.owner,
                       pipeline: row.pipeline, base: row.base, body: body && body.body });
        }
        return out;
    }
"""

_RECOVERY_IDLE = """
    () => {
        const writers = window.prksEditorRecovery.runtime().writers;
        return {
            pending: writers.writers().filter(w => w.state() === 'pending' || w.state() === 'unprotected').length,
            guard: writers.leaveGuardActive(),
            unloadListeners: writers.emergencyListenersActive(),
        };
    }
"""


class LinkCardTests(_WorkNotesPage, unittest.TestCase):
    """The card of a link in a note (#2329)."""

    def test_a_link_shows_its_record_without_leaving_the_note(self):
        server, page, context = self.start()
        # The link goes over two lines.
        self.set_notes(page, f'{"Text " * 30}[[{WORK_B_TITLE}|{"the long reply to it " * 4}]] by [[person:{server.ids["person"]}]].')
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)
        page.locator('.editor-toolbar .preview').click()
        preview = page.locator('.editor-preview-active')
        link, person = preview.locator('a').all()
        card = page.locator('[data-prks-link-card]')

        lines = link.evaluate("node => [...node.getClientRects()].map(box => [box.left + box.width / 2, box.top + box.height / 2])")
        self.assertGreater(len(lines), 1)
        page.mouse.move(*lines[0])
        card.get_by_text(WORK_B_TITLE).wait_for()
        box, own = card.bounding_box(), link.bounding_box()
        self.assertTrue(box['y'] >= own['y'] + own['height'] or box['y'] + box['height'] <= own['y'], (box, own))
        shown = link.element_handle()
        page.evaluate("""() => {
            const notes = prksGetFocusedTabContext().getResource('workNotes');
            prksResearchNotesApplyInPlace(notes, notes.editor.value());
        }""")
        self.assertTrue(require(shown).evaluate('node => node.isConnected'), 'the same text took the link away')
        card.get_by_role('button', name='Open', exact=True).hover()
        page.keyboard.press('Escape')
        card.wait_for(state='detached')
        self.assertTrue(preview.is_visible())

        person.focus()
        page.keyboard.press('Space')
        card.get_by_text('1 file', exact=True).wait_for()
        page.keyboard.press('Escape')
        card.wait_for(state='detached')
        # The link can only be removed offline when this device knows its state.
        o._wait_entity_cached(page, 'work-people-state', server.ids['work_a'])
        self.offline(page, context)
        person.focus()
        page.keyboard.press('Space')
        card.get_by_text(PERSON_DISPLAY).wait_for()
        card.get_by_text('1 file', exact=True).wait_for()
        page.keyboard.press('Escape')
        page.wait_for_function("() => document.activeElement?.matches('.editor-preview-active a')")
        page.evaluate("() => { void prksSetWorkDetailsMode('people'); }")
        unlink_person(page, server.ids['person'], 'Author')
        self.pending(page, 'REMOVE_WORK_PERSON_ROLE', 1)
        person.focus()
        page.keyboard.press('Space')
        card.get_by_text('0 files', exact=True).wait_for()
        page.keyboard.press('Escape')
        card.wait_for(state='detached')
        self.reconnect(page, context)

        link.focus()
        page.keyboard.press('Space')
        card.get_by_role('button', name='Open beside').click()
        page.locator('.prks-tile--secondary').get_by_text(WORK_B_TITLE).first.wait_for()
        self.assertTrue(preview.first.is_visible())
        self.assertEqual(page.evaluate("() => location.hash"), f'#/works/{server.ids["work_a"]}')


class NoteMentionsTests(_WorkNotesPage, unittest.TestCase):
    """"Mentioned in notes" on the page of a file and of a person (#2318)."""

    def test_the_way_back_from_a_file_to_the_note_that_links_to_it(self):
        server, page, context = self.start()
        lines = '\n\n'.join(f'Line {number}' for number in range(80))
        self.set_notes(page, f'{lines}\n\nSee [[{WORK_B_TITLE.lower()}|the reply]] by [[person:{server.ids["person"]}]].'
                       f'\n\n{lines}\n\n[[person:{server.ids["person"]}|Again]]')
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)

        page.evaluate("id => { prksNavigate('#/works/' + id); }", server.ids['work_b'])
        section = page.locator('#right-panel [data-prks-note-mentions]')
        link = section.locator('a', has_text=WORK_A_TITLE)
        link.wait_for()
        self.assertEqual(section.locator('h3').inner_text(), 'Mentioned in notes')
        self.assertEqual(section.locator('mark').inner_text(), 'the reply')
        # The page shows the answer before this device has stored it.
        wait_for_async(page, "async key => !!(await prksOfflinePeekEntity('note-mentions', key))?.mentions.length",
                       f'work:{server.ids["work_b"]}')

        self.offline(page, context)
        page.reload(wait_until='domcontentloaded')
        link.wait_for()
        link.click()
        page.wait_for_function("id => location.hash === '#/works/' + id", arg=server.ids['work_a'])
        hit = page.locator('.CodeMirror .notes-find-hit')
        hit.first.wait_for()
        self.assertEqual(''.join(hit.all_inner_texts()), f'[[{WORK_B_TITLE.lower()}|the reply]]')
        self.assertTrue(hit.first.evaluate("""node => {
            const box = node.getBoundingClientRect(), view = node.closest('.CodeMirror').getBoundingClientRect();
            return box.top >= view.top && box.bottom <= view.bottom;
        }"""))
        self.reconnect(page, context)

        page.evaluate("id => { prksNavigate('#/people/' + id); }", server.ids['person'])
        person = page.locator('.person-profile [data-prks-note-mentions]')
        person.locator('a', has_text=WORK_A_TITLE).wait_for()
        self.assertEqual(person.locator('mark').all_inner_texts(), [PERSON_DISPLAY, 'Again'])

        # Each tab in the background waits with its own place.
        for mark in person.locator('mark').all():
            mark.click(modifiers=['ControlOrMeta'])
        tabs = page.evaluate("() => prksWorkspaceSnapshot().tabs.slice(-2).map(tab => tab.id)")
        for tab, text in zip(tabs, (f'[[person:{server.ids["person"]}]]', f'[[person:{server.ids["person"]}|Again]]')):
            page.evaluate("tab => { prksWorkspaceActivateTab(tab); }", tab)
            page.wait_for_function(
                "text => [...document.querySelectorAll('.CodeMirror')].some(cm => cm.checkVisibility()"
                " && [...cm.querySelectorAll('.notes-find-hit')].map(hit => hit.textContent).join('') === text)", arg=text)

        page.evaluate("id => { prksNavigate('#/works/' + id); }", server.ids['work_b'])
        link.wait_for()
        page.locator('.work-details-advanced summary').click()
        page.locator('.delete-work-btn').click()
        page.locator('#prks-modal-confirm:not(.hidden)', has_text='1 note links to this file.').wait_for()


class NoteTemplateTests(_WorkNotesPage, unittest.TestCase):
    """The templates that an empty note offers, and those of the user (#2386)."""

    START = '[data-notes-start]'
    MENU = '[data-notes-templates]'

    def open_menu(self, page):
        if not page.locator('.prks-notes-template').is_visible():
            page.locator('.prks-notes-more').click()
        page.locator('.prks-notes-template').click()
        page.locator(self.MENU).wait_for()

    def test_chapters_take_page_names_that_come_after_the_pdf(self):
        server, page, _context = self.start(seed_fn=seed_page_labels_library)
        held = []
        page.route('**/api/works/*/page-labels', lambda route: held.append(route))
        page.evaluate("id => { prksNavigate('#/works/' + id); }", server.ids['work_b'])
        _wait_pdf_viewer(page)
        page.locator('.CodeMirror').wait_for()
        self.set_notes(page, '')
        chapters = page.locator(self.START).locator('button', has_text='Chapter by chapter')
        chapters.wait_for()
        names = """async () => (await prksWorkPdfChapters(prksGetFocusedTabContext())).map((one) => one.pageName)"""
        before = page.evaluate(names)
        page.unroute('**/api/works/*/page-labels')
        for route in held:
            route.continue_()
        page.wait_for_function(
            "() => !!prksGetFocusedTabContext().getResource('pdf').pageLabels")
        after = page.evaluate(names)
        self.assertNotEqual(before, after)
        chapters.click()
        text = self.editor_text(page)
        for name in after:
            self.assertIn(f'|{name}]]', text)

    def test_an_empty_note_starts_with_the_chapters_of_its_pdf(self):
        server, page, _context = self.start(seed_fn=seed_page_labels_library)
        page.evaluate("id => { prksNavigate('#/works/' + id); }", server.ids['work_b'])
        _wait_pdf_viewer(page)
        page.locator('.CodeMirror').wait_for()
        self.set_notes(page, '')
        start = page.locator(self.START)
        chapters = start.locator('button', has_text='Chapter by chapter')
        chapters.wait_for()

        # The keyboard: from the text to the first template, then Enter.
        page.locator('.CodeMirror').click(position={'x': 20, 'y': 10})
        page.keyboard.type('x')
        start.wait_for(state='detached')
        page.keyboard.press('Backspace')
        chapters.wait_for()
        page.keyboard.press('Tab')
        self.assertTrue(start.evaluate('node => node.contains(document.activeElement)'))
        self.assertEqual(self.editor_text(page), '')
        chapters.focus()
        page.keyboard.press('Enter')
        start.wait_for(state='detached')
        text = self.editor_text(page)
        self.assertRegex(text, r'^## .+ \[\[work:%s#page=1\|[^\]]+\]\]\n\n\n\n## .+ \[\[work:%s#page=5\|[^\]]+\]\]\n\n$'
                         % ((re.escape(server.ids['work_b']),) * 2))
        page.keyboard.type('My words')
        self.assertIn(']]\n\nMy words\n', self.editor_text(page))

        page.locator('.editor-toolbar .preview').click()
        page.locator('.editor-preview-active h2 a').nth(1).click()
        page.wait_for_function(
            "() => prksGetFocusedTabContext().getResource('pdf').viewer.getCurrentPage() === 5")

        page.locator('.editor-toolbar .preview').click()
        page.locator('.CodeMirror textarea').focus()
        page.evaluate("""text => {
            const cm = prksGetFocusedTabContext().getResource('workNotes').editor.codemirror;
            while (cm.getValue() && cm.getValue() !== text) cm.undo();
            cm.undo();
        }""", text)
        self.assertEqual(self.editor_text(page), '')
        start.wait_for()

    def test_an_own_template_is_made_changed_used_offline_and_deleted(self):
        server, page, context = self.start()
        body = '# {{title}}\n\nRead on {{date}}.\n'
        self.set_notes(page, body)
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)
        self.open_menu(page)
        menu = page.locator(self.MENU)
        self.assertEqual(menu.locator('button', has_text='Chapter by chapter').count(), 0)
        menu.get_by_role('button', name='Save this note as a template').click()
        page.keyboard.type('Letters')
        held = []
        page.route('**/api/note-templates', lambda route: held.append(route))
        page.keyboard.press('Enter')
        menu.locator('input[readonly]').wait_for()
        page.unroute('**/api/note-templates')
        for route in held:
            route.continue_()
        menu.locator('li', has_text='Letters').wait_for()

        menu.get_by_role('button', name='My templates').click()
        page.wait_for_function("() => document.activeElement?.id === 'prks-settings-note-templates'")
        settings = page.locator('.note-template-settings')
        settings.get_by_role('button', name='Edit Letters').click()
        self.assertEqual(page.locator('#prks-note-template-text').input_value(), body)
        page.locator('#prks-note-template-name').fill('Old letters')
        settings.get_by_role('button', name='Save', exact=True).click()
        settings.locator('li', has_text='Old letters').wait_for()
        settings.get_by_role('switch').click()
        page.keyboard.press('Escape')
        page.locator('#settings-modal').wait_for(state='hidden')

        self.offline(page, context)
        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')
        self.open_menu(page)
        self.assertEqual(menu.locator('li').all_inner_texts(), ['Old letters'])
        menu.locator('li button').click()
        self.assertEqual(self.editor_text(page).count(WORK_A_TITLE), 1)
        offline_editor = page.locator('.CodeMirror').element_handle()
        self.reconnect(page, context)
        # The page draws again, and an open menu goes with the old editor.
        page.wait_for_function(
            "(old) => !old.isConnected && !!document.querySelector('.CodeMirror')", arg=offline_editor)

        self.open_menu(page)
        menu.get_by_role('button', name='My templates').click()
        settings.get_by_role('button', name='Delete Old letters').click()
        page.locator('#prks-modal-confirm').get_by_role('button', name='Delete template').click()
        settings.locator('li').wait_for(state='detached')
        self.assertEqual(page.evaluate("() => fetch('/api/note-templates').then(r => r.json())"), [])


class NewestNoteTests(_WorkNotesPage, unittest.TestCase):
    """#2241: an open note without own changes takes the newest saved text."""

    LONG = '\n\n'.join(f'Paragraph {n} of the tide log.' for n in range(1, 61))
    STATUS = '[data-prks-role="editor-status"]'
    REMINDERS = '.prks-private-notes-input'

    # The text at the top of the field and how far it is scrolled past the start of its line.
    TOP_LINE = """s => {
        const field = document.querySelector(s);
        const copy = field.cloneNode(false);
        copy.style.cssText = `position:absolute;height:0;min-height:0;width:${field.offsetWidth}px`;
        field.after(copy);
        const height = text => { copy.value = text; return copy.scrollHeight; };
        const lines = field.value.split('\\n');
        let at = 0;
        while (at < lines.length - 1 && height(lines.slice(0, at + 1).join('\\n') + '\\n') - height('') <= field.scrollTop) at += 1;
        const start = at ? height(lines.slice(0, at).join('\\n') + '\\n') - height('') : 0;
        copy.remove();
        return [lines[at], Math.round(field.scrollTop - start)];
    }"""

    def other_window(self, page, context):
        other = context.new_page()
        other.goto(page.url, wait_until='domcontentloaded')
        other.wait_for_selector('.CodeMirror')
        other.wait_for_function("() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        other.wait_for_function("() => prksOfflineRuntimeState() === 'online'")
        return other

    def shows(self, page, text):
        page.wait_for_function(
            "text => prksGetFocusedTabContext().getResource('workNotes').editor.value() === text", arg=text)

    def look(self, page):
        page.evaluate("() => window.dispatchEvent(new Event('focus'))")

    def test_a_second_window_takes_a_saved_note_and_keeps_its_place(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        self.set_notes(page, self.LONG)
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)
        other = self.other_window(page, context)
        self.shows(other, self.LONG)
        own = self.LONG.replace('Paragraph 40 of', 'Paragraph 40, checked, of')
        other.evaluate("""() => {
            const cm = prksGetFocusedTabContext().getResource('workNotes').editor.codemirror;
            cm.focus();
            cm.setCursor({ line: 78, ch: 12 });
            cm.replaceSelection(', checked,');
        }""")
        other.wait_for_function("() => /saved/.test(document.querySelector('.work-editor-status').textContent)")
        self.pending(other, 'SET_WORK_RESEARCH_NOTE', 0)
        self.shows(page, own)
        view = """() => {
            const cm = prksGetFocusedTabContext().getResource('workNotes').editor.codemirror;
            const top = cm.getScrollInfo().top;
            return [cm.getLine(cm.lineAtHeight(top, 'local')), cm.getLine(cm.getCursor().line), cm.getCursor().ch];
        }"""
        before = other.evaluate(view)

        # The caret and the own change are between two changes of the other window.
        def around(text):
            return 'A new first line.\n\n' + text.replace('Paragraph 58 of', 'Paragraph 58, corrected, of')

        newer = around(own)
        self.set_notes(page, newer)
        self.shows(other, newer)
        other.locator(self.STATUS, has_text='Updated').wait_for()
        self.assertEqual(other.evaluate(view), before)
        other.locator(self.STATUS, has_text='All changes saved').wait_for()

        # Undo takes back this window's own change and not the other window's.
        other.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.codemirror.undo()")
        undone = around(self.LONG)
        self.shows(other, undone)
        self.shows(page, undone)
        self.assertEqual(self.server_text(server, work), undone)
        self.pending(other, 'SET_WORK_RESEARCH_NOTE', 0)

    def test_the_preview_keeps_its_place_when_newer_text_comes(self):
        server, page, _context = self.start()
        work = server.ids['work_a']
        paragraphs = ['Paragraph %d.' % n for n in range(60)]
        self.set_notes(page, '\n\n'.join(paragraphs))
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)
        page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.togglePreview()")
        preview = page.locator('.editor-preview-active')
        preview.get_by_text('Paragraph 59.').wait_for(state='attached')
        place = """preview => {
            const edge = preview.getBoundingClientRect().top;
            const at = [...preview.querySelectorAll('p')].find(p => p.textContent === 'Paragraph 30.');
            return Math.round(at.getBoundingClientRect().top - edge);
        }"""
        preview.evaluate("preview => { const at = [...preview.querySelectorAll('p')].find(p => p.textContent === 'Paragraph 30.');"
                         " preview.scrollTop += at.getBoundingClientRect().top - preview.getBoundingClientRect().top + 5; }")
        before = preview.evaluate(place)
        self.assertEqual(before, -5)
        for text in (['# New', 'More.', '- one\n- two'] + paragraphs + ['Last.'], paragraphs[10:] + ['Last one.']):
            self.other_device_writes_research(server, work, '\n\n'.join(text))
            self.look(page)
            preview.get_by_text(text[-1], exact=True).wait_for(state='attached')
            self.assertAlmostEqual(preview.evaluate(place), before, delta=1)

    def test_the_preview_shows_the_newer_text_and_undo_keeps_it(self):
        server, page, _context = self.start()
        work = server.ids['work_a']
        self.set_notes(page, self.LONG)
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)
        page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.togglePreview()")
        self.other_device_writes_research(server, work, 'Written on the phone.')
        self.look(page)
        page.locator('.editor-preview-active').get_by_text('Written on the phone.').wait_for()
        page.evaluate("""() => {
            const editor = prksGetFocusedTabContext().getResource('workNotes').editor;
            editor.togglePreview();
            editor.codemirror.undo();
        }""")
        self.assertEqual(self.editor_text(page), 'Written on the phone.')

    def test_a_note_from_another_device_shows_on_focus_and_on_reconnect(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        page.wait_for_function("() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        self.other_device_writes_research(server, work, 'Written on the phone.')
        self.other_device_writes_reminder(server, work, 'Return the book.')
        self.look(page)
        self.shows(page, 'Written on the phone.')
        page.wait_for_function("([s, t]) => document.querySelector(s).value === t",
                               arg=[self.REMINDERS, 'Return the book.'])
        page.locator('.prks-private-notes-status', has_text='Updated').wait_for()

        # The caret stays beside the same word.
        place = "s => { const f = document.querySelector(s); return f.value.slice(f.selectionStart); }"
        page.evaluate("s => { const f = document.querySelector(s); f.focus(); f.setSelectionRange(7, 7); }", self.REMINDERS)
        self.assertEqual(page.evaluate(place, self.REMINDERS), 'the book.')
        self.other_device_writes_reminder(server, work, 'Call Ana.\nReturn the book.')
        self.look(page)
        page.wait_for_function("([s, t]) => document.querySelector(s).value === t",
                               arg=[self.REMINDERS, 'Call Ana.\nReturn the book.'])
        self.assertEqual(page.evaluate(place, self.REMINDERS), 'the book.')

        # The line at the top stays there when lines come in and go above it.
        lines = ['Line %d' % n for n in range(40)]
        for text in (lines, ['New line'] * 3 + ['word ' * 60] + lines, lines[5:]):
            top = page.evaluate(self.TOP_LINE, self.REMINDERS)
            self.other_device_writes_reminder(server, work, '\n'.join(text))
            self.look(page)
            page.wait_for_function("([s, t]) => document.querySelector(s).value === t", arg=[self.REMINDERS, '\n'.join(text)])
            if text is lines:
                page.evaluate("s => { const f = document.querySelector(s); f.scrollTop = 300; }", self.REMINDERS)
            else:
                self.assertEqual(page.evaluate(self.TOP_LINE, self.REMINDERS), top)
        self.assertEqual(page.locator(self.REMINDERS).evaluate('field => field.parentElement.querySelectorAll("textarea").length'), 1)

        self.offline(page, context)
        self.other_device_writes_research(server, work, 'Written while this window was offline.')
        self.look(page)
        self.assertEqual(self.editor_text(page), 'Written on the phone.')
        self.reconnect(page, context)
        self.shows(page, 'Written while this window was offline.')

        self.set_notes(page, 'The next change here.')
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)
        self.assertEqual(self.server_text(server, work), 'The next change here.')

    def test_a_note_with_own_changes_keeps_them_and_never_replaces_the_newer_text(self):
        server, page, _context = self.start()
        work = server.ids['work_a']
        page.wait_for_function("() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        page.locator('.CodeMirror').click()
        page.keyboard.type('Mine. ')
        page.locator(self.STATUS, has_text='Drafting').wait_for()
        typed = self.editor_text(page)
        self.other_device_writes_research(server, work, 'Written on the phone.')
        with page.expect_response(lambda r: r.url.endswith('/notes-state')):
            self.look(page)
        self.conflicts(page, 'SET_WORK_RESEARCH_NOTE', 1)
        self.assertEqual(self.editor_text(page), typed)
        self.assertEqual(self.server_text(server, work), 'Written on the phone.')


class WorkNotesOpeningTests(_WorkNotesPage, unittest.TestCase):
    PANE = '.work-notes-pane'

    def hold_opening(self, page):
        """The next note waits for releaseNotes() before its editor starts."""
        page.evaluate("""() => {
            const real = window.prksEnsureWorkNotesBase;
            const held = new Promise(resolve => { window.releaseNotes = resolve; });
            window.prksEnsureWorkNotesBase = async (...args) => { await held; return real(...args); };
        }""")

    def test_nothing_typed_while_a_note_opens_is_lost_and_the_note_keeps_its_place(self):
        server, page, _context = self.start()
        work_b = server.ids['work_b']
        for width, height in ((1440, 900), (390, 844)):
            with self.subTest(width=width):
                page.set_viewport_size({'width': width, 'height': height})
                page.evaluate("id => localStorage.setItem('prks.workNotesCollapsed.' + id, '0')", work_b)
                page.evaluate("() => { prksNavigate('#/recent'); }")
                page.locator('.work-notes-pane').wait_for(state='detached')
                self.hold_opening(page)
                page.evaluate("id => { prksNavigate('#/works/' + id); }", work_b)
                opening = page.locator('[data-prks-role="work-notes-opening"]')
                opening.get_by_text('Opening your note…').wait_for()
                place = page.locator(self.PANE).bounding_box()
                field = page.locator('[data-prks-role="research-notes-editor"]')
                field.click()
                page.keyboard.type('Lost? ')
                self.assertEqual(field.input_value(), '')
                self.assertEqual(page.get_by_role('dialog').count(), 0)

                page.evaluate('() => releaseNotes()')
                page.locator('.CodeMirror-focused').wait_for()
                self.assertEqual(page.locator(self.PANE).bounding_box(), place)
                self.assertEqual(self.editor_text(page), 'Related notes.')
                page.keyboard.press('Control+Home')
                page.keyboard.type('Kept ')
                self.assertEqual(self.editor_text(page), 'Kept Related notes.')
                page.keyboard.press('Control+z')
                self.pending(page, 'SET_WORK_RESEARCH_NOTE', 0)

    def test_the_divider_follows_the_pointer_after_the_editor_failed_to_start(self):
        server, page, _context = self.start()
        page.set_viewport_size({'width': 1440, 'height': 900})
        page.evaluate("id => localStorage.setItem('prks.workNotesCollapsed.' + id, '0')", server.ids['work_b'])
        page.evaluate("""() => {
            const real = window.initEasyMDE;
            window.initEasyMDE = () => { window.initEasyMDE = real; throw new Error('no editor'); };
        }""")
        page.evaluate("id => { prksNavigate('#/works/' + id); }", server.ids['work_b'])
        page.locator('[data-prks-role="work-notes-readonly"]').wait_for()
        size = lambda: page.locator(self.PANE).bounding_box()
        side = page.locator('.work-workspace--side').count() == 1
        before = size()
        grip = page.locator('.work-split-handle').bounding_box()
        x, y = grip['x'] + grip['width'] / 2, grip['y'] + grip['height'] / 2
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x + (40 if side else 0), y + (0 if side else 40))
        page.mouse.up()
        axis = 'width' if side else 'height'
        self.assertAlmostEqual(abs(size()[axis] - before[axis]), 40, delta=2)

    def test_a_note_opened_while_collapsed_shows_its_text_when_it_expands(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        shown = """text => [...document.querySelectorAll('.work-notes-pane .CodeMirror-line')]
            .some(line => line.textContent.includes(text) && line.getBoundingClientRect().height > 0)"""
        for width, online in ((1440, True), (885, False)):
            with self.subTest(width=width, online=online):
                page.set_viewport_size({'width': width, 'height': 900})
                if not online:
                    self.offline(page, context)
                    self.set_notes(page, 'The cobalt lantern.\n\nInitial research notes.')
                    self.pending(page, 'SET_WORK_RESEARCH_NOTE', 1)
                page.evaluate("id => localStorage.setItem('prks.workNotesCollapsed.' + id, '1')", work)
                page.reload(wait_until='domcontentloaded')
                page.locator('.work-workspace--notes-collapsed .CodeMirror').wait_for(state='attached')
                page.get_by_role('button', name='Expand file notes', exact=False).click()
                text = 'Initial research notes.' if online else 'The cobalt lantern.'
                page.wait_for_function(shown, arg=text)
                preview = page.locator('.editor-toolbar button.preview')
                preview.click()
                page.locator('.editor-preview-active', has_text=text).wait_for()
                preview.click()
                page.wait_for_function(shown, arg=text)


class NoteExportTests(_WorkNotesPage, unittest.TestCase):
    def open_panel(self, page):
        tool = page.locator('.prks-notes-export')
        if not tool.is_visible():
            page.locator('.prks-notes-more').click()
        tool.click()
        panel = page.locator('[data-notes-export]')
        panel.wait_for()
        return panel

    def save(self, page, panel, choice):
        panel.get_by_role('radio', name=choice).check()
        with page.expect_download() as download:
            panel.get_by_role('button', name='Save', exact=True).click()
        return download.value

    def set_note(self, page, text):
        page.evaluate("text => prksGetFocusedTabContext().getResource('workNotes').editor.value(text)", text)

    def test_a_note_becomes_a_word_and_a_writer_file(self):
        server, page, _context = self.start()
        page.wait_for_function("() => !!prksGetFocusedTabContext().getResource('wikiPersonMap')")
        self.set_note(page, '## Čitanje\n\nSee [[work:%s|Old]] by [[person:%s|x]].\n\n![Icon](/icons/icon-192.png)' % (
            server.ids['work_b'], server.ids['person']))
        panel = self.open_panel(page)
        panel.get_by_text('Bibliography of the cited file (1)').wait_for()
        panel.get_by_text('%s: no author, year' % server.ids['work_b_title']).wait_for()
        for choice, suffix, body, picture in (
            ('Word', 'docx', 'word/document.xml', 'word/media/image1.png'),
            ('LibreOffice', 'odt', 'content.xml', 'Pictures/image1.png'),
        ):
            with self.subTest(suffix=suffix):
                download = self.save(page, panel, choice)
                self.assertEqual(download.suggested_filename, '%s.%s' % (WORK_A_TITLE, suffix))
                with zipfile.ZipFile(download.path()) as archive:
                    self.assertIsNone(archive.testzip())
                    self.assertIn(picture, archive.namelist())
                    parts = ElementTree.fromstring(archive.read(body))
                for space in parts.iter('{urn:oasis:names:tc:opendocument:xmlns:text:1.0}s'):
                    space.text = ' '
                text = ''.join(parts.itertext())
                self.assertIn('Čitanje', text)
                self.assertIn('See (E2E Related Work, n.d.) by %s.' % PERSON_DISPLAY, text)
                self.assertNotIn('[[', text)
        panel.get_by_text('Saved. Your browser has the file.').wait_for()

    def test_a_narrow_page_offers_the_panel_and_offline_it_says_why(self):
        server, page, context = self.start()
        self.set_note(page, 'See [[work:%s|Old]].' % server.ids['work_b'])
        page.set_viewport_size({'width': 900, 'height': 800})
        context.set_offline(True)
        panel = self.open_panel(page)
        panel.get_by_text('PRKS does not answer. The citations need a connection.').wait_for()
        box = require(panel.bounding_box())
        self.assertGreaterEqual(box['x'], 0)
        self.assertLessEqual(box['x'] + box['width'], 900)
        self.assertLessEqual(box['y'] + box['height'], 800)
        page.keyboard.press('Escape')
        panel.wait_for(state='hidden')


class _RecoveryPage(_WorkNotesPage):
    def start(self, without_locks=False, seed_fn=seed_library):
        server, page, context = super().start(without_locks=without_locks, seed_fn=seed_fn)
        self.dialogs = []
        self._dialog_handler = lambda d: (self.dialogs.append(d.type), d.accept())
        page.on('dialog', self._dialog_handler)
        self.addCleanup(lambda: self.assertEqual(self.dialogs, [], 'no leave prompt for an ordinary note'))
        page.wait_for_function(
            "() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        return server, page, context

    def type_marker(self, page, marker):
        page.locator('.CodeMirror').click()
        page.keyboard.press('Control+End')
        page.keyboard.type(marker)
        page.locator('[data-prks-role="editor-status"]', has_text='Drafting').wait_for()

    def records(self, page, work):
        return page.evaluate(_RECOVERY_RECORDS, work)

    def wait_recorded(self, page, work, marker):
        wait_for_async(
            page,
            """async ([workId, marker]) => {
                const store = window.prksEditorRecovery.runtime().store;
                for (const row of await store.listByEntity('work-research-note', workId)) {
                    const body = await store.getBody(row.draftId);
                    if (body && body.body.endsWith(marker)) return true;
                }
                return false;
            }""",
            arg=[work, marker],
            timeout=5000,
            message='the edit never reached recovery storage')

    def leave_after(self, page, ms):
        # prks-allow-wait-for-timeout: the contract is "reload within N ms of the last keystroke"
        page.wait_for_timeout(ms)
        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')

    def wait_server_text(self, page, work, text):
        wait_for_async(
            page,
            """([id, text]) => fetch('/api/works/' + encodeURIComponent(id), { cache: 'no-store' })
                .then(r => r.json()).then(w => w.text_content === text)""",
            arg=[work, text],
            timeout=30000,
            message='the server never received the text')

    def wait_no_records(self, page, work):
        wait_for_async(
            page,
            """(workId) => window.prksEditorRecovery.runtime().store
                .listByEntity('work-research-note', workId).then(rows => rows.length === 0)""",
            arg=work,
            timeout=15000,
            message='the recovery record outlived the acknowledgement')

    def wait_record_count(self, page, work, count):
        wait_for_async(
            page,
            '([workId, n]) => (' + _RECOVERY_RECORDS + ')(workId).then(rows => rows.length === n)',
            arg=[work, count],
            timeout=15000,
            message='the recovery records did not settle')

    def note_ops(self, page):
        return page.evaluate("""() => prksSync.store.listOperations().then(rows => rows
            .filter(r => r.operation === 'SET_WORK_RESEARCH_NOTE')
            .map(r => ({ op_id: r.op_id, text: r.payload.text, base_revision: r.base_revision })))""")

    def note_rows(self, page):
        return page.evaluate("""() => prksSync.store.listOperations().then(rows => rows
            .filter(r => r.operation === 'SET_WORK_RESEARCH_NOTE').map(r => r.payload.text))""")

    def grant_clipboard(self, context, server):
        # A real clipboard: the copy actions are checked by reading it back.
        context.grant_permissions(['clipboard-read', 'clipboard-write'], origin=server.origin)

    def wait_clipboard(self, page, text):
        wait_for_async(
            page,
            'text => navigator.clipboard.readText().then(t => t === text)',
            arg=text,
            timeout=5000,
            message='the clipboard never held the copied text')

    def recovery_notice(self, page):
        return page.evaluate("() => prksGetFocusedTabContext().ui.researchNotesRecovery || null")

    def notice(self, page):
        return page.locator('[data-prks-role="editor-recovery-drafts"]')

    def open_review(self, page):
        self.notice(page).locator('[data-prks-role="editor-recovery-open-review"]').click()
        dialog = page.locator('[data-prks-role="editor-recovery-review"]')
        dialog.wait_for()
        dialog.locator('[data-prks-role="editor-recovery-candidate"], [data-prks-role="editor-recovery-empty"]').first.wait_for()
        return dialog

    def close_review(self, page):
        page.locator('[data-prks-role="editor-recovery-cancel"]').click()
        page.locator('[data-prks-role="editor-recovery-review"]').wait_for(state='detached')

    def assert_restored_and_saved(self, server, page, work, expected):
        page.wait_for_function(
            "text => prksGetFocusedTabContext().getResource('workNotes')?.editor.value() === text",
            arg=expected)
        self.assertIsNone(self.recovery_notice(page))
        self.wait_server_text(page, work, expected)
        self.wait_no_records(page, work)
        page.locator('[data-prks-role="editor-status"]', has_text='All changes saved').wait_for()
        self.assertEqual(page.evaluate(_RECOVERY_IDLE), {'pending': 0, 'guard': False, 'unloadListeners': False})


class ResearchNotesRecoveryTests(_RecoveryPage, unittest.TestCase):
    """#466 slice 2: Research Notes text typed inside the 2 s save debounce
    survives a reload in the same pane, without a prompt, and then saves
    through the ordinary queue. Anything that could overwrite newer text is
    kept for review instead."""

    def test_reload_within_500_ms_restores_the_exact_newest_text_and_saves_it(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_text(server, work)
        self.type_marker(page, ' Recovered 500')
        self.wait_recorded(page, work, ' Recovered 500')
        # Recoverable is not saved: the status still says Drafting, and nothing is queued.
        self.assertEqual(page.locator('[data-prks-role="editor-status"]').inner_text(), 'Drafting...')
        self.assertEqual(self.note_rows(page), [])
        self.leave_after(page, 150)
        page.wait_for_function(
            "text => prksGetFocusedTabContext().getResource('workNotes')?.editor.value() === text",
            arg=original + ' Recovered 500')
        page.locator('[data-prks-role="editor-status"]', has_text='Restored unsaved changes').wait_for()
        self.assertEqual(self.server_text(server, work), original)
        self.assert_restored_and_saved(server, page, work, original + ' Recovered 500')

    def test_reload_within_1200_ms_restores_the_exact_newest_text(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_text(server, work)
        self.type_marker(page, ' Recovered 1200')
        self.leave_after(page, 1200)
        self.assert_restored_and_saved(server, page, work, original + ' Recovered 1200')

    def test_reload_without_web_locks_restores_the_text(self):
        """LAN over HTTP: Web Locks are missing, the runtime claim is the channel."""
        server, page, context = self.start(without_locks=True)
        work = server.ids['work_a']
        original = self.server_text(server, work)
        self.type_marker(page, ' On the LAN')
        self.leave_after(page, 500)
        self.assertEqual(page.evaluate(
            "() => window.prksEditorRecovery.runtime().identity.current().verified"), 'channel')
        self.assert_restored_and_saved(server, page, work, original + ' On the LAN')

    def test_in_app_navigation_still_saves_and_leaves_no_recovery_record(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_text(server, work)
        self.type_marker(page, ' Left in app')
        page.locator('#sidebar a.nav-link[href="#/folders"]').click()
        page.wait_for_function("() => location.hash === '#/folders'")
        self.wait_server_text(page, work, original + ' Left in app')
        self.wait_no_records(page, work)

    def test_text_changed_elsewhere_is_kept_for_review_and_never_applied(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        self.type_marker(page, ' Mine')
        self.wait_recorded(page, work, ' Mine')
        self.other_device_writes_research(server, work, 'Another device wrote this.')
        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')
        page.wait_for_function(
            "() => !!prksGetFocusedTabContext().ui.researchNotesRecovery")
        notice = self.recovery_notice(page)
        self.assertEqual([c['reason'] for c in notice['candidates']], ['base-advanced'])
        self.assertEqual(self.editor_text(page), 'Another device wrote this.')
        records = self.records(page, work)
        self.assertEqual(len(records), 1)
        self.assertTrue(records[0]['body'].endswith(' Mine'))
        self.assertEqual(self.note_rows(page), [])
        self.assertEqual(self.server_text(server, work), 'Another device wrote this.')

    def test_a_draft_typed_on_a_conflicted_row_is_review_only_after_discard_and_reload(self):
        """#1491: a new lineage typed on another tab's conflicted row must not
        claim the newer note as its base."""
        server, page, context = self.start()
        work = server.ids['work_a']
        self.offline(page, context)
        self.set_notes(page, 'This device wrote B')
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 1)
        self.other_device_writes_research(server, work, 'Other device wrote C')
        self.reconnect(page, context)
        self.conflicts(page, 'SET_WORK_RESEARCH_NOTE', 1)
        other = context.new_page()
        other.goto(page.url, wait_until='domcontentloaded')
        other.wait_for_selector('.CodeMirror')
        other.wait_for_function(
            "() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        self.assertEqual(self.editor_text(other), 'This device wrote B')
        self.type_marker(other, ' plus')
        self.wait_recorded(other, work, ' plus')
        # The document is lost before the debounced save would enqueue B plus.
        other.evaluate("() => prksGetFocusedTabContext().clearTimer('saveNotesTimeout')")

        other.locator('button.settings-btn').click()
        other.locator('#prks-settings-tab-diagnostics').click()
        panel = other.locator('#prks-settings-panel-diagnostics')
        panel.get_by_role('button', name='Discard local change', exact=True).click()
        wait_for_async(other, "() => prksSync.store.listOperations().then(rows => rows.length === 0)")
        page.close()
        # Only this tab's lineage is left, so nothing else forces a review.
        other.evaluate("""async (workId) => {
            const store = window.prksEditorRecovery.runtime().store;
            for (const row of await store.listByEntity('work-research-note', workId)) {
                const body = await store.getBody(row.draftId);
                if (body && body.body === 'This device wrote B') await store.discard(row.draftId);
            }
        }""", work)
        other.reload(wait_until='domcontentloaded')
        other.wait_for_selector('.CodeMirror')
        other.wait_for_function("() => !!prksGetFocusedTabContext().ui.researchNotesRecovery")
        notice = self.recovery_notice(other)
        self.assertEqual([c['reason'] for c in notice['candidates']], ['base-unverified'], notice)
        self.assertEqual(self.editor_text(other), 'Other device wrote C')
        # prks-allow-wait-for-timeout: an automatic restore would save within the 2 s debounce
        other.wait_for_timeout(3000)
        self.assertEqual(self.note_rows(other), [])
        self.assertEqual(self.server_text(server, work), 'Other device wrote C')

    def test_offline_reload_keeps_the_text_until_the_server_can_be_checked(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_text(server, work)
        self.offline(page, context)
        self.type_marker(page, ' Typed offline')
        self.wait_recorded(page, work, ' Typed offline')
        self.leave_after(page, 100)
        page.wait_for_function(
            "() => !!prksGetFocusedTabContext().ui.researchNotesRecovery")
        self.assertEqual([c['reason'] for c in self.recovery_notice(page)['candidates']], ['base-unverified'])
        self.assertEqual(self.editor_text(page), original)
        self.assertEqual(self.note_rows(page), [])
        # Review never claims the cached note was checked, and offers only a comparison.
        dialog = self.open_review(page)
        dialog.locator('[data-prks-role="editor-recovery-current"]', has_text='not checked with the server').wait_for()
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-restore"]').count(), 0)
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-compare-btn"]').count(), 1)
        self.close_review(page)
        self.assertEqual(len(self.records(page, work)), 1)
        self.reconnect(page, context)
        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')
        self.assert_restored_and_saved(server, page, work, original + ' Typed offline')

    def test_blocked_body_survives_reload_and_resumes_on_its_own_predecessor(self):
        """#465/#475: A is attempted and fails, B waits behind it (scope_busy).

        After a reload B is restored as blocked in the same lineage, A is
        still the only queued row, and once A is acknowledged B is sent on the
        revision A's acknowledgement returned (#1678)."""
        server, page, context = self.start()
        work = server.ids['work_a']
        sent = []
        page.on('response', lambda response: sent.append(response)
                if response.request.method == 'POST' and urlparse(response.url).path == '/api/sync/operations'
                and response.ok else None)
        page.route('**/api/sync/operations', lambda route: route.abort('connectionrefused'))
        self.set_notes(page, 'Body A')
        wait_for_async(
            page,
            """() => prksSync.store.listOperations().then(rows => rows.some(r =>
                r.operation === 'SET_WORK_RESEARCH_NOTE' && r.attempt_count > 0
                && r.status === 'pending'))""",
            timeout=15000,
            message='A was never attempted')
        self.set_notes(page, 'Body A then B')
        page.locator('[data-prks-role="editor-status"]', has_text='Still syncing').wait_for()
        wait_for_async(
            page,
            """(workId) => window.prksEditorRecovery.runtime().store.listByEntity('work-research-note', workId)
                .then(rows => rows.some(r => r.pipeline && r.pipeline.state === 'blocked'))""",
            arg=work,
            timeout=5000,
            message='the blocked state never reached recovery storage')

        [before] = self.records(page, work)
        [held] = self.note_ops(page)

        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')
        page.wait_for_function(
            "() => prksGetFocusedTabContext().getResource('workNotes')?.editor.value() === 'Body A then B'")
        page.locator('[data-prks-role="editor-status"]', has_text='Still syncing').wait_for()
        self.assertIsNone(self.recovery_notice(page))
        self.assertEqual(self.note_ops(page), [held])
        self.assertEqual(held['text'], 'Body A')
        self.assertNotEqual(self.server_text(server, work), 'Body A then B')
        [record] = self.records(page, work)
        self.assertEqual(record['body'], 'Body A then B')
        self.assertEqual(record['draftId'], before['draftId'])
        self.assertEqual(record['owner']['runtimeId'], before['owner']['runtimeId'])
        self.assertNotEqual(record['owner']['pageInstanceId'], before['owner']['pageInstanceId'])
        self.assertEqual(record['base']['revision'], held['base_revision'])
        self.assertEqual(record['pipeline']['ownQueued']['opId'], held['op_id'])

        page.unroute('**/api/sync/operations')
        page.evaluate('() => prksSync.wake()')
        self.wait_server_text(page, work, 'Body A then B')
        self.wait_no_records(page, work)
        notes = [(response.request.post_data_json, response.json()) for response in sent
                 if (response.request.post_data_json or {}).get('operation') == 'SET_WORK_RESEARCH_NOTE']
        self.assertEqual([body['payload']['text'] for body, _ in notes], ['Body A', 'Body A then B'])
        self.assertEqual(notes[0][0]['op_id'], held['op_id'])
        self.assertEqual(notes[1][0]['base_revision'], notes[0][1]['server_revision'])
        page.locator('[data-prks-role="editor-status"]', has_text='All changes saved').wait_for()

    def test_text_typed_after_leave_and_return_behind_a_queued_save_is_restored_in_the_pane(self):
        """#1535: A is queued, the user leaves the Work and comes back, then
        types B. After a reload B comes back in the same pane, not in Review,
        and is sent once A is acknowledged."""
        server, page, context = self.start()
        work = server.ids['work_a']
        page.route('**/api/sync/operations', lambda route: route.abort('connectionrefused'))
        self.set_notes(page, 'Body A')
        self.pending(page, 'SET_WORK_RESEARCH_NOTE', 1)
        o._open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector('.CodeMirror')
        self.assertEqual(self.editor_text(page), 'Body A')
        self.set_notes(page, 'Body A then B')
        self.wait_recorded(page, work, 'Body A then B')
        self.assertEqual(self.note_rows(page), ['Body A'])

        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')
        page.wait_for_function(
            "() => prksGetFocusedTabContext().getResource('workNotes')?.editor.value() === 'Body A then B'")
        self.assertIsNone(self.recovery_notice(page))
        self.assertEqual(len(self.records(page, work)), 1)

        page.unroute('**/api/sync/operations')
        page.evaluate('() => prksSync.wake()')
        self.wait_server_text(page, work, 'Body A then B')
        self.wait_no_records(page, work)

    def test_two_tabs_on_one_work_keep_separate_recovery_records(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        other = context.new_page()
        other.on('dialog', lambda d: (self.dialogs.append(d.type), d.accept()))
        other.goto(page.url, wait_until='domcontentloaded')
        other.wait_for_selector('.CodeMirror')
        other.wait_for_function(
            "() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        self.type_marker(page, ' From tab one')
        self.type_marker(other, ' From tab two')
        self.wait_recorded(page, work, ' From tab one')
        self.wait_recorded(page, work, ' From tab two')
        records = self.records(page, work)
        self.assertEqual(len(records), 2)
        self.assertEqual(len({r['draftId'] for r in records}), 2)
        self.assertEqual(len({r['owner']['pageInstanceId'] for r in records}), 2)
        self.assertEqual(sorted(r['body'][-13:] for r in records), sorted([' From tab one', ' From tab two']))


# The runtime exists once browser-scope.js confirmed the signed-in scope (#629).
_RECOVERY_READY = "() => !!window.prksEditorRecovery && !!window.prksEditorRecovery.runtime()"


_WITHOUT_RECOVERY_STORAGE = """
    (() => {
        const open = IDBFactory.prototype.open;
        IDBFactory.prototype.open = function (name) {
            if (String(name).indexOf('prks-editor-recovery-v2:') === 0) throw new DOMException('Recovery storage refused', 'QuotaExceededError');
            return open.apply(this, arguments);
        };
    })();
"""


class ResearchNotesTabCloseAndReviewTests(_RecoveryPage, unittest.TestCase):
    """#466 slice 3: text from a browser tab that was closed is recovered in a
    new tab when nothing can be overwritten; everything else is a notice and
    a Review dialog, where nothing changes until the user chooses."""

    def new_tab(self, context, server):
        tab = context.new_page()
        tab.on('dialog', lambda d: (self.dialogs.append(d.type), d.accept()))
        tab.goto(server.origin + '/#/works/' + server.ids['work_a'], wait_until='domcontentloaded')
        tab.wait_for_selector('.CodeMirror')
        tab.wait_for_function(
            "() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        return tab

    def hold_saves(self, page):
        # The tab closes before its 2 s semantic save, however slow the
        # runner is: these tests are about the draft, not the save timing.
        page.evaluate('() => { window.prksScheduleWorkResearchNotesSave = () => {}; }')

    def close_tab(self, page):
        # A user closing the tab: beforeunload runs, then the final pagehide.
        page.close(run_before_unload=True)

    def other_tab(self, context, page):
        tab = context.new_page()
        tab.on('dialog', lambda d: (self.dialogs.append(d.type), d.accept()))
        tab.goto(page.url, wait_until='domcontentloaded')
        tab.wait_for_selector('.CodeMirror')
        tab.wait_for_function(
            "() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        return tab

    def owners(self, page, work):
        return sorted(r['owner']['pageInstanceId'] for r in self.records(page, work))

    def test_tab_closed_within_500_ms_is_recovered_in_a_new_tab(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_text(server, work)
        self.type_marker(page, ' Closed tab')
        # prks-allow-wait-for-timeout: the contract is "close the tab within 500 ms of the last keystroke"
        page.wait_for_timeout(150)
        self.close_tab(page)
        tab = self.new_tab(context, server)
        tab.locator('[data-prks-role="editor-status"]', has_text='Restored unsaved changes').wait_for()
        self.assertEqual(self.notice(tab).count(), 0)
        self.assert_restored_and_saved(server, tab, work, original + ' Closed tab')

    def test_tab_closed_on_the_lan_without_web_locks_is_recovered(self):
        server, page, context = self.start(without_locks=True)
        work = server.ids['work_a']
        original = self.server_text(server, work)
        self.type_marker(page, ' Closed on the LAN')
        # prks-allow-wait-for-timeout: the contract is "close the tab within 500 ms of the last keystroke"
        page.wait_for_timeout(400)
        self.close_tab(page)
        tab = self.new_tab(context, server)
        self.assertFalse(tab.evaluate('() => !!navigator.locks'))
        self.assert_restored_and_saved(server, tab, work, original + ' Closed on the LAN')

    def test_server_change_after_tab_close_needs_review_and_reconciles_explicitly(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        self.hold_saves(page)
        self.type_marker(page, ' Mine')
        self.wait_recorded(page, work, ' Mine')
        mine = self.records(page, work)[0]['body']
        self.close_tab(page)
        self.other_device_writes_research(server, work, 'Another device wrote this.')
        tab = self.new_tab(context, server)
        self.notice(tab).wait_for()
        self.assertIn('Unsaved file notes from an earlier session are available.', self.notice(tab).inner_text())
        self.assertEqual(self.editor_text(tab), 'Another device wrote this.')
        self.assertEqual(self.note_rows(tab), [])
        tab.set_viewport_size({'width': 390, 'height': 844})
        dialog = self.open_review(tab)
        dialog.locator('[data-prks-role="editor-recovery-reason"]', has_text='The note changed after this text was typed').wait_for()
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-origin"]').inner_text(), 'A browser tab that was closed')
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-restore"]').count(), 0)
        dialog.locator('[data-prks-role="editor-recovery-compare-btn"]').click()
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-current-text"]').input_value(), 'Another device wrote this.')
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-chosen-text"]').input_value(), mine)
        dialog.locator('[data-prks-role="editor-recovery-append"]').click()
        chosen = mine + '\n\nAnother device wrote this.'
        field = dialog.locator('[data-prks-role="editor-recovery-chosen-text"]')
        self.assertEqual(field.input_value(), chosen)
        self.assertTrue(dialog.locator('[data-prks-role="editor-recovery-append"]').is_disabled())
        field.focus()
        tab.set_viewport_size({'width': 390, 'height': 432})
        tab.wait_for_function('''() => {
            const field = document.querySelector('#recovery-chosen').getBoundingClientRect();
            const footer = document.querySelector('.editor-recovery-review__actions').getBoundingClientRect();
            return field.top >= 0 && field.bottom <= footer.top + 1 && footer.bottom <= innerHeight;
        }''')
        # Nothing is written before the explicit, confirmed choice.
        self.assertEqual(self.note_rows(tab), [])
        # Escape asks before the combined text is dropped; Keep editing keeps it.
        tab.keyboard.press('Escape')
        tab.locator('#prks-modal-confirm-title', has_text='Discard the combined text?').wait_for()
        tab.locator('#prks-modal-confirm-cancel').click()
        tab.locator('#prks-modal-confirm').wait_for(state='hidden')
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-chosen-text"]').input_value(), chosen)
        dialog.locator('[data-prks-role="editor-recovery-replace"]').click()
        tab.locator('#prks-modal-confirm-ok').click()
        tab.locator('[data-prks-role="editor-recovery-review"]').wait_for(state='detached')
        self.wait_server_text(tab, work, chosen)
        self.wait_no_records(tab, work)
        self.assertEqual(self.notice(tab).count(), 0)

    def test_review_copy_actions_put_their_text_on_the_real_clipboard(self):
        """#532: Copy text, Copy current note and Copy edited text reach the
        clipboard through the page's own helper, with no stub."""
        server, page, context = self.start()
        work = server.ids['work_a']
        self.grant_clipboard(context, server)
        self.hold_saves(page)
        self.type_marker(page, ' Copy me')
        self.wait_recorded(page, work, ' Copy me')
        mine = self.records(page, work)[0]['body']
        self.close_tab(page)
        self.other_device_writes_research(server, work, 'Another device wrote this.')
        tab = self.new_tab(context, server)
        self.notice(tab).wait_for()
        dialog = self.open_review(tab)
        dialog.locator('[data-prks-role="editor-recovery-copy"]').click()
        dialog.locator('[data-prks-role="editor-recovery-copy"]', has_text='Copied').wait_for()
        self.wait_clipboard(tab, mine)
        dialog.locator('[data-prks-role="editor-recovery-compare-btn"]').click()
        dialog.locator('[data-prks-role="editor-recovery-copy-current"]').click()
        dialog.locator('[data-prks-role="editor-recovery-copy-current"]', has_text='Copied').wait_for()
        self.wait_clipboard(tab, 'Another device wrote this.')
        chosen = 'Kept by hand. ' + mine
        dialog.locator('[data-prks-role="editor-recovery-chosen-text"]').fill(chosen)
        # The editor goes away: the edited text stays in Review, only to copy.
        tab.evaluate("() => { location.hash = '#/folders'; }")
        leftover = dialog.locator('[data-prks-role="editor-recovery-leftover"]')
        leftover.wait_for()
        self.assertIn('not saved anywhere', leftover.inner_text())
        leftover.locator('[data-prks-role="editor-recovery-copy-leftover"]').click()
        leftover.locator('[data-prks-role="editor-recovery-copy-leftover"]', has_text='Copied').wait_for()
        self.wait_clipboard(tab, chosen)
        # Copying wrote nothing and kept the draft for review.
        self.assertEqual(self.note_rows(tab), [])
        self.assertEqual(self.server_text(server, work), 'Another device wrote this.')
        self.assertEqual(len(self.records(tab, work)), 1)
        # An empty body (a note cleared before the tab closed) is copied, not skipped.
        tab.evaluate("() => window.prksCopyTextToClipboard('')")
        self.wait_clipboard(tab, '')

    def test_review_copy_falls_back_when_the_clipboard_api_refuses(self):
        """The textarea fallback still copies when writeText is refused (#532)."""
        server, page, context = self.start()
        work = server.ids['work_a']
        self.grant_clipboard(context, server)
        self.hold_saves(page)
        self.type_marker(page, ' Fallback copy')
        self.wait_recorded(page, work, ' Fallback copy')
        mine = self.records(page, work)[0]['body']
        self.close_tab(page)
        self.other_device_writes_research(server, work, 'Another device wrote this.')
        tab = self.new_tab(context, server)
        self.notice(tab).wait_for()
        dialog = self.open_review(tab)
        tab.evaluate("""() => {
            window.__refusedWrites = 0;
            navigator.clipboard.writeText = () => {
                window.__refusedWrites += 1;
                return Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError'));
            };
        }""")
        copy = dialog.locator('[data-prks-role="editor-recovery-copy"]')
        copy.click()
        dialog.locator('[data-prks-role="editor-recovery-copy"]', has_text='Copied').wait_for()
        self.wait_clipboard(tab, mine)
        self.assertEqual(tab.evaluate('() => window.__refusedWrites'), 1)
        # An empty body through the fallback replaces the clipboard too.
        tab.evaluate("() => window.prksCopyTextToClipboard('')")
        self.wait_clipboard(tab, '')
        self.assertEqual(tab.evaluate('() => window.__refusedWrites'), 2)
        # The fallback's hidden textarea is gone and focus stays on the button.
        self.assertEqual(tab.evaluate('() => document.querySelectorAll("body > textarea").length'), 0)
        self.assertEqual(tab.evaluate('() => document.activeElement && document.activeElement.dataset.prksRole'), 'editor-recovery-copy')

    def test_two_closed_tabs_show_both_drafts_and_apply_neither(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_text(server, work)
        second = self.other_tab(context, page)
        self.hold_saves(page)
        self.hold_saves(second)
        self.type_marker(page, ' From tab one')
        self.type_marker(second, ' From tab two')
        self.wait_recorded(page, work, ' From tab one')
        self.wait_recorded(page, work, ' From tab two')
        self.close_tab(page)
        self.close_tab(second)
        tab = self.new_tab(context, server)
        self.notice(tab).wait_for()
        self.assertIn('2 unsaved drafts of file notes', self.notice(tab).inner_text())
        self.assertEqual(self.editor_text(tab), original)
        self.assertEqual(self.note_rows(tab), [])
        dialog = self.open_review(tab)
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-candidate"]').count(), 2)
        # Choosing one restores exactly that one; the other stays for review.
        dialog.locator('[data-prks-role="editor-recovery-candidate"]').filter(has=tab.locator('input')).nth(1).click()
        chosen = dialog.locator('[data-prks-role="editor-recovery-text"]').input_value()
        dialog.locator('[data-prks-role="editor-recovery-restore"]').click()
        dialog.wait_for(state='detached')
        tab.wait_for_function(
            "text => prksGetFocusedTabContext().getResource('workNotes')?.editor.value() === text", arg=chosen)
        self.notice(tab).filter(has_text='Unsaved file notes from an earlier session are available.').wait_for()
        self.wait_server_text(tab, work, chosen)
        # The restored draft goes once its save is acknowledged; the other stays.
        self.wait_record_count(tab, work, 1)

    def test_a_tab_already_open_learns_of_a_draft_another_tab_left_on_close(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_text(server, work)
        survivor = self.other_tab(context, page)
        self.hold_saves(page)
        self.type_marker(page, ' Left behind')
        self.wait_recorded(page, work, ' Left behind')
        self.assertEqual(self.notice(survivor).count(), 0)
        self.close_tab(page)
        # No remount: the open pane re-plans when the other tab's close is recorded.
        self.notice(survivor).wait_for()
        self.assertEqual(self.editor_text(survivor), original)
        self.assertEqual(self.note_rows(survivor), [])

    def test_a_live_editor_in_another_tab_is_never_adopted(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_text(server, work)
        self.hold_saves(page)
        self.type_marker(page, ' Still typing')
        self.wait_recorded(page, work, ' Still typing')
        owners = self.owners(page, work)
        tab = self.new_tab(context, server)
        self.assertEqual(self.editor_text(tab), original)
        # Another live editor's text is that editor's: no notice, no adoption.
        self.assertEqual(self.notice(tab).count(), 0)
        self.assertEqual(self.owners(tab, work), owners)
        self.assertTrue(self.editor_text(page).endswith(' Still typing'))

    def test_a_crashed_lan_tab_is_offered_for_review_only(self):
        server, page, context = self.start(without_locks=True)
        work = server.ids['work_a']
        original = self.server_text(server, work)
        self.hold_saves(page)
        self.type_marker(page, ' Before the crash')
        self.wait_recorded(page, work, ' Before the crash')
        owners = self.owners(page, work)
        # No final pagehide and no Web Locks: nothing proves the page is gone.
        from playwright.sync_api import Error as PlaywrightError
        # Wait for the renderer to be gone before opening the next tab, so the
        # new tab never lands in the dying process.
        with page.expect_event('crash', timeout=15000):
            try:
                page.goto('chrome://crash', timeout=5000)
            except PlaywrightError:
                pass
        tab = self.new_tab(context, server)
        self.notice(tab).wait_for()
        self.assertEqual(self.editor_text(tab), original)
        dialog = self.open_review(tab)
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-origin"]').inner_text(), 'Another tab that may still be open')
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-restore"]').count(), 0)
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-compare-btn"]').count(), 0)
        self.assertTrue(dialog.locator('[data-prks-role="editor-recovery-text"]').input_value().endswith(' Before the crash'))
        self.close_review(tab)
        self.assertEqual(self.owners(tab, work), owners)
        self.assertEqual(self.note_rows(tab), [])

    def test_an_ownership_change_while_review_is_open_is_refused(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_text(server, work)
        second = self.other_tab(context, page)
        self.hold_saves(page)
        self.hold_saves(second)
        self.type_marker(page, ' One')
        self.type_marker(second, ' Two')
        self.wait_recorded(page, work, ' One')
        self.wait_recorded(page, work, ' Two')
        self.close_tab(page)
        self.close_tab(second)
        tab = self.new_tab(context, server)
        dialog = self.open_review(tab)
        draft = dialog.locator('[data-prks-role="editor-recovery-candidate"]').first.get_attribute('data-draft-id')
        # Another tab adopts the shown draft while Review is open.
        tab.evaluate(
            """async (draftId) => {
                const store = window.prksEditorRecovery.runtime().store;
                const record = await store.get(draftId);
                await store.adopt(draftId, record.owner.pageInstanceId,
                    { runtimeId: null, pageInstanceId: 'p-another-tab', paneId: 'tab-x', claimedAt: Date.now() });
            }""",
            draft)
        dialog.locator('[data-prks-role="editor-recovery-restore"]').click()
        dialog.locator('[data-prks-role="editor-recovery-message"]', has_text='This draft changed').wait_for()
        self.assertEqual(self.editor_text(tab), original)
        self.assertIn('p-another-tab', self.owners(tab, work))
        self.assertEqual(self.note_rows(tab), [])

    def test_storage_failure_warns_and_keeps_the_leave_guard_until_saved(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_text(server, work)
        context.add_init_script(_WITHOUT_RECOVERY_STORAGE)
        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')
        page.wait_for_function(
            "() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        page.route('**/api/sync/operations', lambda route: route.abort('connectionrefused'))
        self.type_marker(page, ' Unprotected')
        warning = page.locator('[data-prks-role="editor-recovery-unprotected"]')
        warning.wait_for()
        self.assertIn('Not protected if the browser closes', warning.inner_text())
        self.assertTrue(page.evaluate('() => window.prksEditorRecovery.runtime().writers.leaveGuardActive()'))
        # Leaving now asks first.
        page.remove_listener('dialog', self._dialog_handler)
        with page.expect_event('dialog', timeout=10000) as prompt:
            page.close(run_before_unload=True)
        self.assertEqual(prompt.value.type, 'beforeunload')
        prompt.value.dismiss()
        self.assertFalse(page.is_closed())
        page.unroute('**/api/sync/operations')
        page.evaluate('() => prksSync.wake()')
        self.wait_server_text(page, work, original + ' Unprotected')
        warning.wait_for(state='detached')
        self.assertFalse(page.evaluate('() => window.prksEditorRecovery.runtime().writers.leaveGuardActive()'))

    def test_hiding_the_notice_or_closing_review_keeps_the_draft_and_discard_is_final(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        self.hold_saves(page)
        self.type_marker(page, ' Keep me')
        self.wait_recorded(page, work, ' Keep me')
        self.close_tab(page)
        self.other_device_writes_research(server, work, 'Another device wrote this.')
        tab = self.new_tab(context, server)
        self.notice(tab).wait_for()
        self.notice(tab).locator('[data-prks-role="editor-recovery-hide"]').click()
        self.notice(tab).wait_for(state='detached')
        self.assertEqual(len(self.records(tab, work)), 1)
        # Back on the next mount; Escape and Close change nothing.
        tab.reload(wait_until='domcontentloaded')
        tab.wait_for_selector('.CodeMirror')
        self.notice(tab).wait_for()
        self.open_review(tab)
        tab.keyboard.press('Escape')
        tab.locator('[data-prks-role="editor-recovery-review"]').wait_for(state='detached')
        self.assertEqual(len(self.records(tab, work)), 1)
        dialog = self.open_review(tab)
        dialog.locator('[data-prks-role="editor-recovery-discard"]').click()
        tab.locator('#prks-modal-confirm-ok').click()
        dialog.locator('[data-prks-role="editor-recovery-empty"]').wait_for()
        self.close_review(tab)
        self.notice(tab).wait_for(state='detached')
        self.wait_no_records(tab, work)
        tab.reload(wait_until='domcontentloaded')
        tab.wait_for_selector('.CodeMirror')
        tab.wait_for_function(
            "() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        self.assertEqual(self.notice(tab).count(), 0)
        self.assertEqual(self.records(tab, work), [])
        self.assertEqual(self.editor_text(tab), 'Another device wrote this.')
        self.assertEqual(self.server_text(server, work), 'Another device wrote this.')

    def test_leaving_the_work_closes_review_without_acting(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        self.hold_saves(page)
        self.type_marker(page, ' Pending review')
        self.wait_recorded(page, work, ' Pending review')
        self.close_tab(page)
        self.other_device_writes_research(server, work, 'Another device wrote this.')
        tab = self.new_tab(context, server)
        self.open_review(tab)
        tab.evaluate("() => { location.hash = '#/folders'; }")
        tab.wait_for_function("() => location.hash === '#/folders'")
        tab.locator('[data-prks-role="editor-recovery-review"]').wait_for(state='detached')
        self.assertEqual(len(self.records(tab, work)), 1)
        self.assertEqual(self.note_rows(tab), [])


_REMINDER_RECORDS = _RECOVERY_RECORDS.replace("'work-research-note'", "'work-private-note'")


class WorkRemindersRecoveryTests(_RecoveryPage, unittest.TestCase):
    """#474 slice 4: Work Reminders text typed inside the 850 ms save debounce
    survives a reload or a closed tab on the same recovery runtime as Research
    Notes, and an unsafe draft is a notice in the Reminders card."""

    new_tab = ResearchNotesTabCloseAndReviewTests.new_tab
    close_tab = ResearchNotesTabCloseAndReviewTests.close_tab

    def field(self, page, server):
        return page.locator('#prks-private-notes-work-' + server.ids['work_a'])

    def status(self, page, server):
        return page.locator('#prks-private-notes-status-work-' + server.ids['work_a'])

    def type_reminder(self, page, server, marker):
        field = self.field(page, server)
        field.click()
        page.keyboard.press('Control+End')
        page.keyboard.type(marker)
        self.status(page, server).filter(has_text='Drafting').wait_for()

    def hold_reminder_saves(self, page):
        # The tab closes before its 850 ms save, however slow the runner is.
        page.evaluate('() => { window.prksPrivateNotesArmSave = () => {}; }')

    def reminder_records(self, page, work):
        return page.evaluate(_REMINDER_RECORDS, work)

    def wait_reminder_recorded(self, page, work, marker):
        wait_for_async(
            page,
            '([workId, marker]) => (' + _REMINDER_RECORDS + ')(workId).then(rows => rows.some(r => (r.body || "").endsWith(marker)))',
            arg=[work, marker],
            timeout=5000,
            message='the Reminders edit never reached recovery storage')

    def wait_no_reminder_records(self, page, work):
        wait_for_async(
            page,
            '(workId) => (' + _REMINDER_RECORDS + ')(workId).then(rows => rows.length === 0)',
            arg=work,
            timeout=15000,
            message='the Reminders recovery record outlived the acknowledgement')

    def reminder_rows(self, page):
        return page.evaluate("""() => prksSync.store.listOperations().then(rows => rows
            .filter(r => r.operation === 'SET_WORK_PRIVATE_NOTE').map(r => r.payload.text))""")

    def server_reminder(self, server, work):
        from backend.domain.works import work_commands
        return require(self.db_for(server).run(work_commands.detail, work))['private_notes'] or ''

    def set_server_reminder(self, server, work, text):
        from backend.domain.works import notes

        self.db_for(server).command(
            lambda scope: notes.set_note(scope, work, notes.PRIVATE, text))

    def wait_server_reminder(self, page, work, text):
        wait_for_async(
            page,
            """([id, text]) => fetch('/api/works/' + encodeURIComponent(id), { cache: 'no-store' })
                .then(r => r.json()).then(w => (w.private_notes || '') === text)""",
            arg=[work, text],
            timeout=30000,
            message='the server never received the Reminders text')

    def reminders_notice(self, page):
        return page.locator('.prks-private-notes-card [data-prks-role="editor-recovery-drafts"]')

    def open_reminders_review(self, page):
        self.reminders_notice(page).locator('[data-prks-role="editor-recovery-open-review"]').click()
        dialog = page.locator('[data-prks-role="editor-recovery-review"]')
        dialog.wait_for()
        dialog.locator('[data-prks-role="editor-recovery-candidate"], [data-prks-role="editor-recovery-empty"]').first.wait_for()
        return dialog

    def assert_reminder_restored_and_saved(self, server, page, work, expected):
        page.wait_for_function(
            "([sel, text]) => (document.querySelector(sel) || {}).value === text",
            arg=['#prks-private-notes-work-' + work, expected])
        self.assertEqual(self.reminders_notice(page).count(), 0)
        self.wait_server_reminder(page, work, expected)
        self.wait_no_reminder_records(page, work)
        self.assertEqual(page.evaluate(_RECOVERY_IDLE), {'pending': 0, 'guard': False, 'unloadListeners': False})

    def test_reminders_reload_within_500_ms_restores_the_exact_text_and_saves_it(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_reminder(server, work)
        self.type_reminder(page, server, ' Reminder 500')
        self.wait_reminder_recorded(page, work, ' Reminder 500')
        # Recoverable is not saved: nothing is queued inside the debounce.
        self.assertEqual(self.reminder_rows(page), [])
        self.leave_after(page, 150)
        self.status(page, server).filter(has_text='Restored unsaved changes').wait_for()
        self.assert_reminder_restored_and_saved(server, page, work, original + ' Reminder 500')

    def test_reminders_tab_closed_within_500_ms_is_recovered_in_a_new_tab(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_reminder(server, work)
        self.type_reminder(page, server, ' Closed reminder')
        # prks-allow-wait-for-timeout: the contract is "close the tab within 500 ms of the last keystroke"
        page.wait_for_timeout(150)
        self.close_tab(page)
        tab = self.new_tab(context, server)
        self.assert_reminder_restored_and_saved(server, tab, work, original + ' Closed reminder')

    def test_reminders_tab_closed_on_the_lan_without_web_locks_is_recovered(self):
        server, page, context = self.start(without_locks=True)
        work = server.ids['work_a']
        original = self.server_reminder(server, work)
        self.type_reminder(page, server, ' LAN reminder')
        # prks-allow-wait-for-timeout: the contract is "close the tab within 500 ms of the last keystroke"
        page.wait_for_timeout(400)
        self.close_tab(page)
        tab = self.new_tab(context, server)
        self.assertFalse(tab.evaluate('() => !!navigator.locks'))
        self.assert_reminder_restored_and_saved(server, tab, work, original + ' LAN reminder')

    def test_reminders_changed_elsewhere_after_close_needs_review_and_is_never_applied(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        self.hold_reminder_saves(page)
        self.type_reminder(page, server, ' Mine')
        self.wait_reminder_recorded(page, work, ' Mine')
        self.close_tab(page)
        self.set_server_reminder(server, work, 'Another device wrote this reminder.')
        tab = self.new_tab(context, server)
        self.reminders_notice(tab).wait_for()
        self.assertEqual(self.field(tab, server).input_value(), 'Another device wrote this reminder.')
        dialog = self.open_reminders_review(tab)
        self.assertIn('Reminders', dialog.inner_text())
        self.assertTrue(dialog.locator('[data-prks-role="editor-recovery-text"]').input_value().endswith(' Mine'))
        self.assertEqual(self.reminder_rows(tab), [])
        dialog.locator('[data-prks-role="editor-recovery-discard"]').click()
        tab.locator('#prks-modal-confirm-ok').click()
        dialog.locator('[data-prks-role="editor-recovery-empty"]').wait_for()
        self.close_review(tab)
        self.wait_no_reminder_records(tab, work)
        self.assertEqual(self.server_reminder(server, work), 'Another device wrote this reminder.')

    def test_a_crashed_lan_tab_reminder_is_offered_for_review_only(self):
        server, page, context = self.start(without_locks=True)
        work = server.ids['work_a']
        original = self.server_reminder(server, work)
        self.hold_reminder_saves(page)
        self.type_reminder(page, server, ' Before the crash')
        self.wait_reminder_recorded(page, work, ' Before the crash')
        from playwright.sync_api import Error as PlaywrightError
        with page.expect_event('crash', timeout=15000):
            try:
                page.goto('chrome://crash', timeout=5000)
            except PlaywrightError:
                pass
        tab = self.new_tab(context, server)
        self.reminders_notice(tab).wait_for()
        self.assertEqual(self.field(tab, server).input_value(), original)
        dialog = self.open_reminders_review(tab)
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-origin"]').inner_text(), 'Another tab that may still be open')
        self.assertEqual(dialog.locator('[data-prks-role="editor-recovery-restore"]').count(), 0)
        self.close_review(tab)
        self.assertEqual(len(self.reminder_records(tab, work)), 1)
        self.assertEqual(self.reminder_rows(tab), [])

    def test_reminders_storage_failure_warns_and_keeps_the_leave_guard_until_saved(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        original = self.server_reminder(server, work)
        context.add_init_script(_WITHOUT_RECOVERY_STORAGE)
        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')
        self.field(page, server).wait_for()
        page.route('**/api/sync/operations', lambda route: route.abort('connectionrefused'))
        self.type_reminder(page, server, ' Unprotected')
        warning = page.locator('.prks-private-notes-card [data-prks-role="editor-recovery-unprotected"]')
        warning.wait_for()
        self.assertTrue(page.evaluate('() => window.prksEditorRecovery.runtime().writers.leaveGuardActive()'))
        # Queued is not saved: the guard holds while the row cannot be sent.
        wait_for_async(page, "() => prksSync.store.listOperations().then(rows => rows.some(r => r.operation === 'SET_WORK_PRIVATE_NOTE'))",
                       timeout=10000, message='the Reminders save never queued')
        self.assertTrue(page.evaluate('() => window.prksEditorRecovery.runtime().writers.leaveGuardActive()'))
        page.unroute('**/api/sync/operations')
        page.evaluate('() => prksSync.wake()')
        self.wait_server_reminder(page, work, original + ' Unprotected')
        warning.wait_for(state='detached')
        self.assertFalse(page.evaluate('() => window.prksEditorRecovery.runtime().writers.leaveGuardActive()'))


_WORK_RECOVERY_RECORDS = """
    (workId) => window.prksEditorRecovery.runtime().store.listAll()
        .then(rows => rows.filter(r => r.entityId === workId).map(r => r.kind + ':' + r.status))
"""


class WorkDeleteRecoveryCleanupTests(_RecoveryPage, unittest.TestCase):
    """#533: a Work delete keeps its recovery drafts while it is only requested,
    and removes them once the server confirms the Work is gone."""

    field = WorkRemindersRecoveryTests.field
    status = WorkRemindersRecoveryTests.status
    type_reminder = WorkRemindersRecoveryTests.type_reminder
    hold_reminder_saves = WorkRemindersRecoveryTests.hold_reminder_saves
    wait_reminder_recorded = WorkRemindersRecoveryTests.wait_reminder_recorded
    close_tab = ResearchNotesTabCloseAndReviewTests.close_tab

    def work_records(self, page, work):
        return page.evaluate(_WORK_RECOVERY_RECORDS, work)

    def open_delete_confirm(self, page):
        o._open_details_drawer_if_tiled(page)
        advanced = page.locator('.work-details-advanced')
        if advanced.get_attribute('open') is None:
            advanced.locator('summary').click()
        page.locator('.delete-work-btn').click()
        dialog = page.locator('#prks-modal-confirm:not(.hidden)', has_text='Delete file?')
        dialog.wait_for()
        return dialog

    def delete_rows(self, page):
        return page.evaluate("""() => prksSync.store.listOperations().then(rows => rows
            .filter(r => r.operation === 'DELETE_WORK').map(r => ({ status: r.status, attempts: r.attempt_count })))""")

    def test_reminders_typed_before_a_delete_stay_until_the_ack_then_are_removed(self):
        from backend.domain.works import work_commands
        server, page, context = self.start()
        work = server.ids['work_a']
        # Offline: the Reminders row the delete cancels was never sent, so the
        # recovery draft is the only copy of that text until the server confirms.
        self.offline(page, context)
        self.type_reminder(page, server, ' Deleted reminder')
        self.wait_reminder_recorded(page, work, ' Deleted reminder')

        # Cancel deletes nothing.
        dialog = self.open_delete_confirm(page)
        text = ' '.join(dialog.inner_text().split())
        self.assertIn('You cannot undo it. Text of its notes that is not saved yet can be lost too.', text)
        page.locator('#prks-modal-confirm-cancel').click()
        dialog.wait_for(state='hidden')
        self.assertEqual(self.delete_rows(page), [])
        self.assertEqual(self.work_records(page, work), ['work-private-note:active'])

        self.open_delete_confirm(page)
        page.locator('#prks-modal-confirm-ok').click()
        page.wait_for_function("() => location.hash === '#/folders'", timeout=15000)
        wait_for_async(
            page,
            """() => prksSync.store.listOperations().then(rows =>
                rows.length === 1 && rows[0].operation === 'DELETE_WORK' && rows[0].status === 'pending')""",
            timeout=15000,
            message='the delete request did not replace the unsent Reminders row')
        # Requested, not acknowledged: the draft stays.
        self.assertEqual(self.work_records(page, work), ['work-private-note:active'])
        self.assertIsNotNone(self.db_for(server).run(work_commands.detail, work))

        self.reconnect(page, context)
        wait_for_async(page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
                       timeout=30000, message='the delete was never acknowledged')
        self.assertIsNone(self.db_for(server).run(work_commands.detail, work))
        wait_for_async(
            page,
            '(workId) => (' + _WORK_RECOVERY_RECORDS + ')(workId).then(rows => rows.length === 0)',
            arg=work,
            timeout=15000,
            message='recovery drafts outlived the acknowledged delete')
        self.assertEqual(page.evaluate(_RECOVERY_IDLE), {'pending': 0, 'guard': False, 'unloadListeners': False})
        # Only a later load, finding nothing of the Work left, clears its mark.
        mark = "(workId) => localStorage.getItem(window.prksEditorRecovery.scopeNames().deletedWorkPrefix + workId)"
        self.assertIsNotNone(page.evaluate(mark, work))
        page.reload()
        # Right after the reload the recovery scope is not known yet and
        # scopeNames() is null; a throw would end the wait, so wait for it too.
        page.wait_for_function(
            """(workId) => {
                const names = window.prksEditorRecovery && window.prksEditorRecovery.scopeNames();
                return !!names && localStorage.getItem(names.deletedWorkPrefix + workId) === null;
            }""",
            arg=work, timeout=20000)

    def test_drafts_of_a_never_synced_work_deleted_from_its_own_pane_are_removed(self):
        server, page, context = self.start()
        # Offline, so the creation is never sent and the delete folds it away.
        # The video player ships in the Vue bundle, which the app shell already loaded.
        self.offline(page, context)
        page.locator('#prks-ribbon-new-file').click()
        page.wait_for_selector('#work-modal:not(.hidden):not([inert])')
        choose_video(page, 'https://www.youtube.com/watch?v=e2e0000533')
        page.locator('#work-title').fill('Never synced')
        page.locator('#save-work-btn').click()
        # The page starts on the seeded Work; wait for the new one.
        page.wait_for_function(
            "(seeded) => location.hash.indexOf('#/works/') === 0 && location.hash.indexOf(seeded) === -1",
            arg=server.ids['work_a'], timeout=20000)
        work = page.evaluate("() => decodeURIComponent(location.hash.slice('#/works/'.length).split(/[/?]/)[0])")
        field = page.locator('#prks-private-notes-work-' + work)
        field.click()
        page.keyboard.press('Control+End')
        page.keyboard.type(' Typed before it ever synced')
        page.locator('#prks-private-notes-status-work-' + work).filter(has_text='Drafting').wait_for()
        self.wait_reminder_recorded(page, work, ' Typed before it ever synced')
        self.assertEqual(self.work_records(page, work), ['work-private-note:active'])
        self.assertEqual(page.evaluate("""() => prksSync.store.listOperations().then(rows => rows
            .filter(r => r.operation === 'CREATE_WORK').map(r => r.attempt_count))"""), [0])

        # Delete File from this Work's own Details. Its navigation away is held, so the
        # cleanup runs while this pane still shows the Work and holds its Reminders session.
        page.evaluate("""() => {
            const navigate = window.prksNavigate;
            window.prksNavigate = function () {
                window.prksNavigate = navigate;
                const self = this, args = arguments;
                window.__prksReleaseNavigation = () => navigate.apply(self, args);
            };
        }""")
        self.open_delete_confirm(page)
        page.locator('#prks-modal-confirm-ok').click()
        page.wait_for_function('() => typeof window.__prksReleaseNavigation === "function"', timeout=15000)
        wait_for_async(
            page,
            '(workId) => (' + _WORK_RECOVERY_RECORDS + ')(workId).then(rows => rows.length === 0)',
            arg=work, timeout=15000, message='drafts of a folded creation outlived its deletion')
        self.assertEqual(field.count(), 1)
        page.evaluate('() => window.__prksReleaseNavigation()')
        page.wait_for_function("() => location.hash === '#/folders'", timeout=15000)
        self.assertEqual(self.work_records(page, work), [])
        self.assertEqual(page.evaluate('() => prksSync.store.listOperations().then(rows => rows.length)'), 0)
        self.assertEqual(page.evaluate(_RECOVERY_IDLE), {'pending': 0, 'guard': False, 'unloadListeners': False})

    def test_an_acknowledged_delete_interrupted_before_cleanup_is_retried_on_a_folders_load(self):
        self._retry_after_interrupted_cleanup(hold_session=False)

    def test_the_retry_runs_when_the_server_is_reachable_before_the_account_is_known(self):
        # The marks are the signed-in account's: the retry reads them once the
        # session answers, which can be after the runtime already went online.
        self._retry_after_interrupted_cleanup(hold_session=True)

    def test_a_retry_the_server_left_unanswered_runs_again_on_reconnect(self):
        self._retry_after_interrupted_cleanup(hold_session=False, drop_first_answer=True)

    def _retry_after_interrupted_cleanup(self, hold_session, drop_first_answer=False):
        from backend.domain.works import work_commands
        server, page, context = self.start()
        work = server.ids['work_a']
        # The delete was acknowledged here, but the browser stopped before the cleanup: the Work
        # is still marked, and a tab that closed before its first IndexedDB commit left the draft
        # only in its emergency key.
        page.evaluate("""(workId) => {
            const names = window.prksEditorRecovery.scopeNames();
            localStorage.setItem(names.deletedWorkPrefix + workId, JSON.stringify({ marked: 1, tried: 0 }));
            const pageInstanceId = 'p-closed-before-commit';
            localStorage.setItem(names.emergencyPrefix + pageInstanceId, JSON.stringify({
                v: 1, pageInstanceId, runtimeId: null, at: Date.now(),
                entries: [{
                    draftId: 'd-closed-before-commit', kind: 'work-private-note', entityType: 'work', entityId: workId,
                    generation: 1, committedGeneration: 0, body: 'Only in the emergency key',
                    lineage: { createdAt: Date.now(), owner: { runtimeId: null, pageInstanceId, paneId: 'tab-1' },
                               base: { revision: 0, length: 0, fingerprint: null, source: 'server',
                                       epoch: prksBrowserScope.pageEpoch() } },
                }],
            }));
        }""", work)
        self.db_for(server).run(work_commands.delete, work)
        self.close_tab(page)
        tab = context.new_page()
        tab.on('dialog', lambda d: (self.dialogs.append(d.type), d.accept()))
        held = []
        dropped = []
        if hold_session:
            tab.route('**/api/session', lambda route: held.append(route))
        if drop_first_answer:
            # The connection drops before the server answers for the marked Work.
            tab.route('**/notes-state', lambda route: (dropped.append(route.request.url), route.abort()))
        tab.goto(server.origin + '/#/folders', wait_until='domcontentloaded')
        if hold_session:
            tab.wait_for_function(
                "() => window.prksOfflineRuntimeState && window.prksOfflineRuntimeState() === 'online'",
                timeout=20000)
            self.assertTrue(held, 'the session read was not held')
            self.assertIsNone(tab.evaluate('() => window.prksEditorRecovery.scopeNames()'))
            for route in held:
                route.continue_()
            tab.unroute('**/api/session')
        tab.wait_for_selector('#sidebar')
        tab.wait_for_function(_RECOVERY_READY)
        if drop_first_answer:
            # Every attempt of the request coordinator (one try and two retries) fails.
            deadline = time.monotonic() + 20
            while len(dropped) < 3 and time.monotonic() < deadline:
                # prks-allow-wait-for-timeout: polling for a route handler to record the aborted attempts
                tab.wait_for_timeout(100)
            self.assertEqual(len(dropped), 3, 'the first retry never gave up asking the server')
            self.assertIsNotNone(tab.evaluate(
                "(workId) => localStorage.getItem(window.prksEditorRecovery.scopeNames().deletedWorkPrefix + workId)", work))
            # Offline before the route is lifted: whether the unanswered pass has ended
            # yet or not, only the reconnect may run it again.
            self.offline(tab, context)
            tab.unroute('**/notes-state')
            self.reconnect(tab, context)
        wait_for_async(
            tab,
            """(workId) => window.prksEditorRecovery.runtime().store.listAll().then(rows =>
                Object.keys(localStorage).every(k => k.indexOf(window.prksEditorRecovery.scopeNames().emergencyPrefix + 'p-closed-before-commit') !== 0) &&
                rows.every(r => r.entityId !== workId || r.status === 'discarded'))""",
            arg=work,
            timeout=20000,
            message='a draft only an emergency key held outlived its acknowledged delete')
        self.assertIsNone(tab.evaluate("(workId) => localStorage.getItem(window.prksEditorRecovery.scopeNames().deletedWorkPrefix + workId)", work))

    def test_drafts_of_a_work_missing_on_the_server_are_kept_on_the_next_load(self):
        from backend.domain.works import work_commands
        server, page, context = self.start()
        work = server.ids['work_a']
        self.hold_reminder_saves(page)
        self.type_reminder(page, server, ' Elsewhere')
        self.wait_reminder_recorded(page, work, ' Elsewhere')
        # The server no longer has the Work (deleted elsewhere, or another library on this
        # origin); this tab closes before its save. This device never saw it deleted.
        self.db_for(server).run(work_commands.delete, work)
        self.close_tab(page)
        tab = context.new_page()
        tab.on('dialog', lambda d: (self.dialogs.append(d.type), d.accept()))
        probes = []
        tab.on('request', lambda r: probes.append(r.url) if '/notes-state' in r.url else None)
        tab.goto(server.origin + '/#/folders', wait_until='domcontentloaded')
        tab.wait_for_selector('#sidebar')
        tab.wait_for_function("() => window.prksOfflineRuntimeState && window.prksOfflineRuntimeState() === 'online'", timeout=20000)
        tab.wait_for_function(_RECOVERY_READY)
        self.assertEqual(tab.evaluate(_WORK_RECOVERY_RECORDS, work), ['work-private-note:active'])
        self.assertEqual(probes, [])


_DIAG_SEED_UNREADABLE = """
    async () => {
        // A record a newer PRKS wrote (kept for that version) and two emergency
        // keys this build cannot parse: one of a newer schema, one damaged.
        const names = window.prksEditorRecovery.scopeNames();
        const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open(names.dbName, 1);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        await new Promise((resolve, reject) => {
            const tx = db.transaction(['drafts', 'bodies'], 'readwrite');
            tx.objectStore('drafts').put({ v: 99, draftId: 'd-from-newer-prks', kind: 'work-research-note',
                entityType: 'work', entityId: 'w-newer', updatedAt: 1 });
            tx.objectStore('bodies').put({ draftId: 'd-from-newer-prks', generation: 1, body: 'Text a newer PRKS kept' });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();
        localStorage.setItem(names.emergencyPrefix + 'p-newer',
            JSON.stringify({ v: 99, pageInstanceId: 'p-newer', entries: [] }));
        localStorage.setItem(names.emergencyPrefix + 'p-broken', '{"v": 1, "entr');
    }
"""


class EditorRecoveryDiagnosticsTests(_RecoveryPage, unittest.TestCase):
    """#466 slice 5: Settings → Diagnostics lists every browser-local editor
    draft apart from the sync queue, reachable without its Work, with view,
    copy and download, and a confirmed compare-and-set discard. It never
    restores, enqueues or saves, and never removes a draft on its own."""

    hold_saves = ResearchNotesTabCloseAndReviewTests.hold_saves
    close_tab = ResearchNotesTabCloseAndReviewTests.close_tab
    type_reminder = WorkRemindersRecoveryTests.type_reminder
    hold_reminder_saves = WorkRemindersRecoveryTests.hold_reminder_saves
    wait_reminder_recorded = WorkRemindersRecoveryTests.wait_reminder_recorded
    field = WorkRemindersRecoveryTests.field
    status = WorkRemindersRecoveryTests.status

    def folders_tab(self, context, server, init_script=None):
        tab = context.new_page()
        tab.on('dialog', lambda d: (self.dialogs.append(d.type), d.accept()))
        if init_script:
            tab.add_init_script(init_script)
        tab.goto(server.origin + '/#/folders', wait_until='domcontentloaded')
        tab.wait_for_selector('#sidebar')
        return tab

    def open_diagnostics(self, page):
        page.locator('button.settings-btn').click()
        page.locator('#prks-settings-tab-diagnostics').click()
        section = page.locator('[data-prks-role="editor-recovery-diagnostics"]')
        section.wait_for()
        page.wait_for_function("""() => {
            const el = document.querySelector('[data-prks-role="editor-recovery-diag-summary"]');
            return !!el && !/Loading|listed when/.test(el.textContent);
        }""", timeout=20000)
        return section

    def refresh_diagnostics(self, page, section):
        section.locator('[data-prks-role="editor-recovery-diag-refresh"]').click()
        page.wait_for_function("""() => {
            const b = document.querySelector('[data-prks-role="editor-recovery-diag-refresh"]');
            return !!b && !b.disabled && b.getAttribute('aria-busy') !== 'true';
        }""")

    def rows(self, section, source=None):
        selector = '[data-prks-role="editor-recovery-diag-row"]'
        if source:
            selector += '[data-source="%s"]' % source
        return section.locator(selector)

    def all_records(self, page):
        return page.evaluate("""() => window.prksEditorRecovery.runtime().store.listAll()
            .then(rows => rows.filter(r => r.status !== 'discarded').map(r => r.kind + ':' + r.entityId))""")

    def crash(self, page):
        from playwright.sync_api import Error as PlaywrightError
        with page.expect_event('crash', timeout=15000):
            try:
                page.goto('chrome://crash', timeout=5000)
            except PlaywrightError:
                pass

    def test_a_closed_tab_draft_of_a_work_deleted_elsewhere_is_viewed_copied_downloaded_then_discarded(self):
        from backend.domain.works import work_commands
        server, page, context = self.start()
        work = server.ids['work_a']
        self.hold_saves(page)
        self.type_marker(page, ' Only copy left')
        self.wait_recorded(page, work, ' Only copy left')
        text = self.records(page, work)[0]['body']
        self.hold_reminder_saves(page)
        self.type_reminder(page, server, ' Reminder too')
        self.wait_reminder_recorded(page, work, ' Reminder too')
        # The Work is deleted elsewhere: its page can no longer be opened.
        self.db_for(server).run(work_commands.delete, work)
        self.close_tab(page)
        tab = self.folders_tab(context, server)
        probes = []
        tab.on('request', lambda r: probes.append(r.url) if '/api/works/' in r.url else None)
        self.grant_clipboard(context, server)
        section = self.open_diagnostics(tab)
        # Separate from the durable sync queue, which holds nothing here.
        tab.locator('[data-sync-diagnostics]').wait_for(state='attached')
        self.assertEqual(tab.locator('[data-sync-diagnostics] p').count(), 0)
        self.assertEqual(tab.locator('[data-sync-diagnostics] [data-prks-role="editor-recovery-diagnostics"]').count(), 0)
        rows = self.rows(section, 'record')
        self.assertEqual(rows.count(), 2)
        notes = rows.filter(has_text='File notes')
        self.assertEqual(notes.get_attribute('data-entity-id'), work)
        meta = notes.locator('[data-prks-role="editor-recovery-diag-meta"]').inner_text()
        self.assertIn('A browser tab that was closed', meta)
        self.assertIn('Complete', meta)
        self.assertEqual(notes.locator('a').get_attribute('href'), '#/works/' + work)
        self.assertIn('Work Reminders', rows.nth(0).inner_text() + rows.nth(1).inner_text())
        notes.locator('[data-prks-role="editor-recovery-diag-view"]').click()
        self.assertEqual(notes.locator('[data-prks-role="editor-recovery-diag-text"]').input_value(), text)
        notes.locator('[data-prks-role="editor-recovery-diag-copy"]').click()
        self.wait_clipboard(tab, text)
        notes.locator('[data-prks-role="editor-recovery-diag-row-message"]', has_text='Copied.').wait_for()
        with tab.expect_download() as download:
            notes.locator('[data-prks-role="editor-recovery-diag-download"]').click()
        with open(download.value.path(), encoding='utf-8') as fh:
            self.assertEqual(fh.read(), text)
        self.assertTrue(download.value.suggested_filename.startswith('prks-recovered-file-notes-'))
        # Reading changed nothing, and the server was never asked about the Work.
        self.assertEqual(sorted(self.all_records(tab)), ['work-private-note:' + work, 'work-research-note:' + work])
        self.assertEqual(probes, [])
        # Cancel keeps it; a confirmed discard removes only that draft.
        notes.locator('[data-prks-role="editor-recovery-diag-discard"]').click()
        tab.locator('#prks-modal-confirm-title', has_text='Discard this draft?').wait_for()
        self.assertIn('does not change anything on the server', tab.locator('#prks-modal-confirm-desc').inner_text())
        tab.locator('#prks-modal-confirm-cancel').click()
        tab.locator('#prks-modal-confirm').wait_for(state='hidden')
        self.assertEqual(len(self.all_records(tab)), 2)
        notes.locator('[data-prks-role="editor-recovery-diag-discard"]').click()
        tab.locator('#prks-modal-confirm-ok').click()
        section.locator('[data-prks-role="editor-recovery-diag-message"]', has_text='Draft discarded.').wait_for()
        self.assertEqual(self.all_records(tab), ['work-private-note:' + work])
        self.assertEqual(self.rows(section, 'record').count(), 1)
        self.assertEqual(tab.evaluate('() => prksSync.store.listOperations().then(r => r.length)'), 0)

    def test_a_crashed_lan_tab_draft_has_an_unknown_owner_and_discard_names_that_risk(self):
        server, page, context = self.start(without_locks=True)
        work = server.ids['work_a']
        self.hold_saves(page)
        self.type_marker(page, ' Before the crash')
        self.wait_recorded(page, work, ' Before the crash')
        self.crash(page)
        tab = self.folders_tab(context, server, init_script=_WITHOUT_WEB_LOCKS)
        section = self.open_diagnostics(tab)
        row = self.rows(section, 'record')
        self.assertEqual(row.count(), 1)
        self.assertIn('Another tab that may still be open', row.inner_text())
        row.locator('[data-prks-role="editor-recovery-diag-view"]').click()
        self.assertTrue(row.locator('[data-prks-role="editor-recovery-diag-text"]').input_value().endswith(' Before the crash'))
        row.locator('[data-prks-role="editor-recovery-diag-discard"]').click()
        tab.locator('#prks-modal-confirm-title', has_text='Discard this draft?').wait_for()
        self.assertIn('may belong to another browser tab that is still open', tab.locator('#prks-modal-confirm-desc').inner_text())
        tab.locator('#prks-modal-confirm-ok').click()
        section.locator('[data-prks-role="editor-recovery-diag-message"]', has_text='Draft discarded.').wait_for()
        self.assertEqual(self.all_records(tab), [])

    def test_a_draft_open_in_another_tab_is_listed_without_its_text_or_a_discard(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        self.hold_saves(page)
        self.type_marker(page, ' Still typing')
        self.wait_recorded(page, work, ' Still typing')
        tab = self.folders_tab(context, server)
        section = self.open_diagnostics(tab)
        row = self.rows(section, 'record')
        self.assertEqual(row.count(), 1)
        row.locator('[data-prks-role="editor-recovery-diag-live"]').wait_for()
        self.assertIn('Open in an editor now', row.inner_text())
        self.assertEqual(row.locator('[data-prks-role="editor-recovery-diag-view"]').count(), 0)
        self.assertEqual(row.locator('[data-prks-role="editor-recovery-diag-discard"]').count(), 0)
        self.assertTrue(self.editor_text(page).endswith(' Still typing'))
        self.assertEqual(len(self.records(page, work)), 1)

    def test_unreadable_records_and_emergency_copies_stay_listed_copyable_and_untouched(self):
        server, page, context = self.start()
        page.evaluate(_DIAG_SEED_UNREADABLE)
        tab = self.folders_tab(context, server)
        self.grant_clipboard(context, server)
        section = self.open_diagnostics(tab)
        unreadable = self.rows(section, 'unreadable-record')
        self.assertEqual(unreadable.count(), 1)
        self.assertIn('newer version of PRKS', unreadable.inner_text())
        self.assertEqual(unreadable.locator('[data-prks-role="editor-recovery-diag-discard"]').count(), 0)
        unreadable.locator('[data-prks-role="editor-recovery-diag-copy"]').click()
        self.wait_clipboard(tab, 'Text a newer PRKS kept')
        keys = self.rows(section, 'unreadable-emergency')
        self.assertEqual(keys.count(), 2)
        broken = keys.filter(has_text='damaged')
        copy_raw = broken.locator('[data-prks-role="editor-recovery-diag-copy"]')
        self.assertEqual(copy_raw.inner_text(), 'Copy raw data')
        copy_raw.click()
        self.wait_clipboard(tab, '{"v": 1, "entr')
        # Refreshing lists them again: nothing was removed or rewritten.
        self.refresh_diagnostics(tab, section)
        self.assertEqual(self.rows(section, 'unreadable-record').count(), 1)
        self.assertEqual(self.rows(section, 'unreadable-emergency').count(), 2)
        self.assertEqual(tab.evaluate("""() => [
            localStorage.getItem(window.prksEditorRecovery.scopeNames().emergencyPrefix + 'p-broken'),
            !!localStorage.getItem(window.prksEditorRecovery.scopeNames().emergencyPrefix + 'p-newer'),
        ]"""), ['{"v": 1, "entr', True])
        self.assertEqual(tab.evaluate("""() => window.prksEditorRecovery.runtime().store.get('d-from-newer-prks')
            .then(r => r && r.v)"""), 99)

    def test_with_recovery_storage_refused_a_live_tabs_emergency_copy_is_still_listed(self):
        server, page, context = self.start()
        work = server.ids['work_a']
        # This tab cannot reach recovery storage, so its text is only in its
        # editor and, once hidden, in its emergency key.
        page.add_init_script(_WITHOUT_RECOVERY_STORAGE)
        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('.CodeMirror')
        page.wait_for_function(
            "() => !!prksGetFocusedTabContext().getResource('workNotesObserved')")
        self.hold_saves(page)
        self.type_marker(page, ' Unprotected')
        page.locator('[data-prks-role="editor-recovery-unprotected"]').wait_for()
        self.assertEqual(page.evaluate('() => window.prksEditorRecovery.runtime().writers.writeEmergencyNow()'), 'written')
        tab = self.folders_tab(context, server, init_script=_WITHOUT_RECOVERY_STORAGE)
        section = self.open_diagnostics(tab)
        section.locator('[data-prks-role="editor-recovery-diag-storage"]', has_text='Recovery storage is unavailable').wait_for()
        held = self.rows(section, 'emergency')
        self.assertEqual(held.count(), 1)
        self.assertEqual(held.get_attribute('data-entity-id'), work)
        self.assertIn('Held for a tab that is still open', held.inner_text())
        self.assertEqual(held.locator('[data-prks-role="editor-recovery-diag-discard"]').count(), 0)
        self.assertTrue(self.editor_text(page).endswith(' Unprotected'))
