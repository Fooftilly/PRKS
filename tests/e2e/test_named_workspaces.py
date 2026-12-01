"""Named workspaces: save, switch, reload, rename, delete, a deleted Work,
autosave into the open workspace, the cycle shortcut, archive and restore.

Parsing, pruning, naming and the storage operations are proven in Vitest
(`frontend-app/src/workspace/persisted.test.ts`, `features/workspaces/`) and
the Node persistence selftest. This keeps the browser boundary: the dialog,
the palette, the real leave path, reload and the server's 404 for a deleted
Work.
"""
from __future__ import annotations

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
        page.locator("#prks-workspaces-btn").click()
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
                    return !!el && !el.hidden && el.textContent === text;
                }""",
                arg=expected,
                timeout=10000,
            )
        except Exception:
            self.assertEqual(page.locator("#prks-workspace-status").inner_text(), expected)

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
            """(name) => {
                const item = window.prksListNamedWorkspaces().find((w) => w.name === name);
                return item ? window.prksReadNamedWorkspace(item.id).workspace.tabs.map((t) => t.route) : null;
            }""",
            name,
        )

    def cycle(self, page, key):
        page.locator("body").focus()
        page.keyboard.press("Control+Alt+" + key)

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


if __name__ == "__main__":
    unittest.main()
