"""Notes that belong to no file (#2346): the page Notes, the page of one Note, and its queue.

The rules of the queue are pinned in Node (`run_note_sync_selftest.js`) and in
`tests/pg/test_sync_notes.py`. This module keeps what needs a browser: the
editor of a Note, a reload and a closed page with unsaved text, a reconnect,
the phone layout, and a Library member who only reads.
"""
import os
import re
import unittest
import uuid

from tests.e2e import test_offline as o
from tests.e2e.fixtures import WORK_A_TITLE, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for
from tests.narrowing import require

TITLE = '[data-prks-role="note-title"]'
NEW = '[data-prks-role="note-new"]'
ROW = '[data-prks-role="note-row"]'


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get('PRKS_E2E') == '1' else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close(); _PW.stop()


class FreeNotesTests(unittest.TestCase):
    def start(self, *, seeded=(), reader=False, viewport=None):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later); server.start()
        self.library = library_for(server)
        ids = [self.write(title, text) for title, text in seeded]
        if reader:
            self.library.execute("UPDATE prks.library_memberships SET role = 'reader'")
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers='allow')
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        if viewport:
            page.set_viewport_size(viewport)
        o._wait_sw_active(page)
        return server, page, context, ids

    def write(self, title, text):
        """A Note of another device."""
        from backend.domain.notes import notes

        note_id = 'N-' + f'{len(self.notes()) + 1:032X}'
        self.library.command(lambda scope: notes.create(scope, note_id, {'title': title, 'text': text}))
        return note_id

    def notes(self):
        from backend.domain.notes import commands
        return self.library.run(commands.listing, '')

    def note(self, note_id):
        from backend.domain.notes import commands
        return require(self.library.run(commands.detail, note_id))

    def open(self, page, note_id):
        page.evaluate("id => { prksNavigate('#/notes/' + id); }", note_id)
        self.wait_editor(page)

    def wait_editor(self, page):
        page.wait_for_function(
            "() => !!window.prksGetFocusedTabContext()?.getResource('workNotes')?.editor")
        page.locator('[data-prks-note-page] .cm-editor').wait_for(state='attached')

    def create(self, page, title):
        page.evaluate("() => { prksNavigate('#/notes'); }")
        page.locator(NEW).click()
        page.wait_for_function(
            "() => document.activeElement?.dataset.prksRole === 'note-title'")
        note_id = require(re.search(r'#/notes/(N-[0-9A-F]{32})', page.url)).group(1)
        self.wait_editor(page)
        page.locator(TITLE).focus()
        page.keyboard.type(title)
        page.keyboard.press('Enter')
        return note_id

    def type(self, page, text):
        """At the end of the text, as the keyboard does it."""
        page.evaluate("""() => {
            const cm = prksGetFocusedTabContext().getResource('workNotes').editor.codemirror;
            cm.focus(); cm.setCursor({ line: cm.lineCount(), ch: 0 });
        }""")
        page.keyboard.type(text)

    def text(self, page):
        return page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.value()")

    def queue(self, page, statuses):
        wait_for_async(
            page,
            """expected => prksSync.store.listOperations().then(rows => JSON.stringify(rows
                .filter(row => row.entity_type === 'note').map(row => row.status).sort()) === JSON.stringify(expected))""",
            arg=sorted(statuses), timeout=25000, message=f'the queue never held {statuses}')

    def stored(self, page, note_id, title, text):
        wait_for_async(
            page,
            """([id, title, text]) => fetch('/api/notes/' + id).then(r => r.json())
                .then(note => note.title === title && note.text === text)""",
            arg=[note_id, title, text], timeout=20000, message='the server never held the note')

    def offline(self, page, context):
        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")

    def reconnect(self, page, context):
        context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'")

    def test_an_empty_note_starts_with_a_template_that_knows_its_title(self):
        from backend.domain.notes import templates
        from backend.domain.request_outcomes import RequestKey

        _server, page, _context, _ids = self.start()
        self.library.run(templates.create, 'Card', '# {{title}}\n\n',
                         RequestKey(str(uuid.uuid4()), 'POST /api/note-templates', '0' * 64))
        self.create(page, 'Tides')
        start = page.locator('[data-prks-note-page] [data-notes-start]')
        choices = start.locator('li')
        page.wait_for_function("() => document.querySelectorAll('[data-notes-start] li').length === 4")
        self.assertEqual(choices.locator('.note-template-choice__name').all_inner_texts(),
                         ['Close reading', 'Short summary', 'Archive document', 'Card'])
        choices.last.locator('button').click()
        self.assertEqual(self.text(page), '# Tides\n\n')
        start.wait_for(state='detached')

    def test_a_reader_gets_no_templates(self):
        _server, page, _context, (note_id,) = self.start(seeded=[('Empty', '')], reader=True)
        self.open(page, note_id)
        page.locator('[data-notes-start]').wait_for(state='hidden')
        self.assertFalse(page.locator('.prks-notes-template').is_visible())
        self.assertFalse(page.locator('.prks-notes-more').is_visible())

    def test_a_note_is_made_named_linked_found_and_deleted(self):
        server, page, _context, (other, long) = self.start(seeded=[
            ('Tides', 'The moon pulls the sea.'), ('Long', 'word ' * 100 + 'zeugma')])
        note_id = self.create(page, 'Plan of the lecture')
        self.assertEqual(page.locator('.editor-toolbar .prks-insert-argument').count(), 1)
        self.assertEqual(page.locator('.editor-toolbar .prks-insert-highlight').count(), 0, 'a note has no Highlights tab')
        text = f'Read [[work:{server.ids["work_a"]}|the source]] and [[note:{other}|the tides]]'
        self.type(page, text)
        links = page.locator('[data-prks-note-links]')
        links.get_by_role('link', name='Tides').wait_for()
        links.get_by_role('link', name=WORK_A_TITLE).wait_for()
        self.stored(page, note_id, 'Plan of the lecture', text)

        links.get_by_role('link', name='Tides').click()
        page.wait_for_url(f'**/#/notes/{other}')
        page.locator('[data-prks-note-mentions]').get_by_role('link', name='Plan of the lecture').first.wait_for()

        page.evaluate("id => { prksNavigate('#/works/' + id); }", server.ids['work_a'])
        page.locator('#right-panel [data-prks-note-mentions]').get_by_role(
            'link', name='Plan of the lecture').first.wait_for()

        page.evaluate("() => { prksNavigate('#/notes'); }")
        page.locator(ROW).nth(2).wait_for()
        page.locator('[data-prks-notes-index] input').fill('zeugma')
        # The word stands after the part of the text that a list holds.
        page.locator(ROW, has_text='Long').wait_for()
        self.assertEqual(page.locator(ROW).count(), 1)
        self.open(page, note_id)
        page.locator('[data-prks-role="note-delete"]').click()
        page.get_by_role('alertdialog').get_by_role('button', name='Delete note').click()
        page.wait_for_url(re.compile(r'#/notes$'))
        self.queue(page, [])
        self.assertEqual({row['id'] for row in self.notes()}, {other, long})

    def test_a_note_made_offline_survives_a_reload_and_reaches_the_server(self):
        _server, page, context, _ids = self.start()
        page.evaluate("() => { prksNavigate('#/notes'); }")
        page.locator(NEW).wait_for()
        self.offline(page, context)
        note_id = self.create(page, 'On the train')
        self.type(page, 'No network here')
        page.locator('[data-prks-role="editor-status"]', has_text='Saved').wait_for()
        self.assertEqual(self.notes(), [])
        page.reload(wait_until='domcontentloaded')
        self.wait_editor(page)
        self.assertEqual(self.text(page), 'No network here')
        self.assertEqual(page.locator(TITLE).input_value(), 'On the train')
        self.reconnect(page, context)
        self.stored(page, note_id, 'On the train', 'No network here')
        self.type(page, ', and on')
        self.stored(page, note_id, 'On the train', 'No network here, and on')

    def test_an_unsent_text_says_so_and_names_the_note_when_it_opens_again(self):
        _server, page, context, (note_id, other) = self.start(seeded=[('', ''), ('Tides', 'The moon')])
        self.open(page, other)
        self.open(page, note_id)
        self.offline(page, context)
        self.type(page, 'Winds of the sea')
        self.queue(page, ['pending'])
        self.open(page, other)
        self.open(page, note_id)
        page.locator('[data-prks-note-page] h1', has_text='Winds of the sea').wait_for(state='attached')
        page.wait_for_function(
            "() => document.querySelector('[data-prks-role=\"editor-status\"]')?.textContent.trim()")

    def test_the_text_of_a_note_deleted_elsewhere_can_only_be_read_and_copied(self):
        from backend.domain.notes import notes

        _server, page, _context, (note_id,) = self.start(seeded=[('Tides', 'The *moon*\n\n- [ ] Low tide')])
        self.open(page, note_id)
        page.locator('[data-prks-note-page] .editor-toolbar .bold').wait_for()
        self.library.command(lambda scope: notes.delete(scope, note_id))
        page.evaluate("() => window.dispatchEvent(new Event('focus'))")
        page.locator('.editor-preview-active em', has_text='moon').wait_for()
        self.assertTrue(page.locator('.editor-preview-active input[type=checkbox]').is_disabled())
        self.assertFalse(page.locator('[data-prks-note-page] .editor-toolbar .bold').is_visible())
        self.assertFalse(page.locator(TITLE).is_editable())
        page.evaluate("() => { window.prksCopyTextToClipboard = async text => { window.copied = text; }; }")
        page.get_by_role('button', name='Copy text').click()
        page.get_by_role('button', name='Copied').wait_for()
        self.assertEqual(page.evaluate('() => window.copied'), 'The *moon*\n\n- [ ] Low tide')

    def test_text_changed_on_two_devices_is_a_conflict_that_keeps_both(self):
        from backend.domain.notes import notes

        _server, page, context, (note_id,) = self.start(seeded=[('Tides', 'Base')])
        self.open(page, note_id)
        self.offline(page, context)
        self.type(page, ' of this device')
        self.queue(page, ['pending'])
        self.library.command(lambda scope: notes.set_field(
            scope, note_id, 'text', 'Text of the other device', self.note(note_id)['text_revision']))
        self.reconnect(page, context)
        self.queue(page, ['conflict'])
        page.locator('[data-prks-role="editor-status"]', has_text='changed elsewhere').wait_for()
        self.assertEqual(self.text(page), 'Base of this device')
        self.assertEqual(self.note(note_id)['text'], 'Text of the other device')

    def test_leaving_at_once_keeps_the_typed_text_and_title(self):
        _server, page, _context, (note_id,) = self.start(seeded=[('Tides', 'Base')])
        self.open(page, note_id)
        page.locator(TITLE).fill('Tides and winds')
        self.type(page, ' and more')
        page.evaluate("() => { prksNavigate('#/notes'); }")
        page.locator(ROW, has_text='Tides and winds').wait_for()
        self.stored(page, note_id, 'Tides and winds', 'Base and more')

        self.open(page, note_id)
        self.type(page, ' before a reload')
        page.reload(wait_until='domcontentloaded')
        self.wait_editor(page)
        page.wait_for_function(
            "() => prksGetFocusedTabContext().getResource('workNotes').editor.value() === 'Base and more before a reload'")

    def test_enter_in_the_title_goes_to_a_text_that_still_opens(self):
        _server, page, _context, (note_id,) = self.start(seeded=[('Tides', 'Base')])
        held = []
        page.route('**/api/concepts', held.append)
        page.evaluate("id => { prksNavigate('#/notes/' + id); }", note_id)
        page.locator(TITLE).press('Enter')
        page.wait_for_function("() => document.activeElement?.dataset.prksRole === 'research-notes-editor'")
        page.unroute('**/api/concepts')
        for route in held:
            route.continue_()
        self.wait_editor(page)
        page.wait_for_function("() => !!document.activeElement?.closest('.cm-editor')")

    def test_a_link_takes_the_new_name_of_a_note_renamed_in_another_pane(self):
        _server, page, _context, (moon, _plan) = self.start(seeded=[
            ('Moon', 'Base'), ('Plan', 'See [[note:N-%032X|Moon]]' % 1)])
        self.open(page, _plan)
        links = page.locator('[data-prks-note-links]')
        links.get_by_role('link', name='Moon').wait_for()
        page.evaluate("id => prksSaveNoteTitleDurably(id, 'Sun', { value: 'Moon', revision: 0 })", moon)
        links.get_by_role('link', name='Sun').wait_for()

    def test_the_list_and_the_note_are_two_pages_on_a_phone(self):
        _server, page, _context, ids = self.start(
            seeded=[('Tides', 'Base'), ('A' * 80, 'long')], viewport={'width': 390, 'height': 844})
        page.evaluate("() => { prksNavigate('#/notes'); }")
        page.locator(ROW, has_text='Tides').click()
        page.wait_for_url(f'**/#/notes/{ids[0]}')
        self.wait_editor(page)
        self.assertFalse(page.locator('.note-page__list').is_visible())
        self.type(page, ' by phone')
        self.stored(page, ids[0], 'Tides', 'Base by phone')
        self.assertLessEqual(page.evaluate("() => document.documentElement.scrollWidth"), 390)

    def test_a_reader_opens_notes_without_the_controls_that_change_them(self):
        _server, page, _context, (note_id,) = self.start(seeded=[('Tides', 'The *moon*')], reader=True)
        page.evaluate("() => { prksNavigate('#/notes'); }")
        row = page.locator(ROW, has_text='Tides')
        row.wait_for()
        self.assertFalse(page.locator(NEW).is_visible())
        row.click()
        page.locator('.editor-preview-active em', has_text='moon').wait_for()
        self.assertFalse(page.locator('[data-prks-role="note-delete"]').is_visible())
        self.assertFalse(page.locator(TITLE).is_editable())


if __name__ == '__main__':
    unittest.main()
