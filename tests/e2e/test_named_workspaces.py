"""Named workspaces: save, switch, reload, rename, delete, a deleted Work,
autosave into the open workspace, the cycle shortcut, archive and restore,
and several pages of one browser profile sharing the workspace database.

Parsing, pruning, naming and the storage operations are proven in Vitest
(`frontend-app/src/workspace/persisted.test.ts`, `features/workspaces/`) and
the Node persistence selftests. This keeps the browser boundary: the dialog,
the palette, the real leave path, reload, the server's 404 for a deleted
Work, and real IndexedDB transactions across pages.
"""
from __future__ import annotations

import contextlib
import os
import re
import unittest

from tests.e2e.fixtures import PERSON_FIRST, PERSON_LAST, WORK_A_TITLE, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


_LAYOUT = """() => {
    const snap = window.prksWorkspaceSnapshot();
    const route = (id) => (snap.tabs.find((t) => t.id === id) || {}).route || null;
    const leaves = [];
    (function walk(node) {
        if (!node) return;
        if (node.type === 'leaf') { leaves.push(route(node.tabId)); return; }
        walk(node.first); walk(node.second);
    })(snap.secondaryTree);
    return {
        main: route(snap.mainTabId),
        focused: route(snap.focusedTabId),
        routes: snap.tabs.map((t) => t.route),
        leaves: leaves,
        mode: snap.mode,
    };
}"""


class NamedWorkspacesTests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return server, page

    def layout(self, page):
        return page.evaluate(_LAYOUT)

    def open_dialog(self, page):
        if page.viewport_size["width"] > 720:
            page.locator("#prks-workspaces-btn").click()
        else:
            page.locator("#prks-workspace-tab-overflow").click()
            page.get_by_role("menuitem", name="Saved workspaces").click()
        page.wait_for_selector("#workspaces-modal:not(.hidden)[data-prks-dialog-ready]")

    def save_as(self, page, name):
        field = page.locator("#prks-workspace-name")
        field.fill(name)
        field.press("Enter")
        page.locator(".prks-workspaces__name", has_text=re.compile("^" + re.escape(name) + "$")).wait_for()

    def saved_names(self, page):
        return page.locator("#workspaces-modal .prks-workspaces__name").all_inner_texts()

    def close_dialog(self, page):
        page.keyboard.press("Escape")
        page.wait_for_selector("#workspaces-modal", state="hidden")

    def wait_main(self, page, route):
        page.wait_for_function(
            """(route) => {
                const snap = window.prksWorkspaceSnapshot();
                const main = snap.tabs.find((t) => t.id === snap.mainTabId);
                return !!main && main.route === route && location.hash === route;
            }""",
            arg=route,
        )

    def assert_notice(self, page, expected):
        try:
            page.wait_for_function(
                """(text) => {
                    const el = document.getElementById('prks-workspace-status');
                    return !!el && !el.hidden && el.innerText.trim() === text;
                }""",
                arg=expected,
                timeout=10000,
            )
        except Exception:
            self.assertEqual(page.locator("#prks-workspace-status").inner_text(), expected)

    def test_narrow_dialog_keeps_every_action_in_reach(self):
        _server, page = self.start()
        page.set_viewport_size({"width": 320, "height": 720})
        self.open_dialog(page)
        save = page.locator("#prks-workspace-save")
        save.locator("svg").wait_for()
        field = page.locator("#prks-workspace-name")
        self.assertGreaterEqual(field.evaluate("input => input.offsetWidth"), 160)
        self.assertTrue(save.evaluate("""button => {
            const input = document.getElementById('prks-workspace-name');
            return button.offsetWidth >= 44 && button.offsetHeight >= 44 &&
                button.getBoundingClientRect().top < input.getBoundingClientRect().bottom;
        }"""))
        name = "Chapter 3 · Mapping the public library network"
        self.save_as(page, name)
        row = page.locator(".prks-workspaces__row")
        self.assertTrue(row.evaluate("""row => {
            const list = row.closest('.prks-workspaces');
            const buttons = [...row.querySelectorAll('.prks-workspaces__actions button')];
            const title = row.querySelector('.prks-workspaces__name');
            return list.scrollWidth <= list.clientWidth && title.scrollWidth <= title.clientWidth &&
                buttons.length === 5 && buttons.every(b => b.offsetWidth >= 44 && b.offsetHeight >= 44);
        }"""))
        page.get_by_role("button", name="Archive " + name).click()
        page.locator(".prks-workspaces__archived summary").click()
        page.get_by_role("button", name="Restore " + name).click()
        page.locator(".prks-workspaces__name", has_text=name).wait_for()

        # Expanded text must stay usable if Lucide cannot paint any of the icons.
        page.evaluate("() => window.prksI18n.setPreference('en-XA')")
        save.filter(has_text="⟦").wait_for()
        page.locator(".prks-workspaces .prks-btn__icon").evaluate_all(
            "icons => icons.forEach(icon => icon.replaceChildren())"
        )
        self.assertGreaterEqual(field.evaluate("input => input.offsetWidth"), 160)
        self.assertTrue(page.locator(".prks-workspaces").evaluate("""form => {
            const input = form.querySelector('input').getBoundingClientRect();
            const save = form.querySelector('#prks-workspace-save').getBoundingClientRect();
            const buttons = [...form.querySelectorAll('.prks-btn')];
            return save.top >= input.bottom && form.scrollWidth <= form.clientWidth &&
                buttons.length === 7 && buttons.every(button =>
                    button.offsetWidth >= 44 && button.offsetHeight >= 44 &&
                    button.scrollWidth <= button.clientWidth);
        }"""))

    def test_touch_focus_stays_on_a_visible_row(self):
        _server, page = self.start()
        page.set_viewport_size({"width": 320, "height": 720})
        page.context.new_cdp_session(page).send("Emulation.setTouchEmulationEnabled", {"enabled": True})
        self.assertTrue(page.evaluate("() => matchMedia('(pointer: coarse)').matches"))
        self.open_dialog(page)
        for n in range(1, 16):
            self.save_as(page, "Workspace %02d" % n)
        visible = """el => {
            const body = el.closest('.modal-body').getBoundingClientRect();
            const box = el.getBoundingClientRect();
            return el === document.activeElement && box.top >= body.top && box.bottom <= body.bottom;
        }"""
        rows = page.locator("#workspaces-modal button.prks-workspaces__open")
        target = rows.nth(13)
        name = target.locator(".prks-workspaces__name").inner_text()
        target.scroll_into_view_if_needed()
        page.get_by_role("button", name="Archive " + name).click()
        page.locator(".prks-workspaces__archived summary").wait_for()
        self.assertTrue(rows.nth(13).evaluate(visible))

        self.close_dialog(page)
        page.set_viewport_size({"width": 320, "height": 200})
        self.open_dialog(page)
        self.assertTrue(rows.first.evaluate(visible))

    def test_save_switch_reload_rename_delete_and_skip_deleted_work(self):
        server, page = self.start()
        work_a = "#/works/" + server.ids["work_a"]
        work_b = "#/works/" + server.ids["work_b"]
        person = "#/people/" + server.ids["person"]

        # Thesis: Work A as Main, the Person beside it, focused.
        page.evaluate("(hash) => prksNavigate(hash)", work_a)
        self.wait_main(page, work_a)
        page.evaluate("(hash) => prksNavigate(hash, { target: 'tile' })", person)
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 2")
        thesis = self.layout(page)
        self.assertEqual(thesis["leaves"], [person])
        self.assertEqual(thesis["focused"], person)

        self.open_dialog(page)
        self.assertEqual(
            page.locator("#workspaces-modal .prks-state--empty").inner_text().strip()[:24],
            "No saved workspaces yet.",
        )
        self.save_as(page, "Thesis")
        self.close_dialog(page)

        # Reading starts as a copy saved from the command palette, then autosaves to only Work B.
        page.keyboard.press("Control+k")
        page.wait_for_selector("#prks-command-palette:not([hidden])")
        page.locator("#prks-command-palette-input").fill("Saved workspaces")
        page.locator(".prks-command-palette__option-label", has_text=re.compile("^Saved workspaces$")).wait_for()
        page.keyboard.press("Enter")
        page.wait_for_selector("#workspaces-modal:not(.hidden)[data-prks-dialog-ready]")
        self.assertEqual(
            page.evaluate("() => document.activeElement && document.activeElement.id"), "prks-workspace-name"
        )
        self.save_as(page, "Reading")
        self.assertEqual(self.saved_names(page), ["Reading", "Thesis"])
        self.close_dialog(page)
        person_tab = page.evaluate(
            "(route) => window.prksWorkspaceSnapshot().tabs.find((t) => t.route === route).id", person
        )
        page.evaluate("(id) => window.prksWorkspaceCloseTab(id)", person_tab)
        page.evaluate("(hash) => prksNavigate(hash)", work_b)
        self.wait_main(page, work_b)
        page.evaluate("() => window.prksFlushWorkspacePersistence()")
        self.open_dialog(page)

        # Switch to Thesis from the dialog.
        page.get_by_role("button", name="Open workspace Thesis").click()
        page.wait_for_selector("#workspaces-modal", state="hidden")
        self.wait_main(page, work_a)
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 2")
        switched = self.layout(page)
        self.assertEqual(switched["routes"], thesis["routes"])
        self.assertEqual(switched["leaves"], [person])
        self.assertEqual(switched["mode"], "tiled")
        self.assertEqual(switched["focused"], person)
        self.assert_notice(page, "Opened workspace “Thesis”.")

        # Reload: the autosave keeps Thesis, and both names survive.
        page.evaluate("() => window.prksFlushWorkspacePersistence()")
        page.reload(wait_until="domcontentloaded")
        page.wait_for_function("() => window.__prksWorkspaceReady === true")
        self.wait_main(page, work_a)
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 2")
        reloaded = self.layout(page)
        self.assertEqual(reloaded["leaves"], [person])
        self.assertEqual(reloaded["focused"], person)

        # Switch to Reading from the palette.
        page.keyboard.press("Control+k")
        page.wait_for_selector("#prks-command-palette:not([hidden])")
        page.locator("#prks-command-palette-input").fill("Reading")
        option = page.locator(
            ".prks-command-palette__option",
            has=page.locator(".prks-command-palette__option-label", has_text=re.compile("^Reading$")),
        )
        option.wait_for()
        option.click()
        self.wait_main(page, work_b)
        reading = self.layout(page)
        self.assertEqual(reading["routes"], [work_b])
        self.assertEqual(reading["mode"], "stacked")
        self.assert_notice(page, "Opened workspace “Reading”.")
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 1")

        # Rename, then delete, Reading.
        self.open_dialog(page)
        self.assertEqual(self.saved_names(page), ["Reading", "Thesis"])
        page.get_by_role("button", name="Rename Reading").click()
        prompt = page.locator("#prks-modal-confirm .prks-modal-prompt__input")
        prompt.wait_for()
        prompt.fill("Reading list")
        page.locator("#prks-modal-confirm-ok").click()
        page.locator(".prks-workspaces__name", has_text=re.compile("^Reading list$")).wait_for()
        self.assertEqual(self.saved_names(page), ["Reading list", "Thesis"])
        page.get_by_role("button", name="Delete Reading list").click()
        page.locator("#prks-modal-confirm-ok", has_text="Delete workspace").click()
        page.wait_for_function(
            "() => document.querySelectorAll('#workspaces-modal .prks-workspaces__name').length === 1"
        )
        self.assertEqual(self.saved_names(page), ["Thesis"])

        # Work A is deleted: Thesis opens the Person alone and reports the skip.
        status = page.evaluate(
            """async (id) => (await window.prksRequest('/api/works/' + encodeURIComponent(id),
                { method: 'DELETE' })).status""",
            server.ids["work_a"],
        )
        self.assertEqual(status, 200)
        page.get_by_role("button", name="Open workspace Thesis").click()
        self.wait_main(page, person)
        skipped = self.layout(page)
        self.assertEqual(skipped["routes"], [person])
        self.assertEqual(skipped["mode"], "stacked")
        self.assert_notice(
            page, "Opened workspace “Thesis”. Skipped 1 tab whose item was deleted: %s." % WORK_A_TITLE
        )
        page.locator(".prks-tile--main", has_text="%s %s" % (PERSON_FIRST, PERSON_LAST)).first.wait_for()

    def stored_routes(self, page, name):
        return page.evaluate(
            """async (name) => {
                const item = window.prksListNamedWorkspaces().find((w) => w.name === name);
                const record = item ? await window.prksReadNamedWorkspace(item.id) : null;
                return record ? record.workspace.tabs.map((t) => t.route) : null;
            }""",
            name,
        )

    def cycle(self, page, key):
        page.locator("body").focus()
        page.keyboard.press("Control+Alt+" + key)

    def test_plan_back_to_the_saved_layout_and_lock(self):
        server, page = self.start()
        work = "#/works/" + server.ids["work_a"]
        person = "#/people/" + server.ids["person"]
        page.evaluate("(hash) => prksNavigate(hash)", work)
        self.wait_main(page, work)
        page.evaluate("(hash) => prksNavigate(hash, { target: 'tile' })", person)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs[0].surface === 'pdf'")
        page.locator(".prks-tile", has_text="%s %s" % (PERSON_FIRST, PERSON_LAST)).first.wait_for()
        self.open_dialog(page)
        self.save_as(page, "Chapter")
        row = page.locator(".prks-workspaces__row")
        row.get_by_text("PDF and person · saved").wait_for()
        row.get_by_text("Changes are saved while it is open.").wait_for()
        self.assertEqual(row.locator(".prks-workspace-plan__pane").evaluate_all("els => els.map(el => el.dataset.sign)"),
                         ["page", "record"])
        self.assertEqual(row.get_by_role("button", name="Update").count(), 0)
        back = row.get_by_role("button", name="Back to the saved layout of Chapter")
        self.assertEqual(back.count(), 0)
        self.close_dialog(page)

        # A step to another page is saved, also over a reload, and one click takes it back.
        main = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        page.evaluate("(tabId) => prksNavigate('#/tags', { tabId })", main)
        self.wait_main(page, "#/tags")
        page.evaluate("() => window.prksFlushWorkspacePersistence()")
        self.assertEqual(self.stored_routes(page, "Chapter"), ["#/tags", person])
        page.reload(wait_until="domcontentloaded")
        page.wait_for_function("() => window.__prksWorkspaceReady === true")
        self.wait_main(page, "#/tags")
        self.open_dialog(page)
        back.click()
        page.wait_for_selector("#workspaces-modal", state="hidden")
        self.wait_main(page, work)
        self.assertEqual(self.layout(page)["leaves"], [person])
        self.assert_notice(page, "Back to the saved layout of “Chapter”.")
        page.evaluate("() => window.prksFlushWorkspacePersistence()")
        self.assertEqual(self.stored_routes(page, "Chapter"), [work, person])

        # Locked, it takes no change and opens as it was.
        self.open_dialog(page)
        self.assertEqual(back.count(), 0)
        row.get_by_role("button", name="Lock Chapter").click()
        row.get_by_text("Locked: it opens the same way every time.").wait_for()
        self.close_dialog(page)
        main = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        page.evaluate("(tabId) => prksNavigate('#/tags', { tabId })", main)
        self.wait_main(page, "#/tags")
        page.evaluate("() => window.prksFlushWorkspacePersistence()")
        self.assertEqual(self.stored_routes(page, "Chapter"), [work, person])
        page.reload(wait_until="domcontentloaded")
        page.wait_for_function("() => window.__prksWorkspaceReady === true")
        self.wait_main(page, "#/tags")
        self.open_dialog(page)
        page.get_by_role("button", name="Open workspace Chapter").click()
        self.wait_main(page, work)
        self.assertEqual(self.layout(page)["leaves"], [person])

    def test_autosave_cycle_archive_and_restore(self):
        server, page = self.start()
        work_a = "#/works/" + server.ids["work_a"]
        work_b = "#/works/" + server.ids["work_b"]
        person = "#/people/" + server.ids["person"]

        page.evaluate("(hash) => prksNavigate(hash)", work_a)
        self.wait_main(page, work_a)
        self.open_dialog(page)
        self.save_as(page, "Alpha")
        self.save_as(page, "Beta")
        self.assertEqual(
            page.locator("#workspaces-modal [aria-current='true']").get_attribute("aria-label"),
            "Open workspace Beta",
        )
        self.close_dialog(page)

        # Changes save into the open workspace, Beta, and leave Alpha alone.
        page.evaluate("(hash) => prksNavigate(hash)", work_b)
        self.wait_main(page, work_b)
        page.evaluate("() => window.prksFlushWorkspacePersistence()")
        self.assertEqual(self.stored_routes(page, "Beta"), [work_b])
        self.assertEqual(self.stored_routes(page, "Alpha"), [work_a])

        # Next wraps from Beta to Alpha.
        self.cycle(page, "BracketRight")
        self.wait_main(page, work_a)
        self.assert_notice(page, "Opened workspace “Alpha”.")

        # A tile opened in Alpha is still there after a round trip.
        page.evaluate("(hash) => prksNavigate(hash, { target: 'tile' })", person)
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 2")
        self.cycle(page, "BracketLeft")
        self.wait_main(page, work_b)
        self.assert_notice(page, "Opened workspace “Beta”.")
        self.cycle(page, "BracketRight")
        self.wait_main(page, work_a)
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 2")
        self.assertEqual(self.layout(page)["leaves"], [person])

        # The open workspace survives a reload.
        page.evaluate("() => window.prksFlushWorkspacePersistence()")
        page.reload(wait_until="domcontentloaded")
        page.wait_for_function("() => window.__prksWorkspaceReady === true")
        self.wait_main(page, work_a)
        page.wait_for_function(
            """() => document.getElementById('prks-workspaces-btn').getAttribute('aria-label')
                === 'Saved workspaces (open: Alpha)'"""
        )

        # Archive Alpha: it leaves the list and the cycle, and keeps its layout.
        self.open_dialog(page)
        page.get_by_role("button", name="Archive Alpha").click()
        page.locator("#workspaces-modal .prks-workspaces__archived summary", has_text="Archived (1)").wait_for()
        self.assertEqual(self.saved_names(page), ["Beta"])
        self.close_dialog(page)
        self.cycle(page, "BracketRight")
        self.wait_main(page, work_b)
        # The layout shows before the switch ends; a cycle before its notice reads a switch still in progress.
        self.assert_notice(page, "Opened workspace “Beta”.")
        self.cycle(page, "BracketRight")
        self.assert_notice(page, "No other saved workspace to switch to.")
        self.assertEqual(self.stored_routes(page, "Alpha"), [work_a, person])

        # Restore after a reload.
        page.reload(wait_until="domcontentloaded")
        page.wait_for_function("() => window.__prksWorkspaceReady === true")
        self.open_dialog(page)
        page.locator("#workspaces-modal .prks-workspaces__archived summary").click()
        page.get_by_role("button", name="Restore Alpha").click()
        page.wait_for_function(
            "() => document.querySelectorAll('#workspaces-modal .prks-workspaces__name').length === 2"
        )
        self.assertEqual(self.saved_names(page), ["Alpha", "Beta"])
        self.assertEqual(page.locator("#workspaces-modal .prks-workspaces__archived").count(), 0)


# Holds a readwrite transaction over every workspace store until `__releaseWorkspaces()`, so
# transactions other pages start meanwhile queue behind it and run in the order they were created.
_HOLD = """(name) => new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(Array.from(db.objectStoreNames), 'readwrite');
        const store = tx.objectStore('records');
        let held = true;
        (function spin() {
            if (held) store.get('hold').onsuccess = spin;
        })();
        window.__releaseWorkspaces = () => new Promise((done) => {
            held = false;
            tx.oncomplete = () => { db.close(); done(true); };
        });
        resolve(true);
    };
})"""

# Counts the readwrite transactions the page creates on the workspace database from now on, so a test can wait until one is queued.
_COUNT_WRITES = """() => {
    if (window.__prksWrites !== undefined) return;
    window.__prksWrites = 0;
    const create = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (stores, mode) {
        if (mode === 'readwrite' && this.name.startsWith('prks-workspaces-v1:')) window.__prksWrites += 1;
        return create.apply(this, arguments);
    };
}"""

_RECORD = """async ([name, database]) => {
    const all = await new Promise((resolve, reject) => {
        const request = indexedDB.open(database);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            const read = db.transaction('records').objectStore('records').getAll();
            read.onsuccess = () => { db.close(); resolve(read.result); };
        };
    });
    const row = all.find((r) => r.record && r.record.name === name);
    return row ? {
        archived: !!row.record.archived,
        archives: row.record.archives || 0,
        routes: row.record.workspace.tabs.map((t) => t.route),
    } : null;
}"""


class WorkspacePagesTests(unittest.TestCase):
    """Pages of one browser profile: the transaction order decides, and no lifecycle change is undone."""

    def start(self):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        self.server = server
        self.context = context
        page.wait_for_function("() => window.__prksWorkspaceScopeSettled === true")
        # The profile's named workspace database: its name carries the account's scope key.
        self.database = page.evaluate("() => 'prks-workspaces-v1:' + window.prksLastConfirmedScopeKey()")
        return page

    def other_page(self, route="#/folders"):
        """Another app page. It restores the profile's autosave, so `route` is the layout's Main route
        when that autosave is linked: another URL would be a change to the linked workspace."""
        page = self.context.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        self.addCleanup(lambda: self.assertEqual(errors, []))
        page.goto(self.server.origin + "/" + route, wait_until="domcontentloaded")
        page.wait_for_function("() => window.__prksWorkspaceReady === true")
        page.evaluate("() => window.prksWorkspacePersistenceReady()")
        return page

    def navigate(self, page, route):
        page.evaluate("(hash) => prksNavigate(hash)", route)
        page.wait_for_function(
            """(route) => {
                const snap = window.prksWorkspaceSnapshot();
                const main = snap.tabs.find((t) => t.id === snap.mainTabId);
                return !!main && main.route === route;
            }""",
            arg=route,
        )

    def save(self, page, name):
        result = page.evaluate(
            "(name) => window.prksSaveNamedWorkspace(name, window.prksWorkspaceSnapshot())", name
        )
        self.assertTrue(result["ok"], result)
        return result["workspace"]["id"]

    def record(self, page, name):
        return page.evaluate(_RECORD, [name, self.database])

    def hold(self):
        """A same-origin page without the app, so it neither restores nor writes a workspace."""
        holder = self.context.new_page()
        holder.goto(self.server.origin + "/js/workspace-model.js")
        holder.evaluate(_HOLD, self.database)
        return holder

    @contextlib.contextmanager
    def queued_write(self, page):
        """Ends once `page` has queued a readwrite transaction since the block began."""
        page.evaluate(_COUNT_WRITES)
        before = page.evaluate("() => window.__prksWrites")
        yield
        page.wait_for_function("(n) => window.__prksWrites > n", arg=before)

    def flush_after(self, page, route):
        """Navigates `page` and returns once its autosave of `route` waits in a transaction."""
        with self.queued_write(page):
            self.navigate(page, route)
            page.evaluate("() => { window.prksFlushWorkspacePersistence(); }")

    def queue_on(self, page, start):
        with self.queued_write(page):
            page.evaluate(start)

    def listed(self, page, name):
        return page.evaluate(
            "(name) => window.prksListNamedWorkspaces().some((w) => w.name === name && !w.archived)", name
        )

    def linked(self, page):
        return page.evaluate("() => window.prksActiveNamedWorkspaceId()")

    def test_lifecycle_and_autosave_in_both_orders(self):
        page = self.start()
        work_a = "#/works/" + self.server.ids["work_a"]
        work_b = "#/works/" + self.server.ids["work_b"]
        other = self.other_page()

        # The autosave commits first: the archived value holds it.
        self.navigate(page, work_a)
        alpha = self.save(page, "Alpha")
        holder = self.hold()
        self.flush_after(page, work_b)
        self.queue_on(other, f"() => {{ window.__archived = window.prksSetNamedWorkspaceArchived('{alpha}', true); }}")
        holder.evaluate("() => window.__releaseWorkspaces()")
        self.assertTrue(other.evaluate("() => window.__archived")["ok"])
        page.wait_for_function("() => window.prksActiveNamedWorkspaceId() === null")
        self.assertEqual(self.record(other, "Alpha"), {"archived": True, "archives": 1, "routes": [work_b]})
        self.assertFalse(self.listed(other, "Alpha"))

        # The archive transaction runs first: it takes the change the page wrote while it waited, and the page unlinks.
        self.navigate(page, work_a)
        beta = self.save(page, "Beta")
        holder = self.hold()
        self.queue_on(other, f"() => {{ window.__archived = window.prksSetNamedWorkspaceArchived('{beta}', true); }}")
        self.flush_after(page, work_b)
        holder.evaluate("() => window.__releaseWorkspaces()")
        self.assertTrue(other.evaluate("() => window.__archived")["ok"])
        page.wait_for_function("() => window.prksActiveNamedWorkspaceId() === null")
        self.assertEqual(self.record(other, "Beta"), {"archived": True, "archives": 1, "routes": [work_b]})

        # Delete while an autosave waits: the workspace stays deleted.
        gamma = self.save(page, "Gamma")
        holder = self.hold()
        self.flush_after(page, work_a)
        self.queue_on(other, f"() => {{ window.__deleted = window.prksDeleteNamedWorkspace('{gamma}'); }}")
        holder.evaluate("() => window.__releaseWorkspaces()")
        self.assertTrue(other.evaluate("() => window.__deleted")["ok"])
        page.wait_for_function("() => window.prksActiveNamedWorkspaceId() === null")
        self.assertIsNone(self.record(page, "Gamma"))

    def test_change_left_by_a_closed_page(self):
        page = self.start()
        work_a = "#/works/" + self.server.ids["work_a"]
        work_b = "#/works/" + self.server.ids["work_b"]

        # The page closes before its transaction runs: the next page applies the change it left.
        self.navigate(page, work_a)
        alpha = self.save(page, "Alpha")
        holder = self.hold()
        self.navigate(page, work_b)
        page.evaluate("() => { window.prksFlushWorkspacePersistence(); }")
        page.close()
        holder.evaluate("() => window.__releaseWorkspaces()")
        self.assertEqual(self.record(holder, "Alpha")["routes"], [work_a])
        reopened = self.other_page(work_b)
        self.assertEqual(self.record(reopened, "Alpha")["routes"], [work_b])
        self.assertEqual(self.linked(reopened), alpha)
        self.assertEqual(
            reopened.evaluate(
                "(prefix) => Object.keys(localStorage).filter((k) => k.startsWith(prefix)).length",
                "prks.workspace.unsaved.v1:",
            ),
            0,
        )


if __name__ == "__main__":
    unittest.main()
