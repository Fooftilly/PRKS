"""Work open events: durable activity, optimistic Recent, max-register convergence."""
import os
import unittest
from datetime import datetime

from backend.domain.works import open_rules, work_commands
from tests.e2e import test_offline as o
from tests.e2e.fixtures import WORK_A_TITLE, WORK_B_TITLE, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for
from tests.request_keys import test_key


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get('PRKS_E2E') == '1' else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close(); _PW.stop()


class OfflineWorkOpenTests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later); server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers='allow')
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        o._wait_sw_active(page)
        # Open both Works online so each has a cached detail and Recent exists.
        for title, key in ((WORK_A_TITLE, 'work_a'), (WORK_B_TITLE, 'work_b')):
            o._open_work_from_home(page, title)
            o._wait_entity_cached(page, 'work', server.ids[key])
        self.pending(page, 0)
        self.recent(page)
        o._wait_list_cached(page, 'recent:index')
        return server, page, context

    # ---- helpers ------------------------------------------------------------

    def open_work(self, page, work_id, title):
        """Genuine foreground navigation, which works from cache when offline."""
        page.evaluate("() => prksNavigate('#/folders')")
        page.wait_for_function("() => location.hash.indexOf('/works/') === -1")
        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", work_id)
        page.wait_for_function("t => document.body.innerText.indexOf(t) !== -1", arg=title)

    def recent(self, page):
        page.evaluate("() => prksNavigate('#/recent')")
        page.wait_for_function("() => location.hash.indexOf('/recent') !== -1")

    def recent_order(self, page):
        self.recent(page)
        page.wait_for_function("""() => {
            const ctx = prksGetFocusedTabContext();
            return !!(ctx && ctx.root && ctx.root.querySelector('[data-work-id]'));
        }""")
        return page.evaluate("""() => {
            const ctx = prksGetFocusedTabContext();
            return Array.from(ctx.root.querySelectorAll('[data-work-id]')).map(el => el.dataset.workId);
        }""")

    def pending(self, page, count):
        wait_for_async(
            page,
            """n => prksSync.store.listOperations().then(rows => rows.length === n)""",
            arg=count,
            timeout=25000,
            message='Sync did not settle')

    def operations(self, page):
        return page.evaluate("() => prksSync.store.listOperations()")

    def offline(self, page, context):
        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")

    def reconnect(self, page, context):
        context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'")

    def record_paths(self, page):
        seen = []
        page.on('request', lambda request: seen.append(request.url))
        return seen

    def server_opened_at(self, server, work_id):
        rows = library_for(server).query(
            postgres="SELECT last_opened_at FROM prks.works WHERE id = %s",
            params=(work_id,))
        value = rows[0]['last_opened_at']
        # SQLite stores the canonical text; PostgreSQL a timestamptz.
        return value if isinstance(value, str) or value is None else open_rules.format_moment(value)

    def canonical(self, iso):
        return open_rules.format_moment(datetime.fromisoformat(iso.replace('Z', '+00:00')))

    # ---- offline activity ---------------------------------------------------

    def test_offline_open_reorders_recent_and_sends_nothing(self):
        server, page, context = self.start()
        work_a, work_b = server.ids['work_a'], server.ids['work_b']
        self.assertEqual(self.recent_order(page), [work_b, work_a])

        self.offline(page, context)
        seen = self.record_paths(page)
        self.open_work(page, work_a, WORK_A_TITLE)
        self.pending(page, 1)
        self.assertEqual(self.recent_order(page), [work_a, work_b],
                         'the optimistic overlay moves the Work the user just opened')
        self.assertEqual([url for url in seen if '/api/sync/operations' in url], [],
                         'nothing is sent while PRKS is unreachable')
        # The pending event is never written into the disposable snapshot.
        cached = o._cached_list(page, 'recent:index')
        self.assertEqual([row['id'] for row in cached['value']], [work_b, work_a])

    def test_offline_open_survives_reload(self):
        """The overlay is rebuilt from the durable local store, not from tab memory."""
        server, page, context = self.start()
        work_a, work_b = server.ids['work_a'], server.ids['work_b']
        self.offline(page, context)
        self.open_work(page, work_a, WORK_A_TITLE)
        self.pending(page, 1)
        page.reload()
        page.wait_for_selector('#sidebar')
        self.assertEqual(self.recent_order(page), [work_a, work_b])
        self.pending(page, 1)

    def test_reconnect_records_when_the_user_opened_it_not_when_it_synced(self):
        server, page, context = self.start()
        work_a, work_b = server.ids['work_a'], server.ids['work_b']
        self.offline(page, context)
        self.open_work(page, work_a, WORK_A_TITLE)
        self.pending(page, 1)
        occurred = self.operations(page)[0]['occurred_at']

        self.reconnect(page, context)
        self.pending(page, 0)
        self.assertEqual(self.server_opened_at(server, work_a), self.canonical(occurred),
                         'the canonical open time is the event time, not the arrival time; '
                         'and reconnecting is not itself an open')
        # The cached list was reconciled in place rather than dropped.
        cached = o._cached_list(page, 'recent:index')
        self.assertEqual([row['id'] for row in cached['value']], [work_a, work_b])
        self.assertEqual(self.recent_order(page), [work_a, work_b], 'no jump backwards after sync')

    def test_pending_open_survives_a_server_restart(self):
        server, page, context = self.start()
        work_a = server.ids['work_a']
        self.offline(page, context)
        self.open_work(page, work_a, WORK_A_TITLE)
        self.pending(page, 1)
        occurred = self.operations(page)[0]['occurred_at']
        # Restart the same isolated library without reseeding or deleting it.
        server._release_process()
        server._seed_fn = None; server.start()
        self.reconnect(page, context)
        self.pending(page, 0)
        self.assertEqual(self.server_opened_at(server, work_a), self.canonical(occurred))

    # ---- degraded caches ----------------------------------------------------
    # Max-register arrival order, never-sent coalescing, multi-Work events,
    # lost-response same-op_id replay, and ENTITY_NOT_FOUND discard are owned
    # by Node `run_work_open_sync_selftest.js` and Python `test_work_open_sync.py`
    # (see docs/e2e-coverage-maps.md).

    def test_without_a_recent_snapshot_nothing_is_fabricated(self):
        """One open event is not a Recent page. The activity is still durable
        and still synchronizes; the list simply stays honestly unavailable."""
        server, page, context = self.start()
        work_a = server.ids['work_a']
        o._clear_cached_list(page, 'recent:index')
        self.offline(page, context)
        self.open_work(page, work_a, WORK_A_TITLE)
        self.pending(page, 1)
        self.recent(page)
        page.locator('[data-prks-role=offline-unavailable]').wait_for()
        self.assertIsNone(o._cached_list(page, 'recent:index'))
        occurred = self.operations(page)[0]['occurred_at']
        self.reconnect(page, context)
        self.pending(page, 0)
        self.assertEqual(self.server_opened_at(server, work_a), self.canonical(occurred))

    # ---- a merged-away Work -------------------------------------------------

    def test_a_refusal_for_a_work_merged_elsewhere_stales_its_cached_detail(self):
        """Another device merged the Work: the refusal drops what this device cached of it."""
        server, page, context = self.start()
        source, target = server.ids['work_b'], server.ids['work_a']
        self.offline(page, context)
        self.open_work(page, source, WORK_B_TITLE)
        self.pending(page, 1)
        self.recent(page)
        store = library_for(server)
        preview = store.run(work_commands.merge_preview, source, target)
        store.run(work_commands.merge_works, source, target, preview['plan_token'],
                  {name: 'target' for name in preview['choices']},
                  test_key('POST /api/works/{work_id}/merge'))

        self.reconnect(page, context)
        self.pending(page, 0)
        self.assertIn('/recent', page.evaluate('() => location.hash'))

        self.offline(page, context)
        page.evaluate("id => prksNavigate('#/works/' + encodeURIComponent(id))", source)
        page.wait_for_function("""() => {
            const ctx = prksGetFocusedTabContext();
            return !!(ctx && ctx.root && ctx.root.innerText.indexOf('not available offline') !== -1);
        }""", timeout=15000)
        self.assertNotIn(WORK_B_TITLE, page.evaluate('() => prksGetFocusedTabContext().root.innerText'))

    def test_a_reconnect_that_lands_on_a_merged_away_work_does_not_open_the_target(self):
        """The reconnect refresh follows the merge to the target as a refresh, not as an open."""
        server, page, context = self.start()
        source, target = server.ids['work_b'], server.ids['work_a']
        store = library_for(server)
        preview = store.run(work_commands.merge_preview, source, target)
        store.run(work_commands.merge_works, source, target, preview['plan_token'],
                  {name: 'target' for name in preview['choices']},
                  test_key('POST /api/works/{work_id}/merge'))
        opened_before = self.server_opened_at(server, target)

        self.offline(page, context)
        self.open_work(page, source, WORK_B_TITLE)
        page.locator('[data-prks-role=offline-provenance-banner]').wait_for()
        sent = []
        page.on('request', lambda request: sent.append(request.post_data or '')
                if '/api/sync/operations' in request.url else None)

        self.reconnect(page, context)
        page.wait_for_function("id => location.hash === '#/works/' + encodeURIComponent(id)", arg=target)
        page.wait_for_function("""id => {
            const projection = prksGetFocusedTabContext().getResource('workRouteProjection');
            return !!projection && projection.workId === id && projection.availability === 'ready';
        }""", arg=target)
        wait_for_async(page, "() => prksSync.settled(5000).then(() => true)", timeout=15000,
                       message='Sync did not settle')
        self.assertEqual([body for body in sent if target in body], [],
                         'reaching the target by a refresh is not an open of it')
        self.assertEqual([op for op in self.operations(page) if op['entity_id'] == target], [])
        self.assertEqual(self.server_opened_at(server, target), opened_before)
