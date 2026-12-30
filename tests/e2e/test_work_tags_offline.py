"""Existing Work Tags: durable UI intent, reconnect, replay and conflicts."""
import os
import re
import unittest

from backend.storage.config import StorageConfig
from tests.e2e import test_offline as o
from tests.e2e.fixtures import WORK_A_TITLE, open_library, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for
from tests.acting_context import current_context


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get('PRKS_E2E') == '1' else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close(); _PW.stop()


def seed(root):
    from backend.domain.organization import tag_commands
    ids = seed_library(root)
    db = open_library(StorageConfig.for_testing(root))
    ids['tag'] = tag_commands.create(db.database, current_context(), 'Offline Existing')['id']
    ids['assigned'] = tag_commands.create(db.database, current_context(), 'Initially Assigned')['id']
    tag_commands.tag_work(db.database, current_context(), ids['work_a'], ids['assigned'])
    return ids


class OfflineWorkTagTests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed)
        self.addCleanup(server.stop_later); server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers='allow')
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        o._wait_sw_active(page)
        o._open_work_from_home(page, WORK_A_TITLE)
        o._wait_entity_cached(page, 'work', server.ids['work_a'])
        self.manage(page)
        o._wait_entity_cached(page, 'work-tag-options', server.ids['work_a'])
        o._wait_list_cached(page, 'tags:index')
        return server, page, context

    # The durable queue is shared with Work open events now, so every
    # assertion here scopes itself to the Work-Tag family.
    TAG_OPS = "['ADD_WORK_TAG', 'REMOVE_WORK_TAG'].includes(r.operation)"
    TAG_LEDGER = "operation_type IN ('ADD_WORK_TAG', 'REMOVE_WORK_TAG')"

    def tag_operations(self, page):
        return page.evaluate(
            "() => prksSync.store.listOperations().then(rows => rows.filter(r => %s))" % self.TAG_OPS)

    def tag_ledger(self, server):
        """This family's server-ledger rows: op_id (text) and status."""
        return library_for(server).query(
            postgres='SELECT op_id::text AS op_id, status FROM prks.sync_operations WHERE %s'
                     ' ORDER BY applied_at, op_id' % self.TAG_LEDGER)

    def open_tags(self, page):
        button = page.locator('[data-prks-action="work-tag-picker"]')
        if button.get_attribute('aria-expanded') == 'false':
            button.click()

    def manage(self, page):
        self.open_tags(page)
        page.wait_for_function("() => { const i = document.getElementById('work-tag-search'); return i && !i.disabled; }")

    def offline(self, page, context):
        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")

    def add(self, page, name='Offline Existing'):
        page.locator('#work-tag-search').fill(name)
        page.locator('#work-tag-search-results .result-item').filter(has_text=name).last.click()
        try:
            page.locator('#work-tags-list .work-tag-chip', has_text=name).wait_for()
        except Exception:
            self.fail(str(page.evaluate("""async () => ({
                rows: await prksSync.store.listOperations(), work: prksGetFocusedTabContext().getEntity('work'),
                state: prksGetFocusedTabContext().getResource('workTagEditor'),
                text: document.getElementById('panel-content').innerText
            })""")))

    def remove(self, page, name='Initially Assigned'):
        chip = page.locator('#work-tags-list .work-tag-chip', has_text=name)
        chip.locator('.work-tag-remove').press('Enter')
        chip.wait_for(state='detached')
        page.wait_for_function(
            "() => document.activeElement.matches('.work-tag-remove, [data-prks-action=\"work-tag-picker\"], #work-tag-search')")

    def pending(self, page, count):
        wait_for_async(
            page,
            """n => prksSync.store.listOperations().then(rows =>
                rows
                    .filter(r => ['ADD_WORK_TAG', 'REMOVE_WORK_TAG'].includes(r.operation))
                    .filter(r => r.status !== 'acknowledged').length === n)""",
            arg=count,
            timeout=20000,
            message='Sync state did not settle')

    def clear_offline_cache(self, page):
        """Clear the disposable cache through the real Settings surface,
        leaving Diagnostics open where the durable changes are listed."""
        page.locator('button.settings-btn').click()
        page.locator('#prks-settings-tab-diagnostics').click()
        page.locator('#prks-offline-cache-clear-btn').click()
        page.locator('#prks-modal-confirm-ok').click()
        page.wait_for_function("() => document.getElementById('prks-offline-cache-status').textContent === 'Offline cache cleared.'")

    def reconnect(self, page, context):
        context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'")

    def test_undo_takes_a_removed_tag_back_on_the_open_file(self):
        _, page, context = self.start()
        for offline in (False, True):
            if offline:
                self.offline(page, context)
            self.remove(page)
            page.locator('[data-prks-role="change-message"]', has_text='Tag Initially Assigned removed from 1 file').wait_for()
            page.locator('[data-prks-role="change-undo"]').click()
            page.locator('#work-tags-list .work-tag-chip', has_text='Initially Assigned').wait_for()
            if not offline:
                self.pending(page, 0)
        self.reconnect(page, context)
        self.pending(page, 0)
        page.locator('#work-tags-list .work-tag-chip', has_text='Initially Assigned').wait_for()

    def test_offline_add_remove_reload_restart_reconnect(self):
        from backend.domain.identity.library_scope import library_query
        from backend.domain.organization import links
        server, page, context = self.start()
        self.offline(page, context)
        self.add(page); self.remove(page); self.pending(page, 2)
        page.reload()
        page.locator('#work-tags-list .work-tag-chip', has_text='Offline Existing').wait_for()
        page.locator('#work-tags-list .work-tag-chip', has_text='Initially Assigned').wait_for(state='detached')
        self.pending(page, 2)
        # Restart the same isolated library without reseeding or deleting storage.
        server._release_process()
        server._seed_fn = None; server.start()
        self.reconnect(page, context); self.pending(page, 0)
        db = library_for(server)
        self.assertEqual([t['id'] for t in db.run(library_query, lambda scope: links.tags_of(scope, links.WORK, server.ids['work_a']))], [server.ids['tag']], self.tag_ledger(server))
        # An ACK that cannot prove the cached Work drops it and re-reads it;
        # going offline before that read lands would test the race, not sync.
        wait_for_async(page,
            """([id, added, removed]) => window.createPrksOfflineStore().getEntity('work', id)
                .then(row => !!(row && row.value && Array.isArray(row.value.tags) &&
                    row.value.tags.some(t => t.id === added) &&
                    !row.value.tags.some(t => t.id === removed)))""",
            arg=[server.ids['work_a'], server.ids['tag'], server.ids['assigned']], timeout=8000, message="the synced Work was never cached")
        # A row a read transaction can see may still be lost to an immediate
        # teardown; same measured settle as test_offline._wait_entity_cached.
        # prks-allow-wait-for-timeout: IndexedDB teardown durability, no page signal
        page.wait_for_timeout(250)
        self.offline(page, context); page.reload()
        page.locator('#work-tags-list .work-tag-chip', has_text='Offline Existing').wait_for()
        page.locator('#work-tags-list .work-tag-chip', has_text='Initially Assigned').wait_for(state='detached')

    def test_post_reload_opposite_edit_cancels_pending(self):
        """Thin browser boundary for SPLIT coalescing: after reload, a freshly
        mounted work-tag-editor must reload options, overlay the pending row,
        and route the opposite click through coalesceWorkTag. Both UI
        directions matter after remount: chip remove vs search/picker re-add
        (bindPicker → dropdown → result-item → edit(..., true)). Deterministic
        repeated-intent / reopened-store branches stay in the Node local-store
        selftest."""
        server, page, context = self.start(); self.offline(page, context)
        self.add(page); self.pending(page, 1)
        page.reload(); self.manage(page)
        self.remove(page, 'Offline Existing'); self.pending(page, 0)
        self.remove(page); self.pending(page, 1)
        page.reload(); self.manage(page)
        self.add(page, 'Initially Assigned'); self.pending(page, 0)
        self.assertEqual(self.tag_operations(page), [])

    def test_revision_conflict_retains_intent_and_apply_creates_new_operation(self):
        from backend.domain.identity.library_scope import library_query
        from backend.domain.organization import links
        from backend.domain.organization import tag_commands
        server, page, context = self.start(); self.offline(page, context)
        self.add(page); self.pending(page, 1)
        db = library_for(server)
        w, t = server.ids['work_a'], server.ids['tag']
        db.run(tag_commands.tag_work, w, t); db.run(tag_commands.untag_work, w, t)
        original = self.tag_operations(page)[0]['op_id']
        self.reconnect(page, context)
        page.get_by_role('button', name='Apply my change', exact=True).wait_for()
        page.locator('#work-tags-list .work-tag-chip', has_text='Offline Existing').wait_for()
        self.assertNotIn(t, [r['id'] for r in db.run(library_query, lambda scope: links.tags_of(scope, links.WORK, w))])
        page.get_by_role('button', name='Apply my change', exact=True).click()
        self.pending(page, 0)
        # Retirement is its own store write after the acknowledgement.
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => !rows.some(r => %s))" % self.TAG_OPS,
            message='the completed operation is retired locally')
        self.assertIn(t, [r['id'] for r in db.run(library_query, lambda scope: links.tags_of(scope, links.WORK, w))])
        # The ledger proves a NEW operation carried the reapplied intent: the
        # original id kept its recorded conflict and was never reused.
        ledger = {r['op_id']: r['status'] for r in self.tag_ledger(server)}
        self.assertEqual(ledger.pop(original), 'REVISION_CONFLICT')
        self.assertEqual(list(ledger.values()), ['ACKNOWLEDGED'])

    def test_cache_clear_keeps_intent_and_syncs_without_base(self):
        from backend.domain.identity.library_scope import library_query
        from backend.domain.organization import links
        server, page, context = self.start(); self.offline(page, context)
        self.add(page); self.pending(page, 1)
        self.clear_offline_cache(page)
        self.pending(page, 1)
        page.reload()
        page.locator('[data-prks-role=offline-unavailable]').wait_for()
        self.pending(page, 1)
        self.reconnect(page, context); self.pending(page, 0)
        db = library_for(server)
        self.assertIn(server.ids['tag'], [t['id'] for t in db.run(library_query, lambda scope: links.tags_of(scope, links.WORK, server.ids['work_a']))])

    # ---- helpers for the degraded and conflicted paths ----

    def manage_degraded(self, page):
        """Open the tag field without requiring the picker to become usable."""
        self.open_tags(page)
        page.locator('#work-tag-search').wait_for()
        page.wait_for_function(
            "() => document.getElementById('work-tag-search').placeholder === 'Tags unavailable'")

    def record_requests(self, page):
        seen = []
        page.on('request', lambda request: seen.append((request.method, request.url)))
        return seen

    def db_for(self, server):
        return library_for(server)

    def sole_conflict(self, page):
        """The single durable operation, once it has reached a terminal
        semantic result. Waiting on `status` alone would also match the instant
        before the structured result is readable."""
        return page.evaluate("""async () => {
            const deadline = Date.now() + 20000;
            for (;;) {
                const rows = (await prksSync.store.listOperations())
                    .filter(r => ['ADD_WORK_TAG', 'REMOVE_WORK_TAG'].includes(r.operation));
                if (rows.length === 1 && rows[0].status === 'conflict' && rows[0].server_result) return rows[0];
                if (Date.now() > deadline) throw new Error('No conflict settled: ' + JSON.stringify(rows));
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }""")

    def conflict_text(self, page, expected):
        # The queue row settles before the editor renders the conflict notice.
        notice = page.locator('[data-work-tag-sync]', has_text=expected)
        notice.wait_for()
        return notice.inner_text()

    # ---- Phase G: what the editor may and may not offer offline ----

    def test_offline_add_requires_the_tag_catalog_and_invents_nothing(self):
        """Without a cached Tag catalog there is no honest way to offer an
        existing Tag. An enabled picker over an empty list would read as "this
        library has no Tags", which is a different and false statement."""
        server, page, context = self.start()
        o._clear_cached_list(page, 'tags:index')
        self.offline(page, context)
        page.reload()
        seen = self.record_requests(page)
        self.manage_degraded(page)
        picker = page.locator('#work-tag-search')
        self.assertTrue(picker.is_disabled())
        self.assertEqual(picker.get_attribute('placeholder'), 'Tags unavailable')
        # Focusing it offers nothing at all -- not an empty library.
        page.evaluate("() => document.getElementById('work-tag-search').dispatchEvent(new Event('focus'))")
        page.wait_for_timeout(200)
        self.assertEqual(page.locator('#work-tag-search-results .result-item').count(), 0)
        self.assertEqual([url for method, url in seen if method != 'GET'], [])
        self.assertEqual(self.tag_operations(page), [])

    def test_offline_remove_does_not_need_the_tag_catalog(self):
        """Removing an assigned Tag needs only what the Work and its
        tag-options already carry: the id, a display snapshot and a base
        revision. Requiring the whole catalog for that would be an artificial
        dependency."""
        from backend.domain.identity.library_scope import library_query
        from backend.domain.organization import links
        server, page, context = self.start()
        o._clear_cached_list(page, 'tags:index')
        self.offline(page, context)
        page.reload()
        self.manage_degraded(page)
        self.remove(page)
        self.pending(page, 1)
        self.reconnect(page, context)
        self.pending(page, 0)
        self.assertEqual(self.db_for(server).run(library_query, lambda scope: links.tags_of(scope, links.WORK, server.ids['work_a'])), [])

    def test_a_tag_created_offline_is_attachable_immediately(self):
        """The id is minted on this device, so it is a real Tag the moment it
        is written -- and the attachment that follows is ordered behind its
        creation by the generic dependency mechanism."""
        from backend.domain.identity.library_scope import library_query
        from backend.domain.organization import links
        from backend.domain.organization import tag_commands
        server, page, context = self.start()
        self.offline(page, context)
        seen = self.record_requests(page)
        page.locator('#work-tag-search').fill('Brand New Offline Tag')
        row = page.locator('#work-tag-search-results .result-item--create',
                           has_text='Create tag "Brand New Offline Tag"')
        row.wait_for()
        row.click()
        page.locator('#work-tags-list .work-tag-chip',
                     has_text='Brand New Offline Tag').wait_for(timeout=30000)
        self.assertEqual([url for method, url in seen if method != 'GET'], [],
                         'nothing is sent while there is no server')
        created = page.evaluate(
            "() => prksSync.store.listOperations().then(rows => rows.filter("
            "  r => r.operation === 'CREATE_TAG'))")
        self.assertEqual(len(created), 1, created)
        self.assertRegex(created[0]['entity_id'], r'^T-[0-9A-F]{32}$')
        attached = self.tag_operations(page)
        self.assertEqual(len(attached), 1, attached)
        self.assertEqual(attached[0]['depends_on'], [created[0]['op_id']])

        # Reconnecting creates it once, then attaches it.
        self.reconnect(page, context)
        page.evaluate("""async () => {
            const deadline = Date.now() + 30000;
            while (Date.now() < deadline) {
                const rows = await prksSync.store.listOperations();
                if (!rows.some(o => o.status !== 'conflict')) return;
                await new Promise(r => setTimeout(r, 100));
            }
        }""")
        db = self.db_for(server)
        rows = [t for t in db.run(tag_commands.all_tags) if t['name'] == 'Brand New Offline Tag']
        self.assertEqual(len(rows), 1, 'created once, not twice')
        self.assertEqual(rows[0]['id'], created[0]['entity_id'],
                         'the id the client minted is the id SQLite stores')
        self.assertIn(rows[0]['id'],
                      [t['id'] for t in db.run(library_query, lambda scope: links.tags_of(scope, links.WORK, server.ids['work_a']))])

    # ---- Phase H: one durable-first path, online and offline ----

    def test_online_manage_tags_uses_the_durable_queue(self):
        """Online and offline must travel the same road. If the editor called
        the canonical Work-Tag endpoints when connected, the offline path would
        be a separate, less-exercised implementation and the two would drift."""
        from backend.domain.identity.library_scope import library_query
        from backend.domain.organization import links
        server, page, context = self.start()
        seen = self.record_requests(page)
        self.add(page)
        self.pending(page, 0)
        self.remove(page)
        self.pending(page, 0)
        writes = [(method, url) for method, url in seen if method in ('POST', 'PUT', 'PATCH', 'DELETE')]
        self.assertTrue([1 for _, url in writes if url.endswith('/api/sync/operations')], writes)
        self.assertEqual([(m, u) for m, u in writes if '/tags' in u], [], writes)
        db = self.db_for(server)
        self.assertEqual([t['id'] for t in db.run(library_query, lambda scope: links.tags_of(scope, links.WORK, server.ids['work_a']))], [server.ids['tag']])
        self.assertEqual(
            sorted(r['status'] for r in self.tag_ledger(server)),
            ['ACKNOWLEDGED', 'ACKNOWLEDGED'])

    # ---- Phase E: the conflict branches the browser run had not covered ----

    def test_revision_conflict_use_server_state(self):
        from backend.domain.identity.library_scope import library_query
        from backend.domain.organization import links
        from backend.domain.organization import tag_commands
        server, page, context = self.start()
        self.offline(page, context)
        self.add(page)
        self.pending(page, 1)
        db = self.db_for(server)
        w, t = server.ids['work_a'], server.ids['tag']
        db.run(tag_commands.tag_work, w, t)
        db.run(tag_commands.untag_work, w, t)
        self.reconnect(page, context)
        page.get_by_role('button', name='Use server state', exact=True).click()
        self.pending(page, 0)
        page.locator('#work-tags-list .work-tag-chip', has_text='Offline Existing').wait_for(state='detached')
        self.assertEqual(self.tag_operations(page), [],
                         'resolving with server state creates no replacement operation')
        self.assertNotIn(t, [r['id'] for r in db.run(library_query, lambda scope: links.tags_of(scope, links.WORK, w))])
        # The conflict itself was ledgered; resolving it mutated nothing more.
        rows = self.tag_ledger(server)
        self.assertEqual([r['status'] for r in rows], ['REVISION_CONFLICT'])
        options = page.evaluate(
            """id => window.createPrksOfflineStore().getEntity('work-tag-options', id)
                .then(row => row.value)""", w)
        self.assertEqual(options['known_absent'][t], 2,
                         'the cached base advances to the server current_revision')

    def test_tag_merged_conflict_retains_intent_and_never_retargets(self):
        """A merge is a decision about Tag identity that the offline device did
        not participate in. Silently redirecting the pending intent to the
        merge target would apply a Tag the user never chose."""
        from backend.domain.identity.library_scope import library_query
        from backend.domain.organization import links
        from backend.domain.organization import tag_commands
        server, page, context = self.start()
        self.offline(page, context)
        self.add(page)
        self.pending(page, 1)
        db = self.db_for(server)
        w, source, target = server.ids['work_a'], server.ids['tag'], server.ids['assigned']
        db.run(tag_commands.merge, source, target)
        self.reconnect(page, context)
        operation = self.sole_conflict(page)
        self.assertEqual(operation['server_result']['code'], 'TAG_MERGED')
        self.assertEqual(operation['server_result']['target_tag_id'], target)
        self.assertIn('was merged into', self.conflict_text(page, 'was merged into'))
        # The local intent is still visible and the server was not touched.
        page.locator('#work-tags-list .work-tag-chip', has_text='Offline Existing').wait_for()
        self.assertEqual([t['id'] for t in db.run(library_query, lambda scope: links.tags_of(scope, links.WORK, w))], [target])

        page.get_by_role('button', name='Discard local change', exact=True).click()
        self.pending(page, 0)
        self.assertEqual(self.tag_operations(page), [])
        self.assertEqual([t['id'] for t in db.run(library_query, lambda scope: links.tags_of(scope, links.WORK, w))], [target],
                         'discarding a merge conflict retargets nothing')
        self.assertNotIn(source, [r['id'] for r in db.run(tag_commands.all_tags)])

    def test_tag_deleted_conflict_never_recreates_the_tag(self):
        from backend.domain.identity.library_scope import library_query
        from backend.domain.organization import links
        from backend.domain.organization import tag_commands
        server, page, context = self.start()
        self.offline(page, context)
        self.add(page)
        self.pending(page, 1)
        db = self.db_for(server)
        w, t = server.ids['work_a'], server.ids['tag']
        db.run(tag_commands.delete, t)
        self.reconnect(page, context)
        operation = self.sole_conflict(page)
        self.assertEqual(operation['server_result']['code'], 'TAG_DELETED')
        self.assertIn('was deleted on the server', self.conflict_text(page, 'was deleted on the server'))
        page.get_by_role('button', name='Discard local change', exact=True).click()
        self.pending(page, 0)
        self.assertEqual(self.tag_operations(page), [])
        self.assertNotIn(t, [r['id'] for r in db.run(tag_commands.all_tags)])
        self.assertEqual([r['id'] for r in db.run(library_query, lambda scope: links.tags_of(scope, links.WORK, w))], [server.ids['assigned']])

    # ---- Phase F: conflicts survive the loss of the Work they belong to ----

    def test_conflict_is_discardable_from_diagnostics_without_the_work(self):
        """The disposable cache can be cleared while a conflict is pending, so
        the Work editor that normally resolves it may simply not exist. The
        durable change must still be reachable and removable."""
        from backend.domain.identity.library_scope import library_query
        from backend.domain.organization import links
        from backend.domain.organization import tag_commands
        server, page, context = self.start()
        self.offline(page, context)
        self.add(page)
        self.pending(page, 1)
        db = self.db_for(server)
        w, t = server.ids['work_a'], server.ids['tag']
        db.run(tag_commands.tag_work, w, t)
        db.run(tag_commands.untag_work, w, t)
        self.clear_offline_cache(page)
        self.reconnect(page, context)
        self.assertEqual(self.sole_conflict(page)['server_result']['code'], 'REVISION_CONFLICT')

        # Settings is still open on Diagnostics; Refresh is the surface a user
        # reaches for. No navigation back to the Work is possible or needed.
        panel = page.locator('#prks-settings-panel-diagnostics')
        panel.locator('#prks-offline-cache-refresh-btn').click()
        discard = panel.get_by_role('button', name='Discard local change', exact=True)
        discard.wait_for()
        discard.click()
        wait_for_async(page,
            "() => prksSync.store.listOperations().then(rows => rows.every(r => !%s))" % self.TAG_OPS)
        self.assertNotIn(t, [r['id'] for r in db.run(library_query, lambda scope: links.tags_of(scope, links.WORK, w))])
        self.assertEqual([r['status'] for r in self.tag_ledger(server)], ['REVISION_CONFLICT'])

    # ---- the Tag vocabulary itself -------------------------------------------

    def test_a_tag_without_files_is_listed_as_unused_and_can_be_deleted(self):
        _server, page, _context = self.start()
        self.remove(page)
        self.pending(page, 0)
        page.evaluate("() => { void prksNavigate('#/tags'); }")
        unused = page.locator('.tags-group', has_text='Unused')
        unused.wait_for()
        for name in ('Initially Assigned', 'Offline Existing'):
            self.assertEqual(page.locator('.tags-group:has-text("Unused") ~ .tags-page__row', has_text=name).count(), 1)
        page.get_by_role('button', name=re.compile('^Edit .*Offline Existing$')).press('Enter')
        page.get_by_role('dialog', name='Edit tag').get_by_role('button', name='Delete tag').press('Enter')
        page.locator('#prks-modal-confirm-ok').click()
        page.locator('.tags-page__row', has_text='Offline Existing').wait_for(state='detached')
        self.assertEqual(page.locator('.tags-page__row', has_text='Initially Assigned').count(), 1)

        o._open_work_from_home(page, WORK_A_TITLE)
        self.manage(page)
        page.locator('#work-tag-search').fill('Offline Existing')
        page.locator('#work-tag-search-results .result-item--create').wait_for()
        self.assertEqual(page.locator('#work-tag-search-results .result-item:not(.result-item--create)').count(), 0)

    def edit_tag(self, page, name):
        page.evaluate("() => { void prksNavigate('#/tags'); }")
        page.get_by_role('button', name=re.compile('^Edit .*%s$' % name)).click()
        return page.get_by_role('dialog', name='Edit tag')

    def settled(self, page):
        wait_for_async(page, "() => prksSync.store.listOperations()"
                             ".then(rows => rows.every(r => r.status === 'acknowledged'))")

    def test_a_tag_gets_a_new_name_and_color_offline_and_the_server_follows(self):
        from backend.domain.organization import tag_commands
        server, page, context = self.start()
        dialog = self.edit_tag(page, 'Initially Assigned')
        self.offline(page, context)
        name = dialog.get_by_label('Tag name')
        name.fill('Assigned Later')
        name.press('Enter')
        page.locator('.tags-page__row', has_text='Assigned Later').wait_for()
        for color in ('Green', 'Blue', 'Orange'):
            dialog.get_by_role('radio', name=color).check()
        page.wait_for_function('''() => [...document.querySelectorAll('.tags-page__row')].some(row =>
            row.textContent.includes('Assigned Later') && row.style.getPropertyValue('--tag-accent') === '#c65d26')''')
        page.keyboard.press('Escape')

        o._open_work_from_home(page, WORK_A_TITLE)
        chip = page.locator('#panel-content .tag, #panel-content .work-tag-chip', has_text='Assigned Later').first
        chip.wait_for()
        self.reconnect(page, context)
        self.settled(page)
        stored = next(tag for tag in library_for(server).run(tag_commands.all_tags)
                      if tag['id'] == server.ids['assigned'])
        self.assertEqual((stored['name'], stored['color'], stored['aliases']),
                         ('Assigned Later', '#c65d26', ['Initially Assigned']))
        self.edit_tag(page, 'Assigned Later').get_by_text('Initially Assigned', exact=True).wait_for()

    def test_a_tag_is_edited_offline_when_only_the_tags_page_was_open(self):
        server = AppServer(seed_fn=seed)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers='allow')
        self.addCleanup(context.close)
        page.evaluate("() => { void prksNavigate('#/tags'); }")
        page.locator('.tags-page__row').first.wait_for()
        self.offline(page, context)
        page.get_by_role('button', name=re.compile('^Edit .*Offline Existing$')).click()
        page.get_by_role('dialog', name='Edit tag').get_by_role('radio', name='Blue').check()
        wait_for_async(page, "() => prksSync.store.listOperations()"
                             ".then(rows => rows.some(r => r.operation === 'SET_TAG_FIELD'))")
        self.reconnect(page, context)
        self.settled(page)
        self.assertEqual(collector.pageerrors, [])

    def test_an_open_file_shows_the_new_name_and_color_at_once(self):
        _server, page, _context = self.start()
        page.evaluate("() => prksNavigate('#/tags', {target: 'tile'})")
        page.get_by_role('button', name=re.compile('^Edit .*Initially Assigned$')).click()
        dialog = page.get_by_role('dialog', name='Edit tag')
        dialog.get_by_role('radio', name='Purple').check()
        dialog.get_by_label('Tag name').fill('Renamed Here')
        dialog.get_by_role('button', name='Rename').click()
        page.locator('.tags-page__row', has_text='Renamed Here').wait_for()
        self.settled(page)
        page.keyboard.press('Escape')
        page.get_by_role('tab', name=WORK_A_TITLE).click()
        page.locator('#panel-content', has_text='Renamed Here').wait_for()

    def test_a_name_in_use_leads_to_the_merge(self):
        server, page, _context = self.start()
        dialog = self.edit_tag(page, 'Offline Existing')
        dialog.get_by_label('Tag name').fill('initially assigned')
        dialog.get_by_role('button', name='Rename').click()
        dialog.get_by_text('The tag “Initially Assigned” already has this name.').wait_for()
        dialog.get_by_role('button', name='Merge into “Initially Assigned”').click()
        page.locator('#tags-page-merge-confirm-btn').click()
        page.locator('[data-tag-nav="Offline Existing"]').wait_for(state='detached')
        self.settled(page)
        self.assertEqual(library_for(server).query(
            postgres="SELECT status FROM prks.sync_operations WHERE operation_type LIKE '%%_TAG' OR"
                     " operation_type = 'SET_TAG_FIELD'"), [{'status': 'ACKNOWLEDGED'}])

    def test_a_new_tag_from_the_tags_page_is_ready_for_a_file(self):
        _server, page, context = self.start()
        page.evaluate("() => { void prksNavigate('#/tags'); }")
        page.locator('.tags-page__row').first.wait_for()
        self.offline(page, context)
        page.locator('#tags-page-new').click()
        field = page.get_by_role('textbox', name='New tag name')
        for name in ('Fresh One', 'Fresh Two'):
            field.fill(name)
            field.press('Enter')
            page.locator('.tags-page__row', has_text=name).wait_for()
        field.press('Escape')
        field.wait_for(state='detached')
        self.assertTrue(page.locator('#tags-page-new').evaluate('el => el === document.activeElement'))
        self.reconnect(page, context)
        self.settled(page)
        o._open_work_from_home(page, WORK_A_TITLE)
        self.manage(page)
        self.add(page, 'Fresh Two')

    def test_deleting_a_tag_offline_hides_it_and_reaches_the_server(self):
        """A tombstone, not a destruction: nothing acknowledged is discarded,
        so a server that refuses restores the Tag by doing nothing."""
        from backend.domain.organization import tag_commands
        server, page, context = self.start()
        self.offline(page, context)
        page.evaluate("id => prksDeleteTagDurably(id)", server.ids['tag'])
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.some("
            "  o => o.operation === 'DELETE_TAG'))",
            timeout=30000, message='the deletion was never recorded durably')

        # Gone from the picker: offering a Tag that is about to stop existing
        # would only produce an operation the server refuses. The name is free
        # again, so what the picker offers is to CREATE one -- which is the
        # honest reading of a vocabulary this device has just removed it from.
        page.locator('#work-tag-search').fill('Offline Existing')
        page.locator('#work-tag-search-results .result-item--create').wait_for(timeout=15000)
        offered = page.evaluate(
            "() => Array.from(document.querySelectorAll("
            "  '#work-tag-search-results .result-item:not(.result-item--create)'))"
            "  .map(el => el.textContent)")
        self.assertEqual([t for t in offered if 'Offline Existing' in t], [], offered)

        self.reconnect(page, context)
        page.evaluate("""async () => {
            const deadline = Date.now() + 30000;
            while (Date.now() < deadline) {
                const rows = await prksSync.store.listOperations();
                if (!rows.some(o => o.status !== 'conflict')) return;
                await new Promise(r => setTimeout(r, 100));
            }
        }""")
        db = self.db_for(server)
        self.assertEqual(
            [t for t in db.run(tag_commands.all_tags) if t['id'] == server.ids['tag']], [])

    def test_deleting_a_tag_cancels_the_attachment_it_would_undo(self):
        server, page, context = self.start()
        self.offline(page, context)
        self.add(page)
        self.pending(page, 1)
        page.evaluate("id => prksDeleteTagDurably(id)", server.ids['tag'])
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 1)",
            timeout=30000,
            message='attaching a Tag immediately before deleting it is work the delete undoes')
        rows = page.evaluate("() => prksSync.store.listOperations()")
        self.assertEqual(rows[0]['operation'], 'DELETE_TAG')


def seed_with_folder(root):
    from backend.domain.organization import folder_commands
    ids = seed(root)
    db = open_library(StorageConfig.for_testing(root))
    ids['folder'] = folder_commands.create(db.database, current_context(), 'Reading room', '', None)
    return ids


class DetailsLoadingTests(unittest.TestCase):
    """Details says that it loads, and "offline" only when PRKS cannot be reached (#2383)."""

    READS = re.compile(r'/api/(works|folders)/[^/]+/(tag-options|people-state|metadata-state)$')
    # Every text the panel shows from now on, and every height of its card.
    WATCH = """(selector) => {
        window.__watch?.disconnect();
        window.__seen = { texts: [], heights: [] };
        const look = () => {
            const panel = document.getElementById('panel-content');
            const field = panel && panel.querySelector(selector);
            const card = field && field.closest('.doc-meta-card');
            if (!card) return;
            window.__seen.texts.push(panel.innerText, ...[...panel.querySelectorAll('[placeholder], [title]')]
                .map(el => (el.placeholder || '') + ' ' + el.title));
            const height = Math.round(card.getBoundingClientRect().height);
            if (window.__seen.heights.at(-1) !== height) window.__seen.heights.push(height);
        };
        window.__watch = new MutationObserver(look);
        window.__watch.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
    }"""

    def start(self):
        server = AppServer(seed_fn=seed_with_folder)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers='block')
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return server, page

    def places(self, server):
        work = f"#/works/{server.ids['work_a']}"
        return (
            (f"#/folders/{server.ids['folder']}", None, '#folder-tag-search', 'Loading tag choices…', 'Tag choices could not be loaded'),
            (work, 'tag-picker', '#work-tag-search', 'Loading tag choices…', 'Tag choices could not be loaded'),
            (work, 'people', '.work-link-person-btn', 'Loading link status…', 'The link status could not be loaded'),
            (work, 'metadata', '#meta-title', 'Loading details…', 'Bibliographic details could not be loaded'),
        )

    def open(self, page, address, mode):
        page.evaluate("() => { void prksNavigate('#/people'); }")
        page.get_by_role('heading', name='People', exact=True).first.wait_for()
        page.evaluate("(hash) => { void prksNavigate(hash); }", address)
        if mode:
            page.locator('#panel-content button', has_text='Edit metadata').wait_for()
        if mode == 'metadata':
            page.locator('#panel-content').get_by_role('button', name='Edit metadata', exact=True).click()
        if mode == 'tag-picker':
            page.locator('#panel-content [data-prks-action="work-tag-picker"]').click()
            # The user opened the field; what counts is that the card keeps still after that.
            page.evaluate("() => { window.__seen?.heights.splice(0); }")

    def test_a_slow_answer_shows_loading_and_never_offline(self):
        server, page = self.start()
        for address, mode, field, loading, _failed in self.places(server):
            with self.subTest(field=field):
                held = []
                page.route(self.READS, held.append)
                page.evaluate(self.WATCH, field)
                self.open(page, address, mode)
                panel = page.locator('#panel-content')
                panel.get_by_text(loading).first.wait_for()
                page.unroute(self.READS)
                for route in held:
                    route.continue_()
                page.wait_for_function("(field) => !document.querySelector('#panel-content ' + field).disabled", arg=field)
                panel.get_by_text('All changes synced').first.wait_for()
                seen = page.evaluate("() => window.__seen")
                self.assertEqual([text for text in seen['texts'] if 'offline' in text.replace('Offline Existing', '').lower()], [])
                self.assertLessEqual(len(seen['heights']), 2, seen['heights'])

    def test_a_failed_answer_is_not_called_offline(self):
        server, page = self.start()
        page.route(self.READS, lambda route: route.fulfill(status=500, content_type='application/json', body='{}'))
        for address, mode, field, _loading, failed in self.places(server):
            with self.subTest(field=field):
                self.open(page, address, mode)
                panel = page.locator('#panel-content')
                panel.get_by_text(failed).first.wait_for()
                self.assertNotIn('offline', panel.inner_text().lower())
                self.assertTrue(page.locator(f'#panel-content {field}').is_disabled())
