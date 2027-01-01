"""The tab Highlights beside Details: marked text of other files goes into the open note (#2333)."""
from __future__ import annotations

import os
import unittest

from tests.e2e import test_app as app
from tests.e2e.fixtures import WORK_A_TITLE, WORK_B_TITLE, seed_marked_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.pdf_readiness import _wait_pdf_viewer


def load_tests(loader, standard_tests, pattern):
    if os.environ.get("PRKS_E2E") != "1":
        return unittest.TestSuite()
    return standard_tests


_PW = None
_BROWSER = None


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    global _PW, _BROWSER
    try:
        if _BROWSER is not None:
            _BROWSER.close()
    finally:
        if _PW is not None:
            _PW.stop()
        _PW = None
        _BROWSER = None


_NOTE = "() => prksGetFocusedTabContext().getResource('workNotes').editor.value()"
_QUOTE = "> Hello page one\n>\n> ([[pdf:mark-one@%s|Author, p. 1]])"


class HighlightsPanelTests(unittest.TestCase):
    def start(self, title=WORK_B_TITLE, size=(1440, 900), prepare=None, **page_options):
        self.server = AppServer(seed_fn=seed_marked_library)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        if prepare is not None:
            prepare()
        page, self.context, self.collector = open_app_page(_BROWSER, self.server.origin, **page_options)
        self.addCleanup(self.context.close)
        wait_for_async(
            page,
            """async () => (await (await fetch('/api/highlights', { cache: 'no-store' })).json())
                .highlights.every((row) => row.text_state === 'read')""",
            message="the server never read the marked text",
        )
        app._open_work_from_home(page, title)
        self.notes_ready(page)
        page.set_viewport_size({"width": size[0], "height": size[1]})
        return page

    def notes_ready(self, page):
        page.wait_for_function("() => prksGetFocusedTabContext()?.getResource('workNotes')?.editor?.codemirror")

    def cards(self, page):
        return page.locator("#panel-highlights .highlight-card")

    def note_is(self, page, text):
        page.wait_for_function("([read, text]) => (%s)() === text" % _NOTE, arg=["", text])

    def test_the_keyboard_finds_and_inserts_a_highlight_and_undo_takes_the_mark_away(self):
        page = self.start()
        page.locator(".work-notes-editor-wrap .CodeMirror").click()
        page.keyboard.press("Control+Home")
        page.keyboard.insert_text("Unsaved start. ")
        page.locator(".editor-toolbar button.prks-insert-highlight").press("Enter")
        page.wait_for_function("() => document.activeElement?.type === 'search' && !!document.activeElement.closest('#panel-highlights')")
        self.cards(page).nth(2).wait_for()
        self.assertEqual(page.locator("[data-prks-role='highlights-scope'] option:checked").inner_text(), "This folder")
        page.keyboard.insert_text("HELLO one")
        page.wait_for_function("() => document.querySelectorAll('#panel-highlights .highlight-card').length === 1")
        page.keyboard.press("ArrowDown")
        page.wait_for_function("() => document.activeElement?.dataset.prksRole === 'highlight-insert'")
        page.keyboard.press("Enter")
        page.wait_for_function("() => !!document.activeElement.closest('.work-notes-editor-wrap .CodeMirror')")
        self.note_is(page, "Unsaved start. \n\n%s\n\nRelated notes." % (_QUOTE % self.server.ids["work_a"]))
        card = self.cards(page).first
        card.get_by_text("used in this note").wait_for()
        page.keyboard.press("Control+z")
        self.note_is(page, "Unsaved start. Related notes.")
        card.get_by_text("used in this note").wait_for(state="detached")
        self.collector.assert_clean()

    def test_the_end_of_an_untouched_note_and_the_comment_as_the_readers_own_text(self):
        page = self.start()
        page.get_by_role("tab", name="Highlights").click()
        card = self.cards(page).nth(1)
        card.get_by_role("button", name="Insert with comment").click()
        self.note_is(page, "Related notes.\n\n> page two\n>\n> ([[pdf:mark-two@%s|Author, p. 2]])\n\nMy \\*own\\* thought\n\n"
                     % self.server.ids["work_a"])
        page.locator("[data-prks-role='notes-at-end']").wait_for()
        # A page without text has nothing to insert.
        self.assertEqual(self.cards(page).nth(2).get_by_role("button", name="Insert").count(), 0)
        page.locator("[data-prks-role='highlights-meaning']").select_option(label="Evidence")
        page.wait_for_function("() => document.querySelectorAll('#panel-highlights .highlight-card').length === 1")
        page.reload()
        self.notes_ready(page)
        self.cards(page).nth(2).wait_for()
        self.assertEqual(page.get_by_role("tab", name="Highlights").get_attribute("aria-selected"), "true")
        page.get_by_role("tab", name="Highlights").press("ArrowLeft")
        page.locator("#panel-content").get_by_text("Reminders", exact=True).wait_for()

    def test_a_sentence_opens_its_pdf_beside_the_note(self):
        page = self.start()
        page.get_by_role("tab", name="Highlights").click()
        self.cards(page).first.locator("[data-prks-role='highlight-open']").click()
        page.locator(".prks-tile").nth(1).wait_for()
        page.wait_for_function(
            """(id) => { let there = false; prksForEachLiveTabContext((ctx) => {
                there ||= !ctx.suspended && String(ctx.getResource('pdf')?.workId) === id && !!ctx.getResource('pdf').viewer;
            }); return there; }""", arg=self.server.ids["work_a"])
        page.locator("[data-prks-role='pdf-annotation-popup']").wait_for()
        self.assertEqual(page.evaluate("() => prksGetFocusedTabContext().getEntity('work').id"), self.server.ids["work_b"])
        page.locator("#prks-mobile-details-btn").click()
        self.cards(page).nth(1).locator("[data-prks-role='highlight-open']").click()
        page.wait_for_function(
            "() => /page two|My/.test(document.querySelector('[data-prks-role=\"pdf-annotation-popup\"] textarea')?.value || '')")
        self.assertEqual(page.locator(".prks-tile").count(), 2)

    def test_a_full_split_view_shows_the_highlight_in_a_new_tab(self):
        page = self.start(size=(1900, 1000))
        page.evaluate("(id) => { prksNavigate('#/people/' + id, { target: 'tile' }); }", self.server.ids["person"])
        page.wait_for_function("() => prksWorkspaceSnapshot().secondaryTree?.tabId")
        for panes, axis in ((3, "top-bottom"), (4, "left-right")):
            page.evaluate(
                """([id, axis]) => { const tree = prksWorkspaceSnapshot().secondaryTree;
                    prksWorkspaceSplitLeaf(tree.tabId || tree.second.tabId, axis, { hash: '#/works/' + id }); }""",
                [self.server.ids["work_b"], axis])
            page.wait_for_function("(panes) => prksTabContextDebugSnapshot().mountedCount === panes", arg=panes)
        page.evaluate(
            """(id) => { prksShowHighlightBeside({ id: 'mark-one', workId: id, pageIndex: 0 },
                prksGetTabContext(prksWorkspaceSnapshot().mainTabId)); }""", self.server.ids["work_a"])
        page.wait_for_function("(id) => location.hash.startsWith('#/works/' + id)", arg=self.server.ids["work_a"])
        page.locator("[data-prks-role='pdf-annotation-popup']").first.wait_for()

    def test_two_files_that_hold_one_annotation_id_stay_apart(self):
        from backend.domain.annotations import annotation_commands
        from tests.e2e.library_store import library_for

        box = {"origin": {"x": 72, "y": 90}, "size": {"width": 160, "height": 14}}

        def copy():
            library_for(self.server).run(annotation_commands.replace_all, self.server.ids["work_b"], [{
                "id": "mark-one", "type": 9, "pageIndex": 3, "contents": "Copy", "color": "#FFCD45",
                "rect": box, "segmentRects": [box]}], base_set_revision=0)

        page = self.start(prepare=copy)
        _wait_pdf_viewer(page)
        page.wait_for_function("() => prksGetFocusedTabContext().getResource('pdf')?.annotationBaseReady")
        work_a, work_b = self.server.ids["work_a"], self.server.ids["work_b"]
        page.get_by_role("tab", name="Highlights").click()
        same = page.locator("#panel-highlights [data-highlight-id='mark-one']")
        other, own = same.filter(has_text="Hello page one"), same.filter(has_text="Copy")
        other.locator("[data-prks-role='highlight-insert']").click()
        self.note_is(page, "Related notes.\n\n%s\n\n" % (_QUOTE % work_a))
        other.get_by_text("used in this note").wait_for()
        self.assertEqual(page.locator("#panel-highlights [data-used]").count(), 1)

        own.locator("[data-prks-role='highlight-open']").click(modifiers=["ControlOrMeta"])
        page.locator("#prks-workspace-tabs [role='tab']").nth(1).wait_for()
        self.assertEqual(page.locator("[data-prks-role='pdf-annotation-popup']").count(), 0, "this reader keeps its place")

        other.locator("[data-prks-role='highlight-open']").click()
        page.wait_for_function(
            """(id) => { let there = false; prksForEachLiveTabContext((ctx) => {
                there ||= !ctx.suspended && String(ctx.getResource('pdf')?.workId) === id && !!ctx.getResource('pdf').viewer;
            }); return there; }""", arg=work_a)
        page.locator("[data-prks-role='pdf-annotation-popup']").wait_for()
        self.assertEqual(page.evaluate("() => prksGetFocusedTabContext().getEntity('work').id"), work_b)

    def test_a_phone_shows_the_highlight_in_a_new_tab(self):
        page = self.start(size=(390, 844))
        page.evaluate("() => prksShowHighlightsTab(prksGetFocusedTabContext())")
        self.cards(page).first.locator("[data-prks-role='highlight-open']").click()
        page.wait_for_function("(id) => location.hash.startsWith('#/works/' + id)", arg=self.server.ids["work_a"])
        page.locator("[data-prks-role='pdf-annotation-popup']").wait_for()
        self.assertEqual(page.locator("#prks-workspace-tabs [role='tab']").count(), 2)

    def test_a_new_highlight_comes_into_the_list_of_its_file(self):
        page = self.start(WORK_A_TITLE)
        _wait_pdf_viewer(page)
        app._wait_pdf_annotation_durable(page)
        page.get_by_role("tab", name="Highlights").click()
        page.locator("[data-prks-role='highlights-scope']").select_option(label="This file")
        self.cards(page).nth(2).wait_for()
        page.evaluate("() => %s.deleteAnnotation('mark-one')" % app._FOCUSED_VIEWER)
        page.wait_for_function("() => document.querySelectorAll('#panel-highlights .highlight-card').length === 2")

    def test_an_argument_takes_a_highlight_and_its_link_opens_the_pdf(self):
        page = self.start()
        page.evaluate("(id) => { prksNavigate('#/arguments/' + id); }", self.server.ids["argument"])
        page.locator("#prks-arg-edit").click()
        field = page.locator("#prks-arg-text")
        field.click()
        field.press("Control+Home")
        page.get_by_role("button", name="Insert a highlight").press("Enter")
        self.cards(page).nth(2).wait_for()
        page.wait_for_function("() => document.activeElement?.type === 'search'")
        page.keyboard.insert_text("one")
        page.wait_for_function("() => document.querySelectorAll('#panel-highlights .highlight-card').length === 1")
        page.keyboard.press("ArrowDown")
        page.wait_for_function("() => document.activeElement?.dataset.prksRole === 'highlight-insert'")
        page.keyboard.press("Enter")
        inserted = "%s\n\nA first thought." % (_QUOTE % self.server.ids["work_a"])
        page.wait_for_function("(text) => document.activeElement.value === text", arg=inserted)
        self.cards(page).first.get_by_text("used in this text").wait_for()
        page.keyboard.press("Control+z")
        page.wait_for_function("() => document.activeElement.value === 'A first thought.'")
        self.cards(page).first.get_by_text("used in this text").wait_for(state="detached")
        self.cards(page).first.locator("[data-prks-role='highlight-insert']").click()
        page.wait_for_function("(text) => document.activeElement.value === text", arg=inserted)
        page.get_by_role("button", name="Save", exact=True).click()
        link = page.locator("blockquote a", has_text="Author, p. 1")
        link.wait_for()
        page.wait_for_function("() => document.querySelector('#app-container').classList.contains('app-container--hide-right-panel')")
        link.click()
        page.wait_for_function("(id) => location.hash.startsWith('#/works/' + id)", arg=self.server.ids["work_a"])
        page.locator("[data-prks-role='pdf-annotation-popup']").wait_for()

    def test_a_definition_is_edited_in_its_page_and_a_new_page_ends_the_list(self):
        page = self.start()
        page.evaluate("(id) => { prksNavigate('#/concepts/' + id); }", self.server.ids["concept"])
        page.locator("#prks-concept-edit-def").click()
        page.get_by_role("button", name="Insert a highlight").click()
        page.get_by_role("heading", name="Highlights for “Definition”").wait_for()
        page.keyboard.press("Escape")
        page.locator("#panel-highlights").wait_for(state="hidden")
        page.wait_for_function("() => document.activeElement?.dataset.prksRole === 'insert-highlight'")
        page.keyboard.press("Enter")
        self.cards(page).nth(1).wait_for()
        page.go_back()
        page.locator("#panel-highlights").wait_for(state="hidden")
        self.assertTrue(page.locator("[data-prks-role='research-text-form']").is_visible())
        page.get_by_role("button", name="Insert a highlight").click()
        self.cards(page).nth(1).get_by_role("button", name="Insert the quote").click()
        page.wait_for_function("() => document.activeElement.value?.startsWith('Synthetic definition.\\n\\n> page two')")
        page.evaluate("() => { prksNavigate('#/concepts'); }")
        page.get_by_role("button", name="Keep editing", exact=True).click()
        page.keyboard.press("Control+Enter")
        page.locator(".research-md blockquote").wait_for()
        self.assertFalse(page.locator("#panel-highlights").is_visible())
        page.wait_for_function("() => document.activeElement?.id === 'prks-concept-edit-def'")

    def test_the_list_borrows_a_closed_panel_and_gives_it_back(self):
        page = self.start()
        kept = "() => ['prks.ui.detailsPanel', 'prks.ui.fileDetailsPanel'].map((key) => localStorage.getItem(key))"
        page.evaluate("""() => {
            localStorage.setItem('prks.ui.detailsPanel', 'closed');
            localStorage.setItem('prks.ui.fileDetailsPanel', 'open');
        }""")
        page.evaluate("(id) => { prksNavigate('#/concepts/' + id); }", self.server.ids["concept"])
        page.locator("#prks-concept-edit-def").click()
        panel = page.locator("#right-panel")
        panel.wait_for(state="hidden")
        for end in (lambda: page.keyboard.press("Escape"), lambda: page.locator("#prks-mobile-details-btn").click()):
            page.get_by_role("button", name="Insert a highlight").click()
            self.cards(page).nth(1).wait_for()
            end()
            panel.wait_for(state="hidden")
            self.assertIsNone(page.evaluate("() => prksTopLayer()?.className ?? null"))
            self.assertEqual(page.evaluate(kept), ["closed", "open"])

    def test_a_closed_page_keeps_the_drawer_that_shows_another_pane(self):
        page = self.start()
        page.evaluate("(id) => { prksNavigate('#/concepts/' + id); }", self.server.ids["concept"])
        page.locator("#prks-concept-edit-def").wait_for()
        concept = page.evaluate("() => prksGetFocusedTabContext().tabId")
        for at, work in enumerate(("work_a", "work_b")):
            page.evaluate("(id) => { void prksNavigate('#/works/' + id, { target: 'tile' }); }", self.server.ids[work])
            page.locator(".prks-tile--secondary .document-view--work").nth(at).wait_for()
        page.evaluate("(id) => prksWorkspaceFocusTab(id)", concept)
        page.locator("#prks-concept-edit-def").click()
        # The notes of the other panes have a tool with the same name.
        page.locator("[data-prks-role='insert-highlight']").click()
        page.get_by_role("heading", name="Highlights for “Definition”").wait_for()
        page.locator(".prks-tile--secondary").last.focus()
        page.evaluate("() => prksShowHighlightsTab(prksGetFocusedTabContext())")
        self.cards(page).first.wait_for()
        self.assertTrue(page.evaluate("() => document.body.classList.contains('prks-right-panel-open')"))
        self.assertTrue(page.evaluate("(id) => window.prksWorkspaceCloseTab(id)", concept))
        page.locator("#prks-concept-edit-def").wait_for(state="detached")
        self.assertTrue(page.evaluate("() => document.body.classList.contains('prks-right-panel-open')"))
        self.assertTrue(page.locator("#panel-highlights").is_visible())

    def test_a_project_text_takes_a_highlight_from_a_drawer(self):
        page = self.start(size=(390, 844))
        page.evaluate("(id) => { prksNavigate('#/projects/' + id); }", self.server.ids["project"])
        page.locator("#prks-project-overview-edit").click()
        form = page.locator("[data-project-editor='overview']")
        form.get_by_role("button", name="Insert a highlight").first.click()
        page.wait_for_function("() => document.activeElement?.type === 'search'")
        page.keyboard.press("Escape")
        page.wait_for_function("() => document.activeElement?.dataset.prksRole === 'insert-highlight'")
        page.keyboard.press("Enter")
        page.locator("[data-prks-role='highlights-scope']").wait_for()
        page.evaluate("() => prksToggleSidebarDrawer(true)")
        page.wait_for_function("() => document.querySelector('#panel-highlights').hidden", timeout=5000)
        self.assertTrue(page.evaluate("() => document.body.classList.contains('prks-sidebar-open')"))
        page.evaluate("() => prksToggleSidebarDrawer(false)")
        form.get_by_role("button", name="Insert a highlight").first.click()
        scope = page.locator("[data-prks-role='highlights-scope']")
        self.assertEqual(scope.locator("option").all_inner_texts(), ["Project: Synthetic project", "Whole library"])
        scope.select_option(label="Whole library")
        self.cards(page).first.get_by_role("button", name="Insert the quote").click()
        page.wait_for_function("() => !document.body.classList.contains('prks-right-panel-open')")
        self.assertEqual(form.locator("[data-field='purpose']").input_value(),
                         "Read pages\n\n“Hello page one” ([[pdf:mark-one@%s|Author, p. 1]])" % self.server.ids["work_a"])
        form.locator("[data-prks-role='highlight-at-end']").wait_for()
        form.get_by_role("button", name="Save", exact=True).click()
        page.locator("[data-prks-role='project-purpose'] a", has_text="Author, p. 1").wait_for()

    def test_a_phone_closes_the_drawer_and_offline_the_stored_highlights_stay(self):
        page = self.start(size=(390, 844), service_workers="allow")
        page.evaluate("() => prksShowHighlightsTab(prksGetFocusedTabContext())")
        self.cards(page).nth(2).wait_for()
        self.context.set_offline(True)
        page.get_by_role("searchbox", name="Search highlights").fill("two")
        page.wait_for_function("() => document.querySelectorAll('#panel-highlights .highlight-card').length === 1")
        page.locator("#panel-highlights").get_by_text("stored on this device").wait_for()
        self.cards(page).first.locator("[data-prks-role='highlight-insert']").click()
        page.wait_for_function("() => !document.body.classList.contains('prks-right-panel-open')")
        page.wait_for_function("() => (%s)().includes('[[pdf:mark-two@')" % _NOTE)
        page.locator("[data-prks-role='notes-at-end']").wait_for()


if __name__ == "__main__":
    unittest.main()


def seed_marked_library_with_passage(storage_root):
    """The marked library with a Passage on page 2 of Work A that no highlight holds."""
    from backend.domain.passages import commands as passages
    from backend.domain.works import work_commands
    from backend.storage.config import StorageConfig
    from backend.storage.objects import LocalFilesystemStorage
    from tests.e2e.fixtures import current_context, open_library
    from tests.request_keys import test_key

    ids = seed_marked_library(storage_root)
    config = StorageConfig.for_testing(storage_root)
    db, context, storage = open_library(config).database, current_context(), LocalFilesystemStorage.for_config(config)
    work = work_commands.detail(db, context, ids["work_a"])
    assert work is not None
    asset = work["primary_asset_id"]
    seen = passages.pages(db, context, storage, asset)
    assert seen is not None
    passages.create(db, context, storage, {
        "asset_id": asset, "base_document_version": seen["document_version"],
        "page_index_start": 1, "page_index_end": 1, "quote": "Rivers bend on this page", "title": "Meander",
        "geometry": [{"page_index": 1, "rects": [[40, 45, 120, 65]]}], "capture_method": "pdf_text",
    }, test_key("POST /api/passages"))
    return ids


class SearchHighlightsTests(unittest.TestCase):
    """The tab Highlights on the Search page (#2332)."""

    def start(self):
        self.server = AppServer(seed_fn=seed_marked_library_with_passage)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        page, context, self.collector = open_app_page(_BROWSER, self.server.origin)
        self.addCleanup(context.close)
        wait_for_async(
            page,
            """async () => (await (await fetch('/api/highlights', { cache: 'no-store' })).json())
                .highlights.every((row) => row.text_state === 'read')""",
            message="the server never read the marked text",
        )
        return page

    def test_a_search_shows_the_marked_sentences_and_back_returns_to_them(self):
        page = self.start()
        page.evaluate("() => { prksNavigate('#/search?any=1&q=page'); }")
        tab = page.get_by_role("tab", name="Highlights")
        page.wait_for_function("() => document.querySelector('[data-search-tab=highlights]')?.textContent.trim() === 'Highlights 3'")
        page.get_by_role("tab", name="Files").press("ArrowRight")
        rows = page.locator(".search-highlight")
        self.assertEqual(rows.count(), 3)
        self.assertFalse(page.locator("[data-prks-search-results]").is_visible())
        self.assertEqual(rows.first.locator("mark").all_inner_texts(), ["page"])
        self.assertEqual(rows.first.locator(".search-highlight__source").inner_text(), f"{WORK_A_TITLE} · p. 1")
        page.locator("[data-search-highlights-meaning]").select_option(label="Evidence")
        page.wait_for_function("() => document.querySelectorAll('.search-highlight').length === 1")
        self.assertEqual(rows.locator(".search-highlight__comment").inner_text(), "My *own* thought")
        self.assertEqual(tab.inner_text(), "Highlights 3")
        rows.get_by_role("link").focus()
        page.keyboard.press("Enter")
        page.locator("[data-prks-role='pdf-annotation-popup']").wait_for()
        page.wait_for_function(
            "() => document.querySelector('[data-prks-role=\"pdf-annotation-popup\"] textarea')?.value === 'My *own* thought'")
        page.get_by_role("link", name="Search results").click()
        rows.nth(2).wait_for()
        self.assertEqual(tab.get_attribute("aria-selected"), "true")
        page.get_by_role("link", name="Saved Passage. Rivers bend on this page").click()
        _wait_pdf_viewer(page)
        page.wait_for_function("() => prksGetFocusedTabContext().getResource('pdf').viewer.getCurrentPage() === 2")
        self.collector.assert_clean()

    def test_each_visit_of_a_search_keeps_its_own_tab(self):
        page = self.start()
        tab = page.locator("[data-search-tab][aria-selected=true]")
        go = "(hash) => { prksNavigate(hash); }"
        page.evaluate(go, "#/search?any=1&q=page")
        page.get_by_role("tab", name="Highlights").click()
        page.locator(".search-highlight").first.wait_for()
        page.evaluate("async () => { await handleRoute(); }")
        page.locator(".search-highlight").first.wait_for()
        self.assertEqual(tab.get_attribute("data-search-tab"), "highlights")
        page.evaluate(go, "#/recent")
        tab.wait_for(state="detached")
        page.evaluate(go, "#/search?any=1&q=page")
        tab.wait_for()
        self.assertEqual(tab.get_attribute("data-search-tab"), "files")
        page.go_back()
        tab.wait_for(state="detached")
        page.go_back()
        tab.wait_for()
        self.assertEqual(tab.get_attribute("data-search-tab"), "highlights")

    def test_the_highlights_are_found_when_the_files_have_no_answer(self):
        page = self.start()
        page.route(self.server.origin + "/api/search?**", lambda call: call.fulfill(status=500, body="{}"))
        page.evaluate("() => { prksNavigate('#/search?any=1&q=page'); }")
        page.locator("[data-prks-search-failed]").wait_for()
        self.assertEqual(page.get_by_role("tab", name="Files").inner_text().strip(), "Files")
        page.get_by_role("tab", name="Highlights").click()
        page.locator(".search-highlight").nth(2).wait_for()
        self.assertFalse(page.locator("[data-prks-search-failed]").is_visible())

    def test_a_search_for_highlights_opens_their_tab(self):
        page = self.start()
        page.evaluate("() => { prksNavigate('#/search?any=1&q=!h%20page'); }")
        page.wait_for_function("() => document.querySelector('[data-search-tab=highlights]')?.textContent.trim() === 'Highlights 3'")
        self.assertEqual(page.locator("[data-search-tab][aria-selected=true]").get_attribute("data-search-tab"), "highlights")
        self.assertEqual(page.locator("[data-search-tab=notes]").count(), 0)
        self.assertEqual(page.locator(".search-highlight").count(), 3)
        page.evaluate("() => { prksNavigate('#/search?any=1&q=!h%20page%20!y%201000'); }")
        page.get_by_text("No highlight has these words in its text or its comment.").wait_for()

    def test_a_search_with_an_author_has_no_highlights(self):
        page = self.start()
        page.evaluate("() => { prksNavigate('#/search?q=page&author=Author'); }")
        page.locator("[data-search-clear]").wait_for()
        self.assertEqual(page.locator("[data-search-tab]").count(), 0)
        page.evaluate("() => { prksNavigate('#/search?any=1&q=scan'); }")
        page.get_by_role("tab", name="Highlights").click()
        page.get_by_text("No highlight has these words in its text or its comment.").wait_for()
