"""The message after a change, and Undo through the sync."""
import os
import unittest

from backend.domain.organization import folder_commands, tag_commands
from backend.domain.works import work_commands
from backend.storage.config import StorageConfig
from tests.acting_context import current_context
from tests.e2e import test_offline as o
from tests.e2e.fixtures import open_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for
from tests.narrowing import require

FILES = ('Undo one', 'Undo two', 'Undo three')
STATUSES = ('Not Started', 'Paused', 'Not Started')
UNDO = '[data-prks-role="change-undo"]'
MESSAGE = '[data-prks-role="change-message"]'


def seed(root):
    from tests import works_fixtures

    db = open_library(StorageConfig.for_testing(root))
    ctx = current_context()
    works = [works_fixtures.add_work(db.database, ctx, db.storage, title, status=status)
             for title, status in zip(FILES, STATUSES)]
    folders = [folder_commands.create(db.database, ctx, title, '', None) for title in ('Field notes', 'Linguistics')]
    for work in works:
        folder_commands.file_work(db.database, ctx, folders[0], work)
    tag = tag_commands.create(db.database, ctx, 'Orthography', '#556677')['id']
    work_commands.bulk_update(db.database, ctx, {'action': 'add_tags', 'work_ids': works, 'tag_ids': [tag]})
    return {'works': works, 'folders': folders}


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get('PRKS_E2E') == '1' else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class UndoChangesTests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers='allow')
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        o._wait_sw_active(page)
        page.evaluate("id => prksNavigate('#/folders/' + id)", server.ids['folders'][0])
        page.locator('.project-card--work-card:visible').nth(2).wait_for()
        return server, page, context

    def values(self, server, column='status'):
        store = library_for(server)
        return [require(store.run(work_commands.detail, work))[column] for work in server.ids['works']]

    def synced(self, page):
        wait_for_async(page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)")

    def change_all(self, page, sheet, choose):
        page.locator('.prks-work-select-btn:visible').first.click()
        page.locator('[data-bulk-select-all]').click()
        page.locator('[data-bulk-open="%s"]' % sheet).click()
        choose(page.locator('.prks-bulk-sheet__body'))
        page.locator('[data-bulk-apply]').click()

    def status_all(self, page, value='Planned'):
        self.change_all(page, 'status', lambda body: body.locator('[data-value="%s"]' % value).click())
        page.locator(MESSAGE, has_text='3 files are now %s' % value).wait_for()

    def test_mixed_statuses_come_back_with_the_keyboard(self):
        server, page, _ = self.start()
        self.status_all(page)
        self.assertEqual(self.values(server), ['Planned'] * 3)
        page.locator('[data-prks-role="change-announcement"]', has_text='to undo.').wait_for(state='attached')

        page.locator('.prks-work-select-btn:visible').first.click()
        page.locator('.project-card--work-card:visible .card-title').first.click()
        page.locator(MESSAGE).hover()
        for width, height in ((1440, 900), (820, 1180), (390, 844)):
            page.set_viewport_size({'width': width, 'height': height})
            page.wait_for_function(
                """s => {
                    const box = document.querySelector(s).getBoundingClientRect();
                    const bar = document.getElementById('prks-bulk-toolbar').getBoundingClientRect();
                    return bar.height > 0 && box.bottom <= bar.top && box.top > 0 && box.left >= 0 && box.right <= innerWidth;
                }""", arg=MESSAGE)
        page.set_viewport_size({'width': 1440, 'height': 900})

        field = page.locator('#global-search:visible, input[type=search]:visible').first
        field.focus()
        page.keyboard.press('ControlOrMeta+z')
        self.assertTrue(page.locator(UNDO).is_visible())
        page.evaluate('() => document.activeElement.blur()')
        page.keyboard.press('ControlOrMeta+z')
        page.locator(MESSAGE, has_text='Undone: 3 files are now Planned').wait_for()
        self.synced(page)
        self.assertEqual(self.values(server), list(STATUSES))

    def test_undo_leaves_a_file_that_another_device_changed(self):
        server, page, _ = self.start()
        self.status_all(page)
        other = server.ids['works'][1]
        library_for(server).run(work_commands.update_metadata, other, {'status': 'Completed'})
        page.locator(UNDO).focus()
        page.keyboard.press('Enter')
        page.locator(MESSAGE, has_text='1 item was changed somewhere else and stays as it is').wait_for()
        self.synced(page)
        self.assertEqual(self.values(server), ['Not Started', 'Completed', 'Not Started'])

    def test_a_move_is_undone_offline_and_sent_later(self):
        server, page, context = self.start()
        self.change_all(page, 'folder', lambda body: body.get_by_text('Linguistics', exact=True).click())
        page.locator(MESSAGE, has_text='3 files moved to Linguistics').wait_for()
        first, second = server.ids['folders']
        self.assertEqual(self.values(server, 'folder_id'), [second] * 3)

        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")
        page.locator(UNDO).click()
        page.locator(MESSAGE, has_text='Undone: 3 files moved to Linguistics').wait_for()
        self.assertEqual(self.values(server, 'folder_id'), [second] * 3)

        context.set_offline(False)
        self.synced(page)
        self.assertEqual(self.values(server, 'folder_id'), [first] * 3)

    def test_removed_tags_are_shown_again_offline(self):
        server, page, context = self.start()
        work = server.ids['works'][0]
        self.change_all(page, 'tags', lambda body: (
            body.locator('[data-tag-op="remove"]').click(), body.get_by_text('Orthography', exact=True).click()))
        page.locator(MESSAGE, has_text='Orthography').wait_for()
        page.locator('#prks-bulk-toolbar').wait_for(state='hidden')
        page.evaluate("id => { prksNavigate('#/works/' + id); }", work)
        page.locator('#work-tags-list').wait_for(state='attached')
        self.assertEqual(page.locator('#work-tags-list', has_text='Orthography').count(), 0)
        wait_for_async(page, 'id => prksReadWorkTagOptions(id)', arg=work)
        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")
        page.locator(UNDO).click()
        page.locator(MESSAGE, has_text='Undone').wait_for()
        page.locator('#work-tags-list', has_text='Orthography').wait_for()

    def test_a_refused_undo_shows_the_folder_that_another_device_chose(self):
        server, page, context = self.start()
        work, (first, second) = server.ids['works'][0], server.ids['folders']
        store = library_for(server)
        page.evaluate("id => { prksNavigate('#/works/' + id); }", work)
        page.locator('#panel-content', has_text='Field notes').wait_for()
        page.evaluate("([work, folder]) => { void addWorkToFolder(folder, work, undefined, 'Linguistics'); }", [work, second])
        page.locator(MESSAGE, has_text='1 file moved to Linguistics').wait_for()
        self.synced(page)
        third = store.run(folder_commands.create, 'Archive', '', None)
        store.run(work_commands.bulk_update, {'action': 'move_folder', 'work_ids': [work], 'folder_id': third})
        page.locator(UNDO).click()
        page.locator(MESSAGE, has_text='1 item was changed somewhere else and stays as it is').wait_for()
        self.synced(page)
        self.assertEqual(self.values(server, 'folder_id')[0], third)
        page.locator('#panel-content', has_text='Archive').wait_for()

    def test_an_earlier_waiting_move_stays_the_users_own(self):
        server, page, context = self.start()
        work, (_first, second) = server.ids['works'][0], server.ids['folders']
        store = library_for(server)
        third, fourth = (store.run(folder_commands.create, title, '', None) for title in ('Archive', 'Mistake'))
        page.evaluate("id => { prksNavigate('#/works/' + id); }", work)
        page.locator('#panel-content', has_text='Field notes').wait_for()
        wait_for_async(page, 'id => prksAcknowledgedWorkFolder(id)', arg=work)
        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")
        for folder, title in ((second, 'Linguistics'), (fourth, 'Mistake')):
            page.evaluate("([work, folder, title]) => { void addWorkToFolder(folder, work, undefined, title); }", [work, folder, title])
            page.locator(MESSAGE, has_text='1 file moved to %s' % title).wait_for()
        page.locator(UNDO).click()
        page.locator(MESSAGE, has_text='Undone: 1 file moved to Mistake').wait_for()
        store.run(work_commands.bulk_update, {'action': 'move_folder', 'work_ids': [work], 'folder_id': third})
        context.set_offline(False)
        wait_for_async(page, "folder => prksSync.store.listOperations().then(rows => rows.length === 1"
                       " && rows[0].status === 'conflict' && rows[0].payload.folder_id === folder)", arg=second)
        self.assertEqual(self.values(server, 'folder_id')[0], third)

    def test_an_open_project_editor_keeps_its_text(self):
        server, page, _context = self.start()
        self.status_all(page)
        self.synced(page)
        page.evaluate("() => { prksNavigate('#/projects'); }")
        page.locator('#prks-project-new').click()
        page.locator('#prks-modal-confirm .prks-modal-prompt__input').fill('Dialects')
        page.locator('#prks-modal-confirm-ok').click()
        page.locator('#prks-project-overview-edit').click()
        purpose = page.locator('[data-project-editor=overview] [data-field=purpose]')
        purpose.fill('Compare the village records')
        page.locator('.prks-tile--main .prks-page-title').click()
        page.keyboard.press('Control+z')
        page.locator(MESSAGE, has_text='Undone: 3 files are now Planned').wait_for()
        self.synced(page)
        self.assertEqual(self.values(server), list(STATUSES))
        self.assertEqual(purpose.input_value(), 'Compare the village records')


def seed_places(root):
    from backend.domain.organization import playlist_commands
    from backend.domain.projects import commands as project_commands
    from tests import works_fixtures
    from tests.request_keys import test_key

    db = open_library(StorageConfig.for_testing(root))
    ctx = current_context()
    folder = folder_commands.create(db.database, ctx, 'Ports', '', None)
    for number in range(9):
        folder_commands.file_work(db.database, ctx, folder, works_fixtures.add_work(
            db.database, ctx, db.storage, f'Harbour {number}'))
    video = works_fixtures.add_work(
        db.database, ctx, db.storage, 'Harbour film', doc_type='online', source_kind='video',
        source_url='https://www.youtube.com/watch?v=e2e0000003', provider='youtube', provider_id='e2e0000003')
    folder_commands.file_work(db.database, ctx, folder, video)
    project = project_commands.create(db.database, ctx, {'title': 'Coast'}, test_key('POST /api/projects'))['id']
    return {'folder': folder, 'video': video, 'project': project, 'playlist': playlist_commands.create(db.database, ctx, 'Lectures')}


class AddSelectedFilesTests(unittest.TestCase):
    """"Add to…" on the bar of the selected files."""

    def start(self):
        server = AppServer(seed_fn=seed_places)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers='allow')
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        o._wait_sw_active(page)
        self.show(page, '#/folders/' + server.ids['folder'])
        return server, page, context

    def show(self, page, route, count=10):
        page.evaluate('route => { prksNavigate(route); }', route)
        page.locator('.project-card--work-card:visible').nth(count - 1).wait_for()

    def add(self, page, place):
        page.locator('[data-bulk-open="add"]').click()
        page.locator('[data-add-to="%s"]' % place).click()

    def message(self, page, text):
        page.locator(MESSAGE, has_text=text).wait_for()

    def count(self, page, url, key):
        return page.evaluate("([url, key]) => fetch(url).then(r => r.json()).then(body => body[key].length)", [url, key])

    def synced(self, page):
        wait_for_async(page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)")

    def test_ten_files_go_to_a_project_once_and_come_out_again(self):
        server, page, context = self.start()
        project = '/api/projects/' + server.ids['project']
        page.locator('.prks-work-select-btn:visible').first.click()
        page.locator('.project-card--work-card:visible .card-title').first.click()
        self.add(page, server.ids['project'])
        self.message(page, '1 file added to Coast')
        page.locator('#prks-bulk-toolbar').wait_for(state='hidden')
        self.synced(page)

        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")
        page.locator('.prks-work-select-btn:visible').first.click()
        page.locator('[data-bulk-select-all]').click()
        page.locator('[data-bulk-open="add"]').focus()
        page.keyboard.press('Enter')
        page.locator('[data-add-to="%s"]' % server.ids['project']).focus()
        page.keyboard.press('Enter')
        self.message(page, '9 files added to Coast, 1 was already there')
        context.set_offline(False)
        self.synced(page)
        self.assertEqual(self.count(page, project, 'links'), 10)

        page.locator(UNDO).click()
        self.message(page, 'Undone')
        self.synced(page)
        self.assertEqual(self.count(page, project, 'links'), 1)

    def test_a_phone_adds_a_video_to_a_playlist_from_every_list(self):
        server, page, _ = self.start()
        page.set_viewport_size({'width': 390, 'height': 844})
        bar = page.locator('#prks-bulk-toolbar')
        page.evaluate('id => { prksNavigate("#/works/" + id); }', server.ids['video'])
        page.locator('.work-video-player, iframe, video').first.wait_for()
        for route, count in (('#/recent', 1), ('#/search?q=Harbour', 10), ('#/progress?status=Not%20Started', 10)):
            with self.subTest(route=route):
                self.show(page, route, count)
                page.locator('.prks-work-select-btn:visible').first.click()
                page.locator('[data-bulk-more]').click()
                page.locator('[data-bulk-more-item="all"]').click()
                self.assertTrue(bar.evaluate("""bar => {
                    const box = bar.getBoundingClientRect();
                    const buttons = [...bar.querySelectorAll('button')].map(el => el.getBoundingClientRect()).filter(b => b.width);
                    return box.left >= 0 && box.right <= innerWidth && buttons.length === 6
                        && buttons.every(b => b.height >= 44 && b.left >= box.left && b.right <= box.right && b.top === buttons[0].top);
                }"""))
                page.locator('[data-bulk-open="add"]').click()
                page.locator('[data-add-to="%s"]' % server.ids['playlist'], has_text='takes only videos: 1 of 10 files' if count > 1 else 'Playlist').wait_for()
                page.keyboard.press('Escape')
                self.assertTrue(page.locator('[data-bulk-open="add"]').evaluate('el => el === document.activeElement'))
                page.locator('[data-bulk-exit]').click()

        self.show(page, '#/folders/' + server.ids['folder'])
        page.locator('.prks-work-select-btn:visible').first.click()
        page.locator('.project-card--work-card:visible', has_text='Harbour 1').click()
        page.locator('[data-bulk-open="add"]').click()
        only = page.locator('[data-add-to="%s"]' % server.ids['playlist'], has_text='only for videos')
        only.wait_for()
        self.assertTrue(only.is_disabled())
        page.keyboard.press('Escape')
        page.locator('.project-card--work-card:visible', has_text='Harbour film').click()
        self.add(page, server.ids['playlist'])
        self.message(page, '1 file added to Lectures')
        self.synced(page)
        self.assertEqual(self.count(page, '/api/playlists/' + server.ids['playlist'], 'items'), 1)

    def test_a_new_project_opens_with_the_files(self):
        server, page, _ = self.start()
        page.locator('.prks-work-select-btn:visible').first.click()
        page.locator('[data-bulk-select-all]').click()
        self.add(page, 'new')
        page.locator('#prks-modal-confirm .prks-modal-prompt__input').fill('Tides')
        page.locator('#prks-modal-confirm-ok').click()
        self.message(page, 'Project Tides created with 10 files')
        page.locator('.prks-tile--main .prks-page-title', has_text='Tides').wait_for()
        self.synced(page)
        self.assertEqual(self.count(page, '/api/projects/' + page.evaluate("() => location.hash.split('/').pop()"), 'links'), 10)
