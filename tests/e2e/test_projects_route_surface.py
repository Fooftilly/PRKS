"""Research Projects index and detail through the real workspace path.

Owner isolation, keyed creates and conflict refusals are covered in the
projects Vitest files and tests/pg/test_projects.py. This module keeps the
browser boundary: sidebar navigation, dialogs, hash navigation and reload.
"""
from __future__ import annotations

import os
import unittest
import zipfile
from xml.etree import ElementTree

from tests.e2e.fixtures import seed_library
from tests.e2e.harness import wait_for_async, AppServer, open_app_page, require_chromium
from tests.narrowing import require


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


MAIN = ".prks-tile--main"


def seed_project(storage_root):
    """A Project with a question and one below it, a file, a passage and a Note."""
    from backend.domain.identity.authorization import Capability
    from backend.domain.identity.library_scope import library_command
    from backend.domain.notes import notes
    from backend.domain.passages import commands as passages
    from backend.domain.projects import commands as projects
    from backend.domain.works import work_commands
    from backend.storage.config import StorageConfig
    from backend.storage.objects import LocalFilesystemStorage
    from tests.e2e.fixtures import current_context, open_library
    from tests.request_keys import test_key

    ids = seed_library(storage_root)
    config = StorageConfig.for_testing(storage_root)
    ctx, db = current_context(), open_library(config).database
    storage = LocalFilesystemStorage.for_config(config)
    asset = require(work_commands.detail(db, ctx, ids["work_a"]))["primary_asset_id"]
    passage = passages.create(db, ctx, storage, {
        "asset_id": asset, "base_document_version": require(passages.pages(db, ctx, storage, asset))["document_version"],
        "page_index_start": 0, "page_index_end": 0, "quote": "The sea rises", "title": "Tides",
        "geometry": [{"page_index": 0, "rects": [[40, 45, 120, 65]]}], "capture_method": "pdf_text",
    }, test_key("POST /api/passages"))
    note = "N-%032X" % 1
    library_command(db, ctx, Capability.EDIT_LIBRARY, lambda scope: notes.create(scope, note, {
        "title": "Water marks", "text": "# What I saw\n\nSee [[work:%s|Old]].[^1]\n\n[^1]: By hand." % ids["work_b"]}))
    project = projects.create(db, ctx, {"title": "Coast", "purpose": "Why it moves"}, test_key("POST /api/projects"))["id"]
    asked = projects.create_question(db, ctx, project, {"statement": "How fast?"}, test_key("POST /api/projects/{id}/questions"))["id"]
    projects.create_question(db, ctx, project, {"statement": "Since when?", "parent_question_id": asked}, test_key("POST /api/projects/{id}/questions"))
    for kind, target, role in (
        ("work", ids["work_b"], "supports"), ("passage", passage["id"], "supports"), ("note", note, "related"),
    ):
        projects.add_link(db, ctx, project, {"target": {"type": kind, "id": target}, "question_id": asked, "role": role})
    return {**ids, "project": project}


class ProjectsRouteSurfaceTests(unittest.TestCase):
    def start(self, seed=seed_library):
        server = AppServer(seed_fn=seed)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(
            _BROWSER, server.origin, service_workers="allow"
        )
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return server, page

    def answer_prompt(self, page, text):
        field = page.locator("#prks-modal-confirm .prks-modal-prompt__input")
        field.wait_for(state="visible")
        field.fill(text)
        page.locator("#prks-modal-confirm-ok").click()

    def pick(self, page, label):
        window = page.locator("#link-records-modal")
        page.locator("#link-records-modal[data-prks-dialog-ready]").wait_for()
        window.locator("#link-records-search").fill(label)
        window.locator(".link-row__main", has_text=label).first.click()
        window.locator("[data-link-records='link']").click()
        window.wait_for(state="hidden")

    def test_several_records_are_linked_with_the_keyboard_also_offline(self):
        from playwright.sync_api import expect

        _server, page = self.start()
        page.evaluate("() => { prksNavigate('#/projects'); }")
        page.locator(f"{MAIN} #prks-project-new").click()
        self.answer_prompt(page, "Coast")
        link = page.locator(f"{MAIN} #prks-project-link-record")
        link.click()
        page.locator("#link-records-modal[data-prks-dialog-ready]").wait_for()
        search = page.locator("#link-records-search")
        expect(search).to_be_focused()
        page.keyboard.type("E2E Rel")
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Space")
        page.keyboard.press("ArrowUp")
        search.fill("E2E Author")
        page.keyboard.press("Enter")
        expect(page.locator("[data-link-records='link']")).to_have_text("Link 2 records")
        page.context.set_offline(True)
        page.keyboard.press("Control+Enter")
        expect(page.locator("#link-records-modal")).to_be_hidden()
        expect(link).to_be_focused()
        rows = page.locator(f"{MAIN} .prks-project-link")
        expect(rows).to_have_count(2)

        link.click()
        search.fill("E2E Related Work")
        expect(page.locator(".link-row", has_text="E2E Related Work").locator("input")).to_be_disabled()
        search.fill("E2E")
        page.locator(".link-row:not(.link-row--linked) input").first.check()
        page.locator("#link-records-modal .close-btn").click()
        discard = page.get_by_role("alertdialog")
        expect(discard).to_be_visible()
        page.keyboard.press("Escape")
        expect(discard).to_be_hidden()
        page.locator(".link-row--chosen input").uncheck()
        page.locator("#link-records-modal .close-btn").click()
        expect(page.locator("#link-records-modal")).to_be_hidden()
        page.context.set_offline(False)
        wait_for_async(page, "async () => (await window.prksDurableOperationsOrNone()).length === 0")
        page.reload()
        expect(rows).to_have_count(2)

    def test_a_whole_project_becomes_one_word_file(self):
        server, page = self.start(seed_project)
        page.evaluate("id => { prksNavigate('#/projects/' + id); }", server.ids["project"])
        tool = page.locator(f"{MAIN} [data-prks-role='project-document']")
        tool.click()
        panel = page.locator("[data-notes-export]")
        panel.get_by_text("Bibliography of the cited files (2)").wait_for()
        with page.expect_download() as download:
            panel.get_by_role("button", name="Save", exact=True).click()
        self.assertEqual(download.value.suggested_filename, "Coast.docx")
        with zipfile.ZipFile(download.value.path()) as archive:
            body = ElementTree.fromstring(archive.read("word/document.xml"))
            self.assertIn("By hand.", "".join(ElementTree.fromstring(archive.read("word/footnotes.xml")).itertext()))
        word = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
        lines = []
        for paragraph in body.iter(f"{word}p"):
            style = paragraph.find(f"{word}pPr/{word}pStyle")
            lines.append(("" if style is None else style.get(f"{word}val"), "".join(t.text or "" for t in paragraph.iter(f"{word}t"))))
        self.assertEqual([line for line in lines if (line[0] or "").startswith("Heading")], [
            ("Heading1", "How fast?"), ("Heading2", "Water marks"), ("Heading3", "What I saw"), ("Heading2", "Since when?"),
            ("Heading1", "Bibliography")])
        text = "\n".join(line[1] for line in lines)
        self.assertIn("The sea rises", text)
        self.assertIn("See (E2E Related Work, n.d.).", text)
        self.assertNotIn("[[", text)

        page.keyboard.press("Escape")
        panel.wait_for(state="hidden")
        page.set_viewport_size({"width": 390, "height": 844})
        page.context.set_offline(True)
        tool.click()
        panel.get_by_text("PRKS does not answer. The citations need a connection.").wait_for()
        box = require(panel.bounding_box())
        self.assertGreaterEqual(box["x"], 0)
        self.assertLessEqual(box["x"] + box["width"], 390)

    def test_create_edit_link_and_delete_round_trip(self):
        server, page = self.start()

        page.locator("#sidebar a.nav-link[href='#/projects']").click()
        page.wait_for_selector(f"{MAIN} [data-prks-projects-index-view]", timeout=15000)
        page.wait_for_selector(f"{MAIN} #prks-project-new-empty", timeout=15000)

        page.locator(f"{MAIN} #prks-project-new").click()
        self.answer_prompt(page, "Late style")
        page.wait_for_function("() => /^#\\/projects\\/RP-[0-9A-F]{32}$/.test(location.hash)")
        page.wait_for_selector(f"{MAIN} [data-prks-project-detail-view] .prks-page-title", timeout=15000)
        self.assertIn(
            "Late style",
            page.locator(f"{MAIN} [data-prks-project-detail-view] .prks-page-title").inner_text(),
        )

        page.set_viewport_size({"width": 320, "height": 720})
        page.locator(f"{MAIN} #prks-project-overview-edit").click()
        overview = page.locator(f"{MAIN} [data-project-editor=overview]")
        overview.get_by_role("radio", name="Active").press("ArrowRight")
        self.assertTrue(overview.get_by_role("radio", name="Paused").is_checked())
        page.locator(f"{MAIN} [data-project-editor=overview] [data-field=purpose]").fill("Adorno on Beethoven")
        page.locator(f"{MAIN} #prks-project-overview-save").click()
        page.wait_for_selector(f"{MAIN} [data-prks-role='project-purpose']:has-text('Adorno on Beethoven')")

        page.locator(f"{MAIN} #prks-project-add-question").click()
        self.answer_prompt(page, "What is late style?")
        question = page.locator(f"{MAIN} [data-prks-project-question]").first
        question.wait_for(state="visible")
        self.assertIn("What is late style?", question.inner_text())
        question.get_by_role("button", name="Add an answer").click()
        self.pick(page, "E2E Related Work")
        answer = question.locator("[data-prks-evidence=answer]")
        answer.get_by_role("button", name="Edit").click()
        answer.get_by_role("radio", name="Related").check()
        answer.get_by_role("button", name="Save").click()
        question.locator("[data-prks-evidence=related]").wait_for()
        question.locator("[data-prks-role=project-question-edit]").click()
        question.get_by_role("radio", name="Partly answered").check()
        question.get_by_role("button", name="Save").click()
        question.locator("[data-prks-role=project-question-state]:has-text('Partly answered')").wait_for()
        page.set_viewport_size({"width": 1280, "height": 900})
        question.locator("[data-prks-role=project-question-add-sub]").click()
        self.answer_prompt(page, "Is it a period or a manner?")
        question.locator("[data-prks-project-question]").wait_for()
        self.assertIn("2 questions", page.locator(f"{MAIN} .prks-rel-summary").inner_text())
        self.assertEqual(
            page.locator(f"{MAIN} section[aria-labelledby=prks-project-questions-h] .research-entity__section-count")
            .inner_text(), "2",
        )

        page.locator(f"{MAIN} #prks-project-add-problem").click()
        self.answer_prompt(page, "No study reads the sketches")
        page.wait_for_selector(f"{MAIN} .prks-project-question:has-text('Your claim')")

        problem = page.locator(f"{MAIN} .prks-project-question:has-text('Your claim')")
        problem.locator("[data-prks-role='project-add-supporting']").click()
        self.pick(page, "E2E Related Work")
        page.wait_for_selector(f"{MAIN} [data-prks-evidence='supports']:has-text('E2E Related Work')")

        page.locator(f"{MAIN} #prks-project-link-record").click()
        self.pick(page, "E2E Author")
        page.wait_for_selector(f"{MAIN} [data-prks-link-group='person']:has-text('E2E Author')")

        page.reload()
        page.wait_for_selector(f"{MAIN} [data-prks-project-detail-view] .prks-page-title", timeout=15000)
        self.assertEqual(page.locator(f"{MAIN} [data-prks-project-question]").count(), 3)
        self.assertIn("Paused", page.locator(f"{MAIN} .prks-page-header").inner_text())
        self.assertIn("Partly answered", question.inner_text())
        self.assertIn("E2E Related Work", question.locator("[data-prks-evidence=related]").inner_text())
        self.assertIn(
            "Adorno on Beethoven",
            page.locator(f"{MAIN} [data-prks-role='project-purpose']").inner_text(),
        )

        project_hash = page.evaluate("() => location.hash")
        page.evaluate("id => prksNavigate('#/people/' + id)", server.ids["person"])
        page.wait_for_selector(
            f"{MAIN} [data-prks-project-references] [data-prks-role='project-reference']:has-text('Late style')",
            timeout=15000,
        )
        page.evaluate("hash => prksNavigate(hash)", project_hash)
        page.wait_for_selector(f"{MAIN} #prks-project-delete", timeout=15000)

        page.locator(f"{MAIN} #prks-project-delete").click()
        page.locator("#prks-modal-confirm-ok").click()
        page.wait_for_function("() => location.hash === '#/projects'")
        page.wait_for_selector(f"{MAIN} #prks-project-new-empty", timeout=15000)

    def test_overview_fields_stay_clear_of_the_pinned_save_bar(self):
        server, page = self.start()
        page.set_viewport_size({"width": 390, "height": 535})
        page.goto(server.origin + "/#/projects")
        page.wait_for_selector(f"{MAIN} #prks-project-new-empty", timeout=15000)
        page.locator(f"{MAIN} #prks-project-new").click()
        self.answer_prompt(page, "Late style")
        page.wait_for_selector(f"{MAIN} [data-prks-project-detail-view] .prks-page-title", timeout=15000)
        page.locator(f"{MAIN} #prks-project-overview-edit").click()
        title = page.locator(f"{MAIN} [data-project-editor=overview] [data-field=title]")
        title.wait_for(state="visible")
        title.focus()
        overlaps = []
        for _ in range(8):
            page.keyboard.press("Tab")
            overlap = page.evaluate(
                """() => {
                  const field = document.activeElement;
                  const bar = document.querySelector('.prks-tile--main [data-prks-sticky-actions]');
                  if (!field || !bar || bar.contains(field) || !field.matches('input, textarea')) return null;
                  const f = field.getBoundingClientRect();
                  const b = bar.getBoundingClientRect();
                  return { field: field.getAttribute('data-field') || field.type, bottom: f.bottom, barTop: b.top };
                }"""
            )
            if overlap and overlap["bottom"] > overlap["barTop"]:
                overlaps.append(overlap)
        self.assertEqual(overlaps, [])

    def test_a_project_shows_in_the_research_graph_with_its_linked_records(self):
        server, page = self.start()
        page.evaluate("() => prksNavigate('#/projects')")
        page.wait_for_selector(f"{MAIN} #prks-project-new", timeout=15000)
        page.locator(f"{MAIN} #prks-project-new").click()
        self.answer_prompt(page, "Late style")
        page.wait_for_function("() => /^#\\/projects\\/RP-[0-9A-F]{32}$/.test(location.hash)")
        project_id = page.evaluate("() => location.hash.slice('#/projects/'.length)")
        page.locator(f"{MAIN} #prks-project-link-record").click()
        self.pick(page, "E2E Author")
        page.wait_for_selector(f"{MAIN} [data-prks-link-group='person']:has-text('E2E Author')")
        wait_for_async(
            page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message="the Project operations never retired")

        page.locator(f"{MAIN} #prks-project-view-graph").click()
        page.wait_for_function("() => { const d = prksGetResearchGraphDebug(); return !!(d && d.cy); }")
        shown = """([project, person]) => {
            const d = prksGetResearchGraphDebug();
            const el = id => d && d.cy && d.cy.getElementById(id);
            const visible = id => { const n = el(id); return !!n && n.length > 0 && n.style('display') !== 'none'; };
            return [visible('project:' + project), visible('person:' + person),
                visible('project_link:project:' + project + '>person:' + person)];
        }"""
        ids = [project_id, server.ids["person"]]
        page.wait_for_function(f"ids => ({shown})(ids).every(Boolean)", arg=ids, timeout=30000)
        toggle = page.locator(f"{MAIN} [data-graph-filter='projects']")
        self.assertTrue(toggle.is_checked())
        self.assertTrue(toggle.is_enabled())

        page.evaluate("() => { window.__graphShown = prksGetResearchGraphDebug().cy; }")
        page.locator(f"{MAIN} [data-prks-role='graph-filters-toggle']").click()
        toggle.uncheck()
        page.wait_for_function(f"ids => !({shown})(ids).some(Boolean)", arg=ids, timeout=15000)
        self.assertTrue(page.evaluate(
            """() => {
                const cy = prksGetResearchGraphDebug().cy;
                return cy === window.__graphShown && !cy.destroyed() && cy.nodes().length > 0;
            }"""), "the graph did not stay mounted with the Projects hidden")

    def test_a_person_only_a_project_links_is_shown_when_the_graph_opens_on_them(self):
        server, page = self.start()
        person_id = page.evaluate(
            """async () => {
                const res = await prksRequest('/api/persons', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ first_name: 'Linked', last_name: 'Only', aliases: '' }),
                });
                return (await res.json()).id;
            }"""
        )
        page.evaluate("() => prksNavigate('#/projects')")
        page.wait_for_selector(f"{MAIN} #prks-project-new", timeout=15000)
        page.locator(f"{MAIN} #prks-project-new").click()
        self.answer_prompt(page, "Late style")
        page.wait_for_function("() => /^#\\/projects\\/RP-[0-9A-F]{32}$/.test(location.hash)")
        page.locator(f"{MAIN} #prks-project-link-record").click()
        self.pick(page, "Linked Only")
        page.wait_for_selector(f"{MAIN} [data-prks-link-group='person']:has-text('Linked Only')")
        wait_for_async(
            page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message="the Project operations never retired")

        page.evaluate("id => prksNavigate('#/people/' + id)", person_id)
        page.wait_for_function(
            "id => { const p = prksFocusedEntity('person'); return !!p && p.id === id; }", arg=person_id)
        page.evaluate("() => prksPersonViewInGraph()")
        page.wait_for_function(
            """id => {
                const d = prksGetResearchGraphDebug();
                const n = d && d.cy && d.cy.getElementById('person:' + id);
                return !!n && n.length > 0 && n.style('display') !== 'none' && n.selected();
            }""",
            arg=person_id, timeout=30000)
        self.assertTrue(page.locator(f"{MAIN} [data-graph-filter='projects']").is_checked())


    def test_a_cleared_link_search_keeps_the_first_click_on_a_result(self):
        server, page = self.start()
        page.evaluate("() => prksNavigate('#/projects')")
        page.wait_for_selector(f"{MAIN} #prks-project-new", timeout=15000)
        page.locator(f"{MAIN} #prks-project-new").click()
        self.answer_prompt(page, "Late style")
        page.wait_for_function("() => /^#\\/projects\\/RP-[0-9A-F]{32}$/.test(location.hash)")
        project_id = page.evaluate("() => location.hash.slice('#/projects/'.length)")
        wait_for_async(
            page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message="the Project create never retired")
        statuses = page.evaluate(
            """async ([project, work]) => {
                const statuses = [];
                for (let page = 1; page <= 6; page += 1) {
                    const headers = Object.assign({ 'Content-Type': 'application/json' },
                        await prksLibraryEpochHeaders(), { 'PRKS-Request-Key': crypto.randomUUID() });
                    const body = JSON.stringify({ target: { type: 'work', id: work }, locator: 'p. ' + page });
                    const res = await fetch('/api/projects/' + project + '/links', { method: 'POST', headers, body });
                    statuses.push(res.status);
                }
                return statuses;
            }""",
            [project_id, server.ids["work_a"]],
        )
        self.assertEqual(statuses, [201] * 6)
        page.reload()
        links = page.locator(f"{MAIN} [data-prks-project-link]")
        page.wait_for_function(
            "sel => document.querySelectorAll(sel).length === 6",
            arg=f"{MAIN} [data-prks-project-link]", timeout=15000)

        search = page.locator(f"{MAIN} .project-link-filter input")
        search.fill("p.")
        for left in (5, 4):
            links.first.locator("[data-prks-role='project-link-remove']").click()
            page.wait_for_function(
                "([sel, n]) => document.querySelectorAll(sel).length === n",
                arg=[f"{MAIN} [data-prks-project-link]", left], timeout=15000)
        self.assertEqual(links.count(), 4)
        wait_for_async(
            page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=40000, message="the link removals never retired")

        search.focus()
        page.keyboard.press("Escape")
        self.assertEqual(search.input_value(), "")
        links.first.locator(".prks-project-link__title").click()
        page.wait_for_function(
            "id => location.hash === '#/works/' + encodeURIComponent(id)",
            arg=server.ids["work_a"], timeout=10000)


if __name__ == "__main__":
    unittest.main()
