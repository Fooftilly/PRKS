"""The status of an open file: one click, the keyboard and the palette (#588)."""
import os
import unittest

import psycopg

from backend.domain.works import work_commands
from tests.e2e import test_offline as o
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for
from tests.e2e.test_undo_changes import MESSAGE, UNDO, seed
from tests.narrowing import require

PANEL = '#panel-content '
STATUS = PANEL + '.work-status-shortcut'
ROW = PANEL + '.work-status-control__row'
NAME = PANEL + '.work-status-control__name'
BOXES = """() => ['.card-title', '.work-status-shortcut', '.prks-doc-type'].map(one => {
    const box = document.querySelector('#panel-content ' + one).getBoundingClientRect();
    return [box.left, box.top, box.right, box.bottom].map(Math.round);
})"""


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get('PRKS_E2E') == '1' else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class WorkStatusTests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers='allow')
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        o._wait_sw_active(page)
        page.evaluate("id => { prksNavigate('#/works/' + id); }", server.ids['works'][0])
        page.locator(STATUS + '[aria-label="Status: Not Started"]').wait_for()
        return server, page, context

    def stored(self, server):
        return require(library_for(server).run(work_commands.detail, server.ids['works'][0]))['status']

    def shows(self, page, status):
        page.locator(STATUS + '[aria-label="Status: %s"]' % status).wait_for()

    def synced(self, page):
        wait_for_async(page, '() => prksSync.store.listOperations().then(rows => rows.length === 0)')

    def test_a_click_opens_the_symbols_in_place_and_a_choice_saves(self):
        server, page, _context = self.start()
        before = page.evaluate(BOXES)
        page.locator(STATUS).click()
        row = page.locator(ROW)
        row.wait_for()
        self.assertEqual(page.evaluate(BOXES), before)
        edge = "one => Math.round(document.querySelector(one).getBoundingClientRect().right)"
        self.assertEqual(page.evaluate(edge, ROW), page.evaluate(edge, STATUS))
        choice = row.get_by_role('button', name='Completed', exact=True)
        choice.hover()
        self.assertEqual(page.locator(NAME).inner_text(), 'Completed')
        choice.click()
        self.shows(page, 'Completed')
        row.wait_for(state='detached')
        page.locator(MESSAGE, has_text='is on your shelf').wait_for()
        self.assertRegex(page.locator(MESSAGE).inner_text(), r'^Finished\s.+ is on your shelf\. 1 of \d+ files are read')
        self.assertEqual(page.locator('.finished-book').count(), 1)
        self.assertIn('finished-drop', page.locator('.finished-book__new').evaluate('one => getComputedStyle(one).animationName'))
        self.synced(page)
        self.assertEqual(self.stored(server), 'Completed')
        page.locator(UNDO).click()
        page.locator(MESSAGE, has_text='Undone').wait_for()
        self.shows(page, 'Not Started')
        self.synced(page)
        self.assertEqual(self.stored(server), 'Not Started')
        self.assertEqual(page.locator('[data-prks-role="work-status-editor"]').count(), 0)

    def test_the_keyboard_moves_without_saving_and_enter_chooses(self):
        server, page, _context = self.start()
        page.locator(STATUS).focus()
        page.keyboard.press('Enter')
        page.locator(ROW).wait_for()
        page.keyboard.press('ArrowRight')
        self.assertEqual(page.locator(NAME).inner_text(), 'Planned')
        page.keyboard.press('Escape')
        page.locator(ROW).wait_for(state='detached')
        self.assertTrue(page.locator(STATUS).evaluate('one => one === document.activeElement'))
        self.shows(page, 'Not Started')
        page.keyboard.press('Space')
        page.locator(ROW).wait_for()
        page.keyboard.press('ArrowLeft')
        page.keyboard.press('Enter')
        self.shows(page, 'Paused')
        page.locator(MESSAGE, has_text='1 file is now Paused').wait_for()
        self.assertTrue(page.locator(STATUS).evaluate('one => one === document.activeElement'))
        self.synced(page)
        self.assertEqual(self.stored(server), 'Paused')

    def test_an_offline_choice_waits_and_the_palette_sets_the_status_too(self):
        server, page, context = self.start()
        o._wait_entity_cached(page, 'work-metadata-state', server.ids['works'][0])
        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")
        page.locator(STATUS).click()
        page.locator(ROW).get_by_role('button', name='Planned', exact=True).click()
        self.shows(page, 'Planned')
        wait_for_async(page, "() => prksSync.store.listOperations().then(rows => rows.length === 1)")
        self.assertEqual(self.stored(server), 'Not Started')
        context.set_offline(False)
        self.synced(page)
        self.assertEqual(self.stored(server), 'Planned')

        page.evaluate("() => { prksNavigate('#/progress'); }")
        page.locator('.project-card--work-card').first.wait_for()
        page.evaluate("id => { prksNavigate('#/works/' + id); }", server.ids['works'][0])
        self.shows(page, 'Planned')
        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.locator(STATUS).click()
        page.locator(ROW).get_by_role('button', name='Completed', exact=True).click()
        page.locator(MESSAGE, has_text='1 of').wait_for()
        page.locator(UNDO).click()
        self.shows(page, 'Planned')
        context.set_offline(False)
        self.synced(page)
        self.assertEqual(self.stored(server), 'Planned')

        page.keyboard.press('Control+k')
        page.locator('#prks-command-palette-input').fill('set status in')
        page.locator('.prks-command-palette__option', has_text='Set status: In Progress').click()
        self.shows(page, 'In Progress')
        page.locator(MESSAGE, has_text='1 file is now In Progress').wait_for()
        self.synced(page)
        self.assertEqual(self.stored(server), 'In Progress')

    def test_an_offline_choice_is_kept_when_the_file_is_left_at_once(self):
        server, page, context = self.start()
        o._wait_entity_cached(page, 'work-metadata-state', server.ids['works'][0])
        context.set_offline(True)
        page.locator(STATUS).click()
        page.locator(ROW).get_by_role('button', name='Completed', exact=True).click()
        page.evaluate("() => { prksNavigate('#/recent'); }")
        page.locator(STATUS).wait_for(state='detached')
        wait_for_async(page, "() => prksSync.store.listOperations().then(rows => rows.length === 1)")
        context.set_offline(False)
        self.synced(page)
        self.assertEqual(self.stored(server), 'Completed')

    def test_the_palette_changes_the_file_in_the_focused_pane(self):
        server, page, _context = self.start()
        other = server.ids['works'][1]
        page.evaluate("id => { prksNavigate('#/works/' + id, {target: 'tile'}); }", other)
        page.wait_for_function("id => prksGetFocusedTabContext()?.getEntity('work')?.id === id", arg=other)
        self.assertIn(server.ids['works'][0], page.url)
        before = require(library_for(server).run(work_commands.detail, server.ids['works'][0]))['status']
        page.keyboard.press('Control+k')
        page.locator('#prks-command-palette-input').fill('set status completed')
        page.locator('.prks-command-palette__option', has_text='Set status: Completed').click()
        page.locator(MESSAGE, has_text='is on your shelf').wait_for()
        self.synced(page)
        self.assertEqual(require(library_for(server).run(work_commands.detail, other))['status'], 'Completed')
        self.assertEqual(self.stored(server), before)

    def test_a_status_from_another_device_is_shown_before_it_can_be_replaced(self):
        server, page, _context = self.start()
        library_for(server).run(work_commands.update_metadata, server.ids['works'][0], {'status': 'Paused'})
        page.locator(STATUS).click()
        page.locator(ROW).get_by_role('button', name='Completed', exact=True).click()
        page.locator(MESSAGE, has_text='The status was changed somewhere else').wait_for()
        self.shows(page, 'Paused')
        self.assertEqual(self.stored(server), 'Paused')
        page.locator(STATUS).click()
        page.locator(ROW).get_by_role('button', name='Completed', exact=True).click()
        page.locator(MESSAGE, has_text='is on your shelf').wait_for()
        self.shows(page, 'Completed')
        self.synced(page)
        self.assertEqual(self.stored(server), 'Completed')

    def test_a_reader_sees_the_status_without_the_control(self):
        server, page, _context = self.start()
        assert server.library is not None
        with psycopg.connect(server.library.fixture_conninfo) as conn:
            conn.execute("UPDATE prks.library_memberships SET role = 'reader'")
        page.reload()
        page.locator(PANEL + '.status-badge', has_text='Not Started').wait_for()
        page.locator(STATUS).wait_for(state='detached')
        page.keyboard.press('Control+k')
        page.locator('#prks-command-palette-input').fill('set status')
        page.locator('.prks-command-palette__option').first.wait_for()
        self.assertEqual(page.locator('.prks-command-palette__option', has_text='Set status').count(), 0)

    def test_touch_symbols_are_large_and_back_closes_them(self):
        _server, page, _context = self.start()
        page.set_viewport_size({'width': 390, 'height': 844})
        page.evaluate('() => prksToggleRightPanelOverlay(true)')
        page.wait_for_function("() => document.body.classList.contains('prks-right-panel-open')")
        page.locator(STATUS).click()
        page.locator(ROW).wait_for()
        size = page.locator(ROW + ' button').first.bounding_box()
        assert size is not None
        self.assertGreaterEqual(min(size['width'], size['height']), 44)
        page.go_back()
        page.locator(ROW).wait_for(state='detached')
        self.assertTrue(page.evaluate("() => document.body.classList.contains('prks-right-panel-open')"))


if __name__ == '__main__':
    unittest.main()
