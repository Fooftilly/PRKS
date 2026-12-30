"""Playlists, created and changed with no server.

The interesting part of this milestone is the ORDER. Every other family so far
has been a field or an element; an order is an aggregate, and the test that
matters is that a drag made offline survives and is applied as one decision
rather than as a race between positions.

Every durable-queue gate here allows a generous timeout. A save offline first
reads the base it measures the edit against, and offline that read has to let a
doomed request fail before the cache answers.
"""
import json
import os
import unittest

from backend.storage.config import StorageConfig
from tests.e2e import test_offline as o
from tests.e2e.fixtures import seed_library
from tests.acting_context import current_context

VIDEO_A_TITLE = 'E2E Lecture One'
VIDEO_B_TITLE = 'E2E Lecture Two'
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for
from tests.e2e.fixtures import open_library


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get('PRKS_E2E') == '1' else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close(); _PW.stop()


def seed(root):
    """Two VIDEOS, because a Playlist holds videos.

    The Work detail page mounts its Playlist card only for a video, so a seeded
    PDF would make every assertion about that card vacuous.
    """
    from tests import works_fixtures
    from backend.domain.organization import playlist_commands
    ids = seed_library(root)
    db = open_library(StorageConfig.for_testing(root))
    ids['video_a'] = works_fixtures.add_work(db.database, current_context(), db.storage, VIDEO_A_TITLE, doc_type='video', source_kind='video', source_url='https://www.youtube.com/watch?v=E2EONELECT')
    ids['video_b'] = works_fixtures.add_work(db.database, current_context(), db.storage, VIDEO_B_TITLE, doc_type='video', source_kind='video', source_url='https://www.youtube.com/watch?v=E2ETWOLECT')
    ids['playlist'] = playlist_commands.create(db.database, current_context(), 'Durable Playlist', 'Seeded description')
    playlist_commands.add_item(db.database, current_context(), ids['playlist'], ids['video_a'])
    playlist_commands.add_item(db.database, current_context(), ids['playlist'], ids['video_b'])
    return ids

STORED_ORDER = ("([list, wanted]) => fetch('/api/playlists/' + list).then(r => r.json())"
                ".then(p => p.items.map(i => i.id).join() === wanted)")


class DurablePlaylistTests(unittest.TestCase):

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
        o._wait_list_cached(page, 'playlists:index')
        return server, page, context

    def index(self, page):
        page.evaluate("() => prksNavigate('#/playlists')")

    def detail(self, page, playlist_id):
        page.evaluate("id => prksNavigate('#/playlists/' + id)", playlist_id)

    def prepare_playlist(self, page, playlist_id):
        """Open the playlist once while connected, so its revisions are cached."""
        self.detail(page, playlist_id)
        o._wait_entity_cached(page, 'playlist', playlist_id)
        # The revisions, then the record read after them: an offline base pairs
        # only values read at or after their revisions.
        self.assertTrue(page.evaluate("id => prksAcknowledgedPlaylistBase(id, []).then(b => !!b)",
                                      playlist_id))
        o._wait_entity_cached(page, 'playlist-state', playlist_id)
        # And the order pair the route keeps for the order it rendered, which
        # an offline drag measures from.
        o._wait_entity_cached(page, 'playlist-order-base', playlist_id)

    def prepare_work(self, page, work_id):
        o._open_work_from_home(page, VIDEO_A_TITLE)
        o._wait_entity_cached(page, 'work', work_id)
        page.evaluate(
            "id => { void Promise.resolve(prksReadWorkPlaylistState(id)).catch(() => {}); }",
            work_id)
        o._wait_entity_cached(page, 'work-playlist-state', work_id)
        # And the browse catalogue: a playlist page renders a video CARD, and
        # the row for a video added here has to come from somewhere this device
        # holds. Nothing is invented for a video whose row it does not have.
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

    def playlists_in_db(self, server):
        from backend.domain.organization import playlist_commands
        return {row['title']: row for row in self.db_for(server).run(playlist_commands.catalog)}

    def order_in_db(self, server, playlist_id):
        rows = self.db_for(server).query(
            postgres='SELECT work_id FROM prks.playlist_items WHERE playlist_id = %s ORDER BY position ASC',
            params=(playlist_id,))
        return [row['work_id'] for row in rows]

    # ---- creation -----------------------------------------------------------

    def test_a_playlist_created_offline_is_real_and_survives_reload(self):
        server, page, context = self.start()
        self.offline(page, context)

        playlist = page.evaluate(
            "() => createPlaylist('Offline Playlist', 'Made with no server')")
        self.assertRegex(playlist, r'^PL-[0-9A-F]{32}$',
                         'a permanent id minted here, never remapped later')
        self.index(page)
        o._wait_content_contains(page, 'Offline Playlist')

        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('#sidebar')
        self.offline(page, context)
        self.index(page)
        o._wait_content_contains(page, 'Offline Playlist')
        self.detail(page, playlist)
        o._wait_content_contains(page, 'Made with no server')

        self.reconnect(page, context)
        self.settled(page)
        rows = self.playlists_in_db(server)
        self.assertIn('Offline Playlist', rows)
        self.assertEqual(rows['Offline Playlist']['id'], playlist,
                         'the id the client minted is the id SQLite stores')

    def test_a_repeated_title_is_accepted_because_playlists_are_not_unique(self):
        """Playlists have never been unique by title, so inventing that rule
        offline would refuse something the ordinary endpoint accepts."""
        from backend.domain.organization import playlist_commands
        server, page, context = self.start()
        self.offline(page, context)
        page.evaluate("() => createPlaylist('Durable Playlist', '')")
        self.wait_for_family(page, 'CREATE_PLAYLIST')

        self.reconnect(page, context)
        self.settled(page)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=60000,
            message='a repeated title is not a refusal, so nothing should be stranded')
        self.assertEqual(
            len([r for r in self.db_for(server).run(playlist_commands.catalog)
                 if r['title'] == 'Durable Playlist']), 2)

    # ---- fields -------------------------------------------------------------

    def test_renaming_a_playlist_offline_shows_and_lands(self):
        server, page, context = self.start()
        playlist = server.ids['playlist']
        self.prepare_playlist(page, playlist)
        self.offline(page, context)

        # An edit session pins its base when Edit opens; the rename saves
        # against that pin, as the editor does.
        page.evaluate("""async id => {
            const cached = await prksOfflineReadEntity(
                'playlist', id, '/api/playlists/' + encodeURIComponent(id), {});
            const base = await prksPinPlaylistEdit(id, { title: cached.value.title });
            return updatePlaylist(id, { title: 'Renamed Offline' }, { base });
        }""", playlist)
        self.wait_for_family(page, 'SET_PLAYLIST_FIELD')
        self.index(page)
        o._wait_content_contains(page, 'Renamed Offline')

        self.reconnect(page, context)
        self.settled(page)
        self.assertIn('Renamed Offline', self.playlists_in_db(server))


    # ---- membership ---------------------------------------------------------

    def test_adding_a_video_offline_shows_on_both_the_video_and_the_playlist(self):
        server, page, context = self.start()
        destination = page.evaluate("() => createPlaylist('Destination', '')")
        self.settled(page)
        self.prepare_work(page, server.ids['video_a'])
        self.prepare_playlist(page, destination)
        self.offline(page, context)

        page.evaluate("([wid, pid]) => addWorkToPlaylist(pid, wid)",
                      [server.ids['video_a'], destination])
        self.wait_for_family(page, 'SET_WORK_PLAYLIST')

        # The playlist's own page lists it ...
        self.detail(page, destination)
        o._wait_content_contains(page, VIDEO_A_TITLE, timeout=30000)
        # ... and the video's own page names the playlist. The playlist card
        # lives in the right panel rather than the route's own root.
        o._open_work_from_home(page, VIDEO_A_TITLE)
        o._open_details_drawer_if_tiled(page)
        page.wait_for_function(
            "() => { const p = document.getElementById('panel-content');"
            "        return !!p && p.innerText.indexOf('Destination') !== -1; }",
            timeout=30000)

        self.reconnect(page, context)
        self.settled(page)
        self.assertEqual(self.order_in_db(server, destination), [server.ids['video_a']])


    def test_removing_a_video_offline_is_the_same_scalar(self):
        server, page, context = self.start()
        playlist = server.ids['playlist']
        self.prepare_work(page, server.ids['video_a'])
        self.prepare_playlist(page, playlist)
        self.offline(page, context)

        page.evaluate("([wid, pid]) => removeWorkFromPlaylist(pid, wid)",
                      [server.ids['video_a'], playlist])
        self.wait_for_family(page, 'SET_WORK_PLAYLIST')
        payload = page.evaluate(
            "() => prksSync.store.listOperations().then(rows => (rows.find("
            "  o => o.operation === 'SET_WORK_PLAYLIST') || {}).payload)")
        self.assertEqual(payload, {'playlist_id': ''},
                         'removing is adding with an empty value, not its own family')

        self.reconnect(page, context)
        self.settled(page)
        self.assertEqual(self.order_in_db(server, playlist), [server.ids['video_b']])

    def test_the_work_page_follows_its_playlist_and_folder_without_a_reload(self):
        from playwright.sync_api import expect

        server, page, _context = self.start()
        current = page.evaluate("() => createPlaylist('Chosen here', '')")
        shelf = page.evaluate("() => createFolder('Shelf', '', null, null)")
        attic = page.evaluate("() => createFolder('Attic', '', null, null)")
        self.settled(page)
        o._open_work_from_home(page, VIDEO_A_TITLE)
        card = page.locator('[data-prks-role="work-playlist-read"]')
        position = page.locator('#prks-work-playlist-nav')
        edit = page.locator('#prks-work-playlist-edit-btn')
        expect(position).to_contain_text('Item 1 of 2')

        # The buttons are pressed by key: a change that is saved meanwhile can move them under a pointer.
        def choose(title):
            edit.click()
            search = page.locator('#prks-work-playlist-search')
            search.press_sequentially(title)
            expect(page.locator('#prks-work-playlist-results .result-item')).to_have_text([title])
            search.press('ArrowDown')
            search.press('Enter')
            page.locator('#prks-work-playlist-set-btn').press('Enter')

        choose('Chosen here')
        expect(card).to_contain_text('Chosen here')
        expect(position).to_contain_text('Item 1 of 1')
        expect(edit).to_be_focused()
        self.settled(page)
        self.assertEqual(self.order_in_db(server, current), [server.ids['video_a']])

        edit.click()
        page.locator('#prks-work-playlist-clear-btn').press('Enter')
        expect(card).to_contain_text('Not in a playlist')
        expect(position).to_be_empty()
        edit.click()
        self.settled(page)
        self.assertEqual(self.order_in_db(server, current), [])

        def file_in(title):
            page.locator('#prks-work-folder-edit-btn').press('Enter')
            page.locator('#prks-work-folder-search').fill(title)
            page.locator('#prks-work-folder-results .folder-choice:not(.result-item--create)').first.click()
            page.locator('#prks-work-folder-set-btn').press('Enter')

        folder = page.locator('.prks-work-folder-summary')
        header = page.locator('.page-header--work')
        file_in('Attic')
        expect(folder).to_contain_text('Attic')
        expect(header).to_contain_text('Attic')
        self.settled(page)

        # The line under the Folder card counts a tag while the tag field is open.
        page.locator('[data-prks-action="work-tag-picker"]').click()
        tags = page.locator('#work-tag-search')
        tags.fill('Fresh')
        expect(page.locator('#work-tag-search-results .result-item--create')).to_be_visible()
        tags.press('Enter')
        expect(page.locator('.prks-state-summary')).to_contain_text('1 tag')
        # The Playlist card stays below the tag field.
        choose('Chosen here')
        expect(card).to_have_text('Current: Chosen here')
        self.settled(page)
        edit.click()
        page.locator('#prks-work-playlist-clear-btn').press('Enter')
        expect(card).to_have_text('Not in a playlist.')
        edit.click()
        page.locator('[data-prks-action="work-tag-picker"]').click()
        self.settled(page)

        # A choice taken back before it is sent leaves the stored one.
        self.offline(page, _context)
        video = server.ids['video_a']
        page.evaluate('([p, w]) => addWorkToPlaylist(p, w, null, "Chosen here")', [current, video])
        expect(card).to_contain_text('Chosen here')
        page.evaluate('([p, w]) => removeWorkFromPlaylist(p, w)', [current, video])
        expect(card).to_contain_text('Not in a playlist')
        page.evaluate('([f, w]) => addWorkToFolder(f, w)', [shelf, video])
        expect(folder).to_contain_text('Shelf')
        page.evaluate('([f, w]) => addWorkToFolder(f, w)', [attic, video])
        expect(folder).to_contain_text('Attic')
        expect(header).to_contain_text('Attic')
        self.reconnect(page, _context)
        self.settled(page)

        def refuse(route):
            work = json.loads(route.request.post_data)['entity_id']
            route.fulfill(status=409, content_type='application/json', body=json.dumps({
                'code': 'REVISION_CONFLICT', 'work_id': work, 'current_revision': 9,
                'current_value': '', 'requested_value': ''}))

        page.route('**/api/sync/operations', refuse)
        choose('Chosen here')
        file_in('Shelf')
        expect(page.locator('#prks-work-folder-edit-btn')).to_be_focused()
        refused = page.locator('.prks-refused-changes')
        expect(refused).to_contain_text(
            'Add to Chosen here. The playlist of this file was changed somewhere else.')
        expect(refused).to_contain_text(
            'File in Shelf. The folder of this file was changed somewhere else.')
        expect(card).to_contain_text('Not in a playlist')
        expect(folder).to_contain_text('Attic')
        expect(header).to_contain_text('Attic')

    def test_undo_gives_the_order_and_a_removed_video_back(self):
        server, page, _ = self.start()
        playlist, first, second = (server.ids[key] for key in ('playlist', 'video_a', 'video_b'))
        self.prepare_playlist(page, playlist)
        shown = "ids => JSON.stringify([...document.querySelectorAll('[data-pl-remove]')].map(b => b.dataset.plRemove)) === ids"
        both = '["%s","%s"]' % (first, second)

        page.locator('#prks-playlist-toggle-edit').click()
        page.wait_for_function(shown, arg=both)
        page.locator('[data-pl-down="%s"]' % first).click()
        page.locator('[data-prks-role="change-message"]', has_text='Order of the playlist changed').wait_for()
        page.locator('[data-prks-role="change-undo"]').click()
        page.locator('[data-prks-role="change-message"]', has_text='Undone').wait_for()
        page.wait_for_function(shown, arg=both)
        self.settled(page)
        self.assertEqual(self.order_in_db(server, playlist), [first, second])

        page.locator('[data-pl-remove="%s"]' % first).click()
        page.locator('[data-prks-role="change-message"]', has_text='1 file removed from its playlist').wait_for()
        page.locator('[data-prks-role="change-undo"]').click()
        page.locator('[data-prks-role="change-message"]', has_text='Undone').wait_for()
        page.wait_for_function(shown, arg=both)
        # The place is a second change, sent once the server has the video back.
        wait_for_async(page, STORED_ORDER, arg=[playlist, f'{first},{second}'])
        page.wait_for_function(shown, arg=both)

    def test_an_undo_on_the_work_page_gives_a_video_its_place_back_after_an_offline_reload(self):
        server, page, context = self.start()
        playlist, first, second = (server.ids[key] for key in ('playlist', 'video_a', 'video_b'))
        page.evaluate("id => { prksNavigate('#/works/' + id); }", first)
        page.locator('#panel-content').wait_for()
        page.evaluate("([list, id]) => { void removeWorkFromPlaylist(list, id); }", [playlist, first])
        page.locator('[data-prks-role="change-message"]', has_text='1 file removed from its playlist').wait_for()
        self.settled(page)
        self.assertEqual(self.order_in_db(server, playlist), [second])
        context.set_offline(True)
        page.locator('[data-prks-role="change-undo"]').click()
        page.locator('[data-prks-role="change-message"]', has_text='Undone').wait_for()
        # The page that keeps the undo in its memory is gone before the server hears of it.
        page.reload(wait_until='domcontentloaded')
        page.wait_for_function("() => !!window.prksSync")
        context.set_offline(False)
        wait_for_async(page, STORED_ORDER, arg=[playlist, f'{first},{second}'])

    # ---- order --------------------------------------------------------------

    def test_a_drag_offline_is_one_aggregate_that_survives_reload(self):
        server, page, context = self.start()
        playlist = server.ids['playlist']
        self.prepare_playlist(page, playlist)
        before = self.order_in_db(server, playlist)
        self.assertEqual(before, [server.ids['video_a'], server.ids['video_b']])
        self.offline(page, context)

        page.evaluate("([pid, ids]) => reorderPlaylist(pid, ids)",
                      [playlist, [server.ids['video_b'], server.ids['video_a']]])
        self.wait_for_family(page, 'REORDER_PLAYLIST_ITEMS')
        payload = page.evaluate(
            "() => prksSync.store.listOperations().then(rows => (rows.find("
            "  o => o.operation === 'REORDER_PLAYLIST_ITEMS') || {}).payload)")
        self.assertEqual(payload['work_ids'], [server.ids['video_b'], server.ids['video_a']],
                         'the whole order travels as one payload, not one moved index')

        # The page shows the new order immediately, and still does after a
        # reload with no server.
        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('#sidebar')
        self.offline(page, context)
        self.detail(page, playlist)
        wait_for_async(
            page,
            "titles => new Promise(resolve => setTimeout(() => {"
            "  const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();"
            "  const root = ctx && ctx.root;"
            "  if (!root) return resolve(false);"
            "  const text = root.innerText;"
            "  const first = text.indexOf(titles[0]);"
            "  const second = text.indexOf(titles[1]);"
            "  resolve(first !== -1 && second !== -1 && first < second);"
            "}, 0))",
            arg=[VIDEO_B_TITLE, VIDEO_A_TITLE], timeout=30000,
            message='a drag made offline must still be showing after a reload')

        self.reconnect(page, context)
        self.settled(page)
        self.assertEqual(self.order_in_db(server, playlist),
                         [server.ids['video_b'], server.ids['video_a']])


    def test_deleting_a_playlist_offline_is_a_tombstone(self):
        server, page, context = self.start()
        empty = page.evaluate("() => createPlaylist('Empty Playlist', '')")
        self.settled(page)
        self.prepare_playlist(page, empty)
        self.offline(page, context)

        page.evaluate("id => deletePlaylistCanonical(id)", empty)
        self.wait_for_family(page, 'DELETE_PLAYLIST')
        self.index(page)
        page.wait_for_function(
            """needle => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const root = ctx && ctx.root;
                return !!root && root.innerText.indexOf(needle) === -1;
            }""",
            arg='Empty Playlist', timeout=30000)

        self.reconnect(page, context)
        self.settled(page)
        self.assertNotIn('Empty Playlist', self.playlists_in_db(server))

    def test_a_playlist_deleted_elsewhere_says_so_in_the_open_editor(self):
        from backend.domain.organization import playlists
        server, page, _context = self.start()
        playlist = server.ids['playlist']
        self.prepare_playlist(page, playlist)
        page.locator('#prks-playlist-toggle-edit').click()
        page.locator('#prks-playlist-edit-desc').fill('Typed after the delete')
        library_for(server).command(lambda scope: playlists.delete(scope, playlist))
        page.locator('#prks-playlist-edit-save').click()
        page.locator('#prks-playlist-edit-status', has_text='was deleted in another tab').wait_for()
        self.assertEqual(page.locator('#prks-playlist-edit-desc').input_value(), 'Typed after the delete')
        self.assertEqual(page.evaluate('() => prksSync.store.listOperations().then(rows => rows.length)'), 0)
        page.locator('.prks-playlist-detail').get_by_role('button', name='Cancel').click()
        page.locator('[data-prks-playlist-detail-view]').get_by_text('Playlist not found').wait_for()
        self.assertEqual(page.locator('.prks-playlist-detail').count(), 0)

    def test_a_reload_during_save_keeps_the_text_of_a_deleted_playlist(self):
        from backend.domain.organization import playlists
        server, page, _context = self.start()
        playlist = server.ids['playlist']
        self.prepare_playlist(page, playlist)
        page.locator('#prks-playlist-toggle-edit').click()
        page.locator('#prks-playlist-edit-desc').fill('Typed after the delete')
        library_for(server).command(lambda scope: playlists.delete(scope, playlist))
        held = []

        def hold_first(route):
            if held:
                route.continue_()
            else:
                held.append(route)

        page.route(f'**/api/playlists/{playlist}', hold_first)
        with page.expect_request(f'**/api/playlists/{playlist}'):
            page.locator('#prks-playlist-edit-save').click()
        page.evaluate('id => prksReloadPlaylistDetail(prksGetFocusedTabContext(), id)', playlist)
        self.assertEqual(page.locator('#prks-playlist-edit-desc').input_value(), 'Typed after the delete')
        held[0].continue_()
        page.locator('#prks-playlist-edit-status', has_text='was deleted in another tab').wait_for()
        self.assertEqual(page.locator('#prks-playlist-edit-desc').input_value(), 'Typed after the delete')

    def test_a_save_does_not_wait_for_a_server_that_never_answers(self):
        server, page, _context = self.start()
        playlist = server.ids['playlist']
        self.prepare_playlist(page, playlist)
        page.locator('#prks-playlist-toggle-edit').click()
        page.locator('#prks-playlist-edit-desc').fill('Typed on weak Wi-Fi')
        self.assertTrue(page.evaluate('async () => !!(await prksGetFocusedTabContext().ui.playlistEditPin.base)'))
        held = []
        page.route('**/api/**', held.append)
        page.locator('#prks-playlist-edit-save').click()
        wait_for_async(
            page,
            """() => prksSync.store.listOperations().then(ops => ops.some(op =>
                op.operation === 'SET_PLAYLIST_FIELD' && op.payload.value === 'Typed on weak Wi-Fi'))""",
            timeout=15000, message='the edit was not queued while the server gave no answer')
        self.assertTrue(held)

    def test_deleting_a_playlist_holding_videos_keeps_the_videos(self):
        """Unlike a Folder, a Playlist holding files is NOT protected: its items
        are memberships, not the videos themselves."""
        from backend.domain.works import work_commands
        server, page, context = self.start()
        playlist = server.ids['playlist']
        self.prepare_playlist(page, playlist)
        self.offline(page, context)
        page.evaluate("id => deletePlaylistCanonical(id)", playlist)
        self.wait_for_family(page, 'DELETE_PLAYLIST')

        self.reconnect(page, context)
        self.settled(page)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=60000,
            message='a playlist holding videos is deleted, not refused')
        self.assertNotIn('Durable Playlist', self.playlists_in_db(server))
        self.assertIsNotNone(self.db_for(server).run(work_commands.detail, server.ids['video_a']))


if __name__ == '__main__':
    unittest.main()
