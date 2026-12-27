"""Research Projects with no server: the queue, a reload, and a refused edit.

The operation rules are covered by tests/browser/run_project_sync_selftest.js.
This module keeps the browser boundary: the pages open and write offline, the
queue outlives a reload, a refused change is shown with its text, and unsaved
editor text outlives a reload.
"""
from __future__ import annotations

import os
import unittest

from tests.e2e import test_offline as o
from tests.e2e.fixtures import seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


MAIN = ".prks-tile--main"
DETAIL = f"{MAIN} [data-prks-project-detail-view]"


class ProjectsOfflineTests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        return server, *self.open(server)

    def open(self, server):
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers="allow")
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        o._wait_sw_active(page)
        return page, context

    def offline(self, page, context):
        context.set_offline(True)
        page.evaluate("() => prksOfflineNoteRequestFailure()")
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")

    def reconnect(self, page, context):
        context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'")

    def drained(self, page):
        wait_for_async(
            page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message="a Research Project operation never retired")

    def operations(self, page):
        return page.evaluate(
            "() => prksSync.store.listOperations().then(rows => rows.map(op => [op.operation, op.status]))")

    def answer_prompt(self, page, text):
        field = page.locator("#prks-modal-confirm .prks-modal-prompt__input")
        field.wait_for(state="visible")
        field.fill(text)
        page.locator("#prks-modal-confirm-ok").click()

    def index(self, page):
        page.evaluate("() => prksNavigate('#/projects')")
        page.wait_for_selector(f"{MAIN} [data-prks-projects-index-view]", timeout=15000)

    def create(self, page, title):
        page.locator(f"{MAIN} #prks-project-new").click()
        self.answer_prompt(page, title)
        page.wait_for_function("() => /^#\\/projects\\/RP-[0-9A-F]{32}$/.test(location.hash)")
        page.wait_for_selector(f"{DETAIL} .prks-page-title:has-text('{title}')", timeout=15000)
        return page.evaluate("() => location.hash.slice('#/projects/'.length)")

    def test_a_project_made_offline_survives_a_reload_and_syncs(self):
        server, page, context = self.start()
        self.index(page)
        o._wait_entity_cached(page, "project-index", "all")
        self.offline(page, context)

        project_id = self.create(page, "Late style")
        page.locator(f"{MAIN} #prks-project-add-question").click()
        self.answer_prompt(page, "What is late style?")
        page.wait_for_selector(f"{MAIN} [data-prks-project-question]:has-text('What is late style?')")
        page.locator(f"{MAIN} #prks-project-overview-edit").click()
        page.locator(f"{MAIN} [data-project-editor=overview] [data-field=purpose]").fill("Adorno on Beethoven")
        page.locator(f"{MAIN} #prks-project-overview-save").click()
        page.wait_for_selector(f"{MAIN} [data-prks-role='project-purpose']:has-text('Adorno on Beethoven')")
        self.assertEqual(self.operations(page), [
            ["CREATE_PROJECT", "pending"], ["CREATE_PROJECT_QUESTION", "pending"], ["SET_PROJECT_FIELDS", "pending"]])

        page.reload()
        page.wait_for_selector(f"{DETAIL} .prks-page-title:has-text('Late style')", timeout=15000)
        page.wait_for_selector(f"{MAIN} [data-prks-project-question]:has-text('What is late style?')")
        self.assertIn("Adorno on Beethoven",
                      page.locator(f"{MAIN} [data-prks-role='project-purpose']").inner_text())
        self.index(page)
        page.wait_for_selector(f"{MAIN} a[href='#/projects/{project_id}']:has-text('Late style')")

        self.reconnect(page, context)
        self.drained(page)
        other, _ = self.open(server)
        other.evaluate("id => prksNavigate('#/projects/' + id)", project_id)
        other.wait_for_selector(f"{DETAIL} .prks-page-title:has-text('Late style')", timeout=15000)
        other.wait_for_selector(f"{MAIN} [data-prks-project-question]:has-text('What is late style?')")
        self.assertIn("Adorno on Beethoven",
                      other.locator(f"{MAIN} [data-prks-role='project-purpose']").inner_text())

    def test_pages_without_a_copy_say_so_and_load_when_the_connection_returns(self):
        server, page, context = self.start()
        self.offline(page, context)
        main = page.locator(MAIN)
        for route, title in (
            ("tags", "Tags not available offline"),
            ("projects", "Research Projects not available offline"),
            ("projects/unknown", "Research Project not available offline"),
        ):
            page.evaluate("hash => prksNavigate(hash)", f"#/{route}")
            main.locator("[data-prks-page-state]", has_text=title).wait_for()
            self.assertNotIn("Could not load", main.inner_text())
            self.assertNotIn("yet", main.inner_text())
            self.assertFalse(page.locator("#right-panel").is_visible())

        page.evaluate("() => prksNavigate('#/projects')")
        main.locator("[data-prks-page-state='offline']").wait_for()
        self.reconnect(page, context)
        main.get_by_text("No Research Projects yet.").wait_for()
        self.offline(page, context)
        page.evaluate("() => prksNavigate('#/tags')")
        main.locator("[data-prks-role='offline-unavailable']").wait_for()
        # The page loads also when another pane has the focus.
        page.evaluate("id => prksNavigate('#/people/' + id, { target: 'tile' })", server.ids["person"])
        page.locator(".prks-tile--focused:not(.prks-tile--main) [data-prks-role='offline-unavailable']").wait_for()
        self.reconnect(page, context)
        main.get_by_text("No tags yet.").wait_for()

    def test_a_renamed_project_names_its_tab_and_is_found_in_the_palette_offline(self):
        _server, page, context = self.start()
        self.index(page)
        o._wait_entity_cached(page, "project-index", "all")
        self.offline(page, context)

        project_id = self.create(page, "Late style")
        page.locator(f"{MAIN} #prks-project-overview-edit").click()
        page.locator(f"{MAIN} [data-project-editor=overview] [data-field=title]").fill("Later style")
        page.locator(f"{MAIN} #prks-project-overview-save").click()
        page.wait_for_selector(f"{DETAIL} .prks-page-title:has-text('Later style')")
        page.wait_for_selector(".prks-workspace-tab:has-text('Later style')")
        page.wait_for_function("() => document.title.indexOf('Later style') !== -1")

        self.index(page)
        page.keyboard.press("Control+k")
        page.wait_for_selector("#prks-command-palette:not([hidden])")
        page.locator("#prks-command-palette-input").fill("later sty")
        option = page.locator(".prks-command-palette__option", has_text="Later style")
        option.first.wait_for()
        option.first.click()
        page.wait_for_function("id => location.hash === '#/projects/' + id", arg=project_id)
        page.wait_for_selector(f"{DETAIL} .prks-page-title:has-text('Later style')")

    def test_a_parked_project_tab_takes_a_title_changed_in_another_tab(self):
        server, page, context = self.start()
        self.index(page)
        project_id = self.create(page, "Arcades")
        self.drained(page)
        page.evaluate("() => prksNavigate('#/projects', { target: 'new-tab', activate: true })")
        page.wait_for_selector(f"{MAIN} [data-prks-projects-index-view]", timeout=15000)
        page.wait_for_selector(".prks-workspace-tab:has-text('Arcades')")
        self.assertEqual(page.locator("[data-prks-project-detail-view]").count(), 0)

        other = context.new_page()
        other.goto(server.origin + "/#/projects/" + project_id)
        other.wait_for_selector(f"{DETAIL} .prks-page-title:has-text('Arcades')", timeout=15000)
        other.locator(f"{MAIN} #prks-project-overview-edit").click()
        other.locator(f"{MAIN} [data-project-editor=overview] [data-field=title]").fill("Passages")
        other.locator(f"{MAIN} #prks-project-overview-save").click()
        self.drained(other)

        page.wait_for_selector(".prks-workspace-tab:has-text('Passages')", timeout=20000)
        self.assertEqual(page.locator("[data-prks-project-detail-view]").count(), 0)

    def test_an_edit_refused_after_reconnect_keeps_its_text_and_applies_again(self):
        server, page, context = self.start()
        self.index(page)
        project_id = self.create(page, "Arcades")
        self.drained(page)
        o._wait_entity_cached(page, "project", project_id)
        self.offline(page, context)

        page.locator(f"{MAIN} #prks-project-overview-edit").click()
        page.locator(f"{MAIN} [data-project-editor=overview] [data-field=purpose]").fill("Mine")
        page.locator(f"{MAIN} #prks-project-overview-save").click()
        page.wait_for_selector(f"{MAIN} [data-prks-role='project-purpose']:has-text('Mine')")

        other, _ = self.open(server)
        other.evaluate(
            "id => prksSync.store.saveProjectRecord('project', id, id, { purpose: 'Theirs' }, 0)"
            ".then(() => prksSync.changed())", project_id)
        self.drained(other)

        self.reconnect(page, context)
        refused = page.locator(f"{MAIN} [data-prks-project-refused]")
        refused.wait_for(state="visible", timeout=40000)
        self.assertIn("Mine", refused.inner_text())
        page.wait_for_selector(f"{MAIN} [data-prks-role='project-purpose']:has-text('Theirs')")
        self.assertEqual(self.operations(page), [["SET_PROJECT_FIELDS", "conflict"]])

        refused.locator("[data-prks-role='project-refused-apply']").click()
        self.drained(page)
        page.wait_for_selector(f"{MAIN} [data-prks-role='project-purpose']:has-text('Mine')")
        refused.wait_for(state="detached")
        other.evaluate("id => prksNavigate('#/projects/' + id)", project_id)
        other.wait_for_selector(f"{MAIN} [data-prks-role='project-purpose']:has-text('Mine')", timeout=15000)

    def test_unsaved_editor_text_survives_a_reload_and_opens_its_form_again(self):
        _server, page, _context = self.start()
        self.index(page)
        self.create(page, "Minima Moralia")
        self.drained(page)
        page.on("dialog", lambda dialog: dialog.accept())

        page.locator(f"{MAIN} #prks-project-overview-edit").click()
        purpose = page.locator(f"{MAIN} [data-project-editor=overview] [data-field=purpose]")
        purpose.fill("Reflections from damaged life")
        wait_for_async(
            page,
            "() => prksEditorRecovery.runtime().store.listAll()"
            ".then(rows => rows.some(row => row.kind === 'project-record' && row.status === 'active'))",
            timeout=15000, message="the typed text never reached editor recovery storage")

        page.reload()
        page.wait_for_selector(f"{DETAIL} .prks-page-title:has-text('Minima Moralia')", timeout=15000)
        draft = page.locator(f"{MAIN} [data-prks-recovered-draft]")
        draft.wait_for(state="visible", timeout=20000)
        self.assertIn("Reflections from damaged life", draft.inner_text())
        self.assertEqual(self.operations(page), [])

        draft.locator("[data-prks-role='project-recovered-resume']").click()
        purpose.wait_for(state="visible")
        self.assertEqual(purpose.input_value(), "Reflections from damaged life")
        draft.wait_for(state="detached")
        page.locator(f"{MAIN} #prks-project-overview-save").click()
        page.wait_for_selector(f"{MAIN} [data-prks-role='project-purpose']:has-text('Reflections from damaged life')")
        self.drained(page)
        wait_for_async(
            page,
            "() => prksEditorRecovery.runtime().store.listAll()"
            ".then(rows => !rows.some(row => row.kind === 'project-record' && row.status === 'active'))",
            timeout=15000, message="a saved draft stayed in editor recovery storage")


if __name__ == "__main__":
    unittest.main()
