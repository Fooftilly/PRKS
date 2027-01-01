"""Folders, created and changed with no server.

The Folder Library is PRKS's home route, so this is the milestone where an
offline launch stops being a read-only view of it: a folder created here is a
valid destination immediately, moving one is an ordinary field edit, and filing
a file is a scalar on the file rather than membership of a set.

Every durable-queue gate here allows a generous timeout. A save offline first
reads the base it measures the edit against, and offline that read has to let a
doomed request fail before the cache answers.
"""
import os
import tempfile
import unittest
from pathlib import Path

import psycopg

from backend.storage.config import StorageConfig
from tests.e2e import test_offline as o
from tests.e2e.fixtures import WORK_A_TITLE, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for
from tests.e2e.fixtures import MINIMAL_PDF, open_library
from tests.acting_context import current_context
from tests.narrowing import require


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get('PRKS_E2E') == '1' else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close(); _PW.stop()


def seed(root):
    from backend.domain.organization import folder_commands
    ids = seed_library(root)
    db = open_library(StorageConfig.for_testing(root))
    ids['folder'] = folder_commands.create(db.database, current_context(), 'Durable Folder', 'Seeded description')
    folder_commands.move_work(db.database, current_context(), ids['work_a'], ids['folder'])
    return ids


class DurableFolderTests(unittest.TestCase):

    # ---- harness ------------------------------------------------------------

    def start(self):
        server = AppServer(seed_fn=seed)
        self.addCleanup(server.stop_later); server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin,
                                                 service_workers='allow')
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        o._wait_sw_active(page)
        self.index(page)
        o._wait_list_cached(page, 'folders:index')
        return server, page, context

    def index(self, page):
        page.evaluate("() => prksNavigate('#/folders')")

    def detail(self, page, folder_id):
        page.evaluate("id => prksNavigate('#/folders/' + id)", folder_id)

    def prepare_folder(self, page, folder_id):
        """Open the folder once while connected, so its revisions are cached."""
        self.detail(page, folder_id)
        o._wait_entity_cached(page, 'folder', folder_id)
        page.evaluate("id => { void Promise.resolve(prksReadFolderState(id)).catch(() => {}); }",
                      folder_id)
        o._wait_entity_cached(page, 'folder-state', folder_id)

    def prepare_work(self, page, work_id):
        o._open_work_from_home(page, WORK_A_TITLE)
        o._wait_entity_cached(page, 'work', work_id)
        page.evaluate(
            "id => { void Promise.resolve(prksReadWorkFolderState(id)).catch(() => {}); }",
            work_id)
        o._wait_entity_cached(page, 'work-folder-state', work_id)
        # And the browse catalogue: a folder page renders a file CARD, and the
        # row for a file moved in has to come from somewhere this device holds.
        # Nothing is invented for a file whose row it does not have.
        page.evaluate("() => prksNavigate('#/types')")
        o._wait_list_cached(page, 'works-browse:index')

    def offline(self, page, context):
        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")

    def reconnect(self, page, context):
        context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'")

    def settled(self, page):
        page.evaluate("""async () => {
            const deadline = Date.now() + 30000;
            while (Date.now() < deadline) {
                const rows = await prksSync.store.listOperations();
                if (!rows.some(op => op.status !== 'conflict')) return;
                await new Promise(r => setTimeout(r, 120));
            }
        }""")

    def wait_for_family(self, page, operation):
        wait_for_async(
            page,
            "op => prksSync.store.listOperations().then(rows => rows.some("
            "  o => o.operation === op))",
            arg=operation, timeout=60000,
            message='%s was never enqueued' % operation)

    def db_for(self, server):
        existing = getattr(self, '_db', None)
        if existing is None:
            existing = library_for(server)
            self._db = existing
        return existing

    def folders_in_db(self, server):
        from backend.domain.organization import folder_commands
        return {row['title']: row for row in self.db_for(server).run(folder_commands.catalog)}

    # ---- creation -----------------------------------------------------------

    def test_double_submit_new_folder_queues_one_create_offline(self):
        server, page, context = self.start()
        page.evaluate("() => prksOpenFolderModalFromLibrarySearch('Double-click Folder')")
        page.wait_for_selector('#folder-modal:not(.hidden)')
        self.offline(page, context)

        # Both click events fire in one turn, before the asynchronous save
        # resolves. The second must not mint a distinct durable folder ID.
        page.evaluate("""() => {
            const button = document.getElementById('save-folder-btn');
            button.click();
            button.click();
        }""")
        self.wait_for_family(page, 'CREATE_FOLDER')
        creates = page.evaluate("""() => prksSync.store.listOperations().then(
            rows => rows.filter(op => op.operation === 'CREATE_FOLDER'
                && op.payload?.title === 'Double-click Folder')
        )""")
        self.assertEqual(len(creates), 1, 'double-click must queue one folder ID')

        self.reconnect(page, context)
        self.settled(page)
        self.assertIn('Double-click Folder', self.folders_in_db(server))

    def test_double_submit_new_folder_calls_create_once_online(self):
        from backend.domain.organization import folder_commands
        server, page, _context = self.start()
        page.evaluate("() => prksOpenFolderModalFromLibrarySearch('Double-click Online')")
        page.wait_for_selector('#folder-modal:not(.hidden)')
        page.evaluate("""() => {
            window.__folderCreateCalls = 0;
            const original = window.createFolder;
            window.createFolder = function (...args) {
                window.__folderCreateCalls += 1;
                return original.apply(this, args);
            };
            const button = document.getElementById('save-folder-btn');
            button.click();
            button.click();
        }""")
        self.assertEqual(page.evaluate("() => window.__folderCreateCalls"), 1)
        self.settled(page)
        rows = self.db_for(server).run(folder_commands.catalog)
        self.assertEqual(
            sum(row['title'] == 'Double-click Online' for row in rows), 1,
            'exactly one submitted Folder must persist after queue acknowledgement',
        )

    def test_folder_busy_state_is_owned_by_modal_opening(self):
        _server, page, _context = self.start()
        page.evaluate("() => prksOpenFolderModalFromLibrarySearch('Opening A')")
        page.wait_for_selector('#folder-modal:not(.hidden)')
        page.evaluate("""() => {
            window.__folderPending = [];
            window.__folderCreateCalls = 0;
            window.createFolder = () => {
                window.__folderCreateCalls++;
                return new Promise(resolve => window.__folderPending.push(resolve));
            };
            document.getElementById('save-folder-btn').click();
        }""")
        self.assertEqual(page.evaluate("""() => {
            const btn = document.getElementById('save-folder-btn');
            return [btn.disabled, btn.getAttribute('aria-busy'), btn.textContent.trim()];
        }"""), [True, 'true', 'Creating…'])
        # Validation may fire while the save is pending; it must not reenable Save.
        page.evaluate("""() => {
            const title = document.getElementById('folder-title');
            title.value = 'Opening A renamed';
            title.dispatchEvent(new Event('input', { bubbles: true }));
        }""")
        self.assertEqual(page.evaluate("""() => {
            const btn = document.getElementById('save-folder-btn');
            return [btn.disabled, btn.getAttribute('aria-busy'), btn.textContent.trim()];
        }"""), [True, 'true', 'Creating…'])
        page.evaluate("""() => {
            // Reopen the same DOM modal while old creation remains in-flight.
            closeModals();
            openModal('folder-modal');
            document.getElementById('folder-title').value = 'Opening B';
            document.getElementById('save-folder-btn').click();
            // Complete the OLD create while the NEW one remains pending.
            window.__folderPending[0]('F-OLD');
        }""")
        page.wait_for_function("() => window.__folderCreateCalls === 2")
        page.wait_for_function("""() => {
            const modal = document.getElementById('folder-modal');
            const btn = document.getElementById('save-folder-btn');
            return !modal.classList.contains('hidden') && btn.disabled &&
                btn.getAttribute('aria-busy') === 'true';
        }""")
        page.evaluate("() => document.getElementById('save-folder-btn').click()")
        self.assertEqual(page.evaluate("() => window.__folderCreateCalls"), 2,
                         'old completion cannot release the newer save guard')
        page.evaluate("() => window.__folderPending[1]('F-NEW')")
        page.wait_for_function("() => document.getElementById('folder-modal').classList.contains('hidden')")
        page.evaluate("() => openModal('folder-modal')")
        self.assertEqual(page.evaluate("""() => {
            const btn = document.getElementById('save-folder-btn');
            return [btn.disabled, btn.hasAttribute('aria-busy')];
        }"""), [False, False], 'new opening restores button state')

    def test_a_folder_created_offline_is_real_and_survives_reload(self):
        server, page, context = self.start()
        self.offline(page, context)

        folder = page.evaluate(
            "() => createFolder('Offline Folder', 'Made with no server')")
        self.assertRegex(folder, r'^F-[0-9A-F]{32}$',
                         'a permanent id minted here, never remapped later')
        self.index(page)
        o._wait_content_contains(page, 'Offline Folder')

        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('#sidebar')
        self.offline(page, context)
        self.index(page)
        o._wait_content_contains(page, 'Offline Folder')
        self.detail(page, folder)
        o._wait_content_contains(page, 'Made with no server')

        self.reconnect(page, context)
        self.settled(page)
        rows = self.folders_in_db(server)
        self.assertIn('Offline Folder', rows)
        self.assertEqual(rows['Offline Folder']['id'], folder,
                         'the id the client minted is the id SQLite stores')

    def test_a_title_the_server_already_has_comes_back_as_a_refusal(self):
        server, page, context = self.start()
        self.offline(page, context)
        page.evaluate("() => createFolder('Durable Folder', '')")
        self.wait_for_family(page, 'CREATE_FOLDER')

        self.reconnect(page, context)
        self.settled(page)
        state = page.evaluate(
            "() => prksSync.store.listOperations().then(rows => (rows.find("
            "  o => o.operation === 'CREATE_FOLDER') || {}).server_result)")
        self.assertEqual(state['code'], 'TITLE_TAKEN')
        effective = page.evaluate("""async () => {
            const rows = await fetchFolders();
            const pending = await prksSync.store.listOperations();
            return prksEffectiveFolders(rows, pending).filter(f =>
                f.title === 'Durable Folder').map(f => f.id);
        }""")
        self.assertEqual(len(effective), 1,
                         'refused optimistic folder must not duplicate the real one')
        page.evaluate("() => prksRefreshSyncQueueCue()")
        page.wait_for_function("""() => {
            const badge = document.getElementById('prks-sync-queue-cue');
            return badge && badge.getAttribute('aria-label') ===
                '1 change needs attention';
        }""")
        page.reload()
        self.index(page)
        o._wait_list_cached(page, 'folders:index')
        effective_after_reload = page.evaluate("""async () =>
            prksEffectiveFolders(await fetchFolders(),
                await prksSync.store.listOperations()).filter(f =>
                f.title === 'Durable Folder').length
        """)
        self.assertEqual(effective_after_reload, 1,
                         'phantom folder must not return after reload')

    # ---- fields -------------------------------------------------------------

    def test_renaming_a_folder_offline_reaches_the_files_it_holds(self):
        server, page, context = self.start()
        folder = server.ids['folder']
        self.prepare_folder(page, folder)
        self.offline(page, context)

        page.evaluate("id => patchFolder(id, { title: 'Renamed Offline' })", folder)
        self.wait_for_family(page, 'SET_FOLDER_FIELD')
        self.index(page)
        o._wait_content_contains(page, 'Renamed Offline')

        self.reconnect(page, context)
        self.settled(page)
        self.assertIn('Renamed Offline', self.folders_in_db(server))

    def test_a_rename_taken_back_before_it_is_sent_leaves_no_intent(self):
        server, page, context = self.start()
        folder = server.ids['folder']
        self.prepare_folder(page, folder)
        self.offline(page, context)

        page.evaluate("id => patchFolder(id, { title: 'Temporarily Renamed' })", folder)
        self.wait_for_family(page, 'SET_FOLDER_FIELD')
        page.evaluate("id => patchFolder(id, { title: 'Durable Folder' })", folder)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=60000,
            message='reverting an unsent rename must leave no operation behind')

    # ---- filing -------------------------------------------------------------

    def test_filing_a_file_offline_shows_on_both_the_file_and_the_folder(self):
        from backend.domain.works import work_commands
        server, page, context = self.start()
        self.db_for(server).run(work_commands.update_metadata, server.ids['work_a'],
                                {'publisher': 'Meridian Press'})
        destination = page.evaluate("() => createFolder('Destination', '')")
        self.settled(page)
        self.prepare_work(page, server.ids['work_a'])
        self.prepare_folder(page, destination)
        self.offline(page, context)

        page.evaluate("([wid, fid]) => patchWorkFolder(wid, fid)",
                      [server.ids['work_a'], destination])
        self.wait_for_family(page, 'SET_WORK_FOLDER')

        # The folder's own page lists it ...
        self.detail(page, destination)
        o._wait_content_contains(page, WORK_A_TITLE, timeout=30000)
        # The destination was cached empty. Its new card comes from the offline
        # browse catalog, with no publisher edit to supply a missing value.
        search = page.locator('.prks-tile--main .folder-file-search')
        card = page.locator('.prks-tile--main [data-work-id="' + server.ids['work_a'] + '"]')
        search.fill('Unrelated Press')
        card.wait_for(state='hidden')
        search.fill('Meridian')
        card.wait_for(state='visible')
        search.clear()
        # ... and the file's own page names the folder. The folder card lives
        # in the right panel rather than the route's own root.
        o._open_work_from_home(page, WORK_A_TITLE)
        o._open_details_drawer_if_tiled(page)
        page.wait_for_function(
            "() => { const p = document.getElementById('panel-content');"
            "        return !!p && p.innerText.indexOf('Destination') !== -1; }",
            timeout=30000)

        self.reconnect(page, context)
        self.settled(page)
        rows = self.db_for(server).query(
            postgres='SELECT folder_id FROM prks.folder_files WHERE work_id = %s',
            params=(server.ids['work_a'],))
        self.assertEqual([r['folder_id'] for r in rows], [destination])

    def test_filing_a_file_back_where_it_started_leaves_no_intent(self):
        server, page, context = self.start()
        folder = server.ids['folder']
        self.prepare_work(page, server.ids['work_a'])
        destination = page.evaluate("() => createFolder('Destination', '')")
        self.settled(page)
        self.offline(page, context)

        page.evaluate("([wid, fid]) => patchWorkFolder(wid, fid)",
                      [server.ids['work_a'], destination])
        self.wait_for_family(page, 'SET_WORK_FOLDER')
        page.evaluate("([wid, fid]) => patchWorkFolder(wid, fid)",
                      [server.ids['work_a'], folder])
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=60000,
            message='filed back where it started is not two changes, it is none')

    # ---- deletion -----------------------------------------------------------

    def test_deleting_an_empty_folder_offline_is_a_tombstone(self):
        server, page, context = self.start()
        empty = page.evaluate("() => createFolder('Empty Folder', '')")
        self.settled(page)
        self.prepare_folder(page, empty)
        self.offline(page, context)

        page.evaluate("id => deleteFolderCanonical(id)", empty)
        self.wait_for_family(page, 'DELETE_FOLDER')
        self.index(page)
        page.wait_for_function(
            """needle => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const root = ctx && ctx.root;
                return !!root && root.innerText.indexOf(needle) === -1;
            }""",
            arg='Empty Folder', timeout=30000)

        self.reconnect(page, context)
        self.settled(page)
        self.assertNotIn('Empty Folder', self.folders_in_db(server))

    def test_a_folder_holding_files_comes_back_as_a_named_refusal(self):
        """The empty-only rule is canonical and unchanged: a folder holding
        files is refused rather than cascading what the ordinary endpoint would
        reject."""
        server, page, context = self.start()
        folder = server.ids['folder']
        self.prepare_folder(page, folder)
        self.offline(page, context)
        page.evaluate("id => deleteFolderCanonical(id)", folder)
        self.wait_for_family(page, 'DELETE_FOLDER')

        self.reconnect(page, context)
        self.settled(page)
        state = page.evaluate(
            "() => prksSync.store.listOperations().then(rows => (rows.find("
            "  o => o.operation === 'DELETE_FOLDER') || {}).server_result)")
        self.assertEqual(state['code'], 'FOLDER_NOT_EMPTY')
        self.assertIn('Durable Folder', self.folders_in_db(server))

    def test_deleting_a_folder_created_offline_folds_the_whole_case_away(self):
        server, page, context = self.start()
        self.offline(page, context)
        folder = page.evaluate("() => createFolder('Offline Mistake', 'Typed by accident')")
        self.wait_for_family(page, 'CREATE_FOLDER')
        page.evaluate("id => deleteFolderCanonical(id)", folder)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=60000,
            message='nothing about this folder should ever reach the server')

        self.reconnect(page, context)
        self.settled(page)
        self.assertNotIn('Offline Mistake', self.folders_in_db(server))


class DropFilesTests(unittest.TestCase):
    """#2228: files from the computer are dropped on a library page."""

    def start(self, role=None):
        self.server = AppServer(seed_fn=seed)
        self.addCleanup(self.server.stop_later); self.server.start()
        if role:
            with psycopg.connect(require(self.server.library).fixture_conninfo) as conn:
                conn.execute('UPDATE prks.library_memberships SET role = %s', (role,))
        page, context, collector = open_app_page(_BROWSER, self.server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup)
        self.files = Path(folder.name)
        for name in ('One.pdf', 'Two.pdf'):
            (self.files / name).write_bytes(MINIMAL_PDF.read_bytes() + f'\n% {name}\n'.encode())
        self.cdp = context.new_cdp_session(page)
        page.evaluate("id => prksNavigate('#/folders/' + id)", self.server.ids['folder'])
        page.locator('.prks-folder-detail__main').wait_for()
        self.url = page.url
        return page, context

    def drag(self, kind, *names):
        self.cdp.send('Input.dispatchDragEvent', {'type': kind, 'x': 700, 'y': 400, 'data': {
            'items': [], 'files': [str(self.files / name) for name in names], 'dragOperationsMask': 1}})

    def over(self, page, *names):
        self.drag('dragEnter', *names)
        self.drag('dragOver', *names)

    def test_one_pdf_opens_new_file_with_the_folder(self):
        page, _context = self.start()
        self.over(page, 'One.pdf')
        sign = page.locator('[data-drop-files]')
        sign.filter(has_text='Drop to add 1 PDF').filter(has_text='Durable Folder').wait_for()
        self.drag('drop', 'One.pdf')
        page.locator('#upload-selected-file-name', has_text='One.pdf').wait_for()
        sign.wait_for(state='detached')
        page.wait_for_function("() => document.getElementById('work-folder-search').value === 'Durable Folder'")
        page.locator('#save-work-btn').click()
        page.wait_for_function("() => location.hash.startsWith('#/works/')")
        work_id = page.evaluate("() => location.hash.split('/')[2].split('?')[0]")
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        self.assertEqual(
            page.evaluate("async id => (await (await prksRequest('/api/works/' + id)).json()).folder_id", work_id),
            self.server.ids['folder'])

    def test_several_pdfs_wait_in_files_for_processing_with_the_folder(self):
        page, _context = self.start()
        self.over(page, 'One.pdf', 'Two.pdf')
        page.locator('[data-drop-files]', has_text='Files for Processing').wait_for()
        self.drag('drop', 'One.pdf', 'Two.pdf')
        page.wait_for_function("() => location.hash.startsWith('#/processing')")
        wait_for_async(page, """async folder => {
            const answer = await (await prksRequest('/api/processing-items')).json();
            const rows = await Promise.all(answer.items.map(
                async row => (await prksRequest('/api/processing-items/' + row.id)).json()));
            return rows.length === 2 && rows.every(row => row.draft.target_folder_id === folder);
        }""", self.server.ids['folder'])

    def test_a_drop_without_a_connection_or_right_adds_nothing_and_stays_in_prks(self):
        for role in (None, 'reader'):
            with self.subTest(role=role):
                page, context = self.start(role)
                if role is None:
                    context.set_offline(True)
                    # A probe sent just before the cut can still answer, and the state is online again.
                    wait_for_async(page, """async () => {
                        try { await prksRequest('/api/settings'); } catch (_) {}
                        return prksOfflineRuntimeState() === 'offline';
                    }""")
                self.over(page, 'One.pdf')
                if role is None:
                    page.locator('[data-drop-files]', has_text='PRKS has no connection').wait_for()
                else:
                    self.assertEqual(page.locator('[data-drop-files]').count(), 0)
                self.drag('drop', 'One.pdf')
                page.locator('[data-drop-files]').wait_for(state='detached')
                self.assertTrue(page.locator('#work-modal').is_hidden())
                self.assertEqual(page.url, self.url)


if __name__ == '__main__':
    unittest.main()


def seed_drag(root):
    from backend.domain.organization import folder_commands
    from tests import works_fixtures
    ids = {}
    db = open_library(StorageConfig.for_testing(root))
    ctx = current_context()

    def folder(title, parent=None):
        return folder_commands.create(db.database, ctx, title, '', parent)

    # The folders that take files stand in the middle, where the tree does not scroll under the pointer.
    ids['drafts'] = folder('Drafts')
    for title in ('Archive', 'Epistemology', 'Ethics', *(f'Seminar {number:02d}' for number in range(30))):
        folder(title)
    ids['last'] = folder('Thesis')
    ids['home'] = folder('Philosophy of mind')
    ids['linguistics'] = folder('Linguistics')
    ids['phonology'] = folder('Phonology', ids['linguistics'])
    for key, title in (('one', 'Harbour records'), ('two', 'Tide tables'), ('three', 'River survey')):
        ids[key] = works_fixtures.add_work(db.database, ctx, db.storage, title)
        folder_commands.move_work(db.database, ctx, ids[key], ids['home'])
    ids['four'] = works_fixtures.add_work(db.database, ctx, db.storage, 'Lighthouse logs')
    folder_commands.move_work(db.database, ctx, ids['four'], ids['drafts'])
    return ids


class DragFilesTests(unittest.TestCase):
    """Files dragged to a folder of the tree (#2277)."""

    def setUp(self):
        self.server = AppServer(seed_fn=seed_drag)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.ids = self.server.ids
        self.page, self.context, collector = open_app_page(_BROWSER, self.server.origin, service_workers='allow')
        self.addCleanup(self.context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        self.page.set_viewport_size({'width': 1440, 'height': 900})
        o._wait_sw_active(self.page)
        self.page.evaluate("id => prksNavigate('#/folders/' + id)", self.ids['home'])
        self.card('one').wait_for()

    def card(self, key, pane='.prks-tile--main'):
        return self.page.locator(f'{pane} .project-card[data-work-id="{self.ids[key]}"]')

    def row(self, key):
        return self.page.locator(f'.prks-tile--main .prks-folder-tree__row[data-folder-id="{self.ids[key]}"]')

    def center(self, locator):
        box = locator.bounding_box()
        return box['x'] + box['width'] / 2, box['y'] + box['height'] / 2

    def lift(self, key, pane='.prks-tile--main'):
        x, y = self.center(self.card(key, pane))
        self.page.mouse.move(x, y)
        self.page.mouse.down()
        self.page.mouse.move(x - 12, y, steps=3)
        self.page.locator('[data-prks-role="files-drag"]').wait_for()

    def over(self, key):
        """Rests on the row until it is marked: the tree can still move under the pointer."""
        for _ in range(20):
            self.page.mouse.move(*self.center(self.row(key)), steps=4)
            if 'takes-files' in (self.row(key).get_attribute('class') or ''):
                return
        self.fail(f'{key} was never marked')

    def label(self):
        return self.page.locator('.prks-files-drag__text > div').all_inner_texts()

    def assertFolders(self, expected):
        expected = {'four': 'drafts', **expected}
        rows = lambda: {row['work_id']: row['folder_id'] for row in library_for(self.server).query(
            postgres='SELECT work_id, folder_id FROM prks.folder_files')}
        wait_for_async(self.page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)", timeout=30000)
        self.assertEqual(rows(), {self.ids[work]: self.ids[folder] for work, folder in expected.items()})

    def undo(self, text):
        message = self.page.locator('[data-prks-role="change-message"]').filter(has_text=text)
        message.wait_for()
        message.locator('[data-prks-role="change-undo"]').click()

    def test_a_file_moves_to_the_folder_and_undo_brings_it_back(self):
        self.lift('one')
        self.over('linguistics')
        self.assertEqual(self.label(), ['Harbour records', 'Move to Linguistics'])
        row, mark = self.row('linguistics').bounding_box(), self.page.locator('[data-prks-folder-tree-host]').bounding_box()
        self.assertLess(abs(row['width'] - mark['width']), 2)
        self.page.mouse.up()
        self.card('one').wait_for(state='detached')
        self.row('linguistics').get_by_text('1 file').wait_for()
        self.assertFolders({'one': 'linguistics', 'two': 'home', 'three': 'home'})
        self.undo('1 file moved to Linguistics')
        self.card('one').wait_for()
        self.assertFolders({'one': 'home', 'two': 'home', 'three': 'home'})

    def test_the_folder_of_the_file_takes_nothing(self):
        self.lift('one')
        self.page.mouse.move(*self.center(self.row('home')), steps=5)
        self.page.get_by_text('Already in this folder').wait_for()
        self.page.mouse.up()
        self.page.locator('[data-prks-role="files-drag"]').wait_for(state='detached')
        self.assertEqual(self.page.locator('[data-prks-role="change-undo"]').count(), 0)
        self.assertFolders({'one': 'home', 'two': 'home', 'three': 'home'})

    def test_the_selected_files_move_to_a_folder_that_opens_under_them(self):
        page = self.page
        page.locator('.prks-tile--main').get_by_role('button', name='Select', exact=True).click()
        self.card('one').click()
        self.card('three').click()
        self.assertEqual(page.locator('.prks-folder-tree__branch:not(.is-collapsed)').count(), 0)
        self.lift('three')
        self.over('linguistics')
        page.locator('.prks-folder-tree__branch:not(.is-collapsed)').wait_for()
        self.over('phonology')
        self.assertEqual(self.label(), ['2 files', 'Move to Phonology'])
        page.mouse.up()
        self.card('one').wait_for(state='detached')
        self.assertFolders({'one': 'phonology', 'two': 'home', 'three': 'phonology'})
        self.undo('2 files moved to Phonology')
        self.card('three').wait_for()
        self.assertFolders({'one': 'home', 'two': 'home', 'three': 'home'})

    def test_files_from_both_panes_leave_both_pages_where_they_are(self):
        page = self.page
        other = '.prks-tile--secondary'
        page.evaluate("id => { void prksNavigate('#/folders/' + id, {target: 'tile'}); }", self.ids['drafts'])
        self.card('four', other).wait_for()
        page.locator('.prks-tile--main').get_by_role('button', name='Select', exact=True).click()
        self.card('one').click()
        self.card('four', other).click()
        routes = """() => { const all = [];
            prksForEachLiveTabContext(tab => { all.push(`${tab.tabId} ${tab.lastResolvedRoute.canonicalHash}`); });
            return all.sort(); }"""
        before = page.evaluate(routes)
        self.assertEqual(len(before), 2)
        self.lift('four', other)
        self.over('linguistics')
        self.assertEqual(page.locator('.takes-files').count(), 1)
        page.mouse.up()
        self.card('one').wait_for(state='detached')
        self.card('four', other).wait_for(state='detached')
        self.card('two').wait_for()
        self.assertFolders({'one': 'linguistics', 'two': 'home', 'three': 'home', 'four': 'linguistics'})
        self.assertEqual(page.evaluate(routes), before)

    def test_the_shelf_of_an_open_library_follows_a_status_of_the_other_pane(self):
        page = self.page
        books = page.locator(f'.prks-tile--main .prks-folder-tree__row[data-folder-id="{self.ids["home"]}"] .prks-folder-shelf')
        page.evaluate("() => prksNavigate('#/folders')")
        books.wait_for()
        page.evaluate("id => { void prksNavigate('#/works/' + id, {target: 'tile'}); }", self.ids['one'])
        save = "([id, status]) => prksSaveWorkFieldDurably(id, 'status', status)"
        status = page.evaluate("id => fetch('/api/works/' + id).then(answer => answer.json()).then(work => work.status)", self.ids['one'])
        # Reads the revision, which the device needs without a connection.
        self.assertEqual(page.evaluate(save, [self.ids['one'], status]), {'code': 'unchanged'})
        page.context.set_offline(True)
        self.assertEqual(page.evaluate(save, [self.ids['one'], 'Completed']), {'code': 'saved'})
        books.wait_for(state='detached')
        page.context.set_offline(False)
        books.wait_for(timeout=30000)
        text = books.locator('xpath=preceding-sibling::*[@data-shelf-text]')
        self.assertEqual(text.inner_text(), '1 completed, 2 not started')
        # A narrow pane has no room for the picture, and still tells the numbers.
        page.set_viewport_size({'width': 390, 'height': 844})
        page.evaluate("() => prksNavigate('#/folders')")
        books.wait_for(state='hidden')
        self.assertIn('1 completed, 2 not started', text.locator('xpath=ancestor::a').aria_snapshot())

    def test_the_shelf_follows_a_change_of_many_files_that_ended_after_its_page_was_left(self):
        from playwright.sync_api import expect
        page = self.page
        text = page.locator(f'.prks-tile--main .prks-folder-tree__row[data-folder-id="{self.ids["home"]}"] [data-shelf-text]')
        page.evaluate("id => prksNavigate('#/folders/' + id)", self.ids['home'])
        self.card('one').wait_for()
        page.evaluate("""id => {
            const ask = window.fetch;
            window.fetch = async (...sent) => {
                const url = new URL(sent[0].url || sent[0], location.href);
                if (url.pathname === '/api/works/bulk') await new Promise(resolve => { window.__release = resolve; });
                return ask(...sent);
            };
            prksWorkSelectionEnter();
            prksWorkSelectionToggle(id);
            window.__done = prksWorkSelectionSubmitPayload({ work_ids: [id], action: 'set_status', status: 'Completed' });
        }""", self.ids['one'])
        page.wait_for_function('() => window.__release')
        page.evaluate("() => prksNavigate('#/folders')")
        expect(text).to_have_text('3 not started')
        page.evaluate('() => { window.__release(); return window.__done; }')
        expect(text).to_have_text('1 completed, 2 not started')

    def test_the_shelf_does_not_take_the_counts_of_a_read_from_before_the_change(self):
        from playwright.sync_api import expect
        page = self.page
        text = page.locator(f'.prks-tile--main .prks-folder-tree__row[data-folder-id="{self.ids["home"]}"] [data-shelf-text]')
        page.evaluate("() => prksNavigate('#/folders')")
        expect(text).to_have_text('3 not started')
        page.evaluate("""() => {
            const ask = window.fetch;
            window.fetch = async (...sent) => {
                const url = new URL(sent[0].url || sent[0], location.href);
                const answer = await ask(...sent);
                if (url.pathname !== '/api/folders' || window.__held) return answer;
                window.__held = true;
                await new Promise(resolve => { window.__release = resolve; });
                return answer;
            };
            void prksOfflineListFetch(PRKS_FOLDERS_LIST_KEY, '/api/folders', undefined, { domain: PRKS_FOLDERS_DOMAIN, validate: prksIsFoldersIndexShape });
        }""")
        page.wait_for_function('() => window.__release')
        library_for(self.server).execute("UPDATE prks.works SET status = 'Completed' WHERE id = %s", params=(self.ids['one'],))
        # As when another browser tab tells that PRKS took the status.
        page.evaluate("() => { prksForEachLiveTabContext(prksRefreshFolderShelf); setTimeout(window.__release, 500); }")
        expect(text).to_have_text('1 completed, 2 not started')

    def test_the_shelf_follows_a_status_that_changed_while_the_library_loaded(self):
        from playwright.sync_api import expect
        page = self.page
        books = page.locator(f'.prks-tile--main .prks-folder-tree__row[data-folder-id="{self.ids["home"]}"] .prks-folder-shelf')
        page.evaluate("() => prksNavigate('#/folders')")
        books.wait_for()
        page.evaluate("""() => {
            const ask = window.fetch;
            window.fetch = async (...sent) => {
                const url = new URL(sent[0].url || sent[0], location.href);
                const answer = await ask(...sent);
                if (url.pathname !== '/api/folders' || window.__held) return answer;
                window.__held = true;
                await new Promise(resolve => { window.__release = resolve; });
                return answer;
            };
            void prksNavigate('#/folders');
        }""")
        page.wait_for_function('() => window.__release')
        saved = page.evaluate("""async id => {
            const saved = await prksSaveWorkFieldDurably(id, 'status', 'Completed');
            await prksSync.settled(20000);
            const left = (await prksSync.store.listOperations()).filter(op => op.payload?.field === 'status' && op.status !== 'acknowledged');
            return [saved.code, left.length];
        }""", self.ids['one'])
        self.assertEqual(saved, ['saved', 0])
        page.evaluate('() => window.__release()')
        expect(books.locator('xpath=preceding-sibling::*[@data-shelf-text]')).to_have_text('1 completed, 2 not started')

    def test_the_tree_scrolls_near_its_edge(self):
        page = self.page
        tree = page.locator('.prks-tile--main [data-prks-folder-tree-host]')
        box = tree.bounding_box()
        self.assertGreater(self.row('last').bounding_box()['y'], box['y'] + box['height'])
        self.lift('two')
        page.mouse.move(box['x'] + 60, box['y'] + box['height'] - 12, steps=6)
        page.wait_for_function('node => node.scrollTop + node.clientHeight >= node.scrollHeight - 2', arg=tree.element_handle())
        self.over('last')
        page.mouse.up()
        self.card('two').wait_for(state='detached')
        self.assertFolders({'one': 'home', 'two': 'last', 'three': 'home'})

    def test_a_file_moves_offline(self):
        page = self.page
        page.evaluate("id => prksReadWorkFolderState(id).then(() => {})", self.ids['one'])
        o._wait_entity_cached(page, 'work-folder-state', self.ids['one'])
        self.context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        self.lift('one')
        self.over('linguistics')
        page.mouse.up()
        page.locator('[data-prks-role="change-message"]').filter(has_text='1 file moved to Linguistics').wait_for()
        self.card('one').wait_for(state='detached')
        self.context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        self.assertFolders({'one': 'linguistics', 'two': 'home', 'three': 'home'})
