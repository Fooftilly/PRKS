"""Person Groups, created and changed with no server.

Every durable-queue gate here allows a generous timeout. A save offline first
reads the base it measures the edit against, and offline that read has to let a
doomed request fail before the cache answers -- twice, with the request layer's
own retries -- so the wall-clock cost is seconds rather than milliseconds, and
more again under a four-worker gate.

The milestone's vertical slice: creating a group, renaming it, moving it,
deleting it and changing who is in it are the same feature with or without a
connection, every one of them composes into the surfaces that show a group, and
a group created on this device is usable by the operations that follow it.
"""
import json
import os
import unittest

from tests.e2e import test_offline as o
from tests.e2e.fixtures import (PERSON_B_LAST, PERSON_DISPLAY, PERSON_GROUP_NAME,
                                seed_people_library)
from tests.e2e.harness import AppServer, PageCollector, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get('PRKS_E2E') == '1' else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close(); _PW.stop()


class DurablePersonGroupTests(unittest.TestCase):

    # ---- harness ------------------------------------------------------------

    def start(self):
        server = AppServer(seed_fn=seed_people_library)
        self.addCleanup(server.stop_later); server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin,
                                                 service_workers='allow')
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        o._wait_sw_active(page)
        o._open_people_index(page)
        o._wait_list_cached(page, 'people:index')
        self.index(page)
        o._wait_list_cached(page, 'person-groups:index')
        return server, page, context

    def index(self, page):
        page.evaluate("() => prksNavigate('#/people/groups')")

    def detail(self, page, gid):
        page.evaluate("id => prksNavigate('#/people/groups/' + id)", gid)

    def prepare_group(self, page, group_id):
        """Open the group once while connected, so its revisions are cached.

        Unknown durable state is not empty: without this projection the client
        would have to guess revision 0 and could overwrite another device.
        """
        self.detail(page, group_id)
        o._wait_entity_cached(page, 'person-group', group_id)
        # The revisions, then the record read after them: an offline base pairs
        # only values read at or after their revisions.
        self.assertTrue(page.evaluate("id => prksAcknowledgedPersonGroupBase(id, []).then(b => !!b)",
                                      group_id))
        o._wait_entity_cached(page, 'person-group-state', group_id)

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
                if (!rows.some(o => o.status !== 'conflict')) return;
                await new Promise(r => setTimeout(r, 120));
            }
        }""")

    def operations(self, page):
        return [tuple(row) for row in page.evaluate(
            "() => prksSync.store.listOperations().then(rows => rows.map("
            "  o => [o.operation, o.entity_id, o.status,"
            "        JSON.stringify(o.payload), JSON.stringify(o.depends_on || [])]))")]

    def wait_for_chips(self, page, names):
        page.wait_for_function(
            """names => {
                const ctx = prksGetFocusedTabContext();
                const chips = ctx && ctx.root
                    ? ctx.root.querySelectorAll('[data-prks-role="person-group-link"]') : [];
                return JSON.stringify(Array.from(chips, c => c.textContent.trim())) === JSON.stringify(names);
            }""",
            arg=names, timeout=60000)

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

    def groups_in_db(self, server):
        from backend.domain.people import group_commands
        return {row['name']: row for row in self.db_for(server).run(group_commands.catalog)}

    def create_group(self, page, name, description=''):
        """Through the real New Group modal."""
        page.evaluate("() => openModal('group-modal')")
        page.wait_for_selector('#group-modal:not(.hidden)')
        page.locator('#group-name').fill(name)
        if description:
            page.locator('#group-description').fill(description)
        page.locator('#save-group-btn').click()
        wait_for_async(
            page,
            "n => prksSync.store.listOperations().then(rows => rows.some("
            "  o => o.operation === 'CREATE_PERSON_GROUP' && o.payload.name === n))",
            arg=name, timeout=60000,
            message='the group was never recorded durably')
        return page.evaluate(
            "n => prksSync.store.listOperations().then(rows => (rows.find("
            "  o => o.operation === 'CREATE_PERSON_GROUP' && o.payload.name === n)"
            "  || {}).entity_id)", name)

    def wait_content_lacks(self, page, text):
        page.wait_for_function(
            """needle => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const root = ctx && ctx.root;
                return !!root && root.innerText.indexOf(needle) === -1;
            }""",
            arg=text, timeout=60000)

    def open_member_manager(self, page):
        page.wait_for_selector('.document-view--group-detail', timeout=15000)
        page.evaluate("() => prksTogglePersonGroupMembersEdit()")
        # The picker MOUNTS asynchronously: the button exists before its
        # handler is bound, and clicking in that window does nothing at all.
        page.wait_for_function(
            "() => !!document.querySelector('[data-group-add-member-btn]')?.onclick",
            timeout=15000)

    def add_member(self, page, person_id):
        page.evaluate("id => { document.querySelector('[data-group-add-member-id]').value = id; }",
                      person_id)
        page.locator('[data-group-add-member-btn]').click()

    def save_editor(self, page):
        """Click Save and wait for the editor to CLOSE.

        A successful save closes it and re-renders the page. Reopening before
        that has happened matches the OLD panel, which is then replaced
        underneath the freshly bound handler -- and the next click does nothing
        at all.
        """
        page.locator('#gd-save-btn').click()
        page.locator('.group-sidebar-pane--edit').wait_for(state='detached', timeout=60000)

    def open_editor(self, page):
        # The route has to have finished rendering: `openPersonGroupEdit` reads
        # the group off the tab context, and a click during the navigation
        # would find nothing there.
        page.wait_for_selector('.document-view--group-detail', timeout=15000)
        o._open_details_drawer_if_tiled(page)
        page.evaluate("() => { try { openPersonGroupEdit(); } catch (_e) {} }")
        # The panel MOUNTS asynchronously: the button exists before its handler
        # is bound, and clicking in that window does nothing at all.
        page.wait_for_function("() => !!document.querySelector('#gd-save-btn')?.onclick",
                               timeout=15000)

    # ---- creation -----------------------------------------------------------

    def test_controls_after_the_pinned_editor_bar_take_the_first_click(self):
        server, page, _context = self.start()
        page.set_viewport_size({'width': 390, 'height': 690})
        self.detail(page, server.ids['person_group'])
        self.open_editor(page)
        page.locator('#gd-delete-btn').scroll_into_view_if_needed()
        page.locator('#gd-delete-btn').click()
        page.locator('#prks-modal-confirm').wait_for(state='visible', timeout=5000)


    def test_person_editor_fields_stay_clear_of_its_pinned_save_bar(self):
        server, page, _context = self.start()
        o._open_person(page, server.ids['person'])
        o._wait_content_contains(page, PERSON_DISPLAY)
        page.locator('#panel-content button', has_text='Edit profile').click()
        first = page.locator('#pd-first-name')
        first.wait_for(state='visible')
        page.set_viewport_size({'width': 390, 'height': 535})
        first.focus()
        overlaps = []
        sampled = set()
        for _ in range(14):
            page.keyboard.press('Tab')
            overlap = page.evaluate(
                """() => {
                  const field = document.activeElement;
                  const bar = document.querySelector('.person-panel-edit [data-prks-sticky-actions]');
                  if (!field || !bar || bar.contains(field) || !field.matches('input, textarea')) return null;
                  const f = field.getBoundingClientRect();
                  const b = bar.getBoundingClientRect();
                  return { field: field.id, bottom: f.bottom, barTop: b.top, barBottom: b.bottom, view: innerHeight };
                }"""
            )
            if overlap:
                sampled.add(overlap['field'])
            if overlap and (overlap['bottom'] > overlap['barTop'] or overlap['barBottom'] > overlap['view']):
                overlaps.append(overlap)
        self.assertGreaterEqual(len(sampled), 5, sampled)
        self.assertEqual(overlaps, [])

    def test_a_group_remove_button_just_above_the_save_bar_takes_one_click(self):
        server, page, _context = self.start()
        o._open_person(page, server.ids['person'])
        o._wait_content_contains(page, PERSON_DISPLAY)
        page.locator('#panel-content button', has_text='Edit profile').click()
        remove = page.locator('.person-panel-edit .pd-group-chip-remove')
        remove.wait_for(state='visible')
        page.set_viewport_size({'width': 390, 'height': 535})
        # Chips render again after the resize, so place the live button until it stays put:
        # its centre a few pixels above the bar, at the first offset where a press reaches it.
        centre = page.wait_for_function(
            """() => {
              const button = document.querySelector('.person-panel-edit .pd-group-chip-remove');
              const bar = document.querySelector('.person-panel-edit [data-prks-sticky-actions]');
              if (!button || !bar || !button.getBoundingClientRect().width) return false;
              let scroller = bar.parentElement;
              while (scroller && !(/(auto|scroll)/.test(getComputedStyle(scroller).overflowY) && scroller.scrollHeight > scroller.clientHeight)) scroller = scroller.parentElement;
              scroller = scroller || document.scrollingElement;
              window.__above = window.__above || 2;
              const r = button.getBoundingClientRect();
              const barTop = bar.getBoundingClientRect().top;
              const off = (r.top + r.height / 2) - (barTop - window.__above);
              if (Math.abs(off) >= 1) { scroller.scrollTop += off; return false; }
              const x = r.left + r.width / 2, y = r.top + r.height / 2;
              if (!button.contains(document.elementFromPoint(x, y))) { window.__above += 1; return window.__above > r.height / 2 ? { x, y, barTop, missed: true } : false; }
              return { x, y, barTop, bottom: r.bottom };
            }"""
        ).json_value()
        self.assertNotIn('missed', centre)
        self.assertLess(centre['y'], centre['barTop'])
        self.assertGreater(centre['bottom'], centre['barTop'])
        page.mouse.click(centre['x'], centre['y'])
        remove.wait_for(state='detached')

    def test_a_group_created_offline_is_real_immediately_and_survives_reload(self):
        server, page, context = self.start()
        self.offline(page, context)

        group = self.create_group(page, 'Offline Circle', 'Made with no server')
        self.assertRegex(group, r'^PG-[0-9A-F]{32}$',
                         'a permanent id minted here, never remapped later')
        o._wait_content_contains(page, 'Offline Circle', timeout=60000)

        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('#sidebar')
        self.offline(page, context)
        self.index(page)
        o._wait_content_contains(page, 'Offline Circle', timeout=60000)
        self.detail(page, group)
        o._wait_content_contains(page, 'Made with no server', timeout=60000)

    def test_reconnecting_creates_the_group_once_with_no_rollback(self):
        from backend.domain.people import group_commands
        server, page, context = self.start()
        self.offline(page, context)
        group = self.create_group(page, 'Offline Circle')

        self.reconnect(page, context)
        self.settled(page)
        rows = self.groups_in_db(server)
        self.assertIn('Offline Circle', rows)
        self.assertEqual(rows['Offline Circle']['id'], group,
                         'the id the client minted is the id SQLite stores')
        self.index(page)
        o._wait_content_contains(page, 'Offline Circle', timeout=60000)
        self.assertEqual(
            len([g for g in self.db_for(server).run(group_commands.catalog)
                 if g['name'] == 'Offline Circle']), 1, 'created once, not twice')

    def test_a_name_the_server_already_has_comes_back_as_a_named_refusal(self):
        """Uniqueness is CANONICAL: only the server sees every group, so two
        devices that both created the same name cannot have resolved it between
        themselves."""
        server, page, context = self.start()
        self.offline(page, context)
        self.create_group(page, PERSON_GROUP_NAME)

        self.reconnect(page, context)
        self.settled(page)
        rows = [op for op in self.operations(page)
                if op[0] == 'CREATE_PERSON_GROUP']
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][2], 'conflict',
                         'the user chose a name and a description; that decision is theirs')
        state = page.evaluate(
            "() => prksSync.store.listOperations().then(rows => (rows.find("
            "  o => o.operation === 'CREATE_PERSON_GROUP') || {}).server_result)")
        self.assertEqual(state['code'], 'NAME_TAKEN')

    # ---- fields -------------------------------------------------------------

    def test_renaming_a_group_offline_reaches_every_surface_that_names_it(self):
        server, page, context = self.start()
        group = server.ids['person_group']
        self.prepare_group(page, group)
        o._open_person(page, server.ids['person'])
        o._wait_content_contains(page, PERSON_DISPLAY)
        self.offline(page, context)

        self.detail(page, group)
        self.open_editor(page)
        page.locator('#gd-name').fill('Renamed Offline')
        self.save_editor(page)
        self.wait_for_family(page, 'SET_PERSON_GROUP_FIELD')
        o._wait_content_contains(page, 'Renamed Offline', timeout=60000)

        # The catalogue, and the chip on the Person who is in it.
        self.index(page)
        o._wait_content_contains(page, 'Renamed Offline', timeout=60000)
        o._open_person(page, server.ids['person'])
        o._wait_content_contains(page, 'Renamed Offline', timeout=60000)

        self.reconnect(page, context)
        self.settled(page)
        self.assertIn('Renamed Offline', self.groups_in_db(server))

    def test_a_rename_to_a_taken_name_says_so_and_the_next_rename_lands(self):
        server, page, context = self.start()
        group = server.ids['person_group']
        # Offline, so the creation row is still queued when create_group looks for it.
        self.offline(page, context)
        self.create_group(page, 'Taken Group')
        self.reconnect(page, context)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message='the other group was never created')
        self.prepare_group(page, group)
        self.open_editor(page)
        page.locator('#gd-name').fill('Taken Group')
        self.save_editor(page)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.some("
            "  o => o.status === 'conflict' && o.server_result.code === 'NAME_TAKEN'))",
            timeout=30000, message='the taken name was never refused')

        notice = page.locator('[data-prks-role="refused-change"]')
        notice.wait_for()
        self.assertIn('Taken Group', notice.inner_text())
        o._wait_content_contains(page, PERSON_GROUP_NAME, timeout=30000)
        self.open_editor(page)
        self.assertEqual(page.locator('#gd-name').input_value(), PERSON_GROUP_NAME,
                         'the editor opens on the name the server kept')
        page.locator('#gd-name').fill('Renamed After Refusal')
        self.save_editor(page)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message='the next rename never landed')
        self.assertIn('Renamed After Refusal', self.groups_in_db(server))
        notice.wait_for(state='detached')

    def test_a_refused_rename_leaves_another_groups_page_on_the_kept_name(self):
        server, page, context = self.start()
        group = server.ids['person_group']
        self.offline(page, context)
        self.create_group(page, 'Taken Group')
        child = self.create_group(page, 'Child Group')
        self.reconnect(page, context)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message='the other groups were never created')
        # The offline move names its parent from the cached catalogue, which
        # the creations' acknowledgements swept.
        self.index(page)
        o._wait_list_cached(page, 'person-groups:index')
        self.prepare_group(page, group)
        self.prepare_group(page, child)
        self.offline(page, context)

        self.detail(page, group)
        self.open_editor(page)
        page.locator('#gd-name').fill('Taken Group')
        self.save_editor(page)
        self.wait_for_family(page, 'SET_PERSON_GROUP_FIELD')
        self.detail(page, child)
        self.open_editor(page)
        page.evaluate("""id => {
            document.querySelector('[data-gd-parent-id]').value = id;
            document.querySelector('[data-gd-parent-search]').value = 'Taken Group';
        }""", group)
        self.save_editor(page)
        wait_for_async(
            page,
            "id => prksSync.store.listOperations().then(rows => rows.some("
            "  o => o.entity_id === id && o.payload.field === 'parent_id'))",
            arg=child, timeout=30000, message='the move was never enqueued')
        parent = """([id, name]) => {
            const link = window.prksGetFocusedTabContext().root
                .querySelector('a[href="#/people/groups/' + id + '"]:not(.prks-nav-back)');
            return !!link && link.textContent.indexOf(name) !== -1;
        }"""
        page.wait_for_function(parent, arg=[group, 'Taken Group'], timeout=30000)

        # Hold the push until the reconnect refresh has painted, so only the
        # refusal itself can bring back the kept name.
        page.evaluate("""() => {
            const request = window.prksRequest;
            const render = window.prksRenderTabRoute;
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            window.__prksHeld = 0;
            window.__prksRendered = 0;
            window.__prksRelease = release;
            window.prksRequest = function (path) {
                if (String(path).indexOf('/api/sync/operations') === -1) return request.apply(this, arguments);
                window.__prksHeld += 1;
                const args = arguments;
                return gate.then(() => request.apply(this, args));
            };
            window.prksRenderTabRoute = function () {
                const task = render.apply(this, arguments);
                Promise.resolve(task).finally(() => { window.__prksRendered += 1; });
                return task;
            };
        }""")
        self.reconnect(page, context)
        page.wait_for_function('() => window.__prksHeld > 0 && window.__prksRendered > 0',
                               timeout=30000)
        page.wait_for_function(parent, arg=[group, 'Taken Group'], timeout=30000)
        page.evaluate('() => window.__prksRelease()')
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.some("
            "  o => o.status === 'conflict' && o.server_result.code === 'NAME_TAKEN'))",
            timeout=30000, message='the taken name was never refused')
        page.wait_for_function(parent, arg=[group, PERSON_GROUP_NAME], timeout=30000)

    def test_a_refusal_during_the_group_projection_reaches_its_title(self):
        server, page, context = self.start()
        group = server.ids['person_group']
        member = server.ids['person_b']
        self.offline(page, context)
        self.create_group(page, 'Taken Group')
        self.reconnect(page, context)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message='the other group was never created')
        self.prepare_group(page, group)
        o._open_person(page, member)
        o._wait_entity_cached(page, 'person', member)

        page.evaluate("""() => {
            const request = window.prksRequest;
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            window.__prksReleasePush = release;
            window.prksRequest = function (path) {
                if (String(path).indexOf('/api/sync/operations') === -1) return request.apply(this, arguments);
                const args = arguments;
                return gate.then(() => request.apply(this, args));
            };
        }""")
        self.detail(page, group)
        self.open_editor(page)
        page.locator('#gd-name').fill('Taken Group')
        self.save_editor(page)
        self.wait_for_family(page, 'SET_PERSON_GROUP_FIELD')
        self.open_member_manager(page)
        self.add_member(page, member)
        self.wait_for_family(page, 'ADD_PERSON_GROUP_MEMBER')
        self.index(page)
        o._wait_content_contains(page, 'Taken Group')

        # The Group route reads its operations, then waits on the People rows
        # that name its pending member while the refusal lands.
        page.evaluate("""() => {
            const read = window.prksCachedPeopleRows;
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            window.__prksHeldReads = 0;
            window.__prksReleaseRead = release;
            window.prksCachedPeopleRows = function () {
                const args = arguments;
                window.__prksHeldReads += 1;
                return gate.then(() => read.apply(this, args));
            };
        }""")
        page.evaluate("id => { void prksNavigate('#/people/groups/' + id); }", group)
        page.wait_for_function('() => window.__prksHeldReads > 0', timeout=30000)
        page.evaluate('() => window.__prksReleasePush()')
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.some("
            "  o => o.status === 'conflict' && o.server_result.code === 'NAME_TAKEN'))",
            timeout=30000, message='the taken name was never refused')
        page.evaluate('() => window.__prksReleaseRead()')
        page.wait_for_function(
            """name => {
                const title = prksGetFocusedTabContext().root.querySelector('.prks-page-title');
                return !!title && title.textContent.trim() === name;
            }""",
            arg=PERSON_GROUP_NAME, timeout=30000)

    def test_a_refused_rename_leaves_an_open_person_on_the_kept_chip(self):
        server, page, context = self.start()
        group = server.ids['person_group']
        person = server.ids['person']
        self.offline(page, context)
        self.create_group(page, 'Taken Group')
        self.reconnect(page, context)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message='the other group was never created')
        self.prepare_group(page, group)
        o._open_person(page, person)
        o._wait_content_contains(page, PERSON_DISPLAY)
        self.offline(page, context)

        self.detail(page, group)
        self.open_editor(page)
        page.locator('#gd-name').fill('Taken Group')
        self.save_editor(page)
        self.wait_for_family(page, 'SET_PERSON_GROUP_FIELD')
        o._open_person(page, person)
        self.wait_for_chips(page, ['Taken Group'])

        # Hold the push until the reconnect refresh has painted, so only the
        # refusal itself can bring back the kept name.
        page.evaluate("""() => {
            const request = window.prksRequest;
            const render = window.prksRenderTabRoute;
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            window.__prksHeld = 0;
            window.__prksRendered = 0;
            window.__prksRelease = release;
            window.prksRequest = function (path) {
                if (String(path).indexOf('/api/sync/operations') === -1) return request.apply(this, arguments);
                window.__prksHeld += 1;
                const args = arguments;
                return gate.then(() => request.apply(this, args));
            };
            window.prksRenderTabRoute = function () {
                const task = render.apply(this, arguments);
                Promise.resolve(task).finally(() => { window.__prksRendered += 1; });
                return task;
            };
        }""")
        self.reconnect(page, context)
        page.wait_for_function('() => window.__prksHeld > 0 && window.__prksRendered > 0',
                               timeout=30000)
        self.wait_for_chips(page, ['Taken Group'])
        page.evaluate('() => window.__prksRelease()')
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.some("
            "  o => o.status === 'conflict' && o.server_result.code === 'NAME_TAKEN'))",
            timeout=30000, message='the taken name was never refused')
        self.wait_for_chips(page, [PERSON_GROUP_NAME])
        self.assertIn(person, page.evaluate('() => decodeURIComponent(location.hash)'),
                      'the kept chip arrives without navigating again')

    def test_a_refusal_during_the_person_projection_reaches_its_chip(self):
        server, page, context = self.start()
        group = server.ids['person_group']
        person = server.ids['person']
        self.offline(page, context)
        self.create_group(page, 'Taken Group')
        self.reconnect(page, context)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message='the other group was never created')
        self.prepare_group(page, group)
        o._open_person(page, person)
        o._wait_content_contains(page, PERSON_DISPLAY)

        page.evaluate("""() => {
            const request = window.prksRequest;
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            window.__prksReleasePush = release;
            window.prksRequest = function (path) {
                if (String(path).indexOf('/api/sync/operations') === -1) return request.apply(this, arguments);
                const args = arguments;
                return gate.then(() => request.apply(this, args));
            };
        }""")
        self.detail(page, group)
        self.open_editor(page)
        page.locator('#gd-name').fill('Taken Group')
        self.save_editor(page)
        self.wait_for_family(page, 'SET_PERSON_GROUP_FIELD')

        # The Person route reads its operations, then waits on the Group
        # catalogue while the refusal lands.
        page.evaluate("""() => {
            const read = window.prksEffectivePersonGroupCatalogue;
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            window.__prksHeldReads = 0;
            window.__prksReleaseRead = release;
            window.prksEffectivePersonGroupCatalogue = function () {
                const args = arguments;
                window.__prksHeldReads += 1;
                return gate.then(() => read.apply(this, args));
            };
        }""")
        o._open_person(page, person)
        page.wait_for_function('() => window.__prksHeldReads > 0', timeout=30000)
        page.evaluate('() => window.__prksReleasePush()')
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.some("
            "  o => o.status === 'conflict' && o.server_result.code === 'NAME_TAKEN'))",
            timeout=30000, message='the taken name was never refused')
        page.evaluate('() => window.__prksReleaseRead()')
        self.wait_for_chips(page, [PERSON_GROUP_NAME])

    def test_a_refusal_leaves_an_open_person_editor_and_its_leave_guard(self):
        server, page, context = self.start()
        group = server.ids['person_group']
        person = server.ids['person']
        self.offline(page, context)
        self.create_group(page, 'Taken Group')
        self.reconnect(page, context)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message='the other group was never created')
        self.prepare_group(page, group)
        o._open_person(page, person)
        o._wait_content_contains(page, PERSON_DISPLAY)

        # The rename waits in the queue while the Person editor opens.
        page.evaluate("""() => {
            const request = window.prksRequest;
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            window.__prksReleasePush = release;
            window.prksRequest = function (path) {
                if (String(path).indexOf('/api/sync/operations') === -1) return request.apply(this, arguments);
                const args = arguments;
                return gate.then(() => request.apply(this, args));
            };
        }""")
        self.detail(page, group)
        self.open_editor(page)
        page.locator('#gd-name').fill('Taken Group')
        self.save_editor(page)
        self.wait_for_family(page, 'SET_PERSON_GROUP_FIELD')
        o._open_person(page, person)
        self.wait_for_chips(page, ['Taken Group'])
        if page.evaluate("() => !!document.querySelector('.app-container--tiled')"
                         " && !document.body.classList.contains('prks-right-panel-open')"):
            page.locator('#prks-mobile-details-btn').click()
        page.locator('#panel-content button', has_text='Edit profile').click()
        page.locator('#pd-about').fill('Unsaved biography')

        # Hold the chip repaint's read once the refusal lands.
        page.evaluate("""() => {
            const read = window.prksEffectivePersonGroupCatalogue;
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            window.__prksHeldReads = 0;
            window.__prksReleaseRead = release;
            window.prksEffectivePersonGroupCatalogue = function () {
                const args = arguments;
                window.__prksHeldReads += 1;
                return gate.then(() => read.apply(this, args));
            };
            window.__prksReleasePush();
        }""")
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.some("
            "  o => o.status === 'conflict' && o.server_result.code === 'NAME_TAKEN'))",
            timeout=30000, message='the taken name was never refused')
        page.wait_for_function('() => window.__prksHeldReads > 0', timeout=30000)

        page.evaluate("() => { void prksNavigate('#/people'); }")
        page.locator('#prks-modal-confirm:not(.hidden)').wait_for()
        self.assertEqual(page.locator('#prks-modal-confirm-title').inner_text(),
                         'Discard unsaved changes?')
        page.locator('#prks-modal-confirm-cancel').click()
        self.assertEqual(page.locator('#pd-about').input_value(), 'Unsaved biography')
        page.locator('.person-panel-edit button', has_text='Cancel').click()
        page.wait_for_function('() => !prksGetFocusedTabContext().ui.personDetailEditing')

        page.evaluate('() => window.__prksReleaseRead()')
        self.wait_for_chips(page, [PERSON_GROUP_NAME])
        self.assertFalse(page.evaluate('() => prksGetFocusedTabContext().ui.personDetailEditing'),
                         'a cancelled editor stays closed')
        self.assertIn(person, page.evaluate('() => decodeURIComponent(location.hash)'))

    def test_a_rename_taken_back_before_it_is_sent_leaves_no_intent(self):
        """A -> B -> A is not two changes, it is none -- and that can only be
        got right by measuring against the ACKNOWLEDGED name rather than the
        one on screen."""
        server, page, context = self.start()
        group = server.ids['person_group']
        self.prepare_group(page, group)
        self.offline(page, context)

        self.open_editor(page)
        page.locator('#gd-name').fill('Temporarily Renamed')
        self.save_editor(page)
        self.wait_for_family(page, 'SET_PERSON_GROUP_FIELD')
        o._wait_content_contains(page, 'Temporarily Renamed', timeout=60000)

        self.open_editor(page)
        self.assertEqual(page.evaluate("() => document.querySelector('#gd-name').value"),
                         'Temporarily Renamed',
                         'the editor opens from the effective group, not the cached one')
        page.locator('#gd-name').fill(PERSON_GROUP_NAME)
        self.save_editor(page)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=60000, message='reverting an unsent rename must leave no operation behind')

    def test_two_fields_compose_and_one_busy_field_blocks_only_itself(self):
        server, page, context = self.start()
        group = server.ids['person_group']
        self.prepare_group(page, group)
        self.offline(page, context)

        self.open_editor(page)
        page.locator('#gd-name').fill('Both Changed')
        page.locator('#gd-description').fill('A new description')
        self.save_editor(page)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 2)",
            timeout=60000, message='each field is its own decision and its own operation')

        # The name lands in conflict; the description must stay editable.
        page.evaluate("""() => prksSync.store.listOperations().then(rows => {
            const row = rows.find(o => o.payload.field === 'name');
            return prksSync.store.updateOperationSyncState(row.op_id, {
                status: 'conflict',
                server_result: { code: 'REVISION_CONFLICT', current_revision: 4,
                                 current_value: 'Someone else renamed it' },
            });
        })""")
        self.open_editor(page)
        page.locator('#gd-description').fill('Edited again')
        self.save_editor(page)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.some("
            "  o => o.payload.field === 'description' && o.payload.value === 'Edited again'))",
            timeout=60000, message='an undecided rename must not refuse the whole form')

    # ---- membership ---------------------------------------------------------

    def test_membership_changes_offline_and_composes_into_both_ends(self):
        server, page, context = self.start()
        group = server.ids['person_group']
        person = server.ids['person_b']
        self.prepare_group(page, group)
        o._open_person(page, person)
        o._wait_entity_cached(page, 'person', person)
        self.offline(page, context)

        self.detail(page, group)
        self.open_member_manager(page)
        self.add_member(page, person)
        self.wait_for_family(page, 'ADD_PERSON_GROUP_MEMBER')

        # The group's own member list, and the Person's group chips.
        o._wait_content_contains(page, PERSON_B_LAST, timeout=60000)
        o._open_person(page, person)
        o._wait_content_contains(page, PERSON_GROUP_NAME, timeout=60000)

        self.reconnect(page, context)
        self.settled(page)
        rows = self.db_for(server).query(
            postgres='SELECT 1 FROM prks.person_group_members WHERE group_id = %s AND person_id = %s',
            params=(group, person))
        self.assertEqual(len(rows), 1)

    def test_undo_takes_a_new_member_out_of_the_open_group(self):
        server, page, _ = self.start()
        group, person = server.ids['person_group'], server.ids['person_b']
        self.prepare_group(page, group)
        self.open_member_manager(page)
        link = page.locator('.document-view--group-detail a[href="#/people/%s"]' % person)
        self.add_member(page, person)
        link.first.wait_for()
        page.locator('[data-prks-role="change-message"]', has_text='1 person added to the group').wait_for()
        page.locator('[data-prks-role="change-undo"]').click()
        link.first.wait_for(state='detached')
        self.settled(page)
        self.assertEqual(self.db_for(server).query(
            'SELECT 1 FROM prks.person_group_members WHERE person_id = %s', params=(person,)), [])

    def test_a_membership_added_and_taken_back_leaves_nothing(self):
        server, page, context = self.start()
        group = server.ids['person_group']
        person = server.ids['person_b']
        self.prepare_group(page, group)
        self.offline(page, context)

        self.detail(page, group)
        self.open_member_manager(page)
        self.add_member(page, person)
        self.wait_for_family(page, 'ADD_PERSON_GROUP_MEMBER')
        page.locator('[data-remove-member="%s"]' % person).first.click()
        page.locator('#prks-modal-confirm:not(.hidden)').wait_for()
        page.locator('#prks-modal-confirm-ok').click()
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=60000, message='added and taken back is not two changes, it is none')

    def test_a_person_and_a_group_both_created_offline_can_be_joined(self):
        """The generic dependency machinery orders a relationship between two
        things this device invented, behind both of them."""
        server, page, context = self.start()
        self.offline(page, context)

        group = self.create_group(page, 'Offline Circle')
        page.evaluate("() => openModal('person-modal')")
        page.wait_for_selector('#person-modal:not(.hidden)')
        page.locator('#person-name').fill('Grace Invented')
        page.locator('#save-person-btn').click()
        self.wait_for_family(page, 'CREATE_PERSON')
        person = page.evaluate(
            "() => prksSync.store.listOperations().then(rows => (rows.find("
            "  o => o.operation === 'CREATE_PERSON') || {}).entity_id)")

        self.detail(page, group)
        o._wait_content_contains(page, 'Offline Circle', timeout=60000)
        self.open_member_manager(page)
        self.add_member(page, person)
        self.wait_for_family(page, 'ADD_PERSON_GROUP_MEMBER')

        membership = [op for op in self.operations(page)
                      if op[0] == 'ADD_PERSON_GROUP_MEMBER'][0]
        self.assertEqual(len(json.loads(membership[4])), 2,
                         'it waits for the group AND the person')

        self.reconnect(page, context)
        self.settled(page)
        rows = self.db_for(server).query(
            postgres='SELECT 1 FROM prks.person_group_members WHERE group_id = %s AND person_id = %s',
            params=(group, person))
        self.assertEqual(len(rows), 1, 'all three reached the server, in order')

    # ---- deletion -----------------------------------------------------------

    def test_deleting_a_group_offline_is_a_tombstone_that_survives_reload(self):
        server, page, context = self.start()
        group = server.ids['person_group']
        self.prepare_group(page, group)
        self.offline(page, context)

        self.detail(page, group)
        self.open_editor(page)
        # Invoked directly: Delete lives in a collapsed advanced section, so
        # which markup happens to expose it is not what this proves.
        page.evaluate("() => { void document.getElementById('gd-delete-btn').onclick(); }")
        page.locator('#prks-modal-confirm:not(.hidden)').wait_for()
        page.locator('#prks-modal-confirm-ok').click()
        self.wait_for_family(page, 'DELETE_PERSON_GROUP')

        self.index(page)
        self.wait_content_lacks(page, PERSON_GROUP_NAME)
        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('#sidebar')
        self.offline(page, context)
        self.index(page)
        self.wait_content_lacks(page, PERSON_GROUP_NAME)

        self.reconnect(page, context)
        self.settled(page)
        self.assertNotIn(PERSON_GROUP_NAME, self.groups_in_db(server))

    def test_deleting_a_group_created_offline_folds_the_whole_case_away(self):
        server, page, context = self.start()
        self.offline(page, context)
        group = self.create_group(page, 'Offline Mistake', 'Typed by accident')
        self.detail(page, group)
        self.open_editor(page)
        # Invoked directly: Delete lives in a collapsed advanced section, so
        # which markup happens to expose it is not what this proves.
        page.evaluate("() => { void document.getElementById('gd-delete-btn').onclick(); }")
        page.locator('#prks-modal-confirm:not(.hidden)').wait_for()
        page.locator('#prks-modal-confirm-ok').click()
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=60000, message='nothing about this group should ever reach the server')

        self.reconnect(page, context)
        self.settled(page)
        self.assertNotIn('Offline Mistake', self.groups_in_db(server))


    # ---- deleting a Person ---------------------------------------------------

    def test_deleting_a_person_offline_hides_them_and_reaches_the_server(self):
        server, page, context = self.start()
        person = server.ids['person_unvisited']
        o._open_person(page, person)
        o._wait_entity_cached(page, 'person', person)
        self.offline(page, context)

        page.evaluate("() => { try { deletePerson(); } catch (_e) {} }")
        page.locator('#prks-modal-confirm:not(.hidden)').wait_for()
        page.locator('#prks-modal-confirm-ok').click()
        self.wait_for_family(page, 'DELETE_PERSON')

        o._open_people_index(page)
        self.wait_content_lacks(page, o.PERSON_UNVISITED_DISPLAY)
        page.reload(wait_until='domcontentloaded')
        page.wait_for_selector('#sidebar')
        self.offline(page, context)
        o._open_people_index(page)
        self.wait_content_lacks(page, o.PERSON_UNVISITED_DISPLAY)

        self.reconnect(page, context)
        self.settled(page)
        self.assertEqual(self.db_for(server).query(
            postgres='SELECT 1 FROM prks.persons WHERE id = %s', params=(person,)), [])

    def test_a_person_credited_on_a_file_cannot_be_deleted(self):
        """The protection is canonical and unchanged: the relationship is a
        real record of who wrote what."""
        server, page, context = self.start()
        person = server.ids['person']
        o._open_person(page, person)
        o._wait_content_contains(page, PERSON_DISPLAY)
        self.offline(page, context)
        page.evaluate("() => { try { deletePerson(); } catch (_e) {} }")
        page.locator('#prks-modal-confirm:not(.hidden)').wait_for()
        text = page.evaluate("() => document.getElementById('prks-modal-confirm').innerText")
        self.assertIn('Cannot delete person with linked files', text)
        self.assertEqual(
            page.evaluate("() => prksSync.store.listOperations().then(rows => rows.length)"), 0)

    def test_a_finger_opens_the_card_of_a_file_that_got_its_year_in_another_tab(self):
        from playwright.sync_api import expect

        server = AppServer(seed_fn=seed_people_library)
        self.addCleanup(server.stop_later); server.start()
        context = _BROWSER.new_context(
            service_workers='block', viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
        self.addCleanup(context.close)
        page = context.new_page()
        self.addCleanup(PageCollector(page, server.origin).assert_clean)
        page.goto(server.origin + '/')
        page.wait_for_function("() => typeof prksNavigate === 'function'")
        self.detail(page, server.ids['person_group'])
        page.locator("[data-prks-role='timeline-switch'] button").last.tap()
        expect(page.locator('[data-timeline-row]')).to_have_count(1)
        marks = page.locator('[data-timeline-mark]')
        expect(marks).to_have_count(0)

        other = context.new_page()
        self.addCleanup(PageCollector(other, server.origin).assert_clean)
        other.goto(server.origin + '/')
        other.wait_for_function('() => window.prksSync?.store && window.prksSaveWorkFieldDurably')
        other.evaluate('''id => prksSaveWorkFieldDurably(id, 'year', '1950')''', server.ids['work_a'])
        expect(marks).to_have_count(1)

        address = page.evaluate('location.hash')
        marks.tap()
        card = page.locator('a[data-timeline-tip]')
        expect(card).to_be_visible()
        self.assertEqual(page.evaluate('location.hash'), address)
        card.tap()
        page.wait_for_url('**/#/works/' + server.ids['work_a'])

if __name__ == '__main__':
    unittest.main()
