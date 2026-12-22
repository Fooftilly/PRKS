"""Real Chromium + real PRKS server scenarios. Collected only when PRKS_E2E=1."""
from __future__ import annotations

import base64
import os
import json
import re
import time
import unittest
from contextlib import nullcontext
from urllib.parse import unquote, urlparse

from tests.e2e.fixtures import (
    EXTERNAL_STAMP_COMMENT,
    EXTERNAL_UNDERLINE_COMMENT,
    IMPORTED_HIGHLIGHT_COMMENT,
    MINIMAL_PDF,
    PERSON_DISPLAY,
    WORK_A_TITLE,
    WORK_B_TITLE,
    seed_graph_context_library,
    seed_external_markup_library,
    seed_imported_highlight_library,
    seed_library,
    seed_person_profile_draft_library,
)
from tests.e2e.harness import (
    AppServer,
    FixtureServer,
    PageCollector,
    open_app_page,
    profile_e2e_phase,
    require_chromium,
    wait_for_async,
)
from tests.e2e.pdf_readiness import _wait_pdf_tab, _wait_pdf_viewer
from tests.narrowing import require
from tests.ux_tour.fixtures import TAG_NAMES, seed_ux_tour_library

NOTES = """# E2E Research Note

This note links [[concept:Culture Industry]] to the work.

**Bold text**

| A | B |
|---|---|
| 1 | 2 |

<img src=x onerror=alert(1)>
"""

_FOCUSED_PDF = """(() => {
    const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
    return (ctx && ctx.getResource) ? ctx.getResource('pdf') : null;
})()"""

_FOCUSED_VIEWER = """(() => {
    const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
    const pdf = (ctx && ctx.getResource) ? ctx.getResource('pdf') : null;
    return pdf && pdf.viewer ? pdf.viewer : null;
})()"""

_FOCUSED_WORK_NOTES = """(() => {
    const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
    const wn = (ctx && ctx.getResource) ? ctx.getResource('workNotes') : null;
    return wn && wn.editor ? wn.editor : wn;
})()"""


def load_tests(loader, standard_tests, pattern):
    if os.environ.get("PRKS_E2E") != "1":
        return unittest.TestSuite()
    return standard_tests


_GRAPH_HAS_NODES = """() => {
    const d = window.prksGetResearchGraphDebug && window.prksGetResearchGraphDebug();
    return !!(d && d.cy && d.cy.nodes().length > 0);
}"""

_GRAPH_DESTROYED = """() => {
    const d = window.prksGetResearchGraphDebug && window.prksGetResearchGraphDebug();
    return !d || !d.cy;
}"""


def _click_graph_node(page, node_id):
    """Selects a Cytoscape graph node through a real mouse click -- never
    `window.selectGraphNode(...)` as a substitute for the interaction. Internal
    instrumentation (`prksGetResearchGraphDebug()`) only calculates WHERE to click (the
    node's live rendered position, translated into page coordinates via the Cytoscape
    container's bounding box); if a prior interaction (e.g. Graph Find, or selecting a
    different node) left the current viewport panned/zoomed such that this node isn't
    actually visible, it's brought into view first -- the Cytoscape equivalent of a DOM
    `scroll_into_view_if_needed()`, not a substitute for the click itself. The click is a
    real `page.mouse.click(...)`, and selection is then confirmed via the same debug hook
    other tests already use."""
    point = page.evaluate(
        """(nodeId) => {
            const debug = window.prksGetResearchGraphDebug && window.prksGetResearchGraphDebug();
            const cy = debug && debug.cy;
            const node = cy && cy.getElementById(nodeId);
            if (!node || !node.length) return null;
            // Always centre: after Find/filter a node can sit near the edge with
            // a centre still "on canvas" while its body is not hittable — the
            // click then lands on empty canvas and clears selection.
            cy.center(node);
            const rect = cy.container().getBoundingClientRect();
            const p = node.renderedPosition();
            return { x: rect.left + p.x, y: rect.top + p.y };
        }""",
        arg=node_id,
    )
    if point is None:
        raise AssertionError("graph node %r not found in the live Cytoscape instance" % node_id)
    page.mouse.click(point["x"], point["y"])
    page.wait_for_function("(id) => window.getSelectedGraphNodeId() === id", arg=node_id)


def _expand_research(page):
    toggle = page.locator('[data-nav-disclosure-toggle="research"]')
    if toggle.get_attribute("aria-expanded") != "true":
        toggle.click()
    page.locator("#prks-nav-research-children").wait_for(state="visible")


def _focused_back_href(page, timeout=30000):
    """Contextual-back href of the *focused* tab.

    A bare `.prks-nav-back` locator is ambiguous while a tab switch is in
    flight: the outgoing and incoming tabs both have one in the DOM for a
    moment, which is a strict-mode violation rather than a wrong answer. Scope
    to the focused TabContext, the way the workspace tests elsewhere do.
    """
    page.wait_for_function(
        """() => {
            const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
            return !!(ctx && ctx.root && ctx.root.querySelector('.prks-nav-back'));
        }""",
        timeout=timeout,
    )
    return page.evaluate(
        """() => {
            const ctx = window.prksGetFocusedTabContext();
            const back = ctx.root.querySelector('.prks-nav-back');
            return back ? back.getAttribute('href') : null;
        }"""
    )


def _server_work_title(server, work_id):
    """The title the server actually stores, read from the database rather
    than from the page -- the point of a durable-first assertion is that the
    two can legitimately disagree until an operation is acknowledged."""
    from backend.domain.works import work_commands
    from tests.e2e.library_store import library_for
    return require(library_for(server).run(work_commands.detail, work_id))["title"]


def _wait_queue_drained(page):
    """Waits until every queued operation (such as opening a Work) has landed.

    Each send first re-reads the session, so on a slow runner an open-Work
    operation can still be sending when a test starts holding sends. Tests that
    hold or count sends wait for this first, so the held send is their own.
    """
    wait_for_async(
        page,
        "() => prksSync.store.listOperations().then(r => r.length === 0)",
        timeout=20000,
        message="earlier queued operations never landed",
    )


def _open_work_from_home(page, title, *, profile_prefix=None):
    """Use the real Folders → Recently Added → Work UI path.

    A supplied prefix opts this one invocation into navigation subphase
    diagnostics; ordinary callers use the identical interactions unprofiled.
    """
    def stage(name):
        if profile_prefix is None:
            return nullcontext()
        return profile_e2e_phase(f"{profile_prefix}_link_nav_{name}")

    with stage("folders"):
        page.locator('#sidebar a.nav-link[href="#/folders"]').click()
        page.wait_for_function("() => location.hash === '#/folders'")
    with stage("recent"):
        tab = page.locator('.prks-folder-library__tab-btn[data-tab="recently-added"]')
        with stage("recent_click"):
            tab.click()
        with stage("recent_card"):
            page.locator(".card-title", has_text=title).wait_for()
    with stage("card_click"):
        page.locator(".card-title", has_text=title).click()
    with stage("work_ready"):
        page.wait_for_function(
            "title => decodeURIComponent(location.hash).indexOf('/works/') !== -1 && document.body.innerText.indexOf(title) !== -1",
            arg=title,
        )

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


class _BrowserE2E(unittest.TestCase):
    def _start_app(self, seed_fn=seed_library, *, install_clock=False):
        server = AppServer(seed_fn=seed_fn)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(
            _BROWSER, server.origin, install_clock=install_clock,
        )
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        return server, page, collector


class AppShellAndNavigationTests(_BrowserE2E):
    def test_app_loads_and_real_navigation(self):
        server, page, _collector = self._start_app()
        page.wait_for_selector("#sidebar")
        self.assertIn("PRKS", page.locator(".sidebar-header").inner_text())
        self.assertEqual(page.evaluate("() => location.hash"), "#/folders")
        # The first Tab must bypass shell navigation without changing the route.
        page.locator(".prks-folder-library__tab-btn").first.wait_for()
        page.keyboard.press("Tab")
        self.assertEqual(page.evaluate("document.activeElement.id"), "prks-skip-content")
        page.keyboard.press("Enter")
        self.assertTrue(page.evaluate("document.activeElement === prksGetFocusedTabContext().root"))
        page.keyboard.press("Tab")
        self.assertTrue(page.evaluate("!!document.activeElement.closest('.prks-folder-library')"))
        self.assertEqual(page.evaluate("location.hash"), "#/folders")
        page.locator(".prks-folder-library__tab-btn[data-tab='recently-added']").click()
        page.locator(".card-title", has_text=WORK_A_TITLE).wait_for()
        page.locator(".card-title", has_text=WORK_A_TITLE).click()
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        self.assertIn(server.ids["work_a"], page.evaluate("() => location.hash"))
        page.wait_for_selector(".prks-nav-back")
        self.assertTrue(page.get_by_text(WORK_A_TITLE).count() >= 1)
        page.locator(".prks-nav-back").click()
        page.wait_for_function("() => location.hash === '#/folders'")
        _expand_research(page)
        page.locator('#prks-nav-research-children a.nav-link[href="#/concepts"]').click()
        page.wait_for_function("() => location.hash === '#/concepts'")
        page.locator("h2", has_text="Concepts").wait_for()
        page.locator('#prks-nav-research-children a.nav-link[href="#/graph"]').click()
        page.wait_for_function("() => location.hash === '#/graph' || location.hash.indexOf('#/graph?') === 0")
        page.locator("h2", has_text="Research Graph").wait_for()

    def test_palette_enter_prefers_exact_person_to_note_mention(self):
        def seed(storage_root):
            from backend.domain.research import note_commands
            from backend.storage.config import StorageConfig
            from tests import people_fixtures, works_fixtures
            from tests.acting_context import current_context
            from tests.e2e.fixtures import open_library

            library = open_library(StorageConfig.for_testing(storage_root))
            db, ctx = library.database, current_context()
            person = people_fixtures.add_person(db, ctx, "Lena", "Kovac")
            work = works_fixtures.add_work(db, ctx, library.storage, "Field journal")
            note_commands.save(db, ctx, work, "Interview with Lena Kovac")
            return {"person": person}

        server, page, _collector = self._start_app(seed)
        page.keyboard.press("Control+k")
        field = page.locator("#prks-command-palette-input")
        field.fill("Lena Kovac")
        labels = page.locator(".prks-command-palette__option-label")
        # Both independent sources must have arrived before checking the default.
        labels.filter(has_text="Field journal").wait_for()
        labels.filter(has_text="Lena Kovac").wait_for()
        self.assertEqual(page.locator('[role="option"][aria-selected="true"] .prks-command-palette__option-label').inner_text(), "Lena Kovac")
        field.press("Enter")
        page.wait_for_function("id => location.hash === '#/people/' + id", arg=server.ids["person"])

    def test_command_palette_opens_seeded_work(self):
        server, page, _collector = self._start_app()
        page.keyboard.press("Control+k")
        page.wait_for_selector("#prks-command-palette:not([hidden])")
        page.set_viewport_size({"width": 320, "height": 720})
        field = page.locator("#prks-command-palette-input")
        field.fill("research & notes")
        scopes = page.locator(".prks-command-palette__scope")
        scopes.first.wait_for()
        self.assertEqual(scopes.count(), 4)
        self.assertTrue(scopes.evaluate_all("""items =>
            new Set(items.map(el => el.offsetTop)).size === 2 &&
            items.every(el => el.offsetHeight >= 44 && el.scrollWidth <= el.clientWidth &&
                el.getAttribute('aria-label').includes('research & notes'))
        """))
        page.locator("[data-palette-clear]").click()
        self.assertEqual(field.input_value(), "")
        self.assertTrue(field.evaluate("el => document.activeElement === el"))
        page.locator("[data-palette-close]").click()
        page.locator("#prks-command-palette").wait_for(state="hidden")
        page.set_viewport_size({"width": 1280, "height": 900})
        page.keyboard.press("Control+k")
        field.fill(WORK_A_TITLE)
        work_label = page.locator(
            ".prks-command-palette__option-label",
            has_text=re.compile("^" + re.escape(WORK_A_TITLE) + "$"),
        )
        work_label.wait_for()
        page.locator(".prks-command-palette__option").filter(has=work_label).click()
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        page.locator("#prks-command-palette").wait_for(state="hidden")
        self.assertIn(server.ids["work_a"], page.evaluate("() => location.hash"))
        title = page.locator(".prks-pdf-toolbar__title, h2.page-header--work-title", has_text=WORK_A_TITLE).first
        title.wait_for()
        # A fractional sliver next to the type badge can pass Playwright's visibility check.
        self.assertGreaterEqual(title.evaluate("el => el.getBoundingClientRect().width"), 40)


class ResearchNoteConceptGraphTests(_BrowserE2E):
    def test_research_note_creates_concept_and_graph_edge(self):
        server, page, collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector(".CodeMirror")
        page.locator(".CodeMirror").click()
        page.keyboard.press("Control+A")
        page.keyboard.insert_text(NOTES)
        page.locator('[data-prks-role="editor-status"]', has_text="All changes saved").wait_for()
        wait_for_async(
            page,
            """() => fetch('/api/concepts').then(r => r.json()).then(rows =>
                Array.isArray(rows) && rows.some(c => c && String(c.name || '').indexOf('Culture Industry') !== -1))""",
        )
        page.locator(".EasyMDEContainer button.preview").click()
        preview = page.locator(".editor-preview, .editor-preview-active").first
        preview.wait_for(state="visible")
        self.assertTrue(preview.locator("h1", has_text="E2E Research Note").count() >= 1)
        self.assertTrue(preview.locator("strong", has_text="Bold text").count() >= 1)
        self.assertTrue(preview.locator("table").count() >= 1)
        self.assertEqual(preview.locator("img[onerror]").count(), 0)
        concept_id = page.evaluate(
            """() => fetch('/api/concepts').then(r => r.json()).then(rows => {
                const row = (rows || []).find(c => c && String(c.name || '').indexOf('Culture Industry') !== -1);
                return row && row.id;
            })"""
        )
        self.assertTrue(concept_id)
        page.evaluate("(id) => window.prksNavigate('#/concepts/' + encodeURIComponent(id))", concept_id)
        page.wait_for_function("() => location.hash.indexOf('#/concepts/') === 0")
        page.locator("h2", has_text="Culture Industry").wait_for()
        page.locator("#prks-concept-view-graph").click()
        page.wait_for_function("() => location.hash.indexOf('#/graph') === 0")
        page.wait_for_function(_GRAPH_HAS_NODES)
        page.locator('[data-prks-role="graph-find"]').fill("Culture Industry")
        page.locator(".research-graph__find-hit", has_text="Culture Industry").click()
        page.locator("#prks-graph-inspector-title", has_text="Culture Industry").wait_for()
        topo = page.evaluate(
            """() => {
                const d = window.prksGetResearchGraphDebug && window.prksGetResearchGraphDebug();
                const cy = d && d.cy;
                const nodes = cy.nodes().map(n => n.id());
                const edges = cy.edges().map(e => ({
                    type: e.data('type'),
                    source: e.source().id(),
                    target: e.target().id(),
                }));
                return { nodes, edges };
            }"""
        )
        concept_node = "concept:" + concept_id
        work_node = "work:" + work_id
        self.assertIn(concept_node, topo["nodes"])
        self.assertIn(work_node, topo["nodes"])
        mention = [
            e
            for e in topo["edges"]
            if e["type"] == "mentions_concept"
            and e["source"] == work_node
            and e["target"] == concept_node
        ]
        self.assertEqual(len(mention), 1, topo["edges"])
        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector(".CodeMirror")
        saved = page.evaluate("() => { const ed = %s; return ed && ed.value && ed.value(); }" % _FOCUSED_WORK_NOTES)
        self.assertIn("[[concept:Culture Industry]]", saved)
        # NOTES carries an `<img onerror>` probe. EasyMDE and DOMPurify parse
        # the rendered HTML in a DOMParser document, which shares the page's
        # CSP, so Chromium up to 158 reports the probe's handler as refused
        # (#1305); Chromium 159 (Playwright 1.65) no longer reports handlers in
        # that inert document. Either way the refusal is the policy working,
        # and the probe never reaches the page (no img[onerror] in the preview,
        # asserted above). Any other console error still fails the test.
        # Only the two parsers' reports count (the classic head bundle carries
        # both in the packaged build); a refusal from anywhere else still fails.
        parsers = ("/vendor/dompurify/purify.min.js)", "/vendor/easymde/easymde.min.js)",
                   "/js/prks-classic-head.bundle.js)")
        refused = [entry for entry in collector.console_errors
                   if entry.startswith("Executing inline event handler violates")
                   and entry.endswith(parsers)]
        collector.console_errors[:] = [
            entry for entry in collector.console_errors if entry not in refused
        ]


class PersonGraphFocusTests(_BrowserE2E):
    def test_people_header_new_person_uses_existing_person_modal(self):
        _server, page, _collector = self._start_app()
        page.locator('#sidebar a.nav-link[href="#/people"]').click()
        page.wait_for_function("() => location.hash === '#/people'")
        page.locator(".prks-people-library__header .prks-btn", has_text="New Person").click()
        page.locator("#person-modal:not(.hidden)").wait_for()
        self.assertTrue(page.locator("#person-modal #person-lname").count() >= 1)

    def test_person_view_in_graph_includes_people_and_focus(self):
        server, page, _collector = self._start_app()
        person_id = server.ids["person"]
        work_id = server.ids["work_a"]
        page.locator('#sidebar a.nav-link[href="#/people"]').click()
        page.wait_for_function("() => location.hash === '#/people'")
        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).click()
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        page.locator(".person-profile__summary").wait_for()
        page.locator(".person-profile__about").wait_for()
        page.locator(".person-external-links", has_text="References").wait_for()
        page.locator("#person-profile-works-heading", has_text="Linked files").wait_for()
        self.assertTrue(page.locator(".person-sidebar-summary").count() >= 1)
        self.assertTrue(page.locator(".person-sidebar__stats").count() >= 1)
        self.assertGreaterEqual(
            page.locator('.person-sidebar-summary .prks-btn--primary', has_text="Edit profile").count(),
            1,
        )
        self.assertNotIn(
            "Biography, portrait, and external links are in the main column.",
            page.locator(".person-sidebar-summary").inner_text(),
        )
        panel = page.locator(".person-sidebar-summary")
        panel.get_by_role("heading", name=PERSON_DISPLAY).wait_for()
        panel.get_by_role("button", name="Edit using template").wait_for()
        advanced_summary = panel.locator(".person-sidebar__advanced > summary")
        advanced_summary.focus()
        advanced_summary.press("Enter")
        panel.get_by_role("button", name="Merge into…").wait_for()
        delete = panel.get_by_role("button", name="Delete person")
        self.assertTrue(delete.is_disabled())
        self.assertEqual(delete.get_attribute("aria-describedby"), "person-sidebar-unlink-hint")
        panel.get_by_text("Unlink all files to delete this person.").wait_for()
        advanced_summary.press("Escape")
        self.assertFalse(page.locator(".person-sidebar__advanced").evaluate("el => el.open"))
        self.assertEqual(page.evaluate("() => document.activeElement.tagName"), "SUMMARY")
        page.locator('.person-sidebar-summary .prks-btn--primary', has_text="Edit profile").click()
        page.wait_for_selector("#pd-first-name")
        page.locator(".person-panel-edit button", has_text="Cancel").click()
        page.locator("#prks-person-view-graph").wait_for()
        page.locator("#prks-person-view-graph").click()
        page.wait_for_function(
            """(pid) => {
                const h = decodeURIComponent(location.hash || '');
                return h === '#/graph?focus=person:' + pid;
            }""",
            arg=person_id,
        )
        page.wait_for_function(_GRAPH_HAS_NODES)
        people = page.locator('[data-graph-filter="people"]')
        self.assertTrue(people.is_checked())
        page.locator("#prks-graph-inspector-title", has_text=PERSON_DISPLAY).wait_for()
        topo = page.evaluate(
            """() => {
                const d = window.prksGetResearchGraphDebug && window.prksGetResearchGraphDebug();
                const cy = d && d.cy;
                const nodes = cy.nodes().map(n => n.id());
                const edges = cy.edges().map(e => ({
                    type: e.data('type'),
                    source: e.source().id(),
                    target: e.target().id(),
                }));
                return { nodes, edges };
            }"""
        )
        person_node = "person:" + person_id
        work_node = "work:" + work_id
        self.assertIn(person_node, topo["nodes"])
        self.assertIn(work_node, topo["nodes"])
        authors = [
            e
            for e in topo["edges"]
            if e["type"] == "work_author"
            and e["source"] == person_node
            and e["target"] == work_node
        ]
        self.assertEqual(len(authors), 1, topo["edges"])
        page.locator('#sidebar a.nav-link[href="#/folders"]').click()
        page.wait_for_function("() => location.hash === '#/folders'")
        page.wait_for_function(_GRAPH_DESTROYED)
        page.wait_for_selector(".prks-folder-library, #page-content")
        self.assertNotIn("graph", page.evaluate("() => location.hash"))


def _open_two_person_split(page, server):
    page.set_viewport_size({"width": 1600, "height": 900})
    page.evaluate("id => window.prksNavigate('#/people/' + id)", arg=server.ids["person_a"])
    page.wait_for_function(
        "id => window.prksGetFocusedTabContext().getEntity('person')?.id === id",
        arg=server.ids["person_a"],
    )
    page.evaluate(
        "id => window.prksNavigate('#/people/' + id, { target: 'tile' })",
        arg=server.ids["person_b"],
    )
    page.wait_for_function(
        """() => {
            const snap = window.prksWorkspaceSnapshot();
            return !!(snap && snap.mode === 'tiled' && snap.secondaryTree?.type === 'leaf');
        }"""
    )
    snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
    return snap["mainTabId"], snap["secondaryTree"]["tabId"]


def _focus_workspace_tab(page, tab_id):
    page.locator(
        '.prks-workspace-tab[data-tab-id="%s"] .prks-workspace-tab__activate' % tab_id
    ).click()
    page.wait_for_function(
        "id => window.prksWorkspaceSnapshot().focusedTabId === id",
        arg=tab_id,
    )
    _open_details_drawer_if_tiled(page)


def _open_focused_person_editor(page, person_id):
    page.locator("#panel-content button", has_text="Edit profile").click()
    page.locator('.person-panel-edit[data-person-edit-id="%s"]' % person_id).wait_for()
    page.wait_for_function(
        "() => typeof document.querySelector('#pd-group-add-btn')?.onclick === 'function'"
    )


def _add_person_group_through_editor(page, name):
    page.locator("#pd-group-search").fill(name)
    result = page.locator("#pd-group-results .result-item", has_text=re.compile("^" + re.escape(name) + "$"))
    result.wait_for(state="visible")
    result.click()
    page.locator("#pd-group-chips .pd-group-chip", has_text=name).wait_for()
    query = page.locator("#pd-group-search")
    if query.input_value():
        raise AssertionError("Picking a group should clear the search")


def _person_group_chip_names(page):
    return set(
        page.locator("#pd-group-chips .pd-group-chip").evaluate_all(
            "els => els.map(el => (el.firstChild?.textContent || '').trim())"
        )
    )


class PersonProfileDraftOwnershipTests(_BrowserE2E):
    def test_secondary_new_person_navigates_only_that_owner(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        page.evaluate("() => prksNavigate('#/folders')")
        page.wait_for_function("() => location.hash === '#/folders'", timeout=15000)
        # The People index is not a tile route. Open a Person tile, then move
        # that Secondary pane onto the index the way New Playlist does.
        page.evaluate(
            "(id) => prksNavigate('#/people/' + encodeURIComponent(id), { target: 'tile' })",
            server.ids["person_a"],
        )
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return !!(
                    snap && snap.mode === 'tiled' &&
                    snap.secondaryTree && snap.secondaryTree.tabId
                );
            }""",
            timeout=15000,
        )
        secondary_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        page.evaluate(
            """(tabId) => {
                const ctx = prksGetTabContext(tabId);
                return prksRenderTabRoute(ctx, '#/people', { leaveApproved: true });
            }""",
            secondary_id,
        )
        page.wait_for_function(
            """(tabId) => {
                const ctx = prksGetTabContext(tabId);
                const route = ctx && ctx.lastResolvedRoute;
                const tile = document.querySelector('.prks-tile--secondary');
                return !!(
                    route && route.name === 'people' &&
                    tile && tile.querySelector('#prks-people-header-new')
                );
            }""",
            arg=secondary_id,
            timeout=15000,
        )
        # A wide desktop can still have a narrow directory in its secondary pane.
        page.set_viewport_size({"width": 1400, "height": 900})
        header = page.locator(".prks-tile--secondary .prks-people-library__header")
        self.assertTrue(header.evaluate("""el => {
            const title = el.querySelector('h2').getBoundingClientRect()
            const search = el.querySelector('input').getBoundingClientRect()
            return el.clientWidth < 640 && search.top >= title.bottom
        }"""))
        page.locator(".prks-tile--secondary #prks-people-header-new").click()
        page.wait_for_selector("#person-modal:not(.hidden)", timeout=10000)
        page.fill("#person-lname", "Secondary Created")
        page.click("#save-person-btn")
        page.wait_for_function(
            """(tabId) => {
                const ctx = prksGetTabContext(tabId);
                const route = ctx && ctx.lastResolvedRoute;
                return !!(route && route.name === 'person');
            }""",
            arg=secondary_id,
            timeout=15000,
        )
        self.assertEqual(page.evaluate("() => location.hash"), "#/folders")
        main_after = page.evaluate(
            """() => {
                const main = prksGetMainTabContext();
                const route = main && (main.lastResolvedRoute || main.route);
                return route ? route.name : '';
            }"""
        )
        self.assertEqual(main_after, "folders")
        self.assertEqual(page.locator(".prks-tile--main .person-profile").count(), 0)
        self.assertGreater(page.locator(".prks-tile--secondary .person-profile").count(), 0)

    def test_later_tab_save_does_not_overwrite_an_earlier_profile_save(self):
        server, page_a, collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        person_id = server.ids["person_a"]
        page_b = page_a.context.new_page()
        for page in (page_a, page_b):
            page.goto(server.origin + "/#/people/" + person_id)
            page.locator("#panel-content button", has_text="Edit profile").wait_for()
            _open_focused_person_editor(page, person_id)

        def eventually(page, script, want):
            wait_for_async(
                page,
                "async ([id, want]) => (await (" + script + ")(id)) === want",
                arg=[person_id, want],
                message="expected %r" % (want,),
            )

        server_about = """async (id) => {
            const res = await fetch('/api/persons/' + encodeURIComponent(id));
            return (await res.json()).about;
        }"""
        about_state = """async (id) => {
            const ops = await window.prksSync.store.listOperations();
            const op = ops.find((row) => row.operation === 'SET_PERSON_METADATA_FIELD' &&
                row.entity_id === id && row.payload.field === 'about' && row.status !== 'acknowledged');
            return op ? op.status + ':' + op.payload.value : 'none';
        }"""
        pinned_about = """async () => {
            const pin = window.prksGetMainTabContext().ui.personProfileEditPin;
            const base = pin && await pin.base;
            return base && base.about ? base.about.revision : null;
        }"""
        revisions = [page.evaluate(pinned_about) for page in (page_a, page_b)]
        self.assertIsNotNone(revisions[0])
        self.assertEqual(revisions[0], revisions[1])
        try:
            page_a.locator("#pd-about").fill("Saved first in tab A")
            page_a.locator("#pd-save-btn").click()
            eventually(page_a, server_about, "Saved first in tab A")
            eventually(page_a, about_state, "none")
            page_b.locator("#pd-about").fill("Older draft from tab B")
            page_b.locator("#pd-save-btn").click()
            eventually(page_b, about_state, "conflict:Older draft from tab B")
            self.assertEqual(page_b.evaluate(server_about, person_id), "Saved first in tab A")
        finally:
            collector.console_errors[:] = [
                error for error in collector.console_errors if "409 (Conflict)" not in error
            ]
            page_b.close()

    def test_profile_group_picker_adds_by_keyboard_and_excludes_selected_groups(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        page.evaluate("id => { void prksNavigate('#/people/' + id); }", server.ids["person_a"])
        page.locator(".person-profile__summary").first.wait_for()
        page.set_viewport_size({"width": 320, "height": 720})
        page.locator("#prks-mobile-details-btn").click()
        _open_focused_person_editor(page, server.ids["person_a"])
        search = page.locator("#pd-group-search")
        search.fill("Group")
        results = page.locator("#pd-group-results.is-open")
        results.get_by_role("option", name="Group Beta").wait_for()
        self.assertEqual(results.get_by_role("option", name="Group Alpha").count(), 0)
        # The old list must stop offering clicks before the next read resolves.
        old_row_detached = search.evaluate("""el => {
            const oldRow = document.querySelector('#pd-group-results .result-item');
            el.value = 'Group Alpha';
            el.dispatchEvent(new Event('input', {bubbles: true}));
            oldRow.dispatchEvent(new MouseEvent('mousedown', {bubbles: true}));
            return !oldRow.isConnected;
        }""")
        self.assertTrue(old_row_detached)
        results.get_by_text("Already added.").wait_for()
        self.assertEqual(_person_group_chip_names(page), {"Group Alpha"})
        search.fill("Group")
        results.get_by_role("option", name="Group Beta").wait_for()
        search.press("ArrowDown")
        search.press("Enter")
        self.assertEqual(_person_group_chip_names(page), {"Group Alpha", "Group Beta"})
        self.assertEqual(search.input_value(), "")
        self.assertTrue(search.evaluate("el => el.matches(':focus')"))
        search.click()
        results.get_by_role("option", name="Group Gamma").wait_for()
        self.assertEqual(results.get_by_role("option", name="Group Beta").count(), 0)
        search.press("Escape")
        results.wait_for(state="hidden")
        remove = page.locator("#pd-group-chips").get_by_role("button", name="Remove Group Beta")
        self.assertGreaterEqual(remove.evaluate("el => el.offsetWidth"), 44)
        remove.click()
        results.get_by_role("option", name="Group Beta").wait_for()
        self.assertEqual(_person_group_chip_names(page), {"Group Alpha"})

    def test_a_refocused_group_search_keeps_its_results_open(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        person_a = server.ids["person_a"]
        tab_a, _tab_b = _open_two_person_split(page, server)
        _focus_workspace_tab(page, tab_a)
        _open_focused_person_editor(page, person_a)
        page.locator("#pd-group-search").fill("Group Gamma")
        page.locator("#pd-group-results .result-item", has_text="Group Gamma").wait_for()
        # The later timer fires after the 200 ms blur timer that it follows.
        still_open = page.evaluate("""async () => {
            const search = document.getElementById('pd-group-search');
            document.getElementById('pd-first-name').focus();
            search.focus();
            await new Promise(resolve => setTimeout(resolve, 250));
            return document.getElementById('pd-group-results').classList.contains('is-open');
        }""")
        self.assertTrue(still_open, "the stale blur closed the reopened list")

    def test_focus_round_trip_and_cross_person_groups_use_independent_drafts(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        person_a = server.ids["person_a"]
        person_b = server.ids["person_b"]
        tab_a, tab_b = _open_two_person_split(page, server)

        _focus_workspace_tab(page, tab_a)
        _open_focused_person_editor(page, person_a)
        values = {
            "#pd-first-name": "Ada Unsaved",
            "#pd-last-name": "Alpha Draft",
            "#pd-aliases": "A. Alpha, Exact Draft",
            "#pd-about": "Unsaved biography A",
            "#pd-birth-date": "12/03/1972",
            "#pd-death-date": "1972",
            "#pd-image-url": "https://example.com/a.jpg",
            "#pd-link-wikipedia": "https://example.com/a-wiki",
            "#pd-link-stanford": "https://example.com/a-stanford",
            "#pd-link-iep": "https://example.com/a-iep",
            "#pd-links-other": "[A](https://example.com/a)",
        }
        for selector, value in values.items():
            page.locator(selector).fill(value)
        page.locator("#pd-group-chips .pd-group-chip", has_text="Group Alpha").locator(
            ".pd-group-chip-remove"
        ).click()
        self.assertEqual(_person_group_chip_names(page), set())
        _add_person_group_through_editor(page, "Group Gamma")
        _add_person_group_through_editor(page, "Group Alpha")

        _focus_workspace_tab(page, tab_b)
        _open_focused_person_editor(page, person_b)
        _add_person_group_through_editor(page, "Group Delta")

        _focus_workspace_tab(page, tab_a)
        page.locator('.person-panel-edit[data-person-edit-id="%s"]' % person_a).wait_for()
        for selector, value in values.items():
            self.assertEqual(page.locator(selector).input_value(), value)
        self.assertEqual(_person_group_chip_names(page), {"Group Alpha", "Group Gamma"})
        # Avoid profile-image proxy noise after proving unsaved URL survived reconstruction.
        page.locator("#pd-image-url").fill("")
        page.locator("#pd-save-btn").click()
        page.wait_for_function(
            """id => {
                const ctx = window.prksGetTabContext(id);
                return !!(ctx && !ctx.ui.personDetailEditing && ctx.ui.personProfileDraft === null);
            }""",
            arg=tab_a,
        )
        _wait_sync_settled(page)
        saved = page.evaluate(
            """async ids => {
                const a = await (await fetch('/api/persons/' + ids.a)).json();
                const b = await (await fetch('/api/persons/' + ids.b)).json();
                return { a, b };
            }""",
            arg={"a": person_a, "b": person_b},
        )
        self.assertEqual({g["name"] for g in saved["a"]["groups"]}, {"Group Alpha", "Group Gamma"})
        self.assertEqual({g["name"] for g in saved["b"]["groups"]}, {"Group Beta"})

        _focus_workspace_tab(page, tab_b)
        self.assertEqual(_person_group_chip_names(page), {"Group Beta", "Group Delta"})
        page.locator(".person-panel-edit button", has_text="Cancel").click()
        self.assertFalse(page.evaluate("id => window.prksGetTabContext(id).ui.personDetailEditing", arg=tab_b))
        self.assertIsNone(page.evaluate("id => window.prksGetTabContext(id).ui.personProfileDraft", arg=tab_b))
        _open_focused_person_editor(page, person_b)
        self.assertEqual(_person_group_chip_names(page), {"Group Beta"})

    def test_delayed_group_mount_cannot_bind_or_mutate_other_person_editor(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        person_a = server.ids["person_a"]
        person_b = server.ids["person_b"]
        tab_a, tab_b = _open_two_person_split(page, server)
        # The group picker reads the EFFECTIVE catalogue now -- the cached list
        # plus this device's unsynchronized intent -- so that is the read to
        # delay. What the test is about is unchanged: a slow mount completing
        # later must not bind or mutate an editor that has since been replaced.
        page.evaluate(
            """() => {
                window.__prksOriginalCatalogue = window.prksEffectivePersonGroupCatalogue;
                window.__prksHeldPersonGroupsCalls = 0;
                window.prksEffectivePersonGroupCatalogue = function (...args) {
                    window.__prksHeldPersonGroupsCalls += 1;
                    if (window.__prksHeldPersonGroupsCalls !== 1) {
                        return window.__prksOriginalCatalogue(...args);
                    }
                    return new Promise(resolve => { window.__prksReleaseHeldPersonGroups = resolve; });
                };
            }"""
        )
        try:
            _focus_workspace_tab(page, tab_a)
            page.locator("#panel-content button", has_text="Edit profile").click()
            page.locator('.person-panel-edit[data-person-edit-id="%s"]' % person_a).wait_for()
            page.wait_for_function("() => typeof window.__prksReleaseHeldPersonGroups === 'function'")

            _focus_workspace_tab(page, tab_b)
            _open_focused_person_editor(page, person_b)
            self.assertEqual(_person_group_chip_names(page), {"Group Beta"})
            page.evaluate("() => window.__prksReleaseHeldPersonGroups(window.allGroups || [])")
            page.wait_for_timeout(300)
            self.assertEqual(page.locator(".person-panel-edit").get_attribute("data-person-edit-id"), person_b)
            self.assertEqual(
                page.evaluate("id => window.prksGetTabContext(id).ui.personProfileDraft.personId", arg=tab_b),
                person_b,
            )
            page.locator("#pd-group-search").fill("Group Gamma")
            page.locator("#pd-group-results .result-item", has_text="Group Gamma").wait_for(state="visible")

            _focus_workspace_tab(page, tab_a)
            page.locator('.person-panel-edit[data-person-edit-id="%s"]' % person_a).wait_for()
            page.wait_for_function(
                "() => typeof document.querySelector('#pd-group-add-btn')?.onclick === 'function'"
            )
            self.assertEqual(_person_group_chip_names(page), {"Group Alpha"})
        finally:
            page.evaluate(
                """() => {
                    if (window.__prksReleaseHeldPersonGroups) {
                        window.__prksReleaseHeldPersonGroups(window.allGroups || []);
                    }
                    if (window.__prksOriginalCatalogue) {
                        window.prksEffectivePersonGroupCatalogue = window.__prksOriginalCatalogue;
                    }
                    delete window.__prksReleaseHeldPersonGroups;
                    delete window.__prksOriginalCatalogue;
                    delete window.__prksHeldPersonGroupsCalls;
                }"""
            )

    def test_successful_background_save_settles_owner_without_touching_focused_person(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        person_a = server.ids["person_a"]
        person_b = server.ids["person_b"]
        tab_a, tab_b = _open_two_person_split(page, server)
        held = []
        hold_active = {"on": False}

        def hold_a_patch(route):
            # The save's in-flight window is the revision base it measures
            # against, pinned when Edit opens.
            req = route.request
            if (hold_active["on"] and req.method == "GET"
                    and urlparse(req.url).path == "/api/persons/%s" % person_a):
                held.append(route)
                return
            route.fallback()

        page.route("**/api/persons/**", hold_a_patch)
        try:
            _focus_workspace_tab(page, tab_a)
            hold_active["on"] = True
            _open_focused_person_editor(page, person_a)
            page.locator("#pd-first-name").fill("Ada Background Saved")
            page.locator("#pd-save-btn").click()
            deadline = time.time() + 8
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(held, "the profile edit never read its revision base")
            _focus_workspace_tab(page, tab_b)
            page.locator(".person-sidebar-summary").wait_for()
            hold_active["on"] = False
            _continue_held_routes(held)
            held.clear()
            page.wait_for_function(
                """id => {
                    const ctx = window.prksGetTabContext(id);
                    const p = ctx && ctx.getEntity('person');
                    return !!(p && p.first_name === 'Ada Background Saved' &&
                        !ctx.ui.personDetailEditing && ctx.ui.personProfileDraft === null);
                }""",
                arg=tab_a,
            )
            self.assertEqual(page.locator("#panel-content").get_attribute("data-prks-owner-tab-id"), tab_b)
            self.assertTrue(page.locator(".person-sidebar-summary").count() >= 1)
            self.assertEqual(page.locator(".person-panel-edit").count(), 0)
            _focus_workspace_tab(page, tab_a)
            page.locator(".person-sidebar-summary").wait_for()
            self.assertEqual(page.locator(".person-panel-edit").count(), 0)
            heading = page.evaluate(
                "id => window.prksGetTabContext(id).root.querySelector('.prks-page-title').innerText",
                arg=tab_a,
            )
            self.assertIn("Ada Background Saved", heading)
        finally:
            hold_active["on"] = False
            _continue_held_routes(held)
            page.unroute("**/api/persons/**", hold_a_patch)

    def test_delayed_new_group_updates_only_live_originating_draft(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        person_a = server.ids["person_a"]
        person_b = server.ids["person_b"]
        tab_a, tab_b = _open_two_person_split(page, server)
        held = []

        # Creating a Group from the profile editor is durable now, so there is
        # no POST to delay. The asynchronous step that remains is the catalogue
        # re-read that follows it -- and what this test is really about is that
        # a slow step completing later touches only the draft it started from.
        arm = {"on": False}

        def hold_group_create(route):
            req = route.request
            if arm["on"] and req.method == "GET" and urlparse(req.url).path == "/api/person-groups":
                arm["on"] = False
                held.append(route)
                return
            route.fallback()

        page.route("**/api/person-groups", hold_group_create)
        try:
            _focus_workspace_tab(page, tab_a)
            _open_focused_person_editor(page, person_a)
            page.locator("#pd-group-search").fill("Group Async A")
            arm["on"] = True
            page.locator("#pd-group-add-btn").click()
            deadline = time.time() + 8
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(held, "the catalogue re-read was not intercepted")

            _focus_workspace_tab(page, tab_b)
            _open_focused_person_editor(page, person_b)
            held.pop(0).continue_()
            page.wait_for_function(
                """args => window.prksGetTabContext(args.tab).ui.personProfileDraft.groups
                    .some(group => group.name === args.name)""",
                arg={"tab": tab_a, "name": "Group Async A"},
            )
            self.assertEqual(_person_group_chip_names(page), {"Group Beta"})
            self.assertEqual(
                page.evaluate(
                    "id => window.prksGetTabContext(id).ui.personProfileDraft.groups.map(group => group.name)",
                    arg=tab_b,
                ),
                ["Group Beta"],
            )
            _focus_workspace_tab(page, tab_a)
            page.locator("#pd-group-chips .pd-group-chip", has_text="Group Async A").wait_for()

            page.locator("#pd-group-search").fill("Group Async Discarded")
            arm["on"] = True
            page.locator("#pd-group-add-btn").click()
            deadline = time.time() + 8
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(held, "the second catalogue re-read was not intercepted")
            page.locator(".person-panel-edit button", has_text="Cancel").click()
            self.assertIsNone(page.evaluate("id => window.prksGetTabContext(id).ui.personProfileDraft", arg=tab_a))
            held.pop(0).continue_()
            page.wait_for_timeout(400)
            self.assertIsNone(page.evaluate("id => window.prksGetTabContext(id).ui.personProfileDraft", arg=tab_a))
            self.assertFalse(page.evaluate("id => window.prksGetTabContext(id).ui.personDetailEditing", arg=tab_a))
        finally:
            _continue_held_routes(held)
            page.unroute("**/api/person-groups", hold_group_create)

    def test_failed_save_keeps_draft_and_retry_clears_it(self):
        server, page, collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        person_a = server.ids["person_a"]
        tab_a, _tab_b = _open_two_person_split(page, server)
        failed = []

        def fail_once(route):
            # Nothing in this editor can fail on the WIRE any more: both halves
            # are durable. What can still stop the membership half is a base
            # this device cannot read -- without the (group, person) revision
            # the change would have to guess, and guessing is what a base
            # revision exists to prevent. That refusal keeps the editor open,
            # because the part that failed is the part the user has to retry.
            req = route.request
            path = urlparse(req.url).path
            # Either end of the (group, person) pair answers for its base, so
            # the refusal has to reach the one this save actually asks: the
            # GROUP's, since the group already exists on the server.
            if (armed and req.method == "GET"
                    and (path.endswith("/sync-state") or path.endswith("/group-state"))):
                # BOTH ends of the pair answer for its base, so both have to be
                # refused: falling back to the other one would find the base and
                # the save would succeed.
                failed.append(True)
                route.fulfill(status=500, content_type="application/json",
                              body='{"error":"forced test failure"}')
                return
            route.fallback()

        # Armed only once the editor is open: opening it WARMS the same
        # projection, and a failure consumed there would never reach the save.
        armed = False
        page.route("**/api/person**", fail_once)
        try:
            _focus_workspace_tab(page, tab_a)
            _open_focused_person_editor(page, person_a)
            page.locator("#pd-about").fill("Draft survives failed save")
            _add_person_group_through_editor(page, "Group Gamma")
            armed = True
            page.locator("#pd-save-btn").click()
            status = page.locator('[data-prks-role="person-save-status"]')
            status.wait_for()
            self.assertIn("group change could not be recorded", status.inner_text())
            self.assertTrue(page.evaluate("id => window.prksGetTabContext(id).ui.personDetailEditing", arg=tab_a))
            self.assertEqual(
                page.evaluate("id => window.prksGetTabContext(id).ui.personProfileDraft.about", arg=tab_a),
                "Draft survives failed save",
            )
            armed = False
            page.wait_for_function("() => !document.querySelector('#pd-save-btn').disabled")
            self.assertEqual(page.locator("#pd-about").input_value(), "Draft survives failed save")
            self.assertEqual(_person_group_chip_names(page), {"Group Alpha", "Group Gamma"})
            page.evaluate(
                "id => { void window.prksNavigate('#/people/' + id); }",
                arg=server.ids["person_b"],
            )
            page.locator(
                "#prks-modal-confirm:not(.hidden)", has_text="Discard profile changes?"
            ).wait_for()
            page.locator("#prks-modal-confirm-cancel").click()
            self.assertEqual(page.locator("#pd-about").input_value(), "Draft survives failed save")
            page.locator("#pd-save-btn").click()
            page.wait_for_function(
                """id => {
                    const ctx = window.prksGetTabContext(id);
                    return !ctx.ui.personDetailEditing && ctx.ui.personProfileDraft === null;
                }""",
                arg=tab_a,
            )
            _wait_sync_settled(page)
            saved = page.evaluate(
                "async id => await (await fetch('/api/persons/' + id)).json()",
                arg=person_a,
            )
            self.assertEqual(saved["about"], "Draft survives failed save")
            self.assertEqual({g["name"] for g in saved["groups"]}, {"Group Alpha", "Group Gamma"})
            page.evaluate(
                "id => { void window.prksNavigate('#/people/' + id); }",
                arg=server.ids["person_b"],
            )
            page.wait_for_function(
                "id => window.prksGetFocusedTabContext().getEntity('person')?.id === id",
                arg=server.ids["person_b"],
            )
            self.assertTrue(page.locator("#prks-modal-confirm").get_attribute("class").find("hidden") >= 0)
        finally:
            # The stub 500 was deliberate -- don't fail teardown's assert_clean.
            collector.console_errors[:] = [
                error for error in collector.console_errors
                if "400 (Bad Request)" not in error and "500 (Internal Server Error)" not in error
            ]
            collector.http_5xx.clear()
            page.unroute("**/api/person**", fail_once)


def _wait_sync_settled(page, timeout_ms=30000):
    """Every durable operation has drained.

    A durable save completes when the intent is WRITTEN, not when it reaches
    the server -- so a test that reads canonical state straight afterwards is
    reading it too early.
    """
    page.evaluate(
        """async ms => {
            const deadline = Date.now() + ms;
            while (Date.now() < deadline) {
                const rows = await prksSync.store.listOperations();
                if (!rows.some(o => o.status !== 'conflict')) return;
                await new Promise(r => setTimeout(r, 100));
            }
        }""",
        timeout_ms,
    )


class DirtyNavigationGuardTests(_BrowserE2E):
    def test_browser_back_rejection_waits_and_restores_dirty_person(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        person_a = server.ids["person_a"]
        person_b = server.ids["person_b"]
        page.evaluate("id => window.prksNavigate('#/people/' + id)", arg=person_b)
        page.wait_for_function(
            "id => window.prksGetFocusedTabContext().getEntity('person')?.id === id", arg=person_b
        )
        page.evaluate("id => window.prksNavigate('#/people/' + id)", arg=person_a)
        page.wait_for_function(
            "id => window.prksGetFocusedTabContext().getEntity('person')?.id === id", arg=person_a
        )
        tab_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        _open_focused_person_editor(page, person_a)
        page.locator("#pd-about").fill("Back must wait")

        page.evaluate("() => history.back()")
        page.locator("#prks-modal-confirm:not(.hidden)", has_text="Discard profile changes?").wait_for()
        self.assertEqual(
            page.evaluate("id => window.prksGetTabContext(id).getEntity('person').id", arg=tab_id),
            person_a,
        )
        page.locator("#prks-modal-confirm-cancel").click()
        page.wait_for_function("id => location.hash === '#/people/' + id", arg=person_a)
        self.assertEqual(page.locator("#pd-about").input_value(), "Back must wait")

    def test_pristine_person_leaves_without_prompt_and_dirty_same_tab_is_awaited(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        person_a = server.ids["person_a"]
        person_b = server.ids["person_b"]
        page.evaluate("id => window.prksNavigate('#/people/' + id)", arg=person_a)
        page.wait_for_function(
            "id => window.prksGetFocusedTabContext().getEntity('person')?.id === id", arg=person_a
        )
        tab_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")

        _open_focused_person_editor(page, person_a)
        page.evaluate("id => { void window.prksNavigate('#/people/' + id); }", arg=person_b)
        page.wait_for_function(
            "id => window.prksGetFocusedTabContext().getEntity('person')?.id === id", arg=person_b
        )
        self.assertIn("hidden", page.locator("#prks-modal-confirm").get_attribute("class"))

        page.evaluate("id => window.prksNavigate('#/people/' + id)", arg=person_a)
        page.wait_for_function(
            "id => window.prksGetFocusedTabContext().getEntity('person')?.id === id", arg=person_a
        )
        _open_focused_person_editor(page, person_a)
        page.locator("#pd-about").fill("Dirty same-tab Person A")
        page.evaluate("id => { void window.prksNavigate('#/people/' + id); }", arg=person_b)
        modal = page.locator("#prks-modal-confirm:not(.hidden)")
        modal.wait_for()
        self.assertEqual(page.locator("#prks-modal-confirm-title").inner_text(), "Discard profile changes?")
        self.assertEqual(page.locator("#prks-modal-confirm-cancel").inner_text(), "Keep editing")
        self.assertEqual(page.locator("#prks-modal-confirm-ok").inner_text(), "Discard changes")
        page.locator("#prks-modal-confirm-cancel").click()
        self.assertEqual(page.locator("#pd-about").input_value(), "Dirty same-tab Person A")
        self.assertEqual(
            page.evaluate("id => window.prksGetTabContext(id).getEntity('person').id", arg=tab_id),
            person_a,
        )

        page.evaluate("id => { void window.prksNavigate('#/people/' + id); }", arg=person_b)
        modal.wait_for()
        page.locator("#prks-modal-confirm-ok").click()
        page.wait_for_function(
            "id => window.prksGetFocusedTabContext().getEntity('person')?.id === id", arg=person_b
        )
        self.assertIsNone(
            page.evaluate("id => window.prksGetTabContext(id).ui.personProfileDraft", arg=tab_id)
        )

    def test_dirty_person_close_rejection_is_noop_then_accepts(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        person_a = server.ids["person_a"]
        page.evaluate("id => window.prksNavigate('#/people/' + id)", arg=person_a)
        page.wait_for_function(
            "id => window.prksGetFocusedTabContext().getEntity('person')?.id === id", arg=person_a
        )
        tab_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        _open_focused_person_editor(page, person_a)
        page.locator("#pd-first-name").fill("Dirty close Ada")
        before = page.evaluate("() => JSON.stringify(window.prksWorkspaceSnapshot())")

        close = page.locator(
            '.prks-workspace-tab[data-tab-id="%s"] .prks-workspace-tab__close' % tab_id
        )
        close.click()
        page.locator("#prks-modal-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-confirm-cancel").click()
        self.assertEqual(page.evaluate("() => JSON.stringify(window.prksWorkspaceSnapshot())"), before)
        self.assertEqual(page.locator("#pd-first-name").input_value(), "Dirty close Ada")

        close.click()
        page.locator("#prks-modal-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-confirm-ok").click()
        page.wait_for_function(
            "id => !window.prksWorkspaceSnapshot().tabs.some(tab => tab.id === id)", arg=tab_id
        )

    def test_two_dirty_people_focus_without_prompt_and_hide_rejects_atomically(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        person_a = server.ids["person_a"]
        person_b = server.ids["person_b"]
        tab_a, tab_b = _open_two_person_split(page, server)
        _focus_workspace_tab(page, tab_a)
        _open_focused_person_editor(page, person_a)
        page.locator("#pd-about").fill("Isolated Person A")

        _focus_workspace_tab(page, tab_b)
        self.assertIn("hidden", page.locator("#prks-modal-confirm").get_attribute("class"))
        _open_focused_person_editor(page, person_b)
        page.locator("#pd-about").fill("Isolated Person B")
        _focus_workspace_tab(page, tab_a)
        self.assertEqual(page.locator("#pd-about").input_value(), "Isolated Person A")
        _focus_workspace_tab(page, tab_b)
        self.assertEqual(page.locator("#pd-about").input_value(), "Isolated Person B")

        before = page.evaluate("() => JSON.stringify(window.prksWorkspaceSnapshot())")
        page.locator("#prks-right-panel-close").click()
        page.wait_for_function("() => !document.body.classList.contains('prks-right-panel-open')")
        page.locator(
            '.prks-tile[data-prks-tab-id="%s"] .prks-tile-header__menu' % tab_b
        ).click()
        page.locator("#prks-workspace-menu .prks-workspace-menu__item", has_text="Hide from split").click()
        page.locator("#prks-modal-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-confirm-cancel").click()
        self.assertEqual(page.evaluate("() => JSON.stringify(window.prksWorkspaceSnapshot())"), before)
        self.assertEqual(
            page.evaluate("id => window.prksGetTabContext(id).ui.personProfileDraft.about", arg=tab_a),
            "Isolated Person A",
        )
        self.assertEqual(
            page.evaluate("id => window.prksGetTabContext(id).ui.personProfileDraft.about", arg=tab_b),
            "Isolated Person B",
        )

        page.locator(
            '.prks-workspace-tab[data-tab-id="%s"] .prks-workspace-tab__close' % tab_b
        ).click()
        page.locator("#prks-modal-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-confirm-cancel").click()
        _focus_workspace_tab(page, tab_a)
        page.locator(
            '.prks-workspace-tab[data-tab-id="%s"] .prks-workspace-tab__close' % tab_a
        ).click()
        page.locator("#prks-modal-confirm:not(.hidden)").wait_for()
        self.assertEqual(page.locator("#pd-about").count(), 1)
        page.locator("#prks-modal-confirm-cancel").click()

    def test_person_and_work_dirty_contexts_are_isolated(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        person_a = server.ids["person_a"]
        work_a = server.ids["work_a"]
        page.set_viewport_size({"width": 1600, "height": 900})
        page.evaluate("id => window.prksNavigate('#/people/' + id)", arg=person_a)
        page.wait_for_function(
            "id => window.prksGetFocusedTabContext().getEntity('person')?.id === id", arg=person_a
        )
        person_tab = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        _open_focused_person_editor(page, person_a)
        page.locator("#pd-about").fill("Person isolated draft")

        page.evaluate("id => window.prksNavigate('#/works/' + id, { target: 'tile' })", arg=work_a)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        work_tab = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        _focus_workspace_tab(page, work_tab)
        page.locator("#panel-content button", has_text="Edit metadata").click()
        page.locator("#meta-title").fill("Work isolated draft")
        _focus_workspace_tab(page, person_tab)
        self.assertEqual(page.locator("#pd-about").input_value(), "Person isolated draft")

        page.locator(
            '.prks-workspace-tab[data-tab-id="%s"] .prks-workspace-tab__close' % person_tab
        ).click()
        page.locator("#prks-modal-confirm:not(.hidden)", has_text="Discard profile changes?").wait_for()
        page.locator("#prks-modal-confirm-cancel").click()
        self.assertEqual(
            page.evaluate("id => window.prksGetTabContext(id).ui.workMetaDraft.title", arg=work_tab),
            "Work isolated draft",
        )

        _focus_workspace_tab(page, work_tab)
        page.locator(
            '.prks-workspace-tab[data-tab-id="%s"] .prks-workspace-tab__close' % work_tab
        ).click()
        page.locator("#prks-modal-confirm:not(.hidden)", has_text="Discard metadata changes?").wait_for()
        page.locator("#prks-modal-confirm-cancel").click()
        self.assertEqual(
            page.evaluate("id => window.prksGetTabContext(id).ui.personProfileDraft.about", arg=person_tab),
            "Person isolated draft",
        )


class FolderPanelFilingTests(_BrowserE2E):
    @staticmethod
    def _seed_filing(root, work_a_in="source"):
        from backend.domain.organization import folder_commands
        from tests.e2e import fixtures

        ids = seed_library(root)
        db = fixtures.open_library(fixtures.StorageConfig.for_testing(root))
        ctx = fixtures.current_context()

        def folder(title, parent=None):
            return folder_commands.create(db.database, ctx, title, "", parent)

        field = folder("Field studies")
        folder("Annual marsh survey", field)
        ids["destination"] = folder("Marsh", field)
        folder("Water quality", ids["destination"])
        ids["source"] = folder("Estuary", field)
        folder("Marsh plots", ids["source"])
        folder_commands.file_work(db.database, ctx, ids[work_a_in], ids["work_a"])
        ids["strasse"] = folder("Straße")
        return ids

    @staticmethod
    def _seed_work_a_in_marsh(root):
        return FolderPanelFilingTests._seed_filing(root, work_a_in="destination")

    def test_work_folder_browse_and_select(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        _open_work_from_home(page, WORK_A_TITLE)
        page.locator("#prks-work-folder-edit-btn").click()
        search = page.locator("#prks-work-folder-search")
        search.click()
        results = page.locator("#prks-work-folder-results .folder-choice")
        results.filter(has_text="Annual marsh survey").wait_for()
        self.assertEqual(search.input_value(), "")
        search.fill("marsh")
        results.first.locator("strong", has_text=re.compile("^Marsh$")).wait_for()
        search.press("Enter")
        target = page.locator("#prks-work-folder-id")
        self.assertEqual(target.input_value(), server.ids["destination"])
        self.assertEqual(page.locator("#prks-work-folder-search-selection").inner_text(), "Field studies")
        self.assertTrue(page.locator("#prks-work-folder-set-btn").is_enabled())
        page.locator(".prks-work-folder-card .folder-picker__clear").click()
        self.assertEqual(target.input_value(), "")
        self.assertTrue(page.locator("#prks-work-folder-set-btn").is_disabled())
        self.assertEqual(page.locator(".prks-work-folder-card a").first.get_attribute("href"),
                         "#/folders/" + server.ids["source"])

    def test_move_folder_picks_an_exact_destination_without_moving_on_enter(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["source"])
        page.locator("#prks-folder-parent-edit-btn").click()
        search = page.locator("#prks-folder-parent-search")
        search.wait_for()
        self.assertEqual(search.input_value(), "")
        search.fill("marsh")
        results = page.locator("#prks-folder-parent-results .folder-choice")
        results.first.locator("strong", has_text=re.compile("^Marsh$")).wait_for()
        self.assertEqual(results.first.locator(".meta-row").inner_text(), "Field studies")
        self.assertEqual(results.filter(has_text="Marsh plots").count(), 0)
        page.evaluate(
            """() => {
                // Save reloads the page, so the record outlives this window.
                const patch = window.patchFolder;
                sessionStorage.setItem('__moves', '[]');
                window.patchFolder = (id, fields, ...rest) => {
                    if (fields && 'parent_id' in fields) {
                        const moves = JSON.parse(sessionStorage.getItem('__moves'));
                        sessionStorage.setItem('__moves', JSON.stringify([...moves, fields.parent_id]));
                    }
                    return patch(id, fields, ...rest);
                };
            }"""
        )
        search.press("Enter")
        self.assertEqual(page.locator("#prks-folder-parent-id").input_value(), server.ids["destination"])
        self.assertTrue(page.locator("#prks-folder-parent-save-btn").is_enabled())
        self.assertEqual(page.evaluate("() => JSON.parse(sessionStorage.getItem('__moves'))"), [])
        page.locator("#prks-folder-parent-edit-wrap .folder-picker__clear").click()
        self.assertEqual(page.locator("#prks-folder-parent-id").input_value(), "")
        self.assertTrue(page.locator("#prks-folder-parent-save-btn").is_disabled())
        self.assertTrue(search.evaluate("el => el === document.activeElement"))
        search.fill("marsh")
        results.first.locator("strong", has_text=re.compile("^Marsh$")).click()
        page.locator("#prks-folder-parent-save-btn").click()
        parent = page.locator("#panel-content").get_by_role("link", name="Marsh", exact=True)
        parent.wait_for()
        self.assertEqual(parent.get_attribute("href"), "#/folders/" + server.ids["destination"])
        self.assertEqual(page.evaluate("() => JSON.parse(sessionStorage.getItem('__moves'))"), [server.ids["destination"]])

    def test_folder_library_in_a_secondary_pane_beside_the_library_searches_and_clears(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.set_viewport_size({"width": 1600, "height": 900})
        page.evaluate("() => prksNavigate('#/folders')")
        library_filter = page.locator("#main-content #prks-folder-library-search")
        library_filter.fill("Marsh")
        page.evaluate("id => prksNavigate('#/folders/' + id, { target: 'tile' })", server.ids["source"])
        page.wait_for_function("() => !!window.prksWorkspaceSnapshot()?.secondaryTree?.tabId")
        page.evaluate("() => window.prksWorkspaceFocusTab(window.prksWorkspaceSnapshot().secondaryTree.tabId)")
        page.locator("#prks-mobile-details-btn").click()
        page.locator("#prks-folder-library-edit-btn").click()
        search = page.locator("#prks-folder-library-add-search")
        search.fill("E2E")
        page.locator("#prks-folder-library-results .folder-choice", has_text=WORK_B_TITLE).wait_for()
        page.locator("#prks-folder-library-add-search + .folder-picker__clear").click()
        self.assertTrue(search.evaluate("el => el === document.activeElement && !el.value"))
        self.assertEqual(page.locator("#prks-folder-library-results .folder-choice").count(), 0)
        self.assertEqual(library_filter.input_value(), "Marsh")

    def test_folder_library_shows_current_file_matches_only(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["source"])
        page.locator("#prks-folder-library-edit-btn").click()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        search.fill("E2E")
        current = results.locator(".folder-choice", has_text=WORK_A_TITLE)
        current.get_by_text("In this folder", exact=False).first.wait_for()
        self.assertEqual(current.locator("button").count(), 0)
        add = results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE)))
        add.wait_for()
        search.press("ArrowDown")
        self.assertTrue(add.evaluate("el => el === document.activeElement"))
        search.fill("Research")
        self.assertEqual(add.count(), 0)
        current.wait_for()
        page.locator("#prks-folder-library-add-search + .folder-picker__clear").click()
        self.assertTrue(search.evaluate("el => el === document.activeElement && !el.value"))
        self.assertEqual(results.locator(".folder-choice").count(), 0)

    def test_folder_library_results_close_on_escape_and_blur(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["source"])
        page.locator("#prks-folder-library-edit-btn").click()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        add = results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE)))
        search.fill("E2E")
        add.wait_for()
        search.press("ArrowDown")
        page.keyboard.press("Escape")
        results.locator(".folder-choice").first.wait_for(state="detached")
        self.assertFalse(results.evaluate("el => el.classList.contains('is-open')"))
        self.assertTrue(search.evaluate("el => el === document.activeElement"))
        # A search restarted by the returning focus would show Loading at once.
        self.assertEqual(page.locator("#prks-folder-library-status").text_content(), "")
        self.assertTrue(page.locator("#prks-folder-library-add-search").is_visible())

        search.fill("E2ER")
        search.fill("E2E")
        add.wait_for()
        results.locator(".folder-choice").first.locator(".folder-choice__label").click()
        self.assertTrue(search.evaluate("el => el === document.activeElement"))
        self.assertTrue(add.is_visible())
        page.keyboard.press("Shift+Tab")
        results.locator(".folder-choice").first.wait_for(state="detached")
        self.assertFalse(results.evaluate("el => el.classList.contains('is-open')"))

    def test_folder_library_results_close_when_focus_leaves_during_a_failed_filing(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["source"])
        page.locator("#prks-folder-library-edit-btn").click()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        add = results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE)))
        page.evaluate(
            """() => {
                window.addWorkToFolder = () => new Promise((_resolve, reject) => {
                    window.__failFiling = () => reject(new Error('Filing refused'));
                });
            }"""
        )
        search.fill("E2E")
        add.click()
        page.wait_for_function("() => typeof window.__failFiling === 'function'")
        # A pointer press keeps focus in the search, as in browsers that never focus a pressed button.
        self.assertTrue(search.evaluate("el => el === document.activeElement"))
        page.keyboard.press("Shift+Tab")
        self.assertTrue(add.is_visible())
        page.evaluate("() => window.__failFiling()")
        results.locator(".folder-choice").first.wait_for(state="detached")
        self.assertFalse(results.evaluate("el => el.classList.contains('is-open')"))
        self.assertEqual(page.locator("#prks-folder-library-outcome").text_content(), "Filing refused")

    def test_folder_library_results_show_a_pending_filing(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["source"])
        page.locator("#prks-folder-library-edit-btn").click()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        row = results.locator(".folder-choice", has_text=WORK_B_TITLE)
        held = []

        def hold_sync(route):
            held.append(route)

        # The server keeps Work B unfiled while its filing waits in the durable queue.
        page.route("**/api/sync/operations", hold_sync)
        try:
            search.fill("E2E")
            old_search = search.element_handle()
            row.get_by_role("button", name=re.compile("^Add")).click()
            # The refresh after a filing replaces the whole panel, the search included.
            page.wait_for_function("el => !el.isConnected", arg=old_search)
            search.wait_for()
            search.fill("E2E")
            row.get_by_text("In this folder").wait_for()
            self.assertEqual(row.get_by_role("button").count(), 0)
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_work_folder_enter_creates_the_typed_folder_when_nothing_matches(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        page.locator("#prks-work-folder-edit-btn").click()
        search = page.locator("#prks-work-folder-search")
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        search.fill("Tidal channels")
        page.locator("#prks-work-folder-results .result-item--create", has_text="Tidal channels").wait_for()
        search.press("Enter")
        wait_for_async(
            page,
            """async id => {
                const work = await (await prksRequest('/api/works/' + encodeURIComponent(id))).json();
                const folders = await (await prksRequest('/api/folders')).json();
                return folders.find(f => f.id === work.folder_id)?.title === 'Tidal channels';
            }""",
            arg=server.ids["work_a"],
            message="Enter did not file the Work in the new folder",
        )

    def test_work_folder_enter_picks_the_empty_uncategorized_folder_the_library_hides(self):
        def seed(root):
            from backend.domain.organization import folder_commands
            from tests.e2e import fixtures

            ids = self._seed_filing(root)
            db = fixtures.open_library(fixtures.StorageConfig.for_testing(root))
            ids["uncategorized"] = folder_commands.ensure_uncategorized(db.database, fixtures.current_context())
            return ids

        server, page, _collector = self._start_app(seed_fn=seed)
        page.evaluate("() => { void prksNavigate('#/folders') }")
        page.locator("#main-content a[href='#/folders/%s']" % server.ids["destination"]).first.wait_for()
        self.assertEqual(page.locator("a[href='#/folders/%s']" % server.ids["uncategorized"]).count(), 0)
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        page.locator("#prks-work-folder-edit-btn").click()
        search = page.locator("#prks-work-folder-search")
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        search.fill("Uncategorized")
        results = page.locator("#prks-work-folder-results")
        results.locator(".folder-choice strong", has_text=re.compile("^Uncategorized$")).wait_for()
        self.assertEqual(results.locator(".result-item--create").count(), 0)
        search.press("Enter")
        self.assertEqual(page.locator("#prks-work-folder-id").input_value(), server.ids["uncategorized"])
        self.assertEqual(page.evaluate("""async () => (await prksReadDurableOperations() || [])
            .filter(op => op.operation === 'CREATE_FOLDER').length"""), 0)

    def test_library_lists_a_new_uncategorized_that_holds_a_pending_filing(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
            page.locator("#prks-work-folder-edit-btn").click()
            search = page.locator("#prks-work-folder-search")
            page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
            search.fill("Uncategorized")
            page.locator("#prks-work-folder-results .result-item--create", has_text="Uncategorized").wait_for()
            search.press("Enter")
            folder_id = wait_for_async(
                page,
                """async () => {
                    const ops = await prksReadDurableOperations() || [];
                    const create = ops.find(op => op.operation === 'CREATE_FOLDER');
                    return create && ops.some(op => op.operation === 'SET_WORK_FOLDER' &&
                        op.payload.folder_id === create.entity_id) && create.entity_id;
                }""",
                message="the create and its filing were not queued",
            )
            page.evaluate("() => { void prksNavigate('#/folders') }")
            page.locator("#main-content a[href='#/folders/%s']" % folder_id).first.wait_for()
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_library_tree_shows_a_folder_moved_into_the_empty_uncategorized(self):
        def seed(root):
            from backend.domain.organization import folder_commands
            from tests.e2e import fixtures

            ids = self._seed_filing(root)
            db = fixtures.open_library(fixtures.StorageConfig.for_testing(root))
            ctx = fixtures.current_context()
            ids["uncategorized"] = folder_commands.ensure_uncategorized(db.database, ctx)
            ids["notes"] = folder_commands.create(db.database, ctx, "Loose notes", "", None)
            return ids

        server, page, _collector = self._start_app(seed_fn=seed)
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            page.evaluate("ids => patchFolder(ids.notes, { parent_id: ids.uncategorized })", server.ids)
            page.evaluate("() => { void prksNavigate('#/folders') }")
            tree = page.locator("[data-prks-folder-tree-host]")
            branch = tree.locator(".prks-folder-tree__branch[data-folder-id='%s']" % server.ids["uncategorized"])
            branch.locator("a[href='#/folders/%s']" % server.ids["notes"]).wait_for(state="attached")
            self.assertEqual(
                tree.locator("[data-folder-id='%s'] > .prks-folder-tree__toggle" % server.ids["uncategorized"]).count(), 1)
            page.locator("#main-content #prks-folder-library-search").fill("Loose")
            tree.locator("a[href='#/folders/%s']" % server.ids["notes"]).wait_for()
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_work_folder_creates_nothing_until_the_catalogue_reads(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        page.evaluate(
            """() => {
                const read = window.fetchFolders;
                window.__restoreFolders = () => { window.fetchFolders = read; };
                window.fetchFolders = async (options = {}) => {
                    if (options.requireAvailable) throw new Error('Folder catalogue is unavailable.');
                    return [];
                };
                const create = window.createFolder;
                window.__creates = 0;
                window.createFolder = (...args) => { window.__creates += 1; return create(...args); };
            }"""
        )
        page.locator("#prks-work-folder-edit-btn").click()
        search = page.locator("#prks-work-folder-search")
        status = page.locator("#prks-work-folder-status")
        results = page.locator("#prks-work-folder-results")
        status.filter(has_text="Could not load folders.").wait_for()
        search.fill("Marsh")
        search.press("Enter")
        self.assertEqual(status.text_content(), "Could not load folders.")
        self.assertEqual(results.locator(".result-item").count(), 0)
        self.assertEqual(page.locator("#prks-work-folder-id").input_value(), "")
        # A keyboard Retry that fails again keeps the place and says so.
        retry = page.locator("#panel-content").get_by_role("button", name="Retry")
        retry.focus()
        page.keyboard.press("Enter")
        page.wait_for_function("() => document.activeElement?.id === 'prks-work-folder-search'")
        retry.and_(page.locator(":enabled")).wait_for()
        self.assertEqual(status.text_content(), "Could not load folders.")
        page.evaluate("() => window.__restoreFolders()")
        retry.focus()
        page.keyboard.press("Enter")
        retry.wait_for(state="detached")
        self.assertEqual(status.text_content(), "")
        self.assertEqual(page.evaluate("() => document.activeElement?.id"), "prks-work-folder-search")
        self.assertEqual(search.input_value(), "Marsh")
        results.locator(".folder-choice", has_text="Field studies").first.wait_for()
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Enter")
        self.assertEqual(page.locator("#prks-work-folder-id").input_value(), server.ids["destination"])
        self.assertEqual(page.evaluate("() => window.__creates"), 0)

    def test_work_folder_sets_the_created_folder_after_its_filing_failed(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        page.evaluate(
            """() => {
                const create = window.createFolder;
                window.__creates = [];
                window.createFolder = (...args) => create(...args).then(id => { window.__creates.push(id); return id; });
                const file = window.patchWorkFolder;
                window.__filings = [];
                window.patchWorkFolder = (workId, folderId, ...rest) => {
                    window.__filings.push(folderId);
                    if (window.__filings.length === 1) return Promise.reject(new Error('Filing refused'));
                    return file(workId, folderId, ...rest);
                };
            }"""
        )
        page.locator("#prks-work-folder-edit-btn").click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        search = page.locator("#prks-work-folder-search")
        search.fill("Tidal channels")
        page.locator("#prks-work-folder-results .result-item--create").wait_for()
        search.press("Enter")
        page.locator("#prks-work-folder-status", has_text="Folder created. Could not set it.").wait_for()
        created = page.evaluate("() => window.__creates")
        self.assertEqual(len(created), 1)
        self.assertEqual(page.locator("#prks-work-folder-id").input_value(), created[0])
        page.locator("#prks-work-folder-set-btn").click()
        wait_for_async(
            page,
            """async id => {
                const work = await (await prksRequest('/api/works/' + encodeURIComponent(id))).json();
                const folders = await (await prksRequest('/api/folders')).json();
                return folders.find(f => f.id === work.folder_id)?.title === 'Tidal channels';
            }""",
            arg=server.ids["work_a"],
            message="Set folder did not file the Work in the created folder",
        )
        self.assertEqual(page.evaluate("() => window.__creates"), created)
        self.assertEqual(page.evaluate("() => window.__filings"), created * 2)

    def test_work_folder_enter_picks_a_folder_whose_name_folds_to_the_query(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        page.evaluate(
            """() => {
                const create = window.createFolder;
                window.__creates = 0;
                window.createFolder = (...args) => { window.__creates += 1; return create(...args); };
            }"""
        )
        page.locator("#prks-work-folder-edit-btn").click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        search = page.locator("#prks-work-folder-search")
        results = page.locator("#prks-work-folder-results")
        search.fill("STRASSE")
        results.locator(".folder-choice", has_text="Straße").wait_for()
        self.assertEqual(results.locator(".result-item--create").count(), 0)
        search.press("Enter")
        self.assertEqual(page.locator("#prks-work-folder-id").input_value(), server.ids["strasse"])
        self.assertEqual(page.evaluate("() => window.__creates"), 0)

    def test_work_folder_offers_no_create_while_the_pending_changes_cannot_be_read(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
            pending = page.evaluate("() => createFolder('Tidal', '')")
            # The server list lacks the pending folder; only the queue holds it.
            page.evaluate(
                """() => {
                    const store = prksSync.store;
                    const list = store.listOperations.bind(store);
                    window.__failOperations = true;
                    store.listOperations = () => window.__failOperations
                        ? Promise.reject(new Error('Operations read aborted'))
                        : list();
                }"""
            )
            page.locator("#prks-work-folder-edit-btn").click()
            status = page.locator("#prks-work-folder-status")
            status.filter(has_text="Could not load folders.").wait_for()
            search = page.locator("#prks-work-folder-search")
            search.fill("Tidal")
            results = page.locator("#prks-work-folder-results")
            self.assertEqual(results.locator(".result-item--create").count(), 0)
            search.press("Enter")
            page.evaluate("() => { window.__failOperations = false; }")
            retry = page.get_by_role("button", name="Retry")
            retry.click()
            retry.wait_for(state="detached")
            search.focus()
            results.locator(".folder-choice strong", has_text=re.compile("^Tidal$")).wait_for()
            self.assertEqual(results.locator(".result-item--create").count(), 0)
            search.press("Enter")
            self.assertEqual(page.locator("#prks-work-folder-id").input_value(), pending)
            creates = page.evaluate(
                "async () => (await prksDurableOperationsOrNone() || [])"
                ".filter(op => op.operation === 'CREATE_FOLDER').length"
            )
            self.assertEqual(creates, 1)
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    @staticmethod
    def _seed_filing_with_tidal(root):
        from backend.domain.organization import folder_commands
        from tests.e2e import fixtures

        ids = FolderPanelFilingTests._seed_filing(root)
        db = fixtures.open_library(fixtures.StorageConfig.for_testing(root))
        ids["tidal"] = folder_commands.create(db.database, fixtures.current_context(), "Tidal", "", None)
        return ids

    def test_work_folder_drops_a_create_that_sync_refuses_during_the_catalogue_read(self):
        server, page, collector = self._start_app(seed_fn=self._seed_filing_with_tidal)
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
            # The server already holds a root "Tidal", so this create is refused TITLE_TAKEN.
            refused = page.evaluate("() => createFolder('Tidal', '')")
            # Hold the editor's catalogue read: the list read that follows its strict queue read.
            page.evaluate(
                """() => {
                    const strict = window.prksReadDurableOperations;
                    const read = window.prksOfflineReadList;
                    let armed = false;
                    window.prksReadDurableOperations = (...args) => strict(...args).then(ops => {
                        window.prksReadDurableOperations = strict;
                        armed = true;
                        return ops;
                    });
                    window.prksOfflineReadList = (key, ...rest) => {
                        if (!armed || key !== PRKS_FOLDERS_LIST_KEY) return read(key, ...rest);
                        window.prksOfflineReadList = read;
                        const answer = read(key, ...rest);
                        return new Promise(resolve => { window.__deliverList = () => answer.then(resolve); });
                    };
                }"""
            )
            page.locator("#prks-work-folder-edit-btn").click()
            page.wait_for_function("() => typeof window.__deliverList === 'function'")
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()
            held.clear()
            wait_for_async(
                page,
                """async id => (await prksDurableOperationsOrNone() || [])
                    .some(op => op.op_id && op.entity_id === id && op.status === 'conflict')""",
                arg=refused,
                message="sync never refused the duplicate create",
            )
            # The refusal is this test's own.
            conflict = next(e for e in collector.console_errors if "409 (Conflict)" in e and "/api/sync/operations" in e)
            collector.console_errors.remove(conflict)
            page.evaluate("() => window.__deliverList()")
            search = page.locator("#prks-work-folder-search")
            page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
            search.fill("Tidal")
            results = page.locator("#prks-work-folder-results")
            exact = results.locator(".folder-choice strong", has_text=re.compile("^Tidal$"))
            exact.first.wait_for()
            self.assertEqual(exact.count(), 1)
            search.press("Enter")
            self.assertEqual(page.locator("#prks-work-folder-id").input_value(), server.ids["tidal"])
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_work_folder_drops_a_create_that_sync_refuses_during_the_filing_read(self):
        server, page, collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        page.locator("#prks-work-folder-edit-btn").click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        # Another client creates "Tidal" after this editor read the catalogue.
        tidal = page.evaluate(
            """async () => (await (await prksRequest('/api/folders', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ title: 'Tidal', parent_id: null }),
            })).json()).id"""
        )
        page.evaluate(
            """() => {
                const observed = window.prksAcknowledgedWorkFolder;
                window.prksAcknowledgedWorkFolder = (...args) => {
                    window.prksAcknowledgedWorkFolder = observed;
                    return new Promise(resolve => { window.__releaseObserved = () => resolve(observed(...args)); });
                };
            }"""
        )
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            search = page.locator("#prks-work-folder-search")
            search.fill("Tidal")
            page.locator("#prks-work-folder-results .result-item--create").wait_for()
            search.press("Enter")
            page.wait_for_function("() => typeof window.__releaseObserved === 'function'")
            refused = page.evaluate(
                """async () => (await prksReadDurableOperations()).find(op => op.operation === 'CREATE_FOLDER').entity_id"""
            )
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()
            held.clear()
            wait_for_async(
                page,
                """async id => (await prksDurableOperationsOrNone() || [])
                    .some(op => op.entity_id === id && op.status === 'conflict')""",
                arg=refused,
                message="sync never refused the duplicate create",
            )
            conflict = next(e for e in collector.console_errors if "409 (Conflict)" in e and "/api/sync/operations" in e)
            collector.console_errors.remove(conflict)
            page.evaluate("() => window.__releaseObserved()")
            page.locator("#prks-work-folder-status", has_text="Could not create folder.").wait_for()
            self.assertEqual(page.locator("#prks-work-folder-id").input_value(), "")
            search.fill("Tidal")
            results = page.locator("#prks-work-folder-results")
            results.locator(".folder-choice strong", has_text=re.compile("^Tidal$")).first.wait_for()
            self.assertEqual(results.locator(".result-item--create").count(), 0)
            search.press("ArrowDown")
            search.press("Enter")
            self.assertEqual(page.locator("#prks-work-folder-id").input_value(), tidal)
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def _open_work_folder_editor_before_tidal(self, page, server):
        """Open Work A's folder editor, then let another client create "Tidal"."""
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        page.locator("#prks-work-folder-edit-btn").click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        return page.evaluate(
            """async () => (await (await prksRequest('/api/folders', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ title: 'Tidal', parent_id: null }),
            })).json()).id"""
        )

    @staticmethod
    def _wait_for_create_refusal(page, collector):
        refused = page.evaluate(
            """async () => (await prksReadDurableOperations()).find(op => op.operation === 'CREATE_FOLDER').entity_id"""
        )
        wait_for_async(
            page,
            """async id => (await prksDurableOperationsOrNone() || [])
                .some(op => op.entity_id === id && op.status === 'conflict')""",
            arg=refused,
            message="sync never refused the duplicate create",
        )
        conflict = next(e for e in collector.console_errors if "409 (Conflict)" in e and "/api/sync/operations" in e)
        collector.console_errors.remove(conflict)
        return refused

    def test_work_folder_drops_a_refused_create_when_the_catalogue_read_fails(self):
        server, page, collector = self._start_app(seed_fn=self._seed_filing)
        tidal = self._open_work_folder_editor_before_tidal(page, server)
        page.evaluate(
            """() => {
                const observed = window.prksAcknowledgedWorkFolder;
                window.prksAcknowledgedWorkFolder = (...args) => {
                    window.prksAcknowledgedWorkFolder = observed;
                    return new Promise(resolve => { window.__releaseObserved = () => resolve(observed(...args)); });
                };
            }"""
        )
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            search = page.locator("#prks-work-folder-search")
            search.fill("Tidal")
            page.locator("#prks-work-folder-results .result-item--create").wait_for()
            search.press("Enter")
            page.wait_for_function("() => typeof window.__releaseObserved === 'function'")
            # The next fresh catalogue read fails.
            page.evaluate(
                """() => {
                    const read = window.fetchFolders;
                    window.__catalogueFailures = 0;
                    window.fetchFolders = (...args) => {
                        window.fetchFolders = read;
                        window.__catalogueFailures += 1;
                        return Promise.reject(new Error('Catalogue unavailable'));
                    };
                }"""
            )
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()
            held.clear()
            refused = self._wait_for_create_refusal(page, collector)
            page.evaluate("() => window.__releaseObserved()")
            status = page.locator("#prks-work-folder-status")
            status.filter(has_text="Could not create folder.").wait_for()
            self.assertEqual(page.evaluate("() => window.__catalogueFailures"), 1)
            self.assertEqual(page.locator("#prks-work-folder-id").input_value(), "")
            retry = page.locator(".prks-work-folder-card button", has_text="Retry")
            retry.wait_for()
            # The refused Folder left the kept choices, which cannot show that "Tidal" is free.
            search.fill("Tidal")
            results = page.locator("#prks-work-folder-results")
            status.filter(has_text="Could not load folders.").wait_for()
            self.assertEqual(results.locator(".result-item--create").count(), 0)
            self.assertEqual(results.locator(".folder-choice strong", has_text=re.compile("^Tidal$")).count(), 0)
            search.press("ArrowDown")
            search.press("Enter")
            self.assertEqual(page.locator("#prks-work-folder-id").input_value(), "")
            retry.click()
            retry.wait_for(state="detached")
            self.assertTrue(status.inner_text().startswith("Could not create folder."))
            search.fill("")
            search.fill("Tidal")
            results.locator(".folder-choice strong", has_text=re.compile("^Tidal$")).first.wait_for()
            self.assertEqual(results.locator(".result-item--create").count(), 0)
            search.press("ArrowDown")
            search.press("Enter")
            self.assertEqual(page.locator("#prks-work-folder-id").input_value(), tidal)
            self.assertEqual(
                page.evaluate(
                    "async () => (await prksReadDurableOperations())"
                    ".filter(op => op.operation === 'CREATE_FOLDER').map(op => op.entity_id)"
                ),
                [refused],
            )
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_work_folder_create_keeps_its_late_work_read_from_a_reopened_editor(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        edit = page.locator("#prks-work-folder-edit-btn")
        edit.click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        # The Work read after the filing waits, then answers with data the reopened editor must not take.
        page.evaluate(
            """() => {
                const read = window.fetchWorkDetails;
                window.fetchWorkDetails = (...args) => {
                    window.fetchWorkDetails = read;
                    return new Promise(resolve => {
                        window.__releaseWork = () => read(...args).then(work => {
                            resolve({ ...work, title: 'Late read' });
                        });
                    });
                };
            }"""
        )
        search = page.locator("#prks-work-folder-search")
        search.fill("Tidal channels")
        page.locator("#prks-work-folder-results .result-item--create").wait_for()
        search.press("Enter")
        page.wait_for_function("() => typeof window.__releaseWork === 'function'")
        edit.click()
        search.wait_for(state="detached")
        edit.click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        reopened = page.locator("#prks-work-folder-search").element_handle()
        page.evaluate("() => window.__releaseWork()")
        wait_for_async(page, "() => true")
        self.assertNotEqual(page.evaluate("() => prksGetFocusedTabContext().getEntity('work')?.title"), "Late read")
        self.assertTrue(reopened.evaluate("el => el.isConnected"))

    def _file_with_a_late_work_read_then_reopen(self, action):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        edit = page.locator("#prks-work-folder-edit-btn")
        edit.click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        search = page.locator("#prks-work-folder-search")
        if action == "set":
            search.fill("marsh")
            page.locator("#prks-work-folder-results .folder-choice").first.locator(
                "strong", has_text=re.compile("^Marsh$")
            ).wait_for()
            search.press("Enter")
        page.evaluate(
            """() => {
                const read = window.fetchWorkDetails;
                window.fetchWorkDetails = (...args) => {
                    window.fetchWorkDetails = read;
                    return new Promise(resolve => {
                        window.__releaseWork = () => read(...args).then(work => {
                            resolve({ ...work, title: 'Late read' });
                        });
                    });
                };
            }"""
        )
        button = "#prks-work-folder-set-btn" if action == "set" else "#prks-work-folder-clear-btn"
        page.locator(button).click()
        page.wait_for_function("() => typeof window.__releaseWork === 'function'")
        edit.click()
        search.wait_for(state="detached")
        edit.click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        reopened = page.locator("#prks-work-folder-search").element_handle()
        page.evaluate("() => window.__releaseWork()")
        wait_for_async(page, "() => true")
        self.assertNotEqual(page.evaluate("() => prksGetFocusedTabContext().getEntity('work')?.title"), "Late read")
        self.assertTrue(reopened.evaluate("el => el.isConnected"))

    def test_work_folder_set_keeps_its_late_work_read_from_a_reopened_editor(self):
        self._file_with_a_late_work_read_then_reopen("set")

    def test_work_folder_remove_keeps_its_late_work_read_from_a_reopened_editor(self):
        self._file_with_a_late_work_read_then_reopen("remove")

    def test_work_folder_editor_reopened_keeps_one_tab_cleanup(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        edit = page.locator("#prks-work-folder-edit-btn")
        cleanups = "() => prksGetFocusedTabContext().cleanupCallbacks.size"
        counts = []
        # Work Notes registers its own tab cleanup once its deferred setup runs.
        page.wait_for_function("() => !!prksGetFocusedTabContext().getResource('workNotesCollapseSync')")
        edit.click()
        for _ in range(5):
            page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
            counts.append(page.evaluate(cleanups))
            edit.click()
            page.locator("#prks-work-folder-search").wait_for(state="detached")
            edit.click()
        self.assertEqual(len(set(counts)), 1, counts)

    def test_work_folder_drops_a_create_that_sync_refuses_after_its_filing_failed(self):
        server, page, collector = self._start_app(seed_fn=self._seed_filing)
        self._open_work_folder_editor_before_tidal(page, server)
        page.evaluate(
            """() => {
                const file = window.patchWorkFolder;
                window.patchWorkFolder = () => {
                    window.patchWorkFolder = file;
                    return Promise.reject(new Error('Filing refused'));
                };
            }"""
        )
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            search = page.locator("#prks-work-folder-search")
            search.fill("Tidal")
            page.locator("#prks-work-folder-results .result-item--create").wait_for()
            search.press("Enter")
            status = page.locator("#prks-work-folder-status")
            status.filter(has_text="Folder created. Could not set it.").wait_for()
            created = page.locator("#prks-work-folder-id").input_value()
            self.assertTrue(created)
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()
            held.clear()
            self.assertEqual(self._wait_for_create_refusal(page, collector), created)
            status.filter(has_text="Could not create folder.").wait_for()
            self.assertEqual(page.locator("#prks-work-folder-id").input_value(), "")
            self.assertTrue(page.locator("#prks-work-folder-set-btn").is_disabled())
            self.assertFalse(
                page.evaluate(
                    "async () => (await prksReadDurableOperations()).some(op => op.operation === 'SET_WORK_FOLDER')"
                )
            )
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def _hold_work_folder_writes(self, page):
        page.evaluate(
            """() => {
                const create = window.createFolder;
                window.__creates = [];
                window.createFolder = (...args) => new Promise((resolve, reject) => {
                    window.__releaseCreate = () => create(...args)
                        .then(id => { window.__creates.push(id); return id; }).then(resolve, reject);
                });
                const file = window.patchWorkFolder;
                window.__filings = [];
                window.patchWorkFolder = (workId, folderId, ...rest) => {
                    window.__filings.push(folderId);
                    return new Promise((resolve, reject) => {
                        window.__releaseFiling = () => file(workId, folderId, ...rest).then(resolve, reject);
                    });
                };
            }"""
        )

    def test_work_folder_create_leaves_a_reopened_editor_alone(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        self._hold_work_folder_writes(page)
        edit = page.locator("#prks-work-folder-edit-btn")
        edit.click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        search = page.locator("#prks-work-folder-search")
        search.fill("Tidal channels")
        page.locator("#prks-work-folder-results .result-item--create").wait_for()
        search.press("Enter")
        page.wait_for_function("() => typeof window.__releaseCreate === 'function'")
        old_search = search.element_handle()
        edit.click()
        page.wait_for_function("el => !el.isConnected", arg=old_search)
        edit.click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        search.fill("marsh")
        page.evaluate("() => window.__releaseCreate()")
        wait_for_async(
            page,
            "async () => (await fetchFolders()).some(row => row.title === 'Tidal channels')",
            message="the folder was never created",
        )
        self.assertEqual(page.evaluate("() => window.__filings"), [])
        self.assertEqual(search.input_value(), "marsh")
        self.assertEqual(page.locator("#prks-work-folder-edit-btn").get_attribute("aria-expanded"), "true")

    def test_work_folder_create_files_nothing_after_the_editor_reopens_during_the_filing_read(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        work_a = server.ids["work_a"]
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", work_a)
        # The filing's folder-state read waits; every durable filing is counted.
        page.evaluate(
            """() => {
                const observed = window.prksAcknowledgedWorkFolder;
                window.prksAcknowledgedWorkFolder = (...args) => {
                    window.prksAcknowledgedWorkFolder = observed;
                    return new Promise(resolve => {
                        window.__releaseObserved = () => {
                            const answer = observed(...args);
                            resolve(answer);
                            return answer;
                        };
                    });
                };
                const file = window.prksSetWorkFolderDurably;
                window.__durableFilings = 0;
                window.prksSetWorkFolderDurably = (...args) => { window.__durableFilings += 1; return file(...args); };
            }"""
        )
        edit = page.locator("#prks-work-folder-edit-btn")
        edit.click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        search = page.locator("#prks-work-folder-search")
        search.fill("Tidal channels")
        page.locator("#prks-work-folder-results .result-item--create").wait_for()
        search.press("Enter")
        page.wait_for_function("() => typeof window.__releaseObserved === 'function'")
        old_search = search.element_handle()
        edit.click()
        page.wait_for_function("el => !el.isConnected", arg=old_search)
        edit.click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        # The held read itself, then one task: the old handler's continuation runs in between.
        page.evaluate(
            """async () => {
                await window.__releaseObserved();
                await new Promise(resolve => setTimeout(resolve, 0));
            }"""
        )
        self.assertEqual(page.evaluate("() => window.__durableFilings"), 0)
        filings = page.evaluate(
            """async id => (await prksReadDurableOperations() || [])
                .filter(op => op.operation === 'SET_WORK_FOLDER' && op.entity_id === id).length""",
            work_a,
        )
        self.assertEqual(filings, 0)

    def test_work_folder_set_waits_for_the_new_folder_filing(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        self._hold_work_folder_writes(page)
        page.locator("#prks-work-folder-edit-btn").click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        search = page.locator("#prks-work-folder-search")
        search.fill("Tidal channels")
        page.locator("#prks-work-folder-results .result-item--create").wait_for()
        search.press("Enter")
        page.wait_for_function("() => typeof window.__releaseCreate === 'function'")
        page.evaluate("() => window.__releaseCreate()")
        page.wait_for_function("() => typeof window.__releaseFiling === 'function'")
        set_button = page.locator("#prks-work-folder-set-btn")
        self.assertTrue(set_button.is_disabled())
        # A connectivity change recomputes the editor's controls and keeps Set unavailable.
        page.evaluate("() => prksApplyWorkFolderOfflineState(prksGetFocusedTabContext())")
        self.assertTrue(set_button.is_disabled())
        set_button.dispatch_event("click")
        created = page.evaluate("() => window.__creates")
        self.assertEqual(page.evaluate("() => window.__filings"), created)
        page.evaluate("() => window.__releaseFiling()")
        page.locator("#prks-work-folder-edit-btn", has_text="Edit").wait_for()
        self.assertEqual(page.evaluate("() => window.__filings"), created)

    def test_work_folder_drops_the_create_row_reopened_while_the_folder_saves(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/works/' + id) }", server.ids["work_a"])
        page.evaluate(
            """() => {
                const create = window.createFolder;
                window.__creates = [];
                window.__createCalls = 0;
                let release;
                window.__releaseCreate = new Promise(resolve => { release = resolve; });
                window.__letCreateFinish = release;
                window.createFolder = (...args) => (window.__createCalls += 1, window.__releaseCreate)
                    .then(() => create(...args))
                    .then(id => { window.__creates.push(id); return id; });
                const file = window.patchWorkFolder;
                window.__filings = [];
                window.patchWorkFolder = (workId, folderId, ...rest) => {
                    window.__filings.push(folderId);
                    if (window.__filings.length === 1) return Promise.reject(new Error('Filing refused'));
                    return file(workId, folderId, ...rest);
                };
            }"""
        )
        page.locator("#prks-work-folder-edit-btn").click()
        page.wait_for_function("() => !!document.getElementById('prks-work-folder-search')?.oninput")
        search = page.locator("#prks-work-folder-search")
        search.fill("Tidal channels")
        results = page.locator("#prks-work-folder-results")
        results.locator(".result-item--create").wait_for()
        search.press("Enter")
        search.press("ArrowDown")
        results.locator(".result-item--create").wait_for()
        page.evaluate("() => window.__letCreateFinish()")
        page.locator("#prks-work-folder-status", has_text="Folder created. Could not set it.").wait_for()
        created = page.evaluate("() => window.__creates")
        self.assertEqual(len(created), 1)
        self.assertEqual(page.locator("#prks-work-folder-id").input_value(), created[0])
        self.assertFalse(results.evaluate("el => el.classList.contains('is-open')"))
        # The Create row calls createFolder synchronously from its mousedown.
        search.press("Enter")
        self.assertEqual(page.evaluate("() => window.__createCalls"), 1)
        self.assertEqual(page.evaluate("() => window.__filings"), created)

    def test_move_folder_results_stay_closed_when_focus_left_before_the_catalogue(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        catalogue = re.compile(r".*/api/folders(\?.*)?$")
        held = []

        def hold_catalogue(route):
            held.append(route)

        # The request event comes before the route callback: wait for the held route itself.
        page.expose_function("__prksHeldCatalogue", lambda: bool(held))
        with page.expect_response(catalogue):
            page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["source"])
        edit = page.locator("#prks-folder-parent-edit-btn")
        edit.wait_for()
        # Held from here on: the Folder page's own catalogue read has answered.
        page.route(catalogue, hold_catalogue)
        try:
            with page.expect_request(catalogue):
                edit.click()
            wait_for_async(page, "() => window.__prksHeldCatalogue()", message="the editor's catalogue read was not held")
            search = page.locator("#prks-folder-parent-search")
            search.fill("marsh")
            search.evaluate("el => el.blur()")
        finally:
            page.unroute(catalogue, hold_catalogue)
            for route in held:
                route.continue_()
        self.assertGreater(len(held), 0)
        page.wait_for_function("() => typeof document.getElementById('prks-folder-parent-search').onfocus === 'function'")
        results = page.locator("#prks-folder-parent-results")
        self.assertFalse(results.evaluate("el => el.classList.contains('is-open')"))
        self.assertEqual(search.input_value(), "marsh")
        search.focus()
        results.locator(".folder-choice strong", has_text=re.compile("^Marsh$")).wait_for()

    def test_a_panel_refresh_keeps_the_pending_move_on_screen(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        source = server.ids["source"]
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", source)
        page.locator("#prks-folder-parent-edit-btn").click()
        page.locator("#prks-folder-parent-search").fill("marsh")
        page.locator("#prks-folder-parent-results .folder-choice strong", has_text=re.compile("^Marsh$")).click()
        held = []

        def hold_sync(route):
            held.append(route)

        # The server keeps the old parent while the move waits in the durable queue.
        page.route("**/api/sync/operations", hold_sync)
        try:
            page.locator("#prks-folder-parent-save-btn").click()
            panel = page.locator("#panel-content")
            panel.get_by_role("link", name="Marsh", exact=True).wait_for()
            # Filing or a tag change re-reads the server detail, which still names the old parent.
            page.evaluate("() => { document.querySelector('#panel-content > *').dataset.e2eOld = '1' }")
            page.evaluate("id => prksReloadEntityTagsUI('folder', id)", source)
            page.wait_for_function("() => !document.querySelector('#panel-content [data-e2e-old]')")
            panel.get_by_role("link", name="Marsh", exact=True).wait_for()
            self.assertEqual(panel.get_by_role("link", name="Field studies", exact=True).count(), 0)
            # Move folder offers the old parent back and hides the effective one.
            page.locator("#prks-folder-parent-edit-btn").click()
            search = page.locator("#prks-folder-parent-search")
            choices = page.locator("#prks-folder-parent-results .folder-choice strong")
            search.fill("field")
            choices.filter(has_text=re.compile("^Field studies$")).wait_for()
            search.fill("marsh")
            choices.first.wait_for()
            self.assertEqual(choices.filter(has_text=re.compile("^Marsh$")).count(), 0)
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    _COUNT_FILINGS_AND_HOLD_REFRESH_JS = """() => {
        window.__filings = 0;
        const add = window.addWorkToFolder;
        window.addWorkToFolder = (...args) => { window.__filings += 1; return add(...args); };
        const reload = window.prksReloadEntityTagsUI;
        window.__holdNextRefresh = () => {
            window.prksReloadEntityTagsUI = (...args) => new Promise((resolve, reject) => {
                window.prksReloadEntityTagsUI = reload;
                window.__failRefresh = () => reject(new Error('Refresh refused'));
                window.__passRefresh = () => reload(...args).then(resolve, reject);
            });
        };
    }"""

    def _open_library_picker(self, seed_fn=None):
        server, page, collector = self._start_app(seed_fn=seed_fn or self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["source"])
        page.locator("#prks-folder-library-edit-btn").click()
        page.evaluate(self._COUNT_FILINGS_AND_HOLD_REFRESH_JS)
        return server, page, collector

    def test_folder_library_add_keeps_its_text_when_icons_do_not_render(self):
        _server, page, _collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        page.set_viewport_size({"width": 320, "height": 720})
        add = results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE)))
        search.fill("E2E")
        add.wait_for()
        self.assertEqual(add.locator("svg").count(), 1)
        self.assertLessEqual(add.locator(".prks-btn__label").bounding_box()["width"], 1)
        page.evaluate("() => { window.lucide = undefined; }")
        search.fill("")
        search.fill("E2E")
        add.wait_for()
        self.assertEqual(add.locator("svg").count(), 0)
        self.assertEqual(add.inner_text().strip(), "Add")
        self.assertGreater(add.locator(".prks-btn__label").bounding_box()["width"], 10)
        box = add.bounding_box()
        self.assertGreaterEqual(box["width"], 44)
        self.assertGreaterEqual(box["height"], 44)

    def test_folder_library_rebuilt_picker_keeps_the_outcome_and_keyboard_focus(self):
        _server, page, _collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        search.fill("E2E")
        add = results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE)))
        old_search = search.element_handle()
        add.focus()
        page.keyboard.press("Enter")
        page.wait_for_function("el => !el.isConnected", arg=old_search)
        page.locator("#prks-folder-library-outcome", has_text="Added.").wait_for()
        page.wait_for_function("() => document.activeElement?.id === 'prks-folder-library-add-search'")

    def _fail_held_refresh(self, page):
        page.wait_for_function("() => typeof window.__failRefresh === 'function'")
        page.evaluate("() => { const fail = window.__failRefresh; window.__failRefresh = null; fail(); }")

    @staticmethod
    def _drop_injected_connection_failures(collector, url_suffix, count):
        """Remove the records of exactly `count` connections this test dropped for one URL."""
        for records, matches in (
            (collector.failed_requests, lambda record: record.startswith("GET ") and record.endswith(url_suffix)),
            (
                collector.console_errors,
                lambda record: "ERR_CONNECTION_FAILED" in record and record.endswith(url_suffix + ")"),
            ),
        ):
            dropped = 0
            kept = []
            for record in records:
                if dropped < count and matches(record):
                    dropped += 1
                else:
                    kept.append(record)
            records[:] = kept

    @staticmethod
    def _drop_injected_503s(collector, path, url_suffix, count):
        """Remove the records of exactly `count` 503 answers this test injected for one URL."""
        record = "GET %s -> 503" % path
        for _ in range(count):
            collector.http_5xx.remove(record)
        dropped = 0
        kept = []
        for error in collector.console_errors:
            if dropped < count and "status of 503" in error and error.endswith(url_suffix + ")"):
                dropped += 1
            else:
                kept.append(error)
        collector.console_errors[:] = kept

    def test_folder_library_keeps_a_saved_filing_when_the_refresh_fails(self):
        server, page, collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        outcome = page.locator("#prks-folder-library-outcome")
        search.fill("E2E")
        old_search = search.element_handle()
        page.evaluate("() => window.__holdNextRefresh()")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        self._fail_held_refresh(page)
        outcome.filter(has_text="Added. Could not refresh the folder.").wait_for()
        page.locator("#prks-folder-library-refresh").wait_for()
        # The search is read again: the filed Work shows as in this Folder, with no second action.
        filed = results.locator(".folder-choice", has_text=WORK_B_TITLE)
        filed.get_by_text("In this folder").wait_for()
        self.assertEqual(filed.get_by_role("button").count(), 0)

        # A failed detail read keeps the Folder on screen and the refresh on offer.
        detail = re.compile(r".*/api/folders/%s$" % re.escape(server.ids["source"]))
        refused = []

        def refuse_detail(route):
            refused.append(route.request.url)
            route.fulfill(status=503, content_type="application/json", body='{"detail":"busy"}')

        page.route(detail, refuse_detail)
        try:
            refresh = page.locator("#prks-folder-library-refresh")
            refresh.click()
            page.wait_for_function("() => document.querySelector('#prks-folder-library-refresh:enabled')")
            self.assertGreater(len(refused), 0)
        finally:
            page.unroute(detail, refuse_detail)
        detail_path = "/api/folders/" + server.ids["source"]
        self._drop_injected_503s(collector, detail_path, detail_path, len(refused))
        self.assertTrue(old_search.evaluate("el => el.isConnected"))
        self.assertEqual(outcome.text_content(), "Added. Could not refresh the folder.")
        page.locator("#prks-folder-library-refresh").click()
        page.wait_for_function("el => !el.isConnected", arg=old_search)
        search.fill("E2E")
        row = results.locator(".folder-choice", has_text=WORK_B_TITLE)
        row.get_by_text("In this folder").wait_for()
        self.assertEqual(page.evaluate("() => window.__filings"), 1)

    def test_folder_library_offers_the_refresh_to_a_keyboard_filing(self):
        _server, page, _collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        add = results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE)))
        search.fill("E2E")
        add.wait_for()
        old_search = search.element_handle()
        page.evaluate("() => window.__holdNextRefresh()")
        search.press("ArrowDown")
        self.assertTrue(add.evaluate("el => el === document.activeElement"))
        page.keyboard.press("Enter")
        self._fail_held_refresh(page)
        refresh = page.locator("#prks-folder-library-refresh")
        refresh.wait_for()
        self.assertTrue(refresh.evaluate("el => el === document.activeElement"))
        # The search the filing scheduled was cancelled with the list: its status goes with it.
        page.wait_for_function("() => document.getElementById('prks-folder-library-status').textContent === ''")
        page.keyboard.press("Enter")
        page.wait_for_function("el => !el.isConnected", arg=old_search)
        self.assertEqual(page.evaluate("() => window.__filings"), 1)

    def test_folder_library_keeps_the_refresh_when_the_next_filing_fails(self):
        server, page, _collector = self._open_library_picker(self._seed_work_a_in_marsh)
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        outcome = page.locator("#prks-folder-library-outcome")
        refresh = page.locator("#prks-folder-library-refresh")
        search.fill("E2E")
        page.evaluate("() => window.__holdNextRefresh()")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        self._fail_held_refresh(page)
        outcome.filter(has_text="Added. Could not refresh the folder.").wait_for()
        refresh.wait_for()
        self.assertFalse(self._shown_in_folder(page, server.ids["work_b"]))
        # The next filing fails before its write: the folder still lacks the first Work.
        page.evaluate(
            """() => {
                window.patchWorkFolder = () => new Promise((resolve, reject) => {
                    window.__refuseMove = () => reject(new Error('Move refused'));
                });
            }"""
        )
        search.fill("Research")
        results.get_by_role("button", name=re.compile("Move here.*" + re.escape(WORK_A_TITLE))).click()
        page.wait_for_function("() => typeof window.__refuseMove === 'function'")
        # A refresh meanwhile could rebuild the panel under the filing.
        self.assertTrue(refresh.is_disabled())
        page.evaluate("() => window.__refuseMove()")
        outcome.filter(has_text="Move refused").wait_for()
        page.wait_for_function("() => document.querySelector('#prks-folder-library-refresh:enabled')")
        old_search = search.element_handle()
        refresh.click()
        page.wait_for_function("el => !el.isConnected", arg=old_search)
        wait_for_async(
            page,
            "async id => (prksGetFocusedTabContext().getEntity('folder')?.works || []).some(w => w.id === id)",
            arg=server.ids["work_b"],
            message="the refresh never showed the first Work",
        )
        # The rebuilt picker takes the outcome once the reload returns, after the Folder commits.
        page.wait_for_function(
            "() => document.getElementById('prks-folder-library-outcome')?.textContent === 'Move refused'"
        )
        self.assertEqual(refresh.count(), 0)
        self.assertEqual(page.evaluate("() => window.__filings"), 1)

    def test_folder_route_shows_a_folder_whose_deletion_sync_refuses_during_its_read(self):
        server, page, collector = self._start_app(seed_fn=self._seed_filing)
        source = server.ids["source"]
        held_sync = []
        held_detail = []

        def hold_sync(route):
            held_sync.append(route)

        def hold_detail(route):
            held_detail.append(route)

        detail = re.compile(r".*/api/folders/%s$" % re.escape(source))
        page.route("**/api/sync/operations", hold_sync)
        try:
            # Estuary holds a Work and a subfolder, so the server refuses its deletion.
            page.evaluate("id => deleteFolderCanonical(id, 'Estuary')", source)
            page.route(detail, hold_detail)
            page.expose_function("__prksHeldDetail", lambda: bool(held_detail))
            page.evaluate("id => { void prksNavigate('#/folders/' + id) }", source)
            wait_for_async(page, "() => window.__prksHeldDetail()", message="Folder detail read was not held")
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held_sync:
                route.continue_()
            held_sync.clear()
            wait_for_async(
                page,
                """async id => (await prksDurableOperationsOrNone() || [])
                    .some(op => op.operation === 'DELETE_FOLDER' && op.entity_id === id && op.status === 'conflict')""",
                arg=source,
                message="sync never refused the deletion",
            )
            conflict = next(e for e in collector.console_errors if "409 (Conflict)" in e and "/api/sync/operations" in e)
            collector.console_errors.remove(conflict)
            page.unroute(detail, hold_detail)
            for route in held_detail:
                route.continue_()
            held_detail.clear()
            page.wait_for_function(
                "id => prksGetFocusedTabContext().getEntity('folder')?.id === id", arg=source
            )
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            page.unroute(detail, hold_detail)
            for route in held_sync + held_detail:
                route.continue_()

    def test_folder_library_keeps_a_newer_filing_picker_when_an_older_retry_lands(self):
        _server, page, _collector = self._open_library_picker(self._seed_work_a_in_marsh)
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        outcome = page.locator("#prks-folder-library-outcome")
        refresh = page.locator("#prks-folder-library-refresh")
        search.fill("E2E")
        page.evaluate("() => window.__holdNextRefresh()")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        self._fail_held_refresh(page)
        refresh.wait_for()
        # The retry waits while a newer filing starts from the same picker.
        page.evaluate("() => window.__holdNextRefresh()")
        refresh.click()
        page.wait_for_function("() => typeof window.__passRefresh === 'function'")
        page.evaluate(
            """() => {
                window.patchWorkFolder = () => new Promise((resolve, reject) => {
                    window.__refuseMove = () => reject(new Error('Move refused'));
                });
            }"""
        )
        # The same results, so the search generation stays.
        results.get_by_role("button", name=re.compile("Move here.*" + re.escape(WORK_A_TITLE))).click()
        page.wait_for_function("() => typeof window.__refuseMove === 'function'")
        picker = search.element_handle()
        page.evaluate("async () => { await window.__passRefresh(); }")
        self.assertTrue(picker.evaluate("el => el.isConnected"))
        page.evaluate("() => window.__refuseMove()")
        outcome.filter(has_text="Move refused").wait_for()
        self.assertTrue(picker.evaluate("el => el.isConnected"))

    def test_folder_library_keeps_the_refresh_when_the_reload_does_not_publish(self):
        _server, page, _collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        # A newer reload supersedes this one: it settles without publishing the Folder.
        page.evaluate(
            """() => {
                const reload = window.prksReloadEntityTagsUI;
                window.prksReloadEntityTagsUI = () => {
                    window.prksReloadEntityTagsUI = reload;
                    return Promise.resolve(undefined);
                };
            }"""
        )
        search.fill("E2E")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        page.locator("#prks-folder-library-outcome", has_text="Added. Could not refresh the folder.").wait_for()
        page.locator("#prks-folder-library-refresh").wait_for()

    def test_folder_library_keeps_keyboard_focus_on_a_newer_search_when_the_refresh_fails(self):
        _server, page, _collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        add = results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE)))
        search.fill("E2E")
        add.wait_for()
        page.evaluate("() => window.__holdNextRefresh()")
        search.press("ArrowDown")
        self.assertTrue(add.evaluate("el => el === document.activeElement"))
        page.keyboard.press("Enter")
        page.wait_for_function("() => typeof window.__failRefresh === 'function'")
        self.assertTrue(search.evaluate("el => el === document.activeElement"))
        search.fill("Research")
        newer = results.locator(".folder-choice", has_text=WORK_A_TITLE)
        newer.wait_for()
        self._fail_held_refresh(page)
        page.locator("#prks-folder-library-refresh").wait_for()
        newer.wait_for()
        self.assertTrue(search.evaluate("el => el === document.activeElement"))
        page.keyboard.type("x")
        self.assertEqual(search.input_value(), "Researchx")

    def _hold_a_refresh_retry(self, page):
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        search.fill("E2E")
        page.evaluate("() => window.__holdNextRefresh()")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        self._fail_held_refresh(page)
        refresh = page.locator("#prks-folder-library-refresh")
        page.evaluate("() => window.__holdNextRefresh()")
        refresh.click()
        page.wait_for_function("() => typeof window.__failRefresh === 'function'")
        self.assertTrue(search.evaluate("el => el === document.activeElement"))
        return search, results

    def test_folder_library_drops_a_late_refresh_failure_after_escape(self):
        _server, page, _collector = self._open_library_picker()
        search, results = self._hold_a_refresh_retry(page)
        search.press("Escape")
        self._fail_held_refresh(page)
        self.assertFalse(results.evaluate("el => el.classList.contains('is-open')"))
        self.assertEqual(results.get_by_role("button").count(), 0)
        self.assertEqual(page.locator("#prks-folder-library-status").text_content(), "")
        self.assertEqual(
            page.locator("#prks-folder-library-outcome").text_content(), "Added. Could not refresh the folder."
        )

    def test_folder_library_keeps_the_refresh_beside_a_newer_search(self):
        _server, page, _collector = self._open_library_picker()
        search, results = self._hold_a_refresh_retry(page)
        search.fill("Research")
        current = results.locator(".folder-choice", has_text=WORK_A_TITLE)
        current.wait_for()
        self._fail_held_refresh(page)
        page.locator("#prks-folder-library-outcome", has_text="Added. Could not refresh the folder.").wait_for()
        current.wait_for()
        page.locator("#prks-folder-library-refresh:enabled").wait_for()
        self.assertEqual(search.input_value(), "Research")

    def test_folder_library_clears_the_refresh_failure_when_a_retry_succeeds_beside_a_newer_search(self):
        _server, page, _collector = self._open_library_picker()
        search, results = self._hold_a_refresh_retry(page)
        search.fill("Research")
        results.locator(".folder-choice", has_text=WORK_A_TITLE).wait_for()
        page.evaluate("() => window.__passRefresh()")
        page.locator("#prks-folder-library-outcome", has_text=re.compile("^Added\\.$")).wait_for()
        self.assertEqual(page.locator("#prks-folder-library-refresh").count(), 0)
        self.assertEqual(search.input_value(), "Research")

    def test_folder_library_keeps_a_newer_refusal_when_an_older_retry_fails(self):
        _server, page, _collector = self._open_library_picker(self._seed_work_a_in_marsh)
        search, results = self._hold_a_refresh_retry(page)
        outcome = page.locator("#prks-folder-library-outcome")
        page.evaluate(
            """() => {
                window.patchWorkFolder = () => Promise.reject(new Error('Move refused'));
            }"""
        )
        search.fill("Research")
        results.get_by_role("button", name=re.compile("Move here.*" + re.escape(WORK_A_TITLE))).click()
        outcome.filter(has_text="Move refused").wait_for()
        self._fail_held_refresh(page)
        results.locator(".folder-choice", has_text=WORK_A_TITLE).wait_for()
        self.assertEqual(outcome.text_content(), "Move refused")

    def test_folder_library_keeps_a_newer_refresh_button_when_an_older_retry_fails(self):
        _server, page, _collector = self._open_library_picker(self._seed_work_a_in_marsh)
        search, results = self._hold_a_refresh_retry(page)
        outcome = page.locator("#prks-folder-library-outcome")
        page.evaluate(
            """() => {
                window.__failOlderRetry = window.__failRefresh;
                window.__failRefresh = null;
                window.__moves = 0;
                const move = window.patchWorkFolder;
                window.patchWorkFolder = (...args) => { window.__moves += 1; return move(...args); };
            }"""
        )
        search.fill("Research")
        page.evaluate("() => window.__holdNextRefresh()")
        results.get_by_role("button", name=re.compile("Move here.*" + re.escape(WORK_A_TITLE))).click()
        self._fail_held_refresh(page)
        refresh = page.locator("#prks-folder-library-refresh")
        refresh.wait_for()
        page.evaluate("async () => { window.__failOlderRetry(); await new Promise(resolve => setTimeout(resolve)); }")
        self.assertEqual(outcome.text_content(), "Moved. Could not refresh the folder.")
        self.assertEqual(refresh.count(), 1)
        moved = results.locator(".folder-choice", has_text=WORK_A_TITLE)
        moved.get_by_text("In this folder").wait_for()
        self.assertEqual(moved.get_by_role("button").count(), 0)
        old_search = search.element_handle()
        refresh.click()
        page.wait_for_function("el => !el.isConnected", arg=old_search)
        outcome.filter(has_text="Moved.").wait_for()
        self.assertEqual(page.evaluate("() => window.__moves"), 1)

    def test_folder_library_reissues_a_search_that_was_pending_when_the_filing_landed(self):
        server, page, _collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        page.evaluate(
            """() => {
                const add = window.addWorkToFolder;
                window.addWorkToFolder = (...args) => new Promise((resolve, reject) => {
                    window.__releaseAdd = () => add(...args).then(resolve, reject);
                });
                const reload = window.prksReloadEntityTagsUI;
                window.__refreshed = 0;
                window.prksReloadEntityTagsUI = (...args) => reload(...args).finally(() => { window.__refreshed += 1; });
            }"""
        )
        search.fill("E2E")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        page.wait_for_function("() => typeof window.__releaseAdd === 'function'")
        # The newer query reads the server before the filing reaches it.
        page.evaluate(
            """() => {
                const read = window.fetchSearch;
                window.fetchSearch = (...args) => new Promise(resolve => {
                    window.fetchSearch = read;
                    const answer = read(...args).then(rows => { window.__staleRows = rows; return rows; });
                    window.__releaseSearch = () => answer.then(resolve);
                });
            }"""
        )
        search.fill("Related")
        page.wait_for_function("() => Array.isArray(window.__staleRows)")
        # The held answer still shows the Work outside this Folder.
        stale_row = page.evaluate("id => window.__staleRows.find(row => row.id === id) || null", server.ids["work_b"])
        self.assertIsNotNone(stale_row)
        self.assertFalse(stale_row.get("folder_id"))
        page.evaluate("() => window.__releaseAdd()")
        wait_for_async(
            page,
            "async () => (await prksReadDurableOperations())?.length === 0",
            message="sync never retired the filing",
        )
        page.wait_for_function("() => window.__refreshed === 1")
        page.evaluate("async () => { await window.__releaseSearch(); await new Promise(resolve => setTimeout(resolve)); }")
        row = results.locator(".folder-choice", has_text=WORK_B_TITLE)
        row.get_by_text("In this folder").wait_for()
        self.assertEqual(row.get_by_role("button").count(), 0)
        self.assertEqual(search.input_value(), "Related")

    def test_folder_library_refreshes_the_folder_when_done_follows_a_saved_filing(self):
        _server, page, _collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        page.evaluate(
            """() => {
                const add = window.addWorkToFolder;
                window.addWorkToFolder = (...args) => add(...args).then(value => new Promise(resolve => {
                    window.__finishAdd = () => resolve(value);
                }));
                const reload = window.prksReloadEntityTagsUI;
                window.__refreshed = 0;
                window.prksReloadEntityTagsUI = (...args) => reload(...args).finally(() => { window.__refreshed += 1; });
            }"""
        )
        search.fill("E2E")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        # The filing is saved; Done lands before the write call returns.
        page.wait_for_function("() => typeof window.__finishAdd === 'function'")
        page.locator("#prks-folder-library-edit-btn").click()
        search.wait_for(state="detached")
        page.evaluate("() => window.__finishAdd()")
        page.wait_for_function("() => window.__refreshed === 1")
        page.wait_for_function(
            "id => (prksGetFocusedTabContext().getEntity('folder')?.works || []).some(w => w.id === id)",
            arg=_server.ids["work_b"],
        )

    def test_folder_library_keeps_a_reopened_picker_when_an_old_refresh_lands(self):
        _server, page, _collector = self._open_library_picker(self._seed_work_a_in_marsh)
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        edit = page.locator("#prks-folder-library-edit-btn")
        search.fill("E2E")
        page.evaluate("() => window.__holdNextRefresh()")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        page.wait_for_function("() => typeof window.__passRefresh === 'function'")
        # Done, then Manage files again: a new picker while the old refresh waits.
        edit.click()
        search.wait_for(state="detached")
        edit.click()
        page.evaluate(
            """() => {
                const move = window.patchWorkFolder;
                window.patchWorkFolder = (...args) => new Promise((resolve, reject) => {
                    window.__releaseMove = () => move(...args).then(resolve, reject);
                });
            }"""
        )
        search.fill("Research")
        results.get_by_role("button", name=re.compile("Move here.*" + re.escape(WORK_A_TITLE))).click()
        page.wait_for_function("() => typeof window.__releaseMove === 'function'")
        reopened = search.element_handle()
        page.evaluate("() => window.__passRefresh()")
        self.assertTrue(reopened.evaluate("el => el.isConnected"))
        page.evaluate("() => window.__releaseMove()")
        page.wait_for_function("el => !el.isConnected", arg=reopened)
        search.fill("Research")
        results.locator(".folder-choice", has_text=WORK_A_TITLE).get_by_text("In this folder").wait_for()


    def test_folder_library_keeps_the_next_filing_when_a_refresh_retry_succeeds_late(self):
        _server, page, _collector = self._open_library_picker(self._seed_work_a_in_marsh)
        search, results = self._hold_a_refresh_retry(page)
        page.evaluate(
            """() => {
                const move = window.patchWorkFolder;
                window.patchWorkFolder = (...args) => new Promise((resolve, reject) => {
                    window.__releaseMove = () => move(...args).then(resolve, reject);
                });
            }"""
        )
        search.fill("Research")
        results.get_by_role("button", name=re.compile("Move here.*" + re.escape(WORK_A_TITLE))).click()
        page.wait_for_function("() => typeof window.__releaseMove === 'function'")
        old_search = search.element_handle()
        # The retry's read lands while the move waits: the newer search keeps the panel.
        page.evaluate("() => window.__passRefresh()")
        self.assertTrue(old_search.evaluate("el => el.isConnected"))
        page.evaluate("() => window.__releaseMove()")
        page.wait_for_function("el => !el.isConnected", arg=old_search)
        search.fill("Research")
        results.locator(".folder-choice", has_text=WORK_A_TITLE).get_by_text("In this folder").wait_for()

    def test_folder_library_reports_a_late_filing_refusal_after_a_new_search(self):
        _server, page, _collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        outcome = page.locator("#prks-folder-library-outcome")
        refusal = "Could not add %s. Filing refused" % WORK_B_TITLE
        page.evaluate(
            """() => {
                window.addWorkToFolder = () => new Promise((_resolve, reject) => {
                    window.__failFiling = () => reject(new Error('Filing refused'));
                });
            }"""
        )
        search.fill("E2E")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        page.wait_for_function("() => typeof window.__failFiling === 'function'")
        # The refusal lands first and the newer search last.
        page.evaluate(
            """() => {
                const read = window.fetchSearch;
                window.fetchSearch = (...args) => new Promise(resolve => {
                    window.fetchSearch = read;
                    window.__releaseSearch = () => read(...args).then(resolve);
                });
            }"""
        )
        search.fill("Research")
        page.wait_for_function("() => typeof window.__releaseSearch === 'function'")
        page.evaluate("() => window.__failFiling()")
        outcome.filter(has_text=refusal).wait_for()
        page.evaluate("() => window.__releaseSearch()")
        results.locator(".folder-choice", has_text=WORK_A_TITLE).wait_for()
        self.assertEqual(outcome.text_content(), refusal)

    def test_folder_library_reports_a_refusal_that_lands_after_the_newer_search(self):
        _server, page, _collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        page.evaluate(
            """() => {
                window.addWorkToFolder = () => new Promise((_resolve, reject) => {
                    window.__failFiling = () => reject(new Error('Filing refused'));
                });
            }"""
        )
        search.fill("E2E")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        page.wait_for_function("() => typeof window.__failFiling === 'function'")
        search.fill("Research")
        current = results.locator(".folder-choice", has_text=WORK_A_TITLE)
        current.wait_for()
        page.evaluate("() => window.__failFiling()")
        page.locator(
            "#prks-folder-library-outcome",
            has_text="Could not add %s. Filing refused" % WORK_B_TITLE,
        ).wait_for()
        self.assertTrue(current.is_visible())

    def test_folder_library_keeps_the_folder_current_when_a_filing_lands_after_a_new_search(self):
        _server, page, _collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        page.evaluate(
            """() => {
                const add = window.addWorkToFolder;
                window.addWorkToFolder = (...args) => new Promise((resolve, reject) => {
                    window.__releaseAdd = () => add(...args).then(resolve, reject);
                });
                const reload = window.prksReloadEntityTagsUI;
                window.__refreshes = 0;
                window.prksReloadEntityTagsUI = (...args) => { window.__refreshes += 1; return reload(...args); };
            }"""
        )
        search.fill("E2E")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        page.wait_for_function("() => typeof window.__releaseAdd === 'function'")
        # The newer query still matches the Work being filed.
        search.fill("Related")
        row = results.locator(".folder-choice", has_text=WORK_B_TITLE)
        row.get_by_role("button").wait_for()
        old_search = search.element_handle()
        page.evaluate("() => window.__releaseAdd()")
        row.get_by_text("In this folder").wait_for()
        self.assertEqual(row.get_by_role("button").count(), 0)
        # The Folder itself is read again; only the picker stays.
        page.wait_for_function("() => window.__refreshes === 1")
        self.assertTrue(old_search.evaluate("el => el.isConnected"))
        self.assertEqual(search.input_value(), "Related")
        self.assertEqual(page.locator("#prks-folder-library-outcome").text_content(), "Added.")

    def test_folder_library_projects_a_pending_filing_that_lands_after_a_new_search(self):
        server, page, _collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        held = []

        def hold_sync(route):
            held.append(route)

        page.evaluate(
            """() => {
                const add = window.addWorkToFolder;
                window.addWorkToFolder = (...args) => new Promise((resolve, reject) => {
                    window.__releaseAdd = () => add(...args).then(resolve, reject);
                });
            }"""
        )
        # The server keeps Work B unfiled while its filing waits in the durable queue.
        page.route("**/api/sync/operations", hold_sync)
        try:
            search.fill("E2E")
            results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
            page.wait_for_function("() => typeof window.__releaseAdd === 'function'")
            search.fill("Related")
            row = results.locator(".folder-choice", has_text=WORK_B_TITLE)
            row.get_by_role("button").wait_for()
            page.evaluate("() => window.__releaseAdd()")
            row.get_by_text("In this folder").wait_for()
            page.wait_for_function(
                "id => (prksGetFocusedTabContext().getEntity('folder')?.works || []).some(w => w.id === id)",
                arg=server.ids["work_b"],
            )
            self.assertEqual(search.input_value(), "Related")
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_folder_library_rereads_rows_when_sync_acknowledges_during_the_browse_read(self):
        server, page, _collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        held_sync = []
        held_browse = []

        def hold_sync(route):
            held_sync.append(route)

        def hold_browse(route):
            held_browse.append(route)

        page.evaluate(
            """() => {
                const add = window.addWorkToFolder;
                window.addWorkToFolder = (...args) => new Promise((resolve, reject) => {
                    window.__releaseAdd = () => add(...args).then(resolve, reject);
                });
            }"""
        )
        page.route("**/api/sync/operations", hold_sync)
        page.route("**/api/works?projection=browse*", hold_browse)
        try:
            search.fill("E2E")
            results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
            page.wait_for_function("() => typeof window.__releaseAdd === 'function'")
            search.fill("Related")
            row = results.locator(".folder-choice", has_text=WORK_B_TITLE)
            row.get_by_role("button").wait_for()
            picker = search.element_handle()
            with page.expect_request("**/api/works?projection=browse*"):
                page.evaluate("() => window.__releaseAdd()")
            # Sync acknowledges and retires the filing while the refresh's browse read waits.
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held_sync:
                route.continue_()
            held_sync.clear()
            wait_for_async(
                page,
                "async () => (await prksReadDurableOperations())?.length === 0",
                message="sync never retired the filing",
            )
            page.unroute("**/api/works?projection=browse*", hold_browse)
            for route in held_browse:
                route.continue_()
            held_browse.clear()
            row.get_by_text("In this folder").wait_for()
            self.assertTrue(picker.evaluate("el => el.isConnected"))
            self.assertEqual(row.get_by_role("button").count(), 0)
            page.wait_for_function(
                "id => (prksGetFocusedTabContext().getEntity('folder')?.works || []).some(w => w.id === id)",
                arg=server.ids["work_b"],
            )
            self.assertEqual(search.input_value(), "Related")
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            page.unroute("**/api/works?projection=browse*", hold_browse)
            for route in held_sync + held_browse:
                route.continue_()

    def test_folder_library_keeps_a_newer_refresh_when_an_older_browse_read_lands_last(self):
        server, page, _collector = self._open_library_picker(self._seed_work_a_in_marsh)
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        edit = page.locator("#prks-folder-library-edit-btn")
        held = []

        def hold_sync(route):
            held.append(route)

        both = sorted([server.ids["work_a"], server.ids["work_b"]])
        has_both = (
            "ids => { const got = (prksGetFocusedTabContext().getEntity('folder')?.works || []).map(w => w.id).sort();"
            " return got.length === ids.length && got.every((id, i) => id === ids[i]); }"
        )
        # The first filing's refresh waits on its browse read; later reads pass.
        page.evaluate(
            """() => {
                const browse = window.prksOfflineWorksBrowseFetch;
                window.prksOfflineWorksBrowseFetch = (...args) => new Promise((resolve, reject) => {
                    window.prksOfflineWorksBrowseFetch = browse;
                    window.__releaseOlderBrowse = () => browse(...args).then(resolve, reject);
                });
            }"""
        )
        page.route("**/api/sync/operations", hold_sync)
        try:
            search.fill("E2E")
            results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
            page.wait_for_function("() => typeof window.__releaseOlderBrowse === 'function'")
            # Done, then Manage files again: the second filing comes from a new picker.
            edit.click()
            search.wait_for(state="detached")
            edit.click()
            search.fill("Research")
            results.get_by_role("button", name=re.compile("Move here.*" + re.escape(WORK_A_TITLE))).click()
            page.wait_for_function(has_both, arg=both)
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()
            held.clear()
            wait_for_async(
                page,
                "async () => (await prksReadDurableOperations())?.length === 0",
                message="sync never retired the filings",
            )
            page.evaluate(
                "async () => { await window.__releaseOlderBrowse(); await new Promise(resolve => setTimeout(resolve)); }"
            )
            self.assertTrue(page.evaluate(has_both, both))
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_folder_library_keeps_refresh_when_the_browse_catalogue_lacks_the_incoming_work(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["source"])
        page.locator("#prks-folder-library-edit-btn").click()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        held = []

        def hold_sync(route):
            held.append(route)

        def browse_without_work_b(route):
            rows = [row for row in route.fetch().json() if row.get("id") != server.ids["work_b"]]
            route.fulfill(status=200, content_type="application/json", body=json.dumps(rows))

        page.route("**/api/sync/operations", hold_sync)
        page.route("**/api/works?projection=browse*", browse_without_work_b)
        try:
            search.fill("E2E")
            results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
            page.locator("#prks-folder-library-outcome", has_text="Added. Could not refresh the folder.").wait_for()
            page.locator("#prks-folder-library-refresh").wait_for()
        finally:
            page.unroute("**/api/works?projection=browse*", browse_without_work_b)
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_folder_library_refresh_keeps_a_filing_that_sync_commits_during_the_detail_read(self):
        server, page, collector = self._start_app(seed_fn=self._seed_filing)
        source = server.ids["source"]
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", source)
        page.locator("#prks-folder-library-edit-btn").click()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        outcome = page.locator("#prks-folder-library-outcome")
        held = []
        refused = []

        def hold_sync(route):
            held.append(route)

        def refuse_browse(route):
            refused.append(route.request.url)
            route.fulfill(status=503, content_type="application/json", body='{"detail":"busy"}')

        page.route("**/api/sync/operations", hold_sync)
        page.route("**/api/works?projection=browse*", refuse_browse)
        try:
            search.fill("E2E")
            results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
            outcome.filter(has_text="Added. Could not refresh the folder.").wait_for()
            page.unroute("**/api/works?projection=browse*", refuse_browse)
            self._drop_injected_503s(collector, "/api/works", "/api/works?projection=browse", len(refused))
            # An unread queue is not an empty one: the retry stays.
            page.evaluate(
                """() => {
                    const store = prksSync.store;
                    const list = store.listOperations.bind(store);
                    window.__failOperations = true;
                    store.listOperations = () => window.__failOperations
                        ? Promise.reject(new Error('Operations read aborted'))
                        : list();
                }"""
            )
            refresh = page.locator("#prks-folder-library-refresh")
            refresh.click()
            page.wait_for_function("() => !!document.querySelector('#prks-folder-library-refresh:enabled')")
            self.assertEqual(outcome.text_content(), "Added. Could not refresh the folder.")
            page.evaluate("() => { window.__failOperations = false; }")
            # The server answers with the old contents; sync commits and retires the filing before that answer lands.
            page.evaluate(
                """() => {
                    const read = window.fetchFolderDetails;
                    window.fetchFolderDetails = (...args) => {
                        window.fetchFolderDetails = read;
                        const answer = read(...args).then(folder => { window.__oldDetail = folder; return folder; });
                        return new Promise(resolve => { window.__deliverDetail = () => answer.then(resolve); });
                    };
                }"""
            )
            refresh.click()
            page.wait_for_function("() => window.__oldDetail !== undefined")
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()
            held.clear()
            wait_for_async(
                page,
                "async () => (await prksReadDurableOperations())?.length === 0",
                message="sync never retired the filing",
            )
            self.assertNotIn(
                server.ids["work_b"], page.evaluate("() => (window.__oldDetail?.works || []).map(work => work.id)")
            )
            page.evaluate("() => window.__deliverDetail()")
            page.wait_for_function(
                "id => (prksGetFocusedTabContext().getEntity('folder')?.works || []).some(w => w.id === id)",
                arg=server.ids["work_b"],
            )
            self.assertEqual(page.locator("#prks-folder-library-refresh").count(), 0)
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_folder_library_drops_a_filing_that_sync_refuses_during_the_detail_read(self):
        server, page, collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["source"])
        page.locator("#prks-folder-library-edit-btn").click()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        work_b = server.ids["work_b"]
        held = []
        refusing = []
        # Another device filed the Work elsewhere first.
        refusal = {
            "code": "REVISION_CONFLICT",
            "work_id": work_b,
            "current_revision": 99,
            "current_value": server.ids["destination"],
        }

        def refuse(route):
            route.fulfill(status=409, content_type="application/json", body=json.dumps(refusal))

        def hold_sync(route):
            if refusing:
                refuse(route)
            else:
                held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            # The first Folder detail read after the filing answers with the old contents, held in the page.
            page.evaluate(
                """() => {
                    const reload = window.prksReloadEntityTagsUI;
                    window.__reloads = [];
                    window.prksReloadEntityTagsUI = (...args) => {
                        const done = reload(...args);
                        window.__reloads.push(done.then(() => 'ok', () => 'failed'));
                        return done;
                    };
                    const read = window.fetchFolderDetails;
                    window.fetchFolderDetails = (...args) => {
                        window.fetchFolderDetails = read;
                        const answer = read(...args).then(folder => { window.__oldDetail = folder; return folder; });
                        return new Promise(resolve => { window.__deliverDetail = () => answer.then(resolve); });
                    };
                }"""
            )
            search.fill("E2E")
            results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
            page.wait_for_function("() => window.__oldDetail !== undefined")
            refusing.append(True)
            for route in held:
                refuse(route)
            held.clear()
            wait_for_async(
                page,
                """async id => (await prksDurableOperationsOrNone() || [])
                    .some(op => op.operation === 'SET_WORK_FOLDER' && op.entity_id === id && op.status === 'conflict')""",
                arg=work_b,
                message="sync never recorded the refused filing",
            )
            conflict = next(e for e in collector.console_errors if "409 (Conflict)" in e and "/api/sync/operations" in e)
            collector.console_errors.remove(conflict)
            reloads = page.evaluate("async () => { window.__deliverDetail(); return await Promise.all(window.__reloads); }")
            self.assertEqual(set(reloads), {"ok"})
            self.assertFalse(
                page.evaluate(
                    "id => (prksGetFocusedTabContext().getEntity('folder')?.works || []).some(w => w.id === id)", work_b
                )
            )
            # The outcome follows one more queue read after the reload.
            page.locator(
                "#prks-folder-library-outcome",
                has_text=re.compile(r"^Not added: the server refused this change\. Resolve it in Diagnostics\.$"),
            ).wait_for()
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    _HOLD_OLD_DETAIL = """() => {
        const reload = window.prksReloadEntityTagsUI;
        window.__reloads = [];
        window.prksReloadEntityTagsUI = (...args) => {
            const done = reload(...args);
            window.__reloads.push(done.then(() => 'ok', () => 'failed'));
            return done;
        };
        const read = window.fetchFolderDetails;
        window.fetchFolderDetails = (...args) => {
            window.fetchFolderDetails = read;
            const answer = read(...args).then(folder => { window.__oldDetail = folder; return folder; });
            return new Promise(resolve => { window.__deliverDetail = () => answer.then(resolve); });
        };
    }"""

    # Deliver the held detail, then wait for the outcome: the queue reads that follow the reloads, and the
    # microtasks that write their result, finish before the next task.
    _DELIVER_AND_SETTLE = """async () => {
        const read = window.prksReadDurableOperations;
        const reads = [];
        window.prksReadDurableOperations = (...args) => {
            const answer = read(...args);
            reads.push(answer.catch(() => null));
            return answer;
        };
        try {
            window.__deliverDetail();
            const reloads = await Promise.all(window.__reloads);
            await Promise.all(reads);
            await new Promise(resolve => setTimeout(resolve, 0));
            return reloads;
        } finally {
            window.prksReadDurableOperations = read;
        }
    }"""

    def _shown_in_folder(self, page, work_id):
        return page.evaluate(
            "id => (prksGetFocusedTabContext().getEntity('folder')?.works || []).some(w => w.id === id)", work_id
        )

    def test_folder_library_shows_a_filing_acknowledged_while_its_row_awaits_retirement(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["source"])
        page.locator("#prks-folder-library-edit-btn").click()
        work_b = server.ids["work_b"]
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        page.evaluate(self._HOLD_OLD_DETAIL)
        # Sync acknowledges the filing; the acknowledged row stays in the queue until released.
        page.evaluate(
            """() => {
                const store = prksSync.store;
                const retire = store.deleteAcknowledgedOperation.bind(store);
                window.__retirements = [];
                store.deleteAcknowledgedOperation = id =>
                    new Promise(resolve => window.__retirements.push(() => resolve(retire(id))));
            }"""
        )
        try:
            page.locator("#prks-folder-library-add-search").fill("E2E")
            page.locator("#prks-folder-library-results").get_by_role(
                "button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))
            ).click()
            page.wait_for_function("() => window.__oldDetail !== undefined")
            self.assertFalse(
                page.evaluate("id => (window.__oldDetail.works || []).some(w => w.id === id)", work_b),
                "the held detail must predate the filing",
            )
            # The commit follows the detail read.
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()
            held.clear()
            wait_for_async(
                page,
                """async id => (await prksReadDurableOperations() || [])
                    .some(op => op.operation === 'SET_WORK_FOLDER' && op.entity_id === id && op.status === 'acknowledged')""",
                arg=work_b,
                message="sync never acknowledged the filing",
            )
            reloads = page.evaluate("async () => { window.__deliverDetail(); return await Promise.all(window.__reloads); }")
            self.assertEqual(set(reloads), {"ok"})
            self.assertTrue(self._shown_in_folder(page, work_b))
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()
            page.evaluate("() => { for (const release of window.__retirements.splice(0)) release(); }")

    def test_folder_library_drops_a_filing_cancelled_during_the_detail_read(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["source"])
        page.locator("#prks-folder-library-edit-btn").click()
        work_b = server.ids["work_b"]
        page.evaluate(self._HOLD_OLD_DETAIL)
        # Sync cannot claim the filing, so another editor may still cancel it locally.
        page.evaluate(
            """() => {
                const store = prksSync.store;
                const claim = store.claimOperation.bind(store);
                window.__claims = [];
                store.claimOperation = (...args) =>
                    new Promise(resolve => window.__claims.push(() => resolve(claim(...args))));
            }"""
        )
        try:
            page.locator("#prks-folder-library-add-search").fill("E2E")
            page.locator("#prks-folder-library-results").get_by_role(
                "button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))
            ).click()
            page.wait_for_function("() => window.__oldDetail !== undefined")
            page.evaluate("id => patchWorkFolder(id, null)", work_b)
            wait_for_async(
                page,
                """async id => {
                    const ops = await prksReadDurableOperations();
                    return Array.isArray(ops) && !ops.some(op => op.operation === 'SET_WORK_FOLDER' && op.entity_id === id);
                }""",
                arg=work_b,
                message="the filing was never cancelled",
            )
            reloads = page.evaluate(self._DELIVER_AND_SETTLE)
            self.assertEqual(set(reloads), {"ok"})
            self.assertFalse(self._shown_in_folder(page, work_b))
            # A cancelled filing is neither added nor refused.
            self.assertEqual(page.locator("#prks-folder-library-outcome").text_content(), "")
        finally:
            page.evaluate("() => { for (const release of window.__claims.splice(0)) release(); }")

    def test_folder_library_reads_a_folder_whose_create_is_acknowledged_during_the_refresh(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            folder_id = page.evaluate("() => createFolder('Unsent shelf', '')")
            page.evaluate("id => { void prksNavigate('#/folders/' + id) }", folder_id)
            page.wait_for_function(
                "id => prksGetFocusedTabContext().getEntity('folder')?.id === id", arg=folder_id
            )
            page.locator("#prks-folder-library-edit-btn").click()
            # The refresh chooses the pending base, then waits while sync acknowledges the create.
            page.evaluate(
                """() => {
                    const reload = window.prksReloadEntityTagsUI;
                    window.__reloads = [];
                    window.prksReloadEntityTagsUI = (...args) => {
                        const done = reload(...args);
                        window.__reloads.push(done.then(() => 'ok', () => 'failed'));
                        return done;
                    };
                    const base = window.prksPendingCreatedFolder;
                    window.prksPendingCreatedFolder = (...args) => {
                        window.prksPendingCreatedFolder = base;
                        return new Promise(resolve => {
                            window.__continueBase = () => resolve(base(...args));
                        });
                    };
                }"""
            )
            page.locator("#prks-folder-library-add-search").fill("E2E")
            page.locator("#prks-folder-library-results").get_by_role(
                "button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))
            ).click()
            page.wait_for_function("() => typeof window.__continueBase === 'function'")
            self.assertEqual(len(held), 1)
            held.pop().continue_()
            wait_for_async(
                page,
                """async id => {
                    const ops = await prksReadDurableOperations();
                    return Array.isArray(ops) &&
                        ops.some(op => op.operation === 'CREATE_FOLDER' && op.entity_id === id && op.status === 'acknowledged');
                }""",
                arg=folder_id,
                message="sync never acknowledged the Folder",
            )
            reloads = page.evaluate("async () => { window.__continueBase(); return await Promise.all(window.__reloads); }")
            self.assertEqual(set(reloads), {"ok"})
            page.locator("#prks-folder-library-outcome", has_text=re.compile("^Added\\.$")).wait_for()
            folder = page.evaluate("() => prksGetFocusedTabContext().getEntity('folder')")
            self.assertEqual(folder["id"], folder_id)
            self.assertIn(server.ids["work_b"], [w["id"] for w in folder.get("works") or []])
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    _HOLD_PENDING_BASE = """() => {
        const reload = window.prksReloadEntityTagsUI;
        window.__reloads = [];
        window.prksReloadEntityTagsUI = (...args) => {
            const done = reload(...args);
            window.__reloads.push(done.then(() => 'ok', () => 'failed'));
            return done;
        };
        const base = window.prksPendingCreatedFolder;
        window.prksPendingCreatedFolder = (...args) => {
            window.prksPendingCreatedFolder = base;
            return new Promise(resolve => {
                window.__continueBase = () => resolve(base(...args));
            });
        };
    }"""

    def _refuse_unsent_tidal(self, page, collector, hold_sync, held, folder_id):
        """Send the held writes; the server refuses the duplicate "Tidal" create."""
        page.unroute("**/api/sync/operations", hold_sync)
        for route in held:
            route.continue_()
        held.clear()
        wait_for_async(
            page,
            """async id => (await prksDurableOperationsOrNone() || [])
                .some(op => op.operation === 'CREATE_FOLDER' && op.entity_id === id && op.status === 'conflict')""",
            arg=folder_id,
            message="sync never refused the duplicate create",
        )
        # The one refused create; any other sync conflict stays for teardown.
        conflict = next(e for e in collector.console_errors if "409 (Conflict)" in e and "/api/sync/operations" in e)
        collector.console_errors.remove(conflict)

    @staticmethod
    def _drop_missing_folder_reads(collector, folder_id):
        """Remove the 404 answers for the refused Folder's own detail read."""
        missing = "/api/folders/%s)" % folder_id
        collector.console_errors[:] = [
            e for e in collector.console_errors if not ("status of 404" in e and e.endswith(missing))
        ]

    def test_folder_library_resolves_a_folder_whose_create_is_refused_during_the_refresh(self):
        server, page, collector = self._start_app(seed_fn=self._seed_filing_with_tidal)
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            # The server already holds a root "Tidal": this create is refused TITLE_TAKEN.
            folder_id = page.evaluate("() => createFolder('Tidal', '')")
            page.evaluate("id => { void prksNavigate('#/folders/' + id) }", folder_id)
            page.wait_for_function("id => prksGetFocusedTabContext().getEntity('folder')?.id === id", arg=folder_id)
            page.locator("#prks-folder-library-edit-btn").click()
            # The refresh chooses the pending base, then waits while sync refuses the create.
            page.evaluate(self._HOLD_PENDING_BASE)
            page.locator("#prks-folder-library-add-search").fill("E2E")
            page.locator("#prks-folder-library-results").get_by_role(
                "button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))
            ).click()
            page.wait_for_function("() => typeof window.__continueBase === 'function'")
            # A newer search keeps a live Folder's picker, but not a gone one's.
            page.locator("#prks-folder-library-add-search").fill("E2E B")
            self._refuse_unsent_tidal(page, collector, hold_sync, held, folder_id)
            reloads = page.evaluate("async () => { window.__continueBase(); return await Promise.all(window.__reloads); }")
            self.assertEqual(set(reloads), {"ok"})
            page.get_by_text("Folder not found.").first.wait_for()
            self._drop_missing_folder_reads(collector, folder_id)
            self.assertIsNone(page.evaluate("() => prksGetFocusedTabContext().getEntity('folder')"))
            self.assertEqual(page.locator("#prks-folder-library-add-search").count(), 0)
            self.assertIn("#/folders/" + folder_id, page.evaluate("() => location.hash"))
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_folder_route_resolves_a_folder_whose_create_is_refused_during_its_read(self):
        server, page, collector = self._start_app(seed_fn=self._seed_filing_with_tidal)
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            folder_id = page.evaluate("() => createFolder('Tidal', '')")
            page.evaluate(self._HOLD_PENDING_BASE)
            page.evaluate("id => { void prksNavigate('#/folders/' + id) }", folder_id)
            page.wait_for_function("() => typeof window.__continueBase === 'function'")
            self._refuse_unsent_tidal(page, collector, hold_sync, held, folder_id)
            page.evaluate("() => window.__continueBase()")
            page.get_by_text("Folder not found.").first.wait_for()
            self.assertIsNone(page.evaluate("() => prksGetFocusedTabContext().getEntity('folder')"))
            self._drop_missing_folder_reads(collector, folder_id)
            self.assertEqual(page.locator("#prks-folder-library-edit-btn").count(), 0)
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_folder_library_keeps_a_late_outcome_out_of_the_next_folder(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        source, destination = server.ids["source"], server.ids["destination"]
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", source)
        page.locator("#prks-folder-library-edit-btn").click()
        # The outcome's queue read waits after the refresh rebuilt this Folder's picker.
        page.evaluate(
            """() => {
                const reload = window.prksReloadEntityTagsUI;
                window.prksReloadEntityTagsUI = (...args) => reload(...args).then(value => {
                    window.prksReloadEntityTagsUI = reload;
                    const read = window.prksReadDurableOperations;
                    window.prksReadDurableOperations = (...rest) => {
                        window.prksReadDurableOperations = read;
                        return new Promise(resolve => {
                            window.__releaseOutcome = () => {
                                const answer = read(...rest);
                                resolve(answer);
                                return answer;
                            };
                        });
                    };
                    return value;
                });
            }"""
        )
        page.locator("#prks-folder-library-add-search").fill("E2E")
        page.locator("#prks-folder-library-results").get_by_role(
            "button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))
        ).click()
        page.wait_for_function("() => typeof window.__releaseOutcome === 'function'")
        # The same tab moves to another Folder with Manage files open.
        page.evaluate(
            """id => {
                window.__prksFolderDetailEditing = { ...(window.__prksFolderDetailEditing || {}), [id]: true };
                void prksNavigate('#/folders/' + id);
            }""",
            destination,
        )
        page.wait_for_function(
            "id => prksGetFocusedTabContext().getEntity('folder')?.id === id"
            " && !!document.getElementById('prks-folder-library-add-search')",
            arg=destination,
        )
        next_search = page.locator("#prks-folder-library-add-search").element_handle()
        # The held read itself, then one task: the picker's continuation runs in between.
        page.evaluate(
            """async () => {
                await window.__releaseOutcome().catch(() => null);
                await new Promise(resolve => setTimeout(resolve, 0));
            }"""
        )
        self.assertTrue(next_search.evaluate("el => el.isConnected"))
        self.assertEqual(page.locator("#prks-folder-library-outcome").text_content(), "")
        self.assertFalse(next_search.evaluate("el => document.activeElement === el"))

    def test_folder_library_keeps_a_newer_refusal_from_the_rebuilt_picker_over_a_late_outcome(self):
        _server, page, _collector = self._start_app(seed_fn=self._seed_work_a_in_marsh)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", _server.ids["source"])
        page.locator("#prks-folder-library-edit-btn").click()
        # The outcome's queue read waits after the refresh rebuilt the picker.
        page.evaluate(
            """() => {
                const reload = window.prksReloadEntityTagsUI;
                window.prksReloadEntityTagsUI = (...args) => reload(...args).then(value => {
                    window.prksReloadEntityTagsUI = reload;
                    const read = window.prksReadDurableOperations;
                    window.prksReadDurableOperations = (...rest) => {
                        window.prksReadDurableOperations = read;
                        return new Promise(resolve => {
                            window.__releaseOutcome = () => {
                                const answer = read(...rest);
                                resolve(answer);
                                return answer;
                            };
                        });
                    };
                    return value;
                });
            }"""
        )
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        old_search = search.element_handle()
        search.fill("E2E")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        page.wait_for_function("el => !el.isConnected", arg=old_search)
        page.wait_for_function("() => typeof window.__releaseOutcome === 'function'")
        # The rebuilt picker starts another filing, which fails.
        page.evaluate("() => { window.patchWorkFolder = () => Promise.reject(new Error('Move refused')); }")
        search.fill("Research")
        results.get_by_role("button", name=re.compile("Move here.*" + re.escape(WORK_A_TITLE))).click()
        outcome = page.locator("#prks-folder-library-outcome")
        outcome.filter(has_text="Move refused").wait_for()
        # The held read itself, then one task: the first filing's continuation runs in between.
        page.evaluate(
            """async () => {
                await window.__releaseOutcome().catch(() => null);
                await new Promise(resolve => setTimeout(resolve, 0));
            }"""
        )
        self.assertEqual(outcome.text_content(), "Move refused")

    def test_folder_library_rereads_a_replacement_search_that_a_filing_commits_during(self):
        server, page, collector = self._open_library_picker()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            search.fill("E2E")
            add = results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE)))
            add.wait_for()
            # The search that follows the failed refresh answers before the filing commits, and is held.
            page.evaluate(
                """() => {
                    const fetch = window.fetchSearch;
                    window.fetchSearch = (...args) => {
                        window.fetchSearch = fetch;
                        const answer = fetch(...args).then(rows => { window.__oldRows = rows; return rows; });
                        return new Promise(resolve => { window.__deliverSearch = () => answer.then(resolve); });
                    };
                    window.__holdNextRefresh();
                }"""
            )
            add.click()
            self._fail_held_refresh(page)
            page.locator("#prks-folder-library-outcome", has_text="Added. Could not refresh the folder.").wait_for()
            page.wait_for_function("() => window.__oldRows !== undefined")
            self.assertFalse(
                page.evaluate(
                    "([id, folder]) => window.__oldRows.some(w => w.id === id && w.folder_id === folder)",
                    [server.ids["work_b"], server.ids["source"]],
                ),
                "the held search must predate the commit",
            )
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()
            held.clear()
            wait_for_async(
                page,
                """async id => {
                    const ops = await prksReadDurableOperations();
                    return Array.isArray(ops) && !ops.some(op => op.operation === 'SET_WORK_FOLDER' && op.entity_id === id);
                }""",
                arg=server.ids["work_b"],
                message="sync never retired the filing",
            )
            page.evaluate("() => window.__deliverSearch()")
            filed = results.locator(".folder-choice", has_text=WORK_B_TITLE)
            filed.get_by_text("In this folder").wait_for()
            self.assertEqual(filed.get_by_role("button").count(), 0)
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_folder_library_files_into_a_folder_that_has_not_reached_the_server(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_filing)
        held = []

        def hold_sync(route):
            held.append(route)

        page.route("**/api/sync/operations", hold_sync)
        try:
            folder_id = page.evaluate("() => createFolder('Unsent shelf', '')")
            page.evaluate("id => { void prksNavigate('#/folders/' + id) }", folder_id)
            page.wait_for_function(
                "id => prksGetFocusedTabContext().getEntity('folder')?.id === id", arg=folder_id
            )
            page.locator("#prks-folder-library-edit-btn").click()
            search = page.locator("#prks-folder-library-add-search")
            results = page.locator("#prks-folder-library-results")
            search.fill("E2E")
            results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
            page.locator("#prks-folder-library-outcome", has_text=re.compile("^Added\\.$")).wait_for()
            page.wait_for_function(
                """([id, work]) => {
                    const folder = prksGetFocusedTabContext().getEntity('folder');
                    return folder?.id === id && (folder.works || []).some(w => w.id === work);
                }""",
                arg=[folder_id, server.ids["work_b"]],
            )
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()

    def test_folder_library_refresh_from_an_earlier_visit_does_not_publish(self):
        server, page, _collector = self._open_library_picker()
        source = server.ids["source"]
        page.evaluate(
            """() => {
                const reload = window.prksReloadEntityTagsUI;
                window.__reloads = [];
                window.prksReloadEntityTagsUI = (...args) => {
                    const done = reload(...args);
                    window.__reloads.push(done.then(() => 'ok', () => 'failed'));
                    return done;
                };
                const read = window.fetchFolderDetails;
                window.fetchFolderDetails = (...args) => {
                    window.fetchFolderDetails = read;
                    // Marked so a publication of this read shows.
                    const answer = read(...args).then(folder => ({ ...folder, title: 'From the earlier visit' }));
                    return new Promise(resolve => { window.__deliverDetail = () => answer.then(resolve); });
                };
            }"""
        )
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        search.fill("E2E")
        results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
        page.wait_for_function("() => typeof window.__deliverDetail === 'function'")
        generation = page.evaluate("() => prksGetFocusedTabContext().generation")
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["destination"])
        page.wait_for_function(
            "id => prksGetFocusedTabContext().getEntity('folder')?.id === id", arg=server.ids["destination"]
        )
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", source)
        page.wait_for_function(
            "([id, old]) => prksGetFocusedTabContext().getEntity('folder')?.id === id"
            " && prksGetFocusedTabContext().generation !== old",
            arg=[source, generation],
        )
        reloads = page.evaluate("async () => { window.__deliverDetail(); return await Promise.all(window.__reloads); }")
        self.assertEqual(set(reloads), {"ok"})
        self.assertEqual(page.evaluate("() => prksGetFocusedTabContext().getEntity('folder').title"), "Estuary")

    def test_folder_library_keeps_a_pending_filing_when_the_browse_read_fails(self):
        server, page, collector = self._start_app(seed_fn=self._seed_filing)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["source"])
        page.locator("#prks-folder-library-edit-btn").click()
        search = page.locator("#prks-folder-library-add-search")
        results = page.locator("#prks-folder-library-results")
        held = []
        refused = []

        def hold_sync(route):
            held.append(route)

        def refuse_browse(route):
            refused.append(route.request.url)
            route.fulfill(status=503, content_type="application/json", body='{"detail":"busy"}')

        dropped = []

        def drop_browse(route):
            dropped.append(route.request.url)
            route.abort("connectionfailed")

        # With the filing pending, the panel refresh needs the browse catalogue.
        page.route("**/api/sync/operations", hold_sync)
        page.route("**/api/works?projection=browse*", refuse_browse)
        try:
            search.fill("E2E")
            results.get_by_role("button", name=re.compile("Add.*" + re.escape(WORK_B_TITLE))).click()
            page.locator("#prks-folder-library-outcome", has_text="Added. Could not refresh the folder.").wait_for()
            # The search is read again and shows the pending filing.
            results.locator(".folder-choice", has_text=WORK_B_TITLE).get_by_text("In this folder").wait_for()
            page.unroute("**/api/works?projection=browse*", refuse_browse)
            self._drop_injected_503s(collector, "/api/works", "/api/works?projection=browse", len(refused))
            # A lost connection with no cached catalogue cannot show the incoming Work either.
            page.route("**/api/works?projection=browse*", drop_browse)
            refresh = page.locator("#prks-folder-library-refresh")
            refresh.click()
            page.wait_for_function("() => !!document.querySelector('#prks-folder-library-refresh:enabled')")
            self.assertTrue(dropped)
            self.assertEqual(
                page.locator("#prks-folder-library-outcome").text_content(), "Added. Could not refresh the folder."
            )
            page.unroute("**/api/works?projection=browse*", drop_browse)
            self._drop_injected_connection_failures(collector, "/api/works?projection=browse", len(dropped))
            old_search = search.element_handle()
            refresh.click()
            page.wait_for_function("el => !el.isConnected", arg=old_search)
            search.fill("E2E")
            row = results.locator(".folder-choice", has_text=WORK_B_TITLE)
            row.get_by_text("In this folder").wait_for()
            filings = page.evaluate(
                "async () => (await prksDurableOperationsOrNone() || [])"
                ".filter(op => op.operation === 'SET_WORK_FOLDER').length"
            )
            self.assertEqual(filings, 1)
        finally:
            page.unroute("**/api/sync/operations", hold_sync)
            for route in held:
                route.continue_()


class WorkDetailsPolishTests(_BrowserE2E):
    @staticmethod
    def _seed_similar_tags(root):
        from backend.domain.organization import folder_commands, tag_commands
        from tests.e2e import fixtures

        ids = seed_library(root)
        db = fixtures.open_library(fixtures.StorageConfig.for_testing(root))
        ctx = fixtures.current_context()
        for name in ("Annual marsh survey", "Marsh", "Marsh birds", "Straße", "Strasse survey"):
            tag_commands.create(db.database, ctx, name, "#4868a0")
        tag_id = tag_commands.create(db.database, ctx, "Wetlands", "#408060")["id"]
        tag_commands.add_alias(db.database, ctx, tag_id, "Marsh habitat")
        tag_commands.create(db.database, ctx, "Annual marsh habitat survey", "#4868a0")
        ids["folder"] = folder_commands.create(db.database, ctx, "Fieldwork", "", None)
        return ids

    def test_folder_tags_enter_prefers_exact_alias(self):
        server, page, _collector = self._start_app(seed_fn=self._seed_similar_tags)
        page.evaluate("id => { void prksNavigate('#/folders/' + id) }", server.ids["folder"])
        search = page.locator("#folder-tag-search")
        search.fill("marsh habitat")
        results = page.locator("#folder-tag-search-results .result-item")
        results.first.filter(has_text="Marsh habitat → Wetlands").wait_for()
        self.assertEqual(page.locator("#folder-tag-search-results .result-item--create").count(), 0)
        search.press("Enter")
        page.locator("#folder-panel-tags-list .work-tag-chip", has_text="Wetlands").wait_for()

        search.fill("marsh habitat")
        results.first.and_(page.locator('[aria-disabled="true"]')).wait_for()
        search.press("Enter")
        search.press("ArrowDown")
        page.locator("#folder-tag-search-results .result-item--active", has_text="Annual marsh habitat survey").wait_for()
        self.assertEqual(page.locator("#folder-panel-tags-list .work-tag-chip").count(), 1)

    def test_work_tags_enter_prefers_exact_name(self):
        _server, page, _collector = self._start_app(seed_fn=self._seed_similar_tags)
        _open_work_from_home(page, WORK_A_TITLE)
        page.locator("#panel-content").get_by_role("button", name="Manage tags", exact=True).click()
        search = page.locator("#work-tag-search")
        search.fill("STRASSE")
        first = page.locator("#work-tag-search-results .result-item").first
        first.filter(has_text=re.compile("^Straße$")).wait_for()
        self.assertEqual(page.locator("#work-tag-search-results .result-item--create").count(), 0)
        search.press("Escape")
        search.press("ArrowDown")
        first.and_(page.locator(".result-item--active")).wait_for()
        page.locator(".prks-panel-tag-picker .tag-add-shell__clear").click()
        self.assertTrue(search.evaluate("el => document.activeElement === el && !el.value"))

        search.fill("marsh")
        first.filter(has_text=re.compile("^Marsh$")).wait_for()
        self.assertIsNone(search.get_attribute("aria-activedescendant"))
        search.press("Enter")
        page.locator("#work-tags-list .work-tag-chip__link", has_text=re.compile("^Marsh$")).wait_for()

    def test_manage_tags_add_remove_existing_tag_stays_active_until_done(self):
        _server, page, _collector = self._start_app(seed_fn=seed_ux_tour_library)
        _open_work_from_home(page, WORK_A_TITLE)

        gamma = TAG_NAMES[2]
        page.locator("#panel-content button", has_text="Manage tags").click()
        page.locator("#work-tag-search").wait_for()
        self.assertEqual(
            page.locator("#work-tags-list .work-tag-chip", has_text=gamma).count(),
            0,
        )

        page.locator("#work-tag-search").fill(gamma)
        gamma_result = page.locator(
            "#work-tag-search-results .result-item",
            has_text=re.compile("^" + re.escape(gamma) + "$"),
        )
        gamma_result.wait_for(state="visible")
        gamma_result.click()

        gamma_chip = page.locator("#work-tags-list .work-tag-chip").filter(has_text=gamma)
        gamma_chip.wait_for()
        page.locator("#work-tag-search").wait_for()
        done = page.locator("#panel-content").get_by_role("button", name="Done", exact=True)
        done.wait_for()

        gamma_chip.locator(".work-tag-remove").click()
        gamma_chip.wait_for(state="detached")
        page.locator("#work-tag-search").wait_for()
        done = page.locator("#panel-content").get_by_role("button", name="Done", exact=True)
        done.wait_for()
        done.click()

        self.assertEqual(page.locator("#work-tag-search").count(), 0)
        page.locator("#panel-content button", has_text="Manage tags").wait_for()

    def test_section_shortcuts_focus_the_control_they_open_and_done_returns(self):
        _server, page, _collector = self._start_app()
        _open_work_from_home(page, WORK_A_TITLE)
        panel = page.locator("#panel-content")
        panel.locator(".card-title", has_text=WORK_A_TITLE).wait_for()
        focused = "sel => { const el = document.activeElement; return !!el && el.matches(sel); }"

        status = panel.locator(".work-status-shortcut")
        self.assertTrue(status.get_attribute("title"))
        self.assertIn("Edit status", status.inner_text())
        status.click()
        page.wait_for_function(
            focused, arg='[data-prks-role="work-status-editor"] [aria-checked="true"]')
        panel.locator(".work-meta-editor__sticky-actions").get_by_role("button", name="Close", exact=True).click()

        people = panel.get_by_role("button", name="Manage relationships", exact=True)
        people.click()
        page.wait_for_function(focused, arg="#panel-content .work-link-person-btn:enabled")
        panel.get_by_role("button", name="Done", exact=True).click()
        page.wait_for_function(focused, arg='#panel-content [data-work-focus="people"]')

        tags = panel.get_by_role("button", name="Manage tags", exact=True)
        tags.click()
        page.wait_for_function(focused, arg="#work-tag-search:enabled")
        panel.get_by_role("button", name="Done", exact=True).click()
        page.wait_for_function(focused, arg='#panel-content [data-work-focus="tags"]')

    def test_metadata_draft_isolated_to_its_work_context(self):
        server, page, _collector = self._start_app()
        _open_work_from_home(page, WORK_A_TITLE)
        page.locator("#panel-content button", has_text="Edit metadata").click()
        page.locator("#meta-title").fill("Only Work A Draft")
        page.evaluate("id => { void window.prksNavigate('#/works/' + id); }", server.ids["work_b"])
        page.locator("#prks-modal-confirm:not(.hidden)", has_text="Discard metadata changes?").wait_for()
        page.locator("#prks-modal-confirm-ok").click()
        page.wait_for_function("id => location.hash.indexOf('#/works/' + id) === 0", arg=server.ids["work_b"])
        page.locator("#panel-content .card-title", has_text=WORK_B_TITLE).wait_for()
        self.assertEqual(page.locator("#meta-title").count(), 0)
        self.assertNotIn("Only Work A Draft", page.locator("#panel-content").inner_text())

    def test_details_modes_and_metadata_draft_survive_a_panel_repaint(self):
        _server, page, _collector = self._start_app()
        _open_work_from_home(page, WORK_A_TITLE)
        page.locator("#panel-content .card-title", has_text=WORK_A_TITLE).wait_for()
        self.assertFalse(page.locator("#right-panel .tabs").is_visible())
        self.assertEqual(page.locator(".right-panel-work-actions").count(), 0)
        self.assertGreaterEqual(page.locator("#panel-content", has_text="Status").count(), 1)
        self.assertGreaterEqual(page.locator("#panel-content", has_text="Document type").count(), 1)
        self.assertEqual(page.locator(".work-linked-persons__unlink").count(), 0)

        page.locator("#panel-content button", has_text="Manage relationships").click()
        page.locator("#panel-content .work-link-person-btn", has_text="Link person").wait_for()
        page.locator("#panel-content .work-linked-persons__unlink").wait_for()
        page.locator("#panel-content button", has_text="Done").first.click()
        self.assertEqual(page.locator(".work-linked-persons__unlink").count(), 0)

        page.locator("#panel-content button", has_text="Manage tags").click()
        page.locator("#work-tag-search").wait_for()
        page.locator("#panel-content button", has_text="Done").last.click()
        self.assertEqual(page.locator("#work-tag-search").count(), 0)

        page.locator("#panel-content button", has_text="Edit metadata").click()
        page.locator("#meta-title").fill("Unsaved Work Title")
        page.locator('#panel-content .prks-segmented__btn[data-value="In Progress"]').click()
        page.locator("#meta-doc-type-trigger").click()
        page.locator('#panel-content .prks-doc-type-menu__option[data-value="book"]').click()
        page.evaluate("() => { document.getElementById('meta-title').dataset.e2eOld = '1';"
                      " prksRefreshFocusedRightPanel(); }")
        page.wait_for_function("() => { const el = document.getElementById('meta-title');"
                               " return !!el && !el.dataset.e2eOld; }")
        self.assertEqual(page.locator("#meta-title").input_value(), "Unsaved Work Title")
        self.assertEqual(page.locator("#meta-status").input_value(), "In Progress")
        self.assertEqual(page.locator("#meta-doc-type").input_value(), "book")
        page.locator('#panel-content .prks-segmented__btn[data-value="Completed"]').click()
        self.assertEqual(page.locator("#meta-status").input_value(), "Completed")
        page.locator("#meta-doc-type-trigger").click()
        page.locator('#panel-content .prks-doc-type-menu__option[data-value="phdthesis"]').click()
        self.assertEqual(page.locator("#meta-doc-type").input_value(), "phdthesis")
        # The editor's only leave control is "Close" -- the durable groups
        # each own their own Save, so there is no form-wide Cancel to press.
        page.locator("#panel-content button", has_text="Close").click()
        page.locator("#prks-modal-confirm").wait_for()
        page.locator("#prks-modal-confirm-cancel").click()
        self.assertEqual(page.locator("#meta-title").input_value(), "Unsaved Work Title")
        page.locator("#panel-content button", has_text="Close").click()
        page.locator("#prks-modal-confirm-ok").click()
        page.locator("#panel-content .card-title", has_text=WORK_A_TITLE).wait_for()

    def test_metadata_invalid_date_blocks_save_and_marks_field(self):
        """An uninterpretable date must mark the field, populate the error,
        focus it, and store nothing.

        The date moved into the synchronized Bibliographic details group in
        2G, so its Save is the one that has to refuse -- and it refuses BEFORE
        enqueueing, because a value the codec cannot read is not something to
        guess at. The scoping half of this test still matters: the error
        element lives in the shared `#panel-content`, not beneath `ctx.root`,
        so a save path that looked for it with `ctx.query()` would never find
        it."""
        server, page, _collector = self._start_app()
        work_a = server.ids["work_a"]
        patches = []

        def count_patch(route):
            req = route.request
            if req.method == "PATCH" and urlparse(req.url).path == "/api/works/" + work_a:
                patches.append(req.url)
            route.fallback()

        _open_work_from_home(page, WORK_A_TITLE)
        page.locator("#panel-content button", has_text="Edit metadata").click()
        page.locator("#meta-date").wait_for()
        page.wait_for_function(
            "() => { const b = document.getElementById('save-work-metadata-btn'); return b && !b.disabled; }"
        )
        page.fill("#meta-date", "31/02/2020")
        page.route("**/api/works/*", count_patch)
        try:
            page.locator("#save-work-metadata-btn").click()
            page.wait_for_function(
                "() => document.getElementById('meta-date').getAttribute('aria-invalid') === 'true'"
            )
            self.assertEqual(
                page.evaluate("() => document.getElementById('meta-date-error').textContent"),
                "Use dd/mm/yyyy.",
            )
            self.assertEqual(
                page.evaluate("() => document.activeElement && document.activeElement.id"),
                "meta-date",
            )
            page.wait_for_timeout(200)
            self.assertEqual(patches, [])
            # Other independent operations (notably MARK_WORK_OPENED)
            # can still be queued while this viewer finishes mounting. The
            # forbidden mutation is a Work metadata *field* operation, not
            # a global prohibition on every unrelated durable operation.
            # Count every metadata-field write for this Work, not just the
            # invalid date's field, so a partially applied form still fails.
            field_ops = page.evaluate(
                """work => prksSync.store.listOperations().then(rows =>
                    rows.filter(op => op.entity_type === 'work' &&
                        String(op.entity_id) === String(work) &&
                        op.operation === 'SET_WORK_METADATA_FIELD')
                )""",
                work_a,
            )
            self.assertEqual(
                field_ops, [],
                "invalid date cannot enqueue any Work metadata field",
            )
        finally:
            try:
                page.unroute("**/api/works/*", count_patch)
            except Exception:
                pass

    def test_repeated_identity_saves_enqueue_exactly_one_operation(self):
        """The durable replacement for the old "busy button" guard.

        A Title save is local-first: the click writes an operation and returns,
        so there is no in-flight request for a button to be busy *during*. What
        must not happen is a second operation for a value already queued -- and
        the queue, not a disabled button, is what decides that. This holds the
        send so the first operation is still unacknowledged, clicks Save again,
        and requires that the second click add nothing: the same guard then
        survives a reload, which a button state never could."""
        server, page, collector = self._start_app()
        work_a = server.ids["work_a"]
        sends = []

        def hold_send(route):
            sends.append(route.request.url)
            route.abort("failed")

        _open_work_from_home(page, WORK_A_TITLE)
        page.locator("#panel-content button", has_text="Edit metadata").click()
        page.locator("#meta-title").wait_for()
        page.wait_for_function(
            "() => { const b = document.getElementById('save-work-metadata-btn');"
            "        return !!b && !b.disabled; }"
        )
        # Opening the Work queued its own operation. Let it land first, so the
        # held send below can only be the Title save's.
        _wait_queue_drained(page)
        page.route("**/api/sync/operations", hold_send)
        try:
            page.fill("#meta-title", "Busy Save Title")
            page.locator("#save-work-metadata-btn").click()
            wait_for_async(page,
                "() => prksSync.store.listOperations().then(r => r.length === 1)"
            )
            deadline = time.time() + 8
            while time.time() < deadline and not sends:
                page.wait_for_timeout(50)
            self.assertTrue(sends, "the queued operation was never sent")

            # The field the operation owns is not editable while it is in
            # flight: a second value typed over an unresolved one would be an
            # edit against a base this session cannot state. Paint is async
            # after claim/abort, so wait for the editor to settle busy.
            page.wait_for_function(
                "() => { const el = document.getElementById('meta-title');"
                "        return !!el && el.disabled; }",
                timeout=10000,
            )
            page.locator("#save-work-metadata-btn").click()
            page.wait_for_timeout(200)
            self.assertEqual(
                page.evaluate("() => prksSync.store.listOperations().then(r => r.length)"),
                1,
                "a second Save for an already-queued value enqueues nothing",
            )
            self.assertEqual(
                _server_work_title(server, work_a),
                WORK_A_TITLE,
                "and the server has still not been told anything",
            )
        finally:
            try:
                page.unroute("**/api/sync/operations", hold_send)
            except Exception:
                pass

        wait_for_async(page,
            "() => prksSync.store.listOperations().then(r => r.length === 0)", timeout=20000,
            message="the Title operation never retired once the send was released",
        )
        self.assertEqual(_server_work_title(server, work_a), "Busy Save Title")
        # The aborted sends were the point of the test -- the operation
        # survived them and retried, which is exactly what a durable queue is
        # for. They must not fail teardown's clean-browser check.
        collector.console_errors.clear()
        collector.failed_requests.clear()


class ResearchNotesLayoutTests(_BrowserE2E):
    def _open_notes(self):
        _server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1800, "height": 900})
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        # The 280 px notes column beside the PDF, as on a wide stacked desktop.
        page.wait_for_selector(".work-workspace--side .CodeMirror")
        page.wait_for_selector("[data-prks-role='work-notes-focus']")
        return page

    def test_find_in_notes_moves_the_caret_after_a_match_and_escape_returns_to_find(self):
        page = self._open_notes()
        page.evaluate(
            """() => {
              const cm = document.querySelector('.CodeMirror').CodeMirror;
              cm.setValue('# Shore\\nLow tide here\\n## Pools\\nHigh tide later');
              cm.setCursor({ line: 0, ch: 0 });
            }"""
        )
        opener = page.locator("[data-notes-find-open]")
        opener.click()
        page.wait_for_selector("[data-notes-find] input:focus")
        self.assertEqual(page.locator("[data-note-outline] button").count(), 2)
        field = page.locator("[data-notes-find] input")
        status = "[data-notes-find] [role='status']"
        field.fill("TIDE")
        page.wait_for_function("s => document.querySelector(s)?.textContent === '1 of 2'", arg=status)
        self.assertEqual(page.locator(".CodeMirror .notes-find-hit").inner_text(), "tide")
        field.press("Enter")
        page.wait_for_function("s => document.querySelector(s)?.textContent === '2 of 2'", arg=status)
        page.locator("[data-notes-find] [data-go-to-match]").click()
        page.wait_for_selector("[data-notes-find]", state="detached")
        page.wait_for_function("() => document.querySelector('.CodeMirror').CodeMirror.hasFocus()")
        self.assertEqual(
            page.evaluate(
                "() => { const cm = document.querySelector('.CodeMirror').CodeMirror; const at = cm.getCursor(); return [at.line, at.ch, cm.getSelection()]; }"
            ),
            [3, 9, ""],
        )
        opener.click()
        page.wait_for_selector("[data-notes-find] input:focus")
        field.press("Escape")
        page.wait_for_selector("[data-notes-find]", state="detached")
        page.wait_for_selector("[data-notes-find-open]:focus")
        opener.click()
        field.fill("tide")
        page.evaluate("() => document.querySelector('.CodeMirror').CodeMirror.replaceRange('!', { line: 1, ch: 0 })")
        page.wait_for_selector("[data-notes-find]", state="detached")

    def test_notes_only_keeps_the_visible_passage(self):
        page = self._open_notes()
        page.evaluate(
            """() => {
              const cm = document.querySelector('.CodeMirror').CodeMirror;
              const words = 'wrapped research note text '.repeat(14);
              cm.setValue(Array.from({ length: 120 }, (_, i) => 'Line ' + (i + 1) + ' ' + words).join('\\n'));
              cm.setCursor({ line: 79, ch: 0 });
              cm.scrollTo(null, cm.heightAtLine(77, 'local'));
            }"""
        )
        top = "() => { const cm = document.querySelector('.CodeMirror').CodeMirror; return cm.lineAtHeight(cm.getScrollInfo().top, 'local'); }"
        self.assertEqual(page.evaluate(top), 77)
        toggle = page.locator("[data-prks-role='work-notes-focus']")
        toggle.click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='true']")
        self.assertEqual(page.evaluate(top), 77)
        toggle.click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
        self.assertEqual(page.evaluate(top), 77)

    def test_notes_only_round_trip_keeps_the_end_of_a_note_that_fits(self):
        page = self._open_notes()
        start = page.evaluate(
            """() => {
              const cm = document.querySelector('.CodeMirror').CodeMirror;
              const words = 'wrapped research note text '.repeat(14);
              cm.setValue(Array.from({ length: 10 }, (_, i) => 'Paragraph ' + (i + 1) + ' ' + words).join('\\n'));
              cm.focus();
              cm.execCommand('goDocEnd');
              return cm.getScrollInfo().top;
            }"""
        )
        self.assertGreater(start, 0)
        toggle = page.locator("[data-prks-role='work-notes-focus']")
        toggle.click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='true']")
        self.assertEqual(page.evaluate("() => document.querySelector('.CodeMirror').CodeMirror.getScrollInfo().top"), 0)
        toggle.click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
        self.assertEqual(page.evaluate("() => document.querySelector('.CodeMirror').CodeMirror.getScrollInfo().top"), start)

    def test_restoring_the_split_keeps_an_edit_in_a_later_paragraph_in_view(self):
        page = self._open_notes()
        toggle = page.locator("[data-prks-role='work-notes-focus']")
        toggle.click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='true']")
        page.evaluate(
            """() => {
              const cm = document.querySelector('.CodeMirror').CodeMirror;
              const words = 'wrapped research note text '.repeat(14);
              cm.setValue(Array.from({ length: 10 }, (_, i) => 'Paragraph ' + (i + 1) + ' ' + words).join('\\n'));
              cm.scrollTo(null, 0);
              cm.focus();
              cm.setCursor({ line: 7, ch: 20 });
              cm.replaceSelection('new text ');
            }"""
        )
        caret_in_view = """() => {
          const cm = document.querySelector('.CodeMirror').CodeMirror;
          const { top, clientHeight } = cm.getScrollInfo();
          const caret = cm.cursorCoords(null, 'local');
          return caret.top >= top && caret.bottom <= top + clientHeight;
        }"""
        self.assertTrue(page.evaluate(caret_in_view))
        toggle.click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
        self.assertTrue(page.evaluate(caret_in_view))

    def test_a_round_trip_keeps_the_reading_position_above_an_idle_caret(self):
        page = self._open_notes()
        start = page.evaluate(
            """() => {
              const cm = document.querySelector('.CodeMirror').CodeMirror;
              const words = 'wrapped research note text '.repeat(14);
              cm.setValue(Array.from({ length: 10 }, (_, i) => 'Paragraph ' + (i + 1) + ' ' + words).join('\\n'));
              cm.setCursor({ line: 0, ch: 0 });
              cm.scrollTo(null, cm.heightAtLine(6, 'local'));
              return cm.getScrollInfo().top;
            }"""
        )
        self.assertGreater(start, 0)
        toggle = page.locator("[data-prks-role='work-notes-focus']")
        toggle.click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='true']")
        toggle.click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
        self.assertEqual(page.evaluate("() => document.querySelector('.CodeMirror').CodeMirror.getScrollInfo().top"), start)

    def test_a_round_trip_keeps_the_markdown_preview_passage(self):
        page = self._open_notes()
        page.evaluate(
            """() => {
              const cm = document.querySelector('.CodeMirror').CodeMirror;
              const words = 'wrapped research note text '.repeat(14);
              cm.setValue(Array.from({ length: 8 }, (_, i) => 'Paragraph ' + (i + 1) + ' ' + words).join('\\n\\n'));
            }"""
        )
        page.locator(".work-notes-editor-wrap .editor-toolbar .preview").click()
        preview = page.locator(".work-notes-editor-wrap .editor-preview-active")
        preview.wait_for()
        start = preview.evaluate("el => { el.scrollTop = el.scrollHeight; return el.scrollTop; }")
        self.assertGreater(start, 0)
        top_block = """el => {
          const top = el.getBoundingClientRect().top;
          return [...el.children].find(p => p.getBoundingClientRect().bottom > top + 1).textContent.split(' ').slice(0, 2).join(' ');
        }"""
        before = preview.evaluate(top_block)
        toggle = page.locator("[data-prks-role='work-notes-focus']")
        toggle.click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='true']")
        self.assertEqual(preview.evaluate("el => el.scrollTop"), 0, "the wide preview fits the note")
        toggle.click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
        self.assertEqual(preview.evaluate("el => el.scrollTop"), start)
        self.assertEqual(preview.evaluate(top_block), before)

    def test_leaving_notes_only_keeps_the_visible_list_item_in_preview(self):
        page = self._open_notes()
        page.evaluate(
            """() => {
              const cm = document.querySelector('.CodeMirror').CodeMirror;
              const long = 'wrapped research note text '.repeat(10);
              cm.setValue(Array.from({ length: 64 }, (_, i) => '- Item ' + (i + 1) + ' ' + (i < 12 ? long : 'short')).join('\\n'));
            }"""
        )
        self._notes_only(page)
        page.locator(".work-notes-editor-wrap .editor-toolbar .preview").click()
        preview = page.locator(".work-notes-editor-wrap .editor-preview-active")
        preview.wait_for()
        preview.evaluate(
            """el => {
              const item = el.querySelectorAll('li')[14];
              el.scrollTop += item.getBoundingClientRect().top - el.getBoundingClientRect().top;
            }"""
        )
        top_item = """el => {
          const top = el.getBoundingClientRect().top;
          return [...el.querySelectorAll('li')].find(li => li.getBoundingClientRect().bottom > top + 1).textContent.split(' ').slice(0, 2).join(' ');
        }"""
        self.assertEqual(preview.evaluate(top_item), "Item 15")
        page.locator("[data-prks-role='work-notes-focus']").click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
        self.assertEqual(preview.evaluate(top_item), "Item 15")

    def test_leaving_notes_only_keeps_the_opening_words_of_a_bullet_with_a_sublist(self):
        page = self._open_notes()
        page.evaluate(
            """() => {
              const cm = document.querySelector('.CodeMirror').CodeMirror;
              const short = Array.from({ length: 40 }, (_, i) => '- Sibling ' + (i + 1));
              cm.setValue(['- Opening ' + 'wrapped research note text '.repeat(17), '  - Child bullet', ...short].join('\\n'));
            }"""
        )
        self._notes_only(page)
        page.locator(".work-notes-editor-wrap .editor-toolbar .preview").click()
        preview = page.locator(".work-notes-editor-wrap .editor-preview-active")
        preview.wait_for()
        self.assertEqual(preview.evaluate("el => el.scrollTop"), 0)
        page.locator("[data-prks-role='work-notes-focus']").click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
        hidden = preview.evaluate(
            "el => el.getBoundingClientRect().top - el.querySelector('li').getBoundingClientRect().top"
        )
        self.assertLessEqual(hidden, 0, "the opening words of the first bullet stay in view")

    def test_leaving_notes_only_keeps_the_visible_line_of_a_paragraph_with_line_breaks(self):
        page = self._open_notes()
        page.evaluate(
            """() => {
              const cm = document.querySelector('.CodeMirror').CodeMirror;
              const long = 'wrapped research note text '.repeat(11);
              cm.setValue(Array.from({ length: 78 }, (_, i) => 'Line ' + (i + 1) + ' ' + (i < 12 ? long : 'short')).join('\\n'));
            }"""
        )
        self._notes_only(page)
        page.locator(".work-notes-editor-wrap .editor-toolbar .preview").click()
        preview = page.locator(".work-notes-editor-wrap .editor-preview-active")
        preview.wait_for()
        line_top = """(el) => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const at = node.data.indexOf('Line 18 ');
            if (at < 0) continue;
            const range = document.createRange();
            range.setStart(node, at);
            range.setEnd(node, at + 1);
            return range.getClientRects()[0].top - el.getBoundingClientRect().top - el.clientTop;
          }
          return null;
        }"""
        self.assertEqual(preview.evaluate("el => el.querySelectorAll('p').length"), 1, "one paragraph with line breaks")
        preview.evaluate("el => { el.scrollTop += (" + line_top + ")(el) - 6; }")
        before = preview.evaluate(line_top)
        page.locator("[data-prks-role='work-notes-focus']").click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
        self.assertAlmostEqual(preview.evaluate(line_top), before, delta=1)

    def test_leaving_notes_only_keeps_the_opening_of_a_long_table_cell(self):
        self._keep_table_note_line(24, line=0, lines=lambda count: count > 1)

    def test_leaving_notes_only_keeps_a_middle_line_of_a_long_table_cell(self):
        # Three lines centre the page number on the second, so both start at the top edge.
        # Each notes width wraps the cell differently; the line start must hold at every one.
        self._keep_table_note_line(15, line=1, lines=lambda count: count == 3, gap=0, widths=8)

    def test_leaving_notes_only_keeps_the_opening_of_a_table_row_that_fits_one_line(self):
        self._keep_table_note_line(5, line=0, lines=lambda count: count == 1)

    def _keep_table_note_line(self, repeat, line, lines, gap=4, widths=1):
        page = self._open_notes()
        page.evaluate(
            """(repeat) => {
              const cm = document.querySelector('.CodeMirror').CodeMirror;
              const rows = Array.from({ length: 120 }, (_, i) => '| ' + (i + 1) + ' | ' +
                (i === 33 ? 'Opening ' + 'of a longer research note '.repeat(repeat) : 'short') + ' |');
              cm.setValue(['| Page | Note |', '| --- | --- |', ...rows].join('\\n'));
            }""",
            repeat,
        )
        self._notes_only(page)
        page.locator(".work-notes-editor-wrap .editor-toolbar .preview").click()
        preview = page.locator(".work-notes-editor-wrap .editor-preview-active")
        preview.wait_for()
        self.assertEqual(preview.evaluate("el => el.querySelectorAll('td').length"), 240, "a two-column table")
        note = """(el) => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (node.data.startsWith('Opening ')) return node;
          }
          return null;
        }"""
        char_top = """((el, offset) => {
          const range = document.createRange();
          range.setStart(NOTE, offset);
          range.setEnd(NOTE, offset + 1);
          return range.getClientRects()[0].top - el.getBoundingClientRect().top - el.clientTop;
        })""".replace("NOTE", "(" + note + ")(el)")
        starts = preview.evaluate(
            "el => { const node = (" + note + ")(el); const top = " + char_top + "; const starts = [0];"
            " for (let i = 1; i < node.length; i += 1) {"
            "   if (top(el, i) > top(el, starts[starts.length - 1]) + 1) starts.push(i);"
            " }"
            " return starts; }"
        )
        self.assertTrue(lines(len(starts)), f"the note spans {len(starts)} lines in Notes only")
        offset = starts[line]
        top = "(el, offset) => " + char_top + "(el, offset)"
        for width in range(widths):
            if width:
                page.locator(".work-split-handle").focus()
                page.keyboard.press("Shift+ArrowLeft")
                self._notes_only(page)
            preview.evaluate("(el, offset) => { el.scrollTop += " + char_top + "(el, offset) - " + str(gap) + "; }", offset)
            before = preview.evaluate(top, offset)
            page.locator("[data-prks-role='work-notes-focus']").click()
            page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
            self.assertAlmostEqual(preview.evaluate(top, offset), before, delta=1, msg=f"notes width step {width}")

    def test_an_edit_between_round_trips_drops_the_kept_preview_passage(self):
        page = self._open_notes()
        page.evaluate(
            """() => {
              const cm = document.querySelector('.CodeMirror').CodeMirror;
              const words = 'wrapped research note text '.repeat(14);
              cm.setValue(Array.from({ length: 8 }, (_, i) => 'Paragraph ' + (i + 1) + ' ' + words).join('\\n\\n'));
            }"""
        )
        button = page.locator(".work-notes-editor-wrap .editor-toolbar .preview")
        button.click()
        preview = page.locator(".work-notes-editor-wrap .editor-preview-active")
        preview.wait_for()
        preview.evaluate("el => { el.scrollTop = el.scrollHeight; }")
        self._notes_only(page)
        self.assertEqual(preview.evaluate("el => el.scrollTop"), 0, "the wide preview fits the note")
        button.click()
        preview.wait_for(state="detached")
        page.evaluate(
            """() => {
              const cm = document.querySelector('.CodeMirror').CodeMirror;
              const words = 'inserted research note text '.repeat(14);
              const added = Array.from({ length: 40 }, (_, i) => 'Inserted ' + (i + 1) + ' ' + words).join('\\n\\n');
              cm.replaceRange(added + '\\n\\n', { line: 0, ch: 0 });
              cm.setCursor({ line: 0, ch: 0 });
              cm.scrollTo(null, 0);
            }"""
        )
        button.click()
        preview.wait_for()
        self.assertEqual(preview.evaluate("el => el.scrollTop"), 0)
        page.locator("[data-prks-role='work-notes-focus']").click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
        self.assertEqual(preview.evaluate("el => el.scrollTop"), 0, "the reader stays at the start of the edited note")

    def _notes_only(self, page):
        toggle = page.locator("[data-prks-role='work-notes-focus']")
        toggle.click()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='true']")

    def _assert_pdf_shown(self, page):
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
        self.assertEqual(page.locator(".work-pdf-pane").evaluate("el => getComputedStyle(el).visibility"), "visible")

    def test_following_a_pdf_link_from_notes_only_shows_the_pdf(self):
        page = self._open_notes()
        page.evaluate("() => document.querySelector('.CodeMirror').CodeMirror.setValue('Draft [[pdf:ann-1]]')")
        self._notes_only(page)
        page.locator(".work-notes-editor-wrap .editor-toolbar .preview").click()
        link = page.locator(".editor-preview-active a.wiki-link-pdf-ann")
        link.wait_for()
        page.evaluate(
            """() => {
              const runtime = window.prksGetFocusedTabContext().getResource('pdf');
              runtime.annotationList = { allItems: [{ id: 'ann-1', pageIndex: 2 }], items: [] };
              runtime.viewer.jumpToAnnotation = (id, page) => { window.__jumped = [id, page]; };
            }"""
        )
        link.click()
        self._assert_pdf_shown(page)
        self.assertEqual(page.evaluate("() => window.__jumped"), ["ann-1", 2])
        self.assertIn("[[pdf:ann-1]]", page.evaluate("() => document.querySelector('.CodeMirror').CodeMirror.getValue()"))

    def test_find_from_a_focused_tile_in_notes_only_shows_the_pdf(self):
        page = self._open_notes()
        self._notes_only(page)
        page.evaluate("""() => {
            const tile = document.querySelector('[data-prks-role="pdf-viewer"]').closest('.prks-tile[data-prks-tab-id]');
            document.activeElement.blur();
            window.prksWorkspaceApplyRestoredFocus(tile.getAttribute('data-prks-tab-id'));
        }""")
        self.assertTrue(page.evaluate("() => document.activeElement.matches('.prks-tile')"))
        page.keyboard.press("Control+f")
        query = page.locator('[data-prks-role="pdf-viewer"] [data-prks-role="pdf-search-query"]')
        query.wait_for(state="visible")
        self._assert_pdf_shown(page)
        self.assertTrue(query.evaluate("el => el === document.activeElement"))

    def test_going_to_a_passage_page_from_notes_only_shows_the_pdf(self):
        page = self._open_notes()
        self._notes_only(page)
        shown = page.evaluate(
            """() => {
              const ctx = window.prksGetFocusedTabContext();
              const runtime = ctx.getResource('pdf');
              const assetId = /\\/api\\/assets\\/(AS-[0-9A-Za-z-]+)\\/content/.exec(runtime.viewerFilePath)[1];
              runtime.passageSource = { asset_id: assetId, source_sha256: 'sha' };
              runtime.viewer.goToPage = (n) => { window.__page = n; };
              return window.prksShowWorkPdfPage(ctx.tabId, ctx.generation, runtime.workId, assetId, 1, { source_sha256: 'sha' });
            }"""
        )
        self.assertTrue(shown)
        self._assert_pdf_shown(page)
        self.assertEqual(page.evaluate("() => window.__page"), 2)

    def test_a_narrow_notes_pane_keeps_its_controls_and_status_inside(self):
        page = self._open_notes()
        handle = page.locator(".work-split-handle")
        handle.focus()
        for _ in range(10):
            page.keyboard.press("Shift+ArrowRight")
        page.evaluate(
            """() => {
              document.querySelector('[data-prks-role="editor-status"]').textContent = 'Drafting\u2026';
              const sync = document.querySelector('[data-prks-role="annotation-sync-status"]');
              sync.classList.remove('work-annotation-sync-status--hidden');
              sync.textContent = 'Saved';
            }"""
        )
        overflow = page.evaluate(
            """() => {
              const pane = document.querySelector('.work-notes-pane').getBoundingClientRect();
              const parts = document.querySelectorAll('.work-notes-pane-header > *, .work-notes-pane-header-actions > *');
              return { width: pane.width, outside: [...parts].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width && (r.right > pane.right + 0.5 || r.left < pane.left - 0.5);
              }).map(el => el.className || el.dataset.prksRole) };
            }"""
        )
        self.assertLessEqual(overflow["width"], 256, overflow)
        self.assertEqual(overflow["outside"], [], overflow)

    def _open_touch_drawer(self, viewport):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        context = require(_BROWSER, "browser").new_context(has_touch=True, viewport={"width": 1400, "height": 900}, service_workers="block")
        self.addCleanup(context.close)
        page = context.new_page()
        collector = PageCollector(page, server.origin)
        self.addCleanup(collector.assert_clean)
        page.goto(server.origin + "/", wait_until="domcontentloaded")
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.set_viewport_size(viewport)
        page.wait_for_selector(".work-workspace--notes-drawer")
        if page.locator(".work-workspace--notes-collapsed").count():
            page.locator("[data-prks-role='work-notes-collapse-btn']").tap()
        page.wait_for_selector(".work-workspace--notes-drawer:not(.work-workspace--notes-collapsed) [data-prks-role='work-notes-focus']")
        return page

    def _touch_work_page(self):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        context = require(_BROWSER, "browser").new_context(has_touch=True, viewport={"width": 1400, "height": 900}, service_workers="block")
        self.addCleanup(context.close)
        page = context.new_page()
        collector = PageCollector(page, server.origin)
        self.addCleanup(collector.assert_clean)
        page.goto(server.origin + "/", wait_until="domcontentloaded")
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        return server, page, collector

    def _type_at_the_end_above_the_keyboard(self, page, viewport, visible_height):
        page.set_viewport_size(viewport)
        if page.locator(".work-workspace--notes-collapsed").count():
            page.locator("[data-prks-role='work-notes-collapse-btn']").tap()
        page.locator(".work-workspace:not(.work-workspace--notes-collapsed) .work-notes-editor-wrap .CodeMirror").tap()
        page.evaluate("""height => {
            const cm = document.querySelector('.work-notes-editor-wrap .CodeMirror').CodeMirror;
            cm.setValue(Array.from({length: 80}, (_, i) => 'Shore line ' + (i + 1)).join('\\n'));
            cm.focus();
            cm.setCursor(cm.lineCount() - 1, 4);
            const v = window.visualViewport;
            Object.defineProperty(v, 'height', {value: height, configurable: true});
            v.dispatchEvent(new Event('resize'));
        }""", visible_height)
        page.wait_for_selector(".work-notes-pane[data-notes-keyboard]")
        self._wait_caret_above_the_keyboard(page, visible_height)

    def _wait_caret_above_the_keyboard(self, page, visible_height):
        page.wait_for_function("""height => {
            const cm = document.querySelector('.work-notes-editor-wrap .CodeMirror').CodeMirror;
            const caret = cm.cursorCoords(null, 'window');
            const toolbar = document.querySelector('.work-notes-pane .editor-toolbar').getBoundingClientRect();
            const shown = cm.getWrapperElement().getBoundingClientRect();
            return toolbar.bottom <= height && caret.top >= shown.top
                && caret.bottom <= Math.min(shown.bottom, toolbar.top);
        }""", arg=visible_height)

    def test_the_end_of_a_long_note_stays_above_the_keyboard_toolbar(self):
        _server, page, _collector = self._touch_work_page()
        self._type_at_the_end_above_the_keyboard(page, {"width": 844, "height": 390}, 200)

    def test_recovery_notices_leave_a_writing_line_above_the_keyboard(self):
        _server, page, _collector = self._touch_work_page()
        # The pane's own state when a closed tab left a draft and recovery storage is full.
        page.evaluate("""() => {
            const ctx = prksGetFocusedTabContext();
            const workId = String(ctx.getEntity('work').id);
            window.prksResearchNotesRecoveryView = () => ({
                workId, drafts: 1, incomplete: 0, pendingSync: 'none', unprotected: 'quota',
            });
            window.prksVueUpdateResearchNotesRecovery(ctx);
        }""")
        drafts = page.locator(".work-notes-pane [data-prks-role='editor-recovery-drafts']")
        warning = page.locator(".work-notes-pane [data-prks-role='editor-recovery-unprotected']")
        drafts.wait_for()
        self._type_at_the_end_above_the_keyboard(page, {"width": 667, "height": 375}, 160)
        self.assertTrue(warning.is_visible())
        self.assertFalse(drafts.is_visible())
        page.locator(".work-notes-pane .work-notes-dismiss").tap()
        page.wait_for_selector(".work-notes-pane:not([data-notes-keyboard])")
        drafts.get_by_role("button", name="Review").wait_for(state="visible")

    def test_a_recovery_warning_that_arrives_while_typing_keeps_the_caret_shown(self):
        _server, page, _collector = self._touch_work_page()
        self._type_at_the_end_above_the_keyboard(page, {"width": 667, "height": 375}, 160)
        warning = page.locator(".work-notes-pane [data-prks-role='editor-recovery-unprotected']")
        self.assertEqual(warning.count(), 0)
        # The pane's own state when a recovery write fails after the last keystroke.
        page.evaluate("""() => {
            const ctx = prksGetFocusedTabContext();
            const workId = String(ctx.getEntity('work').id);
            window.prksResearchNotesRecoveryView = () => ({
                workId, drafts: 0, incomplete: 0, pendingSync: 'none', unprotected: 'quota',
            });
            window.prksVueUpdateResearchNotesRecovery(ctx);
        }""")
        warning.wait_for()
        self._wait_caret_above_the_keyboard(page, 160)

    def test_an_annotation_conflict_waits_below_the_keyboard_frame(self):
        from backend.domain.annotations import annotation_commands
        from tests.e2e.library_store import library_for

        server, page, collector = self._touch_work_page()
        work_id = server.ids["work_a"]
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_gates_idle(page)
        store = library_for(server)
        held = require(store.run(annotation_commands.snapshot, work_id))
        items = json.loads(store.run(annotation_commands.annotations_json, work_id))
        items[0]["contents"] = "theirs"
        items[0]["custom"] = dict(items[0].get("custom") or {}, prksComment="theirs")
        store.run(annotation_commands.replace_all, work_id, items,
                  base_set_revision=held["canonical_annotation_set_revision"])
        _save_annotation_comment(page, ann_id, "mine")
        _close_annotation_popup(page)
        conflict = page.locator('.work-notes-pane [data-prks-annotation-conflict="%s"]' % ann_id)
        conflict.wait_for(state="attached", timeout=30000)
        # The refused write is this test's own.
        refusals = [e for e in collector.console_errors if "409 (Conflict)" in e]
        self.assertEqual(len(refusals), 1)
        collector.console_errors.remove(refusals[0])

        self._type_at_the_end_above_the_keyboard(page, {"width": 844, "height": 390}, 200)
        cue = page.locator(".work-notes-pane .work-annotation-sync-status--conflict .work-annotation-sync-status__label")
        self.assertEqual(cue.inner_text(), "Conflict")
        self.assertTrue(cue.is_visible())
        self.assertFalse(conflict.is_visible())

        page.locator(".work-notes-pane .work-notes-dismiss").tap()
        page.wait_for_selector(".work-notes-pane:not([data-notes-keyboard])")
        conflict.get_by_role("button", name="Keep server").wait_for(state="visible")

    def test_an_open_pdf_zoom_menu_reaches_over_the_notes_drawer(self):
        page = self._open_touch_drawer({"width": 820, "height": 600})
        zoom = page.locator(".prks-pdf-toolbar [aria-haspopup='menu'][aria-expanded]").filter(has=page.locator(".prks-pdf-toolbar__zoom-pct"))
        zoom.tap()
        preset = page.locator(".prks-pdf-toolbar__menu [role='menuitem']", has_text="200%")
        self.assertTrue(preset.evaluate("""el => {
            const r = el.getBoundingClientRect();
            const notes = document.querySelector('.work-notes-pane').getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return r.bottom > notes.top && el.contains(hit);
        }"""))
        preset.tap()
        page.wait_for_function("() => document.querySelector('.prks-pdf-toolbar__zoom-pct').textContent.trim() === '200%'")
        self.assertEqual(page.locator("[data-prks-role='work-notes-focus']").get_attribute("data-writing"), "false")
        self.assertEqual(page.locator(".work-pdf-pane").evaluate("el => getComputedStyle(el).visibility"), "visible")

    def test_a_short_landscape_drawer_keeps_notes_only_tappable(self):
        page = self._open_touch_drawer({"width": 320, "height": 568})
        page.set_viewport_size({"width": 568, "height": 320})
        toggle = page.locator("[data-prks-role='work-notes-focus']")
        centre_hits = """el => {
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return !!hit && el.contains(hit);
        }"""
        page.wait_for_function(f"() => ({centre_hits})(document.querySelector(\"[data-prks-role='work-notes-focus']\"))")
        toggle.tap()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='true']")
        self.assertTrue(toggle.evaluate(centre_hits))
        toggle.tap()
        page.wait_for_selector("[data-prks-role='work-notes-focus'][data-writing='false']")
        self.assertTrue(toggle.evaluate(centre_hits))


class PeopleSearchEmptyRoleTests(_BrowserE2E):
    def test_retained_query_does_not_hide_empty_role_explanation(self):
        _server, page, _collector = self._start_app()
        page.locator('#sidebar a.nav-link[href="#/people"]').click()
        page.wait_for_function("() => location.hash === '#/people'")
        page.locator("#prks-people-library-search").fill("E2E")
        page.wait_for_timeout(200)
        page.evaluate("() => window.prksNavigate('#/people/role/Reviewer')")
        role_empty = page.locator(".prks-people-library__empty")
        role_empty.wait_for()
        self.assertIn("No people with the Reviewer role yet.", role_empty.inner_text())
        self.assertNotIn("No people match your search.", role_empty.inner_text())
        self.assertEqual(page.locator("#prks-people-library-search-clear").count(), 0)
        self.assertEqual(page.evaluate("() => sessionStorage.getItem('prks-people-library-filter')"), "E2E")


class PersonGroupPolishTests(_BrowserE2E):
    def test_mobile_group_edit_uncovers_fields_and_allows_parent_reset(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        page.set_viewport_size({"width": 320, "height": 720})
        page.evaluate("id => { void prksNavigate('#/people/groups/' + id); }", server.ids["group_alpha"])
        page.locator("#group-description-heading").wait_for()
        page.locator("#prks-mobile-details-btn").click()
        page.locator('[data-prks-action="person-group-edit"]').click()
        page.locator("#gd-name:focus").wait_for()
        self.assertEqual(page.locator("body.prks-right-panel-open").count(), 0)
        page.locator("#gd-name").click()
        query = page.locator("[data-gd-parent-search]")
        page.wait_for_function("() => !!document.querySelector('[data-gd-parent-search]')?.oninput")
        query.fill("Group Beta")
        page.locator("[data-gd-parent-results]").get_by_role("option", name="Group Beta").wait_for()
        query.press("ArrowDown")
        query.press("Enter")
        self.assertEqual(page.locator("[data-gd-parent-id]").input_value(), server.ids["group_beta"])
        page.get_by_role("button", name="Clear parent group").click()
        self.assertEqual(query.input_value(), "")
        self.assertEqual(page.locator("[data-gd-parent-id]").input_value(), "")
        query.press("Escape")
        page.locator("[data-prks-group-edit-cancel]").click()
        page.locator("#group-description-heading").wait_for()

    def test_member_mode_resets_when_navigating_to_another_group(self):
        _server, page, _collector = self._start_app()
        page.evaluate("() => window.prksNavigate('#/people/groups')")
        page.wait_for_function("() => location.hash === '#/people/groups'")
        page.locator(".prks-group-library__empty-state .prks-btn", has_text="New Group").click()
        page.locator("#group-modal:not(.hidden)").wait_for()
        page.fill("#group-name", "E2E Members Group A")
        page.locator("#save-group-btn").click()
        page.wait_for_function("() => location.hash.indexOf('#/people/groups/') === 0")
        group_a = page.evaluate("() => location.hash.split('/')[3]")

        page.evaluate("() => window.prksNavigate('#/people/groups')")
        page.wait_for_function("() => location.hash === '#/people/groups'")
        page.locator(".prks-group-library__header .prks-btn", has_text="New group").click()
        page.locator("#group-modal:not(.hidden)").wait_for()
        page.fill("#group-name", "E2E Members Group B")
        page.locator("#save-group-btn").click()
        page.wait_for_function("() => location.hash.indexOf('#/people/groups/') === 0")
        group_b = page.evaluate("() => location.hash.split('/')[3]")

        page.evaluate("id => window.prksNavigate('#/people/groups/' + id)", group_a)
        page.wait_for_function("id => location.hash === '#/people/groups/' + id", arg=group_a)
        page.locator(".group-detail__section-head button", has_text="Manage members").click()
        page.locator("[data-group-add-member-search]").wait_for()

        page.evaluate("id => window.prksNavigate('#/people/groups/' + id)", group_b)
        page.wait_for_function("id => location.hash === '#/people/groups/' + id", arg=group_b)
        self.assertEqual(page.locator("[data-group-add-member-search]").count(), 0)
        page.locator(".group-detail__section-head button", has_text="Manage members").wait_for()
        self.assertFalse(page.evaluate("() => window.prksGetFocusedTabContext().ui.personGroupMembersEditing"))

    def test_group_member_remove_stays_visible_without_lucide(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        page.set_viewport_size({"width": 320, "height": 720})
        page.evaluate("id => { void prksNavigate('#/people/groups/' + id); }", server.ids["group_alpha"])
        toggle = page.locator("[data-prks-group-members-toggle]")
        toggle.wait_for()
        page.evaluate("() => { window.lucide = undefined; }")
        toggle.click()
        remove = page.locator("[data-remove-member]")
        remove.wait_for(state="visible")
        self.assertEqual(remove.inner_text().strip(), "×")
        self.assertGreaterEqual(remove.evaluate("el => el.offsetWidth"), 44)
        self.assertIn(page.locator(".group-detail__members .prks-people-list__title").inner_text(),
                      remove.get_attribute("aria-label"))

    def test_group_member_keyboard_pick_needs_explicit_add(self):
        server, page, _collector = self._start_app(seed_fn=seed_person_profile_draft_library)
        page.set_viewport_size({"width": 320, "height": 720})
        page.evaluate("id => { void prksNavigate('#/people/groups/' + id); }", server.ids["group_alpha"])
        page.locator("[data-prks-group-members-toggle]").click()
        search = page.locator("[data-group-add-member-search]")
        page.wait_for_function("() => !!document.querySelector('[data-group-add-member-btn]')?.onclick")
        self.assertTrue(search.evaluate("el => el.matches(':focus')"))
        # Observe the command synchronously, even while its first read is pending.
        page.evaluate("""() => {
            const write = window.prksSetPersonGroupMembership;
            window.membershipWrites = [];
            window.prksSetPersonGroupMembership = (...args) => {
                window.membershipWrites.push(args.slice(0, 3));
                return write(...args);
            };
            const suggestions = Array.from({length: 100}, (_, i) => ({
                id: 'suggestion-' + i, first_name: 'Example', last_name: String(i)
            }));
            window.allPersons = suggestions.concat(window.allPersons);
        }""")
        search.blur()
        search.focus()
        suggestions = page.locator("[data-group-add-member-results] .result-item--person-pick")
        self.assertEqual(suggestions.count(), 20)
        search.fill("Bea Beta")
        page.locator("[data-group-add-member-results]").get_by_role("option", name="Bea Beta").wait_for()
        search.press("ArrowDown")
        add = page.locator("[data-group-add-member-btn]")
        page.keyboard.down("Enter")
        try:
            self.assertTrue(add.evaluate("el => el.matches(':focus')"))
            self.assertEqual(page.evaluate("window.membershipWrites"), [])
            page.keyboard.down("Enter")  # Native key repeat after focus moved to Add.
        finally:
            page.keyboard.up("Enter")
        self.assertEqual(page.evaluate("window.membershipWrites"), [])
        self.assertEqual(page.locator("[data-remove-member]").count(), 1)
        person_id = page.locator("[data-group-add-member-id]").input_value()
        add.press("Enter")
        remove = page.get_by_role("button", name="Remove Bea Beta from group")
        remove.wait_for()
        self.assertGreaterEqual(remove.evaluate("el => el.offsetWidth"), 44)
        self.assertEqual(search.input_value(), "")
        _wait_sync_settled(page)
        self.assertEqual(page.evaluate("window.membershipWrites"), [[server.ids["group_alpha"], person_id, True]])

    def test_group_detail_separates_metadata_from_membership_management(self):
        server, page, _collector = self._start_app()
        page.evaluate("() => window.prksNavigate('#/people/groups')")
        page.wait_for_function("() => location.hash === '#/people/groups'")
        page.locator(".prks-group-library__empty-state .prks-btn", has_text="New Group").click()
        page.locator("#group-modal:not(.hidden)").wait_for()
        page.fill("#group-name", "E2E Group Polish")
        page.fill("#group-description", "A rendered Group description.")
        page.locator("#save-group-btn").click()
        page.wait_for_function("() => location.hash.indexOf('#/people/groups/') === 0")
        page.locator("#group-description-heading", has_text="Description").wait_for()
        page.locator(".group-detail__description", has_text="A rendered Group description.").wait_for()
        self.assertEqual(page.locator("[data-group-add-member-search]").count(), 0)
        self.assertEqual(page.locator("[data-remove-member]").count(), 0)

        page.locator("#panel-content button", has_text="Edit group").click()
        page.locator("#gd-name").wait_for()
        self.assertEqual(page.locator("[data-remove-member]").count(), 0)
        self.assertEqual(page.locator("[data-group-add-member-search]").count(), 0)
        page.locator(".group-sidebar__sticky-actions button", has_text="Cancel").click()

        page.locator(".group-detail__section-head button", has_text="Manage members").click()
        page.locator("[data-group-add-member-search]").wait_for()
        self.assertEqual(page.locator("#gd-name").count(), 0)
        # Membership is durable now: one semantic operation per changed PAIR,
        # and no canonical /members request at all.
        member_requests = []

        def on_request(req):
            if "/members" in urlparse(req.url).path and req.method != "GET":
                member_requests.append((req.method, req.url))

        page.on("request", on_request)
        # Combobox search is async; under parallel load a bare click races the
        # result list (30s Locator.click timeout with empty results). Wait for
        # the picker row the same way Work→Person linking does.
        page.wait_for_function(
            "() => typeof document.querySelector('[data-group-add-member-search]')?.oninput === 'function'"
        )
        page.locator("[data-group-add-member-search]").fill(PERSON_DISPLAY)
        pick = page.locator("[data-group-add-member-results] .result-item--person-pick").first
        pick.wait_for(state="visible")
        pick.click()
        page.locator("[data-group-add-member-btn]").click()
        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).wait_for()
        self.assertEqual(member_requests, [])
        self.assertEqual(page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).count(), 1)
        page.locator("[data-group-add-member-search]").wait_for()
        page.locator("[data-remove-member]").wait_for()
        page.locator(".group-detail__section-head button", has_text="Done").wait_for()

        page.locator("[data-remove-member]").click()
        page.locator("#prks-modal-confirm", has_text="person profile is not deleted").wait_for()
        page.locator("#prks-modal-confirm-cancel").click()
        self.assertEqual(page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).count(), 1)
        page.locator("[data-remove-member]").click()
        page.locator("#prks-modal-confirm-ok").click()
        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).wait_for(state="detached")
        self.assertEqual(member_requests, [])
        page.locator("[data-group-add-member-search]").wait_for()
        page.locator(".group-detail__section-head button", has_text="Done").wait_for()
        self.assertEqual(page.locator("[data-remove-member]").count(), 0)
        page.locator(".group-detail__section-head button", has_text="Done").click()
        self.assertEqual(page.locator("[data-group-add-member-search]").count(), 0)
        self.assertEqual(page.locator("[data-remove-member]").count(), 0)
        page.locator(".group-detail__section-head button", has_text="Manage members").wait_for()
        page.evaluate("id => window.prksNavigate('#/people/' + id)", server.ids["person"])
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        page.locator("h2", has_text=PERSON_DISPLAY).wait_for()


class ResearchGraphContextTests(_BrowserE2E):
    def test_node_selection_dims_without_mass_edge_labels(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        work_id = server.ids["work_a"]
        _expand_research(page)
        page.locator('#prks-nav-research-children a.nav-link[href="#/graph"]').click()
        page.wait_for_function("() => location.hash === '#/graph' || location.hash.indexOf('#/graph?') === 0")
        page.wait_for_function(_GRAPH_HAS_NODES)
        work_node = "work:" + work_id
        page.evaluate(
            """(wid) => {
                window.selectGraphNode(wid, { center: false });
            }""",
            arg=work_node,
        )
        state = page.evaluate(
            """(wid) => {
                const d = window.prksGetResearchGraphDebug && window.prksGetResearchGraphDebug();
                const cy = d && d.cy;
                const mention = cy.edges().filter(function (e) {
                    return e.data('type') === 'mentions_concept' && e.source().id() === wid;
                });
                const labeled = cy.edges().filter(function (e) {
                    return e.hasClass('graph-edge--label-on');
                });
                const dimmed = cy.nodes().filter(function (n) {
                    return n.hasClass('graph-dim');
                });
                const focusEdges = cy.edges().filter(function (e) {
                    return e.hasClass('graph-focus');
                });
                const sample = cy.edges()[0];
                return {
                    selected: window.getSelectedGraphNodeId(),
                    mentionCount: mention.length,
                    labeled: labeled.map(function (e) { return e.id(); }),
                    dimmed: dimmed.map(function (n) { return n.id(); }),
                    focusEdges: focusEdges.map(function (e) { return e.id(); }),
                    rotation: sample ? sample.style('text-rotation') : '',
                };
            }""",
            arg=work_node,
        )
        self.assertEqual(state["selected"], work_node)
        self.assertEqual(state["mentionCount"], 2)
        self.assertEqual(state["labeled"], [])
        self.assertEqual(len(state["focusEdges"]), 2)
        self.assertTrue(any("position:" in n or "argument:" in n for n in state["dimmed"]))
        hover = page.evaluate(
            """(wid) => {
                const d = window.prksGetResearchGraphDebug && window.prksGetResearchGraphDebug();
                const cy = d && d.cy;
                const mention = cy.edges().filter(function (e) {
                    return e.data('type') === 'mentions_concept' && e.source().id() === wid;
                });
                const first = mention[0];
                const firstId = first.id();
                cy.getElementById(firstId).emit('mouseover');
                const labeled = cy.edges().filter(function (e) {
                    return e.hasClass('graph-edge--label-on');
                });
                return {
                    labeled: labeled.map(function (e) {
                        return { id: e.id(), label: e.data('canvasLabel') };
                    }),
                    rotation: first.style('text-rotation'),
                };
            }""",
            arg=work_node,
        )
        self.assertEqual(len(hover["labeled"]), 1)
        self.assertTrue(str(hover["labeled"][0]["label"]).startswith("Note mention"))
        self.assertEqual(hover["rotation"], "none")
        page.evaluate(
            """(eid) => { window.selectGraphEdge(eid); }""",
            arg=hover["labeled"][0]["id"],
        )
        page.locator("#prks-graph-inspector-title", has_text="Mentioned in research notes").wait_for()
        inspector = page.locator("#prks-graph-inspector").inner_text()
        self.assertIn("Mentioned in research notes", inspector)
        self.assertIn(WORK_A_TITLE, inspector)
        self.assertTrue("Culture" in inspector or "Philosophy" in inspector)
        page.evaluate("() => window.clearGraphSelection()")
        cleared = page.evaluate(
            """() => {
                const d = window.prksGetResearchGraphDebug && window.prksGetResearchGraphDebug();
                const cy = d && d.cy;
                return {
                    node: window.getSelectedGraphNodeId(),
                    edge: window.getSelectedGraphEdgeId(),
                    labeled: cy ? cy.edges().filter(function (e) {
                        return e.hasClass('graph-edge--label-on');
                    }).length : 0,
                    dimmed: cy ? cy.nodes().filter(function (n) {
                        return n.hasClass('graph-dim');
                    }).length : 0,
                };
            }"""
        )
        self.assertEqual(cleared["node"], "")
        self.assertEqual(cleared["edge"], "")
        self.assertEqual(cleared["labeled"], 0)
        self.assertEqual(cleared["dimmed"], 0)


class ResearchGraphChromeTests(_BrowserE2E):
    def _open_graph(self, page):
        _expand_research(page)
        page.locator('#prks-nav-research-children a.nav-link[href="#/graph"]').click()
        page.wait_for_function("() => location.hash === '#/graph' || location.hash.indexOf('#/graph?') === 0")
        page.wait_for_function(_GRAPH_HAS_NODES)

    def test_no_selection_hides_right_panel_selection_reveals_it(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        work_id = server.ids["work_a"]
        self._open_graph(page)
        self.assertTrue(
            page.evaluate(
                "() => document.getElementById('app-container').classList.contains('app-container--hide-right-panel')"
            )
        )
        self.assertFalse(page.locator("#right-panel").is_visible())

        work_node = "work:" + work_id
        page.evaluate("(wid) => { window.selectGraphNode(wid, { center: false }); }", arg=work_node)
        page.locator("#prks-graph-inspector-title").wait_for()
        page.wait_for_function(
            "() => !document.getElementById('app-container').classList.contains('app-container--hide-right-panel')"
        )
        self.assertTrue(page.locator("#right-panel").is_visible())
        self.assertTrue(page.locator("[data-graph-clear-selection]").is_visible())

        page.locator("[data-graph-clear-selection]").click()
        self.assertEqual(page.evaluate("() => window.getSelectedGraphNodeId()"), "")
        page.wait_for_function(
            "() => document.getElementById('app-container').classList.contains('app-container--hide-right-panel')"
        )

    def test_graph_inspector_structure_uses_right_panel_primitives(self):
        """Graph inspector content must read as a normal PRKS contextual sidebar -- kicker,
        title, quiet metadata, primary action, relationship sections, real clickable list
        rows -- not a card-inside-panel. No doc-meta-card wrapper around the main inspector."""
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        work_id = server.ids["work_a"]
        self._open_graph(page)
        work_node = "work:" + work_id
        page.evaluate("(wid) => { window.selectGraphNode(wid, { center: false }); }", arg=work_node)
        page.locator("#prks-graph-inspector-title").wait_for()

        inspector = page.locator("#prks-graph-inspector")
        self.assertEqual(inspector.locator(".doc-meta-card").count(), 0)
        # .saved-view-detail__kicker is text-transform: uppercase -- check the raw DOM text.
        self.assertEqual(
            inspector.locator(".saved-view-detail__kicker").evaluate("el => el.textContent"), "Work"
        )
        self.assertEqual(inspector.locator("#prks-graph-inspector-title").inner_text(), WORK_A_TITLE)
        self.assertIn("Research connections", inspector.inner_text())

        open_btn = inspector.locator("#prks-graph-open")
        self.assertTrue(open_btn.is_visible())
        self.assertIn("Open Work", open_btn.inner_text())

        section_labels = inspector.locator(".person-sidebar__section-label").all_text_contents()
        self.assertIn("Mentioned concepts", section_labels)
        concept_rows = inspector.locator(".research-graph__neighbor")
        self.assertGreaterEqual(concept_rows.count(), 1)
        self.assertTrue(any("Culture" in t or "Philosophy" in t for t in concept_rows.all_text_contents()))

        # Related-node rows stay real, clickable controls (graph selection), not static text.
        first_row = concept_rows.first
        self.assertEqual(first_row.evaluate("el => el.tagName"), "BUTTON")
        first_row.click()
        page.wait_for_function("() => window.getSelectedGraphNodeId().indexOf('concept:') === 0")

        # The panel's own Close is distinct from the Graph's Clear selection -- no ambiguous
        # second X on the inspector itself any more.
        self.assertEqual(inspector.locator("[data-graph-clear-selection]").inner_text().strip(), "Clear selection")

    def test_filters_and_legend_disclosure_are_mutually_exclusive(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        self._open_graph(page)

        filters_btn = page.locator('[data-prks-role="graph-filters-toggle"]')
        legend_btn = page.locator('[data-prks-role="graph-legend-toggle"]')
        filters_panel = page.locator('[data-prks-role="graph-filters-panel"]')
        legend_panel = page.locator('[data-prks-role="graph-legend-panel"]')

        self.assertFalse(filters_panel.is_visible())
        self.assertFalse(legend_panel.is_visible())

        filters_btn.click()
        self.assertTrue(filters_panel.is_visible())
        self.assertEqual(filters_btn.get_attribute("aria-expanded"), "true")
        concepts_box = page.locator('[data-graph-filter="concepts"]')
        self.assertTrue(concepts_box.is_checked())

        legend_btn.click()
        self.assertFalse(filters_panel.is_visible())
        self.assertTrue(legend_panel.is_visible())
        self.assertEqual(filters_btn.get_attribute("aria-expanded"), "false")
        self.assertEqual(legend_btn.get_attribute("aria-expanded"), "true")
        self.assertIn("Concept", legend_panel.inner_text())
        self.assertIn("Hierarchy", legend_panel.inner_text())

        legend_btn.click()
        self.assertFalse(legend_panel.is_visible())

    def test_narrow_toolbar_hides_tool_names_only_beside_a_rendered_icon(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        self._open_graph(page)
        page.evaluate("() => { document.querySelector('.research-graph__toolbar').style.width = '20rem' }")
        label_width = """(role) => document.querySelector(`[data-prks-role="${role}"] .research-graph__tool-label`)
            .getBoundingClientRect().width"""
        roles = ("graph-fit", "graph-filters-toggle", "graph-legend-toggle")
        for role in roles:
            page.wait_for_function(f"() => document.querySelector('[data-prks-role=\"{role}\"] svg')")
            self.assertLessEqual(page.evaluate(label_width, role), 1, role)
        page.evaluate(
            """(roles) => roles.forEach((role) =>
                document.querySelectorAll(`[data-prks-role="${role}"] svg`).forEach((icon) => icon.remove()))""",
            roles,
        )
        for role in roles:
            self.assertGreater(page.evaluate(label_width, role), 1, role)

    def test_escape_closes_filters_and_returns_focus(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        self._open_graph(page)

        filters_btn = page.locator('[data-prks-role="graph-filters-toggle"]')
        filters_panel = page.locator('[data-prks-role="graph-filters-panel"]')
        filters_btn.click()
        self.assertTrue(filters_panel.is_visible())
        page.locator('[data-graph-filter="concepts"]').focus()
        page.keyboard.press("Escape")
        self.assertFalse(filters_panel.is_visible())
        self.assertEqual(
            page.evaluate(
                "() => document.activeElement && document.activeElement.getAttribute('data-prks-role')"
            ),
            "graph-filters-toggle",
        )
        # Escape inside the disclosure must not touch graph selection.
        self.assertEqual(page.evaluate("() => location.hash.indexOf('#/graph')"), 0)

    def test_filter_hiding_selection_clears_inspector_and_right_panel(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        work_id = server.ids["work_a"]
        self._open_graph(page)
        work_node = "work:" + work_id
        page.evaluate("(wid) => { window.selectGraphNode(wid, { center: false }); }", arg=work_node)
        page.locator("#prks-graph-inspector-title").wait_for()

        page.locator('[data-prks-role="graph-filters-toggle"]').click()
        page.locator('[data-graph-filter="works"]').uncheck()
        self.assertEqual(page.evaluate("() => window.getSelectedGraphNodeId()"), "")
        page.wait_for_function(
            "() => document.getElementById('app-container').classList.contains('app-container--hide-right-panel')"
        )

    def _first_argument_source_edge_id(self, page):
        edge_id = page.evaluate(
            """() => {
                const d = window.prksGetResearchGraphDebug && window.prksGetResearchGraphDebug();
                const cy = d && d.cy;
                const hit = cy ? cy.edges().filter(function (e) {
                    return e.data('type') === 'argument_source';
                })[0] : null;
                return hit ? hit.id() : null;
            }"""
        )
        self.assertIsNotNone(edge_id, "fixture must seed an argument_source edge")
        return edge_id

    def test_relation_filter_hiding_selected_edge_clears_selection(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        self._open_graph(page)
        edge_id = self._first_argument_source_edge_id(page)

        page.evaluate("(eid) => { window.selectGraphEdge(eid); }", arg=edge_id)
        page.locator("#prks-graph-inspector-title", has_text="Made/taken in").wait_for()
        page.wait_for_function(
            "() => !document.getElementById('app-container').classList.contains('app-container--hide-right-panel')"
        )

        page.locator('[data-prks-role="graph-filters-toggle"]').click()
        page.locator('[data-graph-filter="sources"]').uncheck()

        self.assertEqual(page.evaluate("() => window.getSelectedGraphEdgeId()"), "")
        self.assertEqual(page.locator("#prks-graph-inspector").inner_text().strip(), "")
        page.wait_for_function(
            "() => document.getElementById('app-container').classList.contains('app-container--hide-right-panel')"
        )
        self.assertEqual(page.evaluate("() => location.hash.indexOf('#/graph')"), 0)

        # Re-enabling the relation filter must not resurrect the cleared selection.
        page.locator('[data-graph-filter="sources"]').check()
        self.assertEqual(page.evaluate("() => window.getSelectedGraphEdgeId()"), "")
        self.assertTrue(
            page.evaluate(
                "() => document.getElementById('app-container').classList.contains('app-container--hide-right-panel')"
            )
        )

    def test_node_filter_hiding_edge_endpoint_clears_selection(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        self._open_graph(page)
        edge_id = self._first_argument_source_edge_id(page)

        page.evaluate("(eid) => { window.selectGraphEdge(eid); }", arg=edge_id)
        page.locator("#prks-graph-inspector-title").wait_for()

        page.locator('[data-prks-role="graph-filters-toggle"]').click()
        page.locator('[data-graph-filter="works"]').uncheck()

        self.assertEqual(page.evaluate("() => window.getSelectedGraphEdgeId()"), "")
        self.assertEqual(page.locator("#prks-graph-inspector").inner_text().strip(), "")
        page.wait_for_function(
            "() => document.getElementById('app-container').classList.contains('app-container--hide-right-panel')"
        )

    def test_filters_toggle_keyboard_escape_closes_and_keeps_focus(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        self._open_graph(page)
        filters_btn = page.locator('[data-prks-role="graph-filters-toggle"]')
        filters_panel = page.locator('[data-prks-role="graph-filters-panel"]')

        filters_btn.focus()
        page.keyboard.press("Enter")
        self.assertTrue(filters_panel.is_visible())
        self.assertEqual(
            page.evaluate(
                "() => document.activeElement && document.activeElement.getAttribute('data-prks-role')"
            ),
            "graph-filters-toggle",
        )
        before_node = page.evaluate("() => window.getSelectedGraphNodeId()")
        before_edge = page.evaluate("() => window.getSelectedGraphEdgeId()")

        page.keyboard.press("Escape")
        self.assertFalse(filters_panel.is_visible())
        self.assertEqual(
            page.evaluate(
                "() => document.activeElement && document.activeElement.getAttribute('data-prks-role')"
            ),
            "graph-filters-toggle",
        )
        self.assertEqual(page.evaluate("() => window.getSelectedGraphNodeId()"), before_node)
        self.assertEqual(page.evaluate("() => window.getSelectedGraphEdgeId()"), before_edge)

    def test_legend_keyboard_escape_closes_with_no_focusable_content(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        self._open_graph(page)
        legend_btn = page.locator('[data-prks-role="graph-legend-toggle"]')
        legend_panel = page.locator('[data-prks-role="graph-legend-panel"]')

        legend_btn.focus()
        page.keyboard.press("Enter")
        self.assertTrue(legend_panel.is_visible())

        # Legend has no focusable content of its own -- focus stays on the toggle.
        page.keyboard.press("Escape")
        self.assertFalse(legend_panel.is_visible())
        self.assertEqual(
            page.evaluate(
                "() => document.activeElement && document.activeElement.getAttribute('data-prks-role')"
            ),
            "graph-legend-toggle",
        )

    def test_find_escape_clears_query_without_touching_selection_or_panels(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        work_id = server.ids["work_a"]
        self._open_graph(page)
        work_node = "work:" + work_id
        page.evaluate("(wid) => { window.selectGraphNode(wid, { center: false }); }", arg=work_node)
        page.locator("#prks-graph-inspector-title").wait_for()

        find_input = page.locator('[data-prks-role="graph-find"]')
        find_input.fill("Culture")
        page.locator(".research-graph__find-hit").first.wait_for()
        find_input.press("Escape")
        self.assertEqual(find_input.input_value(), "")
        self.assertFalse(page.locator(".research-graph__find-hit").first.is_visible())
        # Find owns its own Escape semantics -- it must not disturb graph selection.
        self.assertEqual(page.evaluate("() => window.getSelectedGraphNodeId()"), work_node)
        page.locator("#prks-graph-inspector-title").wait_for()

    def test_mobile_selection_does_not_auto_open_overlay(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        work_id = server.ids["work_a"]
        page.evaluate("() => document.documentElement.classList.add('prks-force-mobile')")
        # The nav sidebar is a closed drawer in forced-mobile layout, so navigate directly
        # instead of clicking through it (as _open_graph does).
        page.evaluate("() => window.prksNavigate('#/graph')")
        page.wait_for_function("() => location.hash === '#/graph' || location.hash.indexOf('#/graph?') === 0")
        page.wait_for_function(_GRAPH_HAS_NODES)
        work_node = "work:" + work_id
        page.evaluate("(wid) => { window.selectGraphNode(wid, { center: false }); }", arg=work_node)
        page.locator("#prks-graph-inspector-title").wait_for()

        self.assertFalse(page.evaluate("() => document.body.classList.contains('prks-right-panel-open')"))
        details_btn = page.locator("#prks-mobile-details-btn")
        self.assertTrue(details_btn.is_visible())

        details_btn.click()
        self.assertTrue(page.evaluate("() => document.body.classList.contains('prks-right-panel-open')"))
        page.locator("#prks-graph-inspector-title").wait_for()


class ResearchGraphSplitWorkspaceTests(_BrowserE2E):
    def test_focus_switch_preserves_graph_selection_and_right_panel_ownership(self):
        """`research-graph` is not in navigation.js's PRKS_TILE_ROUTE_NAMES, so today the Graph
        can only ever be Main -- it cannot be split into a Secondary tile (prksNavigate/
        prksWorkspaceSplitLeaf both decline via routeSupportsTile()). That's a pre-existing,
        unrelated restriction, not something this pass touches. This regression instead puts
        the Graph on Main and Work A on Secondary, which exercises the identical mechanism this
        polish pass actually owns -- focused-TabContext right-panel ownership, and an unfocused
        Graph runtime retaining its own selection without remount/refetch."""
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        work_a = server.ids["work_a"]

        seen_graph_requests = []

        def on_request(req):
            if req.method == "GET" and urlparse(req.url).path == "/api/research-graph":
                seen_graph_requests.append(req.url)

        page.on("request", on_request)

        page.evaluate("() => window.prksNavigate('#/graph')")
        page.wait_for_function("() => location.hash === '#/graph' || location.hash.indexOf('#/graph?') === 0")
        page.wait_for_function(_GRAPH_HAS_NODES)
        self.assertEqual(len(seen_graph_requests), 1)

        graph_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        node_id = page.evaluate(
            """(tid) => {
                const ctx = window.prksGetTabContext(tid);
                const cy = ctx.getResource('researchGraph').debug().cy;
                return cy.nodes()[0].id();
            }""",
            arg=graph_id,
        )

        # Split Work A into Secondary; opening a new pane focuses it.
        page.evaluate("(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })", arg=work_a)
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return !!(
                    snap && snap.mode === 'tiled' &&
                    snap.secondaryTree && snap.secondaryTree.type === 'leaf' &&
                    snap.focusedTabId === snap.secondaryTree.tabId
                );
            }"""
        )
        work_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        self.assertEqual(page.evaluate("() => location.hash"), "#/graph")

        # Focus Graph (Main) and select a deterministic node.
        page.evaluate("(id) => window.prksWorkspaceFocusTab(id)", arg=graph_id)
        page.wait_for_function("(id) => window.prksWorkspaceSnapshot().focusedTabId === id", arg=graph_id)
        page.evaluate("(nid) => { window.selectGraphNode(nid, { center: false }); }", arg=node_id)
        page.locator("#prks-graph-inspector-title").wait_for()
        page.wait_for_function(
            "() => !document.getElementById('app-container').classList.contains('app-container--hide-right-panel')"
        )
        self.assertEqual(page.evaluate("() => window.getSelectedGraphNodeId()"), node_id)

        # Stash the live Cytoscape instance identity to prove no remount happens later.
        page.evaluate(
            """(tid) => {
                const ctx = window.prksGetTabContext(tid);
                window.__prksTestGraphCy = ctx.getResource('researchGraph').debug().cy;
            }""",
            arg=graph_id,
        )

        # Focus Work (Secondary): it must take ownership of the global right panel.
        page.evaluate("(id) => window.prksWorkspaceFocusTab(id)", arg=work_id)
        page.wait_for_function("(id) => window.prksWorkspaceSnapshot().focusedTabId === id", arg=work_id)
        self.assertEqual(
            page.evaluate(
                "() => document.getElementById('right-panel').getAttribute('data-right-panel-mode')"
            ),
            "work",
        )
        self.assertEqual(page.locator("#prks-graph-inspector").count(), 0)
        self.assertEqual(page.evaluate("() => location.hash"), "#/graph")

        # The unfocused Graph runtime must still be mounted and must still hold its own selection --
        # inspected through its owning TabContext, not the focused-runtime global helpers.
        retained = page.evaluate(
            """(tid) => {
                const ctx = window.prksGetTabContext(tid);
                const g = ctx && ctx.getResource && ctx.getResource('researchGraph');
                return g ? { hasSelection: g.hasSelection(), selectedId: g.getSelectedId() } : null;
            }""",
            arg=graph_id,
        )
        self.assertIsNotNone(retained)
        self.assertTrue(retained["hasSelection"])
        self.assertEqual(retained["selectedId"], node_id)

        # Focus Graph again: its own selection must resurface without a remount or refetch.
        page.evaluate("(id) => window.prksWorkspaceFocusTab(id)", arg=graph_id)
        page.wait_for_function("(id) => window.prksWorkspaceSnapshot().focusedTabId === id", arg=graph_id)
        page.wait_for_function(
            "() => !document.getElementById('app-container').classList.contains('app-container--hide-right-panel')"
        )
        page.locator("#prks-graph-inspector-title").wait_for()
        self.assertEqual(page.evaluate("() => window.getSelectedGraphNodeId()"), node_id)

        same_cy = page.evaluate(
            """(tid) => {
                const ctx = window.prksGetTabContext(tid);
                const cy = ctx.getResource('researchGraph').debug().cy;
                return cy === window.__prksTestGraphCy;
            }""",
            arg=graph_id,
        )
        self.assertTrue(same_cy)
        self.assertEqual(len(seen_graph_requests), 1)
        self.assertEqual(page.evaluate("() => location.hash"), "#/graph")

    def test_close_details_preserves_graph_selection_clear_selection_removes_it(self):
        """The right panel's own Close (X) hides the tiled overlay but must not clear the
        Graph's selection -- those are separate concerns. Only the inspector's own
        'Clear selection' action clears the underlying graph selection."""
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        work_a = server.ids["work_a"]
        page.evaluate("() => window.prksNavigate('#/graph')")
        page.wait_for_function("() => location.hash === '#/graph' || location.hash.indexOf('#/graph?') === 0")
        page.wait_for_function(_GRAPH_HAS_NODES)
        graph_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        node_id = page.evaluate(
            """(tid) => {
                const ctx = window.prksGetTabContext(tid);
                const cy = ctx.getResource('researchGraph').debug().cy;
                return cy.nodes()[0].id();
            }""",
            arg=graph_id,
        )

        # Split Work A into Secondary so the app becomes tiled -- only tiled/mobile shows
        # the right panel's own Close control.
        page.evaluate("(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })", arg=work_a)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        page.evaluate("(id) => window.prksWorkspaceFocusTab(id)", arg=graph_id)
        page.wait_for_function("(id) => window.prksWorkspaceSnapshot().focusedTabId === id", arg=graph_id)

        page.evaluate("(nid) => { window.selectGraphNode(nid, { center: false }); }", arg=node_id)
        page.locator("#prks-graph-inspector-title").wait_for()

        page.locator("#prks-mobile-details-btn").click()
        page.wait_for_function("() => document.body.classList.contains('prks-right-panel-open')")
        self.assertTrue(page.locator("#right-panel").is_visible())

        page.locator("#prks-right-panel-close").click()
        page.wait_for_function("() => !document.body.classList.contains('prks-right-panel-open')")
        self.assertEqual(page.evaluate("() => window.getSelectedGraphNodeId()"), node_id)

        # Reopening Details restores the same selected node's inspector.
        page.locator("#prks-mobile-details-btn").click()
        page.wait_for_function("() => document.body.classList.contains('prks-right-panel-open')")
        page.locator("#prks-graph-inspector-title").wait_for()
        self.assertEqual(page.evaluate("() => window.getSelectedGraphNodeId()"), node_id)

        page.locator("[data-graph-clear-selection]").click()
        self.assertEqual(page.evaluate("() => window.getSelectedGraphNodeId()"), "")


class RightPanelNavigationOwnershipTests(_BrowserE2E):
    def test_panel_link_click_navigates_originating_panel_owner_not_main(self):
        """ownerTabIdFromEvent() must read the shared #panel-content's recorded owner
        (panel.dataset.prksOwnerTabId) for a click that originates inside it -- never Main,
        the focused tab, or location.hash. Main = a Concept, Secondary = Work A (focused, so
        it owns the panel); clicking the Author link in the panel must navigate the Secondary
        Work tab itself to the Person, leaving Main's Concept route untouched."""
        server, page, _collector = self._start_app(seed_fn=seed_library)
        work_a = server.ids["work_a"]
        person_id = server.ids["person"]

        # Main: the Concept auto-created from Work A's own seeded note markup.
        concepts = page.evaluate("async () => (await (await fetch('/api/concepts')).json())")
        concept = next(c for c in concepts if c["name"] == "E2E Fixture Concept")
        concept_id = concept["id"]
        page.evaluate("(id) => { void window.prksNavigate('#/concepts/' + id); }", arg=concept_id)
        page.wait_for_function("(h) => location.hash === h", arg="#/concepts/" + concept_id)
        main_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")

        # Secondary: Work A, tiled and focused -- it takes ownership of the shared panel.
        page.evaluate("(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })", arg=work_a)
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return !!(
                    snap && snap.mode === 'tiled' &&
                    snap.secondaryTree && snap.secondaryTree.type === 'leaf' &&
                    snap.focusedTabId === snap.secondaryTree.tabId
                );
            }"""
        )
        work_tab_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")

        # Tiled mode makes the shared right panel a dismissible overlay (off-screen until
        # opened) rather than a permanently docked column; open it through its real control.
        page.locator("#prks-mobile-details-btn").click()
        page.wait_for_function("() => document.body.classList.contains('prks-right-panel-open')")

        author_link = page.locator("#panel-content .work-linked-persons__chip-link")
        author_link.wait_for()
        self.assertEqual(
            page.evaluate("() => document.getElementById('panel-content').dataset.prksOwnerTabId"),
            work_tab_id,
        )
        self.assertEqual(author_link.get_attribute("href"), "#/people/" + person_id)

        author_link.click()

        page.wait_for_function(
            """(a) => {
                const snap = window.prksWorkspaceSnapshot();
                const tab = snap && snap.tabs.find((t) => t.id === a.tabId);
                return !!(tab && tab.route === '#/people/' + a.personId);
            }""",
            arg={"tabId": work_tab_id, "personId": person_id},
        )
        # Main's own route (and tab ID) never changed.
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId"), main_id)
        self.assertEqual(page.evaluate("() => location.hash"), "#/concepts/" + concept_id)
        main_route = page.evaluate(
            "(id) => window.prksWorkspaceSnapshot().tabs.find((t) => t.id === id).route",
            arg=main_id,
        )
        self.assertEqual(main_route, "#/concepts/" + concept_id)


class ResearchIndexAndDetailPolishTests(_BrowserE2E):
    def test_concept_index_search_matches_name_alias_and_parent(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        ids = page.evaluate(
            """async () => {
                const rows = await (await fetch('/api/concepts')).json();
                const culture = rows.find(r => r.name === 'Culture');
                const philosophy = rows.find(r => r.name === 'Philosophy');
                await prksRequest('/api/concepts/' + culture.id + '/aliases', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ aliases: ['Kulturindustrie'] }),
                });
                await prksRequest('/api/concepts/' + philosophy.id + '/parents', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ parent_ids: [culture.id] }),
                });
                return { cultureId: culture.id, philosophyId: philosophy.id, totalCount: rows.length };
            }"""
        )
        self.assertTrue(ids["cultureId"])
        page.evaluate("() => window.prksNavigate('#/concepts')")
        page.wait_for_function("() => location.hash === '#/concepts'")
        rows = page.locator("#prks-concept-rows .prks-research-row")
        rows.first.wait_for()
        search = page.locator("#prks-concept-search")

        search.fill("Kulturindustrie")
        page.wait_for_function(
            "() => document.querySelectorAll('#prks-concept-rows .prks-research-row').length === 1"
        )
        self.assertIn("Culture", rows.first.inner_text())

        self.assertIn("Alias · Kulturindustrie", rows.first.inner_text())
        search.fill("Culture")
        page.wait_for_function(
            "() => document.querySelectorAll('#prks-concept-rows .prks-research-row').length === 2"
        )
        self.assertNotIn("Kulturindustrie", rows.all_inner_texts()[0])

        seen = []

        def on_request(req):
            if req.method == "GET" and "/api/concepts" in req.url:
                seen.append(req.url)

        page.on("request", on_request)
        search.fill("zzz-nonexistent")
        page.wait_for_function(
            "() => document.querySelectorAll('#prks-concept-rows .prks-research-row').length === 0"
        )
        empty_text = page.locator("#prks-concept-rows").inner_text()
        self.assertIn("No Concepts match", empty_text)
        self.assertNotIn("New Concept", empty_text)
        self.assertEqual(page.locator("#prks-concept-rows [data-research-search-clear]").count(), 1)
        self.assertEqual(seen, [], "typing into research-index search must not hit the network")

        page.locator("#prks-concept-rows [data-research-search-clear]").click()
        self.assertEqual(search.input_value(), "")
        page.wait_for_function(
            "(n) => document.querySelectorAll('#prks-concept-rows .prks-research-row').length === n",
            arg=ids["totalCount"],
        )

    def test_concept_index_truly_empty_state_exposes_create_action(self):
        server, page, _collector = self._start_app()
        work_a = server.ids["work_a"]
        # seed_library's own research note creates one Concept via [[concept:...]] markup;
        # clear that reference first, then delete it, so the index is genuinely empty
        # rather than search-empty.
        page.evaluate(
            """async (workId) => {
                await prksRequest('/api/works/' + workId, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ text_content: 'No concept markup here.' }),
                });
                const rows = await (await fetch('/api/concepts')).json();
                await Promise.all(rows.map(r => prksRequest('/api/concepts/' + r.id, { method: 'DELETE' })));
            }""",
            arg=work_a,
        )
        page.evaluate("() => window.prksNavigate('#/concepts')")
        page.wait_for_function("() => location.hash === '#/concepts'")
        page.locator("h2.prks-page-title", has_text="Concepts").wait_for()
        self.assertEqual(page.locator("#prks-concept-search").count(), 0)
        self.assertIn("No Concepts yet.", page.locator("#prks-concept-rows").inner_text())
        page.locator("#prks-concept-new-empty").click()
        page.locator("#prks-modal-confirm .prks-modal-prompt__input").fill("Ideology")
        page.locator("#prks-modal-confirm-ok").click()
        page.wait_for_function("() => location.hash.indexOf('#/concepts/') === 0")
        page.locator("h2.prks-page-title", has_text="Ideology").wait_for()

    def test_argument_index_search_respects_kind_filter(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.evaluate(
            """() => prksRequest('/api/arguments', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'Marx on alienation', kind: 'stance' }),
            })"""
        )
        page.evaluate("() => window.prksNavigate('#/arguments?kind=stance')")
        page.wait_for_function("() => location.hash === '#/arguments?kind=stance'")
        page.locator("[data-prks-argument-rows] .prks-research-row").first.wait_for()
        search = page.locator("#prks-argument-search")

        search.fill("Marx")
        page.wait_for_function(
            "() => document.querySelectorAll('[data-prks-argument-rows] .prks-research-row').length === 1"
        )
        self.assertIn("Marx on alienation", page.locator("[data-prks-argument-rows]").inner_text())

        # An Argument name must not surface while the Stances kind filter is active.
        search.fill("Unrelated Argument")
        page.wait_for_function(
            "() => document.querySelectorAll('[data-prks-argument-rows] .prks-research-row').length === 0"
        )

        search.fill("")
        page.wait_for_function("() => location.hash === '#/arguments?kind=stance'")
        page.wait_for_function(
            "() => document.querySelectorAll('[data-prks-argument-rows] .prks-research-row').length === 1"
        )

    def test_concept_detail_sections_and_relationship_navigation(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        work_a = server.ids["work_a"]
        ids = page.evaluate(
            """async () => {
                const rows = await (await fetch('/api/concepts')).json();
                const culture = rows.find(r => r.name === 'Culture');
                const philosophy = rows.find(r => r.name === 'Philosophy');
                await prksRequest('/api/concepts/' + culture.id, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ description: 'Adorno and Horkheimer coinage.' }),
                });
                await prksRequest('/api/concepts/' + philosophy.id + '/parents', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ parent_ids: [culture.id] }),
                });
                return { cultureId: culture.id, philosophyId: philosophy.id };
            }"""
        )
        page.evaluate("(id) => window.prksNavigate('#/concepts/' + id)", arg=ids["cultureId"])
        page.wait_for_function("() => location.hash.indexOf('#/concepts/') === 0")
        page.locator("h2.prks-page-title", has_text="Culture").wait_for()

        for heading in (
            "Definition",
            "Search keys / aliases",
            "Parent concepts",
            "Subconcepts",
            "Mentioned in research notes",
        ):
            page.locator(".research-entity__section h3", has_text=heading).wait_for()
        self.assertIn("Adorno and Horkheimer coinage.", page.locator(".research-entity").inner_text())

        # Subconcept row (Philosophy) is a real link back to #/concepts/<id>.
        child_row = page.locator(".research-entity__section a.prks-research-row", has_text="Philosophy")
        child_row.wait_for()
        self.assertEqual(child_row.get_attribute("href"), "#/concepts/" + ids["philosophyId"])
        child_row.click()
        page.wait_for_function("() => location.hash.indexOf('#/concepts/') === 0")
        page.locator("h2.prks-page-title", has_text="Philosophy").wait_for()

        # Parent row (Culture) is a real link back.
        parent_row = page.locator(".research-entity__section a.prks-research-row", has_text="Culture")
        parent_row.wait_for()
        self.assertEqual(parent_row.get_attribute("href"), "#/concepts/" + ids["cultureId"])
        parent_row.click()
        page.wait_for_function("() => location.hash.indexOf('#/concepts/') === 0")
        page.locator("h2.prks-page-title", has_text="Culture").wait_for()

        # Mention row links to the Work that mentions this Concept.
        mention_link = page.locator("a.research-entity__mention-title")
        mention_link.first.wait_for()
        self.assertEqual(mention_link.first.get_attribute("href"), "#/works/" + work_a)



    def test_header_actions_remain_reachable(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        concept_id = page.evaluate(
            """async () => {
                const rows = await (await fetch('/api/concepts')).json();
                return rows[0] && rows[0].id;
            }"""
        )
        page.evaluate("(id) => window.prksNavigate('#/concepts/' + id)", arg=concept_id)
        page.wait_for_function("() => location.hash.indexOf('#/concepts/') === 0")
        for sel in ("#prks-concept-view-graph", "#prks-concept-rename", "#prks-concept-delete"):
            self.assertTrue(page.locator(sel).is_visible(), sel)
        self.assertTrue(page.locator("#prks-concept-delete").is_enabled())

        argument_id = server.ids["argument"]
        page.evaluate("(id) => window.prksNavigate('#/arguments/' + id)", arg=argument_id)
        page.wait_for_function("() => location.hash.indexOf('#/arguments/') === 0")
        for sel in ("#prks-arg-view-graph", "#prks-arg-edit", "#prks-arg-response", "#prks-arg-delete"):
            self.assertTrue(page.locator(sel).is_visible(), sel)
        self.assertTrue(page.locator("#prks-arg-delete").is_enabled())

    def test_clear_search_survives_same_index_rerender(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        concept_id = page.evaluate(
            """async () => {
                const rows = await (await fetch('/api/concepts')).json();
                return rows[0] && rows[0].id;
            }"""
        )
        page.evaluate("() => window.prksNavigate('#/concepts')")
        page.wait_for_function("() => location.hash === '#/concepts'")
        total = page.evaluate(
            "() => document.querySelectorAll('#prks-concept-rows .prks-research-row').length"
        )

        search = page.locator("#prks-concept-search")
        search.fill("zzz-first-nonexistent")
        page.wait_for_function(
            "() => document.querySelectorAll('#prks-concept-rows .prks-research-row').length === 0"
        )
        page.locator("#prks-concept-rows [data-research-search-clear]").click()
        page.wait_for_function(
            "(n) => document.querySelectorAll('#prks-concept-rows .prks-research-row').length === n",
            arg=total,
        )

        # Navigate away and back within the same TabContext: #/concepts rerenders into the
        # same persistent ctx.root, replacing the input/apply() an earlier render's Clear
        # listener may have closed over.
        page.evaluate("(id) => window.prksNavigate('#/concepts/' + id)", arg=concept_id)
        page.wait_for_function("() => location.hash.indexOf('#/concepts/') === 0")
        page.evaluate("() => window.prksNavigate('#/concepts')")
        page.wait_for_function("() => location.hash === '#/concepts'")

        search2 = page.locator("#prks-concept-search")
        search2.fill("zzz-second-nonexistent")
        page.wait_for_function(
            "() => document.querySelectorAll('#prks-concept-rows .prks-research-row').length === 0"
        )
        page.locator("#prks-concept-rows [data-research-search-clear]").click()

        self.assertEqual(search2.input_value(), "")
        page.wait_for_function(
            "(n) => document.querySelectorAll('#prks-concept-rows .prks-research-row').length === n",
            arg=total,
        )
        self.assertEqual(
            page.evaluate("() => document.activeElement && document.activeElement.id"),
            "prks-concept-search",
        )

    def test_clear_search_across_indexes_targets_current_input(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        sequence = [
            ("#/concepts", "prks-concept-search", "#prks-concept-rows"),
            ("#/positions", "prks-position-search", "#prks-position-rows"),
            ("#/arguments", "prks-argument-search", "[data-prks-argument-rows]"),
        ]
        for hash_route, input_id, rows_host in sequence:
            page.evaluate("(h) => window.prksNavigate(h)", arg=hash_route)
            page.wait_for_function("(h) => location.hash === h", arg=hash_route)
            page.locator(rows_host + " .prks-research-row").first.wait_for()
            total = page.evaluate(
                "(sel) => document.querySelectorAll(sel + ' .prks-research-row').length",
                arg=rows_host,
            )
            search = page.locator("#" + input_id)
            search.fill("zzz-nonexistent-query")
            page.wait_for_function(
                "(sel) => document.querySelectorAll(sel + ' .prks-research-row').length === 0",
                arg=rows_host,
            )
            page.locator(rows_host + " [data-research-search-clear]").click()
            self.assertEqual(search.input_value(), "", hash_route)
            page.wait_for_function(
                "(a) => document.querySelectorAll(a.sel + ' .prks-research-row').length === a.n",
                arg={"sel": rows_host, "n": total},
            )
            self.assertEqual(
                page.evaluate("() => document.activeElement && document.activeElement.id"),
                input_id,
                hash_route,
            )

    def test_argument_filtered_search_empty_is_kind_aware(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.evaluate(
            """() => prksRequest('/api/arguments', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'A real stance', kind: 'stance' }),
            })"""
        )
        page.evaluate("() => window.prksNavigate('#/arguments?kind=stance')")
        page.wait_for_function("() => location.hash === '#/arguments?kind=stance'")
        page.locator("[data-prks-argument-rows] .prks-research-row").first.wait_for()
        search = page.locator("#prks-argument-search")

        search.fill("zzz-nonexistent")
        page.wait_for_function(
            "() => document.querySelectorAll('[data-prks-argument-rows] .prks-research-row').length === 0"
        )
        empty_text = page.locator("[data-prks-argument-rows]").inner_text()
        self.assertIn("No Stances match", empty_text)
        self.assertNotIn("No Arguments or Stances match", empty_text)

        page.locator("[data-prks-argument-rows] [data-research-search-clear]").click()
        page.wait_for_function(
            "() => document.querySelectorAll('[data-prks-argument-rows] .prks-research-row').length === 1"
        )
        self.assertEqual(page.evaluate("() => location.hash"), "#/arguments?kind=stance")
        self.assertEqual(
            page.evaluate("() => document.activeElement && document.activeElement.id"),
            "prks-argument-search",
        )


class ResearchPickerTests(_BrowserE2E):
    def test_insert_concept_and_argument_pickers(self):
        server, page, _collector = self._start_app()
        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector(".editor-toolbar button.prks-insert-concept")
        page.evaluate(
            """() => {
                localStorage.setItem('prks-theme', 'dark');
                document.documentElement.setAttribute('data-theme', 'dark');
            }"""
        )
        page.locator(".editor-toolbar button.prks-insert-concept").click()
        page.wait_for_selector("#prks-research-picker .prks-dialog")
        q = page.locator("#prks-research-picker input.prks-input")
        self.assertTrue(q.count() >= 1)
        bg = page.evaluate(
            """() => {
                const el = document.querySelector('#prks-research-picker input.prks-input');
                return el ? getComputedStyle(el).backgroundColor : '';
            }"""
        )
        self.assertNotEqual(bg, "rgb(255, 255, 255)")
        self.assertNotEqual(bg, "rgba(0, 0, 0, 0)")
        q.fill("E2E")
        picker = page.locator("#prks-research-picker")
        picker.get_by_role("button", name="Clear search").click()
        self.assertEqual(q.input_value(), "")
        self.assertTrue(q.evaluate("el => document.activeElement === el"))
        q.fill("E2E")
        q.press("ArrowDown")
        self.assertTrue(picker.locator(".prks-research-picker__default").evaluate("el => document.activeElement === el"))
        page.keyboard.press("ArrowUp")
        self.assertTrue(q.evaluate("el => document.activeElement === el"))
        q.press("Enter")
        page.wait_for_function("() => !document.getElementById('prks-research-picker')")
        saved = page.evaluate("() => { const ed = %s; return ed && ed.value && ed.value(); }" % _FOCUSED_WORK_NOTES)
        self.assertIn("[[concept:", saved)
        page.locator(".editor-toolbar button.prks-insert-argument").click()
        page.wait_for_selector("#prks-research-picker .prks-dialog")
        # A short phone viewport should leave the query visible and both
        # creation choices separately tappable, even for a wrapped label.
        viewport = page.viewport_size
        page.set_viewport_size({"width": 320, "height": 360})
        q.fill("A long name for a new argument about coastal water levels and habitats")
        create_rows = page.locator("#prks-research-picker [data-create]")
        self.assertEqual(create_rows.count(), 2)
        self.assertTrue(create_rows.evaluate_all("""rows => rows.every(row =>
            row.offsetHeight >= 44 && row.scrollHeight <= row.clientHeight + 1 &&
            row.scrollWidth <= row.clientWidth + 1
        )"""))
        create_rows.last.scroll_into_view_if_needed()
        self.assertTrue(q.evaluate("""input => {
            const box = input.getBoundingClientRect()
            return box.top >= 0 && box.bottom <= window.innerHeight
        }"""))
        if viewport:
            page.set_viewport_size(viewport)
        page.locator("#prks-research-picker input.prks-input").fill("E2E Picker Argument")
        page.locator("#prks-research-picker [data-create='argument']").click()
        page.wait_for_function("() => !document.getElementById('prks-research-picker')")
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const wn = ctx && ctx.getResource ? ctx.getResource('workNotes') : null;
                const v = wn && wn.editor && wn.editor.value ? wn.editor.value() : '';
                return v && v.indexOf('[[argument:') !== -1 && v.indexOf('E2E Picker Argument') !== -1;
            }"""
        )
        page.locator(".editor-toolbar button.prks-insert-argument").click()
        page.wait_for_selector("#prks-research-picker")
        page.locator("#prks-research-picker input.prks-input").fill("E2E Search Created Stance")
        self.assertGreaterEqual(page.locator("#prks-research-picker [data-create='stance']").count(), 1)
        self.assertEqual(page.locator("#prks-research-picker [data-new]").count(), 0)
        page.locator("#prks-research-picker [data-create='stance']").click()
        page.wait_for_function("() => !document.getElementById('prks-research-picker')")
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const wn = ctx && ctx.getResource ? ctx.getResource('workNotes') : null;
                const v = wn && wn.editor && wn.editor.value ? wn.editor.value() : '';
                return v && v.indexOf('E2E Search Created Stance') !== -1;
            }"""
        )
        page.keyboard.press("Escape")


def _wait_pdf_annotation_gates_idle(page, timeout=20000):
    """Wait until no mounted PDF holds the catch-up/materialization gate.

    Coherent catch-up may still be projecting after Make Main / mount; its
    `/annotations-snapshot` GETs must not be attributed to a later close.
    """
    page.wait_for_function(
        """() => {
            const snap = window.prksTabContextDebugSnapshot && window.prksTabContextDebugSnapshot();
            const rows = (snap && snap.contexts) || [];
            for (const row of rows) {
                if (!row || !row.mounted) continue;
                const ctx = window.prksGetTabContext && window.prksGetTabContext(row.tabId);
                const pdf = ctx && ctx.getResource && ctx.getResource('pdf');
                if (pdf && pdf._annotationMaterializing) return false;
            }
            return true;
        }""",
        timeout=timeout,
    )


def _url_is_entity_detail_get(url, entity_path):
    """True when url is the entity detail GET, not a sub-resource.

    `/api/works/:id/annotations-snapshot` (and metadata-state, opened, …)
    must not count as remounting the Work leaf.
    """
    path = urlparse(url).path.rstrip("/")
    want = entity_path.rstrip("/")
    return path == want


def _open_details_drawer_if_tiled(page):
    tiled = page.evaluate("() => !!document.querySelector('.app-container--tiled')")
    open_ = page.evaluate("() => document.body.classList.contains('prks-right-panel-open')")
    if tiled and not open_:
        page.locator("#prks-mobile-details-btn").click()
        page.wait_for_function("() => document.body.classList.contains('prks-right-panel-open')")


def _open_focused_pdf_annotation_drawer(page):
    """Open the focused pane's overlay from its PDF toolbar.

    Persistence tests read `.annotation-row` from this drawer, so losing the
    focused pane or its PDF toolbar must fail these tests.
    """
    tab_id = page.evaluate(
        """() => {
            const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
            return ctx && ctx.tabId != null ? String(ctx.tabId) : '';
        }"""
    )
    if not tab_id:
        raise AssertionError("PDF annotation test lost its focused pane")
    button = page.locator(
        '.prks-tab-root[data-prks-tab-id="%s"] [data-prks-role="pdf-viewer"] [aria-label="Annotations"]'
        % tab_id
    )
    # This helper is used by the PDF annotation persistence regressions.
    # Silently returning when the focused viewer toolbar disappears lets
    # those tests pass against an unrelated/right-panel annotation list.
    button.first.wait_for(state="visible", timeout=15000)
    if button.first.get_attribute("aria-pressed") != "true":
        button.first.click()
    page.wait_for_selector(
        '.prks-tab-root[data-prks-tab-id="%s"] [data-prks-role="pdf-annotation-drawer"]' % tab_id
    )


def _wait_annotation_list_rendered(page, expected_rows):
    """Wait until the focused pane's overlay has published the annotation list.

    Opening the drawer paints an empty session before
    `renderAnnotationFallbackList` publishes the list. `data-prks-list-published`
    is set only after that publication, on both the empty and populated paths.

    Same missing-wait pattern as #10 / #64: assert after the settle signal, not
    after markup existence alone.
    """
    page.wait_for_function(
        """(expected) => {
            const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
            const root = ctx && ctx.root;
            if (!root || typeof root.querySelector !== 'function') return false;
            const drawer = root.querySelector('[data-prks-role="pdf-annotation-drawer"]');
            if (!drawer || drawer.getAttribute('data-prks-list-published') !== 'true') return false;
            if (!drawer.querySelector('.annotation-list-status')) return false;
            return drawer.querySelectorAll('.annotation-row').length === expected;
        }""",
        arg=expected_rows,
    )


def _sync_success_at(page):
    return int(
        page.evaluate(
            "() => { const pdf = %s; return (pdf && pdf.syncState && pdf.syncState.lastSuccessAt) || 0; }"
            % _FOCUSED_PDF
        )
        or 0
    )


def _viewer_annotation_count(page):
    return int(
        page.evaluate(
            """() => {
                const v = %s;
                if (!v || typeof v.getAnnotations !== 'function') return 0;
                return (v.getAnnotations() || []).length;
            }"""
            % _FOCUSED_VIEWER
        )
        or 0
    )


def _pdf_text_band_fractions(first_word=0, last_word=2):
    """Selectable-text location on the seeded minimal.pdf, as fractions of page size.

    Words ``first_word``..``last_word`` (one line): 0..2 "Hello page one",
    3..6 "Selectable PRKS fixture text.". PyMuPDF uses a top-left origin
    matching the rendered page image.
    """
    import pymupdf as fitz

    doc = fitz.open(str(MINIMAL_PDF))
    try:
        page = doc[0]
        words = page.get_text("words")
        if len(words) < 2:
            raise AssertionError("seeded PDF has no selectable words")
        pw, ph = float(page.rect.width), float(page.rect.height)
        x0, y0, _x1, y1 = words[first_word][:4]
        x1 = words[min(last_word, len(words) - 1)][2]
        return {
            "fx0": float(x0) / pw,
            "fx1": min(0.95, float(x1) / pw + 0.04),
            "fy": ((float(y0) + float(y1)) / 2.0) / ph,
        }
    finally:
        doc.close()


def _pdf_selection_geometry(page, band=None):
    """Viewport coordinates for a real-mouse drag across rendered PDF text."""
    band = band or _pdf_text_band_fractions()
    page.evaluate(
        """(band) => {
            const viewer = document.querySelector('[data-prks-role="pdf-viewer"]');
            const pageEl = viewer && viewer.querySelector('.prks-pdf-page');
            const vp = viewer && viewer.querySelector('.prks-pdf-viewport');
            if (!pageEl || !vp) return;
            const hr = pageEl.getBoundingClientRect();
            const vr = vp.getBoundingClientRect();
            const deltaY = hr.top + hr.height * band.fy - (vr.top + vr.height * 0.35);
            viewer.querySelector('.prks-pdf-stage-view').dispatchEvent(new WheelEvent('wheel', {
                deltaY,
                bubbles: true,
                cancelable: true,
                clientX: vr.left + vr.width / 2,
                clientY: vr.top + vr.height / 2,
            }));
        }""",
        band,
    )
    page.wait_for_function(
        """(band) => {
            const viewer = document.querySelector('[data-prks-role="pdf-viewer"]');
            const pageEl = viewer && viewer.querySelector('.prks-pdf-page');
            const vp = viewer && viewer.querySelector('.prks-pdf-viewport');
            if (!pageEl || !vp) return false;
            const hr = pageEl.getBoundingClientRect();
            const vr = vp.getBoundingClientRect();
            const y = hr.top + hr.height * band.fy;
            return y >= vr.top + 8 && y <= vr.bottom - 8;
        }""",
        arg=band,
        timeout=5000,
    )
    geo = page.evaluate(
        """(band) => {
            const viewer = document.querySelector('[data-prks-role="pdf-viewer"]');
            const pageEl = viewer && viewer.querySelector('.prks-pdf-page');
            if (!viewer || !pageEl) return { error: 'missing page' };
            const vp = viewer.querySelector('.prks-pdf-viewport') || viewer;
            const hr = pageEl.getBoundingClientRect();
            const vr = vp.getBoundingClientRect();
            const clampX = (x) => Math.min(Math.max(x, vr.left + 6), vr.right - 6);
            const clampY = (y) => Math.min(Math.max(y, vr.top + 6), vr.bottom - 6);
            const sx = clampX(hr.left + hr.width * band.fx0);
            const ex = clampX(hr.left + hr.width * band.fx1);
            const y = clampY(hr.top + hr.height * band.fy);
            return {
                sx: sx,
                sy: y,
                ex: ex,
                ey: y,
                source: 'pdf-text-band',
                band: band,
                host: { x: hr.x, y: hr.y, w: hr.width, h: hr.height },
                viewport: { x: vr.x, y: vr.y, w: vr.width, h: vr.height },
            };
        }""",
        band,
    )
    if not geo or geo.get("error"):
        raise AssertionError("could not measure PDF text selection geometry: %s" % geo)
    if abs(geo["ex"] - geo["sx"]) < 20:
        raise AssertionError("PDF selection drag is too short: %s" % geo)
    return geo


def _commit_pdf_highlight(page, band=None):
    """Pointer mode → real mouse text selection → selection popup Highlight."""
    _wait_pdf_viewer(page)
    pointer = page.locator('[data-prks-role="pdf-viewer"] .prks-pdf-toolbar [aria-label="Pointer"]')
    pointer.wait_for(state="visible")
    pointer.click()
    page.wait_for_function(
        """() => {
            const b = document.querySelector('[data-prks-role="pdf-viewer"] .prks-pdf-toolbar [aria-label="Pointer"]');
            return b && b.getAttribute('aria-pressed') === 'true';
        }"""
    )
    before = _viewer_annotation_ids(page)
    geo = _pdf_selection_geometry(page, band)
    page.mouse.move(geo["sx"], geo["sy"])
    page.mouse.down()
    page.mouse.move(geo["ex"], geo["ey"], steps=12)
    page.mouse.up()
    page.wait_for_timeout(400)
    popup = page.locator(".prks-pdf-selection-popup")
    try:
        popup.wait_for(state="visible", timeout=8000)
    except Exception as exc:
        raise AssertionError(
            "selection popup did not appear after mouse text selection: %s" % geo
        ) from exc
    highlight = popup.locator("[aria-label='Highlight']")
    highlight.wait_for(state="visible")
    highlight.click()
    # The viewer selects the new highlight once the engine holds it; a test
    # that closes its popup before then would see it open again.
    page.wait_for_function(
        """(known) => {
            const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
            const pdf = ctx && ctx.getResource ? ctx.getResource('pdf') : null;
            const v = pdf && pdf.viewer;
            if (!(v && v.getAnnotations && v.getAnnotations().length > known.length)) return false;
            const anchor = ctx.root.querySelector('[data-prks-role="pdf-annotation-anchor"]');
            return !!anchor && !known.includes(anchor.getAttribute('data-prks-annotation-id'));
        }""",
        arg=before,
        timeout=10000,
    )


class PdfPersistenceTests(_BrowserE2E):
    def test_highlight_persists_through_handshake_reload_and_delete(self):
        server, page, collector = self._start_app()
        work_id = server.ids["work_a"]
        page.on("dialog", lambda dialog: dialog.accept())
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        collector.reset_handshake()
        since = _sync_success_at(page)
        _commit_pdf_highlight(page)
        _open_focused_pdf_annotation_drawer(page)
        _wait_annotation_list_rendered(page, 1)
        collector.wait_pdf_handshake(page, since_ms=since)
        page.reload(wait_until="domcontentloaded")
        self.assertIn(work_id, page.evaluate("() => location.hash"))
        _wait_pdf_viewer(page)
        _open_focused_pdf_annotation_drawer(page)
        _wait_annotation_list_rendered(page, 1)
        page.locator(".annotation-row__jump").first.click()
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const pdf = ctx && ctx.getResource ? ctx.getResource('pdf') : null;
                const v = pdf && pdf.viewer;
                if (!v || typeof v.getSelectedAnnotation !== 'function') return true;
                return !!v.getSelectedAnnotation();
            }"""
        )
        collector.reset_handshake()
        since_delete = _sync_success_at(page)
        page.locator(".annotation-row__delete").first.click()
        page.locator("#prks-modal-confirm-ok").click()
        _wait_annotation_list_rendered(page, 0)
        collector.wait_pdf_handshake(page, since_ms=since_delete)
        page.reload(wait_until="domcontentloaded")
        self.assertIn(work_id, page.evaluate("() => location.hash"))
        _wait_pdf_viewer(page)
        _open_focused_pdf_annotation_drawer(page)
        # A reload starts this list empty, so asserting zero before the render
        # would also pass if the delete had NOT persisted and the row were
        # still on its way back. Wait for the render that read persisted state.
        _wait_annotation_list_rendered(page, 0)
        self.assertEqual(page.locator(".annotation-row").count(), 0)

    def test_annotation_delete_confirm_preserves_owner_across_focus_change(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]

        # Create the highlight before introducing a second PDF tile -- with two
        # PDF viewers visible at once, [data-prks-role="pdf-viewer"] is ambiguous.
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _commit_pdf_highlight(page)
        _open_focused_pdf_annotation_drawer(page)
        _wait_annotation_list_rendered(page, 1)
        self.assertEqual(page.locator(".annotation-row").count(), 1)

        page.evaluate("""(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""", arg=work_b)
        page.wait_for_function("() => document.querySelectorAll('.work-detail').length === 2")
        ids = _workspace_ids(page)
        _wait_pdf_tab(page, ids["mainTabId"])
        _wait_pdf_tab(page, ids["secondaryTabId"])

        page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=ids["mainTabId"])
        page.wait_for_function(
            "id => window.prksWorkspaceSnapshot().focusedTabId === id",
            arg=ids["mainTabId"],
        )
        page.wait_for_function(
            "id => document.getElementById('panel-content').dataset.prksOwnerTabId === id",
            arg=ids["mainTabId"],
        )
        _open_focused_pdf_annotation_drawer(page)
        _wait_annotation_list_rendered(page, 1)

        page.locator(".annotation-row__delete").first.click()
        page.wait_for_selector("#prks-modal-confirm:not(.hidden)")
        self.assertIn("Delete annotation?", page.locator("#prks-modal-confirm-title").inner_text())

        # Focus Work B while the delete confirmation is still open and unanswered --
        # the eventual confirm must still resolve against Work A, not whatever is focused now.
        page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=ids["secondaryTabId"])
        page.wait_for_function(
            "id => window.prksWorkspaceSnapshot().focusedTabId === id",
            arg=ids["secondaryTabId"],
        )
        page.wait_for_function(
            "id => document.getElementById('panel-content').dataset.prksOwnerTabId === id",
            arg=ids["secondaryTabId"],
        )
        b_before = page.locator("#panel-content").inner_html()
        self.assertIn(WORK_B_TITLE, b_before)

        page.locator("#prks-modal-confirm-ok").click()
        page.wait_for_function(
            """id => {
                const ctx = window.prksGetTabContext(id);
                const pdf = ctx && ctx.getResource ? ctx.getResource('pdf') : null;
                const v = pdf && pdf.viewer;
                return !!(v && v.getAnnotations && v.getAnnotations().length === 0);
            }""",
            arg=ids["mainTabId"],
        )

        # Work B's panel must be untouched by A's confirmed delete.
        self.assertEqual(
            page.evaluate("() => document.getElementById('panel-content').dataset.prksOwnerTabId"),
            ids["secondaryTabId"],
        )
        b_after = page.locator("#panel-content").inner_html()
        self.assertIn(WORK_B_TITLE, b_after)
        self.assertNotIn(WORK_A_TITLE, b_after)

        # Refocus Work A: the deletion actually landed there, no stale row remains.
        page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=ids["mainTabId"])
        page.wait_for_function(
            "id => window.prksWorkspaceSnapshot().focusedTabId === id",
            arg=ids["mainTabId"],
        )
        page.wait_for_function(
            "id => document.getElementById('panel-content').dataset.prksOwnerTabId === id",
            arg=ids["mainTabId"],
        )
        _open_focused_pdf_annotation_drawer(page)
        # The overlay belongs to Work A's pane. Work B's drawer stays closed,
        # so the page-wide row count is the same claim as the focused drawer.
        _wait_annotation_list_rendered(page, 0)
        self.assertEqual(page.locator(".annotation-row").count(), 0)

    def test_a_snapshot_read_during_a_pending_delete_keeps_the_row_off_the_list(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_server_annotation(page, work_id, ann_id)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _close_annotation_popup(page)
        _commit_pdf_highlight(page, _pdf_text_band_fractions(3, 6))
        other_id = [i for i in _viewer_annotation_ids(page) if i != ann_id][0]
        _wait_server_annotation(page, work_id, other_id)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _close_annotation_popup(page)
        _open_focused_pdf_annotation_drawer(page)
        _wait_annotation_list_rendered(page, 2)

        held = []

        def hold_sync(route):
            held.append(route)

        _wait_queue_drained(page)
        page.route("**/api/sync/operations", hold_sync)
        try:
            page.locator(
                '.annotation-row[data-ann-id="%s"] .annotation-row__delete' % ann_id
            ).click()
            page.wait_for_selector("#prks-modal-confirm:not(.hidden)")
            page.locator("#prks-modal-confirm-ok").click()
            _wait_annotation_list_rendered(page, 1)
            wait_for_async(
                page,
                """(annId) => prksSync.store.listOperations().then(rows => rows.some(
                    r => r && r.operation === 'DELETE_PDF_ANNOTATION'
                        && r.payload && r.payload.annotation_id === annId))""",
                arg=ann_id,
            )
            self.assertIsNotNone(_server_annotation(page, work_id, ann_id))
            page.evaluate(
                """(annId) => {
                    const root = window.prksGetFocusedTabContext().root;
                    const drawer = root.querySelector('[data-prks-role="pdf-annotation-drawer"]');
                    window.__prksDeletedRowListed = false;
                    new MutationObserver(() => {
                        if (drawer.querySelector('.annotation-row[data-ann-id="' + annId + '"]')) {
                            window.__prksDeletedRowListed = true;
                        }
                    }).observe(drawer, { childList: true, subtree: true });
                }""",
                ann_id,
            )
            # The server still holds the row, so the catch-up snapshot lists it.
            with page.expect_response(
                lambda response: (
                    urlparse(response.url).path == "/api/works/%s/annotations-snapshot" % work_id
                    and response.status == 200
                ),
            ):
                page.evaluate("() => window.prksSync.changed()")
            _wait_pdf_annotation_gates_idle(page)
            _wait_annotation_list_rendered(page, 1)
            self.assertFalse(page.evaluate("() => window.__prksDeletedRowListed"))
            self.assertEqual(
                page.locator(".annotation-row").first.get_attribute("data-ann-id"), other_id
            )

            # The pending delete hides the row but leaves it acknowledged, so
            # the next write takes its base from server state only.
            _save_annotation_comment(page, other_id, "edited while a delete is pending")
            _close_annotation_popup(page)
            wait_for_async(
                page,
                """(annId) => prksSync.store.listOperations().then(rows => rows.some(
                    r => r && r.operation === 'SET_PDF_ANNOTATION'
                        && r.payload && r.payload.annotation_id === annId))""",
                arg=other_id,
            )
            recorded = page.evaluate(
                """async ([annId, otherId]) => {
                    const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                    const rows = await prksSync.store.listOperations();
                    const set = rows.find(r => r && r.operation === 'SET_PDF_ANNOTATION'
                        && r.payload && r.payload.annotation_id === otherId);
                    const state = (pdf.annotationState && pdf.annotationState.annotations) || [];
                    const acked = state.find(r => r && String(r.annotation_id) === otherId);
                    const cache = (pdf.annotationCache && pdf.annotationCache.items) || [];
                    const cachedOther = cache.find(a => a && String(a.id) === otherId) || {};
                    const custom = cachedOther.custom || {};
                    return {
                        base: set.base_revision,
                        acknowledgedRevision: acked ? acked.revision : null,
                        cacheIds: cache.map(a => String(a && a.id)).sort(),
                        cachedComments: [cachedOther.contents || null, custom.prksComment || null],
                        stillDeleting: rows.some(r => r && r.operation === 'DELETE_PDF_ANNOTATION'
                            && r.payload && r.payload.annotation_id === annId),
                    };
                }""",
                [ann_id, other_id],
            )
            self.assertTrue(recorded["stillDeleting"])
            self.assertIsNotNone(recorded["acknowledgedRevision"])
            self.assertEqual(recorded["base"], recorded["acknowledgedRevision"])
            self.assertEqual(recorded["cacheIds"], sorted([ann_id, other_id]))
            self.assertNotIn("edited while a delete is pending", recorded["cachedComments"])
            _wait_annotation_list_rendered(page, 1)
        finally:
            for route in held:
                route.continue_()
            page.unroute("**/api/sync/operations", hold_sync)
        _wait_pdf_annotation_ops_drained(page, work_id)
        self.assertIsNone(_server_annotation(page, work_id, ann_id))
        self.assertEqual(
            _server_annotation(page, work_id, other_id)["prksComment"],
            "edited while a delete is pending",
        )

    def test_annotation_delete_confirm_cancel_does_not_delete(self):
        _server, page, _collector = self._start_app()
        _open_work_from_home(page, WORK_A_TITLE)
        _commit_pdf_highlight(page)
        _open_focused_pdf_annotation_drawer(page)
        _wait_annotation_list_rendered(page, 1)

        page.locator(".annotation-row__delete").first.click()
        page.wait_for_selector("#prks-modal-confirm:not(.hidden)")
        page.locator("#prks-modal-confirm-cancel").click()
        page.wait_for_selector("#prks-modal-confirm", state="hidden")
        # Cancel expects no repaint; the pre-cancel render already settled at 1.
        self.assertEqual(page.locator(".annotation-row").count(), 1)
        # Cancel restores focus to the Delete button that opened the dialog.
        page.wait_for_function(
            "() => document.activeElement && document.activeElement.classList.contains('annotation-row__delete')"
        )

    def test_annotation_copy_link_reports_clipboard_success_and_failure(self):
        _server, page, _collector = self._start_app()
        _open_work_from_home(page, WORK_A_TITLE)
        _commit_pdf_highlight(page)
        _open_focused_pdf_annotation_drawer(page)
        _wait_annotation_list_rendered(page, 1)

        page.evaluate(
            """() => {
                window.__prksClipboardFail = false;
                navigator.clipboard.writeText = (text) => {
                    window.__prksLastClipboardText = text;
                    if (window.__prksClipboardFail) return Promise.reject(new Error('stub-denied'));
                    return Promise.resolve();
                };
                const origExec = document.execCommand.bind(document);
                document.execCommand = (cmd, ...rest) => {
                    if (cmd === 'copy' && window.__prksClipboardFail) return false;
                    return origExec(cmd, ...rest);
                };
            }"""
        )

        row = page.locator(".annotation-row").first
        page.mouse.move(0, 0)
        copy_btn = row.locator(".annotation-row__copy-link")
        self.assertTrue(copy_btn.is_visible(), "Copy link must not depend on hovering the row")
        row.locator(".annotation-row__page-jump").press("Tab")
        self.assertTrue(copy_btn.evaluate("el => el.matches(':focus')"))
        self.assertEqual(copy_btn.inner_text(), "Copy link")

        copy_btn.click()
        page.wait_for_function(
            "() => document.querySelector('.annotation-row__copy-link').textContent === 'Copied'"
        )
        page.wait_for_function(
            "() => document.querySelector('.annotation-row__copy-link').textContent === 'Copy link'",
            timeout=3000,
        )
        self.assertTrue(page.evaluate("() => !!window.__prksLastClipboardText"))

        page.evaluate("() => { window.__prksClipboardFail = true; }")
        row.hover()
        copy_btn.click()
        page.wait_for_function(
            "() => document.querySelector('.annotation-row__copy-link').textContent === 'Copy failed'"
        )
        page.wait_for_function(
            "() => document.querySelector('.annotation-row__copy-link').textContent === 'Copy link'",
            timeout=3000,
        )


def _release_held_routes(held):
    for route in held:
        try:
            route.abort("canceled")
        except Exception:
            try:
                route.fallback()
            except Exception:
                pass


def _continue_held_routes(held):
    for route in list(held):
        try:
            route.continue_()
        except Exception:
            try:
                route.fallback()
            except Exception:
                pass


def _person_group_id_from_hash(page):
    """Parse `#/people/groups/:id` (decoded). Empty when the hash is not a detail route."""
    gid = page.evaluate(
        """() => {
            const m = String(location.hash || '').match(/^#\\/people\\/groups\\/([^/?#]+)/);
            return m ? decodeURIComponent(m[1]) : '';
        }"""
    )
    if not gid:
        raise AssertionError(
            "expected #/people/groups/:id in location.hash, got %r"
            % (page.evaluate("() => location.hash"),)
        )
    return gid


def _wait_person_group_create_settled(page, group_id):
    """Wait until CREATE_PERSON_GROUP is no longer unsettled for this group.

    Matches `pendingCreates` / `unsettled` in person-group-state.js
    (`status !== 'acknowledged'`). While construction is unsettled,
    `acknowledgedGroupBase` returns the create payload at revision 0 and never
    GETs `/sync-state` — so a save-intercept hold would miss.
    """
    wait_for_async(
        page,
        """(gid) => (async () => {
            const ops = typeof prksDurableOperationsOrNone === 'function'
                ? await prksDurableOperationsOrNone() : [];
            return !ops.some(r => r && r.operation === 'CREATE_PERSON_GROUP'
                && r.entity_id === gid && r.status !== 'acknowledged');
        })()""",
        arg=group_id,
        timeout=15000,
        message="CREATE_PERSON_GROUP still unsettled before save intercept",
    )


def _warm_person_group_sync_state(page, group_id):
    """Force a `/sync-state` GET after CREATE settled (route hold must be off).

    Same pattern as the Person profile save hold: warm the revision-base read
    while the route falls through, then arm the hold so the save's next GET is
    the in-flight window under test.
    """
    sync_path = "/api/person-groups/%s/sync-state" % group_id
    with page.expect_response(
        lambda r: (
            r.request.method == "GET"
            and urlparse(r.url).path == sync_path
            # Playwright may surface conditional revalidation as 304 while
            # fetchJsonStrict still resolves the cached entity as OK.
            and (r.ok or r.status == 304)
        ),
        timeout=15000,
    ):
        page.evaluate(
            """async (gid) => {
                const ops = typeof prksDurableOperationsOrNone === 'function'
                    ? await prksDurableOperationsOrNone() : [];
                if (ops.some(r => r && r.operation === 'CREATE_PERSON_GROUP'
                        && r.entity_id === gid && r.status !== 'acknowledged')) {
                    throw new Error(
                        'CREATE_PERSON_GROUP still unsettled during sync-state warm');
                }
                const base = await prksAcknowledgedPersonGroupBase(gid, ops);
                if (!base) {
                    throw new Error('person-group base unavailable during sync-state warm');
                }
            }""",
            arg=group_id,
        )


_WAIT_PDF_DURABLE_JS = """() => {
    const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
    const pdf = ctx && ctx.getResource ? ctx.getResource('pdf') : null;
    return !!(pdf && pdf.mode === 'work' && pdf.annotationBaseReady &&
        pdf.annotationMutationDurable && pdf.annotationMutationAllowed === true &&
        !pdf._annotationMaterializing && !pdf._annotationMaterializationHandoff);
}"""


_PDF_DURABLE_STATE_JS = """() => {
    const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
    const pdf = ctx && ctx.getResource ? ctx.getResource('pdf') : null;
    return pdf && {
        mode: pdf.mode, baseReady: pdf.annotationBaseReady, durable: pdf.annotationMutationDurable,
        allowed: pdf.annotationMutationAllowed, reason: pdf.annotationMutationReason,
        bridgeReady: pdf.annotationDurableBridgeReady, materializing: !!pdf._annotationMaterializing,
        handoff: !!pdf._annotationMaterializationHandoff, catchUpBlocks: !!pdf._annotationCatchUpBlocksMutation,
        online: typeof prksOfflineRuntimeState === 'function' ? prksOfflineRuntimeState() : null,
    };
}"""


def _wait_pdf_annotation_durable(page):
    try:
        page.wait_for_function(_WAIT_PDF_DURABLE_JS, timeout=30000)
    except Exception as exc:
        raise AssertionError(
            "PDF annotations did not become durably editable: %r"
            % (page.evaluate(_PDF_DURABLE_STATE_JS),)
        ) from exc


_PDF_ANNOTATION_OPS_JS = """(workId) => prksSync.store.listOperations().then(rows => rows
    .filter(r => r && r.entity_id === workId && /_PDF_ANNOTATION$/.test(r.operation || ''))
    .map(r => ({operation: r.operation, status: r.status, attempts: r.attempt_count,
                error: r.last_error})))"""


def _wait_pdf_annotation_ops_drained(page, work_id):
    try:
        wait_for_async(
            page,
            "(workId) => (%s)(workId).then(rows => rows.length === 0)" % _PDF_ANNOTATION_OPS_JS,
            arg=work_id,
            timeout=30000,
        )
    except AssertionError as error:
        try:
            left = page.evaluate(
                "(workId) => Promise.race([(%s)(workId), new Promise(resolve =>"
                " setTimeout(() => resolve('the read did not settle'), 5000))])" % _PDF_ANNOTATION_OPS_JS,
                work_id,
            )
        except Exception as read_error:
            left = "the read failed: %s" % (read_error,)
        raise AssertionError("PDF annotation operations still queued: %r" % (left,)) from error


_SERVER_ANNOTATION_JS = """async ([workId, annId]) => {
    const res = await fetch('/api/works/' + workId + '/annotations-snapshot', { cache: 'no-store' });
    const body = await res.json();
    const row = ((body && body.items) || []).find(it => it && String(it.id) === annId) || null;
    if (!row) return null;
    const custom = row.custom && typeof row.custom === 'object' ? row.custom : {};
    return {
        contents: row.contents == null ? null : String(row.contents),
        prksComment: custom.prksComment == null ? null : String(custom.prksComment),
    };
}"""


def _server_annotation(page, work_id, ann_id):
    """The canonical row for one annotation, read straight from the server."""
    return page.evaluate(_SERVER_ANNOTATION_JS, [work_id, ann_id])


# True only for a snapshot the server answered that lists no such annotation.
_SERVER_ANNOTATION_ABSENT_JS = """async ([workId, annId]) => {
    const res = await fetch('/api/works/' + workId + '/annotations-snapshot', { cache: 'no-store' });
    if (!res.ok) return false;
    const body = await res.json();
    if (!body || !Array.isArray(body.items)) return false;
    return !body.items.some(it => it && String(it.id) === annId);
}"""


def _wait_server_annotation_gone(page, work_id, ann_id):
    wait_for_async(
        page,
        "([workId, annId]) => (%s)([workId, annId])" % _SERVER_ANNOTATION_ABSENT_JS,
        arg=[work_id, ann_id],
        timeout=30000,
        message="server kept annotation %s" % ann_id,
    )


def _wait_server_annotation_stored(page, work_id, ann_id):
    wait_for_async(
        page,
        "([workId, annId]) => (%s)([workId, annId]).then(row => !!row)" % _SERVER_ANNOTATION_JS,
        arg=[work_id, ann_id],
        timeout=30000,
        message="server never stored annotation %s" % ann_id,
    )


def _wait_new_viewer_annotation(page, old_id):
    """The one annotation the reader shows, once it is not `old_id`."""
    page.wait_for_function(
        """(old) => {
            const ids = (%s.getAnnotations() || []).map(a => String(a.id));
            return ids.length === 1 && ids[0] !== old;
        }"""
        % _FOCUSED_VIEWER,
        arg=old_id,
        timeout=10000,
    )
    return _only_viewer_annotation_id(page)


def _wait_server_comment(page, work_id, ann_id, text, timeout=30000):
    wait_for_async(
        page,
        """([workId, annId, text]) => (%s)([workId, annId]).then(row =>
            !!row && row.contents === text && row.prksComment === text)"""
        % _SERVER_ANNOTATION_JS,
        arg=[work_id, ann_id, text],
        timeout=timeout,
        message="server never stored comment %r for %s" % (text, ann_id),
    )


def _keep_imported_highlight_unadopted(page):
    """Opening a Work adopts the byte-only markup of the PDF. These tests need
    the imported highlight to have no stored row, so the adoption finds nothing."""
    page.route(
        "**/api/works/*/annotations/adopt",
        lambda route: route.fulfill(
            status=200, content_type="application/json", body='{"adopted_count": 0}'
        ),
    )


def _wait_server_annotation(page, work_id, ann_id, timeout=30000):
    """A new highlight's create is recorded and sent asynchronously."""
    wait_for_async(
        page,
        """([workId, annId]) => (%s)([workId, annId]).then(row => !!row)"""
        % _SERVER_ANNOTATION_JS,
        arg=[work_id, ann_id],
        timeout=timeout,
        message="server never stored annotation %s" % ann_id,
    )


def _wait_pdf_materialized(page, work_id, timeout=30000):
    wait_for_async(
        page,
        """(workId) => fetch('/api/works/' + workId + '/pdf-materialization', { cache: 'no-store' })
            .then(r => r.json()).then(m => !!m && m.stale === false
                && m.canonical_annotation_set_revision > 0)""",
        arg=work_id,
        timeout=timeout,
    )


def _managed_pdf_annotations(page, work_id):
    """Every annotation of page 1 in the managed PDF bytes the server holds, as PyMuPDF reads it.

    Read through the server's own PDF route, so the bytes are the ones the
    store names on either backend (a file under ``pdfs/`` on SQLite, a
    managed object on PostgreSQL).
    """
    import pymupdf

    encoded = page.evaluate(
        """async (workId) => {
            const work = await fetch('/api/works/' + workId, { cache: 'no-store' }).then(r => r.json());
            const res = await fetch(work.file_path, { cache: 'no-store' });
            if (!res.ok) throw new Error('PDF read ' + res.status);
            const bytes = new Uint8Array(await res.arrayBuffer());
            let text = '';
            for (let i = 0; i < bytes.length; i += 0x8000) {
                text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
            }
            return btoa(text);
        }""",
        work_id,
    )
    doc = pymupdf.open(stream=base64.b64decode(encoded), filetype="pdf")
    try:
        return [
            {
                "name": a.info.get("id", ""),
                "content": a.info.get("content", ""),
                "author": a.info.get("title", ""),
                "created": a.info.get("creationDate", ""),
                "flags": a.flags,
                "has_appearance": doc.xref_get_key(a.xref, "AP")[0] != "null",
            }
            for a in doc[0].annots()
        ]
    finally:
        doc.close()


def _managed_pdf_annotation_contents(page, work_id):
    """Every annotation /Contents in the managed PDF bytes the server holds."""
    return [a["content"] for a in _managed_pdf_annotations(page, work_id)]


def _viewer_annotation_ids(page):
    return page.evaluate(
        """() => {
            const v = %s;
            return v ? (v.getAnnotations() || []).map(a => String(a.id)) : [];
        }"""
        % _FOCUSED_VIEWER
    )


def _only_viewer_annotation_id(page):
    ids = _viewer_annotation_ids(page)
    if len(ids) != 1:
        raise AssertionError("expected exactly one viewer annotation, got %r" % (ids,))
    return ids[0]


def _close_annotation_popup(page):
    popup = page.locator('[data-prks-role="pdf-annotation-popup"]')
    if popup.count() and popup.first.is_visible():
        popup.first.get_by_role("button", name="Cancel").click()
        popup.first.wait_for(state="hidden", timeout=15000)
    # Selecting the annotation that is still selected does not reopen it.
    page.evaluate(
        """() => {
            const v = %s;
            if (v && typeof v.deselectAnnotation === 'function') v.deselectAnnotation();
        }"""
        % _FOCUSED_VIEWER
    )


_ANNOTATION_POPUP_STATE_JS = """() => {
    const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
    const pdf = ctx && ctx.getResource ? ctx.getResource('pdf') : null;
    const viewer = pdf && pdf.viewer ? pdf.viewer : null;
    const session = pdf && typeof pdf.readAnnotationPopup === 'function' ? pdf.readAnnotationPopup() : null;
    const shown = (role) => Array.from(document.querySelectorAll('[data-prks-role="' + role + '"]')).map((el) => {
        const box = el.getBoundingClientRect();
        return { id: el.getAttribute('data-prks-annotation-id'), width: Math.round(box.width), height: Math.round(box.height) };
    });
    return {
        annotations: viewer ? (viewer.getAnnotations() || []).map((a) => String(a.id)) : null,
        session: session && { open: session.open, annId: session.annId, epoch: session.epoch },
        gate: pdf && { materializing: !!pdf._annotationMaterializing, handoff: !!pdf._annotationMaterializationHandoff,
                       mutationAllowed: pdf.annotationMutationAllowed, durable: pdf.annotationMutationDurable,
                       mode: pdf.mode },
        popups: shown('pdf-annotation-popup'),
        anchors: shown('pdf-annotation-anchor'),
    };
}"""


def _open_annotation_popup(page, ann_id):
    _close_annotation_popup(page)
    page.evaluate(
        "(annId) => %s.selectAnnotation(annId)" % _FOCUSED_VIEWER,
        arg=ann_id,
    )
    popup = page.locator(
        '[data-prks-role="pdf-annotation-popup"][data-prks-annotation-id="%s"]' % ann_id
    )
    try:
        popup.wait_for(state="visible", timeout=15000)
    except Exception as exc:
        raise AssertionError(
            "the comment popup of annotation %s did not open: %r"
            % (ann_id, page.evaluate(_ANNOTATION_POPUP_STATE_JS))
        ) from exc
    return popup


def _save_annotation_comment(page, ann_id, text):
    popup = _open_annotation_popup(page, ann_id)
    popup.locator('[data-prks-role="pdf-annotation-popup-text"]').fill(text)
    popup.get_by_role("button", name="Save comment").click()


def _popup_comment(page, ann_id):
    popup = _open_annotation_popup(page, ann_id)
    return popup.locator('[data-prks-role="pdf-annotation-popup-text"]').input_value()


def _sync_status_label(page):
    return page.evaluate(
        """() => {
            const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
            const root = ctx && ctx.root;
            const el = root && root.querySelector('.work-annotation-sync-status__label');
            return el ? el.textContent : '';
        }"""
    )


def _wait_local_save_warning_cleared(page):
    """The status indicator repaints asynchronously once a failure settles."""
    page.wait_for_function(
        """() => {
            const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
            const el = ctx && ctx.root && ctx.root.querySelector('.work-annotation-sync-status__label');
            return !!el && el.textContent !== 'Could not save locally';
        }""",
        timeout=15000,
    )


def _pdf_has_pending_sync(page):
    """The unsaved-edit leave guard (``hasPendingSync``) of the focused Work."""
    return page.evaluate(
        """() => {
            const pdf = window.prksGetFocusedTabContext().getResource('pdf');
            return !!(pdf && pdf.hasPendingSync());
        }"""
    )


_MARK_MOUNTED_VIEWER_JS = """() => {
    const ctx = window.prksGetFocusedTabContext();
    const pdf = ctx.getResource('pdf');
    const node = ctx.root.querySelector('[data-prks-role="pdf-viewer"]');
    window.__prksMountedViewer = { viewer: pdf.viewer, node: node,
        docId: pdf.viewer.getDocumentId ? pdf.viewer.getDocumentId() : null };
    return pdf.viewer.getCurrentPage ? pdf.viewer.getCurrentPage() : null;
}"""

_SAME_MOUNTED_VIEWER_JS = """() => {
    const ctx = window.prksGetFocusedTabContext();
    const pdf = ctx.getResource('pdf');
    const was = window.__prksMountedViewer;
    const node = ctx.root.querySelector('[data-prks-role="pdf-viewer"]');
    return {
        viewer: !!was && pdf.viewer === was.viewer,
        node: !!was && node === was.node && node.isConnected,
        docId: !!was && (pdf.viewer.getDocumentId ? pdf.viewer.getDocumentId() : null) === was.docId,
        page: pdf.viewer.getCurrentPage ? pdf.viewer.getCurrentPage() : null,
        filePath: String(pdf.filePath || ''),
    };
}"""


class PdfAnnotationStaleSnapshotTests(_BrowserE2E):
    """#1212: a catch-up snapshot read before an ACK the page applied is not used.

    A catch-up reads ``/annotations-snapshot`` and applies it later. When an
    annotation's ACK reaches the page in between, that snapshot predates the
    page's acknowledged state. Applied, it drops the annotation while the
    pending overlay no longer holds it, so the projection takes it off the
    page and a materialization claims a revision the server has moved past.
    """

    def test_a_snapshot_read_before_an_applied_ack_is_read_again(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        # Hold the next snapshot response, read from the server as usual,
        # until the test releases it.
        page.evaluate(
            """(workId) => {
                const path = '/api/works/' + workId + '/annotations-snapshot';
                const real = window.fetch;
                let release;
                const released = new Promise(resolve => { release = resolve; });
                window.__prksReleaseSnapshot = release;
                window.__prksSnapshotHeld = false;
                window.fetch = async function (input, init) {
                    const url = typeof input === 'string' ? input : (input && input.url) || '';
                    const response = await real.call(this, input, init);
                    if (window.__prksSnapshotHeld === false &&
                            new URL(url, location.href).pathname === path) {
                        window.__prksSnapshotHeld = true;
                        window.fetch = real;
                        await released;
                    }
                    return response;
                };
            }""",
            work_id,
        )
        # The first highlight's ACK starts the catch-up whose snapshot is held.
        _commit_pdf_highlight(page)
        first_id = _only_viewer_annotation_id(page)
        page.wait_for_function("() => window.__prksSnapshotHeld === true", timeout=30000)
        page.wait_for_function(
            """(id) => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return ((pdf.annotationCache && pdf.annotationCache.items) || [])
                    .some(a => a && String(a.id) === id);
            }""",
            arg=first_id,
            timeout=30000,
        )
        # A second highlight is recorded and acknowledged meanwhile.
        second_id = page.evaluate(
            """async ([workId, firstId]) => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                const first = ((pdf.annotationCache && pdf.annotationCache.items) || [])
                    .find(a => a && String(a.id) === firstId);
                const second = JSON.parse(JSON.stringify(first));
                second.id = crypto.randomUUID();
                const shift = r => ({ origin: { x: r.origin.x, y: r.origin.y - 120 },
                                      size: r.size });
                second.rect = shift(second.rect);
                second.segmentRects = (second.segmentRects || []).map(shift);
                await window.prksSavePdfAnnotationDurably(
                    workId,
                    { annotation_id: second.id, annotation: second },
                    { annotation_id: second.id, present: false, revision: 0, annotation: null },
                );
                return second.id;
            }""",
            [work_id, first_id],
        )
        page.wait_for_function(
            """(id) => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return ((pdf.annotationCache && pdf.annotationCache.items) || [])
                    .some(a => a && String(a.id) === id);
            }""",
            arg=second_id,
            timeout=30000,
        )
        _wait_pdf_annotation_ops_drained(page, work_id)
        page.evaluate("() => window.__prksReleaseSnapshot()")

        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        expected = sorted([first_id, second_id])
        cached = page.evaluate(
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return ((pdf.annotationCache && pdf.annotationCache.items) || [])
                    .map(a => String(a && a.id));
            }"""
        )
        self.assertEqual(sorted(cached), expected, "the stale snapshot was applied")
        self.assertEqual(sorted(_viewer_annotation_ids(page)), expected)
        self.assertIsNotNone(_server_annotation(page, work_id, second_id))
        self.assertEqual(len(_managed_pdf_annotation_contents(page, work_id)), 2)


class PdfAnnotationUndoTests(_BrowserE2E):
    """Undo in the reader takes back what the user did here, never what PRKS loaded."""

    def test_undo_keeps_an_annotation_another_tab_saved(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        # The step undo takes back, so an undo that ran is observable.
        before = set(_viewer_annotation_ids(page))
        _commit_pdf_highlight(page)
        (own_id,) = sorted(set(_viewer_annotation_ids(page)) - before)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)
        ann_id = page.evaluate(
            """async (workId) => {
                const id = crypto.randomUUID();
                const rect = { origin: { x: 72, y: 600 }, size: { width: 160, height: 14 } };
                const annotation = {
                    id, type: 9, pageIndex: 0, rect, segmentRects: [rect],
                    color: '#ffcd45', strokeColor: '#ffcd45', opacity: 1, blendMode: 1,
                    contents: '', author: 'Another tab', created: '2020-01-02T03:04:05.000Z',
                };
                await window.prksSavePdfAnnotationDurably(
                    workId,
                    { annotation_id: id, annotation },
                    { annotation_id: id, present: false, revision: 0, annotation: null },
                );
                return id;
            }""",
            work_id,
        )
        page.wait_for_function(
            """(id) => {
                const v = %s;
                return !!v && (v.getAnnotations() || []).some(a => String(a.id) === id);
            }"""
            % _FOCUSED_VIEWER,
            arg=ann_id,
            timeout=30000,
        )
        _wait_pdf_annotation_ops_drained(page, work_id)
        # Undo answers only once the reader is back in work mode after the materialization.
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)

        page.evaluate("() => { %s.undo(); }" % _FOCUSED_VIEWER)
        page.wait_for_function(
            """(id) => !(%s.getAnnotations() || []).some(a => String(a.id) === id)"""
            % _FOCUSED_VIEWER,
            arg=own_id,
            timeout=10000,
        )

        self.assertIn(ann_id, _viewer_annotation_ids(page))
        _wait_pdf_annotation_ops_drained(page, work_id)
        self.assertIsNotNone(_server_annotation(page, work_id, ann_id))
        _wait_server_annotation_gone(page, work_id, own_id)

    def _settle(self, page, work_id):
        _wait_pdf_annotation_ops_drained(page, work_id)
        # Undo answers only once the reader is back in work mode after the materialization.
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)

    def _save_from_another_tab(self, page, work_id, ann_id, annotation):
        """Records a change through the durable queue, as another tab would; PRKS projects its ACK."""
        page.evaluate(
            """async ([workId, id, annotation]) => {
                const pdf = %s;
                const base = window.prksAcknowledgedPdfAnnotationBase(
                    (pdf.annotationCache && pdf.annotationCache.items) || [], pdf.annotationState || null, id);
                await window.prksSavePdfAnnotationDurably(
                    workId, annotation ? { annotation_id: id, annotation } : null, base);
            }"""
            % _FOCUSED_PDF,
            [work_id, ann_id, annotation],
        )

    def _project_another_tabs_highlight(self, page, work_id):
        ann_id = page.evaluate("() => crypto.randomUUID()")
        rect = {"origin": {"x": 72, "y": 600}, "size": {"width": 160, "height": 14}}
        annotation = {
            "id": ann_id, "type": 9, "pageIndex": 0, "rect": rect, "segmentRects": [rect],
            "color": "#ffcd45", "strokeColor": "#ffcd45", "opacity": 1, "blendMode": 1,
            "contents": "", "author": "Another tab", "created": "2020-01-02T03:04:05.000Z",
        }
        self._save_from_another_tab(page, work_id, ann_id, annotation)
        page.wait_for_function(
            "(id) => (%s.getAnnotations() || []).some(a => String(a.id) === id)" % _FOCUSED_VIEWER,
            arg=ann_id,
            timeout=30000,
        )
        self._settle(page, work_id)
        return ann_id, annotation

    def _undo_own_highlight(self, page, own_id):
        page.evaluate("() => { %s.undo(); }" % _FOCUSED_VIEWER)
        page.wait_for_function(
            "(id) => !(%s.getAnnotations() || []).some(a => String(a.id) === id)" % _FOCUSED_VIEWER,
            arg=own_id,
            timeout=10000,
        )

    def test_undo_skips_an_update_prks_projected(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        other_id, other = self._project_another_tabs_highlight(page, work_id)
        before = set(_viewer_annotation_ids(page))
        _commit_pdf_highlight(page)
        (own_id,) = sorted(set(_viewer_annotation_ids(page)) - before)
        self._settle(page, work_id)
        self._save_from_another_tab(page, work_id, other_id, {**other, "color": "#4aa3ff", "strokeColor": "#4aa3ff"})
        page.wait_for_function(
            "(id) => { const a = %s.getAnnotation(id); return !!a && a.raw.color === '#4aa3ff'; }" % _FOCUSED_VIEWER,
            arg=other_id,
            timeout=30000,
        )
        self._settle(page, work_id)

        # The last step is the user's highlight, not PRKS's projection of the other tab's color.
        self._undo_own_highlight(page, own_id)

        _wait_server_annotation_gone(page, work_id, own_id)
        self._settle(page, work_id)
        self.assertEqual(
            page.evaluate("(id) => %s.getAnnotation(id).raw.color" % _FOCUSED_VIEWER, other_id), "#4aa3ff"
        )
        self.assertEqual(
            page.evaluate(
                """async ([workId, annId]) => {
                    const res = await fetch('/api/works/' + workId + '/annotations-snapshot', { cache: 'no-store' });
                    return ((await res.json()).items || []).find((it) => String(it.id) === annId).color;
                }""",
                [work_id, other_id],
            ),
            "#4aa3ff",
        )

    def test_undo_never_brings_back_an_annotation_prks_deleted(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        other_id, _other = self._project_another_tabs_highlight(page, work_id)
        before = set(_viewer_annotation_ids(page))
        _commit_pdf_highlight(page)
        (own_id,) = sorted(set(_viewer_annotation_ids(page)) - before)
        self._settle(page, work_id)
        self._save_from_another_tab(page, work_id, other_id, None)
        page.wait_for_function(
            "(id) => !(%s.getAnnotations() || []).some(a => String(a.id) === id)" % _FOCUSED_VIEWER,
            arg=other_id,
            timeout=30000,
        )
        self._settle(page, work_id)

        self._undo_own_highlight(page, own_id)

        _wait_server_annotation_gone(page, work_id, own_id)
        self._settle(page, work_id)
        self.assertNotIn(other_id, _viewer_annotation_ids(page))
        self.assertIsNone(_server_annotation(page, work_id, other_id))

    def test_one_undo_takes_back_a_saved_highlight(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        before = set(_viewer_annotation_ids(page))
        _commit_pdf_highlight(page)
        created = set(_viewer_annotation_ids(page)) - before
        self.assertEqual(len(created), 1)
        ann_id = created.pop()
        _wait_pdf_annotation_ops_drained(page, work_id)
        # The materialization writes the managed PDF, with the highlight's PRKS name.
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)
        names = [a["name"] for a in _managed_pdf_annotations(page, work_id)]
        self.assertIn(ann_id, names)

        page.evaluate("() => %s.undo()" % _FOCUSED_VIEWER)

        page.wait_for_function(
            "(id) => !(%s.getAnnotations() || []).some(a => String(a.id) === id)" % _FOCUSED_VIEWER,
            arg=ann_id,
            timeout=10000,
        )


    def test_a_redone_highlight_is_saved_under_a_new_id(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)

        page.evaluate("() => %s.undo()" % _FOCUSED_VIEWER)
        _wait_server_annotation_gone(page, work_id, ann_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)
        page.evaluate("() => %s.redo()" % _FOCUSED_VIEWER)

        # The server keeps a deleted id from being used again.
        redone = _wait_new_viewer_annotation(page, ann_id)
        _wait_server_annotation_stored(page, work_id, redone)
        self.assertIsNone(_server_annotation(page, work_id, ann_id))

    def test_undo_of_a_delete_saves_the_annotation_again(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)
        popup = _open_annotation_popup(page, ann_id)
        popup.get_by_role("button", name="Delete annotation").click()
        page.locator("#prks-modal-confirm-ok").click()
        _wait_server_annotation_gone(page, work_id, ann_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)

        page.evaluate("() => %s.undo()" % _FOCUSED_VIEWER)

        restored = _wait_new_viewer_annotation(page, ann_id)
        _wait_server_annotation_stored(page, work_id, restored)

    def test_undo_of_a_delete_keeps_the_stored_custom_fields(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        ann_id = page.evaluate(
            """async (workId) => {
                const id = crypto.randomUUID();
                const rect = { origin: { x: 72, y: 600 }, size: { width: 160, height: 14 } };
                const annotation = {
                    id, type: 9, pageIndex: 0, rect, segmentRects: [rect],
                    color: '#ffcd45', strokeColor: '#ffcd45', opacity: 1, blendMode: 1,
                    contents: 'Note', custom: { prksComment: 'Note', tags: ['kept'] },
                };
                await window.prksSavePdfAnnotationDurably(
                    workId,
                    { annotation_id: id, annotation },
                    { annotation_id: id, present: false, revision: 0, annotation: null },
                );
                return id;
            }""",
            work_id,
        )
        page.wait_for_function(
            "(id) => (%s.getAnnotations() || []).some(a => String(a.id) === id)" % _FOCUSED_VIEWER,
            arg=ann_id,
            timeout=10000,
        )
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)
        popup = _open_annotation_popup(page, ann_id)
        popup.get_by_role("button", name="Delete annotation").click()
        page.locator("#prks-modal-confirm-ok").click()
        _wait_server_annotation_gone(page, work_id, ann_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)

        page.evaluate("() => %s.undo()" % _FOCUSED_VIEWER)

        restored = _wait_new_viewer_annotation(page, ann_id)
        _wait_server_annotation_stored(page, work_id, restored)
        custom = page.evaluate(
            """async ([workId, annId]) => {
                const res = await fetch('/api/works/' + workId + '/annotations-snapshot', { cache: 'no-store' });
                const row = ((await res.json()).items || []).find((it) => String(it.id) === annId);
                return row.custom;
            }""",
            [work_id, restored],
        )
        self.assertEqual(custom, {"prksComment": "Note", "tags": ["kept"]})

        # A later kind change recreates the restored annotation under its own id, not the deleted one.
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)
        ids = page.evaluate(
            """async (id) => {
                const v = %s;
                // A reconcile patch carries no id.
                const { id: _id, ...patch } = v.getAnnotation(id).raw;
                v.beginProgrammaticAnnotationMutation();
                let written;
                try { written = v.updateAnnotation(id, { ...patch, type: 10 }); } finally { v.endProgrammaticAnnotationMutation(); }
                await written;
                return (v.getAnnotations() || []).map((a) => [String(a.id), a.raw.type]);
            }"""
            % _FOCUSED_VIEWER,
            restored,
        )
        self.assertEqual(ids, [[restored, 10]])

class PdfAnnotationLoadFidelityTests(_BrowserE2E):
    """The managed PDF holds a loaded annotation as PRKS stored it, not as this reader would make it."""

    def test_the_managed_pdf_keeps_the_stored_author_date_and_print_only_flags(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        self.assertNotEqual(page.evaluate("() => getPrksAnnotationAuthor()"), "Reader")
        ann_id = page.evaluate(
            """async (workId) => {
                const id = crypto.randomUUID();
                const rect = { origin: { x: 72, y: 600 }, size: { width: 160, height: 14 } };
                const annotation = {
                    id, type: 9, pageIndex: 0, rect, segmentRects: [rect],
                    color: '#ffcd45', strokeColor: '#ffcd45', opacity: 1, blendMode: 1,
                    contents: '', author: 'Reader', created: '2020-01-02T03:04:05.000Z',
                    flags: ['print', 'noView'],
                };
                await window.prksSavePdfAnnotationDurably(
                    workId,
                    { annotation_id: id, annotation },
                    { annotation_id: id, present: false, revision: 0, annotation: null },
                );
                return id;
            }""",
            work_id,
        )
        page.wait_for_function(
            """(id) => {
                const v = %s;
                return !!v && (v.getAnnotations() || []).some(a => String(a.id) === id);
            }"""
            % _FOCUSED_VIEWER,
            arg=ann_id,
            timeout=30000,
        )
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)

        stored = [a for a in _managed_pdf_annotations(page, work_id) if a["name"] == ann_id]
        self.assertEqual(len(stored), 1, _managed_pdf_annotations(page, work_id))
        self.assertEqual(stored[0]["author"], "Reader")
        self.assertTrue(stored[0]["created"].startswith("D:20200102030405"), stored[0]["created"])
        # PDF annotation flags: 4 is Print, 32 is NoView.
        self.assertEqual(stored[0]["flags"], 4 | 32)


class PdfViewerReplacementTests(_BrowserE2E):
    """A stored PDF write the page cannot prove is its own export replaces the viewer.

    The new viewer shows the stored annotations and takes the next edit to the
    server and into the managed PDF.
    """

    def test_markup_made_after_the_viewer_is_replaced_is_saved(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        page.evaluate("() => { window.__prksFirstViewer = %s; }" % _FOCUSED_VIEWER)

        pattern = re.compile(r".*/api/works/%s/pdf(\?.*)?$" % re.escape(work_id))

        def unproven_write(route):
            if route.request.method != "POST":
                route.fallback()
                return
            answer = route.fetch()
            body = answer.json()
            body.pop("export_sha256", None)
            body.pop("content_sha256", None)
            route.fulfill(response=answer, json=body)

        page.route(pattern, unproven_write)
        try:
            _commit_pdf_highlight(page)
            first = _only_viewer_annotation_id(page)
            _wait_server_annotation(page, work_id, first)
            page.wait_for_function(
                "() => { const v = %s; return !!v && v !== window.__prksFirstViewer; }" % _FOCUSED_VIEWER,
                timeout=30000,
            )
        finally:
            page.unroute(pattern, unproven_write)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        page.wait_for_function(
            "(id) => { const v = %s; return !!v && (v.getAnnotations() || []).some(a => String(a.id) === id); }"
            % _FOCUSED_VIEWER,
            arg=first,
            timeout=15000,
        )

        _commit_pdf_highlight(page, _pdf_text_band_fractions(3, 6))
        second = [i for i in _viewer_annotation_ids(page) if i != first]
        self.assertEqual(len(second), 1, _viewer_annotation_ids(page))
        _wait_server_annotation(page, work_id, second[0])
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        names = sorted(a["name"] for a in _managed_pdf_annotations(page, work_id))
        self.assertEqual(names, sorted([first, second[0]]))


class PdfUnshowableAnnotationTests(_BrowserE2E):
    """A stored annotation this reader cannot draw is kept, and never stops other annotations from saving."""

    def test_a_stamp_the_reader_cannot_rebuild_keeps_its_row_and_other_saves_reach_the_pdf(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        stamp_id = page.evaluate(
            """async (workId) => {
                const id = crypto.randomUUID();
                const rect = { origin: { x: 300, y: 300 }, size: { width: 120, height: 40 } };
                const annotation = { id, type: 13, pageIndex: 0, rect, contents: 'Approved elsewhere' };
                await window.prksSavePdfAnnotationDurably(
                    workId,
                    { annotation_id: id, annotation },
                    { annotation_id: id, present: false, revision: 0, annotation: null },
                );
                return id;
            }""",
            work_id,
        )
        _wait_server_annotation(page, work_id, stamp_id)
        _wait_pdf_annotation_ops_drained(page, work_id)

        before = set(_viewer_annotation_ids(page))
        _commit_pdf_highlight(page)
        (own_id,) = sorted(set(_viewer_annotation_ids(page)) - before)
        _wait_server_annotation(page, work_id, own_id)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)

        names = [a["name"] for a in _managed_pdf_annotations(page, work_id)]
        self.assertIn(own_id, names)
        self.assertNotIn(stamp_id, names)
        self.assertIsNotNone(_server_annotation(page, work_id, stamp_id))
        # The bytes are current but say what they lack, and the export is not retried.
        self.assertEqual(self._missing(page, work_id), [stamp_id])
        self._wait_export_settled(page)
        self._wait_warning(page, "lacks 1 annotation")

        self._save(page, work_id, stamp_id, None)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        self._wait_missing(page, work_id, [])
        self._wait_export_settled(page)
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const el = ctx && ctx.root && ctx.root.querySelector('.work-annotation-sync-status');
                return !!el && el.classList.contains('work-annotation-sync-status--saved')
                    && !el.textContent.includes('lacks');
            }""",
            timeout=15000,
        )

    def test_a_reader_without_browser_storage_still_says_what_the_pdf_lacks(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        stamp_id = page.evaluate(
            """async (workId) => {
                const id = crypto.randomUUID();
                const rect = { origin: { x: 300, y: 300 }, size: { width: 120, height: 40 } };
                const annotation = { id, type: 13, pageIndex: 0, rect, contents: 'Approved elsewhere' };
                await window.prksSavePdfAnnotationDurably(
                    workId,
                    { annotation_id: id, annotation },
                    { annotation_id: id, present: false, revision: 0, annotation: null },
                );
                return id;
            }""",
            work_id,
        )
        _wait_server_annotation(page, work_id, stamp_id)
        _wait_pdf_annotation_ops_drained(page, work_id)
        before = set(_viewer_annotation_ids(page))
        _commit_pdf_highlight(page)
        (own_id,) = sorted(set(_viewer_annotation_ids(page)) - before)
        _wait_server_annotation(page, work_id, own_id)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        self._wait_missing(page, work_id, [stamp_id])

        page.add_init_script("""(() => {
            let sync;
            Object.defineProperty(window, 'prksSync', {
                configurable: true,
                get() { return sync; },
                set(value) {
                    if (value && value.store) value.store.isAvailable = async () => false;
                    sync = value;
                },
            });
        })();""")
        page.reload(wait_until="domcontentloaded")
        _wait_pdf_viewer(page)
        page.wait_for_function(
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return !!(pdf && pdf.annotationMutationReason === 'online_read_only' && pdf.annotationBaseReady);
            }""",
            timeout=30000,
        )
        self._wait_warning(page, "Read-only · browser storage unavailable · the PDF file lacks 1 annotation")

    def test_an_annotation_turned_into_a_kind_the_reader_cannot_draw_leaves_the_pdf(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        before = set(_viewer_annotation_ids(page))
        _commit_pdf_highlight(page)
        (own_id,) = sorted(set(_viewer_annotation_ids(page)) - before)
        _wait_server_annotation(page, work_id, own_id)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        self.assertIn(own_id, [a["name"] for a in _managed_pdf_annotations(page, work_id)])

        stamp = page.evaluate(
            """async ([workId, id]) => {
                const snap = await fetch('/api/works/' + workId + '/annotations-snapshot', { cache: 'no-store' })
                    .then((r) => r.json());
                const stored = snap.items.find((a) => a.id === id);
                return { id, type: 13, pageIndex: stored.pageIndex, rect: stored.rect, contents: 'Now a stamp' };
            }""",
            [work_id, own_id],
        )
        self._save(page, work_id, own_id, stamp)
        _wait_pdf_annotation_ops_drained(page, work_id)
        self._wait_missing(page, work_id, [own_id])
        _wait_pdf_materialized(page, work_id)
        self._wait_export_settled(page)
        self.assertNotIn(own_id, [a["name"] for a in _managed_pdf_annotations(page, work_id)])
        self.assertNotIn(own_id, _viewer_annotation_ids(page))
        self.assertEqual(_server_annotation(page, work_id, own_id)["contents"], "Now a stamp")
        self._wait_warning(page, "lacks 1 annotation")

    @staticmethod
    def _missing(page, work_id):
        return page.evaluate(
            """(workId) => fetch('/api/works/' + workId + '/pdf-materialization', { cache: 'no-store' })
                .then((r) => r.json()).then((m) => m.pdf_missing_annotation_ids)""",
            work_id,
        )

    @staticmethod
    def _wait_missing(page, work_id, expected):
        wait_for_async(
            page,
            """([workId, expected]) => fetch('/api/works/' + workId + '/pdf-materialization', { cache: 'no-store' })
                .then((r) => r.json())
                .then((m) => !m.stale && JSON.stringify(m.pdf_missing_annotation_ids) === JSON.stringify(expected))""",
            arg=[work_id, expected],
            timeout=30000,
            message="the PDF never named the annotations it lacks",
        )

    @staticmethod
    def _wait_export_settled(page):
        page.wait_for_function(
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                const st = pdf && pdf.syncState;
                return !!st && !st.inFlight && !st.pendingChanges
                    && window.prksPdfAnnotationExportClaim(pdf) === null;
            }""",
            timeout=30000,
        )

    @staticmethod
    def _wait_warning(page, text):
        page.wait_for_function(
            """(text) => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const el = ctx && ctx.root && ctx.root.querySelector('.work-annotation-sync-status__label');
                return !!el && el.textContent.includes(text)
                    && el.parentElement.classList.contains('work-annotation-sync-status--warning');
            }""",
            arg=text,
            timeout=15000,
        )

    @staticmethod
    def _save(page, work_id, annotation_id, annotation):
        """A durable save of ``annotation`` (None deletes) at the revision the server holds."""
        page.evaluate(
            """async ([workId, id, annotation]) => {
                const snap = await fetch('/api/works/' + workId + '/annotations-snapshot', { cache: 'no-store' })
                    .then((r) => r.json());
                const held = snap.annotations.find((a) => a.annotation_id === id);
                const stored = snap.items.find((a) => a.id === id);
                await window.prksSavePdfAnnotationDurably(
                    workId,
                    annotation ? { annotation_id: id, annotation } : null,
                    { annotation_id: id, present: true, revision: held.revision, annotation: stored },
                );
            }""",
            [work_id, annotation_id, annotation],
        )


class PdfExternalMarkupTests(_BrowserE2E):
    """Markup another reader wrote into the PDF becomes PRKS annotations once the reader lists it (#385)."""

    def _open_related_work(self):
        server, page, collector = self._start_app(seed_fn=seed_external_markup_library)
        self.collector = collector
        work_id = server.ids["work_b"]
        _open_work_from_home(page, WORK_B_TITLE)
        _wait_pdf_viewer(page)
        return work_id, page

    def _wait_adopted(self, page, work_id):
        wait_for_async(
            page,
            """async (workId) => {
                const res = await fetch('/api/works/' + workId + '/annotations-snapshot', { cache: 'no-store' });
                if (!res.ok) return false;
                return ((await res.json()).items || []).length === 3;
            }""",
            arg=work_id,
            timeout=30000,
            message="the markup made elsewhere was never adopted",
        )

    def test_markup_made_elsewhere_is_adopted_and_listed(self):
        work_id, page = self._open_related_work()
        self._wait_adopted(page, work_id)
        rows = page.evaluate(
            """async (workId) => {
                const res = await fetch('/api/works/' + workId + '/annotations-snapshot', { cache: 'no-store' });
                return ((await res.json()).items || []).map((it) => [it.type, it.contents]);
            }""",
            work_id,
        )
        self.assertEqual(
            sorted(rows),
            [
                [9, IMPORTED_HIGHLIGHT_COMMENT],
                [10, EXTERNAL_UNDERLINE_COMMENT],
                [13, EXTERNAL_STAMP_COMMENT],
            ],
        )
        _open_focused_pdf_annotation_drawer(page)
        _wait_annotation_list_rendered(page, 3)

    def test_an_adopted_stamp_keeps_its_drawing_in_the_managed_pdf(self):
        work_id, page = self._open_related_work()
        self._wait_adopted(page, work_id)
        _wait_pdf_annotation_durable(page)
        before = set(_viewer_annotation_ids(page))
        _commit_pdf_highlight(page)
        (own_id,) = sorted(set(_viewer_annotation_ids(page)) - before)
        _wait_server_annotation(page, work_id, own_id)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)

        stamps = [a for a in _managed_pdf_annotations(page, work_id) if a["content"] == EXTERNAL_STAMP_COMMENT]
        self.assertEqual(len(stamps), 1, _managed_pdf_annotations(page, work_id))
        self.assertTrue(stamps[0]["has_appearance"], stamps[0])
        self.assertIn(own_id, [a["name"] for a in _managed_pdf_annotations(page, work_id)])


class PdfTouchSelectionTests(_BrowserE2E):
    """A finger selects text the way a phone does: a long press takes one whole word."""

    def test_a_long_press_selects_the_word_and_highlights_it(self):
        # parity: touch-word-snap
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        import pymupdf as fitz

        doc = fitz.open(str(MINIMAL_PDF))
        try:
            entry = doc[0].get_text("words")[1]
            x0, x1, word = float(entry[0]), float(entry[2]), str(entry[4])
            width = float(doc[0].rect.width)
        finally:
            doc.close()
        self.assertEqual(word, "page")
        geo = _pdf_selection_geometry(page, _pdf_text_band_fractions(1, 1))
        scale = geo["host"]["w"] / width
        x = geo["host"]["x"] + (x0 + x1) / 2 * scale
        y = geo["sy"]
        cdp = page.context.new_cdp_session(page)
        cdp.send("Emulation.setTouchEmulationEnabled", {"enabled": True, "maxTouchPoints": 5})
        cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y, "id": 1}]})
        # prks-allow-wait-for-timeout: a long press is a finger held still for this long
        page.wait_for_timeout(900)
        cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        highlight = page.locator(".prks-pdf-selection-popup [aria-label='Highlight']")
        highlight.wait_for(state="visible", timeout=8000)
        highlight.click()
        page.wait_for_function(
            """() => { const v = %s; return !!v && (v.getAnnotations() || []).length === 1; }""" % _FOCUSED_VIEWER,
            timeout=15000,
        )
        rects = page.evaluate(
            """() => (%s.getAnnotations()[0].raw.segmentRects || [])
                .map(r => [r.origin.x, r.origin.x + r.size.width])""" % _FOCUSED_VIEWER
        )
        self.assertEqual(len(rects), 1, rects)
        self.assertAlmostEqual(rects[0][0], x0, delta=2)
        self.assertAlmostEqual(rects[0][1], x1, delta=2)
        _wait_pdf_annotation_ops_drained(page, work_id)


class PdfAnnotationSaveKeepsViewerTests(_BrowserE2E):
    """An annotation-only save never reloads the open document.

    On PostgreSQL every materialization stores the bytes under a fresh
    immutable key; that is the same document, so the viewer instance, its
    DOM, document and page all stay. Only bytes that are not this viewer's
    export (a replacement) would remount.
    """

    def _open(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        return server, page, work_id

    def _assert_viewer_kept(self, page, page_number):
        kept = page.evaluate(_SAME_MOUNTED_VIEWER_JS)
        self.assertTrue(kept["viewer"], "the viewer instance was replaced")
        self.assertTrue(kept["node"], "the viewer element was remounted")
        self.assertTrue(kept["docId"], "the open document changed")
        self.assertEqual(kept["page"], page_number)
        return kept

    def test_repeated_and_back_to_back_saves_keep_the_viewer_and_its_page(self):
        server, page, work_id = self._open()
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        page_number = page.evaluate(_MARK_MOUNTED_VIEWER_JS)
        paths = {page.evaluate(_SAME_MOUNTED_VIEWER_JS)["filePath"]}

        for text in ("first", "second", "third"):
            _wait_pdf_annotation_durable(page)
            _save_annotation_comment(page, ann_id, text)
            _wait_server_comment(page, work_id, ann_id, text)
            _wait_pdf_annotation_ops_drained(page, work_id)
            _wait_pdf_materialized(page, work_id)
            paths.add(self._assert_viewer_kept(page, page_number)["filePath"])

        # Two saves with no wait between them, then one materialization.
        _wait_pdf_annotation_durable(page)
        _save_annotation_comment(page, ann_id, "fourth")
        _save_annotation_comment(page, ann_id, "fifth")
        _wait_server_comment(page, work_id, ann_id, "fifth")
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        self._assert_viewer_kept(page, page_number)
        self.assertEqual(_popup_comment(page, ann_id), "fifth")
        self.assertIn("fifth", _managed_pdf_annotation_contents(page, work_id))
        # Each materialization is a new immutable object for the same document.
        self.assertGreater(len(paths), 1)

    def test_a_failed_materialization_keeps_the_saved_annotation_and_retries(self):
        server, page, work_id = self._open()
        writes = []

        def fail_first_pdf_write(route):
            if route.request.method != "POST":
                route.fallback()
                return
            writes.append(route.request.url)
            if len(writes) == 1:
                route.fulfill(status=500, content_type="application/json", body="{}")
            else:
                route.fallback()

        pattern = re.compile(r".*/api/works/%s/pdf(\?.*)?$" % re.escape(work_id))
        page.route(pattern, fail_first_pdf_write)
        # Record every error the sync state reports. A later successful
        # durable write (e.g. a commit echo) may clear it again before a
        # poll would see it.
        page.evaluate(
            """() => {
                const state = (%s).syncState;
                let value = state.lastError;
                window.__prksSyncErrors = [];
                Object.defineProperty(state, 'lastError', {
                    configurable: true,
                    enumerable: true,
                    get() { return value; },
                    set(next) {
                        if (next) window.__prksSyncErrors.push(String(next));
                        value = next;
                    },
                });
            }"""
            % _FOCUSED_PDF
        )
        try:
            _commit_pdf_highlight(page)
            ann_id = _only_viewer_annotation_id(page)
            # Marked after the highlight: committing it may scroll the page.
            page_number = page.evaluate(_MARK_MOUNTED_VIEWER_JS)
            # The annotation is acknowledged and canonical even though its
            # PDF bytes could not be written, and the failure was reported.
            _wait_server_annotation(page, work_id, ann_id)
            page.wait_for_function(
                "() => window.__prksSyncErrors.some(e => e !== 'local_save_failed')",
                timeout=30000,
            )
            # The retry writes the acknowledged state without a reload.
            _wait_pdf_materialized(page, work_id, timeout=45000)
            self.assertGreaterEqual(len(writes), 2)
        finally:
            page.unroute(pattern, fail_first_pdf_write)
        # The one injected 500 is this test's; anything else still fails it.
        expected = "/api/works/%s/pdf" % work_id
        self.collector.http_5xx[:] = [e for e in self.collector.http_5xx if expected not in e]
        self.collector.console_errors[:] = [
            e for e in self.collector.console_errors
            if not ("status of 500" in e and expected in e)]
        self._assert_viewer_kept(page, page_number)
        self.assertIsNotNone(_server_annotation(page, work_id, ann_id))


class PdfManagedExportOwnerTests(_BrowserE2E):
    """#1677: one export coordinator; the reopened managed bytes are the proof.

    Another device changes the annotation set and the page labels while this
    page's export is on its way to the server. The obsolete export must not
    become the Work's bytes. The bytes PRKS ends with hold the newer set and
    the labels, and the pristine upload stays unchanged.
    """

    def _asset(self, server, work_id):
        from tests.e2e.library_store import library_for

        rows = library_for(server).query(
            "SELECT storage_locator, source_locator FROM prks.assets"
            " WHERE work_id = %s AND kind = 'managed_file' AND state = 'active'",
            params=(work_id,),
        )
        self.assertEqual(len(rows), 1)
        return rows[0]

    def _object(self, server, name):
        from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, LocalFilesystemStorage, StorageKey
        from tests.e2e.library_store import library_for

        objects = LocalFilesystemStorage.for_config(require(library_for(server).storage))
        with objects.open_read(StorageKey(NAMESPACE_ASSET_OBJECTS, name)) as handle:
            return handle.read()

    def _other_device_writes(self, server, work_id):
        from backend.domain.annotations import annotation_commands
        from backend.domain.page_labels import commands as page_labels
        from backend.storage.objects import LocalFilesystemStorage
        from tests.e2e.library_store import library_for

        store = library_for(server)
        held = require(store.run(annotation_commands.snapshot, work_id))
        items = json.loads(store.run(annotation_commands.annotations_json, work_id))
        theirs = json.loads(json.dumps(items[0]))
        theirs["id"] = "other-device-highlight"
        theirs["contents"] = "theirs"
        theirs["custom"] = dict(theirs.get("custom") or {}, prksComment="theirs")
        store.run(annotation_commands.replace_all, work_id, items + [theirs],
                  base_set_revision=held["canonical_annotation_set_revision"])
        objects = LocalFilesystemStorage.for_config(require(store.storage))
        labels = store.run(page_labels.read, objects, work_id)
        store.run(page_labels.save, objects, work_id, {
            "base_revision": labels["revision"],
            "base_document_version": labels["document_version"],
            "ranges": [{"page_index": 0, "style": "decimal", "prefix": "p", "first_number": 7}],
        })

    def test_an_export_overtaken_by_another_device_is_not_installed(self):
        import hashlib

        import pymupdf

        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        upload = self._object(server, self._asset(server, work_id)["storage_locator"])
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)

        held = []
        pattern = re.compile(r".*/api/works/%s/pdf(\?.*)?$" % re.escape(work_id))

        def hold_export(route):
            if route.request.method == "POST":
                held.append(route)
                return
            route.fallback()

        answers = []
        page.on("response", lambda r: answers.append(r.status)
                if r.request.method == "POST" and pattern.match(r.url) else None)
        page.route(pattern, hold_export)
        try:
            _wait_pdf_annotation_durable(page)
            with page.expect_request(
                lambda r: r.method == "POST" and bool(pattern.match(r.url)), timeout=30000,
            ):
                _save_annotation_comment(page, ann_id, "mine")
            _wait_server_comment(page, work_id, ann_id, "mine")
            self.assertTrue(held, "the export never started")

            # Another device: a second highlight, and page labels. Written
            # by the server's own commands: this page's requests queue behind
            # the held export.
            self._other_device_writes(server, work_id)
        finally:
            _continue_held_routes(held)
            page.unroute(pattern, hold_export)

        _wait_server_annotation(page, work_id, "other-device-highlight")
        wait_for_async(
            page,
            """async (workId) => {
                const b = '/api/works/' + workId;
                const m = await (await fetch(b + '/pdf-materialization', { cache: 'no-store' })).json();
                const l = await (await fetch(b + '/page-labels', { cache: 'no-store' })).json();
                return m.stale === false && m.materialized_pdf_annotation_revision === m.canonical_annotation_set_revision
                    && l.pdf_current === true;
            }""",
            arg=work_id,
            timeout=60000,
            message="the managed PDF never caught up with the other device",
        )
        # The held export claimed a revision the other device moved past.
        self.assertEqual(answers[0], 409)
        self.assertEqual(answers[-1], 200)
        asset = self._asset(server, work_id)
        stored = self._object(server, asset["storage_locator"])
        doc = pymupdf.open(stream=stored, filetype="pdf")
        try:
            contents = sorted(a.info.get("content", "") for a in doc[0].annots())
            labels = [doc[i].get_label() for i in range(doc.page_count)]
        finally:
            doc.close()
        self.assertEqual(contents, ["mine", "theirs"])
        self.assertEqual(labels[0], "p7")
        self.assertEqual(sorted(_managed_pdf_annotation_contents(page, work_id)), ["mine", "theirs"])
        self.assertIsNotNone(asset["source_locator"])
        self.assertEqual(
            hashlib.sha256(self._object(server, asset["source_locator"])).hexdigest(),
            hashlib.sha256(upload).hexdigest(),
        )


class PdfAnnotationBodylessConflictTests(_BrowserE2E):
    """#1677: "Keep server" on a refusal without the server's body reads the set again.

    The refusal is too large to carry the server's annotation, so the page
    holds only a stale copy. Markup stays read-only through a failed read and
    offline time, and only a fresh snapshot shown in the viewer unlocks it.
    """

    _VIEWER_COMMENT_JS = """(annId) => {
        const v = %s;
        const a = v && (v.getAnnotations() || []).find(x => String(x.id) === annId);
        return a ? String((a.custom && a.custom.prksComment) || a.contents || a.text || '') : null;
    }""" % _FOCUSED_VIEWER

    _LOCK_JS = """() => {
        const pdf = window.prksGetFocusedTabContext().getResource('pdf');
        return { blocked: !!pdf._annotationCatchUpBlocksMutation,
                 allowed: pdf.annotationMutationAllowed === true };
    }"""

    def test_keep_server_without_a_body_stays_read_only_until_a_fresh_set_is_shown(self):
        from backend.domain.annotations import annotation_commands
        from tests.e2e.library_store import library_for

        server, page, collector = self._start_app()
        self.collector = collector
        context = page.context
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_gates_idle(page)

        # No read may show the page the other device's change before its own save.
        snapshot = re.compile(r".*/api/works/%s/annotations-snapshot(\?.*)?$" % re.escape(work_id))
        refused = []

        def refuse(route):
            refused.append(route.request.url)
            route.fulfill(status=503, body="")

        page.route(snapshot, refuse)
        try:
            # Another device writes a comment too large for a refusal to carry.
            theirs = "theirs " + "x" * 4000
            store = library_for(server)
            held = require(store.run(annotation_commands.snapshot, work_id))
            items = json.loads(store.run(annotation_commands.annotations_json, work_id))
            items[0]["contents"] = theirs
            items[0]["custom"] = dict(items[0].get("custom") or {}, prksComment=theirs)
            store.run(annotation_commands.replace_all, work_id, items,
                      base_set_revision=held["canonical_annotation_set_revision"])

            _save_annotation_comment(page, ann_id, "mine")
            _close_annotation_popup(page)
            conflict = page.locator('[data-prks-annotation-conflict="%s"]' % ann_id)
            conflict.wait_for(state="visible", timeout=30000)

            before = len(refused)
            conflict.get_by_role("button", name="Keep server").click()
            conflict.wait_for(state="detached", timeout=30000)
            # The first read and at least one retry fail.
            while len(refused) < before + 2:
                page.wait_for_event("request", lambda r: bool(snapshot.match(r.url)), timeout=30000)
            self.assertEqual(page.evaluate(self._LOCK_JS), {"blocked": True, "allowed": False})
            self.assertNotEqual(page.evaluate(self._VIEWER_COMMENT_JS, ann_id), theirs)

            offline_from = (len(collector.failed_requests), len(collector.console_errors))
            context.set_offline(True)
            page.evaluate("() => prksOfflineNoteRequestFailure()")
            page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")
            self.assertEqual(page.evaluate(self._LOCK_JS), {"blocked": True, "allowed": False})
        finally:
            page.unroute(snapshot, refuse)

        # Requests that failed while the browser was offline are this test's own.
        offline_to = (len(collector.failed_requests), len(collector.console_errors))
        disconnected = [
            e for e in collector.console_errors[offline_from[1]:offline_to[1]]
            if "ERR_INTERNET_DISCONNECTED" in e
        ]
        del collector.failed_requests[offline_from[0]:offline_to[0]]
        context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'")
        page.wait_for_function(
            "([annId, text]) => (%s)(annId) === text" % self._VIEWER_COMMENT_JS,
            arg=[ann_id, theirs],
            timeout=30000,
        )
        page.wait_for_function("() => (%s)().allowed === true" % self._LOCK_JS, timeout=30000)
        self.assertFalse(page.evaluate(self._LOCK_JS)["blocked"])
        # The next write builds on the fresh base: no second conflict.
        _save_annotation_comment(page, ann_id, "after")
        _wait_server_comment(page, work_id, ann_id, "after")
        _wait_pdf_annotation_ops_drained(page, work_id)
        self.assertEqual(conflict.count(), 0)
        # The refusal and the refused reads are this test's own.
        snapshot_path = "/api/works/%s/annotations-snapshot" % work_id

        def drop(failures, matches, count):
            for failure in [f for f in failures if matches(f)][:count]:
                failures.remove(failure)

        drop(collector.http_5xx, lambda f: f == "GET %s -> 503" % snapshot_path, len(refused))
        drop(collector.console_errors,
             lambda f: "status of 503" in f and snapshot_path in f, len(refused))
        drop(collector.console_errors, lambda f: "409 (Conflict)" in f, 1)
        drop(collector.console_errors, lambda f: f in disconnected, len(disconnected))


class PdfAnnotationUnreadableTests(_BrowserE2E):
    """A viewer that cannot read the PDF's own annotations keeps markup read-only."""

    _BUNDLE = re.compile(r".*/vendor/prks-pdf-viewer/prks-pdf-viewer\.js$")
    # The viewer bundle, with every handle reporting a failed annotation read.
    _UNREADABLE_BUNDLE = """
        import * as real from './prks-pdf-viewer.js?readable';
        export * from './prks-pdf-viewer.js?readable';
        export async function createPrksPdfViewer(options) {
            const viewer = await real.createPrksPdfViewer(options);
            viewer.whenAnnotationsLoaded = () => Promise.reject(
                Object.assign(new Error('annotations unreadable'), { code: 'ANNOTATIONS_UNREADABLE' }));
            return viewer;
        }
    """

    _STATE_JS = """() => {
        const pdf = window.prksGetFocusedTabContext().getResource('pdf');
        return pdf ? { reason: pdf.annotationMutationReason || '',
                       allowed: pdf.annotationMutationAllowed === true } : null;
    }"""

    def test_markup_stays_read_only_while_the_viewer_cannot_read_its_annotations(self):
        server, page, collector = self._start_app()
        self.collector = collector

        def unreadable(route):
            route.fulfill(status=200, content_type="text/javascript", body=self._UNREADABLE_BUNDLE)

        page.route(self._BUNDLE, unreadable)
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.wait_for_function(
            "() => ((%s)() || {}).reason === 'annotations_unreadable'" % self._STATE_JS,
            timeout=30000,
        )
        self.assertFalse(page.evaluate(self._STATE_JS)["allowed"])
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext();
                const el = ctx && ctx.root && ctx.root.querySelector('.work-annotation-sync-status__label');
                return !!el && el.textContent === "Read-only · the PDF's annotations could not be read";
            }""",
            timeout=15000,
        )

        # Control: the same Work in a viewer that reads its annotations is editable.
        page.unroute(self._BUNDLE, unreadable)
        page.reload(wait_until="domcontentloaded")
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        state = page.evaluate(self._STATE_JS)
        self.assertTrue(state["allowed"])
        self.assertNotEqual(state["reason"], "annotations_unreadable")


class PdfAnnotationAckDuringLocalWriteTests(_BrowserE2E):
    """#1212: an ACK that lands while its own local write settles is kept.

    The sync engine can send an operation, and the page apply its ACK, before
    the local write that recorded it has returned. The write must not then
    put back the acknowledged list it read before it ran: that list lacks the
    new highlight, so the projection would take it off the page and the next
    materialization would export bytes without it under the newer claim.
    """

    def test_a_highlight_acknowledged_before_its_local_write_returns_stays(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        # Hold the next local write open until the server has acknowledged
        # the operation it recorded and the page has applied that ACK.
        page.evaluate(
            """(workId) => {
                const store = window.prksSync.store;
                const real = store.savePdfAnnotation;
                window.__prksAckBeforeWriteReturned = null;
                store.savePdfAnnotation = async function (...args) {
                    store.savePdfAnnotation = real;
                    const recorded = await real.apply(this, args);
                    const annId = String(args[1] && args[1].annotation_id);
                    window.prksSync.changed();
                    const deadline = Date.now() + 20000;
                    while (Date.now() < deadline) {
                        const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                        const items = (pdf.annotationCache && pdf.annotationCache.items) || [];
                        const applied = items.some(a => a && String(a.id) === annId);
                        const unresolved = await window.prksWorkHasUnresolvedPdfAnnotationOps(workId);
                        if (applied && !unresolved) {
                            window.__prksAckBeforeWriteReturned = annId;
                            break;
                        }
                        await new Promise(resolve => setTimeout(resolve, 25));
                    }
                    if (window.__prksAckBeforeWriteReturned === null) {
                        window.__prksAckBeforeWriteReturned = false;
                    }
                    return recorded;
                };
            }""",
            work_id,
        )
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        page.wait_for_function(
            "() => window.__prksAckBeforeWriteReturned !== null", timeout=30000)
        self.assertEqual(
            page.evaluate("() => window.__prksAckBeforeWriteReturned"), ann_id,
            "the ACK was not applied while the local write was held")
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => true);
            }""",
        )
        cached = page.evaluate(
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return ((pdf.annotationCache && pdf.annotationCache.items) || [])
                    .map(a => String(a && a.id));
            }"""
        )
        self.assertEqual(cached, [ann_id], "the write dropped the acknowledged highlight")
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)
        self.assertEqual(_viewer_annotation_ids(page), [ann_id])
        self.assertIsNotNone(_server_annotation(page, work_id, ann_id))
        self.assertEqual(len(_managed_pdf_annotation_contents(page, work_id)), 1)


class PdfAnnotationCommentEditTests(_BrowserE2E):
    """#401: every comment edit reaches the server, the PDF and a reload."""

    def _edit_comment_repeatedly(self, page, server, work_id, ann_id, texts):
        for text in texts:
            _wait_pdf_annotation_durable(page)
            _save_annotation_comment(page, ann_id, text)
            _wait_server_comment(page, work_id, ann_id, text)
            _wait_pdf_annotation_ops_drained(page, work_id)
            _wait_pdf_materialized(page, work_id)
            self.assertEqual(_popup_comment(page, ann_id), text)
        self.assertIn(texts[-1], _managed_pdf_annotation_contents(page, work_id))

    def test_repeated_comment_edits_on_prks_highlight_persist(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)

        self._edit_comment_repeatedly(
            page, server, work_id, ann_id,
            ["first comment", "second comment", "third comment"],
        )

        page.reload(wait_until="domcontentloaded")
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        self.assertEqual(_popup_comment(page, ann_id), "third comment")
        # A later session edits the same annotation again.
        self._edit_comment_repeatedly(page, server, work_id, ann_id, ["fourth comment"])
        self.assertEqual(_server_annotation(page, work_id, ann_id)["contents"], "fourth comment")

    def test_second_save_while_the_first_is_still_writing_keeps_the_latest_comment(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)

        # The first local write is slow; the user saves again meanwhile.
        page.evaluate(
            """() => {
                const store = window.prksSync.store;
                const real = store.savePdfAnnotation;
                store.savePdfAnnotation = function () {
                    store.savePdfAnnotation = real;
                    const args = arguments;
                    return new Promise((resolve) => {
                        window.__prksReleaseHeldSave = resolve;
                    }).then(() => real.apply(store, args));
                };
            }"""
        )
        _wait_pdf_annotation_durable(page)
        popup = _open_annotation_popup(page, ann_id)
        text = popup.locator('[data-prks-role="pdf-annotation-popup-text"]')
        text.fill("first of two")
        popup.get_by_role("button", name="Save comment").click()
        page.wait_for_function("() => typeof window.__prksReleaseHeldSave === 'function'", timeout=15000)
        text.fill("second of two")
        popup.get_by_role("button", name="Save comment").click()
        page.wait_for_function(
            """(id) => {
                const v = %s;
                const a = (v.getAnnotations() || []).find(row => String(row.id) === id);
                const obj = a && a.raw ? a.raw : a;
                return !!obj && obj.contents === 'second of two';
            }"""
            % _FOCUSED_VIEWER,
            arg=ann_id,
            timeout=15000,
        )
        page.evaluate("() => window.__prksReleaseHeldSave()")

        _wait_server_comment(page, work_id, ann_id, "second of two")
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        self.assertEqual(_server_annotation(page, work_id, ann_id)["contents"], "second of two")
        self.assertEqual(_popup_comment(page, ann_id), "second of two")

    def test_leaving_with_an_unsaved_comment_asks_first(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        popup = _open_annotation_popup(page, ann_id)
        text = popup.locator('[data-prks-role="pdf-annotation-popup-text"]')
        text.fill("A long unsaved note")

        page.evaluate("() => { void window.prksNavigate('#/recent'); }")
        confirm = page.locator("#prks-modal-confirm:not(.hidden)", has_text="Discard comment?")
        confirm.wait_for()
        page.locator("#prks-modal-confirm-cancel").click()
        confirm.wait_for(state="hidden")
        self.assertIn("#/works/" + work_id, page.url)
        self.assertEqual(text.input_value(), "A long unsaved note")

        popup.get_by_role("button", name="Save comment").click()
        page.wait_for_function(
            """(id) => {
                const v = %s;
                const a = (v.getAnnotations() || []).find(row => String(row.id) === id);
                const obj = a && a.raw ? a.raw : a;
                return !!obj && obj.contents === 'A long unsaved note';
            }"""
            % _FOCUSED_VIEWER,
            arg=ann_id,
        )
        page.evaluate("() => { void window.prksNavigate('#/recent'); }")
        page.wait_for_function("() => location.hash === '#/recent'")
        self.assertEqual(page.locator("#prks-modal-confirm:not(.hidden)").count(), 0)

    def _open_comment_draft(self, text):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        popup = _open_annotation_popup(page, ann_id)
        popup.locator('[data-prks-role="pdf-annotation-popup-text"]').fill(text)
        page.evaluate(
            """() => {
                const ask = window.prksConfirmUnsavedRouteLeave;
                window.__prksLeaveAsked = 0;
                window.prksConfirmUnsavedRouteLeave = function (...args) {
                    window.__prksLeaveAsked += 1;
                    return ask.apply(this, args);
                };
            }"""
        )
        return page, work_id, ann_id, popup

    def test_closing_a_work_while_a_comment_save_waits_keeps_the_comment(self):
        page, work_id, ann_id, popup = self._open_comment_draft("Held note")
        page.evaluate("() => { %s._annotationMaterializationGate = new Promise(() => {}); }" % _FOCUSED_PDF)
        popup.get_by_role("button", name="Save comment").click()
        page.evaluate("() => { void window.prksNavigate('#/recent'); }")
        page.evaluate("() => { %s._annotationMaterializationGate = null; }" % _FOCUSED_PDF)

        page.wait_for_function("() => location.hash === '#/recent'")
        self.assertEqual(page.evaluate("() => window.__prksLeaveAsked"), 0)
        _wait_pdf_annotation_ops_drained(page, work_id)
        self.assertEqual(_server_annotation(page, work_id, ann_id)["contents"], "Held note")

    def test_leaving_after_a_comment_save_that_was_not_recorded_asks(self):
        page, work_id, _ann_id, popup = self._open_comment_draft("Lost note")
        page.evaluate(
            """() => {
                const store = window.prksSync.store;
                const real = store.savePdfAnnotation;
                store.savePdfAnnotation = function () {
                    store.savePdfAnnotation = real;
                    return Promise.reject(Object.assign(new Error('disk full'), { code: 'write_failed' }));
                };
                window.prksTabLeave.registerProbe({
                    id: 'pdf-sync',
                    order: 10,
                    assess: (ctx, destination) => {
                        window.__prksPdfSyncProbed = true;
                        return window.prksAssessPendingPdfSyncLeave(ctx, destination);
                    },
                });
                window.confirm = (m) => { window.__prksNativeAsked = m; return false; };
            }"""
        )
        page.evaluate("() => { %s._annotationMaterializationGate = new Promise(() => {}); }" % _FOCUSED_PDF)
        popup.get_by_role("button", name="Save comment").click()
        page.evaluate("() => { void window.prksNavigate('#/recent'); }")
        # The write fails after the PDF sync probe found nothing pending.
        page.wait_for_function("() => window.__prksPdfSyncProbed === true")
        page.evaluate("() => { %s._annotationMaterializationGate = null; }" % _FOCUSED_PDF)

        confirm = page.locator("#prks-modal-confirm:not(.hidden)", has_text="Discard comment?")
        confirm.wait_for()
        page.locator("#prks-modal-confirm-cancel").click()
        confirm.wait_for(state="hidden")
        self.assertIsNone(page.evaluate("() => window.__prksNativeAsked || null"))
        self.assertIn("#/works/" + work_id, page.url)
        self.assertEqual(
            popup.locator('[data-prks-role="pdf-annotation-popup-text"]').input_value(), "Lost note"
        )

    def test_a_discarded_comment_does_not_return_with_a_parked_tab(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        work_tab = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        popup = _open_annotation_popup(page, ann_id)
        popup.locator('[data-prks-role="pdf-annotation-popup-text"]').fill("Discard me")

        page.evaluate("() => { void window.prksWorkspaceOpenTab('#/folders', { activate: true }); }")
        page.locator("#prks-modal-confirm:not(.hidden)", has_text="Discard comment?").wait_for()
        page.locator("#prks-modal-confirm-ok").click()
        page.wait_for_function(
            "(id) => window.prksWorkspaceSnapshot().mainTabId !== id", arg=work_tab)
        self.assertFalse(page.evaluate(
            "() => { const e = new Event('beforeunload', { cancelable: true });"
            " window.dispatchEvent(e); return e.defaultPrevented; }"))

        page.evaluate("async (id) => await window.prksWorkspaceActivateTab(id)", arg=work_tab)
        text = page.locator(
            '.prks-tile--main [data-prks-role="pdf-annotation-popup-text"]')
        text.wait_for()
        self.assertEqual(text.input_value(), "")

    def test_second_save_survives_the_first_save_failing(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)

        # The first local write is slow and then fails; the user saves again
        # while it is still writing.
        page.evaluate(
            """() => {
                const store = window.prksSync.store;
                const real = store.savePdfAnnotation;
                store.savePdfAnnotation = function () {
                    store.savePdfAnnotation = real;
                    return new Promise((resolve) => {
                        window.__prksReleaseHeldSave = resolve;
                    }).then(() => Promise.reject(
                        Object.assign(new Error('disk full'), { code: 'write_failed' })
                    ));
                };
            }"""
        )
        _wait_pdf_annotation_durable(page)
        popup = _open_annotation_popup(page, ann_id)
        text = popup.locator('[data-prks-role="pdf-annotation-popup-text"]')
        text.fill("first that fails")
        popup.get_by_role("button", name="Save comment").click()
        page.wait_for_function("() => typeof window.__prksReleaseHeldSave === 'function'", timeout=15000)
        text.fill("second that saves")
        popup.get_by_role("button", name="Save comment").click()
        page.wait_for_function(
            """(id) => {
                const v = %s;
                const a = (v.getAnnotations() || []).find(row => String(row.id) === id);
                const obj = a && a.raw ? a.raw : a;
                return !!obj && obj.contents === 'second that saves';
            }"""
            % _FOCUSED_VIEWER,
            arg=ann_id,
            timeout=15000,
        )
        page.evaluate("() => window.__prksReleaseHeldSave()")

        _wait_server_comment(page, work_id, ann_id, "second that saves")
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_local_save_warning_cleared(page)
        self.assertEqual(_server_annotation(page, work_id, ann_id)["contents"], "second that saves")
        self.assertEqual(_popup_comment(page, ann_id), "second that saves")
        self.assertIn("second that saves", _managed_pdf_annotation_contents(page, work_id))
        self.assertFalse(_pdf_has_pending_sync(page))

    def test_an_edit_the_viewer_never_commits_is_reported_and_does_not_stick(self):
        server, page, _collector = self._start_app(install_clock=True)
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        self._edit_comment_repeatedly(page, server, work_id, ann_id, ["committed comment"])

        # The viewer's engine write fails: it emits no committed event for
        # the next update. Drop that one event on its way to PRKS.
        page.evaluate(
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                const handler = pdf._annotationEventHandler;
                const removeBridge = pdf.viewer.onAnnotationEvent(handler);
                removeBridge();
                let dropped = false;
                pdf.viewer.onAnnotationEvent((evt) => {
                    if (!dropped && evt && evt.kind === 'update' && evt.committed === true) {
                        dropped = true;
                        return;
                    }
                    handler(evt);
                });
            }"""
        )
        _wait_pdf_annotation_durable(page)
        _save_annotation_comment(page, ann_id, "never committed")
        # Saving can await materialization before arming the watchdog.
        # The visible provisional edit is applied immediately after
        # noteAnnotationEditAttempt arms that timer; assert it exists before
        # advancing the virtual clock, or the test could wait 10s in real time.
        page.wait_for_function(
            """(id) => {
                const viewer = %s;
                const row = (viewer.getAnnotations() || [])
                    .map(ann => (ann && ann.raw ? ann.raw : ann))
                    .find(ann => ann && String(ann.id) === id);
                return !!row && row.contents === 'never committed';
            }""" % _FOCUSED_VIEWER,
            arg=ann_id,
            timeout=5000,
        )
        # Exercise the real 10s production watchdog, keeping the original
        # warning, server, local-durability and recovery assertions.
        page.clock.fast_forward(10_100)
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const el = ctx && ctx.root && ctx.root.querySelector('.work-annotation-sync-status__label');
                return !!el && el.textContent === 'Could not save locally';
            }""",
            timeout=20000,
        )
        self.assertTrue(_pdf_has_pending_sync(page))
        self.assertEqual(_server_annotation(page, work_id, ann_id)["contents"], "committed comment")

        # Projection is not held for the rest of the session: the next save
        # is recorded, synced and materialized, and the warning clears.
        _wait_pdf_annotation_durable(page)
        _save_annotation_comment(page, ann_id, "committed again")
        _wait_server_comment(page, work_id, ann_id, "committed again")
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_local_save_warning_cleared(page)
        self.assertFalse(_pdf_has_pending_sync(page))
        self.assertIn("committed again", _managed_pdf_annotation_contents(page, work_id))

    def test_an_uncommitted_edit_does_not_hold_another_annotations_rollback(self):
        with profile_e2e_phase("pdf_rollback_setup"):
            server, page, _collector = self._start_app(install_clock=True)
            work_id = server.ids["work_a"]
            _open_work_from_home(page, WORK_A_TITLE)
            _wait_pdf_viewer(page)
            _wait_pdf_annotation_durable(page)
        with profile_e2e_phase("pdf_rollback_create_first"):
            _commit_pdf_highlight(page)
            a_id = _only_viewer_annotation_id(page)
            _wait_server_annotation(page, work_id, a_id)
            _wait_pdf_annotation_ops_drained(page, work_id)
            _wait_pdf_annotation_durable(page)
        with profile_e2e_phase("pdf_rollback_create_second"):
            _close_annotation_popup(page)
            _commit_pdf_highlight(page, _pdf_text_band_fractions(3, 6))
            b_id = [i for i in _viewer_annotation_ids(page) if i != a_id][0]
            _wait_server_annotation(page, work_id, b_id)
            _wait_pdf_annotation_ops_drained(page, work_id)
            _wait_pdf_materialized(page, work_id)
        with profile_e2e_phase("pdf_rollback_seed_committed"):
            self._edit_comment_repeatedly(page, server, work_id, a_id, ["stored A"])
            _close_annotation_popup(page)
            self._edit_comment_repeatedly(page, server, work_id, b_id, ["stored B"])
            _close_annotation_popup(page)
        with profile_e2e_phase("pdf_rollback_induce_uncommitted"):
            # A's edit never commits (a failed engine write).
            page.evaluate(
                """(aId) => {
                    const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                    const handler = pdf._annotationEventHandler;
                    const removeBridge = pdf.viewer.onAnnotationEvent(handler);
                    removeBridge();
                    pdf.viewer.onAnnotationEvent((evt) => {
                        if (evt && evt.committed === true && String(evt.annotationId) === aId) return;
                        handler(evt);
                    });
                }""",
                a_id,
            )
            _wait_pdf_annotation_durable(page)
            _save_annotation_comment(page, a_id, "uncommitted A")
            _close_annotation_popup(page)
        with profile_e2e_phase("pdf_rollback_fail_other_save"):
            # B's next local write fails. B rolls back at once, while A's
            # uncommitted edit stays in the viewer.
            page.evaluate(
                """() => {
                    const store = window.prksSync.store;
                    const real = store.savePdfAnnotation;
                    store.savePdfAnnotation = function () {
                        store.savePdfAnnotation = real;
                        return Promise.reject(Object.assign(new Error('disk full'), { code: 'write_failed' }));
                    };
                }"""
            )
            _wait_pdf_annotation_durable(page)
            _save_annotation_comment(page, b_id, "failed B")
            page.wait_for_function(
                """() => {
                    const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                    const el = ctx && ctx.root && ctx.root.querySelector('.work-annotation-sync-status__label');
                    return !!el && el.textContent === 'Could not save locally';
                }""",
                timeout=5000,
            )
        with profile_e2e_phase("pdf_rollback_verify_independent"):
            viewer_comments = """([aId, bId]) => {
                const v = %s;
                const rows = (v.getAnnotations() || []).map(a => (a && a.raw ? a.raw : a));
                const text = (id) => {
                    const row = rows.find(r => r && String(r.id) === id);
                    return row ? row.contents : null;
                };
                return [text(aId), text(bId)];
            }""" % _FOCUSED_VIEWER
            page.wait_for_function(
                "(ids) => { const [a, b] = (%s)(ids); return a === 'uncommitted A' && b === 'stored B'; }"
                % viewer_comments,
                arg=[a_id, b_id],
                timeout=5000,
            )
        with profile_e2e_phase("pdf_rollback_verify_late"):
            # Exercise the real 10s uncommitted-edit watchdog without waiting
            # ten wall-clock seconds. B's independent rollback was asserted
            # above while A was still uncommitted, before advancing time.
            page.clock.fast_forward(10_100)
            # A's edit is then reported as not saved and rolled back too.
            page.wait_for_function(
                "(ids) => { const [a, b] = (%s)(ids); return a === 'stored A' && b === 'stored B'; }"
                % viewer_comments,
                arg=[a_id, b_id],
                timeout=20000,
            )
            self.assertEqual(_server_annotation(page, work_id, a_id)["contents"], "stored A")
            self.assertEqual(_server_annotation(page, work_id, b_id)["contents"], "stored B")
            self.assertTrue(_pdf_has_pending_sync(page))

    def test_repeated_comment_edits_on_imported_highlight_persist(self):
        server, page, _collector = self._start_app(seed_fn=seed_imported_highlight_library)
        work_id = server.ids["work_b"]
        _keep_imported_highlight_unadopted(page)
        _open_work_from_home(page, WORK_B_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        ann_id = _only_viewer_annotation_id(page)
        self.assertEqual(
            _popup_comment(page, ann_id), server.ids["imported_highlight_comment"]
        )

        self._edit_comment_repeatedly(
            page, server, work_id, ann_id, ["imported first edit", "imported second edit"],
        )

        page.reload(wait_until="domcontentloaded")
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        self.assertEqual(_popup_comment(page, ann_id), "imported second edit")
        self._edit_comment_repeatedly(page, server, work_id, ann_id, ["imported third edit"])

    def test_failed_first_edit_of_imported_highlight_stays_until_saved(self):
        server, page, _collector = self._start_app(seed_fn=seed_imported_highlight_library)
        work_id = server.ids["work_b"]
        _keep_imported_highlight_unadopted(page)
        _open_work_from_home(page, WORK_B_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        ann_id = _only_viewer_annotation_id(page)
        page.evaluate(
            """() => {
                const store = window.prksSync.store;
                const real = store.savePdfAnnotation;
                store.savePdfAnnotation = function () {
                    store.savePdfAnnotation = real;
                    return Promise.reject(Object.assign(new Error('disk full'), { code: 'write_failed' }));
                };
            }"""
        )
        _wait_pdf_annotation_durable(page)
        _save_annotation_comment(page, ann_id, "imported draft")
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => pdf.hasPendingSync());
            }""",
        )
        self.assertIsNone(_server_annotation(page, work_id, ann_id))

        # The highlight has no stored row to roll back to, so closing its
        # popup leaves it unsaved on the page: the warning stays.
        _close_annotation_popup(page)
        self.assertTrue(_pdf_has_pending_sync(page))
        self.assertEqual(_sync_status_label(page), "Could not save locally")

        # Another highlight is saved and acknowledged. Its materialization
        # must not write the unsaved comment into the PDF bytes.
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page, _pdf_text_band_fractions(3, 6))
        other_ids = [i for i in _viewer_annotation_ids(page) if i != ann_id]
        self.assertEqual(len(other_ids), 1)
        _wait_server_annotation(page, work_id, other_ids[0])
        _wait_pdf_annotation_ops_drained(page, work_id)
        # Wait for its acknowledged generation to be claimed for (or already
        # written to) the PDF, then run a materialization pass.
        wait_for_async(
            page,
            """(workId) => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                if (window.prksPdfAnnotationExportClaim(pdf) !== null) return true;
                return fetch('/api/works/' + workId + '/pdf-materialization', { cache: 'no-store' })
                    .then(r => r.json()).then(m => !!m && m.stale === false);
            }""",
            arg=work_id,
        )
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf.flushAnnotations()).then(() => true);
            }""",
        )
        self.assertNotIn("imported draft", _managed_pdf_annotation_contents(page, work_id))
        self.assertTrue(_pdf_has_pending_sync(page))

        _close_annotation_popup(page)
        _wait_pdf_annotation_durable(page)
        _save_annotation_comment(page, ann_id, "imported retry")
        _wait_server_comment(page, work_id, ann_id, "imported retry")
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => !pdf.hasPendingSync());
            }""",
        )
        _wait_local_save_warning_cleared(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf.flushAnnotations()).then(
                    () => window.prksPdfAnnotationExportClaim(pdf) === null
                );
            }""",
        )
        contents = _managed_pdf_annotation_contents(page, work_id)
        self.assertIn("imported retry", contents)
        self.assertNotIn("imported draft", contents)

    def test_failed_edit_of_an_unacknowledged_imported_highlight_is_an_edit(self):
        server, page, _collector = self._start_app(seed_fn=seed_imported_highlight_library)
        work_id = server.ids["work_b"]
        _keep_imported_highlight_unadopted(page)
        _open_work_from_home(page, WORK_B_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        ann_id = _only_viewer_annotation_id(page)

        # The first comment save is recorded locally; its sync is held, so
        # it is not acknowledged.
        held = []

        def hold_sync(route):
            held.append(route)

        # Opening the Work queued its own operation; only the comment save is held.
        _wait_queue_drained(page)
        page.route("**/api/sync/operations", hold_sync)
        try:
            _wait_pdf_annotation_durable(page)
            _save_annotation_comment(page, ann_id, "unacknowledged first")
            wait_for_async(
                page,
                """(annId) => prksSync.store.listOperations().then(rows => rows.some(
                    r => r && r.payload && r.payload.annotation_id === annId))""",
                arg=ann_id,
            )
            self.assertIsNone(_server_annotation(page, work_id, ann_id))

            # The next save fails. Its rollback puts the pending row back, so
            # closing the popup leaves nothing unsaved on the page.
            page.evaluate(
                """() => {
                    const store = window.prksSync.store;
                    const real = store.savePdfAnnotation;
                    store.savePdfAnnotation = function () {
                        store.savePdfAnnotation = real;
                        return Promise.reject(Object.assign(new Error('disk full'), { code: 'write_failed' }));
                    };
                }"""
            )
            _wait_pdf_annotation_durable(page)
            _save_annotation_comment(page, ann_id, "failing second")
            wait_for_async(
                page,
                """() => {
                    const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                    return Promise.resolve(pdf._annotationDurableWriteChain).then(() => pdf.hasPendingSync());
                }""",
            )
            _close_annotation_popup(page)
            self.assertFalse(_pdf_has_pending_sync(page))
            _wait_local_save_warning_cleared(page)
            self.assertEqual(_popup_comment(page, ann_id), "unacknowledged first")
            _close_annotation_popup(page)
        finally:
            for route in held:
                route.continue_()
            page.unroute("**/api/sync/operations", hold_sync)
        _wait_server_comment(page, work_id, ann_id, "unacknowledged first", timeout=60000)
        # No unsaved annotation is held on the page, so the acknowledged
        # generation still reaches the managed PDF.
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf.flushAnnotations()).then(
                    () => window.prksPdfAnnotationExportClaim(pdf) === null
                );
            }""",
        )
        self.assertIn("unacknowledged first", _managed_pdf_annotation_contents(page, work_id))

    def test_a_double_click_on_delete_annotation_does_not_confirm_it(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        popup = _open_annotation_popup(page, ann_id)
        popup.get_by_role("button", name="Delete annotation").click()
        page.wait_for_selector("#prks-modal-confirm:not(.hidden)")
        # The second press of a double-click lands on the confirm's Delete.
        box = page.locator("#prks-modal-confirm-ok").bounding_box()
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.mouse.down(click_count=2)
        page.mouse.up(click_count=2)
        self.assertTrue(page.locator("#prks-modal-confirm").is_visible())
        page.locator("#prks-modal-confirm-cancel").click()
        page.wait_for_selector("#prks-modal-confirm", state="hidden")
        self.assertTrue(page.evaluate(
            "(id) => (%s.getAnnotations() || []).some(a => String(a.id) === id)" % _FOCUSED_VIEWER, ann_id))
        _wait_pdf_annotation_ops_drained(page, work_id)
        self.assertIsNotNone(_server_annotation(page, work_id, ann_id))

    def test_a_delete_that_fails_after_its_popup_closed_does_not_wait_on_it(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        self._edit_comment_repeatedly(page, server, work_id, ann_id, ["kept comment"])

        # Delete from the popup: the editor closes right after the viewer
        # mutation, before the local write runs, and that write fails.
        page.evaluate(
            """() => {
                const store = window.prksSync.store;
                const real = store.savePdfAnnotation;
                store.savePdfAnnotation = function () {
                    store.savePdfAnnotation = real;
                    return Promise.reject(Object.assign(new Error('disk full'), { code: 'write_failed' }));
                };
            }"""
        )
        _wait_pdf_annotation_durable(page)
        popup = _open_annotation_popup(page, ann_id)
        popup.get_by_role("button", name="Delete annotation").click()
        page.locator("#prks-modal-confirm-ok").click()
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const el = ctx && ctx.root && ctx.root.querySelector('[data-prks-role="annotation-sync-status"]');
                return !!(el && el.classList.contains('work-annotation-sync-status--error'));
            }""",
            timeout=15000,
        )
        # The rollback puts the stored highlight back.
        page.wait_for_function(
            "(id) => (%s.getAnnotations() || []).some(a => String(a.id) === id)" % _FOCUSED_VIEWER,
            arg=ann_id,
            timeout=15000,
        )
        self.assertEqual(_server_annotation(page, work_id, ann_id)["contents"], "kept comment")

        # Nothing is left unsaved for it, so the next recorded write settles it.
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page, _pdf_text_band_fractions(3, 6))
        _wait_pdf_annotation_ops_drained(page, work_id)
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => !pdf.hasPendingSync());
            }""",
        )
        _wait_local_save_warning_cleared(page)

    def _fail_comment_save(self, page, work_id, ann_id, text_value):
        """Save ``text_value`` from the popup while the local durable write
        fails once; return the still-open popup and its text field once the
        rollback has settled."""
        # The local durable write of this edit fails once (quota, blocked
        # IndexedDB, ...). Only that write: a late commit echo of another
        # annotation's earlier save also writes durably, and must neither
        # take the failure nor count as this edit's events.
        page.evaluate(
            """([annId, comment]) => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                window.__prksCommittedUpdates = 0;
                pdf.viewer.onAnnotationEvent((evt) => {
                    if (evt && evt.kind === 'update' && evt.committed === true &&
                        String(evt.annotationId) === annId) {
                        window.__prksCommittedUpdates += 1;
                    }
                });
                const store = window.prksSync.store;
                const real = store.savePdfAnnotation;
                store.savePdfAnnotation = function (workId, desired) {
                    const ann = desired && desired.annotation;
                    const text = ann && ((ann.custom && ann.custom.prksComment) || ann.contents);
                    if (!desired || String(desired.annotation_id) !== annId || text !== comment) {
                        return real.apply(this, arguments);
                    }
                    store.savePdfAnnotation = real;
                    return Promise.reject(Object.assign(new Error('disk full'), { code: 'write_failed' }));
                };
            }""",
            [str(ann_id), text_value],
        )
        _wait_pdf_annotation_durable(page)
        popup = _open_annotation_popup(page, ann_id)
        text = popup.locator('[data-prks-role="pdf-annotation-popup-text"]')
        text.fill(text_value)
        popup.get_by_role("button", name="Save comment").click()
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const el = ctx && ctx.root && ctx.root.querySelector('[data-prks-role="annotation-sync-status"]');
                return !!(el && el.classList.contains('work-annotation-sync-status--error'));
            }""",
            timeout=15000,
        )
        # Let the rollback finish: the user's committed update, then the
        # stored comment back in the viewer. None of it may clear the error.
        page.wait_for_function(
            """([annId, comment]) => {
                if (window.__prksCommittedUpdates < 1) return false;
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                const ann = (pdf.viewer.getAnnotations() || []).find((a) => String(a.id) === annId);
                const shown = ann && ((ann.custom && ann.custom.prksComment) || ann.contents);
                return !!ann && shown !== comment;
            }""",
            arg=[str(ann_id), text_value],
            timeout=15000,
        )
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => true);
            }""",
        )
        _wait_pdf_annotation_ops_drained(page, work_id)
        return popup, text

    def test_comment_edit_that_cannot_be_saved_is_not_reported_saved(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        self._edit_comment_repeatedly(page, server, work_id, ann_id, ["saved comment"])

        popup, text = self._fail_comment_save(page, work_id, ann_id, "comment that failed")
        self.assertEqual(_sync_status_label(page), "Could not save locally")
        # The user's text stays in the open popup so it can be saved again.
        self.assertEqual(text.input_value(), "comment that failed")
        self.assertEqual(_server_annotation(page, work_id, ann_id)["contents"], "saved comment")
        # The viewer is back on the stored comment, not the unsaved one.
        self.assertEqual(
            page.evaluate(
                """(id) => {
                    const a = (%s.getAnnotations() || []).find(row => String(row.id) === id);
                    const obj = a && a.raw ? a.raw : a;
                    return obj ? obj.contents : null;
                }"""
                % _FOCUSED_VIEWER,
                arg=ann_id,
            ),
            "saved comment",
        )
        self.assertTrue(_pdf_has_pending_sync(page))

        # An empty flush (no materialization claim) writes nothing, so it must
        # not clear the error or the unsaved-edit leave guard.
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf.flushAnnotations()).then(() => true);
            }""",
        )
        self.assertEqual(_sync_status_label(page), "Could not save locally")
        self.assertTrue(_pdf_has_pending_sync(page))
        self.assertEqual(text.input_value(), "comment that failed")

        # Saving again from the same popup succeeds and clears the error.
        _wait_pdf_annotation_durable(page)
        popup.get_by_role("button", name="Save comment").click()
        _wait_server_comment(page, work_id, ann_id, "comment that failed")
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const el = ctx && ctx.root && ctx.root.querySelector('.work-annotation-sync-status__label');
                return !!(el && el.textContent.indexOf('Saved') === 0);
            }""",
            timeout=15000,
        )
        self.assertIn("comment that failed", _managed_pdf_annotation_contents(page, work_id))
        self.assertFalse(_pdf_has_pending_sync(page))

    def test_closing_the_popup_of_a_failed_edit_clears_the_warning(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        self._edit_comment_repeatedly(page, server, work_id, ann_id, ["saved comment"])

        self._fail_comment_save(page, work_id, ann_id, "abandoned draft")
        self.assertEqual(_sync_status_label(page), "Could not save locally")
        self.assertTrue(_pdf_has_pending_sync(page))

        # Closing the popup discards the draft: nothing is left to protect.
        _close_annotation_popup(page)
        self.assertFalse(_pdf_has_pending_sync(page))
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const el = ctx && ctx.root && ctx.root.querySelector('.work-annotation-sync-status__label');
                return !!(el && el.textContent.indexOf('Saved') === 0);
            }""",
            timeout=15000,
        )
        self.assertEqual(_server_annotation(page, work_id, ann_id)["contents"], "saved comment")
        self.assertEqual(_popup_comment(page, ann_id), "saved comment")

    def test_a_failure_after_its_popup_closed_does_not_wait_on_that_annotation(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        ann_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        self._edit_comment_repeatedly(page, server, work_id, ann_id, ["saved comment"])

        # The local write is still running when the user closes the popup,
        # and only then fails.
        page.evaluate(
            """() => {
                const store = window.prksSync.store;
                const real = store.savePdfAnnotation;
                store.savePdfAnnotation = function () {
                    store.savePdfAnnotation = real;
                    return new Promise((_resolve, reject) => {
                        window.__prksFailHeldSave = () => reject(
                            Object.assign(new Error('disk full'), { code: 'write_failed' })
                        );
                    });
                };
            }"""
        )
        _wait_pdf_annotation_durable(page)
        popup = _open_annotation_popup(page, ann_id)
        popup.locator('[data-prks-role="pdf-annotation-popup-text"]').fill("late failure")
        popup.get_by_role("button", name="Save comment").click()
        page.wait_for_function("() => typeof window.__prksFailHeldSave === 'function'", timeout=15000)
        _close_annotation_popup(page)
        page.evaluate("() => window.__prksFailHeldSave()")
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const el = ctx && ctx.root && ctx.root.querySelector('[data-prks-role="annotation-sync-status"]');
                return !!(el && el.classList.contains('work-annotation-sync-status--error'));
            }""",
            timeout=15000,
        )
        self.assertEqual(_server_annotation(page, work_id, ann_id)["contents"], "saved comment")

        # No draft is left for that annotation, so the next recorded write
        # (here another highlight) settles it.
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page, _pdf_text_band_fractions(3, 6))
        _wait_pdf_annotation_ops_drained(page, work_id)
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => !pdf.hasPendingSync());
            }""",
        )
        _wait_local_save_warning_cleared(page)

    def test_a_failed_highlight_is_settled_by_saving_it_again(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        page.evaluate(
            """() => {
                const store = window.prksSync.store;
                const real = store.savePdfAnnotation;
                store.savePdfAnnotation = function () {
                    store.savePdfAnnotation = real;
                    return Promise.reject(Object.assign(new Error('disk full'), { code: 'write_failed' }));
                };
            }"""
        )
        _commit_pdf_highlight(page)
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => pdf.hasPendingSync());
            }""",
        )
        # Pending sync settles before the Vue status label repaints.
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const el = ctx && ctx.root && ctx.root.querySelector('.work-annotation-sync-status__label');
                return !!el && el.textContent === 'Could not save locally';
            }""",
            timeout=15000,
        )
        self.assertEqual(_sync_status_label(page), "Could not save locally")
        ann_id = _only_viewer_annotation_id(page)

        # Closing its popup or saving another highlight leaves it unsaved.
        _close_annotation_popup(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page, _pdf_text_band_fractions(3, 6))
        other_ids = [i for i in _viewer_annotation_ids(page) if i != ann_id]
        self.assertEqual(len(other_ids), 1)
        _wait_server_annotation(page, work_id, other_ids[0])
        _wait_pdf_annotation_ops_drained(page, work_id)
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => true);
            }""",
        )
        # Pending sync settles before the Vue status label repaints.
        page.wait_for_function(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const el = ctx && ctx.root && ctx.root.querySelector('.work-annotation-sync-status__label');
                return !!el && el.textContent === 'Could not save locally';
            }""",
            timeout=15000,
        )
        self.assertEqual(_sync_status_label(page), "Could not save locally")
        self.assertTrue(_pdf_has_pending_sync(page))
        self.assertIsNone(_server_annotation(page, work_id, ann_id))
        _close_annotation_popup(page)

        # The unsaved highlight is still on the page; saving a comment on it
        # records it and settles the failure.
        _wait_pdf_annotation_durable(page)
        _save_annotation_comment(page, ann_id, "recovered highlight")
        _wait_server_comment(page, work_id, ann_id, "recovered highlight")
        _wait_pdf_annotation_ops_drained(page, work_id)
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => !pdf.hasPendingSync());
            }""",
        )
        _wait_local_save_warning_cleared(page)

    def test_removing_a_failed_highlight_clears_the_warning(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        page.evaluate(
            """() => {
                const store = window.prksSync.store;
                const real = store.savePdfAnnotation;
                store.savePdfAnnotation = function () {
                    store.savePdfAnnotation = real;
                    return Promise.reject(Object.assign(new Error('disk full'), { code: 'write_failed' }));
                };
            }"""
        )
        _commit_pdf_highlight(page)
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => pdf.hasPendingSync());
            }""",
        )
        ann_id = _only_viewer_annotation_id(page)

        # The user removes the unsaved highlight: nothing is left to protect.
        _wait_pdf_annotation_durable(page)
        page.evaluate("(id) => %s.deleteAnnotation(id)" % _FOCUSED_VIEWER, ann_id)
        page.wait_for_function(
            "() => (%s.getAnnotations() || []).length === 0" % _FOCUSED_VIEWER,
            timeout=15000,
        )
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => !pdf.hasPendingSync());
            }""",
        )
        _wait_local_save_warning_cleared(page)
        self.assertIsNone(_server_annotation(page, work_id, ann_id))

    def test_another_annotations_save_does_not_settle_a_failed_edit(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        _commit_pdf_highlight(page)
        failed_id = _only_viewer_annotation_id(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_annotation_durable(page)
        _close_annotation_popup(page)
        _commit_pdf_highlight(page, _pdf_text_band_fractions(3, 6))
        other_ids = [i for i in _viewer_annotation_ids(page) if i != failed_id]
        self.assertEqual(len(other_ids), 1)
        other_id = other_ids[0]
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)

        popup, text = self._fail_comment_save(page, work_id, failed_id, "draft that failed")
        self.assertTrue(_pdf_has_pending_sync(page))
        # The rollback clears the draft from the viewer: the highlight had no
        # comment, and its commit echo must not record half of the draft.
        _wait_pdf_annotation_ops_drained(page, work_id)
        failed_row = _server_annotation(page, work_id, failed_id)
        self.assertNotEqual(failed_row["prksComment"], "draft that failed")
        self.assertNotEqual(failed_row["contents"], "draft that failed")

        # The other highlight's comment changes and is recorded and synced
        # while the failed draft is still only in the open popup.
        _wait_pdf_annotation_durable(page)
        page.evaluate(
            """(id) => {
                const v = %s;
                const a = (v.getAnnotations() || []).find(row => String(row.id) === id);
                const obj = a && a.raw ? a.raw : a;
                const custom = Object.assign({}, (obj && obj.custom) || {}, { prksComment: 'other comment' });
                v.updateAnnotation(id, { custom: custom, contents: 'other comment' });
            }"""
            % _FOCUSED_VIEWER,
            arg=other_id,
        )
        _wait_server_comment(page, work_id, other_id, "other comment")
        _wait_pdf_annotation_ops_drained(page, work_id)
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => true);
            }""",
        )
        self.assertEqual(_sync_status_label(page), "Could not save locally")
        self.assertTrue(_pdf_has_pending_sync(page))
        self.assertEqual(text.input_value(), "draft that failed")

        # Only saving the failed annotation itself settles it.
        _wait_pdf_annotation_durable(page)
        popup.get_by_role("button", name="Save comment").click()
        _wait_server_comment(page, work_id, failed_id, "draft that failed")
        _wait_pdf_annotation_ops_drained(page, work_id)
        wait_for_async(
            page,
            """() => {
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                return Promise.resolve(pdf._annotationDurableWriteChain).then(() => !pdf.hasPendingSync());
            }""",
        )
        _wait_local_save_warning_cleared(page)

class RequestCoordinatorTests(_BrowserE2E):
    def test_session_identity_and_library_epoch_on_mutations(self):
        """The PostgreSQL session reaches the page and every mutation names its epoch.

        The harness runs each server as ``PRKS_AUTH=loopback-owner`` on its own
        disposable database (tests/e2e/postgres_identity.py). No Work has the
        id the PATCH names, so the admitted request changes nothing.
        """
        server, page, collector = self._start_app()
        library = server.library
        sent = []

        def on_request(req):
            if req.method == "PATCH":
                sent.append(req.headers.get("prks-library-epoch"))

        page.on("request", on_request)
        result = page.evaluate(
            """async () => {
                const session = await fetch('/api/session', { cache: 'no-store' });
                const body = await session.json();
                const patch = {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{}',
                };
                const coordinated = await prksRequest('/api/works/W-E2E-MISSING', patch);
                const bare = await fetch('/api/works/W-E2E-MISSING', patch);
                const stale = await fetch('/api/works/W-E2E-MISSING', Object.assign({}, patch, {
                    headers: { 'Content-Type': 'application/json', 'PRKS-Library-Epoch': '999' },
                }));
                return {
                    status: session.status,
                    header: session.headers.get('PRKS-Library-Epoch'),
                    body: body,
                    coordinated: coordinated.status,
                    bare: [bare.status, (await bare.json()).code],
                    stale: [stale.status, (await stale.json()).code],
                };
            }"""
        )
        self.assertEqual(result["status"], 200)
        session = result["body"]
        self.assertEqual(session["auth_mode"], "loopback-owner")
        assert library is not None
        self.assertEqual(session["instance_id"], library.instance_id)
        self.assertEqual(session["user"]["id"], library.user_id)
        self.assertEqual(session["library"]["id"], library.library_id)
        self.assertEqual(session["library"]["role"], "owner")
        self.assertEqual(session["library"]["epoch"], 1)
        self.assertEqual(result["header"], "1")
        self.assertEqual(result["coordinated"], 200)
        self.assertEqual(result["bare"], [400, "LIBRARY_EPOCH_REQUIRED"])
        self.assertEqual(result["stale"], [409, "LIBRARY_EPOCH_CHANGED"])
        self.assertEqual(sent, ["1", None, "999"])
        # The two refusals were deliberate; exactly they are logged.
        refused = [entry for entry in collector.console_errors if "/api/works/W-E2E-MISSING" in entry]
        self.assertEqual(len(refused), 2, refused)
        for entry in refused:
            collector.console_errors.remove(entry)

    def test_identical_work_detail_gets_dedupe_to_one_network_request(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        seen = []

        def on_request(req):
            if req.method == "GET" and urlparse(req.url).path == "/api/works/" + work_id:
                seen.append(req.url)

        page.on("request", on_request)
        result = page.evaluate(
            """async (id) => {
                const rows = await Promise.all([
                    fetchWorkDetails(id),
                    fetchWorkDetails(id),
                    fetchWorkDetails(id),
                ]);
                return {
                    ids: rows.map(function (r) { return r && r.id; }),
                    titles: rows.map(function (r) { return r && r.title; }),
                };
            }""",
            work_id,
        )
        self.assertEqual(len(seen), 1)
        self.assertEqual(result["ids"], [work_id, work_id, work_id])
        self.assertTrue(all(t == WORK_A_TITLE for t in result["titles"]))

    def test_catalog_burst_cache_skips_immediate_repeat_get(self):
        server, page, _collector = self._start_app()
        seen = []

        def on_request(req):
            if req.method == "GET" and urlparse(req.url).path == "/api/works":
                seen.append(req.url)

        page.on("request", on_request)
        page.evaluate(
            """async () => {
                await prksRequest('/api/diagnostics/performance/reset', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                });
            }"""
        )
        first = page.evaluate("async () => (await fetchWorks()).length")
        after_first = len(seen)
        self.assertGreaterEqual(after_first, 1)
        second = page.evaluate("async () => (await fetchWorks()).length")
        self.assertEqual(len(seen), after_first)
        self.assertEqual(first, second)
        self.assertGreaterEqual(first, 1)
        page.evaluate(
            """async () => {
                await prksRequest('/api/diagnostics/performance/reset', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                });
            }"""
        )
        third = page.evaluate("async () => (await fetchWorks()).length")
        self.assertEqual(len(seen), after_first + 1)
        self.assertEqual(third, first)

    def test_route_abort_does_not_stale_paint_or_warn(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        held = []
        client_errors = []

        def on_request(req):
            if req.method == "POST" and urlparse(req.url).path == "/api/client-errors":
                client_errors.append(req.url)

        def hold_details(route):
            req = route.request
            path = urlparse(req.url).path
            if req.method == "GET" and path == "/api/works/" + work_id:
                held.append(route)
                return
            route.fallback()

        page.on("request", on_request)
        page.route("**/api/works/*", hold_details)
        try:
            page.evaluate(
                "id => { location.hash = '#/works/' + encodeURIComponent(id); }",
                work_id,
            )
            deadline = time.time() + 8
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(held, "work-detail GET was not intercepted")
            page.locator('#sidebar a.nav-link[href="#/folders"]').click()
            page.wait_for_function("() => location.hash === '#/folders'")
            page.wait_for_selector(".prks-folder-library")
            self.assertEqual(page.locator(".api-warning-banner").count(), 0)
            self.assertEqual(page.locator("#page-content .work-workspace").count(), 0)
            self.assertEqual(page.locator("#page-content .page-header--work-title").count(), 0)
            self.assertEqual(client_errors, [])
        finally:
            _release_held_routes(held)
            try:
                page.unroute("**/api/works/*", hold_details)
            except Exception:
                pass


class MarkdownFixtureTests(_BrowserE2E):
    def test_markdown_security_fixture_variants(self):
        server = FixtureServer()
        self.addCleanup(server.stop)
        server.start()
        for suffix in ("", "?dompurify=absent", "?dompurify=unsupported"):
            assert _BROWSER is not None
            page = _BROWSER.new_page()
            try:
                assert server.origin is not None
                page.goto(
                    server.origin + "/tests/browser/markdown_security.html" + suffix,
                    wait_until="domcontentloaded",
                )
                page.wait_for_function(
                    """() => {
                        const el = document.getElementById('summary');
                        return el && /^PASS/.test(el.textContent || '');
                    }""",
                    timeout=20000,
                )
                summary = page.locator("#summary").inner_text()
                self.assertTrue(summary.startswith("PASS"), summary)
            finally:
                page.close()


_GALLERY_SECTIONS = (
    "typography",
    "surfaces",
    "buttons",
    "entity-choice",
    "icon-buttons",
    "fields",
    "segmented",
    "tabs",
    "cards",
    "rows",
    "tags",
    "chips",
    "badges",
    "status",
    "nav",
    "page-header",
    "toolbar",
    "panels",
    "states",
    "dialogs",
    "research",
    "workspace",
)


class DesignSystemGalleryTests(_BrowserE2E):
    def test_gallery_themes_and_widths(self):
        server = FixtureServer()
        self.addCleanup(server.stop)
        server.start()
        widths = (1440, 900, 600, 390)
        for theme in ("light", "dark"):
            assert _BROWSER is not None
            page = _BROWSER.new_page()
            errors = []
            failed = []
            page.on("pageerror", lambda err: errors.append(str(err)))
            origin = require(server.origin, "server origin")
            page.on(
                "requestfailed",
                lambda req: failed.append(req.url) if req.url.startswith(origin) else None,
            )
            try:
                page.set_viewport_size({"width": 1440, "height": 900})
                page.goto(
                    origin + "/tests/browser/design_system.html?theme=" + theme,
                    wait_until="domcontentloaded",
                )
                page.wait_for_selector(".prks-gallery__wrap")
                self.assertEqual(
                    page.evaluate("() => document.documentElement.getAttribute('data-theme')"),
                    theme,
                )
                for section in _GALLERY_SECTIONS:
                    loc = page.locator('[data-gallery-section="%s"]' % section)
                    self.assertEqual(loc.count(), 1, section)
                    self.assertTrue(loc.first.is_visible(), section)
                self.assertEqual(errors, [])
                self.assertEqual(failed, [])
                for width in widths:
                    page.set_viewport_size({"width": width, "height": 900})
                    overflow = page.evaluate(
                        """() => {
                            const root = document.documentElement;
                            return root.scrollWidth - root.clientWidth;
                        }"""
                    )
                    self.assertLessEqual(overflow, 2, "theme=%s width=%s overflow=%s" % (theme, width, overflow))
            finally:
                page.close()


def _workspace_tab_count(page):
    return page.locator(".prks-workspace-tab").count()


def _main_tab_title(page):
    return page.locator(".prks-workspace-tab.is-main .prks-workspace-tab__title").inner_text()


def _open_recent_work_card(page, title):
    page.locator('#sidebar a.nav-link[href="#/folders"]').click()
    page.wait_for_function("() => location.hash === '#/folders'")
    page.locator('.prks-folder-library__tab-btn[data-tab="recently-added"]').click()
    page.locator(".card-title", has_text=title).wait_for()


class WorkspaceTabsTests(_BrowserE2E):
    def test_research_notes_park_remount_prefers_unsettled_complete_draft(self):
        server, page, _collector = self._start_app()
        work_a = server.ids["work_a"]
        work_b = server.ids["work_b"]

        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector(".CodeMirror")
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false })""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
        new_text = "PARK-REMOUNT-NEW-%s" % int(time.time() * 1000)
        page.evaluate(
            """(text) => {
                const ctx = window.prksGetFocusedTabContext();
                const notes = ctx.getResource('workNotes');
                notes.editor.value(text);
            }""",
            arg=new_text,
        )
        page.locator('[data-prks-role="editor-status"]', has_text="Drafting").wait_for()
        page.locator(".prks-workspace-tab").nth(1).locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("id => location.hash.indexOf('/works/' + id) !== -1", arg=work_b)
        page.locator(".prks-workspace-tab").nth(0).locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("id => location.hash.indexOf('/works/' + id) !== -1", arg=work_a)
        page.wait_for_selector(".CodeMirror")
        page.wait_for_function(
            """(text) => {
                const ctx = window.prksGetFocusedTabContext();
                const notes = ctx && ctx.getResource('workNotes');
                return !!(notes && notes.editor && notes.editor.value() === text);
            }""",
            arg=new_text,
        )

        final_text = new_text + "!"
        page.evaluate("(text) => %s.value(text)" % _FOCUSED_WORK_NOTES, arg=final_text)
        page.locator('[data-prks-role="editor-status"]', has_text="All changes saved").wait_for(timeout=15000)
        persisted = page.evaluate(
            """async (id) => (await (await fetch('/api/works/' + id)).json()).text_content""",
            arg=work_a,
        )
        self.assertEqual(persisted, final_text)


    def test_private_reminder_handoff_revert_cancels_never_sent_row(self):
        server, page, _collector = self._start_app()
        # The sync coordinator takes this same Web Lock with ifAvailable.
        # Hold it across enqueue + cancellation so a startup reachability
        # notification cannot claim the test row between IndexedDB awaits.
        # Keep the browser online: unrelated settings requests must work.
        evidence = page.evaluate(
            """async id => {
                if (!navigator.locks) throw new Error('Web Locks required for cancellation check');
                return navigator.locks.request('prks-sync', async () => {
                    const base = { value: 'before', revision: 4 };
                    await prksSync.store.saveWorkNote(id, 'SET_WORK_PRIVATE_NOTE',
                        'not yet sent', base);
                    const ctx = {
                        ui: { workPrivateNoteSession: {
                            entityId: id, handoffBase: base, handoffText: 'not yet sent'
                        }},
                        getResource: key => key === 'workNotesObserved'
                            ? { private: base } : null,
                    };
                    const out = await prksSaveWorkPrivateNoteForSession(
                        { ctx }, id, 'before'
                    );
                    const rows = await prksSync.store.listOperations();
                    return { code: out.result.code, opId: out.result.opId,
                        active: rows.filter(r => r.operation === 'SET_WORK_PRIVATE_NOTE'
                            && r.entity_id === id && r.status !== 'acknowledged').length };
                });
            }""",
            arg=server.ids["work_a"],
        )
        self.assertEqual(evidence, {"code": "saved", "opId": None, "active": 0})

    def _prepare_private_reminder_acknowledged_handoff(self):
        server, page, collector = self._start_app()
        work_a = server.ids["work_a"]
        work_b = server.ids["work_b"]

        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate("(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })", arg=work_b)
        # mode===tiled can land a frame before secondaryTree is a leaf with
        # tabId; reading .tabId early yields undefined and hide/tile parks the
        # wrong pane so the unsettled draft never remounts.
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return !!(snap && snap.mode === 'tiled' && snap.secondaryTree
                    && snap.secondaryTree.type === 'leaf' && snap.secondaryTree.tabId);
            }"""
        )
        ids = page.evaluate(
            """() => ({
                a: window.prksWorkspaceSnapshot().mainTabId,
                b: window.prksWorkspaceSnapshot().secondaryTree.tabId
            })"""
        )
        page.evaluate("id => window.prksWorkspaceMakeMain(id)", arg=ids["b"])
        page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=ids["a"])
        page.wait_for_function(
            """(id) => {
                const snap = window.prksWorkspaceSnapshot();
                return !!(snap && snap.focusedTabId === id
                    && snap.secondaryTree && snap.secondaryTree.type === 'leaf'
                    && snap.secondaryTree.tabId === id);
            }""",
            arg=ids["a"],
        )
        selector = "#prks-private-notes-work-" + work_a
        page.locator(selector).wait_for()
        # Snapshot the *pre-edit* server Work. A delayed delivery of this GET
        # after the acknowledgement reproduces the cold-park race reliably.
        stale_work = page.evaluate(
            "async id => (await (await fetch('/api/works/' + id)).json())",
            arg=work_a,
        )
        new_text = "PRIVATE-PARK-NEW-%s" % int(time.time() * 1000)
        page.locator(selector).fill(new_text)
        # Unsettled draft only: dirty editor, or draft overlay that still
        # differs from the acknowledged entity body. Rejects settled-only
        # entity text (CodeRabbit) and does not require transient "Drafting…"
        # (Codex). Park immediately after this resolves on dirty.
        page.wait_for_function(
            """(args) => {
                const el = document.querySelector(args.selector);
                if (!el || el.value !== args.text) return false;
                const snap = window.prksWorkspaceSnapshot();
                const ctx = window.prksGetTabContext && window.prksGetTabContext(snap.focusedTabId);
                const editor = ctx && ctx.getResource && ctx.getResource('privateNotesEditor');
                if (!editor || editor.textarea !== el) return false;
                if (editor.dirty) return true;
                if (typeof window.prksPrivateNotesTextForEntity !== 'function') return false;
                const overlay = window.prksPrivateNotesTextForEntity('work', args.workId, '');
                if (overlay !== args.text) return false;
                const work = ctx.getEntity && ctx.getEntity('work');
                const ack = work && work.private_notes != null ? String(work.private_notes) : '';
                return overlay !== ack;
            }""",
            arg={"selector": selector, "text": new_text, "workId": work_a},
        )
        # The hide flush makes the save durable. Retile with a held GET whose
        # *body* predates the edit; only deliver it after the server has applied
        # the sync op. No wall-clock sleep or production API mock is involved.
        page.evaluate("async id => { await window.prksWorkspaceHideLeaf(id); }", arg=ids["a"])
        held = []
        work_url = "/api/works/" + work_a

        def hold_stale_work(route):
            if route.request.method == "GET" and urlparse(route.request.url).path == work_url:
                held.append(route)
                return
            route.fallback()

        page.route("**/api/works/*", hold_stale_work)
        # Playwright emits the request event before delivering the route
        # callback. Await the intercepted route itself, not merely the request
        # event, without a wall-clock sleep or racing the Python event loop.
        page.expose_function("__prksTestHeldWorkGet", lambda: bool(held))
        try:
            # Do not await: the route deliberately holds the Work GET until
            # the ack has completed. Awaiting tile here would deadlock.
            with page.expect_request(
                lambda req: req.method == "GET" and urlparse(req.url).path == work_url,
                timeout=15000,
            ):
                page.evaluate("id => { void window.prksWorkspaceTileTab(id); }", arg=ids["a"])
            wait_for_async(
                page,
                "() => window.__prksTestHeldWorkGet()",
                timeout=15000,
                message="re-tile did not make an interceptable Work GET",
            )
            wait_for_async(
                page,
                """() => prksSync.store.listOperations().then(rows =>
                    rows.every(r => r.operation !== 'SET_WORK_PRIVATE_NOTE'))""",
                timeout=15000,
            )
            # APIRequestContext bypasses Playwright page.route. Once all
            # pending Work note ops are acknowledged, the server is the oracle.
            server_url = (
                urlparse(page.url).scheme + "://" + urlparse(page.url).netloc + work_url
            )
            response = page.request.get(server_url, timeout=5000)
            self.assertTrue(response.ok)
            self.assertEqual(response.json().get("private_notes"), new_text)
            held.pop(0).fulfill(
                status=200, content_type="application/json", body=json.dumps(stale_work)
            )
        finally:
            for pending in held:
                pending.continue_()
            page.unroute("**/api/works/*", hold_stale_work)
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return !!(snap && snap.mode === 'tiled' && snap.secondaryTree
                    && snap.secondaryTree.type === 'leaf');
            }"""
        )
        page.locator(selector).wait_for()
        page.wait_for_function(
            """(args) => {
                const el = document.querySelector(args.selector);
                return !!(el && el.value === args.text);
            }""",
            arg={"selector": selector, "text": new_text},
        )

        # Only the exact ACK of the carried operation authorizes a new save
        # against its server revision. A stale route GET or another writer's
        # revision is not sufficient evidence.
        wait_for_async(
            page,
            """id => {
                const ctx = window.prksGetTabContext(id);
                const s = ctx && ctx.ui && ctx.ui.workPrivateNoteSession;
                if (!s || !s.handoffBase || !s.settledOpId) return false;
                const ack = window.prksAcknowledgedWorkPrivateNote(s.settledOpId);
                return !!(ack && ack.entityId === s.entityId
                    && ack.baseRevision === s.handoffBase.revision
                    && ack.revision > ack.baseRevision);
            }""",
            arg=ids["a"],
            timeout=15000,
            message="the carried reminder is missing its own acknowledged revision",
        )
        return page, work_a, ids, selector, stale_work, new_text, server_url, collector

    def test_private_reminder_hide_show_prefers_unsettled_complete_draft(self):
        page, work_a, _, selector, _, new_text, server_url, _collector = (
            self._prepare_private_reminder_acknowledged_handoff()
        )
        # The first forward edit uses this tab's proven ACK, rather than
        # conflicting against itself or adopting the stale route revision.
        desired_text = new_text + "!"
        # Require the actual successful sync POST for this precise edit.
        # A server GET plus rows.every(empty) alone could pass vacuously.
        with page.expect_response(
            lambda response: (
                response.status == 200
                and urlparse(response.url).path == "/api/sync/operations"
                and response.request.method == "POST"
                and (response.request.post_data_json or {}).get("operation")
                == "SET_WORK_PRIVATE_NOTE"
                and (response.request.post_data_json or {}).get("entity_id") == work_a
                and (response.request.post_data_json or {}).get("payload", {}).get("text")
                == desired_text
            ),
            timeout=15000,
        ) as acknowledged:
            page.locator(selector).fill(desired_text)
            page.locator(selector).press("Tab")
        self.assertEqual(acknowledged.value.json().get("code"), "ACKNOWLEDGED")
        wait_for_async(
            page,
            """async ([id, text]) => {
                const response = await fetch('/api/works/' + id);
                if (!response.ok) return false;
                const work = await response.json();
                if ((work.private_notes ?? '') !== text) return false;
                const rows = await prksSync.store.listOperations();
                return rows.every(r => r.operation !== 'SET_WORK_PRIVATE_NOTE'
                    || r.entity_id !== id || r.status === 'acknowledged');
            }""",
            arg=[work_a, desired_text],
            timeout=20000,
            message="post-handoff edit was not acknowledged without a pending conflict",
        )
        persisted = page.request.get(server_url, timeout=5000)
        self.assertTrue(persisted.ok)
        self.assertEqual(persisted.json().get("private_notes"), desired_text)

    def test_private_reminder_acknowledged_handoff_revert_persists(self):
        page, work_a, _, selector, stale_work, _, server_url, _collector = (
            self._prepare_private_reminder_acknowledged_handoff()
        )
        # Reverting X to pre-save V after the X ACK must enqueue a real V edit.
        # A false unchanged-success would leave X on the server.
        # Empty reminders are stored as SQL NULL, so the GET returns JSON null.
        # The UI and note sync scope consistently treat it as empty text.
        desired_text = stale_work.get("private_notes") or ""
        # Require the actual successful sync POST for this precise edit.
        # A server GET plus rows.every(empty) alone could pass vacuously.
        with page.expect_response(
            lambda response: (
                response.status == 200
                and urlparse(response.url).path == "/api/sync/operations"
                and response.request.method == "POST"
                and (response.request.post_data_json or {}).get("operation")
                == "SET_WORK_PRIVATE_NOTE"
                and (response.request.post_data_json or {}).get("entity_id") == work_a
                and (response.request.post_data_json or {}).get("payload", {}).get("text")
                == desired_text
            ),
            timeout=15000,
        ) as acknowledged:
            page.locator(selector).fill(desired_text)
            page.locator(selector).press("Tab")
        self.assertEqual(acknowledged.value.json().get("code"), "ACKNOWLEDGED")
        wait_for_async(
            page,
            """async ([id, text]) => {
                const response = await fetch('/api/works/' + id);
                if (!response.ok) return false;
                const work = await response.json();
                if ((work.private_notes ?? '') !== text) return false;
                const rows = await prksSync.store.listOperations();
                return rows.every(r => r.operation !== 'SET_WORK_PRIVATE_NOTE'
                    || r.entity_id !== id || r.status === 'acknowledged');
            }""",
            arg=[work_a, desired_text],
            timeout=20000,
            message="post-handoff edit was not acknowledged without a pending conflict",
        )
        persisted = page.request.get(server_url, timeout=5000)
        self.assertTrue(persisted.ok)
        self.assertEqual(persisted.json().get("private_notes") or "", desired_text)


    def _assert_carried_reminder_conflict(self, page, collector, work_id,
                                          selector, text, server_url, expected_server_text):
        # This POST 409 is deliberately expected; do not suppress other
        # console errors or HTTP failures from the test collector.
        with page.expect_response(
            lambda response: (
                response.status == 409
                and urlparse(response.url).path == "/api/sync/operations"
                and response.request.method == "POST"
            ),
            timeout=15000,
        ) as conflict:
            page.locator(selector).fill(text)
            page.locator(selector).press("Tab")
        self.assertEqual(conflict.value.status, 409)
        wait_for_async(
            page,
            """([id, desired]) => prksSync.store.listOperations().then(rows =>
                rows.some(r => r.operation === 'SET_WORK_PRIVATE_NOTE'
                    && r.entity_id === id && r.status === 'conflict'
                    && r.payload.text === desired)
                && rows.every(r => r.operation !== 'SET_WORK_PRIVATE_NOTE'
                    || r.entity_id !== id || !['pending', 'syncing'].includes(r.status)))""",
            arg=[work_id, text],
            timeout=15000,
            message="carried reminder failed to enter a terminal, resolvable conflict",
        )
        persisted = page.request.get(server_url, timeout=5000)
        self.assertTrue(persisted.ok)
        self.assertEqual(persisted.json().get("private_notes"), expected_server_text)
        expected_log = ("Failed to load resource: the server responded with a "
                        "status of 409 (Conflict)")
        expected = [entry for entry in collector.console_errors
                    if expected_log in entry
                    and "/api/sync/operations" in entry]
        self.assertLessEqual(len(expected), 1)
        if expected:
            collector.console_errors.remove(expected[0])


    def test_private_reminder_handoff_without_ack_proof_still_conflicts(self):
        page, work_a, ids, selector, _stale, new_text, server_url, collector = (
            self._prepare_private_reminder_acknowledged_handoff()
        )
        # Simulate a different tab having sent the op or its proof being
        # evicted. The held body is still X but the pinned source is pre-save V.
        page.evaluate(
            """id => {
                const ctx = prksGetTabContext(id);
                const s = ctx && ctx.ui && ctx.ui.workPrivateNoteSession;
                if (!s || !s.handoffBase || !s.settledOpId) throw new Error('no carried session');
                s.settledOpId = null;
            }""",
            arg=ids["a"],
        )
        self._assert_carried_reminder_conflict(
            page, collector, work_a, selector, new_text + '-without-proof',
            server_url, new_text,
        )

    def test_private_reminder_handoff_proven_ack_rejects_foreign_write(self):
        page, work_a, ids, selector, _stale, new_text, server_url, collector = (
            self._prepare_private_reminder_acknowledged_handoff()
        )
        ack = page.evaluate(
            """id => {
                const s = prksGetTabContext(id).ui.workPrivateNoteSession;
                return prksAcknowledgedWorkPrivateNote(s.settledOpId);
            }""", arg=ids["a"],
        )
        self.assertEqual(ack["entityId"], work_a)
        # APIRequestContext is independent from Playwright's stale-GET route.
        # An external device advances the server revision after our own ACK,
        # without updating this tab's held editor or its in-memory receipt.
        from datetime import datetime, timezone
        from uuid import uuid4
        stamp = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        foreign_text = new_text + "-foreign"
        external = dict(
            op_id=str(uuid4()), device_id=str(uuid4()),
            operation="SET_WORK_PRIVATE_NOTE", entity_type="work",
            entity_id=work_a, payload={"text": foreign_text},
            base_revision=ack["revision"], occurred_at=stamp,
            created_at=stamp, depends_on=[],
        )
        origin = server_url.rsplit("/api/works/", 1)[0]
        # A second client of the same Library: like the app, it sends its
        # origin and names the Library epoch.
        epoch = page.evaluate("() => prksLibraryEpochHeaders()")
        foreign = page.request.post(
            origin + "/api/sync/operations", data=json.dumps(external),
            headers={"Content-Type": "application/json", "Origin": origin, **epoch},
            timeout=10000,
        )
        self.assertEqual(foreign.status, 200, foreign.text())
        self.assertEqual(foreign.json().get("code"), "ACKNOWLEDGED")
        self.assertGreater(foreign.json()["server_revision"], ack["revision"])
        self._assert_carried_reminder_conflict(
            page, collector, work_a, selector, new_text + "-my-edit",
            server_url, foreign_text,
        )

    def test_delayed_secondary_concept_mutation_refreshes_owner_not_main(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        work_a = server.ids["work_a"]
        concept_id = page.evaluate(
            """async () => {
                const rows = await (await fetch('/api/concepts')).json();
                const hit = rows.find(row => row.name === 'Culture');
                return hit && hit.id;
            }"""
        )
        self.assertTrue(concept_id)
        held = []
        state_path = "/api/concepts/" + concept_id + "/sync-state"

        def hold_concept_base(route):
            """A Concept save is durable, so what can still be in flight is the
            read of the BASE the edit is measured against -- delayed here the
            way the PATCH used to be."""
            req = route.request
            if req.method == "GET" and urlparse(req.url).path == state_path:
                held.append(route)
                return
            route.fallback()

        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate("id => window.prksNavigate('#/concepts/' + id, { target: 'tile' })", arg=concept_id)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        page.locator(".prks-tile--secondary #prks-concept-edit-def").click()
        page.locator("#prks-modal-confirm .prks-modal-prompt__input").fill("OWNER-SAFE-DEFINITION")
        page.route("**/api/concepts/**", hold_concept_base)
        try:
            page.locator("#prks-modal-confirm-ok").click()
            deadline = time.time() + 8
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(held, "Concept base read was not intercepted")
            main_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
            page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=main_id)
            main_hash = page.evaluate("() => location.hash")
            self.assertIn(work_a, main_hash)
            _continue_held_routes(held)
            held.clear()
            page.wait_for_function(
                """() => {
                    const tile = document.querySelector('.prks-tile--secondary');
                    return !!(tile && tile.innerText.indexOf('OWNER-SAFE-DEFINITION') !== -1);
                }"""
            )
            snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
            self.assertEqual(snap["mainTabId"], main_id)
            self.assertEqual(snap["focusedTabId"], main_id)
            self.assertEqual(page.evaluate("() => location.hash"), main_hash)
        finally:
            _continue_held_routes(held)
            try:
                page.unroute("**/api/concepts/**", hold_concept_base)
            except Exception:
                pass

    def test_ctrl_click_opens_background_work_without_fetch_or_browser_page(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        extra_pages = []
        page.context.on("page", lambda p: extra_pages.append(p))
        detail_gets = []

        def on_request(req):
            path = urlparse(req.url).path
            if req.method == "GET" and path == "/api/works/%s" % work_id:
                detail_gets.append(req.url)

        page.on("request", on_request)
        _open_recent_work_card(page, WORK_A_TITLE)
        self.assertEqual(_workspace_tab_count(page), 1)
        page.locator(".card-title", has_text=WORK_A_TITLE).click(modifiers=["Control"])
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
        self.assertEqual(page.evaluate("() => location.hash"), "#/folders")
        self.assertEqual(_main_tab_title(page), "Folders")
        self.assertEqual(page.locator(".work-detail").count(), 0)
        self.assertEqual(detail_gets, [])
        self.assertEqual(extra_pages, [])
        self.assertEqual(len(page.context.pages), 1)

        page.locator(".prks-workspace-tab").nth(1).locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        page.wait_for_selector(".work-detail")
        self.assertTrue(any(work_id in u for u in detail_gets))
        page.locator(".prks-workspace-tab.is-main .prks-workspace-tab__title", has_text=WORK_A_TITLE).wait_for()
        self.assertEqual(page.locator(".prks-folder-library").count(), 0)

        page.locator(".prks-workspace-tab").nth(0).locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("() => location.hash === '#/folders'")
        page.wait_for_selector(".prks-folder-library")
        # Scoped to the MAIN TILE, like the pdf-viewer assertion below, because
        # a page-wide count is not the claim being made. A tab whose PDF
        # resource is mounted is WARM-PARKED when you switch away
        # (`prksWarmParkTabContext`): its DOM is deliberately kept alive inside
        # the hidden `#prks-tab-warm-parking` host so returning to it is
        # instant. So `.work-detail` legitimately survives this switch, and
        # whether it does depends on whether the PDF finished mounting before
        # the switch -- which is why the page-wide count passed when run alone
        # and failed under parallel load. What must be true is that the Folders
        # tab shows no Work detail.
        self.assertEqual(page.locator(".prks-tile--main").count(), 1)
        self.assertEqual(page.locator('.prks-tile--main .work-detail').count(), 0)
        # And a surviving copy is the PARKED one, not a stray visible render:
        # equal counts hold whether or not the PDF mounted in time, and fail
        # the moment a Work detail exists anywhere the user could see it.
        self.assertEqual(
            page.locator(".work-detail").count(),
            page.locator("#prks-tab-warm-parking .work-detail").count(),
            "a Work detail outside the hidden warm-parking host is visible on the Folders tab")
        self.assertEqual(page.locator('.prks-tile--main [data-prks-role="pdf-viewer"]').count(), 0)

    def test_middle_click_opens_background_person(self):
        server, page, _collector = self._start_app()
        person_id = server.ids["person"]
        extra_pages = []
        page.context.on("page", lambda p: extra_pages.append(p))
        person_gets = []

        def on_request(req):
            path = urlparse(req.url).path
            if req.method == "GET" and path == "/api/persons/%s" % person_id:
                person_gets.append(req.url)

        page.on("request", on_request)
        page.locator('#sidebar a.nav-link[href="#/people"]').click()
        page.wait_for_function("() => location.hash === '#/people'")
        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).wait_for()
        before = _workspace_tab_count(page)
        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).click(button="middle")
        page.wait_for_function(
            "n => document.querySelectorAll('.prks-workspace-tab').length === n",
            arg=before + 1,
        )
        self.assertEqual(page.evaluate("() => location.hash"), "#/people")
        self.assertEqual(page.locator(".person-profile").count(), 0)
        self.assertEqual(person_gets, [])
        self.assertEqual(extra_pages, [])
        self.assertEqual(len(page.context.pages), 1)

    def test_close_selects_right_neighbor_then_home(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        person_id = server.ids["person"]
        page.wait_for_selector(".prks-workspace-tab")
        page.evaluate(
            """async ({ workId, personId }) => {
                await window.prksNavigate('#/people/' + personId, { target: 'new-tab', activate: false });
                await window.prksNavigate('#/works/' + workId, { target: 'new-tab', activate: false });
            }""",
            arg={"workId": work_id, "personId": person_id},
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 3")
        tabs = page.locator(".prks-workspace-tab")
        tabs.nth(1).locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        tabs.nth(1).locator(".prks-workspace-tab__close").click()
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
        self.assertIn("/works/", page.evaluate("() => location.hash"))
        self.assertEqual(_workspace_tab_count(page), 2)
        hash_before_parked = page.evaluate("() => location.hash")
        page.locator(".prks-workspace-tab").nth(0).locator(".prks-workspace-tab__close").click()
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 1")
        self.assertEqual(page.evaluate("() => location.hash"), hash_before_parked)
        page.locator(".prks-workspace-tab__close").click()
        page.wait_for_function("() => location.hash === '#/folders'")
        self.assertEqual(_workspace_tab_count(page), 1)
        self.assertEqual(_main_tab_title(page), "Folders")

    def test_new_tab_palette_opens_person_as_main(self):
        server, page, _collector = self._start_app()
        page.wait_for_selector("#prks-workspace-new-tab")
        page.locator("#prks-workspace-new-tab").click()
        page.wait_for_selector("#prks-command-palette:not([hidden])")
        self.assertIn("Open in new tab", page.locator("#prks-command-palette-title").text_content())
        page.locator("#prks-command-palette-input").fill(PERSON_DISPLAY)
        label = page.locator(
            ".prks-command-palette__option-label",
            has_text=re.compile("^" + re.escape(PERSON_DISPLAY) + "$"),
        )
        label.wait_for()
        page.locator(".prks-command-palette__option").filter(has=label).click()
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        self.assertGreaterEqual(_workspace_tab_count(page), 2)
        page.locator(".person-profile__summary").wait_for()
        self.assertNotEqual(page.evaluate("() => location.hash"), "#/folders")
        self.assertEqual(page.locator(".prks-route-loading").count(), 0)

    def test_pending_research_notes_flush_on_tab_switch(self):
        server, page, _collector = self._start_app()
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector(".CodeMirror")
        page.evaluate(
            """(pid) => window.prksNavigate('#/people/' + pid, { target: 'new-tab', activate: false })""",
            arg=person_id,
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
        unique = "FAST-SWITCH-NOTE-%s" % int(time.time() * 1000)
        page.locator(".CodeMirror").click()
        page.keyboard.press("Control+A")
        page.keyboard.insert_text(unique)
        page.locator('[data-prks-role="editor-status"]', has_text="Drafting").wait_for()
        with page.expect_response(
            lambda r: r.request.method == "POST" and "/api/sync/operations" in r.url and r.ok
        ):
            page.locator(".prks-workspace-tab").nth(1).locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        page.locator(".prks-workspace-tab").nth(0).locator(".prks-workspace-tab__activate").click()
        page.wait_for_selector(".CodeMirror")
        page.wait_for_function(
            """(text) => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const wn = ctx && ctx.getResource ? ctx.getResource('workNotes') : null;
                const ed = wn && wn.editor ? wn.editor : wn;
                return !!(ed && ed.value && ed.value().indexOf(text) !== -1);
            }""",
            arg=unique,
        )

    def test_research_notes_debounce_save_does_not_patch_on_tab_switch(self):
        server, page, _collector = self._start_app()
        person_id = server.ids["person"]
        work_a = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector(".CodeMirror")
        page.evaluate(
            """(pid) => window.prksNavigate('#/people/' + pid, { target: 'new-tab', activate: false })""",
            arg=person_id,
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
        patches = []
        syncs = []

        def on_request(req):
            path = urlparse(req.url).path
            if req.method == "PATCH" and path == "/api/works/" + work_a:
                patches.append(path)
            if req.method == "POST" and path == "/api/sync/operations":
                syncs.append(path)

        page.on("request", on_request)
        unique = "DEBOUNCE-SAVE-NOTE-%s" % int(time.time() * 1000)
        page.locator(".CodeMirror").click()
        page.keyboard.press("Control+A")
        page.keyboard.insert_text(unique)
        page.locator('[data-prks-role="editor-status"]', has_text="Drafting").wait_for()
        page.wait_for_function(
            """() => {
                const el = document.querySelector('[data-prks-role="editor-status"]');
                return !!(el && /All changes saved/i.test(el.innerText || ''));
            }""",
            timeout=15000,
        )
        after_save = len(syncs)
        self.assertGreaterEqual(after_save, 1)
        self.assertEqual(patches, [])
        page.locator(".prks-workspace-tab").nth(1).locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        self.assertEqual(len(syncs), after_save)

    def test_pdf_work_warm_parks_and_resumes_without_reload(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        person_id = server.ids["person"]
        requests = []

        def on_request(req):
            path = urlparse(req.url).path
            if req.method == "GET" and path in (
                "/api/works/" + work_id,
                server.ids["pdf_path"].split("?")[0],
            ):
                requests.append(path)

        page.on("request", on_request)
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        tab_a = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        page.evaluate(
            """(id) => {
                const ctx = window.prksGetTabContext(id);
                window.__prksWarmPdfProbe = {
                    ctx: ctx,
                    root: ctx.root,
                    pdf: ctx.getResource('pdf'),
                    viewer: ctx.getResource('pdf').viewer,
                };
            }""",
            arg=tab_a,
        )
        initial_requests = list(requests)
        page.evaluate(
            """(pid) => window.prksNavigate('#/people/' + pid, { target: 'new-tab', activate: true })""",
            arg=person_id,
        )
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        self.assertEqual(page.locator('.prks-tile--main [data-prks-role="pdf-viewer"]').count(), 0)
        self.assertEqual(page.locator('#prks-tab-warm-parking [data-prks-role="pdf-viewer"]').count(), 1)
        self.assertTrue(
            page.evaluate(
                """(id) => {
                    const ctx = window.prksGetTabContext(id);
                    const p = window.__prksWarmPdfProbe;
                    return ctx === p.ctx && ctx.suspended && ctx.root === p.root &&
                        ctx.getResource('pdf') === p.pdf && p.pdf.viewer === p.viewer;
                }""",
                arg=tab_a,
            )
        )
        flush_counts = page.evaluate(
            """() => {
                const warmPdf = window.__prksWarmPdfProbe.pdf;
                const originalWarmFlush = warmPdf.flushLastPage;
                let warm = 0;
                let cold = 0;
                warmPdf.flushLastPage = function () {
                    warm += 1;
                    return originalWarmFlush.call(warmPdf);
                };
                const coldCtx = window.prksEnsureTabContext('e2e-cold-last-page');
                coldCtx.mount(document.createElement('div'));
                coldCtx.registerResource(coldCtx.resourceTicket(), {
                    kind: 'pdf',
                    value: {
                        flushLastPage: function () { cold += 1; },
                    },
                    suspendable: true,
                    dispose: function () {},
                });
                window.prksUnmountTabContext(coldCtx.tabId, 'cold-park');
                window.prksFlushPdfLastPageToStorage();
                window.dispatchEvent(new Event('pagehide'));
                warmPdf.flushLastPage = originalWarmFlush;
                window.prksDestroyTabContext(coldCtx.tabId);
                return { warm: warm, cold: cold };
            }"""
        )
        self.assertEqual(flush_counts, {"warm": 2, "cold": 0})

        page.evaluate("async (id) => await window.prksWorkspaceActivateTab(id)", arg=tab_a)
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        self.assertEqual(page.locator(".prks-route-loading").count(), 0)
        self.assertTrue(page.locator('.prks-tile--main [data-prks-role="pdf-viewer"] .prks-pdf-page').first.is_visible())
        self.assertTrue(
            page.evaluate(
                """(id) => {
                    const ctx = window.prksGetTabContext(id);
                    const p = window.__prksWarmPdfProbe;
                    return ctx === p.ctx && ctx.mounted && !ctx.suspended && ctx.root === p.root &&
                        ctx.getResource('pdf') === p.pdf && p.pdf.viewer === p.viewer;
                }""",
                arg=tab_a,
            )
        )
        self.assertEqual(requests, initial_requests)

    def test_tab_switch_does_not_rewrite_contextual_back(self):
        server, page, _collector = self._start_app()
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        work_back = _focused_back_href(page)
        page.evaluate(
            """async (pid) => {
                await window.prksNavigate('#/people', { target: 'new-tab', activate: true });
                await window.prksNavigate('#/people/' + pid);
            }""",
            arg=person_id,
        )
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        person_back = _focused_back_href(page)
        page.locator(".prks-workspace-tab").nth(0).locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        self.assertEqual(_focused_back_href(page), work_back)
        page.locator(".prks-workspace-tab").nth(1).locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        self.assertEqual(_focused_back_href(page), person_back)

    def test_browser_back_forward_keeps_parked_tab(self):
        server, page, _collector = self._start_app()
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        page.evaluate(
            """(pid) => window.prksNavigate('#/people/' + pid)""",
            arg=person_id,
        )
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        page.evaluate("() => window.prksNavigate('#/concepts', { target: 'new-tab', activate: false })")
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
        page.go_back()
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        self.assertEqual(_workspace_tab_count(page), 2)
        page.go_forward()
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        self.assertEqual(_workspace_tab_count(page), 2)

    def test_browser_back_after_typed_hash_renders_earlier_work(self):
        server, page, _collector = self._start_app()
        work_a = server.ids["work_a"]
        work_b = server.ids["work_b"]
        shown_work = """(id) => {
            const ctx = window.prksGetMainTabContext();
            const ws = ctx && ctx.root && ctx.root.querySelector('.work-workspace[data-work-id]');
            return !!ws && ws.getAttribute('data-work-id') === id;
        }"""
        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_function(shown_work, arg=work_a)
        page.goto(server.origin + "/#/works/" + work_b)
        page.wait_for_function(shown_work, arg=work_b)
        page.goto(server.origin + "/#/concepts")
        page.locator("h2", has_text="Concepts").wait_for()
        page.go_back()
        page.wait_for_function(shown_work, arg=work_b)
        page.go_back()
        page.wait_for_function("(id) => location.hash === '#/works/' + id", arg=work_a)
        page.wait_for_function(shown_work, arg=work_a)
        page.locator(".prks-workspace-tab", has_text=WORK_A_TITLE).wait_for()
        self.assertEqual(_workspace_tab_count(page), 1)
        page.go_forward()
        page.wait_for_function(shown_work, arg=work_b)

    def test_pdf_leave_guard_skips_parked_open_blocks_activated(self):
        server, page, _collector = self._start_app()
        work_id = server.ids["work_a"]
        person_id = server.ids["person"]
        work_hash = "#/works/" + work_id
        person_gets = []

        def on_request(req):
            path = urlparse(req.url).path
            if req.method == "GET" and path == "/api/persons/%s" % person_id:
                person_gets.append(req.url)

        page.on("request", on_request)
        dialogs = []

        def on_dialog(dialog):
            dialogs.append(dialog.message)
            dialog.dismiss()

        page.on("dialog", on_dialog)
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.wait_for_selector("a.work-linked-persons__chip-link")
        page.evaluate(
            """() => {
                window.prksHasPendingWorkAnnotationSync = function () { return true; };
            }"""
        )
        tabs_before = _workspace_tab_count(page)
        denied = page.evaluate(
            """async (pid) => {
                return await window.prksNavigate('#/people/' + pid, { target: 'new-tab', activate: true });
            }""",
            arg=person_id,
        )
        self.assertFalse(denied)
        self.assertEqual(_workspace_tab_count(page), tabs_before)
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)
        self.assertGreaterEqual(page.locator(".work-detail").count(), 1)
        self.assertEqual(page.locator(".person-profile").count(), 0)
        self.assertEqual(person_gets, [])
        self.assertEqual(len(dialogs), 1)
        self.assertIn("PDF annotation sync", dialogs[0])

        page.locator("a.work-linked-persons__chip-link", has_text=PERSON_DISPLAY).click(
            modifiers=["Control"]
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)
        self.assertEqual(_workspace_tab_count(page), tabs_before + 1)
        self.assertGreaterEqual(page.locator(".work-detail").count(), 1)
        self.assertEqual(page.locator(".person-profile").count(), 0)
        self.assertEqual(person_gets, [])
        self.assertEqual(len(dialogs), 1)

        page.locator(".prks-workspace-tab").nth(1).locator(".prks-workspace-tab__activate").click()
        self.assertEqual(len(dialogs), 2)
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)
        self.assertEqual(_workspace_tab_count(page), tabs_before + 1)
        self.assertGreaterEqual(page.locator(".work-detail").count(), 1)
        self.assertEqual(page.locator(".person-profile").count(), 0)
        self.assertEqual(person_gets, [])


_ONE_STACKED_ROOT = """() => document.querySelectorAll('.prks-tab-root').length === 1"""


def _tab_root_id(page):
    return page.evaluate(
        """() => {
            const el = document.querySelector('.prks-tab-root');
            return el ? el.getAttribute('data-prks-tab-id') : null;
        }"""
    )


def _host_child_classes(page):
    return page.evaluate(
        """() => {
            const host = document.getElementById('page-content');
            return Array.from(host.children).map((el) => el.className || '');
        }"""
    )


class TabContextHostRootTests(_BrowserE2E):
    def _assert_single_mounted_root(self, page, expected_id=None):
        page.wait_for_function(_ONE_STACKED_ROOT)
        self.assertEqual(page.locator(".prks-tab-root").count(), 1)
        classes = _host_child_classes(page)
        self.assertEqual(len(classes), 1)
        self.assertIn("prks-workspace-canvas", classes[0])
        rid = _tab_root_id(page)
        if expected_id is not None:
            self.assertEqual(rid, expected_id)
        return rid

    def test_person_edit_keeps_same_tab_root(self):
        _server, page, _collector = self._start_app()
        page.locator('#sidebar a.nav-link[href="#/people"]').click()
        page.wait_for_function("() => location.hash === '#/people'")
        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).click()
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        page.locator(".person-profile__summary").wait_for()
        root_id = self._assert_single_mounted_root(page)
        self.assertGreaterEqual(
            page.locator(".prks-tab-root .person-profile").count(),
            1,
        )
        page.locator(".person-profile__works-action", has_text="Edit relationships").click()
        page.wait_for_selector(".person-profile__work-card-wrap")
        self._assert_single_mounted_root(page, root_id)
        self.assertGreaterEqual(
            page.locator(".prks-tab-root .person-profile").count(),
            1,
        )
        page.locator(".person-profile__works-action", has_text="Done").click()
        self._assert_single_mounted_root(page, root_id)
        page.locator('.person-sidebar-summary .prks-btn--primary', has_text="Edit profile").click()
        page.wait_for_selector("#pd-about")
        page.fill("#pd-about", "Host-root profile save")
        page.locator("#pd-save-btn").click()
        page.wait_for_selector(".person-profile__summary")
        page.locator(".person-profile__about", has_text="Host-root profile save").wait_for()
        self._assert_single_mounted_root(page, root_id)
        self.assertGreaterEqual(
            page.locator(".prks-tab-root .person-profile").count(),
            1,
        )

    def test_playlist_refresh_keeps_same_tab_root(self):
        _server, page, _collector = self._start_app()
        page.locator('#sidebar a.nav-link[href="#/playlists"]').click()
        page.wait_for_function("() => location.hash === '#/playlists'")
        page.evaluate("() => openModal('playlist-modal')")
        page.wait_for_selector("#playlist-title")
        page.fill("#playlist-title", "E2E Host Playlist")
        page.locator("#save-playlist-btn").click()
        page.wait_for_function("() => location.hash.indexOf('#/playlists/') === 0")
        page.locator(".prks-playlist-detail").wait_for()
        root_id = self._assert_single_mounted_root(page)
        page.locator("#prks-playlist-edit-btn").click()
        page.wait_for_selector("#prks-playlist-edit-desc")
        page.fill("#prks-playlist-edit-desc", "Refreshed in owner root")
        page.locator("#prks-playlist-edit-save").click()
        page.wait_for_function(
            """() => {
                const el = document.querySelector('.prks-tab-root');
                return !!(el && el.innerText && el.innerText.indexOf('Refreshed in owner root') !== -1);
            }"""
        )
        self._assert_single_mounted_root(page, root_id)
        self.assertGreaterEqual(
            page.locator(".prks-tab-root .prks-playlist-detail").count(),
            1,
        )

    def test_delayed_playlist_save_cannot_repaint_newer_same_tab_route(self):
        """A save still in flight when the tab has moved on must not repaint it.

        A Playlist save is durable, so what can still be in flight is the read
        of the BASE the edit is measured against. That base is pinned when Edit
        opens and Save awaits it, so the read is held from Edit onwards. The playlist is synchronized first on purpose:
        the base of one this device created and has not sent is its own
        construction payload, which needs no read at all and so could not be
        delayed.
        """
        _server, page, _collector = self._start_app()
        page.evaluate("() => window.prksNavigate('#/playlists')")
        page.wait_for_function("() => location.hash === '#/playlists'")
        playlist_id = page.evaluate("() => createPlaylist('E2E Stale Playlist', 'Before')")
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=30000,
            message="the playlist creation never reached the server",
        )
        page.evaluate(
            "id => window.prksNavigate('#/playlists/' + encodeURIComponent(id))",
            arg=playlist_id,
        )
        page.wait_for_selector(".prks-playlist-detail")
        held = []
        state_path = "/api/playlists/" + playlist_id + "/sync-state"

        def hold_playlist_base(route):
            req = route.request
            if req.method == "GET" and urlparse(req.url).path == state_path:
                held.append(route)
                return
            route.fallback()

        page.route("**/api/playlists/**", hold_playlist_base)
        try:
            page.locator("#prks-playlist-edit-btn").click()
            page.wait_for_selector("#prks-playlist-edit-save")
            page.fill("#prks-playlist-edit-desc", "Delayed stale response")
            page.locator("#prks-playlist-edit-save").click()
            deadline = time.time() + 8
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(held, "Playlist base read was not intercepted")
            # The hold is armed from Edit, so prove Save itself is waiting on it.
            page.wait_for_function(
                "() => { const b = document.querySelector('#prks-playlist-edit-save');"
                " return !!b && b.textContent.indexOf('Saving') !== -1; }",
                timeout=5000)
            page.evaluate("() => window.prksNavigate('#/folders')")
            page.wait_for_function("() => location.hash === '#/folders'")
            page.wait_for_selector(".prks-folder-library")
            # The pressed Save is not queued yet: a reload or tab close MUST still warn.
            self.assertTrue(page.evaluate(
                "() => { const e = new Event('beforeunload', { cancelable: true });"
                " window.dispatchEvent(e); return e.defaultPrevented; }"))
            root_id = _tab_root_id(page)
            _continue_held_routes(held)
            held.clear()
            page.wait_for_timeout(500)
            self.assertEqual(page.evaluate("() => location.hash"), "#/folders")
            self.assertEqual(_tab_root_id(page), root_id)
            self.assertEqual(page.locator(".prks-folder-library").count(), 1)
            self.assertEqual(page.locator(".prks-playlist-detail").count(), 0)
            # The Save outlived its route: once the base reads answer, the description reaches the server.
            _continue_held_routes(held)
            held.clear()
            page.unroute("**/api/playlists/**", hold_playlist_base)
            wait_for_async(
                page,
                "id => fetch('/api/playlists/' + encodeURIComponent(id))"
                ".then(r => r.json()).then(p => p.description === 'Delayed stale response')",
                arg=playlist_id,
                timeout=30000,
                message="the Save pressed before leaving never reached the server",
            )
        finally:
            _continue_held_routes(held)
            try:
                page.unroute("**/api/playlists/**", hold_playlist_base)
            except Exception:
                pass

    def test_folder_create_refresh_stays_in_tab_root(self):
        _server, page, _collector = self._start_app()
        page.locator('#sidebar a.nav-link[href="#/folders"]').click()
        page.wait_for_function("() => location.hash === '#/folders'")
        page.wait_for_selector(".prks-folder-library")
        root_id = self._assert_single_mounted_root(page)
        page.evaluate("() => openModal('folder-modal')")
        page.wait_for_selector("#folder-title")
        page.fill("#folder-title", "E2E Host Folder")
        page.locator("#save-folder-btn").click()
        page.wait_for_selector(".prks-folder-library")
        page.get_by_text("E2E Host Folder").wait_for()
        self._assert_single_mounted_root(page, root_id)
        self.assertGreaterEqual(
            page.locator(".prks-tab-root .prks-folder-library").count(),
            1,
        )
        self.assertEqual(page.evaluate("() => location.hash"), "#/folders")

    def test_processing_files_refresh_keeps_tab_root(self):
        """Refreshing Files for Processing reloads it inside the same tab root.

        The route shows the managed upload queue (§11.5), never the retired
        inbox page.
        """
        _server, page, _collector = self._start_app()
        refresh = "[data-prks-processing-queue] [data-processing-refresh]"
        page.locator('#sidebar a.nav-link[href="#/processing-files"]').click()
        page.wait_for_function("() => location.hash === '#/processing-files'")
        page.locator(refresh).wait_for()
        page.locator("h2.prks-page-title", has_text="Files for Processing").wait_for()
        self.assertEqual(page.locator("#prks-processing-refresh").count(), 0,
                         "the retired inbox page is never shown")
        root_id = self._assert_single_mounted_root(page)
        page.locator(refresh).click()
        page.wait_for_function(
            """(sel) => {
                const b = document.querySelector(sel);
                return !!(b && !b.disabled && b.textContent && b.textContent.indexOf('Refresh') !== -1);
            }""",
            arg=refresh,
        )
        self._assert_single_mounted_root(page, root_id)
        self.assertGreaterEqual(
            page.locator(".prks-tab-root " + refresh).count(),
            1,
        )

    def test_an_acknowledgement_never_publishes_into_another_works_editor(self):
        """One panel is shared by every tab, so an acknowledgement that arrives
        while a DIFFERENT Work owns it must not write into what is on screen.

        Work A's Title is saved with the send held, so its operation is still
        unacknowledged. A second tab opens Work B and its own metadata editor
        -- the same `#meta-title` element id, now belonging to B. Releasing the
        send acknowledges A. A's own cached record must take the new title; B's
        input, entity and panel must be untouched."""
        server, page, _collector = self._start_app()
        work_a = server.ids["work_a"]
        work_b = server.ids["work_b"]
        held = []

        def hold_send(route):
            # Hold the FIRST send only. A retry after the release must be
            # allowed through, or the operation can never retire and the test
            # would be waiting on its own route handler.
            if held:
                route.fallback()
                return
            held.append(route)

        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector(".work-detail")
        page.locator("#panel-content").get_by_role("button", name="Edit metadata", exact=True).click()
        page.wait_for_selector("#meta-title")
        page.wait_for_function(
            "() => { const b = document.getElementById('save-work-metadata-btn');"
            "        return !!b && !b.disabled; }"
        )
        # Opening the Work queued its own operation; the held send must be A's save.
        _wait_queue_drained(page)
        page.route("**/api/sync/operations", hold_send)
        try:
            page.fill("#meta-title", "E2E Research Work Saved")
            page.locator("#save-work-metadata-btn").click()
            deadline = time.time() + 8
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(held, "Work A's operation was never sent")

            # A durable save leaves nothing unsaved, so leaving A must not ask
            # to discard anything -- the edit is already safe.
            page.evaluate(
                """(id) => { void window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: true }); }""",
                arg=work_b,
            )
            page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
            self.assertEqual(page.locator("#prks-modal-confirm:not(.hidden)").count(), 0)
            page.wait_for_function("id => location.hash.indexOf('#/works/' + id) === 0", arg=work_b)
            page.wait_for_selector(".work-detail")
            page.locator("#panel-content").get_by_role("button", name="Edit metadata", exact=True).click()
            page.wait_for_selector("#meta-title")
            page.wait_for_function(
                "() => { const b = document.getElementById('save-work-metadata-btn');"
                "        return !!b && !b.disabled; }"
            )
            self.assertEqual(page.input_value("#meta-title"), WORK_B_TITLE)

            _continue_held_routes(held)
            wait_for_async(
                page,
                "() => prksSync.store.listOperations().then(r => r.length === 0)",
                timeout=20000,
                message="Work A's operation never retired",
            )
            page.wait_for_timeout(300)

            # B's on-screen editor, entity and panel are untouched by A's ACK.
            self.assertEqual(page.input_value("#meta-title"), WORK_B_TITLE)
            after = page.evaluate(
                """() => {
                    const ctx = window.prksGetFocusedTabContext();
                    const work = ctx && ctx.getEntity ? ctx.getEntity('work') : null;
                    return { workId: work && work.id, title: work && work.title };
                }"""
            )
            self.assertEqual(after["workId"], work_b)
            self.assertEqual(after["title"], WORK_B_TITLE)
            self.assertEqual(_server_work_title(server, work_b), WORK_B_TITLE)
        finally:
            _continue_held_routes(held)
            try:
                page.unroute("**/api/sync/operations", hold_send)
            except Exception:
                pass

        # A kept its own acknowledgement: its record, and the server, hold it.
        self.assertEqual(_server_work_title(server, work_a), "E2E Research Work Saved")
        page.locator(".prks-workspace-tab").nth(0).locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("id => location.hash.indexOf('#/works/' + id) === 0", arg=work_a)
        page.wait_for_selector(".work-detail")
        page.wait_for_function(
            "() => { const ctx = window.prksGetFocusedTabContext();"
            "        const w = ctx && ctx.getEntity('work');"
            "        return !!w && w.title === 'E2E Research Work Saved'; }"
        )

    def test_an_unfocused_owner_settles_its_own_work_and_not_the_panel(self):
        """The pure-focus race, on the durable path.

        Work A is Main and Work B a tiled Secondary. A's Title is saved while A
        still owns the shared panel; then focus moves to B -- no navigation, no
        parking -- so B owns the panel before A's operation is acknowledged.
        A's acknowledgement must still settle A's own tab context, and must
        touch nothing that now belongs to B."""
        server, page, _collector = self._start_app()
        work_a = server.ids["work_a"]
        work_b = server.ids["work_b"]
        held = []

        def hold_send(route):
            # The first send only; a retry after the release must get through.
            if held:
                route.fallback()
                return
            held.append(route)

        _open_work_from_home(page, WORK_A_TITLE)
        main_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")

        page.evaluate("(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })", arg=work_b)
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return !!(
                    snap && snap.mode === 'tiled' &&
                    snap.secondaryTree && snap.secondaryTree.type === 'leaf' &&
                    snap.focusedTabId === snap.secondaryTree.tabId
                );
            }"""
        )
        work_b_tab_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")

        # Refocus A (still Main) before entering metadata edit -- A must own the panel to do so.
        page.evaluate("(id) => window.prksWorkspaceFocusTab(id)", arg=main_id)
        page.wait_for_function("(id) => window.prksWorkspaceSnapshot().focusedTabId === id", arg=main_id)
        # Tiled mode makes the shared right panel a dismissible overlay -- open it for real.
        page.locator("#prks-mobile-details-btn").click()
        page.wait_for_function("() => document.body.classList.contains('prks-right-panel-open')")
        page.locator("#panel-content button", has_text="Edit metadata").click()
        page.locator("#meta-title").wait_for()
        page.wait_for_function(
            "() => { const b = document.getElementById('save-work-metadata-btn');"
            "        return !!b && !b.disabled; }"
        )
        # Opening A and B queued their own operations. Let them land first, so
        # the held send is A's Title save and nothing of B's settles later.
        _wait_queue_drained(page)

        page.route("**/api/sync/operations", hold_send)
        try:
            page.fill("#meta-title", "Saved While Unfocused")
            page.locator("#save-work-metadata-btn").click()
            deadline = time.time() + 8
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(held, "Work A's operation was never sent")

            # Focus B by pure focus switch -- no navigate/park/close touches A at all.
            page.evaluate("(id) => window.prksWorkspaceFocusTab(id)", arg=work_b_tab_id)
            page.wait_for_function(
                "(id) => window.prksWorkspaceSnapshot().focusedTabId === id", arg=work_b_tab_id
            )
            self.assertEqual(
                page.evaluate("() => document.getElementById('panel-content').dataset.prksOwnerTabId"),
                work_b_tab_id,
            )
            before = page.evaluate(
                """(id) => {
                    const ctx = window.prksGetTabContext(id);
                    const work = ctx && ctx.getEntity ? ctx.getEntity('work') : null;
                    const panel = document.getElementById('panel-content');
                    // The tag sync notice can mount after render, while
                    // people and reminder statuses can settle independently.
                    // Normalize only these transient notices, preserving all
                    // panel data and controls (including Copy BibTeX).
                    const stable = panel && panel.cloneNode(true);
                    if (stable) {
                        stable.querySelectorAll('[data-work-tag-sync]')
                            .forEach(node => node.remove());
                        stable.querySelectorAll('[data-prks-role="work-people-sync"], .prks-private-notes-status')
                            .forEach(node => node.replaceChildren());
                    }
                    return {
                        title: work && work.title,
                        panel: stable ? stable.innerHTML : '',
                    };
                }""",
                arg=work_b_tab_id,
            )
            self.assertEqual(before["title"], WORK_B_TITLE)

            _continue_held_routes(held)
            page.wait_for_function(
                "(id) => { const w = window.prksGetTabContext(id).getEntity('work'); return w && w.title === 'Saved While Unfocused'; }",
                arg=main_id,
            )
            # Entity title updates before the durable ACK is completely retired.
            # A fixed sleep can resume mid-finalization and yield a false
            # unsaved-leave refusal; wait for the actual sync invariant.
            wait_for_async(
                page,
                "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
                timeout=20000,
                message="Work A's saved operation never retired before route leave",
            )

            # B's panel/entity are completely untouched by A's background acknowledgement.
            after = page.evaluate(
                """(id) => {
                    const ctx = window.prksGetTabContext(id);
                    const work = ctx && ctx.getEntity ? ctx.getEntity('work') : null;
                    const panel = document.getElementById('panel-content');
                    // The tag sync notice can mount after render, while
                    // people and reminder statuses can settle independently.
                    // Normalize only these transient notices, preserving all
                    // panel data and controls (including Copy BibTeX).
                    const stable = panel && panel.cloneNode(true);
                    if (stable) {
                        stable.querySelectorAll('[data-work-tag-sync]')
                            .forEach(node => node.remove());
                        stable.querySelectorAll('[data-prks-role="work-people-sync"], .prks-private-notes-status')
                            .forEach(node => node.replaceChildren());
                    }
                    return {
                        title: work && work.title,
                        panel: stable ? stable.innerHTML : '',
                        ownerTabId: panel ? panel.dataset.prksOwnerTabId : '',
                    };
                }""",
                arg=work_b_tab_id,
            )
            self.assertEqual(after["title"], WORK_B_TITLE)
            self.assertEqual(after["panel"], before["panel"])
            self.assertEqual(after["ownerTabId"], work_b_tab_id)

            state_a = page.evaluate(
                """(id) => {
                    const ctx = window.prksGetTabContext(id);
                    const work = ctx && ctx.getEntity ? ctx.getEntity('work') : null;
                    return {
                        routeHash: ctx && ctx.route ? ctx.route.hash : null,
                        destroyed: !!(ctx && ctx.destroyed),
                        title: work && work.title,
                    };
                }""",
                arg=main_id,
            )
            self.assertFalse(state_a["destroyed"])
            self.assertEqual(state_a["routeHash"], "#/works/" + work_a)
            self.assertEqual(state_a["title"], "Saved While Unfocused")
        finally:
            _continue_held_routes(held)
            try:
                page.unroute("**/api/sync/operations", hold_send)
            except Exception:
                pass

        self.assertEqual(_server_work_title(server, work_a), "Saved While Unfocused")
        # Refocusing A shows the saved title, and leaving carries no stale draft:
        # a durable save left nothing unsaved to confirm about.
        page.evaluate("(id) => window.prksWorkspaceFocusTab(id)", arg=main_id)
        page.wait_for_function("(id) => window.prksWorkspaceSnapshot().focusedTabId === id", arg=main_id)
        page.wait_for_function(
            "() => { const el = document.getElementById('meta-title');"
            "        return !!el && el.value === 'Saved While Unfocused'; }"
        )
        page.evaluate("() => { void window.prksNavigate('#/folders'); }")
        page.wait_for_function("() => location.hash === '#/folders'")
        self.assertEqual(page.locator("#prks-modal-confirm:not(.hidden)").count(), 0)

    def test_non_focused_work_render_does_not_steal_right_panel(self):
        server, page, _collector = self._start_app()
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector(".work-detail")
        page.locator("#panel-content .card-title").first.wait_for()
        result = page.evaluate(
            """async (workBId) => {
                const focused = window.prksGetFocusedTabContext();
                const panel = document.getElementById('panel-content');
                const beforeOwner = panel.dataset.prksOwnerTabId;
                const beforeTitle = panel.querySelector('.card-title');
                const beforeWork = focused && focused.getEntity ? focused.getEntity('work') : null;
                const host = document.createElement('div');
                host.id = 'prks-test-secondary-host';
                host.style.display = 'none';
                document.body.appendChild(host);
                const ctxB = window.prksEnsureTabContext('prks-test-secondary');
                ctxB.mount(host);
                const workB = await fetchWorkDetails(workBId);
                await window.prksMountWorkDetail(ctxB, ctxB.root, workB, { generation: ctxB.generation, workId: workBId });
                const afterFocused = window.prksGetFocusedTabContext();
                const afterWork = afterFocused && afterFocused.getEntity ? afterFocused.getEntity('work') : null;
                const out = {
                    focusedWorkId: afterWork && afterWork.id,
                    beforeWorkId: beforeWork && beforeWork.id,
                    bWorkId: ctxB.getEntity && ctxB.getEntity('work') && ctxB.getEntity('work').id,
                    panelOwnerKept: panel.dataset.prksOwnerTabId === beforeOwner,
                    panelKept: panel.querySelector('.card-title') === beforeTitle,
                };
                if (typeof window.prksDestroyTabContext === 'function') {
                    window.prksDestroyTabContext('prks-test-secondary');
                }
                if (host.parentNode) host.parentNode.removeChild(host);
                return out;
            }""",
            arg=work_b,
        )
        self.assertEqual(result["focusedWorkId"], result["beforeWorkId"])
        self.assertEqual(result["bWorkId"], work_b)
        self.assertNotEqual(result["bWorkId"], result["focusedWorkId"])
        self.assertTrue(result["panelOwnerKept"])
        self.assertTrue(result["panelKept"])

    def test_person_group_save_does_not_navigate_other_tab(self):
        _server, page, _collector = self._start_app()
        held = []
        hold_active = {"on": False}
        page.evaluate("() => window.prksNavigate('#/people/groups')")
        page.wait_for_function("() => location.hash === '#/people/groups'")
        page.wait_for_selector(".prks-group-library")
        page.evaluate("() => openModal('group-modal')")
        page.wait_for_selector("#group-name")
        page.fill("#group-name", "E2E Owner Group")
        page.locator("#save-group-btn").click()
        page.wait_for_function("() => location.hash.indexOf('#/people/groups/') === 0")
        group_id = _person_group_id_from_hash(page)
        # While CREATE_PERSON_GROUP is unsettled, acknowledgedGroupBase uses the
        # create payload at revision 0 and never GETs /sync-state — so the hold
        # below would miss. Wait until construction has retired, then warm the
        # revision-base read before arming the hold (Person-profile pattern).
        _wait_person_group_create_settled(page, group_id)

        # There is no Group PATCH any more: the save is durable. What it DOES
        # await is the revision base it measures the edit against, pinned when
        # Edit opens, so Edit opens with the hold armed and that read is the
        # in-flight window this test needs.
        sync_path = "/api/person-groups/%s/sync-state" % group_id

        def hold_group_state(route):
            req = route.request
            if (hold_active["on"]
                    and req.method == "GET"
                    and urlparse(req.url).path == sync_path):
                held.append(route)
                return
            route.fallback()

        page.route("**/api/person-groups/**", hold_group_state)
        try:
            _warm_person_group_sync_state(page, group_id)
            hold_active["on"] = True
            page.locator("#panel-content button", has_text="Edit group").click()
            page.wait_for_selector("#gd-save-btn")
            page.locator("#gd-save-btn").click()
            deadline = time.time() + 8
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(held, "the Group's revision base read was not intercepted")
            save_btn = page.locator("#gd-save-btn")
            self.assertTrue(save_btn.is_disabled())
            self.assertEqual(save_btn.get_attribute("aria-busy"), "true")
            self.assertEqual(save_btn.inner_text(), "Saving…")
            page.evaluate("() => window.prksNavigate('#/folders', { target: 'new-tab', activate: true })")
            page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
            page.wait_for_function("() => location.hash === '#/folders'")
            hold_active["on"] = False
            _continue_held_routes(held)
            page.wait_for_timeout(400)
            self.assertEqual(page.evaluate("() => location.hash"), "#/folders")
        finally:
            hold_active["on"] = False
            _continue_held_routes(held)
            try:
                page.unroute("**/api/person-groups/**", hold_group_state)
            except Exception:
                pass

    def test_group_metadata_save_failure_restores_button_for_retry(self):
        _server, page, collector = self._start_app()
        page.evaluate("() => window.prksNavigate('#/people/groups')")
        page.wait_for_function("() => location.hash === '#/people/groups'")
        page.wait_for_selector(".prks-group-library")
        page.evaluate("() => openModal('group-modal')")
        page.wait_for_selector("#group-name")
        page.fill("#group-name", "E2E Retry Group")
        page.locator("#save-group-btn").click()
        page.wait_for_function("() => location.hash.indexOf('#/people/groups/') === 0")

        group_id = _person_group_id_from_hash(page)
        # Pending CREATE_PERSON_GROUP skips the /sync-state GET (revision 0 from
        # the create payload). Retire construction, warm a successful base read
        # with the hold off, then arm and open Edit -- the base is pinned there
        # and Save awaits it, so that GET is the interceptable window.
        _wait_person_group_create_settled(page, group_id)
        held = []
        hold_active = {"on": False}
        fail_next = {"value": True}
        sync_path = "/api/person-groups/%s/sync-state" % group_id

        # Save re-reads a base it could not pin, within the same click, so a
        # failed save needs that second read to fail as well.
        fail_repin = {"value": False}

        def hold_then_fail_once(route):
            req = route.request
            is_base_read = req.method == "GET" and urlparse(req.url).path == sync_path
            if hold_active["on"] and is_base_read and fail_next["value"]:
                held.append(route)
                return
            if is_base_read and fail_repin["value"]:
                fail_repin["value"] = False
                route.fulfill(status=500, content_type="application/json", body='{"error": "stub failure"}')
                return
            route.fallback()

        page.route("**/api/person-groups/**", hold_then_fail_once)
        try:
            _warm_person_group_sync_state(page, group_id)
            # Without the pair its create ACK seeded, this device has no base.
            page.evaluate("id => createPrksOfflineStore().deleteEntity('person-group-edit-base', id)", group_id)
            hold_active["on"] = True
            page.locator("#panel-content button", has_text="Edit group").click()
            page.wait_for_selector("#gd-save-btn")
            self.assertIsNone(page.locator("#gd-save-btn").get_attribute("aria-busy"))
            save_btn = page.locator("#gd-save-btn")
            # Dirty a field so Save measures a real edit against the pinned base.
            page.fill("#gd-name", "E2E Retry Group Renamed")
            save_btn.click()
            deadline = time.time() + 8
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(held, "the Group's revision base read was not intercepted")

            # Busy state must actually be visible while the request is pending --
            # not just absent-both-before-and-after by coincidence.
            self.assertTrue(save_btn.is_disabled())
            self.assertEqual(save_btn.get_attribute("aria-busy"), "true")
            self.assertEqual(save_btn.inner_text(), "Saving…")

            fail_next["value"] = False
            hold_active["on"] = False
            # A base this device cannot read is the one thing that still stops a
            # durable save: without the group's revisions the edit would have to
            # guess, and guessing is what a base revision exists to prevent.
            fail_repin["value"] = True
            held.pop().fulfill(status=500, content_type="application/json", body='{"error": "stub failure"}')
            status = page.locator('[data-prks-role="group-edit-status"] [data-prks-edit-status="error"]')
            status.wait_for()
            self.assertFalse(fail_repin["value"], "Save did not re-read the base it could not pin")
            self.assertIn("cannot be edited offline yet", status.inner_text())
            self.assertFalse(page.locator("#prks-modal-confirm:not(.hidden)").is_visible(),
                             "the refusal is inline, not a modal")
            # The stub 500 was deliberate -- don't fail teardown's assert_clean on it.
            collector.http_5xx.clear()
            collector.console_errors.clear()

            # Failure must restore the button for a retry -- no permanently
            # stuck "Saving…" / disabled / aria-busy state. #gd-save-btn's
            # static markup carries no aria-busy attribute, so exact-state
            # restoration means the attribute is absent again, not "false".
            self.assertFalse(save_btn.is_disabled())
            self.assertIsNone(save_btn.get_attribute("aria-busy"))
            self.assertEqual(save_btn.inner_text(), "Save changes")

            # A restored HTML snapshot can look correct until Vue translates
            # the existing button. Keep the same node through both changes.
            button = save_btn.element_handle()
            page.evaluate("() => window.prksI18n.setPreference('en-XA')")
            page.wait_for_function("""button => button.isConnected &&
                button.innerText !== 'Save changes' &&
                button.innerText === window.prksI18n.t('personGroups.detail.saveChanges')""", arg=button)
            page.evaluate("() => window.prksI18n.setPreference('en')")
            page.wait_for_function("button => button.isConnected && button.innerText === 'Save changes'", arg=button)

            save_btn.click()
            page.wait_for_selector("#gd-save-btn", state="hidden")
            page.locator("#panel-content button", has_text="Edit group").wait_for()
        finally:
            hold_active["on"] = False
            _continue_held_routes(held)
            try:
                page.unroute("**/api/person-groups/**", hold_then_fail_once)
            except Exception:
                pass


def _workspace_ids(page):
    return page.evaluate(
        """() => {
            const snap = window.prksWorkspaceSnapshot && window.prksWorkspaceSnapshot();
            const debug = window.prksTabContextDebugSnapshot && window.prksTabContextDebugSnapshot();
            return {
                mode: snap && snap.mode,
                mainTabId: snap && snap.mainTabId,
                focusedTabId: snap && snap.focusedTabId,
                secondaryTabId: snap && snap.secondaryTree && snap.secondaryTree.tabId,
                hash: location.hash,
                title: document.title,
                mountedCount: debug && debug.mountedCount,
            };
        }"""
    )


def _flush_workspace(page):
    page.evaluate(
        """() => {
            if (window.prksFlushWorkspacePersistence) window.prksFlushWorkspacePersistence();
        }"""
    )


def _logical_workspace(page):
    return page.evaluate(
        """() => {
            function strip(node) {
                if (!node) return null;
                if (node.type === 'leaf') return { type: 'leaf', tabId: node.tabId };
                return {
                    type: 'split',
                    axis: node.axis,
                    ratio: node.ratio,
                    first: strip(node.first),
                    second: strip(node.second),
                };
            }
            const snap = window.prksWorkspaceSnapshot();
            const debug = window.prksTabContextDebugSnapshot && window.prksTabContextDebugSnapshot();
            const mountedIds = ((debug && debug.contexts) || [])
                .filter(function (c) { return c.mounted; })
                .map(function (c) { return c.tabId; })
                .sort();
            return {
                tabIds: snap.tabs.map(function (t) { return t.id; }),
                routes: snap.tabs.map(function (t) { return t.route; }),
                mainTabId: snap.mainTabId,
                mode: snap.mode,
                mainSplitRatio: snap.mainSplitRatio,
                tree: strip(snap.secondaryTree),
                mountedCount: debug && debug.mountedCount,
                mountedIds: mountedIds,
                hash: location.hash,
                visualTiled: !!(window.prksWorkspaceVisualTiled && window.prksWorkspaceVisualTiled()),
            };
        }"""
    )


def _reload_workspace(page):
    _flush_workspace(page)
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector("#sidebar")
    page.wait_for_function("() => window.__prksWorkspaceReady === true")


def _open_workspace_at_hash(page, origin, hash_route):
    """Full document load at `hash_route` so startup URL reconciliation runs."""
    if not hash_route.startswith("#"):
        hash_route = "#" + hash_route
    page.goto("about:blank", wait_until="domcontentloaded")
    page.goto(origin + "/" + hash_route, wait_until="domcontentloaded")
    page.wait_for_selector("#sidebar")
    page.wait_for_function("() => window.__prksWorkspaceReady === true")


def _workspace_persistable(page):
    return page.evaluate(
        """() => {
            const snap = window.prksWorkspaceSnapshot();
            const serialized = window.prksSerializeWorkspaceSnapshot && window.prksSerializeWorkspaceSnapshot(snap);
            return !!(serialized && window.prksValidateWorkspaceSnapshot(serialized));
        }"""
    )


def _open_work_work_split(page, server):
    """Work A Main, Work B Secondary, both PDFs ready. Returns (work_a, work_b, ids)."""
    work_a = server.ids["work_a"]
    work_b = server.ids["work_b"]
    _open_work_from_home(page, WORK_A_TITLE)
    _wait_pdf_viewer(page)
    page.evaluate(
        """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
        arg=work_b,
    )
    page.wait_for_function("() => document.querySelectorAll('.work-detail').length === 2")
    page.wait_for_function(
        """() => {
            const snap = window.prksWorkspaceSnapshot();
            return snap && snap.mode === 'tiled' && snap.secondaryTree && snap.secondaryTree.type === 'leaf';
        }"""
    )
    ids = _workspace_ids(page)
    _wait_pdf_tab(page, ids["mainTabId"])
    _wait_pdf_tab(page, ids["secondaryTabId"])
    page.wait_for_selector(".prks-splitter")
    page.wait_for_function("() => document.querySelectorAll('.CodeMirror').length === 2")
    return work_a, work_b, ids


def _open_work_person_split(page, server):
    """Work B Main, Person A Secondary and focused. Returns workspace tab IDs."""
    _open_work_from_home(page, WORK_B_TITLE)
    _wait_pdf_viewer(page)
    page.evaluate(
        """(id) => window.prksNavigate('#/people/' + id, { target: 'tile' })""",
        arg=server.ids["person"],
    )
    page.wait_for_function(
        """() => {
            const snap = window.prksWorkspaceSnapshot();
            return !!(
                snap && snap.mode === 'tiled' &&
                snap.secondaryTree && snap.secondaryTree.type === 'leaf' &&
                snap.focusedTabId === snap.secondaryTree.tabId
            );
        }"""
    )
    page.wait_for_selector(".prks-tile--secondary .person-profile__summary")
    return _workspace_ids(page)


def _build_three_leaf_tree(page, server):
    """Main = Work A. Secondary tree: B (person) on top; bottom split into C (position) | D
    (Work B). Matches the recursive-split spec example (split B down with C, then split C
    right with D). D is a real Work/PDF leaf deep in the tree so Work-runtime-preservation and
    leave-guard behavior can be exercised on more than a top-level leaf."""
    work_a = server.ids["work_a"]
    work_b = server.ids["work_b"]
    person_id = server.ids["person"]
    position_id = server.ids["position"]
    _open_work_from_home(page, WORK_A_TITLE)
    _wait_pdf_viewer(page)
    page.evaluate(
        """(id) => window.prksNavigate('#/people/' + id, { target: 'tile' })""",
        arg=person_id,
    )
    page.wait_for_function(
        """() => {
            const snap = window.prksWorkspaceSnapshot();
            return snap && snap.mode === 'tiled' && snap.secondaryTree && snap.secondaryTree.type === 'leaf';
        }"""
    )
    main_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
    b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
    c_tab = page.evaluate(
        """(a) => window.prksWorkspaceSplitLeaf(a.target, 'top-bottom', { hash: '#/positions/' + a.position })""",
        arg={"target": b_id, "position": position_id},
    )
    c_id = c_tab["id"]
    page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 3")
    d_tab = page.evaluate(
        """(a) => window.prksWorkspaceSplitLeaf(a.target, 'left-right', { hash: '#/works/' + a.work })""",
        arg={"target": c_id, "work": work_b},
    )
    d_id = d_tab["id"]
    page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 4")
    _wait_pdf_tab(page, main_id)
    _wait_pdf_tab(page, d_id)
    page.wait_for_function(
        """(ids) => {
            const a = window.prksGetTabContext(ids.main);
            const d = window.prksGetTabContext(ids.d);
            return !!(a && a.getResource('workNotes') && d && d.getResource('workNotes'));
        }""",
        arg={"main": main_id, "d": d_id},
    )
    return {
        "work_a": work_a,
        "work_b": work_b,
        "person": person_id,
        "position": position_id,
        "main_id": main_id,
        "b_id": b_id,
        "c_id": c_id,
        "d_id": d_id,
    }


def _capture_divider_runtime_ids(page):
    page.evaluate(
        """() => {
            const snap = window.prksWorkspaceSnapshot();
            const a = window.prksGetTabContext(snap.mainTabId);
            const b = window.prksGetTabContext(snap.secondaryTree.tabId);
            window.__prksDividerRt = {
                aPdf: a.getResource('pdf'),
                bPdf: b.getResource('pdf'),
                aNotes: a.getResource('workNotes'),
                bNotes: b.getResource('workNotes'),
            };
        }"""
    )


def _divider_runtime_ids_unchanged(page):
    return page.evaluate(
        """() => {
            const snap = window.prksWorkspaceSnapshot();
            const a = window.prksGetTabContext(snap.mainTabId);
            const b = window.prksGetTabContext(snap.secondaryTree.tabId);
            const rt = window.__prksDividerRt;
            return {
                aPdf: a.getResource('pdf') === rt.aPdf,
                bPdf: b.getResource('pdf') === rt.bPdf,
                aNotes: a.getResource('workNotes') === rt.aNotes,
                bNotes: b.getResource('workNotes') === rt.bNotes,
                mounted: window.prksTabContextDebugSnapshot().mountedCount,
            };
        }"""
    )


def _drag_divider(page, dx):
    sep = page.locator(".prks-splitter")
    box = sep.bounding_box()
    start_x = box["x"] + box["width"] / 2
    start_y = box["y"] + box["height"] / 2
    page.mouse.move(start_x, start_y)
    page.mouse.down()
    page.mouse.move(start_x + dx, start_y, steps=10)
    page.mouse.up()


# ---- Workspace DnD E2E helpers: Chromium HTML5 drag (Pragmatic sensors in Vue workspace-dnd),
# never a direct call into prksWorkspaceReorderTab/prksWorkspaceMovePane/etc. -- those are
# exercised by the drag controller on drop, exactly the way a user would trigger them. ----


def _tab_box(page, tab_id):
    return page.locator('.prks-workspace-tab[data-tab-id="%s"]' % tab_id).bounding_box()


def _tile_box(page, tab_id):
    return page.locator('.prks-tile[data-prks-tab-id="%s"]' % tab_id).bounding_box()


def _grip_box(page, tab_id):
    return page.locator('.prks-tile[data-prks-tab-id="%s"] .prks-tile-header__grip' % tab_id).bounding_box()


def _open_pane_actions(page, tab_id=None):
    loc = (
        '.prks-tile[data-prks-tab-id="%s"] .prks-tile-header__menu' % tab_id
        if tab_id
        else ".prks-tile--secondary .prks-tile-header__menu"
    )
    btn = page.locator(loc).first
    btn.scroll_into_view_if_needed()
    btn.click()
    page.wait_for_selector("#prks-workspace-menu:not([hidden])")


def _click_workspace_menu(page, label):
    page.locator("#prks-workspace-menu .prks-workspace-menu__item", has_text=label).click()


def _center(box):
    return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2


def _tab_grab_point(box):
    """A point safely inside a workspace tab wrap, biased toward its icon/title on the leading
    edge -- away from the fixed-position Split-view toggle at the tab strip's trailing edge,
    which can visually overlap the last tab's own bounding box when the strip is full-width."""
    return box["x"] + min(24, box["width"] / 3), box["y"] + box["height"] / 2


def _edge_point(box, zone):
    """A point well inside the 0.28 default edge band for `zone`, and centered on the cross
    axis so that edge is unambiguously nearest."""
    cx = box["x"] + box["width"] / 2
    cy = box["y"] + box["height"] / 2
    if zone == "left":
        return box["x"] + box["width"] * 0.08, cy
    if zone == "right":
        return box["x"] + box["width"] * 0.92, cy
    if zone == "above":
        return cx, box["y"] + box["height"] * 0.08
    if zone == "below":
        return cx, box["y"] + box["height"] * 0.92
    raise ValueError(zone)


def _position_in_box(box, xy):
    return {"x": xy[0] - box["x"], "y": xy[1] - box["y"]}


def _resolve_workspace_drag_source(page, x, y):
    return page.evaluate(
        """([px, py]) => {
            const el = document.elementFromPoint(px, py);
            if (!el) return null;
            const grip = el.closest('.prks-tile-header__grip');
            if (grip) {
                const tile = grip.closest('.prks-tile[data-prks-tab-id]');
                if (!tile) return null;
                return { kind: 'pane', tabId: tile.getAttribute('data-prks-tab-id') };
            }
            const tab = el.closest('.prks-workspace-tab');
            if (tab) return { kind: 'tab', tabId: tab.getAttribute('data-tab-id') };
            return null;
        }""",
        [x, y],
    )


def _resolve_workspace_drop_target(page, x, y):
    return page.evaluate(
        """([px, py]) => {
            const el = document.elementFromPoint(px, py);
            if (!el) return { kind: 'page' };
            const tile = el.closest('.prks-tile[data-prks-tab-id]');
            if (tile) return { kind: 'tile', tabId: tile.getAttribute('data-prks-tab-id') };
            const tab = el.closest('.prks-workspace-tab');
            if (tab) return { kind: 'tab', tabId: tab.getAttribute('data-tab-id') };
            if (el.closest('#prks-workspace-tabs')) return { kind: 'strip' };
            if (el.closest('.prks-workspace-canvas')) return { kind: 'canvas' };
            return { kind: 'page' };
        }""",
        [x, y],
    )


def _locator_for_drag_source(page, source_info):
    tab_id = source_info["tabId"]
    if source_info["kind"] == "pane":
        return page.locator('.prks-tile[data-prks-tab-id="%s"]' % tab_id)
    return page.locator('.prks-workspace-tab[data-tab-id="%s"]' % tab_id)


def _locator_for_drop_target(page, target_info):
    kind = target_info["kind"]
    if kind == "tile":
        return page.locator('.prks-tile[data-prks-tab-id="%s"]' % target_info["tabId"])
    if kind == "tab":
        return page.locator('.prks-workspace-tab[data-tab-id="%s"]' % target_info["tabId"])
    if kind == "strip":
        return page.locator("#prks-workspace-tabs")
    if kind == "canvas":
        return page.locator(".prks-workspace-canvas")
    return page.locator("#page-content")


_WORKSPACE_DRAG_SESSIONS = {}


def _patch_workspace_drag_mouse(page):
    if getattr(page, "_prks_workspace_drag_mouse_patched", False):
        return
    page._prks_workspace_drag_mouse_patched = True
    real_mouse = page.mouse
    real_move = real_mouse.move
    real_up = real_mouse.up

    def move(x, y, steps=1):
        sess = _WORKSPACE_DRAG_SESSIONS.get(id(page))
        if sess and sess.get("active"):
            lx, ly = sess["last_x"], sess["last_y"]
            steps = max(int(steps), 1)
            for i in range(1, steps + 1):
                t = i / steps
                cx = lx + (x - lx) * t
                cy = ly + (y - ly) * t
                _dispatch_workspace_drag_at(page, "dragover", cx, cy)
                sess["last_x"] = cx
                sess["last_y"] = cy
            _flush_workspace_drag_frames(page)
            return
        return real_move(x, y, steps=steps)

    def up(button="left", click_count=1):
        sess = _WORKSPACE_DRAG_SESSIONS.get(id(page))
        if sess and sess.get("active"):
            lx, ly = sess["last_x"], sess["last_y"]
            _WORKSPACE_DRAG_SESSIONS.pop(id(page), None)
            dragging = page.evaluate(
                "() => document.body.classList.contains('prks-workspace-dragging')"
            )
            if dragging:
                _dispatch_workspace_drag_at(page, "drop", lx, ly)
            page.evaluate(
                """() => {
                    const source = window.__prksE2eDragSource;
                    const dt = window.__prksE2eDragDataTransfer;
                    if (source && dt) {
                        source.dispatchEvent(new DragEvent('dragend', {
                            bubbles: true,
                            cancelable: true,
                            dataTransfer: dt,
                        }));
                    }
                    delete window.__prksE2eDragSource;
                    delete window.__prksE2eDragDataTransfer;
                    // Pragmatic honey-pot cleanup after a cancelled synthetic drag.
                    const move = new PointerEvent('pointermove', {
                        bubbles: true,
                        cancelable: true,
                        clientX: 8,
                        clientY: 8,
                        pointerId: 1,
                        pointerType: 'mouse',
                    });
                    window.dispatchEvent(move);
                    document.dispatchEvent(move);
                }"""
            )
            page._prks_real_mouse_move(8, 8)
            return
        return real_up(button=button, click_count=click_count)

    page._prks_real_mouse_move = real_move
    real_mouse.move = move
    real_mouse.up = up


def _wait_workspace_drag_session_end(page, timeout=30000):
    page.wait_for_function(
        "() => !document.body.classList.contains('prks-workspace-dragging')",
        timeout=timeout,
    )


def _flush_workspace_drag_frames(page):
    page.evaluate(
        "() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))"
    )


def _dispatch_workspace_drag_at(page, event_type, x, y):
    page.evaluate(
        """([type, px, py]) => {
            const dt = window.__prksE2eDragDataTransfer;
            if (!dt) throw new Error('no active workspace drag DataTransfer');
            const target = document.elementFromPoint(px, py) || document.body;
            if (type === 'dragover') {
                target.dispatchEvent(new DragEvent('dragenter', {
                    bubbles: true,
                    cancelable: true,
                    clientX: px,
                    clientY: py,
                    dataTransfer: dt,
                }));
            }
            target.dispatchEvent(new DragEvent(type, {
                bubbles: true,
                cancelable: true,
                clientX: px,
                clientY: py,
                dataTransfer: dt,
            }));
        }""",
        [event_type, x, y],
    )


def _dispatch_workspace_dragstart(page, x, y):
    """Fire a native-shaped dragstart on the Pragmatic-registered source at (x, y)."""
    started = page.evaluate(
        """([px, py]) => {
            const el = document.elementFromPoint(px, py);
            if (!el) return false;
            let source = null;
            const grip = el.closest('.prks-tile-header__grip');
            if (grip) {
                source = grip.closest('.prks-tile[data-prks-tab-id]');
            } else {
                source = el.closest('.prks-workspace-tab');
            }
            if (!source) return false;
            const dt = new DataTransfer();
            window.__prksE2eDragDataTransfer = dt;
            window.__prksE2eDragSource = source;
            const event = new DragEvent('dragstart', {
                bubbles: true,
                cancelable: true,
                composed: true,
                clientX: px,
                clientY: py,
                dataTransfer: dt,
            });
            return source.dispatchEvent(event);
        }""",
        [x, y],
    )
    if not started:
        raise RuntimeError("workspace dragstart did not dispatch at (%s, %s)" % (x, y))


def _begin_workspace_drag(page, start_xy):
    """Start a Pragmatic/HTML5 workspace drag at `start_xy`.

    Playwright pointer events do not reliably arm Chromium HTML5 dragstart for Pragmatic
    sensors. Dispatches dragstart on the registered source, then routes further
    page.mouse.move() calls as dragover and page.mouse.up() as drop. Caller continues
    with move/up (or Escape / prksWorkspaceCancelActiveDrag mid-flight).
    """
    sx, sy = start_xy
    _patch_workspace_drag_mouse(page)
    sess = _WORKSPACE_DRAG_SESSIONS.setdefault(id(page), {})
    sess["last_x"] = sx
    sess["last_y"] = sy
    page._prks_real_mouse_move(sx, sy)
    _dispatch_workspace_dragstart(page, sx, sy)
    sess["active"] = True
    page.wait_for_function(
        "() => document.body.classList.contains('prks-workspace-dragging')",
        timeout=10000,
    )


def _workspace_drag(page, start_xy, hover_xy, release_xy=None, pre_release=None):
    """Full workspace drag: HTML5 drag from `start_xy` to `release_xy` (defaults to `hover_xy`).

    When `pre_release` is omitted, prefers locator.drag_to with explicit source/target
    positions (reliable Pragmatic/HTML5). Stepped drags with `pre_release` or distinct
    release coordinates use the mouse+native-drag session instead.
    """
    release_xy = release_xy if release_xy is not None else hover_xy
    if pre_release is None:
        src_info = _resolve_workspace_drag_source(page, start_xy[0], start_xy[1])
        tgt_info = _resolve_workspace_drop_target(page, release_xy[0], release_xy[1])
        if src_info and tgt_info:
            src_loc = _locator_for_drag_source(page, src_info)
            tgt_loc = _locator_for_drop_target(page, tgt_info)
            src_box = src_loc.bounding_box()
            tgt_box = tgt_loc.bounding_box()
            if src_box and tgt_box:
                src_loc.drag_to(
                    tgt_loc,
                    source_position=_position_in_box(src_box, start_xy),
                    target_position=_position_in_box(tgt_box, release_xy),
                    steps=12,
                )
                return
    _begin_workspace_drag(page, start_xy)
    hx, hy = hover_xy
    page.mouse.move(hx, hy, steps=10)
    if pre_release is not None:
        pre_release()
    rx, ry = release_xy
    if (rx, ry) != (hx, hy):
        page.mouse.move(rx, ry, steps=6)
    page.mouse.up()


# Legacy names used throughout this module's workspace-drag tests.
_begin_pointer_drag = _begin_workspace_drag
_pointer_drag = _workspace_drag


def _drag_dom_residue(page):
    return page.evaluate(
        """() => ({
            preview: document.querySelectorAll('.prks-drag-preview').length,
            marker: document.querySelectorAll('#prks-drag-insertion-marker').length,
            edge: document.querySelectorAll('#prks-drag-edge-overlay').length,
            empty: document.querySelectorAll('#prks-drag-empty-overlay').length,
            dragSource: document.querySelectorAll('.is-drag-source').length,
            bodyDragging: document.body.classList.contains('prks-workspace-dragging'),
            parkTarget: document.querySelectorAll('#prks-workspace-tabs.is-drop-target-park').length,
        })"""
    )


def _assert_no_drag_residue(test, page, msg=""):
    residue = _drag_dom_residue(page)
    test.assertEqual(
        residue,
        {
            "preview": 0,
            "marker": 0,
            "edge": 0,
            "empty": 0,
            "dragSource": 0,
            "bodyDragging": False,
            "parkTarget": 0,
        },
        msg,
    )


class WorkspaceTilingTests(_BrowserE2E):
    def test_dense_rail_disclosures_open_navigation_overlay(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_work_split(page, server)
        page.wait_for_function("() => document.getElementById('app-container').classList.contains('app-container--tiled')")

        research = page.locator('[data-nav-disclosure-toggle="research"]')
        research_children = page.locator("#prks-nav-research-children")
        page.evaluate(
            """() => {
                const key = window.PRKS_NAV_DISCLOSURES.research.prefKey;
                window.prksWriteNavExpandedPref(key, true);
                window.prksSyncNavDisclosures(window.prksParseRoute(location.hash));
            }"""
        )
        before_width = page.locator("#main-content").evaluate("el => el.getBoundingClientRect().width")
        self.assertAlmostEqual(page.locator("#sidebar").evaluate("el => el.getBoundingClientRect().width"), 54, delta=1)
        self.assertFalse(research_children.is_visible())

        research.click()
        page.wait_for_function("() => document.body.classList.contains('prks-sidebar-open')")
        self.assertEqual(research.get_attribute("aria-expanded"), "true")
        self.assertTrue(research_children.is_visible())
        self.assertTrue(page.locator("#prks-overlay-backdrop").is_visible())
        self.assertAlmostEqual(
            page.locator("#main-content").evaluate("el => el.getBoundingClientRect().width"),
            before_width,
            delta=0.1,
        )

        research_children.locator('a[href="#/concepts"]').click()
        page.wait_for_function("() => location.hash === '#/concepts'")
        page.wait_for_function("() => !document.body.classList.contains('prks-sidebar-open')")

        progress = page.locator('[data-nav-disclosure-toggle="progress"]')
        progress_children = page.locator("#prks-nav-progress-children")
        page.evaluate(
            """() => {
                const key = window.PRKS_NAV_DISCLOSURES.progress.prefKey;
                window.prksWriteNavExpandedPref(key, false);
                window.prksSyncNavDisclosures(window.prksParseRoute(location.hash));
            }"""
        )
        self.assertFalse(progress_children.is_visible())
        progress.click()
        page.wait_for_function("() => document.body.classList.contains('prks-sidebar-open')")
        self.assertEqual(progress.get_attribute("aria-expanded"), "true")
        self.assertTrue(progress_children.is_visible())

    def test_dense_shell_overlays_do_not_resize_tiled_workspace(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _work_a, _work_b, ids = _open_work_work_split(page, server)
        page.wait_for_function("() => document.getElementById('app-container').classList.contains('app-container--tiled')")

        before = page.evaluate(
            """() => {
                const main = document.getElementById('main-content').getBoundingClientRect();
                const canvas = document.querySelector('.prks-workspace-canvas').getBoundingClientRect();
                return {
                    sidebar: document.getElementById('sidebar').getBoundingClientRect().width,
                    mainWidth: main.width,
                    canvasWidth: canvas.width,
                };
            }"""
        )
        self.assertAlmostEqual(before["sidebar"], 54, delta=1)
        details = page.locator("#prks-mobile-details-btn")
        self.assertTrue(details.is_visible())
        details.click()
        page.wait_for_function("() => document.body.classList.contains('prks-right-panel-open')")
        opened = page.evaluate(
            """() => ({
                mainWidth: document.getElementById('main-content').getBoundingClientRect().width,
                canvasWidth: document.querySelector('.prks-workspace-canvas').getBoundingClientRect().width,
                modalState: document.body.classList.contains('prks-overlay-open'),
                backdrop: !document.getElementById('prks-overlay-backdrop').classList.contains('hidden'),
                rightPosition: getComputedStyle(document.getElementById('right-panel')).position,
            })"""
        )
        self.assertAlmostEqual(opened["mainWidth"], before["mainWidth"], delta=0.1)
        self.assertAlmostEqual(opened["canvasWidth"], before["canvasWidth"], delta=0.1)
        self.assertFalse(opened["modalState"])
        self.assertFalse(opened["backdrop"])
        self.assertEqual(opened["rightPosition"], "fixed")

        page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=ids["secondaryTabId"])
        page.wait_for_function(
            "id => window.prksWorkspaceSnapshot().focusedTabId === id",
            arg=ids["secondaryTabId"],
        )
        self.assertTrue(page.evaluate("() => document.body.classList.contains('prks-right-panel-open')"))
        self.assertAlmostEqual(
            page.evaluate("() => document.querySelector('.prks-workspace-canvas').getBoundingClientRect().width"),
            before["canvasWidth"],
            delta=0.1,
        )

        page.keyboard.press("Escape")
        self.assertFalse(page.evaluate("() => document.body.classList.contains('prks-right-panel-open')"))
        page.locator("#prks-sidebar-expand-btn").click()
        page.wait_for_function("() => document.body.classList.contains('prks-sidebar-open')")
        self.assertAlmostEqual(
            page.evaluate("() => document.getElementById('main-content').getBoundingClientRect().width"),
            before["mainWidth"],
            delta=0.1,
        )
        self.assertTrue(page.evaluate("() => !document.getElementById('prks-overlay-backdrop').classList.contains('hidden')"))
        page.locator("#prks-sidebar-collapse-btn").click()
        self.assertFalse(page.evaluate("() => document.body.classList.contains('prks-sidebar-open')"))

    def test_details_overlay_close_button_preserves_pane_geometry(self):
        """The tiled Details overlay needs a discoverable Close control (an explicit X),
        in addition to the pre-existing Escape and Details-toggle paths. Opening/closing it
        must not move or resize the workspace panes -- it is a fixed-position overlay, not a
        layout participant."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _work_a, _work_b, ids = _open_work_work_split(page, server)
        page.wait_for_function("() => document.getElementById('app-container').classList.contains('app-container--tiled')")

        boxes_before = {
            "main": _tile_box(page, ids["mainTabId"]),
            "secondary": _tile_box(page, ids["secondaryTabId"]),
        }

        details_btn = page.locator("#prks-mobile-details-btn")
        details_btn.click()
        page.wait_for_function("() => document.body.classList.contains('prks-right-panel-open')")
        close_btn = page.locator("#prks-right-panel-close")
        self.assertTrue(close_btn.is_visible())
        self.assertEqual(close_btn.get_attribute("aria-label"), "Close details")

        # The entire scrollport must stay clear, even when a control scrolls
        # to its first visible pixel. Compare within the same animation frame.
        self.assertTrue(close_btn.evaluate("""button => {
            const close = button.getBoundingClientRect();
            const content = document.getElementById('panel-content').getBoundingClientRect();
            return close.width >= 44 && close.height >= 44 && close.bottom <= content.top;
        }"""))

        boxes_open = {
            "main": _tile_box(page, ids["mainTabId"]),
            "secondary": _tile_box(page, ids["secondaryTabId"]),
        }
        for key in ("main", "secondary"):
            for prop in ("x", "y", "width", "height"):
                self.assertAlmostEqual(boxes_open[key][prop], boxes_before[key][prop], delta=0.5)

        close_btn.click()
        page.wait_for_function("() => !document.body.classList.contains('prks-right-panel-open')")
        self.assertTrue(page.locator(".prks-tile--main").is_visible())
        self.assertTrue(page.locator(".prks-tile--secondary").is_visible())
        boxes_after_close = {
            "main": _tile_box(page, ids["mainTabId"]),
            "secondary": _tile_box(page, ids["secondaryTabId"]),
        }
        for key in ("main", "secondary"):
            for prop in ("x", "y", "width", "height"):
                self.assertAlmostEqual(boxes_after_close[key][prop], boxes_before[key][prop], delta=0.5)

        # Reopen via the ribbon toggle, then close via Escape: the older paths still work.
        details_btn.click()
        page.wait_for_function("() => document.body.classList.contains('prks-right-panel-open')")
        page.keyboard.press("Escape")
        page.wait_for_function("() => !document.body.classList.contains('prks-right-panel-open')")

    def test_tiled_work_suppresses_back_and_duplicate_pdf_title(self):
        """Tiled Work/PDF density: tile header owns identity — no in-pane Back row
        and no repeated Work title in the PDF toolbar."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_work_split(page, server)
        page.wait_for_function("() => document.getElementById('app-container').classList.contains('app-container--tiled')")

        state = page.evaluate(
            """() => {
                const tiles = [...document.querySelectorAll('.prks-workspace-canvas--tiled .prks-tile')];
                return tiles.map((tile) => {
                    const back = tile.querySelector('.prks-nav-back-row--work');
                    const title = tile.querySelector('.prks-pdf-toolbar__title');
                    const tileTitle = tile.querySelector('.prks-tile-header__title');
                    const cs = (el) => (el ? getComputedStyle(el).display : null);
                    return {
                        hasBackDom: !!back,
                        backDisplay: cs(back),
                        hasPdfTitleDom: !!title,
                        pdfTitleDisplay: cs(title),
                        tileTitle: tileTitle ? tileTitle.textContent.trim() : '',
                    };
                });
            }"""
        )
        self.assertGreaterEqual(len(state), 2)
        for row in state:
            self.assertTrue(row["tileTitle"], "tile header must keep Work identity")
            self.assertEqual(row["backDisplay"], "none")
            self.assertEqual(row["pdfTitleDisplay"], "none")

    def test_collapsed_notes_keeps_compact_save_status(self):
        """Collapsed Research Notes stay a 28px disclosure but still show a compact
        save/sync cue — never hide all note state, never restore a verbose row."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _work_a, _work_b, ids = _open_work_work_split(page, server)
        page.wait_for_function("() => document.getElementById('app-container').classList.contains('app-container--tiled')")

        page.evaluate(
            """(tabId) => {
                const ctx = window.prksGetTabContext(tabId);
                const ws = ctx && ctx.root && ctx.root.querySelector('.work-workspace');
                if (!ws) return;
                const workId = ws.getAttribute('data-work-id');
                if (workId) localStorage.setItem('prks.workNotesCollapsed.' + workId, '1');
                ws.classList.add('work-workspace--notes-collapsed');
                const status = ctx.root.querySelector('[data-prks-role="editor-status"]');
                if (status) status.textContent = 'All changes saved';
                if (typeof window.prksReapplyWorkNotesSplitLayout === 'function') {
                    window.prksReapplyWorkNotesSplitLayout(ctx);
                }
            }""",
            arg=ids["mainTabId"],
        )

        metrics = page.evaluate(
            """(tabId) => {
                const tile = document.querySelector('.prks-tile[data-prks-tab-id=\"' + tabId + '\"]');
                const ws = tile && tile.querySelector('.work-workspace');
                const notes = tile && tile.querySelector('.work-notes-pane');
                const header = tile && tile.querySelector('.work-notes-pane-header');
                const status = tile && tile.querySelector('[data-prks-role="editor-status"]');
                const editor = tile && tile.querySelector('.work-notes-editor-wrap');
                const br = (el) => (el ? el.getBoundingClientRect().height : 0);
                return {
                    collapsed: !!(ws && ws.classList.contains('work-workspace--notes-collapsed')),
                    drawer: !!(ws && ws.classList.contains('work-workspace--notes-drawer')),
                    notesH: Math.round(br(notes)),
                    headerH: Math.round(br(header)),
                    statusDisplay: status ? getComputedStyle(status).display : null,
                    statusText: status ? status.textContent.trim() : '',
                    editorDisplay: editor ? getComputedStyle(editor).display : null,
                };
            }""",
            arg=ids["mainTabId"],
        )
        self.assertTrue(metrics["collapsed"])
        self.assertFalse(metrics["drawer"])
        self.assertLessEqual(metrics["notesH"], 36)
        self.assertGreaterEqual(metrics["notesH"], 24)
        self.assertNotEqual(metrics["statusDisplay"], "none")
        self.assertEqual(metrics["statusText"], "All changes saved")
        self.assertEqual(metrics["editorDisplay"], "none")

    def test_stacked_wide_sidecar_vs_tiled_drawer(self):
        """Wide stacked Notes expand as a sidecar; tiled expanded Notes use a drawer
        so they never sit as a side strip against the Main/Secondary splitter."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.wait_for_selector(".work-workspace")

        page.evaluate(
            """() => {
                const ctx = window.prksGetFocusedTabContext();
                const ws = ctx && ctx.root && ctx.root.querySelector('.work-workspace');
                if (!ws) return;
                ws.classList.remove('work-workspace--notes-collapsed');
                const workId = ws.getAttribute('data-work-id');
                if (workId) localStorage.setItem('prks.workNotesCollapsed.' + workId, '0');
                if (typeof window.prksReapplyWorkNotesSplitLayout === 'function') {
                    window.prksReapplyWorkNotesSplitLayout(ctx);
                }
            }"""
        )
        stacked = page.evaluate(
            """() => {
                const ws = document.querySelector('.prks-workspace-canvas:not(.prks-workspace-canvas--tiled) .work-workspace')
                    || document.querySelector('.work-workspace');
                return {
                    side: ws.classList.contains('work-workspace--side'),
                    drawer: ws.classList.contains('work-workspace--notes-drawer'),
                    width: ws.clientWidth,
                    tiled: !!ws.closest('.prks-workspace-canvas--tiled'),
                };
            }"""
        )
        self.assertFalse(stacked["tiled"])
        self.assertGreaterEqual(stacked["width"], 720)
        self.assertTrue(stacked["side"])
        self.assertFalse(stacked["drawer"])

        _work_a, _work_b, ids = _open_work_work_split(page, server)
        page.wait_for_function("() => document.getElementById('app-container').classList.contains('app-container--tiled')")
        page.evaluate(
            """(tabId) => {
                const ctx = window.prksGetTabContext(tabId);
                const ws = ctx && ctx.root && ctx.root.querySelector('.work-workspace');
                if (!ws) return;
                ws.classList.remove('work-workspace--notes-collapsed');
                const workId = ws.getAttribute('data-work-id');
                if (workId) localStorage.setItem('prks.workNotesCollapsed.' + workId, '0');
                if (typeof window.prksReapplyWorkNotesSplitLayout === 'function') {
                    window.prksReapplyWorkNotesSplitLayout(ctx);
                }
            }""",
            arg=ids["secondaryTabId"],
        )
        tiled = page.evaluate(
            """(tabId) => {
                const tile = document.querySelector('.prks-tile[data-prks-tab-id=\"' + tabId + '\"]');
                const ws = tile && tile.querySelector('.work-workspace');
                return {
                    side: !!(ws && ws.classList.contains('work-workspace--side')),
                    drawer: !!(ws && ws.classList.contains('work-workspace--notes-drawer')),
                    tiled: !!(ws && ws.closest('.prks-workspace-canvas--tiled')),
                };
            }""",
            arg=ids["secondaryTabId"],
        )
        self.assertTrue(tiled["tiled"])
        self.assertFalse(tiled["side"])
        self.assertTrue(tiled["drawer"])

        # Preference must not override tiled → drawer (narrow or wide tiles).
        page.evaluate(
            """(tabId) => {
                localStorage.setItem('prks.ui.mobileWorkNotesRight', '1');
                const ctx = window.prksGetTabContext(tabId);
                const ws = ctx && ctx.root && ctx.root.querySelector('.work-workspace');
                if (!ws) return;
                ws.classList.remove('work-workspace--notes-collapsed');
                if (typeof window.prksSyncWorkNotesMobileSideClass === 'function') {
                    window.prksSyncWorkNotesMobileSideClass();
                } else if (typeof window.prksReapplyWorkNotesSplitLayout === 'function') {
                    window.prksReapplyWorkNotesSplitLayout(ctx);
                }
            }""",
            arg=ids["secondaryTabId"],
        )
        tiled_forced = page.evaluate(
            """(tabId) => {
                const tile = document.querySelector('.prks-tile[data-prks-tab-id=\"' + tabId + '\"]');
                const ws = tile && tile.querySelector('.work-workspace');
                return {
                    side: !!(ws && ws.classList.contains('work-workspace--side')),
                    drawer: !!(ws && ws.classList.contains('work-workspace--notes-drawer')),
                    pref: localStorage.getItem('prks.ui.mobileWorkNotesRight'),
                };
            }""",
            arg=ids["secondaryTabId"],
        )
        self.assertEqual(tiled_forced["pref"], "1")
        self.assertFalse(tiled_forced["side"])
        self.assertTrue(tiled_forced["drawer"])

        # Splitter remains interactive while the Secondary Notes drawer is open.
        before = _tile_box(page, ids["mainTabId"])
        splitter = page.locator(".prks-splitter").first
        box = splitter.bounding_box()
        self.assertIsNotNone(box)
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.mouse.down()
        page.mouse.move(box["x"] + box["width"] / 2 - 40, box["y"] + box["height"] / 2, steps=6)
        page.mouse.up()
        after = _tile_box(page, ids["mainTabId"])
        self.assertNotAlmostEqual(after["width"], before["width"], delta=2)

    def test_delayed_person_save_updates_owner_without_replacing_other_focused_panel(self):
        """Durable profile save must not steal Main's annotations panel.

        Profile fields are durable-first: there is no canonical PATCH left to
        delay. Ownership still matters — after the save settles on the Person
        tile, focusing Main and opening annotations must stay put even while
        sync acknowledgement finishes in the background.
        """
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        person_id = server.ids["person"]
        ids = _open_work_person_split(page, server)
        saved_about = "PERSON-CROSS-FOCUS-%s" % int(time.time() * 1000)

        _open_details_drawer_if_tiled(page)
        with page.expect_response(
            lambda r: (
                urlparse(r.url).path == "/api/persons/%s" % person_id
                and r.ok
            ),
            timeout=15000,
        ):
            page.locator('.person-sidebar-summary .prks-btn--primary', has_text="Edit profile").click()
        page.locator('.person-panel-edit[data-person-edit-id="%s"]' % person_id).wait_for()
        page.wait_for_function(
            "() => typeof document.querySelector('#pd-group-add-btn')?.onclick === 'function'"
        )
        page.fill("#pd-about", saved_about)
        page.locator("#pd-save-btn").click()
        settled = page.wait_for_function(
            """(args) => {
                const alert = document.querySelector('#prks-modal-confirm:not(.hidden)');
                if (alert) return 'alert:' + (alert.innerText || '').slice(0, 200);
                const ctx = window.prksGetTabContext(args.tabId);
                const person = ctx && ctx.getEntity && ctx.getEntity('person');
                if (person && person.about === args.about
                        && !(ctx.ui && ctx.ui.personDetailEditing)) {
                    return 'ok';
                }
                return false;
            }""",
            arg={"tabId": ids["secondaryTabId"], "about": saved_about},
            timeout=60000,
        ).json_value()
        self.assertEqual(settled, "ok")

        page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=ids["mainTabId"])
        page.wait_for_function(
            "id => window.prksWorkspaceSnapshot().focusedTabId === id",
            arg=ids["mainTabId"],
        )
        page.wait_for_function(
            "id => document.getElementById('panel-content').dataset.prksOwnerTabId === id",
            arg=ids["mainTabId"],
        )
        page.locator("#panel-content .card-title").first.wait_for()
        before = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const panel = document.getElementById('panel-content');
                const marker = panel && panel.querySelector('.card-title');
                window.__prksPersonSavePanelMarker = marker;
                return {
                    focusedTabId: snap.focusedTabId,
                    panelOwnerTabId: panel && panel.dataset.prksOwnerTabId,
                    panelMarker: !!marker,
                };
            }"""
        )
        self.assertEqual(before["focusedTabId"], ids["mainTabId"])
        self.assertEqual(before["panelOwnerTabId"], ids["mainTabId"])
        self.assertTrue(before["panelMarker"])

        # Give any background ACK / panel refresh a window to misbehave.
        page.wait_for_timeout(400)
        after = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const panel = document.getElementById('panel-content');
                const marker = panel && panel.querySelector('.card-title');
                return {
                    focusedTabId: snap.focusedTabId,
                    panelOwnerTabId: panel && panel.dataset.prksOwnerTabId,
                    samePanelMarker: marker === window.__prksPersonSavePanelMarker,
                    hasPersonPanel: !!(panel && panel.querySelector('.person-sidebar-summary, .person-panel-edit')),
                };
            }"""
        )
        self.assertEqual(after["focusedTabId"], ids["mainTabId"])
        self.assertEqual(after["panelOwnerTabId"], ids["mainTabId"])
        self.assertTrue(after["samePanelMarker"])
        self.assertFalse(after["hasPersonPanel"])

    def test_delayed_role_link_refresh_cannot_claim_other_focused_work_panel(self):
        """Durable link must not replace another focused Work's panel.

        The role modal no longer GETs the Work after save (that raced the ACK
        and could wipe Unlink). Ownership is still the point: while Main's
        link settles via pending overlay / ACK, a focused Secondary Work's
        panel must stay untouched.
        """
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_a, work_b, ids = _open_work_work_split(page, server)
        person_id = server.ids["person"]

        page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=ids["mainTabId"])
        page.wait_for_function(
            "id => window.prksWorkspaceSnapshot().focusedTabId === id",
            arg=ids["mainTabId"],
        )
        page.wait_for_function(
            "id => document.getElementById('panel-content').dataset.prksOwnerTabId === id",
            arg=ids["mainTabId"],
        )

        _open_details_drawer_if_tiled(page)
        page.locator("#panel-content button", has_text="Manage relationships").click()
        page.locator("#panel-content .work-link-person-btn", has_text="Link person").click()
        page.wait_for_selector("#role-modal:not(.hidden)")
        page.wait_for_function(
            "id => document.getElementById('role-work-id').value === id",
            arg=work_a,
        )
        page.evaluate(
            """(pid) => {
                document.getElementById('role-person-id').value = pid;
                document.getElementById('role-person-search').value = 'E2E Author';
            }""",
            arg=person_id,
        )
        page.locator('#role-role-seg-mount .prks-segmented__btn[data-value="Editor"]').click()

        page.locator("#save-role-btn").click()
        page.wait_for_selector("#role-modal.hidden, #role-modal", state="attached")
        page.wait_for_function("() => document.getElementById('role-modal').classList.contains('hidden')")

        page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=ids["secondaryTabId"])
        page.wait_for_function(
            "id => window.prksWorkspaceSnapshot().focusedTabId === id",
            arg=ids["secondaryTabId"],
        )
        page.wait_for_function(
            "id => document.getElementById('panel-content').dataset.prksOwnerTabId === id",
            arg=ids["secondaryTabId"],
        )
        before = page.evaluate(
            """() => {
                const panel = document.getElementById('panel-content');
                return { ownerTabId: panel.dataset.prksOwnerTabId, html: panel.innerHTML };
            }"""
        )
        self.assertEqual(before["ownerTabId"], ids["secondaryTabId"])
        self.assertIn(WORK_B_TITLE, before["html"])
        self.assertNotIn(WORK_A_TITLE, before["html"])

        page.wait_for_function(
            """(args) => {
                const ctx = window.prksGetTabContext(args.tabId);
                const work = ctx && ctx.getEntity && ctx.getEntity('work');
                return !!(
                    work &&
                    Array.isArray(work.roles) &&
                    work.roles.some(r => String(r.person_id || r.id) === args.personId)
                );
            }""",
            arg={"tabId": ids["mainTabId"], "personId": str(person_id)},
        )
        page.wait_for_timeout(200)
        after = page.evaluate(
            """() => {
                const panel = document.getElementById('panel-content');
                return { ownerTabId: panel.dataset.prksOwnerTabId, html: panel.innerHTML };
            }"""
        )
        self.assertEqual(after["ownerTabId"], ids["secondaryTabId"])
        self.assertIn(WORK_B_TITLE, after["html"])
        self.assertNotIn(WORK_A_TITLE, after["html"])
        self.assertGreater(
            page.locator("#panel-content button", has_text="Manage relationships").count(), 0
        )

        page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=ids["mainTabId"])
        page.wait_for_function(
            "id => window.prksWorkspaceSnapshot().focusedTabId === id",
            arg=ids["mainTabId"],
        )
        page.wait_for_function(
            "id => document.getElementById('panel-content').dataset.prksOwnerTabId === id",
            arg=ids["mainTabId"],
        )
        # The relationship editor was opened on Main before the delayed
        # link, and it can remain expanded when focus returns. Requiring its
        # collapsed "Manage relationships" opener here is incorrect; that
        # button is absent while the editor is already open. Assert the
        # actual refreshed role within Main's owned panel instead.
        editor_role = page.locator("#panel-content .work-linked-persons__role", has_text="Editor")
        editor_role.wait_for()
        self.assertIn(PERSON_DISPLAY, editor_role.inner_text())

    def test_delayed_person_save_refreshes_focused_person_panel(self):
        """Durable profile save refreshes the focused Person panel in place."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        person_id = server.ids["person"]
        ids = _open_work_person_split(page, server)
        saved_about = "PERSON-FOCUSED-SAVE-%s" % int(time.time() * 1000)

        _open_details_drawer_if_tiled(page)
        with page.expect_response(
            lambda r: (
                urlparse(r.url).path == "/api/persons/%s" % person_id
                and r.ok
            ),
            timeout=15000,
        ):
            page.locator('.person-sidebar-summary .prks-btn--primary', has_text="Edit profile").click()
        page.locator('.person-panel-edit[data-person-edit-id="%s"]' % person_id).wait_for()
        page.wait_for_function(
            "() => typeof document.querySelector('#pd-group-add-btn')?.onclick === 'function'"
        )
        page.fill("#pd-about", saved_about)
        self.assertEqual(
            page.evaluate("() => window.prksWorkspaceSnapshot().focusedTabId"),
            ids["secondaryTabId"],
        )
        page.locator("#pd-save-btn").click()
        settled = page.wait_for_function(
            """(args) => {
                const alert = document.querySelector('#prks-modal-confirm:not(.hidden)');
                if (alert) return 'alert:' + (alert.innerText || '').slice(0, 200);
                const snap = window.prksWorkspaceSnapshot();
                const ctx = window.prksGetTabContext(args.tabId);
                const person = ctx && ctx.getEntity && ctx.getEntity('person');
                const aboutText = ctx && ctx.root &&
                    ctx.root.querySelector('.person-profile__about-text');
                const panel = document.getElementById('panel-content');
                if (
                    snap.focusedTabId === args.tabId &&
                    person && person.about === args.about &&
                    aboutText && aboutText.textContent.indexOf(args.about) !== -1 &&
                    !(ctx.ui && ctx.ui.personDetailEditing) &&
                    panel && !panel.querySelector('.person-panel-edit')
                ) return 'ok';
                return false;
            }""",
            arg={"tabId": ids["secondaryTabId"], "about": saved_about},
            timeout=60000,
        ).json_value()
        self.assertEqual(settled, "ok")

    def test_deep_focus_survives_async_sibling_title_resolution(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)
        page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=tree["c_id"])
        before = page.evaluate(
            """() => ({
                focused: window.prksWorkspaceSnapshot().focusedTabId,
                hash: location.hash,
                panel: document.getElementById('panel-content').innerText
            })"""
        )
        page.evaluate(
            """(args) => setTimeout(function () {
                window.prksWorkspaceSetResolvedTitleForTab(args.tab, '#/people/' + args.person, 'ASYNC-SIBLING-TITLE');
            }, 50)""",
            arg={"tab": tree["b_id"], "person": tree["person"]},
        )
        page.wait_for_function(
            """id => {
                const tab = Array.from(document.querySelectorAll('.prks-workspace-tab'))
                    .find(el => el.getAttribute('data-tab-id') === id);
                const title = tab && tab.querySelector('.prks-workspace-tab__title');
                return !!(title && title.textContent.indexOf('ASYNC-SIBLING-TITLE') !== -1);
            }""",
            arg=tree["b_id"],
        )
        after = page.evaluate(
            """() => ({
                focused: window.prksWorkspaceSnapshot().focusedTabId,
                hash: location.hash,
                panel: document.getElementById('panel-content').innerText
            })"""
        )
        self.assertEqual(after, before)

    def test_make_main_while_sibling_work_save_completes(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_a, work_b, ids = _open_work_work_split(page, server)
        held = []

        def hold_notes_sync(route):
            req = route.request
            if req.method == "POST" and urlparse(req.url).path == "/api/sync/operations":
                held.append(route)
                return
            route.fallback()

        note = "SAVE-DURING-MAKE-MAIN-%s" % int(time.time() * 1000)
        page.evaluate(
            """(id) => {
                const ctx = window.prksGetTabContext(id);
                window.__prksSaveRoleSwap = { ctx: ctx, notes: ctx.getResource('workNotes') };
            }""",
            arg=ids["mainTabId"],
        )
        # Opening both Works queued their own operations; only the notes save is held.
        _wait_queue_drained(page)
        page.route("**/api/sync/operations", hold_notes_sync)
        try:
            page.evaluate(
                """(args) => {
                    const ctx = window.prksGetTabContext(args.id);
                    ctx.getResource('workNotes').editor.value(args.note);
                    window.prksFlushPendingWorkResearchNotes(ctx);
                }""",
                arg={"id": ids["mainTabId"], "note": note},
            )
            deadline = time.time() + 8
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(held, "Work note sync was not intercepted")
            page.evaluate("id => window.prksWorkspaceMakeMain(id)", arg=ids["secondaryTabId"])
            self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId"), ids["secondaryTabId"])
            _continue_held_routes(held)
            page.wait_for_function(
                """(args) => {
                    const ctx = window.prksGetTabContext(args.id);
                    const notes = ctx && ctx.getResource('workNotes');
                    return !!(notes && notes.editor.value() === args.note && !notes.pendingSave);
                }""",
                arg={"id": ids["mainTabId"], "note": note},
            )
            same = page.evaluate(
                """(id) => {
                    const saved = window.__prksSaveRoleSwap;
                    const ctx = window.prksGetTabContext(id);
                    return ctx === saved.ctx && ctx.getResource('workNotes') === saved.notes;
                }""",
                arg=ids["mainTabId"],
            )
            self.assertTrue(same)
            self.assertIn(work_b, page.evaluate("() => location.hash"))
        finally:
            _continue_held_routes(held)
            try:
                page.unroute("**/api/sync/operations", hold_notes_sync)
            except Exception:
                pass

    def test_close_main_does_not_interrupt_surviving_sibling_pdf_persistence(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)
        held = []

        # The opening catch-up holds the materialization gate, and a flush
        # that cannot take it exports nothing.
        page.wait_for_function(
            """(id) => {
                const ctx = window.prksGetTabContext(id);
                const pdf = ctx && ctx.getResource('pdf');
                return !!(pdf && typeof pdf._flushAnnotationsImpl === 'function' &&
                    !pdf._annotationMaterializing && !pdf._annotationMaterializationHandoff &&
                    !pdf._annotationCatchUpBlocksMutation && !pdf._annotationMaterializationGate &&
                    !pdf._annotationStaleSnapshotRetryScheduled && !(pdf._annotationCatchUpsWaiting > 0));
            }""",
            arg=tree["d_id"],
            timeout=20000,
        )

        def hold_pdf_save(route):
            req = route.request
            if req.method == "POST" and urlparse(req.url).path == "/api/works/" + tree["work_b"] + "/pdf":
                held.append(route)
                return
            route.fallback()

        page.evaluate(
            """(id) => {
                const ctx = window.prksGetTabContext(id);
                window.__prksSurvivingPdf = { ctx: ctx, pdf: ctx.getResource('pdf') };
            }""",
            arg=tree["d_id"],
        )
        page.route("**/api/works/**", hold_pdf_save)
        try:
            # A materialization pass that finds the gate taken exports nothing,
            # and a catch-up can take it at any time. Check and flush in one
            # task: the pass takes the gate before its first await.
            page.wait_for_function(
                """(id) => {
                    const pdf = window.prksGetTabContext(id).getResource('pdf');
                    if (pdf._annotationMaterializing || pdf._annotationMaterializationHandoff ||
                        pdf._annotationMaterializationGate || pdf._annotationDurableWriteChain ||
                        pdf._annotationCatchUpBlocksMutation || pdf._annotationCatchUpsWaiting > 0 ||
                        pdf.syncState.inFlight) {
                        return false;
                    }
                    pdf.viewer.saveCopy = async function () {
                        return new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]).buffer;
                    };
                    // Durable path only POSTs PDF bytes when a claimed ACK
                    // generation is queued (Slice F). Legacy flush ignores this.
                    if (pdf.annotationMutationDurable) {
                        window.prksNotePdfAnnotationSnapshot(pdf, {});
                        const held = pdf.annotationRevisions;
                        held.claim = Number.isSafeInteger(held.coherent) ? held.coherent : 0;
                    }
                    window.__prksSurvivingPdfPromise = pdf.flushAnnotations();
                    return !pdf.annotationMutationDurable || pdf._annotationMaterializing === true;
                }""",
                arg=tree["d_id"],
                timeout=20000,
            )
            deadline = time.time() + 12
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(held, "Sibling PDF persistence did not start")
            closed = page.evaluate("id => window.prksWorkspaceCloseTab(id)", arg=tree["main_id"])
            self.assertTrue(closed)
            self.assertTrue(
                page.evaluate(
                    """(id) => {
                        const saved = window.__prksSurvivingPdf;
                        const ctx = window.prksGetTabContext(id);
                        return ctx === saved.ctx && ctx.getResource('pdf') === saved.pdf;
                    }""",
                    arg=tree["d_id"],
                )
            )
            _continue_held_routes(held)
            page.wait_for_function(
                """(id) => {
                    const ctx = window.prksGetTabContext(id);
                    const pdf = ctx && ctx.getResource('pdf');
                    return !!(pdf && pdf.syncState && !pdf.syncState.inFlight);
                }""",
                arg=tree["d_id"],
                timeout=20000,
            )
        finally:
            _continue_held_routes(held)
            try:
                page.unroute("**/api/works/**", hold_pdf_save)
            except Exception:
                pass

    def test_delayed_playlist_neighbors_cannot_replace_other_focused_panel(self):
        server, page, _collector = self._start_app()
        work_a, work_b, ids = _open_work_work_split(page, server)
        held = []

        def hold_playlist_get(route):
            req = route.request
            if req.method == "GET" and urlparse(req.url).path == "/api/playlists/deferred-playlist":
                held.append(route)
                return
            route.fallback()

        page.route("**/api/playlists/*", hold_playlist_get)
        try:
            page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=ids["mainTabId"])
            page.wait_for_function(
                "id => document.getElementById('panel-content').dataset.prksOwnerTabId === id",
                arg=ids["mainTabId"],
            )
            page.evaluate(
                """(args) => {
                    const ctx = window.prksGetTabContext(args.tabId);
                    const work = Object.assign({}, ctx.getEntity('work'), {
                        playlist_id: 'deferred-playlist',
                        playlist_title: 'Deferred playlist',
                        source_kind: 'video',
                        source_url: 'https://example.com/video'
                    });
                    ctx.setEntity('work', work);
                    updatePanelContent('details');
                    window.__prksDelayedPlaylistPanel = mountPlaylistAttachControls(work, ctx);
                }""",
                arg={"tabId": ids["mainTabId"]},
            )
            deadline = time.time() + 8
            while time.time() < deadline and not held:
                page.wait_for_timeout(50)
            self.assertTrue(
                held,
                "Playlist neighbor GET was not intercepted: "
                + repr(
                    page.evaluate(
                        """(id) => {
                            const ctx = window.prksGetTabContext(id);
                            const panel = document.getElementById('panel-content');
                            return {
                                entity: ctx && ctx.getEntity('work'),
                                route: ctx && (ctx.lastResolvedRoute || ctx.route),
                                owner: panel && panel.dataset.prksOwnerTabId,
                                hasNav: !!(panel && panel.querySelector('#prks-work-playlist-nav')),
                                owned: !!(ctx && window.prksRightPanelOwnedBy(ctx, panel))
                            };
                        }""",
                        arg=ids["mainTabId"],
                    )
                ),
            )
            page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=ids["secondaryTabId"])
            page.wait_for_function(
                "id => document.getElementById('panel-content').dataset.prksOwnerTabId === id",
                arg=ids["secondaryTabId"],
            )
            # Work Details paints durable metadata status asynchronously
            # ("All changes synced"). Snapshot only after that settles so a
            # late paint is not mistaken for Main's deferred playlist mount
            # mutating another tab's panel.
            page.wait_for_function(
                """() => {
                    const t = document.getElementById('panel-content');
                    return !!(t && t.innerText && t.innerText.indexOf('All changes synced') !== -1);
                }""",
                timeout=15000,
            )
            before = page.evaluate(
                """() => ({
                    owner: document.getElementById('panel-content').dataset.prksOwnerTabId,
                    text: document.getElementById('panel-content').innerText
                })"""
            )
            held.pop(0).fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps(
                    {
                        "id": "deferred-playlist",
                        "items": [{"id": work_a}, {"id": work_b}],
                    }
                ),
            )
            page.wait_for_timeout(400)
            after = page.evaluate(
                """() => ({
                    owner: document.getElementById('panel-content').dataset.prksOwnerTabId,
                    text: document.getElementById('panel-content').innerText
                })"""
            )
            self.assertEqual(after, before)
        finally:
            _continue_held_routes(held)
            try:
                page.unroute("**/api/playlists/*", hold_playlist_get)
            except Exception:
                pass

    def test_delayed_pdf_close_cannot_clear_other_focused_annotation_editor(self):
        server, page, _collector = self._start_app()
        _work_a, _work_b, ids = _open_work_work_split(page, server)
        page.evaluate("id => window.prksWorkspaceFocusTab(id)", arg=ids["secondaryTabId"])
        page.wait_for_function(
            "id => document.getElementById('panel-content').dataset.prksOwnerTabId === id",
            arg=ids["secondaryTabId"],
        )
        _open_focused_pdf_annotation_drawer(page)
        before = page.evaluate(
            """(ids) => {
                const a = window.prksGetTabContext(ids.a);
                const b = window.prksGetTabContext(ids.b);
                const pdfA = a.getResource('pdf');
                const pdfB = b.getResource('pdf');
                pdfA.mode = 'work';
                pdfB.mode = 'work';
                pdfA.openAnnotationPopup({ annId: 'A-delayed', comment: 'A', pageIndex: 0, generation: a.generation });
                pdfB.openAnnotationPopup({ annId: 'B-current', comment: 'B CURRENT', pageIndex: 1, generation: b.generation });
                const readB = pdfB.readAnnotationPopup();
                setTimeout(() => window.closePdfAnnotationEditor(a, { annId: 'A-delayed' }), 50);
                return {
                    owner: document.getElementById('panel-content').dataset.prksOwnerTabId,
                    bId: readB.annId,
                    bComment: readB.comment,
                    bEpoch: readB.epoch
                };
            }""",
            arg={"a": ids["mainTabId"], "b": ids["secondaryTabId"]},
        )
        page.wait_for_function(
            """(ids) => {
                const a = window.prksGetTabContext(ids.a);
                const pdfA = a && a.getResource ? a.getResource('pdf') : null;
                const readA = pdfA && pdfA.readAnnotationPopup ? pdfA.readAnnotationPopup() : null;
                return !!(readA && readA.open === false);
            }""",
            arg={"a": ids["mainTabId"]},
        )
        after = page.evaluate(
            """(ids) => {
                const a = window.prksGetTabContext(ids.a);
                const b = window.prksGetTabContext(ids.b);
                const readA = a.getResource('pdf').readAnnotationPopup();
                const readB = b.getResource('pdf').readAnnotationPopup();
                return {
                    owner: document.getElementById('panel-content').dataset.prksOwnerTabId,
                    aOpen: readA.open,
                    bId: readB.annId,
                    bComment: readB.comment,
                    bEpoch: readB.epoch
                };
            }""",
            arg={"a": ids["mainTabId"], "b": ids["secondaryTabId"]},
        )
        self.assertEqual(after["owner"], before["owner"])
        self.assertEqual(after["bId"], before["bId"])
        self.assertEqual(after["bComment"], before["bComment"])
        self.assertEqual(after["bEpoch"], before["bEpoch"])
        self.assertFalse(after["aOpen"])
        self.assertEqual(after["bId"], "B-current")
        self.assertEqual(after["bComment"], "B CURRENT")

    def test_secondary_retry_retries_failed_owner_route_only(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        work_a = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        concept_id = page.evaluate(
            "name => fetchConcepts().then(items => items.find(item => item.name === name).id)",
            arg=server.ids["concept_a"],
        )
        main_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        page.evaluate(
            """() => {
                window.__prksOriginalPresentRoute = window.prksVuePresentRoute;
                window.prksVuePresentRoute = function (request) {
                    if (request && request.feature === 'concept-detail') {
                        throw new Error('forced secondary render failure');
                    }
                    return window.__prksOriginalPresentRoute(request);
                };
            }"""
        )
        try:
            page.evaluate(
                "id => window.prksNavigate('#/concepts/' + id, { target: 'tile' })",
                arg=concept_id,
            )
            page.wait_for_function(
                """() => {
                    const snap = window.prksWorkspaceSnapshot();
                    const id = snap && snap.secondaryTree && snap.secondaryTree.tabId;
                    const ctx = id && window.prksGetTabContext(id);
                    return !!(ctx && ctx.query('#prks-route-retry'));
                }"""
            )
            secondary_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
            page.evaluate(
                """(id) => {
                    window.prksVuePresentRoute = window.__prksOriginalPresentRoute;
                    window.prksGetTabContext(id).query('#prks-route-retry').click();
                }""",
                arg=secondary_id,
            )
            page.wait_for_function(
                """(id) => {
                    const ctx = window.prksGetTabContext(id);
                    return !!(ctx && ctx.query('#prks-concept-edit-def'));
                }""",
                arg=secondary_id,
            )
            snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
            self.assertEqual(snap["mainTabId"], main_id)
            self.assertEqual(snap["secondaryTree"]["tabId"], secondary_id)
            self.assertIn(work_a, page.evaluate("() => location.hash"))
            self.assertIn(concept_id, page.evaluate("id => window.prksGetTabContext(id).route.hash", arg=secondary_id))
        finally:
            page.evaluate(
                """() => {
                    if (window.__prksOriginalPresentRoute) {
                        window.prksVuePresentRoute = window.__prksOriginalPresentRoute;
                    }
                }"""
            )

    def test_secondary_contextual_back_restores_its_tile_scroll_only(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        concept_id = page.evaluate(
            "name => fetchConcepts().then(items => items.find(item => item.name === name).id)",
            arg=server.ids["concept_a"],
        )
        page.evaluate("id => window.prksNavigate('#/people/' + id, { target: 'tile' })", arg=person_id)
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const id = snap && snap.secondaryTree && snap.secondaryTree.tabId;
                const ctx = id && window.prksGetTabContext(id);
                return !!(ctx && ctx.query('.person-profile'));
            }"""
        )
        ids = _workspace_ids(page)
        page.wait_for_timeout(600)
        positions = page.evaluate(
            """(ids) => {
                const main = window.prksGetTabContext(ids.main);
                const secondary = window.prksGetTabContext(ids.secondary);
                main.root.style.minHeight = '4000px';
                secondary.root.style.minHeight = '5000px';
                const localSelector = '.prks-folder-library__pane:not(.is-hidden) .prks-folder-library__scroll, .prks-people-library__scroll:not(.prks-people-library__scroll--embedded), .prks-group-library__scroll';
                // CSSOM, not a <style> element: the CSP refuses inline style.
                const style = new CSSStyleSheet();
                const rootSelector = '#' + CSS.escape(secondary.root.id);
                style.replaceSync(rootSelector + ' .prks-people-library__scroll::after,' +
                    rootSelector + ' .prks-group-library__scroll::after,' +
                    rootSelector + ' .prks-folder-library__scroll::after' +
                    "{content:'';display:block;height:5000px}");
                document.adoptedStyleSheets = [...document.adoptedStyleSheets, style];
                const mainScroll = main.root.closest('.prks-tile__body');
                const secondaryScroll = secondary.root.querySelector(localSelector) || secondary.root.closest('.prks-tile__body');
                mainScroll.scrollTop = 41;
                secondaryScroll.scrollTop = 333;
                const result = { main: mainScroll.scrollTop, secondary: secondaryScroll.scrollTop, local: secondaryScroll !== secondary.root.closest('.prks-tile__body') };
                window.prksNavigate('#/concepts/' + ids.concept, { tabId: ids.secondary });
                return result;
            }""",
            arg={"main": ids["mainTabId"], "secondary": ids["secondaryTabId"], "concept": concept_id},
        )
        self.assertGreater(positions["secondary"], 250)
        page.wait_for_function(
            """(id) => {
                const ctx = window.prksGetTabContext(id);
                return !!(ctx && ctx.query('#prks-concept-edit-def') && ctx.query('.prks-nav-back'));
            }""",
            arg=ids["secondaryTabId"],
        )
        page.evaluate(
            "id => window.prksGetTabContext(id).query('.prks-nav-back').click()",
            arg=ids["secondaryTabId"],
        )
        page.wait_for_function(
            "id => !!window.prksGetTabContext(id).query('.person-profile')",
            arg=ids["secondaryTabId"],
        )
        page.wait_for_timeout(500)
        after = page.evaluate(
            """(ids) => ({
                main: window.prksGetTabContext(ids.main).root.closest('.prks-tile__body').scrollTop,
                secondary: (() => {
                    const ctx = window.prksGetTabContext(ids.secondary);
                    const local = ctx.root.querySelector('.prks-folder-library__pane:not(.is-hidden) .prks-folder-library__scroll, .prks-people-library__scroll:not(.prks-people-library__scroll--embedded), .prks-group-library__scroll');
                    return (local || ctx.root.closest('.prks-tile__body')).scrollTop;
                })(),
                hash: location.hash,
                states: Array.from(window.prksGetTabContext(ids.secondary).navigation.routeStates.entries()),
                scrollHeight: window.prksGetTabContext(ids.secondary).root.closest('.prks-tile__body').scrollHeight,
                clientHeight: window.prksGetTabContext(ids.secondary).root.closest('.prks-tile__body').clientHeight
            })""",
            arg={"main": ids["mainTabId"], "secondary": ids["secondaryTabId"]},
        )
        self.assertEqual(after["main"], positions["main"])
        self.assertGreater(after["secondary"], 250, repr(after))
        self.assertIn(server.ids["work_a"], after["hash"])

    def test_work_work_runtimes_focus_notes_make_main(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_a = server.ids["work_a"]
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        extra_pages = []
        page.context.on("page", lambda p: extra_pages.append(p))
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.work-detail').length === 2")
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return snap && snap.mode === 'tiled' && snap.secondaryTree && snap.secondaryTree.type === 'leaf';
            }"""
        )
        ids = _workspace_ids(page)
        self.assertEqual(ids["mode"], "tiled")
        self.assertEqual(ids["mountedCount"], 2)
        self.assertNotEqual(ids["mainTabId"], ids["secondaryTabId"])
        self.assertEqual(ids["focusedTabId"], ids["secondaryTabId"])
        self.assertIn(work_a, ids["hash"])
        self.assertIn(WORK_A_TITLE, ids["title"])
        _wait_pdf_tab(page, ids["mainTabId"])
        _wait_pdf_tab(page, ids["secondaryTabId"])
        self.assertEqual(page.locator('[data-prks-role="pdf-viewer"]').count(), 2)
        self.assertEqual(len(page.context.pages), 1)
        self.assertEqual(extra_pages, [])

        isolated = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const a = window.prksGetTabContext(snap.mainTabId);
                const b = window.prksGetTabContext(snap.secondaryTree.tabId);
                const aPdf = a.getResource('pdf');
                const bPdf = b.getResource('pdf');
                const aNotes = a.getResource('workNotes');
                const bNotes = b.getResource('workNotes');
                window.__prksTileRt = { aPdf: aPdf, bPdf: bPdf, aNotes: aNotes, bNotes: bNotes };
                return {
                    ctx: a !== b,
                    pdf: aPdf !== bPdf,
                    notes: aNotes !== bNotes,
                    timers: a.timers !== b.timers,
                    mounted: window.prksTabContextDebugSnapshot().mountedCount,
                };
            }"""
        )
        self.assertTrue(isolated["ctx"])
        self.assertTrue(isolated["pdf"])
        self.assertTrue(isolated["notes"])
        self.assertEqual(isolated["mounted"], 2)

        page.locator(".prks-tile--main").click(position={"x": 24, "y": 80})
        page.wait_for_function("() => window.prksWorkspaceSnapshot().focusedTabId === window.prksWorkspaceSnapshot().mainTabId")
        _open_focused_pdf_annotation_drawer(page)
        self.assertIn(work_a, page.evaluate("() => location.hash"))
        page.locator(".prks-tile--secondary").click(position={"x": 24, "y": 80})
        page.wait_for_function(
            "() => window.prksWorkspaceSnapshot().focusedTabId === window.prksWorkspaceSnapshot().secondaryTree.tabId"
        )
        self.assertIn(work_a, page.evaluate("() => location.hash"))
        self.assertEqual(page.locator('[data-prks-role="pdf-viewer"]').count(), 2)
        page.keyboard.press("Escape")

        unique_a = "TILE-NOTE-A-%s" % int(time.time() * 1000)
        unique_b = "TILE-NOTE-B-%s" % int(time.time() * 1000)
        page.locator(".prks-tile--main .CodeMirror").click()
        page.keyboard.press("Control+A")
        page.keyboard.insert_text(unique_a)
        page.locator(".prks-tile--secondary .CodeMirror").click()
        page.keyboard.press("Control+A")
        page.keyboard.insert_text(unique_b)
        page.wait_for_function(
            """(pair) => {
                function val(tabId) {
                    const ctx = window.prksGetTabContext(tabId);
                    const wn = ctx && ctx.getResource('workNotes');
                    const ed = wn && wn.editor ? wn.editor : wn;
                    return ed && ed.value ? ed.value() : '';
                }
                const snap = window.prksWorkspaceSnapshot();
                return val(snap.mainTabId).indexOf(pair.a) !== -1 && val(snap.secondaryTree.tabId).indexOf(pair.b) !== -1;
            }""",
            arg={"a": unique_a, "b": unique_b},
        )
        page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                if (window.prksFlushPendingWorkResearchNotes) {
                    window.prksFlushPendingWorkResearchNotes(window.prksGetTabContext(snap.mainTabId));
                    window.prksFlushPendingWorkResearchNotes(window.prksGetTabContext(snap.secondaryTree.tabId));
                }
                const a = window.prksGetTabContext(snap.mainTabId);
                const b = window.prksGetTabContext(snap.secondaryTree.tabId);
                window.__prksTileRt = {
                    aPdf: a.getResource('pdf'),
                    bPdf: b.getResource('pdf'),
                    aNotes: a.getResource('workNotes'),
                    bNotes: b.getResource('workNotes'),
                };
            }"""
        )

        page.evaluate("() => window.prksWorkspaceMakeMain(window.prksWorkspaceSnapshot().secondaryTree.tabId)")
        page.wait_for_function(
            """(b) => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.mainTabId && location.hash.indexOf(b) !== -1 && snap.secondaryTree && snap.mainTabId !== snap.secondaryTree.tabId;
            }""",
            arg=work_b,
        )
        same = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const a = window.prksGetTabContext(snap.secondaryTree.tabId);
                const b = window.prksGetTabContext(snap.mainTabId);
                const rt = window.__prksTileRt;
                return {
                    aPdf: a.getResource('pdf') === rt.aPdf,
                    bPdf: b.getResource('pdf') === rt.bPdf,
                    aNotes: a.getResource('workNotes') === rt.aNotes,
                    bNotes: b.getResource('workNotes') === rt.bNotes,
                    mounted: window.prksTabContextDebugSnapshot().mountedCount,
                };
            }"""
        )
        self.assertTrue(same["aPdf"])
        self.assertTrue(same["bPdf"])
        self.assertTrue(same["aNotes"])
        self.assertTrue(same["bNotes"])
        self.assertEqual(same["mounted"], 2)
        self.assertIn(work_b, page.evaluate("() => location.hash"))
        self.assertIn(WORK_B_TITLE, page.evaluate("() => document.title"))
        self.assertNotEqual(page.evaluate("() => document.title"), "Work — PRKS")
        self.assertEqual(len(page.context.pages), 1)

    def test_alt_click_opens_tile_and_ctrl_still_parks(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        extra_pages = []
        page.context.on("page", lambda p: extra_pages.append(p))
        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector("a.work-linked-persons__chip-link")
        work_hash = page.evaluate("() => location.hash")
        page.locator("a.work-linked-persons__chip-link", has_text=PERSON_DISPLAY).click(modifiers=["Alt"])
        page.wait_for_selector(".prks-tile--secondary .person-profile")
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return snap && snap.mode === 'tiled' && document.querySelectorAll('.prks-tab-root').length === 2;
            }"""
        )
        ids = _workspace_ids(page)
        self.assertEqual(ids["hash"], work_hash)
        self.assertEqual(ids["mountedCount"], 2)
        self.assertEqual(ids["focusedTabId"], ids["secondaryTabId"])
        self.assertGreaterEqual(page.locator(".person-profile").count(), 1)
        self.assertGreaterEqual(page.locator(".work-detail").count(), 1)
        self.assertEqual(len(page.context.pages), 1)
        self.assertEqual(extra_pages, [])

        before = _workspace_tab_count(page)
        # Tiled PDF Works hide Back, and focused Secondary owns the right panel — so Main
        # may have no visible in-pane #/ link. Ctrl/Cmd-click a visible Secondary link instead.
        page.locator(".prks-tile--secondary a.prks-nav-back").click(modifiers=["Control"])
        page.wait_for_function(
            "n => document.querySelectorAll('.prks-workspace-tab').length === n",
            arg=before + 1,
        )
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)
        self.assertEqual(_workspace_ids(page)["mountedCount"], 2)
        self.assertEqual(len(page.context.pages), 1)

    def test_secondary_navigation_does_not_change_url(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        work_hash = page.evaluate("() => location.hash")
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        page.evaluate(
            """(pid) => {
                const snap = window.prksWorkspaceSnapshot();
                return window.prksNavigate('#/people/' + pid, { target: 'current', tabId: snap.secondaryTree.tabId });
            }""",
            arg=person_id,
        )
        page.wait_for_selector(".prks-tile--secondary .person-profile")
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)
        page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                window.prksWorkspaceMakeMain(snap.secondaryTree.tabId);
            }"""
        )
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        self.assertIn("/people/", page.evaluate("() => location.hash"))

    def test_workspace_overview_hide_split_and_dialog_a11y(self):
        """Overview visible panes follow visual-tiled; dialog traps focus and restores opener."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 2")

        btn = page.locator("#prks-workspace-overview-btn")
        btn.click()
        page.wait_for_selector("#prks-workspace-overview:not([hidden])")
        overview = page.locator("#prks-workspace-overview")
        self.assertEqual(overview.get_attribute("role"), "dialog")
        self.assertEqual(overview.get_attribute("aria-modal"), "true")
        summary = overview.locator(".prks-page-summary").inner_text()
        self.assertIn("2 visible panes", summary)
        self.assertEqual(btn.get_attribute("aria-expanded"), "true")

        # Focus stays inside the dialog on Tab wrap.
        page.keyboard.press("Tab")
        page.keyboard.press("Tab")
        page.keyboard.press("Tab")
        page.keyboard.press("Tab")
        page.keyboard.press("Tab")
        in_dialog = page.evaluate(
            """() => {
                const root = document.getElementById('prks-workspace-overview');
                return !!(root && root.contains(document.activeElement));
            }"""
        )
        self.assertTrue(in_dialog)

        page.keyboard.press("Escape")
        page.wait_for_function(
            "() => { const el = document.getElementById('prks-workspace-overview'); return !el || el.hidden; }"
        )
        self.assertEqual(btn.get_attribute("aria-expanded"), "false")
        focused_id = page.evaluate("() => document.activeElement && document.activeElement.id")
        self.assertEqual(focused_id, "prks-workspace-overview-btn")

        # Hide split preserves secondaryTree but Overview must count Main only.
        page.evaluate("() => window.prksWorkspaceSetMode('stacked')")
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === false")
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.mode === 'stacked' && !!snap.secondaryTree;
            }"""
        )
        btn.click()
        page.wait_for_selector("#prks-workspace-overview:not([hidden])")
        summary2 = overview.locator(".prks-page-summary").inner_text()
        self.assertIn("1 visible pane", summary2)
        self.assertIn("Stacked", summary2)
        parked = overview.locator(".prks-workspace-overview__section-label", has_text="Parked")
        self.assertTrue(parked.count() >= 1)
        page.keyboard.press("Escape")

    def test_workspace_overview_find_tab_on_phone(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 320, "height": 720})
        for route in ("projects", "people", "works/" + server.ids["work_a"], "playlists", "tags"):
            page.evaluate(
                """route => window.prksNavigate('#/' + route, { target: 'new-tab', activate: true })""",
                arg=route,
            )
            page.wait_for_function("route => location.hash === '#/' + route", arg=route)

        opener = page.locator("#prks-workspace-overview-btn")
        for button in (
            opener,
            page.locator("#prks-workspaces-btn"),
            page.locator("#prks-workspace-new-tab"),
            page.locator("#prks-workspace-tab-overflow"),
            page.locator("#prks-workspace-tile-layout"),
            page.locator(".is-main .prks-workspace-tab__close"),
        ):
            if not button.is_visible():
                continue
            box = button.bounding_box()
            self.assertIsNotNone(box)
            self.assertGreaterEqual(min(box["width"], box["height"]), 44)
        parked = page.locator(".prks-workspace-tab.is-parked", has=page.locator(".prks-workspace-tab__split"))
        parked.scroll_into_view_if_needed()
        sizes = parked.evaluate("""tab => ({
            activate: tab.querySelector('.prks-workspace-tab__activate').getBoundingClientRect().width,
            title: tab.querySelector('.prks-workspace-tab__title').getBoundingClientRect().width,
            split: tab.querySelector('.prks-workspace-tab__split').getBoundingClientRect().width,
            close: tab.querySelector('.prks-workspace-tab__close').getBoundingClientRect().width,
        })""")
        self.assertGreaterEqual(sizes["activate"], 44, sizes)
        self.assertGreaterEqual(sizes["title"], 40, sizes)
        self.assertGreaterEqual(min(sizes["split"], sizes["close"]), 44, sizes)
        # Every tab is wider than the strip here; arrow keys keep the focused title in view.
        title_in_view = """() => {
            const strip = document.getElementById('prks-workspace-tabs').getBoundingClientRect();
            const title = document.activeElement.querySelector('.prks-workspace-tab__title').getBoundingClientRect();
            return Math.min(title.right, strip.right) - Math.max(title.left, strip.left);
        }"""
        page.locator(".prks-workspace-tab__activate").first.focus()
        steps = page.locator(".prks-workspace-tab").count() - 1
        for key in ["ArrowRight"] * steps + ["ArrowLeft"] * steps:
            page.keyboard.press(key)
            self.assertGreaterEqual(page.evaluate(title_in_view), 20, key)

        # A save status repaint keeps a keyboard-focused Close in view.
        work_tab = parked.get_attribute("data-tab-id")
        work = page.locator(f'.prks-workspace-tab[data-tab-id="{work_tab}"]')
        work.locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("() => location.hash.startsWith('#/works/')")
        work.locator(".prks-workspace-tab__activate").focus()
        page.keyboard.press("Tab")
        close_in_view = """() => {
            const strip = document.getElementById('prks-workspace-tabs').getBoundingClientRect();
            const box = document.activeElement.getBoundingClientRect();
            return document.activeElement.classList.contains('prks-workspace-tab__close')
                && box.left >= strip.left - 1 && box.right <= strip.right + 1;
        }"""
        self.assertTrue(page.evaluate(close_in_view))
        # Tab to a partly clipped Close brings it fully into the strip.
        for width in range(330, 441, 5):
            with self.subTest(width=width):
                page.set_viewport_size({"width": width, "height": 720})
                work.locator(".prks-workspace-tab__activate").focus()
                work.evaluate("""tab => {
                    const strip = document.getElementById('prks-workspace-tabs');
                    const start = tab.querySelector('.prks-workspace-tab__activate').getBoundingClientRect().left;
                    strip.scrollLeft += start - strip.getBoundingClientRect().left;
                }""")
                page.keyboard.press("Tab")
                self.assertTrue(page.evaluate(close_in_view))
                page.keyboard.press("Shift+Tab")
                self.assertGreaterEqual(page.evaluate(title_in_view), 20)
        page.set_viewport_size({"width": 320, "height": 720})
        work.locator(".prks-workspace-tab__activate").focus()
        page.keyboard.press("Tab")
        page.evaluate("""id => {
            window.__realPendingSync = window.prksHasPendingWorkAnnotationSync;
            window.prksHasPendingWorkAnnotationSync = () => true;
            window.prksWorkspaceRefreshTabStatus(id);
        }""", work_tab)
        work.locator(".prks-workspace-tab__status--saving").wait_for(state="attached")
        page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        self.assertTrue(page.evaluate(close_in_view))
        page.evaluate("""id => {
            window.prksHasPendingWorkAnnotationSync = window.__realPendingSync;
            window.prksWorkspaceRefreshTabStatus(id);
        }""", work_tab)
        work.locator(".prks-workspace-tab__status").wait_for(state="detached")

        # Arrow focus on another tab survives a status repaint of Main.
        work.locator(".prks-workspace-tab__activate").focus()
        page.keyboard.press("ArrowRight")
        self.assertGreaterEqual(page.evaluate(title_in_view), 20)
        neighbor = page.evaluate_handle("() => document.activeElement")
        self.assertFalse(work.locator(".prks-workspace-tab__activate").evaluate("el => el === document.activeElement"))
        page.set_viewport_size({"width": 320, "height": 720})
        page.evaluate("""id => {
            window.prksHasPendingWorkAnnotationSync = () => true;
            window.prksWorkspaceRefreshTabStatus(id);
        }""", work_tab)
        work.locator(".prks-workspace-tab__status--saving").wait_for(state="attached")
        page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        self.assertTrue(neighbor.evaluate("el => el === document.activeElement"))
        self.assertGreaterEqual(page.evaluate(title_in_view), 20)
        page.evaluate("""id => {
            window.prksHasPendingWorkAnnotationSync = window.__realPendingSync;
            window.prksWorkspaceRefreshTabStatus(id);
        }""", work_tab)
        work.locator(".prks-workspace-tab__status").wait_for(state="detached")
        # Shift+Tab back from Split and Close of a parked tab shows its title again.
        main_tab = work.locator("xpath=preceding-sibling::*[@data-tab-id][1]")
        main_tab.locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("() => !location.hash.startsWith('#/works/')")
        self.assertIn("is-parked", work.get_attribute("class"))
        for width in range(320, 441, 10):
            with self.subTest(width=width, path="Tab and Shift+Tab across a parked tab"):
                page.set_viewport_size({"width": width, "height": 720})
                main_tab.locator(".prks-workspace-tab__activate").focus()
                page.keyboard.press("ArrowRight")
                for key in ("Tab", "Tab", "Shift+Tab", "Shift+Tab"):
                    page.keyboard.press(key)
                self.assertTrue(work.locator(".prks-workspace-tab__activate").evaluate("el => el === document.activeElement"))
                self.assertGreaterEqual(page.evaluate(title_in_view), 20)
        work.locator(".prks-workspace-tab__activate").click()
        page.wait_for_function("() => location.hash.startsWith('#/works/')")
        # Rotation narrows the strip with no new key press; the focused title stays in view.
        for landscape, portrait in (({"width": 640, "height": 360}, {"width": 360, "height": 640}),
                                    ({"width": 568, "height": 320}, {"width": 320, "height": 568})):
            with self.subTest(rotate_to=portrait["width"]):
                page.set_viewport_size(landscape)
                work.locator(".prks-workspace-tab__activate").focus()
                page.keyboard.press("ArrowLeft")
                page.keyboard.press("ArrowRight")
                self.assertTrue(work.locator(".prks-workspace-tab__activate").evaluate("el => el === document.activeElement"))
                page.set_viewport_size(portrait)
                page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
                self.assertGreaterEqual(page.evaluate(title_in_view), 20)
        page.set_viewport_size({"width": 320, "height": 720})
        opener.click()
        search = page.locator("[data-prks-tab-filter]")
        search.fill("missing tab")
        self.assertTrue(page.locator("[data-prks-tab-empty]").is_visible())
        self.assertEqual(page.locator("[data-prks-overview-tab]:visible").count(), 0)
        search.press("Escape")
        self.assertTrue(opener.evaluate("button => button === document.activeElement"))
        opener.click()
        self.assertEqual(search.input_value(), "")
        search.fill("  ReSeArCh WoRk ")
        self.assertEqual(page.locator("[data-prks-overview-tab]:visible").count(), 1)
        search.dispatch_event("keydown", {"key": "Escape", "isComposing": True})
        self.assertTrue(search.is_visible())
        self.assertEqual(search.input_value(), "  ReSeArCh WoRk ")
        search.fill("#/projects")
        self.assertEqual(page.locator("[data-prks-overview-tab]:visible").count(), 1)
        search.press("Enter")
        page.wait_for_function("() => location.hash === '#/projects'")
        self.assertEqual(opener.get_attribute("aria-expanded"), "false")

        # A tap on the centre of the parked Work's Close closes that tab, not its neighbour.
        tabs = page.locator(".prks-workspace-tab")
        count = tabs.count()
        close = parked.locator(".prks-workspace-tab__close")
        close.scroll_into_view_if_needed()
        box = close.bounding_box()
        x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
        self.assertTrue(close.evaluate("(button, [x, y]) => button.contains(document.elementFromPoint(x, y))", [x, y]))
        page.mouse.click(x, y)
        parked.wait_for(state="detached")
        self.assertEqual(tabs.count(), count - 1)
        self.assertEqual(page.evaluate("() => location.hash"), "#/projects")

    def test_workspace_overview_narrow_fallback_main_only(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        page.evaluate("() => window.prksWorkspaceSetNarrowFallback(true)")
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === false")
        page.wait_for_function("() => window.prksWorkspaceIsNarrowFallback() === true")
        page.locator("#prks-workspace-overview-btn").click()
        page.wait_for_selector("#prks-workspace-overview:not([hidden])")
        summary = page.locator("#prks-workspace-overview .prks-page-summary").inner_text()
        self.assertIn("1 visible pane", summary)
        self.assertNotIn("2 visible panes", summary)
        page.keyboard.press("Escape")

    def test_stack_hide_split_leave_guard_blocks_and_confirms(self):
        # Global "Hide split" (stacked mode) unmounts every visible Secondary leaf, so it is
        # still leave-guarded. Generic split placement is not: it never evicts an existing
        # leaf (see test_open_in_split_view_adds_beside_existing_leaf), so there is nothing to
        # guard there any more.
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        dialogs = []
        accept_next = {"v": False}

        def on_dialog(dialog):
            dialogs.append(dialog.message)
            if accept_next["v"]:
                dialog.accept()
            else:
                dialog.dismiss()

        page.on("dialog", on_dialog)
        page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const ctx = window.prksGetTabContext(snap.secondaryTree.tabId);
                window.prksHasPendingWorkAnnotationSync = function (c) {
                    return !!(c && ctx && c.tabId === ctx.tabId);
                };
            }"""
        )
        before = _workspace_ids(page)

        stack_denied = page.evaluate("() => window.prksWorkspaceSetMode('stacked')")
        self.assertFalse(stack_denied)
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().mode"), "tiled")
        self.assertEqual(len(dialogs), 1)

        accept_next["v"] = True
        stacked = page.evaluate("() => window.prksWorkspaceSetMode('stacked')")
        self.assertTrue(stacked)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(snap["mode"], "stacked")
        self.assertTrue(snap["secondaryTree"] and snap["secondaryTree"]["tabId"] == before["secondaryTabId"])
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 1)
        restored = page.evaluate("() => window.prksWorkspaceSetMode('tiled')")
        self.assertTrue(restored)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 2")

    def test_open_in_split_view_adds_beside_existing_leaf(self):
        """Spec workflow regression: A Main, B Secondary, C parked. Invoking C's tab-strip
        "Open in split view" action must split B with C -- B stays first/mounted, C becomes
        the second leaf/focused -- never evict B. Since B is never unmounted, no leave guard
        fires even though B has a pending (simulated) unsaved change."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        before = _workspace_ids(page)
        main_id = before["mainTabId"]
        b_id = before["secondaryTabId"]
        _wait_pdf_tab(page, b_id)

        page.evaluate(
            """(pid) => window.prksNavigate('#/people/' + pid, { target: 'new-tab', activate: false })""",
            arg=person_id,
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 3")
        c_id = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.tabs.find(function (t) {
                    return t.id !== snap.mainTabId && t.id !== snap.secondaryTree.tabId;
                }).id;
            }"""
        )
        tabs_before_split = page.evaluate("() => window.prksWorkspaceSnapshot().tabs.length")

        dialogs = []
        page.on("dialog", lambda d: (dialogs.append(d.message), d.dismiss()))
        page.evaluate(
            """(bId) => {
                const ctx = window.prksGetTabContext(bId);
                window.prksHasPendingWorkAnnotationSync = function (c) {
                    return !!(c && ctx && c.tabId === ctx.tabId);
                };
                window.__prksOpenSplitB = ctx.getResource('pdf');
            }""",
            arg=b_id,
        )

        page.locator('.prks-workspace-tab[data-tab-id="' + c_id + '"] .prks-workspace-tab__split').click()
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.secondaryTree && snap.secondaryTree.type === 'split';
            }"""
        )

        self.assertEqual(dialogs, [])
        tree = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree")
        self.assertEqual(tree["axis"], "left-right")
        self.assertEqual(tree["first"]["tabId"], b_id)
        self.assertEqual(tree["second"]["tabId"], c_id)
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(snap["mainTabId"], main_id)
        self.assertEqual(snap["focusedTabId"], c_id)
        self.assertEqual(len(snap["tabs"]), tabs_before_split)  # C reused, never duplicated
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 3)
        self.assertEqual(page.locator(".prks-tile").count(), 3)
        self.assertEqual(page.evaluate("() => location.hash"), before["hash"])
        self.assertTrue(
            page.evaluate(
                "(id) => window.prksGetTabContext(id).getResource('pdf') === window.__prksOpenSplitB",
                arg=b_id,
            )
        )

    def test_navigate_tile_target_splits_single_secondary_leaf(self):
        """Alt-click / generic {target:'tile'} navigation shares tileTab()'s default-placement
        rule: with exactly one existing Secondary leaf, it splits that leaf with the new tab
        instead of replacing it."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        main_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        tabs_before = page.evaluate("() => window.prksWorkspaceSnapshot().tabs.length")
        work_hash = page.evaluate("() => location.hash")

        page.evaluate(
            """(pid) => window.prksNavigate('#/people/' + pid, { target: 'tile' })""",
            arg=person_id,
        )
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.secondaryTree && snap.secondaryTree.type === 'split';
            }"""
        )
        tree = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree")
        self.assertEqual(tree["first"]["tabId"], b_id)
        self.assertNotEqual(tree["second"]["tabId"], b_id)
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(snap["mainTabId"], main_id)
        self.assertEqual(snap["focusedTabId"], tree["second"]["tabId"])
        self.assertEqual(len(snap["tabs"]), tabs_before + 1)
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)
        self.assertEqual(page.locator(".prks-tile").count(), 3)

    def test_close_secondary_tile_header_keeps_main_url(self):
        # The per-tile header "x" closes that Secondary leaf's tab outright (distinct from the
        # global Split toolbar button's Hide/Show split, which is covered elsewhere).
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        work_hash = page.evaluate("() => location.hash")
        sec_before = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        page.locator(".prks-tile--secondary .prks-tile-header__close").click()
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertIsNone(snap["secondaryTree"])
        self.assertFalse(any(t["id"] == sec_before for t in snap["tabs"]))
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 1)

    def test_hide_leaf_parks_tab_without_closing_it(self):
        # Local "Hide from split" (per-pane park) keeps the logical tab open, distinct from
        # Close (which destroys it) and from the global Hide split (which parks every pane but
        # preserves the whole tree). Reopening reuses the same tab id.
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        work_hash = page.evaluate("() => location.hash")
        sec = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        page.evaluate("(id) => window.prksWorkspaceHideLeaf(id)", arg=sec)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().secondaryTree === null")
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertTrue(any(t["id"] == sec for t in snap["tabs"]))
        self.assertEqual(snap["mode"], "stacked")
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 1)

        reopened = page.evaluate("(id) => window.prksWorkspaceTileTab(id)", arg=sec)
        self.assertIsNotNone(reopened)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        after = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(after["secondaryTree"]["tabId"], sec)
        self.assertEqual(len(after["tabs"]), len(snap["tabs"]))

    def test_recursive_multi_pane_tree_focus_and_request_count(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)
        work_hash = page.evaluate("() => location.hash")

        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(snap["mode"], "tiled")
        self.assertEqual(snap["mainTabId"], tree["main_id"])
        self.assertEqual(snap["focusedTabId"], tree["d_id"])  # newly split D becomes focused
        self.assertIn(server.ids["work_a"], work_hash)
        leaves = page.evaluate(
            "() => window.collectLeafTabIds(window.prksWorkspaceSnapshot().secondaryTree)"
        )
        self.assertEqual(sorted(leaves), sorted([tree["b_id"], tree["c_id"], tree["d_id"]]))
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 4)
        self.assertEqual(page.locator(".prks-tile").count(), 4)

        seen = []

        def on_request(req):
            if req.method == "GET":
                seen.append(urlparse(req.url).path)

        page.on("request", on_request)

        # Focus B then C; right panel/focus follows, Main/URL do not move.
        page.evaluate("(id) => window.prksWorkspaceFocusTab(id)", arg=tree["b_id"])
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().focusedTabId"), tree["b_id"])
        page.evaluate("(id) => window.prksWorkspaceFocusTab(id)", arg=tree["c_id"])
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().focusedTabId"), tree["c_id"])
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)

        # Resize the nested C|D separator; Main/Secondary root ratio is unaffected.
        inner_split_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.second.id")
        inner_sep = page.locator('[data-prks-split-id="' + inner_split_id + '"][role="separator"]')
        box = inner_sep.bounding_box()
        start_x = box["x"] + box["width"] / 2
        start_y = box["y"] + box["height"] / 2
        page.mouse.move(start_x, start_y)
        page.mouse.down()
        page.mouse.move(start_x + 40, start_y, steps=6)
        page.mouse.up()

        # Make D Main, then close its former sibling C. Deep tree mutations must not reload
        # any unaffected Work.
        page.evaluate("(id) => window.prksWorkspaceMakeMain(id)", arg=tree["d_id"])
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mainTabId !== undefined")
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId"), tree["d_id"])
        self.assertIn(server.ids["work_b"], page.evaluate("() => location.hash"))
        page.evaluate("(id) => window.prksWorkspaceCloseTab(id)", arg=tree["c_id"])
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 3")

        for path in ("/api/works/" + server.ids["work_a"], "/api/works/" + server.ids["work_b"]):
            self.assertNotIn(path, seen, "unaffected leaf reloaded during focus/resize/make-main/close: " + path)

    def test_make_main_deep_leaf_preserves_runtimes(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)

        page.evaluate(
            """(ids) => {
                window.__prksMultiRt = {
                    aPdf: window.prksGetTabContext(ids.main).getResource('pdf'),
                    aNotes: window.prksGetTabContext(ids.main).getResource('workNotes'),
                    dPdf: window.prksGetTabContext(ids.d).getResource('pdf'),
                    dNotes: window.prksGetTabContext(ids.d).getResource('workNotes'),
                };
            }""",
            arg={"main": tree["main_id"], "d": tree["d_id"]},
        )

        made_main = page.evaluate("(id) => window.prksWorkspaceMakeMain(id)", arg=tree["d_id"])
        self.assertTrue(made_main)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mainTabId !== undefined")
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(snap["mainTabId"], tree["d_id"])
        self.assertEqual(snap["focusedTabId"], tree["d_id"])
        self.assertIn(server.ids["work_b"], page.evaluate("() => location.hash"))

        # Old Main (A) now occupies D's exact former leaf position; tree shape (B on top,
        # bottom split of C|A) is otherwise unchanged -- no rebuild, no reorder.
        shape_ok = page.evaluate(
            """(ids) => {
                const tree = window.prksWorkspaceSnapshot().secondaryTree;
                if (!tree || tree.type !== 'split' || tree.axis !== 'top-bottom') return false;
                if (!tree.first || tree.first.type !== 'leaf' || tree.first.tabId !== ids.b) return false;
                const inner = tree.second;
                if (!inner || inner.type !== 'split' || inner.axis !== 'left-right') return false;
                if (!inner.first || inner.first.tabId !== ids.c) return false;
                if (!inner.second || inner.second.tabId !== ids.oldMain) return false;
                return true;
            }""",
            arg={"b": tree["b_id"], "c": tree["c_id"], "oldMain": tree["main_id"]},
        )
        self.assertTrue(shape_ok, "expected an in-place role swap, not a rebuilt tree")

        identity = page.evaluate(
            """(ids) => {
                const rt = window.__prksMultiRt;
                const a = window.prksGetTabContext(ids.main);
                const d = window.prksGetTabContext(ids.d);
                return {
                    aPdfSame: a.getResource('pdf') === rt.aPdf,
                    aNotesSame: a.getResource('workNotes') === rt.aNotes,
                    dPdfSame: d.getResource('pdf') === rt.dPdf,
                    dNotesSame: d.getResource('workNotes') === rt.dNotes,
                    mounted: window.prksTabContextDebugSnapshot().mountedCount,
                };
            }""",
            arg={"main": tree["main_id"], "d": tree["d_id"]},
        )
        self.assertTrue(identity["aPdfSame"])
        self.assertTrue(identity["aNotesSame"])
        self.assertTrue(identity["dPdfSame"])
        self.assertTrue(identity["dNotesSame"])
        self.assertEqual(identity["mounted"], 4)

    def test_close_leaf_collapses_tree_without_remount(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)

        page.evaluate(
            """(ids) => {
                window.__prksCollapseRt = {
                    bCtx: window.prksGetTabContext(ids.b),
                    dCtx: window.prksGetTabContext(ids.d),
                };
            }""",
            arg={"b": tree["b_id"], "d": tree["d_id"]},
        )
        closed = page.evaluate("(id) => window.prksWorkspaceCloseTab(id)", arg=tree["c_id"])
        self.assertTrue(closed)
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 3")

        shape_ok = page.evaluate(
            """(ids) => {
                const tree = window.prksWorkspaceSnapshot().secondaryTree;
                return !!(
                    tree && tree.type === 'split' &&
                    tree.first && tree.first.type === 'leaf' && tree.first.tabId === ids.b &&
                    tree.second && tree.second.type === 'leaf' && tree.second.tabId === ids.d
                );
            }""",
            arg={"b": tree["b_id"], "d": tree["d_id"]},
        )
        self.assertTrue(shape_ok, "expected a collapsed 2-leaf tree with no redundant split node")

        identity = page.evaluate(
            """(ids) => {
                const rt = window.__prksCollapseRt;
                return {
                    bSame: window.prksGetTabContext(ids.b) === rt.bCtx,
                    dSame: window.prksGetTabContext(ids.d) === rt.dCtx,
                };
            }""",
            arg={"b": tree["b_id"], "d": tree["d_id"]},
        )
        self.assertTrue(identity["bSame"])
        self.assertTrue(identity["dSame"])
        self.assertEqual(page.locator(".prks-tile").count(), 3)
        # Workspace dividers only (excludes each Work pane's own internal PDF/notes resizer).
        self.assertEqual(page.locator(".prks-splitter").count(), 2)

    def test_visible_secondary_tab_click_focuses_not_promotes(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)
        work_hash = page.evaluate("() => location.hash")

        page.locator('.prks-workspace-tab[data-tab-id="' + tree["c_id"] + '"] .prks-workspace-tab__activate').click()
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(snap["focusedTabId"], tree["c_id"])
        self.assertEqual(snap["mainTabId"], tree["main_id"])
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 4)

        # Clicking Main's own tab entry just focuses Main back; no remount, no history entry.
        page.locator('.prks-workspace-tab[data-tab-id="' + tree["main_id"] + '"] .prks-workspace-tab__activate').click()
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().focusedTabId"), tree["main_id"])
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 4)

    def test_nested_divider_pointer_and_keyboard_resize(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        # Wide enough that the doubly-nested C|D pane clears its own left-right minimum-width
        # bounds (280px per side) even after the shell sidebar and the root 58/42 Main/Secondary
        # split; otherwise its ratio legitimately (and correctly) clamps to a safe 50/50 midpoint.
        page.set_viewport_size({"width": 2200, "height": 900})
        tree = _build_three_leaf_tree(page, server)

        root_ratio_before = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")
        top_split_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.id")
        inner_split_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.second.id")

        top_sep = page.locator('[data-prks-split-id="' + top_split_id + '"][role="separator"]')
        self.assertEqual(top_sep.get_attribute("aria-orientation"), "horizontal")
        inner_sep = page.locator('[data-prks-split-id="' + inner_split_id + '"][role="separator"]')
        self.assertEqual(inner_sep.get_attribute("aria-orientation"), "vertical")

        def ratio_of(split_id):
            return page.evaluate(
                "(id) => window.findNodeById(window.prksWorkspaceSnapshot().secondaryTree, id).ratio",
                arg=split_id,
            )

        # Pointer-drag the nested vertical (C|D) separator; the sibling B and the root
        # Main/Secondary ratio are unaffected.
        box = inner_sep.bounding_box()
        start_x = box["x"] + box["width"] / 2
        start_y = box["y"] + box["height"] / 2
        page.mouse.move(start_x, start_y)
        page.mouse.down()
        page.mouse.move(start_x + 60, start_y, steps=8)
        page.mouse.up()
        self.assertNotEqual(ratio_of(inner_split_id), 0.5)
        self.assertEqual(ratio_of(top_split_id), 0.5)
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio"), root_ratio_before)

        # Keyboard resize on the nested horizontal (B / C+D) separator: arrows, shift+arrows,
        # Home/End, and ARIA values track the ratio.
        top_sep.focus()
        page.keyboard.press("ArrowDown")
        after_down = ratio_of(top_split_id)
        self.assertGreater(after_down, 0.5)
        self.assertEqual(top_sep.get_attribute("aria-valuenow"), str(round(after_down * 100)))
        page.keyboard.press("ArrowUp")
        page.keyboard.press("Shift+ArrowDown")
        after_shift = ratio_of(top_split_id)
        self.assertGreater(after_shift, 0.5)
        page.keyboard.press("Home")
        min_ratio = ratio_of(top_split_id)
        self.assertLess(min_ratio, 0.5)
        page.keyboard.press("End")
        max_ratio = ratio_of(top_split_id)
        self.assertGreater(max_ratio, 0.5)

        # Double-click resets that split back to 0.5; the other nested split is untouched.
        top_sep.dblclick()
        self.assertAlmostEqual(ratio_of(top_split_id), 0.5, places=2)
        self.assertNotEqual(ratio_of(inner_split_id), 0.5)

        # Resizing never fetches a route/PDF.
        seen = []
        page.on("request", lambda req: seen.append(req.url))
        page.mouse.move(start_x, start_y)
        page.mouse.down()
        page.mouse.move(start_x - 30, start_y, steps=5)
        page.mouse.up()
        self.assertEqual(seen, [])

    def test_narrow_fallback_preserves_recursive_tree_and_atomic_rejection(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)
        tree_before = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree")

        dialogs = []

        def on_dialog(dialog):
            dialogs.append(dialog.message)
            dialog.dismiss()

        page.on("dialog", on_dialog)

        # D (a real Work/PDF leaf, deep in the tree) has a pending PDF annotation sync.
        page.evaluate(
            """(id) => {
                const target = window.prksGetTabContext(id);
                window.prksHasPendingWorkAnnotationSync = function (c) {
                    return !!(c && target && c.tabId === target.tabId);
                };
            }""",
            arg=tree["d_id"],
        )
        rejected = page.evaluate("() => window.prksWorkspaceSetNarrowFallback(true)")
        self.assertFalse(rejected)
        self.assertEqual(len(dialogs), 1)
        self.assertTrue(page.evaluate("() => window.prksWorkspaceVisualTiled()"))
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 4)
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree"), tree_before)

        # Ordinary paints (a sibling focus change) must not re-trigger the rejected prompt.
        page.evaluate("(id) => window.prksWorkspaceFocusTab(id)", arg=tree["b_id"])
        self.assertEqual(len(dialogs), 1)

        # Clear the guard and retry: succeeds, every leaf unmounts, the tree survives logically.
        page.evaluate("() => { window.prksHasPendingWorkAnnotationSync = function () { return false; }; }")
        ok = page.evaluate("() => window.prksWorkspaceSetNarrowFallback(true)")
        self.assertTrue(ok)
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === false")
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 1)
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree"), tree_before)

        widened = page.evaluate("() => window.prksWorkspaceSetNarrowFallback(false)")
        self.assertTrue(widened)
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 4)
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree"), tree_before)

    def test_visible_pane_cap_blocks_split(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)  # 1 Main + 3 Secondary already mounted
        self.assertFalse(page.evaluate("() => window.prksWorkspaceCanAddSecondaryLeaf()"))

        blocked = page.evaluate(
            """(a) => window.prksWorkspaceSplitLeaf(a.target, 'left-right', { hash: '#/works/' + a.workA })""",
            arg={"target": tree["b_id"], "workA": server.ids["work_a"]},
        )
        self.assertFalse(blocked)
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 4)

        _open_pane_actions(page, tree["d_id"])
        split_right = page.locator("#prks-workspace-menu .prks-workspace-menu__item", has_text="Split right")
        split_down = page.locator("#prks-workspace-menu .prks-workspace-menu__item", has_text="Split down")
        self.assertTrue(split_right.is_disabled())
        self.assertTrue(split_down.is_disabled())
        self.assertIn("Maximum of 4 visible panes", split_right.get_attribute("title") or "")
        page.keyboard.press("Escape")
        page.wait_for_selector("#prks-workspace-menu[hidden]", state="attached")

        # Ordinary New Tab still works, and the new tab stays parked (not mounted).
        page.evaluate("() => window.prksNavigate('#/folders', { target: 'new-tab', activate: false })")
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 5")
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 4)

    def test_unsupported_secondary_nav_respects_leave(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        ids = _workspace_ids(page)
        _wait_pdf_tab(page, ids["secondaryTabId"])
        dialogs = []

        def on_dialog(dialog):
            dialogs.append(dialog.message)
            dialog.dismiss()

        page.on("dialog", on_dialog)
        page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const ctx = window.prksGetTabContext(snap.secondaryTree.tabId);
                window.prksHasPendingWorkAnnotationSync = function (c) {
                    return !!(c && ctx && c.tabId === ctx.tabId);
                };
            }"""
        )
        before = _workspace_ids(page)
        denied = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return window.prksNavigate('#/folders', { target: 'current', tabId: snap.secondaryTree.tabId });
            }"""
        )
        self.assertFalse(denied)
        after = _workspace_ids(page)
        self.assertEqual(after["mainTabId"], before["mainTabId"])
        self.assertEqual(after["secondaryTabId"], before["secondaryTabId"])
        self.assertEqual(after["focusedTabId"], before["focusedTabId"])
        self.assertEqual(after["mode"], "tiled")
        self.assertEqual(after["hash"], before["hash"])
        self.assertEqual(after["mountedCount"], 2)
        self.assertEqual(len(dialogs), 1)

    def test_browser_back_forward_after_make_main(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_a = server.ids["work_a"]
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.work-detail').length === 2")
        ids = _workspace_ids(page)
        _wait_pdf_tab(page, ids["mainTabId"])
        _wait_pdf_tab(page, ids["secondaryTabId"])
        page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const a = window.prksGetTabContext(snap.mainTabId);
                const b = window.prksGetTabContext(snap.secondaryTree.tabId);
                window.__prksHistRt = {
                    aId: snap.mainTabId,
                    bId: snap.secondaryTree.tabId,
                    aPdf: a.getResource('pdf'),
                    bPdf: b.getResource('pdf'),
                };
                history.pushState(history.state, '', location.href);
                window.prksWorkspaceMakeMain(snap.secondaryTree.tabId);
            }"""
        )
        page.wait_for_function(
            """(b) => location.hash.indexOf(b) !== -1 && window.prksWorkspaceSnapshot().mainTabId === window.__prksHistRt.bId""",
            arg=work_b,
        )
        page.go_back()
        page.wait_for_function(
            """(a) => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.mainTabId === window.__prksHistRt.aId && location.hash.indexOf(a) !== -1;
            }""",
            arg=work_a,
        )
        back = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const rt = window.__prksHistRt;
                const a = window.prksGetTabContext(rt.aId);
                const b = window.prksGetTabContext(rt.bId);
                return {
                    main: snap.mainTabId,
                    secondary: snap.secondaryTree && snap.secondaryTree.tabId,
                    mounted: window.prksTabContextDebugSnapshot().mountedCount,
                    aPdf: a.getResource('pdf') === rt.aPdf,
                    bPdf: b.getResource('pdf') === rt.bPdf,
                    hash: location.hash,
                };
            }"""
        )
        self.assertEqual(back["main"], page.evaluate("() => window.__prksHistRt.aId"))
        self.assertEqual(back["secondary"], page.evaluate("() => window.__prksHistRt.bId"))
        self.assertEqual(back["mounted"], 2)
        self.assertTrue(back["aPdf"])
        self.assertTrue(back["bPdf"])
        self.assertIn(work_a, back["hash"])
        page.go_forward()
        page.wait_for_function(
            """(b) => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.mainTabId === window.__prksHistRt.bId && location.hash.indexOf(b) !== -1;
            }""",
            arg=work_b,
        )
        fwd = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const rt = window.__prksHistRt;
                const a = window.prksGetTabContext(rt.aId);
                const b = window.prksGetTabContext(rt.bId);
                return {
                    main: snap.mainTabId,
                    secondary: snap.secondaryTree && snap.secondaryTree.tabId,
                    mounted: window.prksTabContextDebugSnapshot().mountedCount,
                    aPdf: a.getResource('pdf') === rt.aPdf,
                    bPdf: b.getResource('pdf') === rt.bPdf,
                };
            }"""
        )
        self.assertEqual(fwd["main"], page.evaluate("() => window.__prksHistRt.bId"))
        self.assertEqual(fwd["secondary"], page.evaluate("() => window.__prksHistRt.aId"))
        self.assertEqual(fwd["mounted"], 2)
        self.assertTrue(fwd["aPdf"])
        self.assertTrue(fwd["bPdf"])

    def test_close_main_promotes_secondary_title(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        page.wait_for_function(
            """(title) => {
                const snap = window.prksWorkspaceSnapshot();
                const tab = snap.tabs.find(function (t) { return t.id === snap.secondaryTree.tabId; });
                return !!(tab && tab.title === title);
            }""",
            arg=WORK_B_TITLE,
        )
        page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return window.prksWorkspaceCloseTab(snap.mainTabId);
            }"""
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        self.assertIn(WORK_B_TITLE, page.evaluate("() => document.title"))
        self.assertNotEqual(page.evaluate("() => document.title"), "Work — PRKS")
        self.assertIn(work_b, page.evaluate("() => location.hash"))
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 1)

    def test_parked_tab_split_action_reuses_tab(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_a = server.ids["work_a"]
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false })""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
        before = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const parked = snap.tabs.find(function (t) { return t.id !== snap.mainTabId; });
                return {
                    tabCount: snap.tabs.length,
                    parkedId: parked && parked.id,
                    parkedHistory: parked && parked.history.slice(),
                    hash: location.hash,
                };
            }"""
        )
        split = page.locator(".prks-workspace-tab.is-parked .prks-workspace-tab__split")
        self.assertEqual(split.count(), 1)
        self.assertEqual(page.locator(".prks-workspace-tab.is-parked .prks-workspace-tab__split button").count(), 0)
        self.assertIn("Open", split.get_attribute("aria-label") or "")
        split.focus()
        page.keyboard.press("Enter")
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        page.wait_for_selector(".prks-tile--secondary .work-detail")
        after = _workspace_ids(page)
        self.assertEqual(after["mode"], "tiled")
        self.assertEqual(after["mountedCount"], 2)
        self.assertIn(work_a, after["hash"])
        self.assertEqual(after["secondaryTabId"], before["parkedId"])
        self.assertEqual(after["focusedTabId"], before["parkedId"])
        self.assertNotEqual(after["mainTabId"], after["secondaryTabId"])
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(len(snap["tabs"]), before["tabCount"])
        parked = [t for t in snap["tabs"] if t["id"] == before["parkedId"]][0]
        self.assertEqual(parked["history"], before["parkedHistory"])
        self.assertEqual(page.locator(".prks-tile--secondary .work-detail").count(), 1)

    def test_split_control_opens_palette_without_alt(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        work_hash = page.evaluate("() => location.hash")
        page.locator("#prks-workspace-tile-layout").click()
        page.wait_for_selector("#prks-command-palette:not([hidden])")
        self.assertIn("Open in split view", page.locator("#prks-command-palette-title").text_content())
        page.locator("#prks-command-palette-input").fill(WORK_B_TITLE)
        work_label = page.locator(
            ".prks-command-palette__option-label",
            has_text=re.compile("^" + re.escape(WORK_B_TITLE) + "$"),
        )
        work_label.wait_for()
        page.locator(".prks-command-palette__option").filter(has=work_label).click()
        page.wait_for_function("() => document.querySelectorAll('.work-detail').length === 2")
        ids = _workspace_ids(page)
        self.assertEqual(ids["mode"], "tiled")
        self.assertEqual(ids["hash"], work_hash)
        self.assertEqual(ids["mountedCount"], 2)
        self.assertEqual(len(page.context.pages), 1)
        self.assertIn(work_b, page.evaluate("() => window.prksWorkspaceSnapshot().tabs.map(t => t.route).join(' ')"))

    def test_split_palette_reuses_open_tab(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false })""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
        b_id = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.tabs.find(function (t) { return t.id !== snap.mainTabId; }).id;
            }"""
        )
        page.locator("#prks-workspace-tile-layout").click()
        page.wait_for_selector("#prks-command-palette:not([hidden])")
        heading = page.locator(".prks-command-palette__heading", has_text="Open tabs")
        heading.wait_for()
        page.locator(".prks-command-palette__option").first.click()
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(len(snap["tabs"]), 2)
        self.assertEqual(snap["secondaryTree"]["tabId"], b_id)

    def test_folders_parked_tab_has_no_split_action(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate("() => window.prksNavigate('#/folders', { target: 'new-tab', activate: false })")
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
        self.assertEqual(page.locator(".prks-workspace-tab.is-parked .prks-workspace-tab__split").count(), 0)
        page.locator("#prks-workspace-tile-layout").click()
        page.wait_for_selector("#prks-command-palette:not([hidden])")
        labels = page.locator(".prks-command-palette__option-label").all_text_contents()
        self.assertFalse(any(t.strip() == "Folders" for t in labels))

    def test_narrow_split_announces_instead_of_hiding(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        page.evaluate("() => window.prksWorkspaceSetNarrowFallback(true)")
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === false")
        btn = page.locator("#prks-workspace-tile-layout")
        self.assertEqual(btn.get_attribute("aria-pressed"), "false")
        self.assertIn("unavailable", (btn.get_attribute("aria-label") or "").lower())
        btn.click()
        page.wait_for_function(
            """() => (document.getElementById('prks-workspace-live') || {}).textContent.indexOf('wider workspace') !== -1"""
        )
        status = page.locator("#prks-workspace-status")
        self.assertTrue(status.is_visible())
        self.assertIn("wider workspace", (status.inner_text() or "").lower())
        self.assertFalse(page.evaluate("() => window.prksWorkspaceVisualTiled()"))
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().mode"), "tiled")
        # Repeated Show-split while already narrow must not spawn extra status nodes.
        btn.click()
        self.assertEqual(page.locator("#prks-workspace-status").count(), 1)
        self.assertTrue(status.is_visible())
        self.assertIn("wider workspace", (status.inner_text() or "").lower())

    def test_narrow_split_visible_status_on_explicit_tile(self):
        """Canvas under the narrow threshold: Open in split view parks the tab and shows
        visible + SR feedback; no side-by-side tiles."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1280, "height": 800})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        # Keep Details open so the workspace canvas matches the reported ~706px case.
        page.evaluate(
            """() => {
                const app = document.getElementById('app-container');
                if (app) app.classList.remove('app-container--hide-right-panel');
            }"""
        )
        page.wait_for_function(
            """() => {
                const c = document.querySelector('.prks-workspace-canvas');
                return !!(c && c.clientWidth > 0 && c.clientWidth < 720);
            }"""
        )
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === false")
        page.wait_for_function(
            """() => {
                const live = document.getElementById('prks-workspace-live');
                const status = document.getElementById('prks-workspace-status');
                return !!(live && live.textContent.indexOf('wider workspace') !== -1
                    && status && !status.hidden
                    && status.textContent.indexOf('wider workspace') !== -1);
            }"""
        )
        snap = page.evaluate(
            """() => {
                const s = window.prksWorkspaceSnapshot();
                const debug = window.prksTabContextDebugSnapshot && window.prksTabContextDebugSnapshot();
                return {
                    mode: s.mode,
                    visual: window.prksWorkspaceVisualTiled(),
                    secondary: !!(s.secondaryTree),
                    mounted: debug ? debug.mountedCount : null,
                    canvasWidth: (document.querySelector('.prks-workspace-canvas') || {}).clientWidth || 0,
                };
            }"""
        )
        self.assertEqual(snap["mode"], "tiled")
        self.assertFalse(snap["visual"])
        self.assertTrue(snap["secondary"])
        self.assertEqual(snap["mounted"], 1)
        self.assertLess(snap["canvasWidth"], 720)

    def test_wide_split_tiles_without_narrow_warning(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        status = page.locator("#prks-workspace-status")
        self.assertEqual(status.count(), 1)
        self.assertFalse(status.is_visible())
        live = (page.locator("#prks-workspace-live").inner_text() or "").lower()
        self.assertNotIn("wider workspace", live)
        self.assertGreaterEqual(
            page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"),
            2,
        )

    def test_many_tabs_overflow_reveals_main(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1100, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => {
                const jobs = [];
                for (let i = 0; i < 12; i++) {
                    jobs.push(window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false }));
                }
                return Promise.all(jobs);
            }""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length >= 12")
        overflow = page.evaluate(
            """() => {
                const list = document.getElementById('prks-workspace-tabs');
                return !!(list && list.scrollWidth > list.clientWidth + 2);
            }"""
        )
        self.assertTrue(overflow)
        last_id = page.evaluate("() => window.prksWorkspaceSnapshot().tabs.slice(-1)[0].id")
        page.evaluate("(id) => window.prksWorkspaceActivateTab(id)", arg=last_id)
        page.wait_for_function(
            "(id) => window.prksWorkspaceSnapshot().mainTabId === id",
            arg=last_id,
        )
        visible = page.evaluate(
            """(id) => {
                const list = document.getElementById('prks-workspace-tabs');
                const wrap = list && list.querySelector('.prks-workspace-tab[data-tab-id="' + id + '"]');
                if (!list || !wrap) return false;
                const lr = list.getBoundingClientRect();
                const wr = wrap.getBoundingClientRect();
                return wr.left >= lr.left - 2 && wr.right <= lr.right + 2;
            }""",
            arg=last_id,
        )
        self.assertTrue(visible)
        overflow_btn = page.locator("#prks-workspace-tab-overflow")
        self.assertEqual(overflow_btn.count(), 1)

    def test_overflow_menu_keyboard_split_and_escape(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => {
                const jobs = [];
                for (let i = 0; i < 12; i++) {
                    jobs.push(window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false }));
                }
                return Promise.all(jobs);
            }""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length >= 12")
        page.evaluate(
            """() => {
                const list = document.getElementById('prks-workspace-tabs');
                if (list) list.style.maxWidth = '12rem';
                const snap = window.prksWorkspaceSnapshot();
                if (snap && snap.mainTabId && window.prksWorkspaceActivateTab) {
                    return window.prksWorkspaceActivateTab(snap.mainTabId);
                }
            }"""
        )
        page.wait_for_function(
            """() => {
                const btn = document.getElementById('prks-workspace-tab-overflow');
                const list = document.getElementById('prks-workspace-tabs');
                return !!(btn && !btn.hidden && list && list.scrollWidth > list.clientWidth + 2);
            }"""
        )
        page.locator("#prks-workspace-tab-overflow").focus()
        page.keyboard.press("Enter")
        page.wait_for_selector("#prks-workspace-menu:not([hidden])")
        page.keyboard.press("Escape")
        page.wait_for_function(
            """() => {
                const menu = document.getElementById('prks-workspace-menu');
                return !!(menu && menu.hidden && document.activeElement && document.activeElement.id === 'prks-workspace-tab-overflow');
            }"""
        )
        page.keyboard.press("Enter")
        page.wait_for_selector("#prks-workspace-menu:not([hidden])")
        steps = page.evaluate(
            """() => {
                const items = Array.prototype.slice.call(
                    document.querySelectorAll('#prks-workspace-menu [role="menuitem"]')
                );
                return items.findIndex(function (el) {
                    const label = (el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '');
                    return /split view/i.test(label);
                });
            }"""
        )
        self.assertGreaterEqual(steps, 0)
        for _ in range(steps):
            page.keyboard.press("ArrowDown")
        page.wait_for_function(
            """() => {
                const ae = document.activeElement;
                if (!ae) return false;
                const label = (ae.getAttribute('aria-label') || '') + ' ' + (ae.textContent || '');
                return ae.getAttribute('role') === 'menuitem' && /split view/i.test(label);
            }"""
        )
        page.keyboard.press("Enter")
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        self.assertEqual(page.locator(".prks-tile").count(), 2)
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().mode"), "tiled")

    def test_tab_trailing_actions_keyboard_only(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false })""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
        page.locator(".prks-workspace-tab.is-main .prks-workspace-tab__activate").focus()
        page.keyboard.press("Enter")
        page.keyboard.press("ArrowRight")
        page.wait_for_function(
            """() => {
                const ae = document.activeElement;
                return !!(ae && ae.classList && ae.classList.contains('prks-workspace-tab__activate')
                    && ae.closest('.prks-workspace-tab.is-parked'));
            }"""
        )
        page.keyboard.press("Tab")
        page.wait_for_function(
            """() => {
                const ae = document.activeElement;
                return !!(ae && ae.classList && ae.classList.contains('prks-workspace-tab__split'));
            }"""
        )
        page.keyboard.press("Enter")
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        self.assertEqual(page.locator(".prks-tile").count(), 2)
        page.locator(".prks-workspace-tab.is-tiled .prks-workspace-tab__activate").focus()
        page.keyboard.press("Tab")
        page.wait_for_function(
            """() => {
                const ae = document.activeElement;
                return !!(ae && ae.classList && ae.classList.contains('prks-workspace-tab__close')
                    && ae.closest('.prks-workspace-tab.is-tiled'));
            }"""
        )
        page.keyboard.press("Enter")
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().tabs.length"), 1)

    def test_narrow_rejected_leave_does_not_reprompt_on_paint(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        dialogs = []

        def on_dialog(dialog):
            dialogs.append(dialog.message)
            dialog.dismiss()

        page.on("dialog", on_dialog)
        page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const ctx = window.prksGetTabContext(snap.secondaryTree.tabId);
                window.prksHasPendingWorkAnnotationSync = function (c) {
                    return !!(c && ctx && c.tabId === ctx.tabId);
                };
                window.__prksNarrowCalls = 0;
                const orig = window.prksWorkspaceSetNarrowFallback;
                window.prksWorkspaceSetNarrowFallback = function (n) {
                    window.__prksNarrowCalls += 1;
                    return orig(n);
                };
            }"""
        )
        before = _workspace_ids(page)
        page.set_viewport_size({"width": 500, "height": 900})
        page.wait_for_function("() => window.__prksNarrowCalls >= 1")
        self.assertEqual(len(dialogs), 1)
        after = _workspace_ids(page)
        self.assertEqual(after["mode"], "tiled")
        self.assertEqual(after["secondaryTabId"], before["secondaryTabId"])
        self.assertEqual(after["mountedCount"], 2)
        self.assertTrue(page.evaluate("() => window.prksWorkspaceVisualTiled()"))
        calls_after_reject = page.evaluate("() => window.__prksNarrowCalls")
        page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                for (let i = 0; i < 5; i++) {
                    window.prksWorkspaceSyncTiles(snap, { visualMode: 'tiled' });
                    window.prksWorkspaceApplyFocus(snap, { visualMode: 'tiled' });
                    window.prksWorkspaceFocusTab(snap.focusedTabId);
                    const tab = snap.tabs.find(function (t) { return t.id === snap.mainTabId; });
                    if (tab && window.prksWorkspaceSetResolvedTitleForTab) {
                        window.prksWorkspaceSetResolvedTitleForTab(snap.mainTabId, tab.route, tab.title);
                    }
                }
            }"""
        )
        self.assertEqual(len(dialogs), 1)
        self.assertEqual(page.evaluate("() => window.__prksNarrowCalls"), calls_after_reject)
        self.assertEqual(_workspace_ids(page)["mountedCount"], 2)
        self.assertTrue(page.evaluate("() => window.prksWorkspaceVisualTiled()"))
        page.set_viewport_size({"width": 1600, "height": 900})
        page.wait_for_function(
            """(n) => {
                const c = document.querySelector('.prks-workspace-canvas');
                return !!(c && c.clientWidth >= 720 && window.__prksNarrowCalls > n);
            }""",
            arg=calls_after_reject,
        )
        calls_wide = page.evaluate("() => window.__prksNarrowCalls")
        page.set_viewport_size({"width": 500, "height": 900})
        page.wait_for_function(
            """(n) => {
                const c = document.querySelector('.prks-workspace-canvas');
                return !!(c && c.clientWidth > 0 && c.clientWidth < 720 && window.__prksNarrowCalls > n);
            }""",
            arg=calls_wide,
        )
        self.assertGreaterEqual(len(dialogs), 2)
        still = _workspace_ids(page)
        self.assertEqual(still["secondaryTabId"], before["secondaryTabId"])
        self.assertEqual(still["mountedCount"], 2)

    def test_close_secondary_restores_focus_to_main(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        page.locator(".prks-tile--secondary").click(position={"x": 24, "y": 80})
        page.wait_for_function(
            "() => window.prksWorkspaceSnapshot().focusedTabId === window.prksWorkspaceSnapshot().secondaryTree.tabId"
        )
        page.evaluate(
            """() => window.prksWorkspaceCloseTab(window.prksWorkspaceSnapshot().secondaryTree.tabId)"""
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        page.wait_for_function(
            """() => {
                const ae = document.activeElement;
                if (!ae) return false;
                return !!(
                    (ae.closest && ae.closest('.prks-tile--main')) ||
                    (ae.closest && ae.closest('.prks-workspace-tab.is-main'))
                );
            }"""
        )

    def test_close_main_promotes_secondary_without_home_flash(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        hashes = page.evaluate(
            """() => {
                window.__prksHashLog = [];
                const orig = history.replaceState.bind(history);
                history.replaceState = function () {
                    orig.apply(this, arguments);
                    window.__prksHashLog.push(location.hash);
                };
                const snap = window.prksWorkspaceSnapshot();
                return window.prksWorkspaceCloseTab(snap.mainTabId).then(function () {
                    return window.__prksHashLog.slice();
                });
            }"""
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        self.assertTrue(all("/folders" not in h for h in hashes))
        self.assertIn(work_b, page.evaluate("() => location.hash"))

    def test_close_main_recursive_preserves_secondary_leaves(self):
        """Closing Main on a recursive tree (Main A, Secondary B / (C | D)) must not hide or
        remount unrelated surviving Secondary leaves: only A is destroyed, the deterministic
        first Secondary leaf B is promoted into Main's exact position, and the C|D split
        survives untouched -- same tree position, still mounted, no route/PDF reload."""
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)

        page.evaluate(
            """(ids) => {
                window.__prksMainCloseRt = {
                    bCtx: window.prksGetTabContext(ids.b),
                    cCtx: window.prksGetTabContext(ids.c),
                    dCtx: window.prksGetTabContext(ids.d),
                    dPdf: window.prksGetTabContext(ids.d).getResource('pdf'),
                    dNotes: window.prksGetTabContext(ids.d).getResource('workNotes'),
                };
            }""",
            arg={"b": tree["b_id"], "c": tree["c_id"], "d": tree["d_id"]},
        )

        _wait_pdf_annotation_gates_idle(page)
        seen_gets = []
        page.on("request", lambda req: seen_gets.append(req.url) if req.method == "GET" else None)

        closed = page.evaluate("(id) => window.prksWorkspaceCloseTab(id)", arg=tree["main_id"])
        self.assertTrue(closed)
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 3")

        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(snap["mainTabId"], tree["b_id"])
        self.assertEqual(snap["focusedTabId"], tree["b_id"])
        self.assertEqual(snap["mode"], "tiled")
        self.assertIn(server.ids["person"], page.evaluate("() => location.hash"))

        shape_ok = page.evaluate(
            """(ids) => {
                const tree = window.prksWorkspaceSnapshot().secondaryTree;
                return !!(
                    tree && tree.type === 'split' &&
                    tree.first && tree.first.tabId === ids.c &&
                    tree.second && tree.second.tabId === ids.d
                );
            }""",
            arg={"c": tree["c_id"], "d": tree["d_id"]},
        )
        self.assertTrue(shape_ok, "expected surviving C|D split; B was promoted out of the tree")
        self.assertEqual(page.locator(".prks-tile").count(), 3)

        identity = page.evaluate(
            """(ids) => {
                const rt = window.__prksMainCloseRt;
                const b = window.prksGetTabContext(ids.b);
                const c = window.prksGetTabContext(ids.c);
                const d = window.prksGetTabContext(ids.d);
                return {
                    bSame: b === rt.bCtx,
                    cSame: c === rt.cCtx,
                    dSame: d === rt.dCtx,
                    dPdfSame: d.getResource('pdf') === rt.dPdf,
                    dNotesSame: d.getResource('workNotes') === rt.dNotes,
                };
            }""",
            arg={"b": tree["b_id"], "c": tree["c_id"], "d": tree["d_id"]},
        )
        self.assertTrue(identity["bSame"], "B's TabContext must survive being promoted to Main")
        self.assertTrue(identity["cSame"], "C is unrelated to the close and must not remount")
        self.assertTrue(identity["dSame"], "D is unrelated to the close and must not remount")
        self.assertTrue(identity["dPdfSame"])
        self.assertTrue(identity["dNotesSame"])

        for path in (
            "/api/persons/" + server.ids["person"],
            "/api/positions/" + server.ids["position"],
            "/api/works/" + server.ids["work_b"],
        ):
            self.assertFalse(
                any(_url_is_entity_detail_get(u, path) for u in seen_gets),
                "surviving unrelated Secondary leaf reloaded during Main close: " + path,
            )

    def test_close_tabs_to_the_right_preserves_unrelated_secondary(self):
        """closeTabsToTheRight must apply the same principle as single-tab Main close: only the
        leaves actually requested to close are removed from the tree. Build a tab order where
        Main is among "tabs to the right" of the anchor while two unrelated Secondary leaves
        positioned before the anchor survive untouched."""
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        work_a = server.ids["work_a"]
        work_b = server.ids["work_b"]
        person_id = server.ids["person"]
        position_id = server.ids["position"]
        argument_id = server.ids["argument"]

        # A idx0 (Main), B idx1 (Secondary leaf).
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.evaluate(
            """(id) => window.prksNavigate('#/people/' + id, { target: 'tile' })""",
            arg=person_id,
        )
        page.wait_for_function(
            "() => window.prksWorkspaceSnapshot().secondaryTree && window.prksWorkspaceSnapshot().secondaryTree.type === 'leaf'"
        )
        a_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")

        # K idx2 (parked anchor).
        page.evaluate(
            """(id) => window.prksNavigate('#/positions/' + id, { target: 'new-tab', activate: false })""",
            arg=position_id,
        )
        k_id = page.evaluate("() => window.prksWorkspaceSnapshot().tabs[2].id")

        # D idx3 (Secondary leaf, splits B).
        d_tab = page.evaluate(
            """(a) => window.prksWorkspaceSplitLeaf(a.target, 'top-bottom', { hash: '#/works/' + a.work })""",
            arg={"target": b_id, "work": work_b},
        )
        d_id = d_tab["id"]
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 3")

        # Make D Main: D keeps its array index (3); A (old Main) takes D's former leaf slot, so
        # the surviving tree becomes split(B, A) -- both B and A now sit BEFORE the anchor K.
        page.evaluate("(id) => window.prksWorkspaceMakeMain(id)", arg=d_id)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mainTabId !== undefined")
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId"), d_id)

        # E idx4 (parked, also closes alongside Main).
        page.evaluate(
            """(id) => window.prksNavigate('#/arguments/' + id, { target: 'new-tab', activate: false })""",
            arg=argument_id,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 5")

        page.evaluate(
            """(ids) => {
                window.__prksBatchCloseRt = {
                    bCtx: window.prksGetTabContext(ids.b),
                    aCtx: window.prksGetTabContext(ids.a),
                };
            }""",
            arg={"b": b_id, "a": a_id},
        )

        _wait_pdf_annotation_gates_idle(page)
        seen_gets = []
        page.on("request", lambda req: seen_gets.append(req.url) if req.method == "GET" else None)

        closed = page.evaluate("(id) => window.prksWorkspaceCloseTabsToTheRight(id)", arg=k_id)
        self.assertTrue(closed)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 3")

        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(snap["mainTabId"], k_id, "K must be promoted to Main in D's place")
        self.assertEqual(snap["secondaryTree"]["first"]["tabId"], b_id)
        self.assertEqual(snap["secondaryTree"]["second"]["tabId"], a_id)
        self.assertEqual(page.locator(".prks-tile").count(), 3)

        identity = page.evaluate(
            """(ids) => {
                const rt = window.__prksBatchCloseRt;
                return {
                    bSame: window.prksGetTabContext(ids.b) === rt.bCtx,
                    aSame: window.prksGetTabContext(ids.a) === rt.aCtx,
                };
            }""",
            arg={"b": b_id, "a": a_id},
        )
        self.assertTrue(identity["bSame"], "B is unrelated to the close and must not remount")
        self.assertTrue(identity["aSame"], "A (now a leaf) is unrelated to the close and must not remount")

        for path in ("/api/persons/" + person_id, "/api/works/" + work_a):
            self.assertFalse(
                any(_url_is_entity_detail_get(u, path) for u in seen_gets),
                "unrelated surviving Secondary leaf reloaded during batch close: " + path,
            )

    def test_tile_tab_default_split_does_not_remount_main(self):
        """prksWorkspaceTileTab() on a parked tab, with exactly one existing Secondary leaf,
        splits that leaf instead of replacing it -- and never touches Main's DOM/runtime."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.work-detail').length === 2")
        page.evaluate(
            """(id) => window.prksNavigate('#/people/' + id, { target: 'new-tab', activate: false })""",
            arg=person_id,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length >= 3")
        roots = page.evaluate(
            """() => {
                const main = document.querySelector('.prks-tile--main .prks-tab-root');
                window.__prksMainRoot = main;
                return {
                    mainRoot: !!main,
                    mainWork: !!document.querySelector('.prks-tile--main .work-detail'),
                };
            }"""
        )
        self.assertTrue(roots["mainRoot"])
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        parked = page.evaluate(
            """() => window.prksWorkspaceSnapshot().tabs.find(function (t) {
                return t.id !== window.prksWorkspaceSnapshot().mainTabId
                    && t.id !== window.prksWorkspaceSnapshot().secondaryTree.tabId;
            }).id"""
        )
        page.evaluate("(id) => window.prksWorkspaceTileTab(id)", arg=parked)
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.secondaryTree && snap.secondaryTree.type === 'split';
            }"""
        )
        tree = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree")
        self.assertEqual(tree["first"]["tabId"], b_id)
        self.assertEqual(tree["second"]["tabId"], parked)
        same = page.evaluate(
            """() => {
                const main = document.querySelector('.prks-tile--main .prks-tab-root');
                return {
                    sameRoot: main === window.__prksMainRoot,
                    work: !!document.querySelector('.prks-tile--main .work-detail'),
                    tiles: document.querySelectorAll('.prks-tile').length,
                };
            }"""
        )
        self.assertTrue(same["sameRoot"])
        self.assertTrue(same["work"])
        self.assertEqual(same["tiles"], 3)

    def test_work_status_isolated_per_tab(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.CodeMirror').length === 2")
        page.locator(".prks-tile--main .CodeMirror").click()
        page.keyboard.insert_text("STATUS-A")
        page.wait_for_function(
            """() => !!document.querySelector('.prks-workspace-tab.is-main .prks-workspace-tab__status--drafting')"""
        )
        isolated = page.evaluate(
            """() => {
                const main = document.querySelector('.prks-workspace-tab.is-main .prks-workspace-tab__status--drafting');
                const sec = document.querySelector('.prks-workspace-tab.is-tiled .prks-workspace-tab__status--drafting');
                const snap = window.prksWorkspaceSnapshot();
                const a = window.prksGetTabContext(snap.mainTabId).getResource('workNotes');
                const b = window.prksGetTabContext(snap.secondaryTree.tabId).getResource('workNotes');
                return {
                    mainDot: !!main,
                    secDot: !!sec,
                    aDraft: !!(a && a.drafting),
                    bDraft: !!(b && b.drafting),
                };
            }"""
        )
        self.assertTrue(isolated["mainDot"])
        self.assertFalse(isolated["secDot"])
        self.assertTrue(isolated["aDraft"])
        self.assertFalse(isolated["bDraft"])

    def test_narrow_wide_restores_secondary(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        main_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        sec_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        page.evaluate("() => window.prksWorkspaceSetNarrowFallback(true)")
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === false")
        btn = page.locator("#prks-workspace-tile-layout")
        self.assertNotIn("Hide", btn.get_attribute("aria-label") or "")
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().focusedTabId"), main_id)
        self.assertEqual(page.locator(".prks-tile").count(), 1)
        page.evaluate("() => window.prksWorkspaceSetNarrowFallback(false)")
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        after = _workspace_ids(page)
        self.assertEqual(after["mainTabId"], main_id)
        self.assertEqual(after["secondaryTabId"], sec_id)
        self.assertEqual(after["focusedTabId"], main_id)
        self.assertEqual(page.locator(".prks-tile").count(), 2)
        self.assertEqual(page.locator(".prks-tile--main.prks-tile--focused").count(), 1)

    def test_tab_context_menu_commands(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false })""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length === 2")
        page.locator(".prks-workspace-tab.is-parked").click(button="right")
        page.wait_for_selector("#prks-workspace-menu:not([hidden])")
        labels = page.locator("#prks-workspace-menu .prks-workspace-menu__item").all_text_contents()
        self.assertTrue(any("Make main" in t for t in labels))
        self.assertTrue(any("Open in split view" in t for t in labels))
        self.assertTrue(any(t.strip() == "Close" for t in labels))
        page.locator("#prks-workspace-menu .prks-workspace-menu__item", has_text="Open in split view").click()
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        self.assertEqual(page.locator(".prks-tile").count(), 2)
        page.locator(".prks-workspace-tab.is-tiled").click(button="right")
        page.wait_for_selector("#prks-workspace-menu:not([hidden])")
        tiled_labels = page.locator("#prks-workspace-menu .prks-workspace-menu__item").all_text_contents()
        self.assertTrue(any("Hide from split" in t for t in tiled_labels))
        self.assertTrue(any("Split right" in t for t in tiled_labels))
        self.assertTrue(any("Split down" in t for t in tiled_labels))
        self.assertFalse(any("tileTab" in t or "secondaryTree" in t for t in tiled_labels))

    def test_loading_secondary_leaves_main_intact(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.work-detail').length === 2")
        page.evaluate(
            """() => {
                window.__prksMainRoot = document.querySelector('.prks-tile--main .prks-tab-root');
                window.__prksMainHeader = document.querySelector('.prks-tile--main .prks-tile-header');
            }"""
        )
        page.evaluate(
            """(id) => window.prksNavigate('#/people/' + id, { target: 'current', tabId: window.prksWorkspaceSnapshot().secondaryTree.tabId })""",
            arg=person_id,
        )
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const tab = snap.tabs.find(function (t) { return t.id === snap.secondaryTree.tabId; });
                return !!(tab && tab.route.indexOf('/people/') !== -1);
            }"""
        )
        intact = page.evaluate(
            """() => {
                return {
                    sameRoot: document.querySelector('.prks-tile--main .prks-tab-root') === window.__prksMainRoot,
                    sameHeader: document.querySelector('.prks-tile--main .prks-tile-header') === window.__prksMainHeader,
                    work: !!document.querySelector('.prks-tile--main .work-detail'),
                    tiles: document.querySelectorAll('.prks-tile').length,
                    hash: location.hash,
                };
            }"""
        )
        self.assertTrue(intact["sameRoot"])
        self.assertTrue(intact["sameHeader"])
        self.assertTrue(intact["work"])
        self.assertEqual(intact["tiles"], 2)
        self.assertIn(server.ids["work_a"], intact["hash"])

    def test_main_and_focused_secondary_are_distinct(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        page.locator(".prks-tile--secondary").click(position={"x": 24, "y": 80})
        page.wait_for_function(
            "() => window.prksWorkspaceSnapshot().focusedTabId === window.prksWorkspaceSnapshot().secondaryTree.tabId"
        )
        dist = page.evaluate(
            """() => {
                const mainTab = document.querySelector('.prks-workspace-tab.is-main');
                const secTab = document.querySelector('.prks-workspace-tab.is-tiled');
                const mainTile = document.querySelector('.prks-tile--main');
                const secTile = document.querySelector('.prks-tile--secondary');
                return {
                    mainIsMain: mainTab && mainTab.classList.contains('is-main'),
                    secIsMain: secTab && secTab.classList.contains('is-main'),
                    secFocused: secTab && secTab.classList.contains('is-focused'),
                    mainFocusedTab: mainTab && mainTab.classList.contains('is-focused'),
                    mainTileFocused: mainTile && mainTile.classList.contains('prks-tile--focused'),
                    secTileFocused: secTile && secTile.classList.contains('prks-tile--focused'),
                    mainHasMainClass: !!(mainTile && mainTile.classList.contains('prks-tile--main')),
                    secHasMainClass: !!(secTile && secTile.classList.contains('prks-tile--main')),
                    mainHasRoleBadge: !!(mainTile && mainTile.querySelector('.prks-tile-header__role')),
                    secHasMakeMain: !!(secTile && secTile.querySelector('.prks-tile-header__make-main')),
                    secHasSplitBtn: !!(secTile && secTile.querySelector('.prks-tile-header__split')),
                    secHasPaneMenu: !!(secTile && secTile.querySelector('.prks-tile-header__menu')),
                    secHasClose: !!(secTile && secTile.querySelector('.prks-tile-header__close')),
                    mainHasGrip: !!(mainTile && mainTile.querySelector('.prks-tile-header__grip')),
                    mainHasClose: !!(mainTile && mainTile.querySelector('.prks-tile-header__close')),
                    mainLabel: (mainTile && mainTile.getAttribute('aria-label')) || '',
                };
            }"""
        )
        self.assertTrue(dist["mainIsMain"])
        self.assertFalse(dist["secIsMain"])
        self.assertTrue(dist["secFocused"])
        self.assertTrue(dist["secTileFocused"])
        self.assertFalse(dist["mainTileFocused"])
        self.assertTrue(dist["mainHasMainClass"])
        self.assertFalse(dist["secHasMainClass"])
        self.assertFalse(dist["mainHasRoleBadge"])
        self.assertFalse(dist["secHasMakeMain"])
        self.assertFalse(dist["secHasSplitBtn"])
        self.assertTrue(dist["secHasPaneMenu"])
        self.assertTrue(dist["secHasClose"])
        self.assertFalse(dist["mainHasGrip"])
        self.assertFalse(dist["mainHasClose"])
        self.assertTrue(dist["mainLabel"].startswith("Main pane:"))

    def test_pane_actions_menu_unified_with_tab_strip(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        btn = page.locator(".prks-tile--secondary .prks-tile-header__menu")
        box = btn.bounding_box()
        btn.click()
        page.wait_for_selector("#prks-workspace-menu:not([hidden])")
        menu_box = page.locator("#prks-workspace-menu").bounding_box()
        self.assertIsNotNone(box)
        self.assertIsNotNone(menu_box)
        self.assertLess(abs(menu_box["x"] - box["x"]), 320)
        self.assertLess(abs(menu_box["y"] - (box["y"] + box["height"])), 96)
        labels = page.locator("#prks-workspace-menu .prks-workspace-menu__item").all_text_contents()
        self.assertTrue(any("Make main" in t for t in labels))
        self.assertTrue(any("Split right" in t for t in labels))
        self.assertTrue(any("Split down" in t for t in labels))
        self.assertTrue(any("Hide from split" in t for t in labels))
        self.assertTrue(any(t.strip() == "Close" for t in labels))
        page.keyboard.press("Escape")
        page.wait_for_function(
            """() => {
                const menu = document.getElementById('prks-workspace-menu');
                const actions = document.querySelector('.prks-tile--secondary .prks-tile-header__menu');
                return !!(menu && menu.hidden && document.activeElement === actions);
            }"""
        )
        page.locator(".prks-workspace-tab.is-tiled").click(button="right")
        page.wait_for_selector("#prks-workspace-menu:not([hidden])")
        strip_labels = page.locator("#prks-workspace-menu .prks-workspace-menu__item").all_text_contents()
        self.assertTrue(any("Make main" in t for t in strip_labels))
        self.assertTrue(any("Split right" in t for t in strip_labels))
        page.keyboard.press("Escape")

    def _split_via_pane_menu(self, page, target_id, label, entity_display_name):
        """Drives the real workflow: pane menu -> 'Split right'/'Split down' -> command
        palette -> pick an entity. Returns the new leaf's tab id. Exercises the exact
        pane-menu -> command-palette -> selection path a user takes, never calling
        prksWorkspaceSplitLeaf directly, so it catches the closePalette()-clears-
        splitPlacement lifecycle bug (fixed in command-palette.js's executeRow/
        executeTileSelection)."""
        before_ids = set(page.evaluate("() => window.prksWorkspaceSnapshot().tabs.map(t => t.id)"))
        _open_pane_actions(page, target_id)
        _click_workspace_menu(page, label)
        page.wait_for_selector("#prks-command-palette:not([hidden])")
        self.assertIn("Open in split view", page.locator("#prks-command-palette-title").text_content())
        page.locator("#prks-command-palette-input").fill(entity_display_name)
        row_label = page.locator(
            ".prks-command-palette__option-label",
            has_text=re.compile("^" + re.escape(entity_display_name) + "$"),
        )
        row_label.wait_for()
        page.locator(".prks-command-palette__option").filter(has=row_label).click()
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.secondaryTree && snap.secondaryTree.type === 'split';
            }"""
        )
        after_ids = set(page.evaluate("() => window.prksWorkspaceSnapshot().tabs.map(t => t.id)"))
        new_ids = after_ids - before_ids
        self.assertEqual(len(new_ids), 1)
        return new_ids.pop()

    def test_pane_menu_split_down_creates_vertical_split_with_correct_geometry(self):
        """Real-UI regression for the Split Down lifecycle bug: the pane menu's explicit
        split request must survive command-palette selection and actually land as a
        top-bottom split beneath the pane that initiated it -- not the ordinary left-right
        Tile placement the bug silently fell back to."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        main_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        _wait_pdf_tab(page, b_id)

        new_id = self._split_via_pane_menu(page, b_id, "Split down", PERSON_DISPLAY)

        tree = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree")
        self.assertEqual(tree["axis"], "top-bottom")
        self.assertEqual(tree["first"]["tabId"], b_id)
        self.assertEqual(tree["second"]["tabId"], new_id)
        # Split Down targets the leaf whose menu initiated it -- Main is untouched.
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId"), main_id)
        self.assertEqual(page.locator(".prks-tile").count(), 3)

        target_box = _tile_box(page, b_id)
        new_box = _tile_box(page, new_id)
        self.assertIsNotNone(target_box)
        self.assertIsNotNone(new_box)
        self.assertGreater(new_box["y"], target_box["y"])
        self.assertLess(abs(new_box["x"] - target_box["x"]), 4)
        self.assertLess(abs(new_box["width"] - target_box["width"]), 4)
        overlap = min(target_box["x"] + target_box["width"], new_box["x"] + new_box["width"]) - max(
            target_box["x"], new_box["x"]
        )
        self.assertGreater(overlap, min(target_box["width"], new_box["width"]) * 0.8)

    def test_pane_menu_split_right_creates_horizontal_split_with_correct_geometry(self):
        """Paired regression with Split Down: Split Right from the same pane menu must
        produce a left-right split beside the initiating pane, so Split Right and Split
        Down are provably different outcomes through the real UI."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        main_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        _wait_pdf_tab(page, b_id)

        new_id = self._split_via_pane_menu(page, b_id, "Split right", PERSON_DISPLAY)

        tree = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree")
        self.assertEqual(tree["axis"], "left-right")
        self.assertEqual(tree["first"]["tabId"], b_id)
        self.assertEqual(tree["second"]["tabId"], new_id)
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId"), main_id)
        self.assertEqual(page.locator(".prks-tile").count(), 3)

        target_box = _tile_box(page, b_id)
        new_box = _tile_box(page, new_id)
        self.assertIsNotNone(target_box)
        self.assertIsNotNone(new_box)
        self.assertGreater(new_box["x"], target_box["x"])
        self.assertLess(abs(new_box["y"] - target_box["y"]), 4)
        self.assertLess(abs(new_box["height"] - target_box["height"]), 4)
        overlap = min(target_box["y"] + target_box["height"], new_box["y"] + new_box["height"]) - max(
            target_box["y"], new_box["y"]
        )
        self.assertGreater(overlap, min(target_box["height"], new_box["height"]) * 0.8)

    def test_pane_menu_reopens_after_split_reparents_the_initiating_tile(self):
        """Real-UI regression: after a Secondary leaf's pane menu drives a Split (pane menu
        -> command palette -> pick an entity), that same leaf's tile gets nested into a
        freshly created split container -- reparented in the DOM even though its TabContext
        never remounts. Chromium leaves stale hit-test state on a reparented element: the
        pane-menu button's next real click stops producing a `click` event at all, so
        '#prks-workspace-menu' never reopens (Playwright reports the click as delivered
        without error). Exercises the exact real-UI path a user takes -- a genuine
        page.locator(...).click() on the button, never window.prksWorkspaceOpenTabMenu(...)
        directly -- so it actually catches the browser-level regression, not just an app-level
        state bug."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        _wait_pdf_tab(page, b_id)

        self._split_via_pane_menu(page, b_id, "Split right", PERSON_DISPLAY)
        tree = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree")
        self.assertEqual(tree["type"], "split")
        self.assertEqual(tree["first"]["tabId"], b_id)

        # The real regression: a genuine click on the SAME tile's pane-menu button, now that
        # it has been reparented into the new split container.
        _open_pane_actions(page, b_id)
        self.assertTrue(page.locator("#prks-workspace-menu").is_visible())
        labels = page.locator("#prks-workspace-menu .prks-workspace-menu__item").all_text_contents()
        self.assertTrue(any("Split right" in t for t in labels))
        page.keyboard.press("Escape")
        page.wait_for_selector("#prks-workspace-menu[hidden]", state="attached")

        # The close button is the other header control on the same reparented tile -- also
        # dead under the original bug, per the report's own isolation steps.
        close_btn = page.locator('.prks-tile[data-prks-tab-id="%s"] .prks-tile-header__close' % b_id)
        close_btn.click(timeout=5000)
        page.wait_for_function(
            "(bId) => !window.prksWorkspaceSnapshot().tabs.some((t) => t.id === bId)",
            arg=b_id,
        )

    def test_pane_drag_release_over_header_button_does_not_trigger_it(self):
        """Regression for workspace-tiling.js's reparented-click fallback (armClickFallback):
        it must require a complete click-like gesture on the SAME header button from
        pointerdown, so it can never fire for a genuine pane drag (started on
        `.prks-tile-header__grip`, never on the button) whose pointerup happens to land over
        Pane actions or Close. A pane drag releasing over its own header (self-drop) is an
        invalid spatial target under the workspace DnD contract, so the drag itself must
        just cancel -- not close the pane, and not open the pane menu."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        _wait_pdf_tab(page, b_id)

        # Reparent b_id's tile into a freshly created nested split container, exactly like the
        # Chromium regression above -- the fallback this test protects only matters once a tile
        # has actually been reparented.
        self._split_via_pane_menu(page, b_id, "Split right", PERSON_DISPLAY)
        tree = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree")
        self.assertEqual(tree["first"]["tabId"], b_id)

        close_box = page.locator('.prks-tile[data-prks-tab-id="%s"] .prks-tile-header__close' % b_id).bounding_box()
        menu_box = page.locator('.prks-tile[data-prks-tab-id="%s"] .prks-tile-header__menu' % b_id).bounding_box()
        self.assertIsNotNone(close_box)
        self.assertIsNotNone(menu_box)

        for label, target_box in (("close", close_box), ("menu", menu_box)):
            grip_box = _grip_box(page, b_id)
            self.assertIsNotNone(grip_box, msg=label)
            _pointer_drag(page, _center(grip_box), _center(target_box))
            page.wait_for_function("() => !document.body.classList.contains('prks-workspace-dragging')")
            _assert_no_drag_residue(self, page, msg="after drag release over " + label)
            self.assertTrue(
                page.evaluate(
                    "(id) => window.prksWorkspaceSnapshot().tabs.some((t) => t.id === id)", arg=b_id
                ),
                msg="pane closed merely by a drag release over " + label,
            )
            self.assertFalse(
                page.locator("#prks-workspace-menu").is_visible(),
                msg="pane menu opened merely by a drag release over " + label,
            )

        # An ordinary genuine click on the same reparented buttons must still work.
        _open_pane_actions(page, b_id)
        self.assertTrue(page.locator("#prks-workspace-menu").is_visible())
        page.keyboard.press("Escape")
        page.wait_for_selector("#prks-workspace-menu[hidden]", state="attached")

        close_btn = page.locator('.prks-tile[data-prks-tab-id="%s"] .prks-tile-header__close' % b_id)
        close_btn.click(timeout=5000)
        page.wait_for_function(
            "(bId) => !window.prksWorkspaceSnapshot().tabs.some((t) => t.id === bId)",
            arg=b_id,
        )

    def _reparented_secondary_leaf(self, page, server):
        """Shared setup for the click-fallback lifecycle regressions below: Work A Main, Work
        B tiled Secondary, then Split Right on B so its tile is reparented into a freshly
        created split container. Returns b_id."""
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        _wait_pdf_tab(page, b_id)
        self._split_via_pane_menu(page, b_id, "Split right", PERSON_DISPLAY)
        tree = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree")
        self.assertEqual(tree["first"]["tabId"], b_id)
        return b_id

    def test_close_pointerup_outside_button_does_not_close_pane(self):
        """Regression: the click-fallback candidate armed on Close's pointerdown must be
        dropped if the matching pointerup releases off the button itself, even when that
        release point is still within the small click-distance threshold of where the
        gesture started -- a distance-only check would have wrongly accepted this as a
        click. A later, genuine click on the same button must still close the pane exactly
        once (not zero times, not twice)."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        b_id = self._reparented_secondary_leaf(page, server)

        close_box = page.locator('.prks-tile[data-prks-tab-id="%s"] .prks-tile-header__close' % b_id).bounding_box()
        self.assertIsNotNone(close_box)
        start_x = close_box["x"] + 2
        start_y = close_box["y"] + close_box["height"] / 2
        page.mouse.move(start_x, start_y)
        page.mouse.down()
        # ~4px move -- comfortably inside the click-distance threshold -- but far enough to
        # land just outside the button's own rect at release.
        page.mouse.move(start_x - 4, start_y, steps=1)
        page.mouse.up()
        self.assertTrue(
            page.evaluate("(id) => window.prksWorkspaceSnapshot().tabs.some((t) => t.id === id)", arg=b_id),
            msg="pane closed by a pointerup that released outside the Close button",
        )

        page.evaluate(
            """(id) => {
                const btn = document.querySelector(
                    '.prks-tile[data-prks-tab-id="' + id + '"] .prks-tile-header__close'
                );
                window.__prksCloseClicks = 0;
                btn.addEventListener('click', () => { window.__prksCloseClicks += 1; });
            }""",
            arg=b_id,
        )
        page.locator('.prks-tile[data-prks-tab-id="%s"] .prks-tile-header__close' % b_id).click(timeout=5000)
        page.wait_for_function(
            "(bId) => !window.prksWorkspaceSnapshot().tabs.some((t) => t.id === bId)",
            arg=b_id,
        )
        self.assertEqual(page.evaluate("() => window.__prksCloseClicks"), 1)

    def test_pane_menu_pointerup_outside_button_does_not_open_menu(self):
        """Same lifecycle contract as the Close regression above, for Pane actions: a
        pointerup that releases just outside the button (but still within the click-distance
        threshold of pointerdown) must not open the menu. A later, genuine click on the same
        button must still open it exactly once."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        b_id = self._reparented_secondary_leaf(page, server)

        menu_box = page.locator('.prks-tile[data-prks-tab-id="%s"] .prks-tile-header__menu' % b_id).bounding_box()
        self.assertIsNotNone(menu_box)
        start_x = menu_box["x"] + 2
        start_y = menu_box["y"] + menu_box["height"] / 2
        page.mouse.move(start_x, start_y)
        page.mouse.down()
        page.mouse.move(start_x - 4, start_y, steps=1)
        page.mouse.up()
        self.assertFalse(
            page.locator("#prks-workspace-menu").is_visible(),
            msg="pane menu opened by a pointerup that released outside the button",
        )

        page.evaluate(
            """(id) => {
                const btn = document.querySelector(
                    '.prks-tile[data-prks-tab-id="' + id + '"] .prks-tile-header__menu'
                );
                window.__prksMenuClicks = 0;
                btn.addEventListener('click', () => { window.__prksMenuClicks += 1; });
            }""",
            arg=b_id,
        )
        _open_pane_actions(page, b_id)
        self.assertTrue(page.locator("#prks-workspace-menu").is_visible())
        self.assertEqual(page.evaluate("() => window.__prksMenuClicks"), 1)
        page.keyboard.press("Escape")
        page.wait_for_selector("#prks-workspace-menu[hidden]", state="attached")

    def test_stale_click_candidate_does_not_survive_into_later_drag(self):
        """Regression: an incomplete Pane-actions press (pointerdown with pointerup outside
        the button and every tile) must not leave a stale click-fallback candidate that a
        later unrelated HTML5 workspace drag (grip released over Close) could accidentally
        consume as a Close click."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        b_id = self._reparented_secondary_leaf(page, server)

        menu_box = page.locator('.prks-tile[data-prks-tab-id="%s"] .prks-tile-header__menu' % b_id).bounding_box()
        self.assertIsNotNone(menu_box)
        mx, my = _center(menu_box)
        page.mouse.move(mx, my)
        page.mouse.down()
        # Release far outside every tile -- over the nav sidebar -- so a tile-scoped listener
        # (the design this replaces) would never have seen this pointerup at all.
        page.mouse.move(20, 20, steps=5)
        page.mouse.up()
        self.assertFalse(page.locator("#prks-workspace-menu").is_visible())

        # A later, unrelated HTML5 grip drag released over Close. Under the bug this protects
        # against, the stale Pane-actions candidate above could be consumed here instead,
        # synthesizing a Close click regardless of what the drag actually released over.
        grip_box = _grip_box(page, b_id)
        close_box = page.locator('.prks-tile[data-prks-tab-id="%s"] .prks-tile-header__close' % b_id).bounding_box()
        self.assertIsNotNone(grip_box)
        self.assertIsNotNone(close_box)
        _pointer_drag(page, _center(grip_box), _center(close_box))
        page.wait_for_function("() => !document.body.classList.contains('prks-workspace-dragging')")
        _assert_no_drag_residue(self, page)
        self.assertTrue(
            page.evaluate("(id) => window.prksWorkspaceSnapshot().tabs.some((t) => t.id === id)", arg=b_id),
            msg="pane closed by a stale click-fallback candidate consumed by a later drag",
        )

    def test_main_and_focus_survive_make_main_from_pane_menu(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _work_a, work_b, _ids = _open_work_work_split(page, server)
        page.locator(".prks-tile--main").click(position={"x": 24, "y": 80})
        page.wait_for_function(
            "() => window.prksWorkspaceSnapshot().focusedTabId === window.prksWorkspaceSnapshot().mainTabId"
        )
        main_focus = page.evaluate(
            """() => {
                const main = document.querySelector('.prks-tile--main');
                const sec = document.querySelector('.prks-tile--secondary');
                return {
                    mainMain: main.classList.contains('prks-tile--main'),
                    mainFocused: main.classList.contains('prks-tile--focused'),
                    secFocused: sec.classList.contains('prks-tile--focused'),
                    hash: location.hash,
                };
            }"""
        )
        self.assertTrue(main_focus["mainMain"])
        self.assertTrue(main_focus["mainFocused"])
        self.assertFalse(main_focus["secFocused"])
        page.locator(".prks-tile--secondary").click(position={"x": 24, "y": 80})
        page.wait_for_function(
            "() => window.prksWorkspaceSnapshot().focusedTabId === window.prksWorkspaceSnapshot().secondaryTree.tabId"
        )
        hash_before = page.evaluate("() => location.hash")
        page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                window.__prksMainCtx = window.prksGetTabContext(snap.mainTabId);
                window.__prksSecCtx = window.prksGetTabContext(snap.secondaryTree.tabId);
            }"""
        )
        _open_pane_actions(page)
        _click_workspace_menu(page, "Make main")
        page.wait_for_function(
            """(b) => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.mainTabId && location.hash.indexOf(b) !== -1 && snap.secondaryTree
                    && snap.mainTabId !== snap.secondaryTree.tabId;
            }""",
            arg=work_b,
        )
        after = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const main = document.querySelector('.prks-tile--main');
                const sec = document.querySelector('.prks-tile--secondary');
                return {
                    mainHasMain: main.classList.contains('prks-tile--main'),
                    secHasMain: sec.classList.contains('prks-tile--main'),
                    sameMainCtx: window.prksGetTabContext(snap.mainTabId) === window.__prksSecCtx,
                    sameSecCtx: window.prksGetTabContext(snap.secondaryTree.tabId) === window.__prksMainCtx,
                    mounted: window.prksTabContextDebugSnapshot().mountedCount,
                    hash: location.hash,
                };
            }"""
        )
        self.assertNotEqual(after["hash"], hash_before)
        self.assertIn(work_b, after["hash"])
        self.assertTrue(after["mainHasMain"])
        self.assertFalse(after["secHasMain"])
        self.assertTrue(after["sameMainCtx"])
        self.assertTrue(after["sameSecCtx"])
        self.assertEqual(after["mounted"], 2)


class MainSecondaryDividerTests(_BrowserE2E):
    def test_divider_hidden_in_stacked_and_present_in_split_with_aria(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_from_home(page, WORK_A_TITLE)
        self.assertEqual(page.locator(".prks-splitter").count(), 0)

        _open_work_work_split(page, server)
        sep = page.locator(".prks-splitter")
        self.assertEqual(sep.count(), 1)
        self.assertEqual(sep.get_attribute("role"), "separator")
        self.assertEqual(sep.get_attribute("aria-orientation"), "vertical")
        self.assertEqual(sep.get_attribute("tabindex"), "0")
        now = int(sep.get_attribute("aria-valuenow"))
        self.assertTrue(50 <= now <= 66, "default ~58%% got %s" % now)
        text = sep.get_attribute("aria-valuetext") or ""
        self.assertIn("Main", text)
        self.assertIn("secondary", text)

        page.evaluate("() => window.prksWorkspaceSetMode('stacked')")
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        self.assertEqual(page.locator(".prks-splitter").count(), 0)

    def test_divider_pointer_drag_resizes_live_and_preserves_runtime(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_work_split(page, server)
        _capture_divider_runtime_ids(page)

        ratio_before = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")
        main_before = page.locator(".prks-tile--main").bounding_box()
        sec_before = page.locator(".prks-tile--secondary").bounding_box()

        _drag_divider(page, 150)
        page.wait_for_function(
            "r => window.prksWorkspaceSnapshot().mainSplitRatio > r + 0.02",
            arg=ratio_before,
        )
        ratio_after = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")
        main_after = page.locator(".prks-tile--main").bounding_box()
        sec_after = page.locator(".prks-tile--secondary").bounding_box()
        self.assertGreater(ratio_after, ratio_before)
        self.assertGreater(main_after["width"], main_before["width"])
        self.assertLess(sec_after["width"], sec_before["width"])
        self.assertGreater(main_after["width"], 0)
        self.assertGreater(sec_after["width"], 0)
        self.assertEqual(page.locator(".prks-tile").count(), 2)

        _drag_divider(page, -220)
        page.wait_for_function(
            "r => window.prksWorkspaceSnapshot().mainSplitRatio < r - 0.02",
            arg=ratio_after,
        )
        ratio_final = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")
        main_final = page.locator(".prks-tile--main").bounding_box()
        self.assertLess(main_final["width"], main_after["width"])

        same = _divider_runtime_ids_unchanged(page)
        self.assertTrue(same["aPdf"])
        self.assertTrue(same["bPdf"])
        self.assertTrue(same["aNotes"])
        self.assertTrue(same["bNotes"])
        self.assertEqual(same["mounted"], 2)
        self.assertNotEqual(ratio_final, ratio_before)

    def test_divider_keyboard_resize_home_end_and_aria(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_work_split(page, server)
        sep = page.locator(".prks-splitter")
        sep.focus()
        focused_before = page.evaluate("() => window.prksWorkspaceSnapshot().focusedTabId")

        ratio0 = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")
        page.keyboard.press("ArrowRight")
        page.wait_for_function("r => window.prksWorkspaceSnapshot().mainSplitRatio > r", arg=ratio0)
        ratio1 = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")
        self.assertAlmostEqual(ratio1 - ratio0, 0.02, delta=0.005)

        page.keyboard.press("Shift+ArrowRight")
        page.wait_for_function("r => window.prksWorkspaceSnapshot().mainSplitRatio > r", arg=ratio1)
        ratio2 = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")
        self.assertAlmostEqual(ratio2 - ratio1, 0.05, delta=0.005)

        page.keyboard.press("ArrowLeft")
        page.wait_for_function("r => window.prksWorkspaceSnapshot().mainSplitRatio < r", arg=ratio2)
        ratio3 = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")
        now_attr = int(sep.get_attribute("aria-valuenow"))
        self.assertEqual(now_attr, round(ratio3 * 100))

        page.keyboard.press("Home")
        page.wait_for_function(
            """() => {
                const s = document.querySelector('.prks-splitter');
                return s && s.getAttribute('aria-valuenow') === s.getAttribute('aria-valuemin');
            }"""
        )
        min_ratio = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")

        page.keyboard.press("End")
        page.wait_for_function(
            """() => {
                const s = document.querySelector('.prks-splitter');
                return s && s.getAttribute('aria-valuenow') === s.getAttribute('aria-valuemax');
            }"""
        )
        max_ratio = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")
        self.assertGreater(max_ratio, min_ratio)

        focused_after = page.evaluate("() => window.prksWorkspaceSnapshot().focusedTabId")
        self.assertEqual(focused_after, focused_before)
        self.assertEqual(page.locator(".prks-tile").count(), 2)

    def test_divider_double_click_resets_default(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_work_split(page, server)
        _capture_divider_runtime_ids(page)

        _drag_divider(page, 250)
        page.wait_for_function(
            "() => Math.abs(window.prksWorkspaceSnapshot().mainSplitRatio - 0.58) > 0.05"
        )
        page.locator(".prks-splitter").dblclick()
        page.wait_for_function(
            "() => Math.abs(window.prksWorkspaceSnapshot().mainSplitRatio - 0.58) < 0.02"
        )
        live_text = (page.locator("#prks-workspace-live").inner_text() or "").lower()
        self.assertIn("reset", live_text)
        self.assertEqual(page.locator(".prks-tile").count(), 2)
        same = _divider_runtime_ids_unchanged(page)
        self.assertTrue(same["aPdf"])
        self.assertTrue(same["bPdf"])
        self.assertEqual(same["mounted"], 2)

    def test_divider_hide_show_preserves_ratio(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_work_split(page, server)

        _drag_divider(page, -140)
        page.wait_for_function(
            "() => Math.abs(window.prksWorkspaceSnapshot().mainSplitRatio - 0.58) > 0.03"
        )
        custom_ratio = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")

        page.locator("#prks-workspace-tile-layout").click()
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        self.assertEqual(page.locator(".prks-splitter").count(), 0)
        self.assertAlmostEqual(
            page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio"), custom_ratio, delta=1e-6
        )

        page.locator("#prks-workspace-tile-layout").click()
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        page.wait_for_selector(".prks-splitter")
        self.assertAlmostEqual(
            page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio"), custom_ratio, delta=0.02
        )

    def test_divider_make_main_preserves_ratio_and_runtime(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _work_a, work_b, _ids0 = _open_work_work_split(page, server)

        _drag_divider(page, 130)
        page.wait_for_function(
            "() => Math.abs(window.prksWorkspaceSnapshot().mainSplitRatio - 0.58) > 0.03"
        )
        custom_ratio = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")
        _capture_divider_runtime_ids(page)

        page.evaluate("() => window.prksWorkspaceMakeMain(window.prksWorkspaceSnapshot().secondaryTree.tabId)")
        page.wait_for_function(
            """(b) => {
                const snap = window.prksWorkspaceSnapshot();
                return snap.mainTabId && location.hash.indexOf(b) !== -1 && snap.secondaryTree
                    && snap.mainTabId !== snap.secondaryTree.tabId;
            }""",
            arg=work_b,
        )
        self.assertAlmostEqual(
            page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio"), custom_ratio, delta=1e-6
        )
        same = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const a = window.prksGetTabContext(snap.secondaryTree.tabId);
                const b = window.prksGetTabContext(snap.mainTabId);
                const rt = window.__prksDividerRt;
                return {
                    aPdf: a.getResource('pdf') === rt.aPdf,
                    bPdf: b.getResource('pdf') === rt.bPdf,
                    aNotes: a.getResource('workNotes') === rt.aNotes,
                    bNotes: b.getResource('workNotes') === rt.bNotes,
                    mounted: window.prksTabContextDebugSnapshot().mountedCount,
                };
            }"""
        )
        self.assertTrue(same["aPdf"])
        self.assertTrue(same["bPdf"])
        self.assertTrue(same["aNotes"])
        self.assertTrue(same["bNotes"])
        self.assertEqual(same["mounted"], 2)
        self.assertIn(work_b, page.evaluate("() => location.hash"))
        self.assertEqual(page.locator(".prks-splitter").count(), 1)

    def test_divider_narrow_fallback_preserves_ratio(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_work_split(page, server)

        _drag_divider(page, 140)
        page.wait_for_function(
            "() => Math.abs(window.prksWorkspaceSnapshot().mainSplitRatio - 0.58) > 0.03"
        )
        custom_ratio = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")

        page.evaluate("() => window.prksWorkspaceSetNarrowFallback(true)")
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === false")
        self.assertEqual(page.locator(".prks-splitter").count(), 0)
        self.assertAlmostEqual(
            page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio"), custom_ratio, delta=1e-6
        )

        page.evaluate("() => window.prksWorkspaceSetNarrowFallback(false)")
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        page.wait_for_selector(".prks-splitter")
        self.assertAlmostEqual(
            page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio"), custom_ratio, delta=0.02
        )

    def test_divider_resize_does_not_trigger_leave_prompt(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_work_split(page, server)

        dialogs = []

        def on_dialog(dialog):
            dialogs.append(dialog.message)
            dialog.dismiss()

        page.on("dialog", on_dialog)
        page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const ctx = window.prksGetTabContext(snap.secondaryTree.tabId);
                window.prksHasPendingWorkAnnotationSync = function (c) {
                    return !!(c && ctx && c.tabId === ctx.tabId);
                };
            }"""
        )
        _drag_divider(page, 150)
        page.wait_for_timeout(200)
        self.assertEqual(dialogs, [])
        self.assertEqual(page.locator(".prks-tile").count(), 2)

    def test_divider_pointer_cancel_recovers_cleanly(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_work_split(page, server)
        sep = page.locator(".prks-splitter")
        box = sep.bounding_box()
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.mouse.down()
        page.mouse.move(box["x"] + 80, box["y"] + box["height"] / 2, steps=5)
        result = page.evaluate(
            """() => {
                const s = document.querySelector('.prks-splitter');
                s.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }));
                return {
                    dragging: s.classList.contains('is-dragging'),
                    bodyResizing: document.body.classList.contains('prks-resizing-split'),
                    ratio: window.prksWorkspaceSnapshot().mainSplitRatio,
                };
            }"""
        )
        page.mouse.up()
        self.assertFalse(result["dragging"])
        self.assertFalse(result["bodyResizing"])
        self.assertGreaterEqual(result["ratio"], 0)
        self.assertLessEqual(result["ratio"], 1)
        self.assertEqual(page.locator(".prks-tile").count(), 2)

    def test_divider_narrow_viewport_transition_preserves_preferred_ratio(self):
        """A real width transition (not a direct prksWorkspaceSetNarrowFallback call) must
        preserve the user's preferred ratio through an accepted narrow fallback and restore it
        (clamped only if genuinely necessary) once the canvas widens again."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_work_split(page, server)

        _drag_divider(page, 130)
        page.wait_for_function(
            "() => Math.abs(window.prksWorkspaceSnapshot().mainSplitRatio - 0.58) > 0.03"
        )
        custom_ratio = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")

        page.set_viewport_size({"width": 500, "height": 900})
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === false")
        self.assertEqual(page.locator(".prks-splitter").count(), 0)
        self.assertIsNotNone(page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree"))
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 1)
        self.assertAlmostEqual(
            page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio"), custom_ratio, delta=1e-6
        )

        page.set_viewport_size({"width": 1600, "height": 900})
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        page.wait_for_selector(".prks-splitter")
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 2")
        self.assertAlmostEqual(
            page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio"), custom_ratio, delta=0.02
        )

    def test_divider_narrow_viewport_rejected_transition_preserves_preferred_ratio(self):
        """A rejected leave during a real narrow width transition must keep the Secondary
        mounted, keep the visual split alive, and never mutate the preferred ratio -- including
        across the ordinary workspace paints that follow the rejection."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_work_split(page, server)

        _drag_divider(page, 130)
        page.wait_for_function(
            "() => Math.abs(window.prksWorkspaceSnapshot().mainSplitRatio - 0.58) > 0.03"
        )
        custom_ratio = page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio")

        dialogs = []

        def on_dialog(dialog):
            dialogs.append(dialog.message)
            dialog.dismiss()

        page.on("dialog", on_dialog)
        page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const ctx = window.prksGetTabContext(snap.secondaryTree.tabId);
                window.prksHasPendingWorkAnnotationSync = function (c) {
                    return !!(c && ctx && c.tabId === ctx.tabId);
                };
                window.__prksNarrowCalls = 0;
                const orig = window.prksWorkspaceSetNarrowFallback;
                window.prksWorkspaceSetNarrowFallback = function (n) {
                    window.__prksNarrowCalls += 1;
                    return orig(n);
                };
            }"""
        )

        page.set_viewport_size({"width": 500, "height": 900})
        page.wait_for_function("() => window.__prksNarrowCalls >= 1")
        self.assertEqual(len(dialogs), 1)
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().mode"), "tiled")
        self.assertTrue(page.evaluate("() => window.prksWorkspaceVisualTiled()"))
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 2)
        self.assertEqual(page.locator(".prks-splitter").count(), 1)
        self.assertAlmostEqual(
            page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio"), custom_ratio, delta=1e-6
        )

        page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                for (let i = 0; i < 5; i++) {
                    window.prksWorkspaceSyncTiles(snap, { visualMode: 'tiled' });
                    window.prksWorkspaceApplyFocus(snap, { visualMode: 'tiled' });
                    window.prksWorkspaceFocusTab(snap.focusedTabId);
                }
            }"""
        )
        self.assertEqual(len(dialogs), 1, "ordinary paints must not reprompt")
        self.assertAlmostEqual(
            page.evaluate("() => window.prksWorkspaceSnapshot().mainSplitRatio"), custom_ratio, delta=1e-6
        )

        page.set_viewport_size({"width": 1600, "height": 900})
        page.wait_for_function(
            "(r) => Math.abs(window.prksWorkspaceSnapshot().mainSplitRatio - r) < 0.02",
            arg=custom_ratio,
        )
        self.assertEqual(page.locator(".prks-splitter").count(), 1)
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 2)

    def test_divider_drag_causes_no_additional_route_or_pdf_requests(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})

        # Install the request tracker BEFORE mounting the two Work/PDF panes.
        # A listener added only after viewer.getPageCount() becomes nonzero
        # mistakes late mount-originated GETs for divider-triggered reloads.
        requests = []
        inflight = set()
        phase = "mount"
        # A single empty-set check is not a mount barrier: a request's
        # completion can schedule a follow-up GET on a later task/frame.
        # Require a measured request-free interval after the latest start or
        # completion; the 300 ms observation window tests absence, not speed.
        quiet_seconds = 0.3
        last_activity = [time.monotonic()]

        def relevant(req):
            path = urlparse(req.url).path
            return req.method == "GET" and (
                path.startswith("/api/works/") or path.startswith("/api/assets/")
            )

        def on_request(req):
            if not relevant(req):
                return
            inflight.add(req)
            at = time.monotonic()
            last_activity[0] = at
            requests.append({"path": urlparse(req.url).path, "phase": phase,
                             "at": at})

        def on_done(req):
            if req in inflight:
                inflight.discard(req)
                last_activity[0] = time.monotonic()

        page.on("request", on_request)
        page.on("requestfinished", on_done)
        page.on("requestfailed", on_done)
        _open_work_work_split(page, server)
        _wait_pdf_annotation_gates_idle(page)

        # Annotation catch-up can release _annotationMaterializing before its
        # materialization handoff has acquired the next gate. It may schedule
        # another PDF operation during that interval. Observe the complete
        # PDF lifecycle, not just the original one-gate idle helper.
        pdf_lifecycle_idle = """() => {
            const snap = window.prksTabContextDebugSnapshot &&
                window.prksTabContextDebugSnapshot();
            const owners = (snap && snap.contexts) || [];
            for (const owner of owners) {
                if (!owner || !owner.mounted) continue;
                const ctx = window.prksGetTabContext(owner.tabId);
                const pdf = ctx && ctx.getResource && ctx.getResource('pdf');
                if (pdf && (pdf._annotationMaterializing ||
                    pdf._annotationMaterializationHandoff ||
                    pdf._annotationCatchUpBlocksMutation ||
                    pdf._annotationMaterializationGate)) return false;
            }
            return true;
        }"""

        # A request-free instant can precede another mount-originated GET
        # (e.g. fetch A -> resolve -> enqueue B), so wait for a genuine
        # quiescent interval and THEN flush two paint frames. If those frames
        # initiate another request, begin a fresh quiet window. One 15-second
        # deadline bounds the whole barrier; no blind multi-second sleeps.
        # A full PDF handoff may become idle after the last tracked GET.
        # Require the quiet window AFTER observing that idle transition, not
        # merely after the previous network completion.
        pdf_idle_observed_at = [time.monotonic()]

        def mount_quiet():
            since = max(last_activity[0], pdf_idle_observed_at[0])
            return not inflight and time.monotonic() - since >= quiet_seconds

        page.expose_function("__prksDividerMountQuiet", mount_quiet)
        deadline = time.monotonic() + 15
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                self.fail(
                    "Work/PDF initial mount never became quiet: "
                    "inflight=%r, latest requests=%r" %
                    ([urlparse(req.url).path for req in inflight], requests[-8:])
                )
            # A lifecycle still busy with catch-up/materialization can schedule
            # further Work/PDF requests after its gate clears. Wait for it
            # first and start the measured quiet interval from that point.
            page.wait_for_function(
                pdf_lifecycle_idle, timeout=max(1, int(remaining * 1000))
            )
            pdf_idle_observed_at[0] = time.monotonic()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                continue
            wait_for_async(
                page, "() => window.__prksDividerMountQuiet()",
                timeout=max(1, int(remaining * 1000)),
                message="initial Work/PDF mount requests did not become quiescent",
            )
            snapshot = len(requests)
            page.evaluate(
                """() => new Promise(resolve =>
                    requestAnimationFrame(() => requestAnimationFrame(resolve)))"""
            )
            # Evaluate the PDF state before examining the Python-side request
            # tracker: Playwright may dispatch new request events during the
            # browser round-trip. Never allow that GET to slip past the guard.
            if not page.evaluate(pdf_lifecycle_idle) or not mount_quiet() or len(requests) != snapshot:
                continue
            _capture_divider_runtime_ids(page)
            # Runtime capture also crosses an event-loop turn. Recheck lifecycle
            # FIRST, then in-flight requests and the quiet interval.
            if page.evaluate(pdf_lifecycle_idle) and mount_quiet() and len(requests) == snapshot:
                break
        mount_barrier_at = time.monotonic()
        barrier_last_activity = last_activity[0]
        before = len(requests)
        phase = "drag"

        _drag_divider(page, 150)
        _drag_divider(page, -220)
        _drag_divider(page, 90)

        # A drag-end callback can enqueue a debounced reload on a later task
        # (workspace persistence currently debounces by 200 ms). Start a
        # measured quiet window AFTER the final pointerup rather than trusting
        # a fixed 150 ms delay. Retain the mount's PDF lifecycle guard and
        # double-frame check, with one deadline for the whole observation.
        drag_ended_at = time.monotonic()

        def drag_quiet():
            return (not inflight and
                    time.monotonic() - max(last_activity[0], drag_ended_at) >= quiet_seconds)

        def drag_settled_or_reloaded():
            # A broken drag can leave its request in flight; report the exact
            # GET through the assertion instead of timing out on quietness.
            return len(requests) > before or drag_quiet()

        page.expose_function("__prksDividerDragSettledOrReloaded", drag_settled_or_reloaded)
        drag_deadline = time.monotonic() + 8
        while True:
            remaining = drag_deadline - time.monotonic()
            if remaining <= 0:
                self.fail(
                    "divider post-drag state never became quiet: "
                    "inflight=%r, post-barrier GETs=%r" %
                    ([urlparse(req.url).path for req in inflight], requests[before:])
                )
            wait_for_async(
                page, "() => window.__prksDividerDragSettledOrReloaded()",
                timeout=max(1, int(remaining * 1000)),
                message="divider post-drag network did not settle",
            )
            if len(requests) > before:
                break
            snapshot = len(requests)
            page.evaluate(
                """() => new Promise(resolve =>
                    requestAnimationFrame(() => requestAnimationFrame(resolve)))"""
            )
            if len(requests) > before:
                break
            if page.evaluate(pdf_lifecycle_idle) and drag_quiet() and len(requests) == snapshot:
                break

        unexpected = requests[before:]
        late_gets = [
            {"path": r["path"], "phase": r["phase"],
             "after_barrier_ms": round((r["at"] - mount_barrier_at) * 1000)}
            for r in unexpected
        ]
        self.assertEqual(
            late_gets, [],
            "divider drags must not initiate Work/PDF reloads; "
            "mount barrier was %d ms after last network activity; "
            "initial mount GETs=%r; post-barrier GETs=%r" %
            (round((mount_barrier_at - barrier_last_activity) * 1000),
             [r["path"] for r in requests[:before]], late_gets),
        )
        self.assertEqual(
            _divider_runtime_ids_unchanged(page),
            {"aPdf": True, "bPdf": True, "aNotes": True,
             "bNotes": True, "mounted": 2},
            "divider drag must preserve both mounted Work/PDF runtimes",
        )


class WorkspacePersistenceTests(_BrowserE2E):
    def test_recursive_workspace_survives_reload(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)
        page.evaluate("() => window.prksWorkspaceSetMainSplitRatio(0.7)")
        inner_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.second.id")
        page.evaluate("(id) => window.prksWorkspaceSetNestedSplitRatio(id, 0.65)", arg=inner_id)
        first_id = page.evaluate("() => window.prksWorkspaceSnapshot().tabs[0].id")
        page.evaluate("(id) => window.prksWorkspaceReorderTab(id, null)", arg=first_id)
        page.evaluate("(id) => window.prksWorkspaceMakeMain(id)", arg=tree["d_id"])
        page.wait_for_function(
            "(id) => window.prksWorkspaceSnapshot().mainTabId === id",
            arg=tree["d_id"],
        )
        before = _logical_workspace(page)
        self.assertEqual(before["mode"], "tiled")
        self.assertEqual(before["mountedCount"], 4)
        _reload_workspace(page)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 4")
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 4")
        after = _logical_workspace(page)
        self.assertEqual(after["tabIds"], before["tabIds"])
        self.assertEqual(after["routes"], before["routes"])
        self.assertEqual(after["mainTabId"], before["mainTabId"])
        self.assertEqual(after["mode"], "tiled")
        self.assertEqual(after["tree"], before["tree"])
        self.assertAlmostEqual(after["mainSplitRatio"], before["mainSplitRatio"], places=5)
        self.assertTrue(after["visualTiled"])
        self.assertEqual(after["mountedCount"], 4)
        self.assertEqual(sorted(after["mountedIds"]), sorted(before["mountedIds"]))
        self.assertEqual(page.locator(".prks-tile").count(), 4)

    def test_hidden_split_reload_does_not_fetch_secondaries(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)
        page.evaluate("() => window.prksWorkspaceSetMode('stacked')")
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 1)
        before = _logical_workspace(page)
        self.assertIsNotNone(before["tree"])
        seen = []

        def on_request(req):
            if req.method == "GET":
                seen.append(urlparse(req.url).path)

        page.on("request", on_request)
        _reload_workspace(page)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        page.wait_for_timeout(400)
        after = _logical_workspace(page)
        self.assertEqual(after["tree"], before["tree"])
        self.assertEqual(after["mode"], "stacked")
        self.assertEqual(after["mountedCount"], 1)
        self.assertFalse(after["visualTiled"])
        self.assertNotIn("/api/persons/" + tree["person"], seen)
        self.assertNotIn("/api/positions/" + tree["position"], seen)
        self.assertNotIn("/api/works/" + tree["work_b"], seen)
        page.locator("#prks-workspace-tile-layout").click()
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 4")
        shown = _logical_workspace(page)
        self.assertEqual(shown["tree"], before["tree"])
        self.assertEqual(shown["mode"], "tiled")
        self.assertEqual(shown["mountedCount"], 4)

    def test_hidden_split_direct_link_stays_stacked(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)
        page.evaluate("() => window.prksWorkspaceSetMode('stacked')")
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        hidden = _logical_workspace(page)
        self.assertEqual(hidden["mode"], "stacked")
        self.assertIsNotNone(hidden["tree"])
        self.assertEqual(hidden["mountedCount"], 1)
        _flush_workspace(page)
        seen = []

        def on_request(req):
            if req.method == "GET":
                seen.append(urlparse(req.url).path)

        page.on("request", on_request)
        _open_workspace_at_hash(page, server.origin, "#/people/" + tree["person"])
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        page.wait_for_timeout(400)
        after = _logical_workspace(page)
        self.assertIn(tree["person"], after["hash"])
        self.assertEqual(after["mode"], "stacked")
        self.assertFalse(after["visualTiled"])
        self.assertEqual(after["mountedCount"], 1)
        self.assertIsNotNone(after["tree"])
        self.assertEqual(after["mainTabId"], hidden["tree"]["first"]["tabId"])
        self.assertEqual(after["tree"]["first"]["tabId"], hidden["mainTabId"])
        self.assertEqual(after["tree"]["second"], hidden["tree"]["second"])
        main_route = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const tab = snap.tabs.find(function (t) { return t.id === snap.mainTabId; });
                return tab ? tab.route : '';
            }"""
        )
        self.assertIn(tree["person"], main_route)
        self.assertNotIn("/api/positions/" + tree["position"], seen)
        self.assertNotIn("/api/works/" + tree["work_b"], seen)
        self.assertNotIn("/api/works/" + tree["work_a"], seen)
        page.locator("#prks-workspace-tile-layout").click()
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 4")
        shown = _logical_workspace(page)
        self.assertEqual(shown["mode"], "tiled")
        self.assertTrue(shown["visualTiled"])
        self.assertEqual(shown["tree"], after["tree"])
        self.assertEqual(shown["mountedCount"], 4)
        self.assertEqual(shown["mainTabId"], after["mainTabId"])
        self.assertEqual(shown["tree"]["first"]["tabId"], hidden["mainTabId"])
        self.assertEqual(shown["tree"]["second"], hidden["tree"]["second"])

    def test_untileable_main_make_main_keeps_folders_parked(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        page.wait_for_function("() => location.hash === '#/folders'")
        folders_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        work_a = server.ids["work_a"]
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_a,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'tiled'")
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 2")
        work_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        page.evaluate("(id) => window.prksWorkspaceMakeMain(id)", arg=work_id)
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        after = _logical_workspace(page)
        self.assertEqual(after["mainTabId"], work_id)
        self.assertIn(folders_id, after["tabIds"])
        self.assertIsNone(after["tree"])
        self.assertEqual(after["mode"], "stacked")
        self.assertEqual(after["mountedCount"], 1)
        self.assertEqual(len(set(after["tabIds"])), len(after["tabIds"]))
        self.assertTrue(_workspace_persistable(page))

    def test_untileable_main_hidden_startup_promotes_without_demotion(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        page.wait_for_function("() => location.hash === '#/folders'")
        folders_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        work_a = server.ids["work_a"]
        person_id = server.ids["person"]
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_a,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().secondaryTree")
        work_tab = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        page.evaluate(
            """(a) => window.prksWorkspaceSplitLeaf(a.target, 'left-right', { hash: '#/people/' + a.person })""",
            arg={"target": work_tab, "person": person_id},
        )
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 3")
        person_tab = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.second.tabId")
        page.evaluate("() => window.prksWorkspaceSetMode('stacked')")
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 1)
        _flush_workspace(page)
        seen = []

        def on_request(req):
            if req.method == "GET":
                seen.append(urlparse(req.url).path)

        page.on("request", on_request)
        _open_workspace_at_hash(page, server.origin, "#/people/" + person_id)
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        page.wait_for_timeout(400)
        after = _logical_workspace(page)
        self.assertEqual(after["mainTabId"], person_tab)
        self.assertEqual(after["mode"], "stacked")
        self.assertFalse(after["visualTiled"])
        self.assertEqual(after["mountedCount"], 1)
        self.assertIn(folders_id, after["tabIds"])
        self.assertIsNotNone(after["tree"])
        self.assertEqual(after["tree"]["tabId"], work_tab)
        self.assertTrue(_workspace_persistable(page))
        self.assertNotIn("/api/works/" + work_a, seen)
        page.locator("#prks-workspace-tile-layout").click()
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 2")
        shown = _logical_workspace(page)
        self.assertEqual(shown["mode"], "tiled")
        self.assertEqual(shown["tree"]["tabId"], work_tab)
        self.assertIn(work_tab, shown["mountedIds"])
        self.assertNotIn(folders_id, shown["mountedIds"])

    def test_untileable_main_hidden_popstate_promotes_without_demotion(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        page.wait_for_function("() => location.hash === '#/folders'")
        folders_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        work_a = server.ids["work_a"]
        person_id = server.ids["person"]
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'tile' })""",
            arg=work_a,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().secondaryTree")
        work_tab = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        page.evaluate(
            """(a) => window.prksWorkspaceSplitLeaf(a.target, 'left-right', { hash: '#/people/' + a.person })""",
            arg={"target": work_tab, "person": person_id},
        )
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 3")
        person_tab = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.second.tabId")
        page.evaluate("() => window.prksWorkspaceSetMode('stacked')")
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode === 'stacked'")
        page.evaluate(
            """(a) => {
                const state = {
                    prksWorkspace: { v: 1, tabId: a.tabId, route: a.route, historyIndex: 0 },
                };
                history.replaceState(state, '', location.pathname + a.route);
                window.dispatchEvent(new PopStateEvent('popstate', { state: state }));
            }""",
            arg={"tabId": work_tab, "route": "#/works/" + work_a},
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mainTabId === %s" % json.dumps(work_tab))
        after = _logical_workspace(page)
        self.assertEqual(after["mainTabId"], work_tab)
        self.assertEqual(after["mode"], "stacked")
        self.assertFalse(after["visualTiled"])
        self.assertIn(folders_id, after["tabIds"])
        self.assertEqual(after["tree"]["tabId"], person_tab)
        self.assertEqual(after["mountedCount"], 1)
        self.assertTrue(_workspace_persistable(page))
        page.locator("#prks-workspace-tile-layout").click()
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        shown = _logical_workspace(page)
        self.assertEqual(shown["tree"]["tabId"], person_tab)
        self.assertIn(person_tab, shown["mountedIds"])
        self.assertNotIn(folders_id, shown["mountedIds"])

    def test_narrow_reload_keeps_tree_and_preferred_ratios(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)
        page.evaluate("() => window.prksWorkspaceSetMainSplitRatio(0.72)")
        inner_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.second.id")
        page.evaluate("(id) => window.prksWorkspaceSetNestedSplitRatio(id, 0.63)", arg=inner_id)
        before = _logical_workspace(page)
        page.set_viewport_size({"width": 500, "height": 900})
        seen = []

        def on_request(req):
            if req.method == "GET":
                seen.append(urlparse(req.url).path)

        page.on("request", on_request)
        page.add_init_script(
            """
            window.__prksSawTiledCanvas = false;
            (function () {
                function scan() {
                    try {
                        if (document.querySelector('.prks-workspace-canvas--tiled')) {
                            window.__prksSawTiledCanvas = true;
                        }
                        if (document.querySelector('.prks-tile--secondary')) {
                            window.__prksSawTiledCanvas = true;
                        }
                    } catch (_e) {}
                }
                const obs = new MutationObserver(scan);
                if (document.documentElement) {
                    obs.observe(document.documentElement, {
                        subtree: true,
                        childList: true,
                        attributes: true,
                        attributeFilter: ['class']
                    });
                }
                scan();
            })();
            """
        )
        _reload_workspace(page)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().secondaryTree")
        page.wait_for_timeout(400)
        narrow = _logical_workspace(page)
        self.assertEqual(narrow["tree"], before["tree"])
        self.assertAlmostEqual(narrow["mainSplitRatio"], before["mainSplitRatio"], places=5)
        self.assertEqual(narrow["mode"], "tiled")
        self.assertFalse(narrow["visualTiled"])
        self.assertEqual(narrow["mountedCount"], 1)
        self.assertEqual(page.locator(".prks-tile--secondary").count(), 0)
        self.assertEqual(page.locator(".prks-workspace-canvas--tiled").count(), 0)
        self.assertFalse(page.evaluate("() => window.__prksSawTiledCanvas === true"))
        self.assertNotIn("/api/persons/" + tree["person"], seen)
        self.assertNotIn("/api/positions/" + tree["position"], seen)
        self.assertNotIn("/api/works/" + tree["work_b"], seen)
        page.set_viewport_size({"width": 1600, "height": 900})
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 4")
        wide = _logical_workspace(page)
        self.assertEqual(wide["tree"], before["tree"])
        self.assertAlmostEqual(wide["mainSplitRatio"], before["mainSplitRatio"], places=5)
        self.assertTrue(wide["visualTiled"])

    def test_direct_link_outranks_persisted_main(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)
        before = _logical_workspace(page)
        self.assertIn(tree["work_a"], before["hash"])
        _flush_workspace(page)
        _open_workspace_at_hash(page, server.origin, "#/people/" + tree["person"])
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        after = _logical_workspace(page)
        self.assertIn(tree["person"], after["hash"])
        self.assertNotIn(tree["work_a"], after["hash"])
        main_route = page.evaluate(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                const tab = snap.tabs.find(function (t) { return t.id === snap.mainTabId; });
                return tab ? tab.route : '';
            }"""
        )
        self.assertIn(tree["person"], main_route)
        self.assertIsNotNone(after["tree"])
        self.assertEqual(len(after["tabIds"]), len(before["tabIds"]))
        self.assertEqual(after["mainTabId"], before["tree"]["first"]["tabId"])
        self.assertEqual(after["tree"]["first"]["tabId"], before["mainTabId"])
        self.assertEqual(after["mode"], "tiled")
        self.assertTrue(after["visualTiled"])
        self.assertEqual(after["tree"]["second"], before["tree"]["second"])

    def test_corrupt_localStorage_falls_back_to_url(self):
        server, page, _collector = self._start_app()
        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        work_hash = page.evaluate("() => location.hash")
        page.evaluate(
            """() => {
                localStorage.setItem('prks.workspace.v1', '{not-json');
            }"""
        )
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector("#sidebar")
        page.wait_for_function("() => window.__prksWorkspaceReady === true")
        page.wait_for_function("(h) => location.hash === h", arg=work_hash)
        after = _logical_workspace(page)
        self.assertEqual(len(after["tabIds"]), 1)
        self.assertEqual(after["mainTabId"], after["tabIds"][0])
        self.assertIsNone(after["tree"])
        self.assertEqual(after["mountedCount"], 1)
        self.assertEqual(page.locator(".prks-tile--secondary").count(), 0)
        self.assertEqual(page.locator(".prks-workspace-tab").count(), 1)
        page.locator("#prks-workspace-new-tab").wait_for()

    def test_parked_tabs_do_not_fetch_on_reload(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false })""",
            arg=work_b,
        )
        page.evaluate(
            """(id) => window.prksNavigate('#/people/' + id, { target: 'new-tab', activate: false })""",
            arg=person_id,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 3")
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 1)
        seen = []

        def on_request(req):
            if req.method == "GET":
                seen.append(urlparse(req.url).path)

        page.on("request", on_request)
        _reload_workspace(page)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 3")
        page.wait_for_timeout(400)
        after = _logical_workspace(page)
        self.assertEqual(after["mountedCount"], 1)
        self.assertNotIn("/api/works/" + work_b, seen)
        self.assertNotIn("/api/persons/" + person_id, seen)
        self.assertIn("/api/works/" + server.ids["work_a"], seen)

    def test_unknown_route_reload_keeps_saved_tabs(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_a = server.ids["work_a"]
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 2")
        page.evaluate("() => window.prksNavigate('#/no-such-page')")
        page.wait_for_selector("text=Page not found")
        self.assertEqual(page.locator(".prks-not-found-path").count(), 1)
        saved_main = """() => {
            const saved = window.prksLoadWorkspaceSnapshot();
            return saved && saved.tabs.find(function (t) { return t.id === saved.mainTabId; }).route;
        }"""
        for _reload in range(2):
            _reload_workspace(page)
            page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 2")
            routes = page.evaluate(
                "() => window.prksWorkspaceSnapshot().tabs.map(function (t) { return t.route; })"
            )
            self.assertIn("#/works/" + work_b, routes)
            _flush_workspace(page)
            self.assertEqual(page.evaluate(saved_main), "#/works/" + work_a)

    def test_new_tab_after_restore_gets_unique_id(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false })""",
            arg=server.ids["work_b"],
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 2")
        before = _logical_workspace(page)
        _reload_workspace(page)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 2")
        restored_ids = page.evaluate("() => window.prksWorkspaceSnapshot().tabs.map(function (t) { return t.id; })")
        page.evaluate("() => window.prksWorkspaceOpenTab('#/folders', { activate: false })")
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 3")
        after_ids = page.evaluate("() => window.prksWorkspaceSnapshot().tabs.map(function (t) { return t.id; })")
        self.assertEqual(after_ids[:2], restored_ids)
        self.assertNotIn(after_ids[2], restored_ids)
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 1)
        self.assertEqual(before["mainTabId"], page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId"))

    def test_research_notes_reload_uses_backend_not_workspace_snapshot(self):
        server, page, _collector = self._start_app()
        work_a = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.wait_for_selector(".CodeMirror")
        unique = "WS-PERSIST-NOTES-%s" % int(time.time() * 1000)
        page.locator(".CodeMirror").click()
        page.keyboard.press("Control+A")
        page.keyboard.insert_text(unique)
        page.locator('[data-prks-role="editor-status"]', has_text="All changes saved").wait_for(timeout=15000)
        _flush_workspace(page)
        stored = page.evaluate(
            """() => {
                const raw = localStorage.getItem('prks.workspace.v1');
                return raw || '';
            }"""
        )
        self.assertNotIn(unique, stored)
        _reload_workspace(page)
        page.wait_for_selector(".CodeMirror")
        page.wait_for_function(
            """(text) => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const wn = ctx && ctx.getResource ? ctx.getResource('workNotes') : null;
                const ed = wn && wn.editor ? wn.editor : wn;
                return !!(ed && ed.value && ed.value().indexOf(text) !== -1);
            }""",
            arg=unique,
        )
        persisted = page.evaluate(
            """async (id) => (await (await fetch('/api/works/' + id)).json()).text_content""",
            arg=work_a,
        )
        self.assertIn(unique, persisted or "")

    def test_private_reminder_reload_uses_backend_not_workspace_snapshot(self):
        server, page, _collector = self._start_app()
        work_a = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        selector = "#prks-private-notes-work-" + work_a
        page.locator(selector).wait_for()
        unique = "WS-PERSIST-PRIVATE-%s" % int(time.time() * 1000)
        page.locator(selector).fill(unique)
        page.locator(selector).press("Tab")
        page.locator("#prks-private-notes-status-work-" + work_a, has_text="Saved").wait_for(timeout=15000)
        _flush_workspace(page)
        stored = page.evaluate("() => localStorage.getItem('prks.workspace.v1') || ''")
        self.assertNotIn(unique, stored)
        _reload_workspace(page)
        page.locator(selector).wait_for()
        page.wait_for_function(
            """(args) => {
                const el = document.querySelector(args.selector);
                return !!(el && el.value === args.text);
            }""",
            arg={"selector": selector, "text": unique},
        )


class WorkspaceDragDropTests(_BrowserE2E):
    """HTML5 / Pragmatic workspace DnD coverage (Vue workspace-dnd sensors). Every test drives
    real Chromium drag gestures via the helpers above -- never a direct call into
    prksWorkspaceReorderTab/prksWorkspaceMovePane/prksWorkspaceHideLeaf/prksWorkspaceSplitLeaf,
    which would only prove those canonical APIs work (already covered by the state/tree
    selftests), not that drop-intent geometry/targeting correctly drives them."""

    def test_tab_reorder_with_real_pointer_and_close_to_the_right(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        person_id = server.ids["person"]
        position_id = server.ids["position"]
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        # The opening annotation catch-up reads the snapshot again after it adopts; that GET is not the reorder's.
        _wait_pdf_annotation_durable(page)
        work_hash = page.evaluate("() => location.hash")
        for hash_ in ("#/people/" + person_id, "#/positions/" + position_id, "#/works/" + work_b):
            page.evaluate(
                """(h) => window.prksNavigate(h, { target: 'new-tab', activate: false })""",
                arg=hash_,
            )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 4")
        before = page.evaluate("() => window.prksWorkspaceSnapshot()")
        a_id, b_id, c_id, d_id = [t["id"] for t in before["tabs"]]
        self.assertIsNone(before["secondaryTree"])

        seen_gets = []
        page.on("request", lambda req: seen_gets.append(req.url) if req.method == "GET" else None)

        # HTML5 tab drag: D onto the strip, dropped just inside B's leading edge -> A, D, B, C.
        d_box = _tab_box(page, d_id)
        b_box = _tab_box(page, b_id)
        _pointer_drag(page, _tab_grab_point(d_box), (b_box["x"] + 4, b_box["y"] + b_box["height"] / 2))
        page.wait_for_function(
            "(ids) => window.prksWorkspaceSnapshot().tabs.map(t => t.id).join(',') === ids",
            arg=",".join([a_id, d_id, b_id, c_id]),
        )
        _assert_no_drag_residue(self, page, "after a completed tab reorder")

        after = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(after["mainTabId"], before["mainTabId"])
        self.assertEqual(after["focusedTabId"], before["focusedTabId"])
        self.assertIsNone(after["secondaryTree"])
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 1)
        for path in ("/api/works/", "/api/persons/", "/api/positions/"):
            self.assertFalse(any(path in u for u in seen_gets), "tab reorder must not fetch any route: " + path)

        # Close tabs to the right of D (its NEW position) must use the new order, closing B/C.
        closed = page.evaluate("(id) => window.prksWorkspaceCloseTabsToTheRight(id)", arg=d_id)
        self.assertTrue(closed)
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 2")
        remaining = [t["id"] for t in page.evaluate("() => window.prksWorkspaceSnapshot().tabs")]
        self.assertEqual(remaining, [a_id, d_id])

    def test_drag_parked_tab_creates_first_secondary(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        work_hash = page.evaluate("() => location.hash")
        page.evaluate(
            """(id) => window.prksNavigate('#/people/' + id, { target: 'new-tab', activate: false })""",
            arg=person_id,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 2")
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().tabs[1].id")
        self.assertIsNone(page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree"))

        b_box = _tab_box(page, b_id)
        canvas = page.locator(".prks-workspace-canvas").bounding_box()
        drop_x = canvas["x"] + canvas["width"] * 0.85
        drop_y = canvas["y"] + canvas["height"] / 2
        _pointer_drag(page, _tab_grab_point(b_box), (drop_x, drop_y))

        page.wait_for_function(
            """(id) => {
                const snap = window.prksWorkspaceSnapshot();
                return !!(snap.secondaryTree && snap.secondaryTree.type === 'leaf' && snap.secondaryTree.tabId === id);
            }""",
            arg=b_id,
        )
        _assert_no_drag_residue(self, page, "after creating the first Secondary via drag")
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(len(snap["tabs"]), 2, "no duplicate logical tab was created")
        self.assertEqual(snap["focusedTabId"], b_id)
        self.assertNotEqual(snap["mainTabId"], b_id)
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 2)
        self.assertEqual(page.locator(".prks-tile").count(), 2)

    def test_drag_ordinary_paint_survives_active_drag(self):
        """A benign workspace repaint (a resolved-title update -- the normal production paint
        path any route triggers on load) must never cancel an in-progress drag. Only
        workspace-tiling.js's pruneStale() actually finding stale tile/split DOM to remove may
        cancel a drag (see test_drag_actual_stale_removal_cancels_active_drag below); an
        ordinary paint with nothing stale must leave it completely alone."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        work_hash = page.evaluate("() => location.hash")
        page.evaluate(
            """(id) => window.prksNavigate('#/people/' + id, { target: 'new-tab', activate: false })""",
            arg=person_id,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 2")
        before = page.evaluate("() => window.prksWorkspaceSnapshot()")
        a_id, b_id = [t["id"] for t in before["tabs"]]

        b_box = _tab_box(page, b_id)
        canvas = page.locator(".prks-workspace-canvas").bounding_box()
        drop_x = canvas["x"] + canvas["width"] * 0.85
        drop_y = canvas["y"] + canvas["height"] / 2
        _begin_pointer_drag(page, _tab_grab_point(b_box))
        page.mouse.move(drop_x, drop_y, steps=10)
        page.wait_for_selector("#prks-drag-empty-overlay")

        # Trigger a normal production paint on an UNRELATED existing tab (Main/A), using its own
        # current route -- this exercises prksWorkspaceSetResolvedTitleForTab -> paint() ->
        # prksWorkspaceSyncTiles() -> pruneStale(), with nothing stale to remove.
        set_ok = page.evaluate(
            """(a) => {
                const tab = window.prksWorkspaceSnapshot().tabs.find((t) => t.id === a.id);
                return window.prksWorkspaceSetResolvedTitleForTab(a.id, tab.route, 'Benign Paint Title', null);
            }""",
            arg={"id": a_id},
        )
        self.assertTrue(set_ok, "the benign title update must actually go through the normal paint path")
        page.wait_for_function(
            "(id) => document.querySelector('.prks-workspace-tab[data-tab-id=\"' + id + '\"] .prks-workspace-tab__title')?.textContent === 'Benign Paint Title'",
            arg=a_id,
        )

        # The drag must have survived that paint completely intact (native preview may not leave
        # a `.prks-drag-preview` node in the document during the drag).
        residue = _drag_dom_residue(page)
        self.assertTrue(residue["bodyDragging"], "body drag class must survive a benign paint")
        self.assertEqual(residue["dragSource"], 1, "source dim style must survive a benign paint")
        self.assertEqual(
            page.evaluate("() => document.querySelectorAll('#prks-drag-empty-overlay').length"),
            1,
            "the valid drop overlay must still be shown after a benign paint",
        )
        mid = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertIsNone(mid["secondaryTree"], "canonical state must be unchanged by a benign paint mid-drag")
        self.assertEqual([t["id"] for t in mid["tabs"]], [a_id, b_id])

        # Release: normal drop semantics still occur afterward.
        page.mouse.move(drop_x, drop_y, steps=3)
        page.mouse.up()
        page.wait_for_function(
            """(id) => {
                const snap = window.prksWorkspaceSnapshot();
                return !!(snap.secondaryTree && snap.secondaryTree.type === 'leaf' && snap.secondaryTree.tabId === id);
            }""",
            arg=b_id,
        )
        _assert_no_drag_residue(self, page, "after completing the drop following a benign mid-drag paint")
        self.assertEqual(page.evaluate("() => location.hash"), work_hash)

    def test_drag_actual_stale_removal_cancels_active_drag(self):
        """Distinct from the responsive-transition cancellation test: this specifically protects
        pruneStale()'s own lifecycle role by forcing a paint that actually has stale tile DOM to
        remove (via a normal, unrelated 'Hide from split' on a leaf that is NOT the live drag
        source), and asserts the cancellation observably happens before that stale node is
        actually removed from the DOM."""
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)  # Main A; Secondary B / (C | D)

        # Instrument call order: cancel must run strictly before C's pane subtree
        # disconnects. Vue removes an ancestor in one removeChild, so the hook
        # watches that disconnection rather than a direct removeChild of the tile.
        page.evaluate(
            """(cId) => {
                window.__prksOrder = [];
                const origCancel = window.prksWorkspaceCancelActiveDrag;
                window.prksWorkspaceCancelActiveDrag = function () {
                    window.__prksOrder.push('cancel');
                    return origCancel.apply(this, arguments);
                };
                const tile = document.querySelector('.prks-tile[data-prks-tab-id="' + cId + '"]');
                const origRemoveChild = Node.prototype.removeChild;
                Node.prototype.removeChild = function (child) {
                    if (
                        tile &&
                        child &&
                        (child === tile || (typeof child.contains === 'function' && child.contains(tile)))
                    ) {
                        window.__prksOrder.push('disconnect-c-pane');
                    }
                    return origRemoveChild.call(this, child);
                };
            }""",
            arg=tree["c_id"],
        )

        # Begin dragging D (unrelated to the leaf about to be removed) into a valid position.
        d_grip = _grip_box(page, tree["d_id"])
        b_tile = _tile_box(page, tree["b_id"])
        _begin_pointer_drag(page, _center(d_grip))
        page.mouse.move(*_edge_point(b_tile, "above"), steps=8)
        page.wait_for_selector("#prks-drag-edge-overlay")

        # An unrelated, ordinary canonical mutation removes C's tile -- this is what actually
        # gives pruneStale() stale DOM to clean up in the same repaint.
        hidden = page.evaluate("(cId) => window.prksWorkspaceHideLeaf(cId)", arg=tree["c_id"])
        self.assertTrue(hidden)

        page.wait_for_function(
            "(cId) => !document.querySelector('.prks-tile[data-prks-tab-id=\"' + cId + '\"]')",
            arg=tree["c_id"],
        )
        _assert_no_drag_residue(self, page, "the D drag must be fully cancelled once C's tile actually goes stale")

        order = page.evaluate("() => window.__prksOrder")
        self.assertIn("cancel", order)
        self.assertIn("disconnect-c-pane", order)
        self.assertLess(
            order.index("cancel"),
            order.index("disconnect-c-pane"),
            "cancellation must happen strictly before the stale pane subtree disconnects",
        )

        # The mouseup for the now-cancelled D drag is inert.
        page.mouse.up()
        _assert_no_drag_residue(self, page, "still clean after the now-inert mouseup")

        # C is genuinely gone (hidden/parked), B and D remain, and D was never moved (the drag
        # that was in flight got cancelled rather than committed).
        leaves = page.evaluate("() => window.collectLeafTabIds(window.prksWorkspaceSnapshot().secondaryTree)")
        self.assertEqual(sorted(leaves), sorted([tree["b_id"], tree["d_id"]]))

    def test_drag_parked_tab_splits_below_existing_leaf(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        position_id = server.ids["position"]
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.evaluate(
            """(id) => window.prksNavigate('#/people/' + id, { target: 'tile' })""",
            arg=server.ids["person"],
        )
        page.wait_for_function(
            "() => window.prksWorkspaceSnapshot().secondaryTree && window.prksWorkspaceSnapshot().secondaryTree.type === 'leaf'"
        )
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        c_tab = page.evaluate(
            """(a) => window.prksWorkspaceSplitLeaf(a.target, 'left-right', { hash: '#/positions/' + a.position })""",
            arg={"target": b_id, "position": position_id},
        )
        c_id = c_tab["id"]
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 3")
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 4")
        d_id = page.evaluate("() => window.prksWorkspaceSnapshot().tabs[3].id")

        page.evaluate(
            """(ids) => {
                window.__prksSplitRt = {
                    bCtx: window.prksGetTabContext(ids.b),
                    cCtx: window.prksGetTabContext(ids.c),
                };
            }""",
            arg={"b": b_id, "c": c_id},
        )

        d_box = _tab_box(page, d_id)
        c_box = _tile_box(page, c_id)
        _pointer_drag(page, _tab_grab_point(d_box), _edge_point(c_box, "below"))

        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 4")
        _assert_no_drag_residue(self, page, "after a parked-tab nested split via drag")

        shape = page.evaluate(
            """(ids) => {
                const t = window.prksWorkspaceSnapshot().secondaryTree;
                if (!t || t.type !== 'split' || t.axis !== 'left-right') return { ok: false };
                if (!t.first || t.first.tabId !== ids.b) return { ok: false, step: 'first' };
                const inner = t.second;
                if (!inner || inner.type !== 'split' || inner.axis !== 'top-bottom') return { ok: false, step: 'inner-axis' };
                return {
                    ok: inner.first && inner.first.tabId === ids.c && inner.second && inner.second.tabId === ids.d,
                    innerFirst: inner.first && inner.first.tabId,
                    innerSecond: inner.second && inner.second.tabId,
                };
            }""",
            arg={"b": b_id, "c": c_id, "d": d_id},
        )
        self.assertTrue(shape["ok"], "expected B | (C over D): " + repr(shape))

        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(snap["focusedTabId"], d_id)
        self.assertEqual(len(snap["tabs"]), 4, "no duplicate logical tab was created")

        identity = page.evaluate(
            """(ids) => ({
                bSame: window.prksGetTabContext(ids.b) === window.__prksSplitRt.bCtx,
                cSame: window.prksGetTabContext(ids.c) === window.__prksSplitRt.cCtx,
            })""",
            arg={"b": b_id, "c": c_id},
        )
        self.assertTrue(identity["bSame"])
        self.assertTrue(identity["cSame"])

    def test_drag_visible_pane_move_preserves_runtimes(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)  # Main A; Secondary B / (C | D)

        page.evaluate(
            """(ids) => {
                window.__prksMoveRt = {
                    aCtx: window.prksGetTabContext(ids.main),
                    bCtx: window.prksGetTabContext(ids.b),
                    cCtx: window.prksGetTabContext(ids.c),
                    dPdf: window.prksGetTabContext(ids.d).getResource('pdf'),
                    dNotes: window.prksGetTabContext(ids.d).getResource('workNotes'),
                };
            }""",
            arg={"main": tree["main_id"], "b": tree["b_id"], "c": tree["c_id"], "d": tree["d_id"]},
        )
        tree_before = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree")

        dialogs = []
        page.on("dialog", lambda d: (dialogs.append(d.message), d.dismiss()))
        # Tree build can still be projecting PDF annotation catch-up. Those
        # `/annotations-snapshot` (and similar) GETs must not be attributed to
        # the pane move — same gate as Main-close runtime preservation.
        _wait_pdf_annotation_gates_idle(page)
        seen_gets = []

        def _on_get(req):
            if req.method != "GET":
                return
            # Byte-range PDF streaming reuses `/api/assets/<id>/content` and is not a
            # remount; only non-Range GETs count toward the network assert.
            headers = req.headers or {}
            if any(k.lower() == "range" for k in headers):
                return
            seen_gets.append(req.url)

        page.on("request", _on_get)

        d_grip = _grip_box(page, tree["d_id"])
        b_box = _tile_box(page, tree["b_id"])
        _pointer_drag(page, _center(d_grip), _edge_point(b_box, "above"))

        page.wait_for_function(
            """(ids) => {
                const leaves = window.collectLeafTabIds(window.prksWorkspaceSnapshot().secondaryTree);
                return leaves.length === 3 && leaves[0] === ids.d;
            }""",
            arg={"d": tree["d_id"]},
        )
        _assert_no_drag_residue(self, page, "after a visible pane move via drag")
        self.assertEqual(dialogs, [], "a spatial pane move must not trigger a leave prompt")

        expected = page.evaluate(
            """(a) => {
                const moved = window.moveLeafRelativeToTarget(a.before, a.d, a.b, { axis: 'top-bottom', placement: 'first' });
                const strip = function (n) {
                    if (!n) return null;
                    if (n.type === 'leaf') return { type: 'leaf', tabId: n.tabId };
                    return { type: 'split', axis: n.axis, first: strip(n.first), second: strip(n.second) };
                };
                return strip(moved);
            }""",
            arg={"before": tree_before, "d": tree["d_id"], "b": tree["b_id"]},
        )
        actual = page.evaluate(
            """() => {
                const strip = function (n) {
                    if (!n) return null;
                    if (n.type === 'leaf') return { type: 'leaf', tabId: n.tabId };
                    return { type: 'split', axis: n.axis, first: strip(n.first), second: strip(n.second) };
                };
                return strip(window.prksWorkspaceSnapshot().secondaryTree);
            }"""
        )
        self.assertEqual(actual, expected, "drag-driven move must match moveLeafRelativeToTarget(D, B, above)")

        identity = page.evaluate(
            """(ids) => ({
                aSame: window.prksGetTabContext(ids.main) === window.__prksMoveRt.aCtx,
                bSame: window.prksGetTabContext(ids.b) === window.__prksMoveRt.bCtx,
                cSame: window.prksGetTabContext(ids.c) === window.__prksMoveRt.cCtx,
                dPdfSame: window.prksGetTabContext(ids.d).getResource('pdf') === window.__prksMoveRt.dPdf,
                dNotesSame: window.prksGetTabContext(ids.d).getResource('workNotes') === window.__prksMoveRt.dNotes,
                mounted: window.prksTabContextDebugSnapshot().mountedCount,
            })""",
            arg={"main": tree["main_id"], "b": tree["b_id"], "c": tree["c_id"], "d": tree["d_id"]},
        )
        self.assertTrue(identity["aSame"])
        self.assertTrue(identity["bSame"])
        self.assertTrue(identity["cSame"])
        self.assertTrue(identity["dPdfSame"], "moving a pane must not reload its PDF")
        self.assertTrue(identity["dNotesSame"], "moving a pane must not remount its notes editor")
        self.assertEqual(identity["mounted"], 4, "moving a visible pane must not mount/unmount anything")
        # Entity / PDF detail GETs only — not `/annotations-snapshot`, `/opened`,
        # or Range PDF streaming. Broad `/api/works/` / `/api/assets/` substring
        # matches race late catch-up from tree build.
        pdf_a = server.ids["pdf_path"].split("?")[0]
        pdf_b = server.ids["pdf_b_path"].split("?")[0]
        for path in (
            "/api/works/" + tree["work_a"],
            "/api/works/" + tree["work_b"],
            "/api/persons/" + tree["person"],
            "/api/positions/" + tree["position"],
            pdf_a,
            pdf_b,
        ):
            self.assertFalse(
                any(_url_is_entity_detail_get(u, path) for u in seen_gets),
                "pane move must not remount via entity detail GET: " + path,
            )

    def test_drag_global_tab_of_visible_secondary_also_moves_it(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.evaluate(
            """(id) => window.prksNavigate('#/people/' + id, { target: 'tile' })""",
            arg=person_id,
        )
        page.wait_for_function(
            "() => window.prksWorkspaceSnapshot().secondaryTree && window.prksWorkspaceSnapshot().secondaryTree.type === 'leaf'"
        )
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        c_tab = page.evaluate(
            """(a) => window.prksWorkspaceSplitLeaf(a.target, 'left-right', { hash: '#/positions/' + a.position })""",
            arg={"target": b_id, "position": server.ids["position"]},
        )
        c_id = c_tab["id"]
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 3")
        b_ctx_before = page.evaluate("(id) => !!window.prksGetTabContext(id)", arg=b_id)
        self.assertTrue(b_ctx_before)

        # Drag C's GLOBAL workspace tab (not its pane grip) onto B's left edge.
        c_tab_box = _tab_box(page, c_id)
        b_tile_box = _tile_box(page, b_id)
        _pointer_drag(page, _tab_grab_point(c_tab_box), _edge_point(b_tile_box, "left"))

        page.wait_for_function(
            """(ids) => {
                const t = window.prksWorkspaceSnapshot().secondaryTree;
                return !!(t && t.type === 'split' && t.first && t.first.tabId === ids.c && t.second && t.second.tabId === ids.b);
            }""",
            arg={"c": c_id, "b": b_id},
        )
        _assert_no_drag_residue(self, page, "after a global-tab-driven pane move")
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(len(page.evaluate("() => window.collectLeafTabIds(window.prksWorkspaceSnapshot().secondaryTree)")), 2)
        self.assertEqual(len(snap["tabs"]), 3, "no duplicate leaf/tab was created")
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 3)

    def test_drag_pane_to_tab_strip_parks_it(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)  # Main A; Secondary B / (C | D)

        page.evaluate(
            """(ids) => {
                window.__prksParkRt = {
                    bCtx: window.prksGetTabContext(ids.b),
                    cCtx: window.prksGetTabContext(ids.c),
                };
            }""",
            arg={"b": tree["b_id"], "c": tree["c_id"]},
        )

        d_grip = _grip_box(page, tree["d_id"])
        strip = page.locator("#prks-workspace-tabs").bounding_box()
        _pointer_drag(page, _center(d_grip), _center(strip))

        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 3")
        _assert_no_drag_residue(self, page, "after parking a pane via drag")

        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        leaves = page.evaluate("() => window.collectLeafTabIds(window.prksWorkspaceSnapshot().secondaryTree)")
        self.assertEqual(sorted(leaves), sorted([tree["b_id"], tree["c_id"]]))
        self.assertTrue(any(t["id"] == tree["d_id"] for t in snap["tabs"]), "D's logical tab remains open")
        self.assertTrue(
            page.locator('.prks-workspace-tab[data-tab-id="%s"].is-parked' % tree["d_id"]).count() == 1
        )
        identity = page.evaluate(
            """(ids) => {
                const dCtx = window.prksGetTabContext(ids.d);
                return {
                    bSame: window.prksGetTabContext(ids.b) === window.__prksParkRt.bCtx,
                    cSame: window.prksGetTabContext(ids.c) === window.__prksParkRt.cCtx,
                    dUnmounted: !dCtx || dCtx.mounted === false,
                };
            }""",
            arg={"b": tree["b_id"], "c": tree["c_id"], "d": tree["d_id"]},
        )
        self.assertTrue(identity["bSame"])
        self.assertTrue(identity["cSame"])
        self.assertTrue(
            identity["dUnmounted"], "D's TabContext must actually unmount (park), not just detach visually"
        )

    def test_drag_park_rejected_by_leave_guard_is_atomic(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        tree = _build_three_leaf_tree(page, server)  # Main A; Secondary B / (C | D)
        tree_before = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree")
        before = page.evaluate("() => window.prksWorkspaceSnapshot()")

        dialogs = []

        def on_dialog(dialog):
            dialogs.append(dialog.message)
            dialog.dismiss()

        page.on("dialog", on_dialog)
        page.evaluate(
            """(dId) => {
                const ctx = window.prksGetTabContext(dId);
                window.prksHasPendingWorkAnnotationSync = function (c) {
                    return !!(c && ctx && c.tabId === ctx.tabId);
                };
            }""",
            arg=tree["d_id"],
        )

        d_grip = _grip_box(page, tree["d_id"])
        strip = page.locator("#prks-workspace-tabs").bounding_box()
        _pointer_drag(page, _center(d_grip), _center(strip))

        _wait_workspace_drag_session_end(page)
        self.assertEqual(len(dialogs), 1)
        _assert_no_drag_residue(self, page, "after a rejected park")

        after = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual(after["secondaryTree"], tree_before, "tree must be exactly unchanged on a rejected park")
        self.assertEqual(after["focusedTabId"], before["focusedTabId"])
        self.assertEqual([t["id"] for t in after["tabs"]], [t["id"] for t in before["tabs"]])
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 4)
        self.assertIsNotNone(page.evaluate("(id) => window.prksGetTabContext(id)", arg=tree["d_id"]))

    def test_drag_pane_cap_blocks_addition_but_allows_move(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        # Wide enough that all 5 workspace tabs (Main + 3 Secondary + the parked cap-test tab)
        # stay unclipped in the strip -- this test drags the tab itself, not just its pane.
        page.set_viewport_size({"width": 2400, "height": 900})
        tree = _build_three_leaf_tree(page, server)  # 1 Main + 3 Secondary already mounted
        self.assertFalse(page.evaluate("() => window.prksWorkspaceCanAddSecondaryLeaf()"))
        # Use a tile-capable route (an Argument) so only the CAP -- not route eligibility -- is
        # under test.
        page.evaluate(
            """(id) => window.prksNavigate('#/arguments/' + id, { target: 'new-tab', activate: false })""",
            arg=server.ids["argument"],
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 5")
        e_id = page.evaluate("() => window.prksWorkspaceSnapshot().tabs[4].id")

        e_box = _tab_box(page, e_id)
        b_box = _tile_box(page, tree["b_id"])
        overlay_class_at_hover = {}

        def check_overlay():
            overlay_class_at_hover["cls"] = page.evaluate(
                """() => {
                    const el = document.getElementById('prks-drag-edge-overlay');
                    return el ? el.className : null;
                }"""
            )

        _pointer_drag(page, _tab_grab_point(e_box), _edge_point(b_box, "right"), pre_release=check_overlay)
        self.assertIsNotNone(overlay_class_at_hover.get("cls"))
        self.assertIn("is-invalid", overlay_class_at_hover["cls"], "cap must be visibly invalid while hovering")

        _wait_workspace_drag_session_end(page)
        _assert_no_drag_residue(self, page, "after a capped drop attempt")
        leaves_after = page.evaluate("() => window.collectLeafTabIds(window.prksWorkspaceSnapshot().secondaryTree)")
        self.assertEqual(sorted(leaves_after), sorted([tree["b_id"], tree["c_id"], tree["d_id"]]))
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 4)
        self.assertTrue(
            page.locator('.prks-workspace-tab[data-tab-id="%s"].is-parked' % e_id).count() == 1,
            "E must remain parked, the cap must block the addition",
        )

        # Rearranging an ALREADY-VISIBLE pane remains allowed at the cap.
        d_grip = _grip_box(page, tree["d_id"])
        _pointer_drag(page, _center(d_grip), _edge_point(b_box, "above"))
        page.wait_for_function(
            """(ids) => window.collectLeafTabIds(window.prksWorkspaceSnapshot().secondaryTree)[0] === ids.d""",
            arg={"d": tree["d_id"]},
        )
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 4)

    def test_drag_invalid_targets(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        main_id = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")

        # A. Dragging a parked tab over Main has no valid Secondary drop.
        page.evaluate(
            """(id) => window.prksNavigate('#/people/' + id, { target: 'new-tab', activate: false })""",
            arg=person_id,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 2")
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().tabs[1].id")
        before_hash = page.evaluate("() => location.hash")
        b_box = _tab_box(page, b_id)
        main_tile = _tile_box(page, main_id)
        _pointer_drag(page, _tab_grab_point(b_box), _center(main_tile))
        _wait_workspace_drag_session_end(page)
        _assert_no_drag_residue(self, page, "after dragging over Main")
        self.assertIsNone(page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree"))
        self.assertEqual(page.evaluate("() => location.hash"), before_hash)
        self.assertTrue(page.locator('.prks-workspace-tab[data-tab-id="%s"].is-parked' % b_id).count() == 1)

        # Build a Secondary leaf reusing B's exact tab id (not a duplicate) so a self-drop can
        # be attempted next.
        page.evaluate("(id) => window.prksWorkspaceTileTab(id)", arg=b_id)
        page.wait_for_function(
            """(id) => {
                const t = window.prksWorkspaceSnapshot().secondaryTree;
                return !!(t && t.type === 'leaf' && t.tabId === id);
            }""",
            arg=b_id,
        )
        tree_snap = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree")

        # B. Self-drop: dragging B's own pane grip over B's own tile must never mutate.
        b_grip = _grip_box(page, tree_snap["tabId"])
        b_tile = _tile_box(page, tree_snap["tabId"])
        _pointer_drag(page, _center(b_grip), _center(b_tile))
        _wait_workspace_drag_session_end(page)
        _assert_no_drag_residue(self, page, "after a self-drop attempt")
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree"), tree_snap)
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 2)

        # C. Unsupported (non-tile-capable) parked route cannot enter Secondary.
        page.evaluate("() => window.prksNavigate('#/folders', { target: 'new-tab', activate: false })")
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 3")
        folders_id = page.evaluate("() => window.prksWorkspaceSnapshot().tabs[2].id")
        folders_box = _tab_box(page, folders_id)
        sec_tile = _tile_box(page, tree_snap["tabId"])
        _pointer_drag(page, _center(folders_box), _edge_point(sec_tile, "right"))
        _wait_workspace_drag_session_end(page)
        _assert_no_drag_residue(self, page, "after dragging an unsupported route toward Secondary")
        leaves = page.evaluate("() => window.collectLeafTabIds(window.prksWorkspaceSnapshot().secondaryTree)")
        self.assertNotIn(folders_id, leaves)
        self.assertTrue(page.locator('.prks-workspace-tab[data-tab-id="%s"].is-parked' % folders_id).count() == 1)

    def test_drag_escape_cancellation_preserves_state_and_click_still_works(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.evaluate(
            """(id) => window.prksNavigate('#/people/' + id, { target: 'new-tab', activate: false })""",
            arg=person_id,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 2")
        before = page.evaluate("() => window.prksWorkspaceSnapshot()")
        b_id = before["tabs"][1]["id"]

        canvas = page.locator(".prks-workspace-canvas").bounding_box()
        b_box = _tab_box(page, b_id)
        _begin_pointer_drag(page, _center(b_box))
        page.mouse.move(canvas["x"] + canvas["width"] * 0.85, canvas["y"] + canvas["height"] / 2, steps=10)
        page.wait_for_selector("#prks-drag-empty-overlay")
        page.keyboard.press("Escape")
        page.mouse.up()  # the drag already ended; this mouseup must be inert

        _wait_workspace_drag_session_end(page)
        _assert_no_drag_residue(self, page, "after Escape cancellation")
        after = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual([t["id"] for t in after["tabs"]], [t["id"] for t in before["tabs"]])
        self.assertEqual(after["mainTabId"], before["mainTabId"])
        self.assertEqual(after["focusedTabId"], before["focusedTabId"])
        self.assertIsNone(after["secondaryTree"])

        # A normal click on the cancelled drag's source must not be swallowed by leftover
        # click-suppression state (spec item 4).
        page.locator('.prks-workspace-tab[data-tab-id="%s"]' % b_id).click()
        page.wait_for_function(
            "(id) => window.prksWorkspaceSnapshot().mainTabId === id",
            arg=b_id,
        )

    def test_drag_click_after_real_drop_is_suppressed_once(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.evaluate(
            """(id) => window.prksNavigate('#/people/' + id, { target: 'new-tab', activate: false })""",
            arg=person_id,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 2")
        main_id_before = page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId")
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().tabs[1].id")

        # A real HTML5 tab drag that moves away and drops back on the same tab wrap -- the case
        # click suppression exists for: a drag happened, so the browser's synthesized click on
        # that same element (which would otherwise activate a parked tab as Main) must not fire.
        start = _tab_grab_point(_tab_box(page, b_id))
        _begin_workspace_drag(page, start)
        page.mouse.move(start[0] + 16, start[1] - 12, steps=4)
        page.mouse.move(start[0], start[1], steps=4)
        page.mouse.up()

        _wait_workspace_drag_session_end(page)
        page.wait_for_timeout(50)
        self.assertEqual(
            page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId"),
            main_id_before,
            "the post-drag synthesized click on the drag source must not also activate it",
        )

    def test_drag_responsive_cancellation_before_narrow_fallback(self):
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        person_id = server.ids["person"]
        position_id = server.ids["position"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.evaluate("(id) => window.prksNavigate('#/people/' + id, { target: 'tile' })", arg=person_id)
        page.wait_for_function(
            "() => window.prksWorkspaceSnapshot().secondaryTree && window.prksWorkspaceSnapshot().secondaryTree.type === 'leaf'"
        )
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        c_tab = page.evaluate(
            """(a) => window.prksWorkspaceSplitLeaf(a.target, 'left-right', { hash: '#/positions/' + a.position })""",
            arg={"target": b_id, "position": position_id},
        )
        c_id = c_tab["id"]
        page.wait_for_function("() => window.prksTabContextDebugSnapshot().mountedCount === 3")

        c_grip = _grip_box(page, c_id)
        b_tile = _tile_box(page, b_id)
        _begin_pointer_drag(page, _center(c_grip))
        left = _edge_point(b_tile, "left")
        page.mouse.move(left[0], left[1], steps=10)
        page.wait_for_selector("#prks-drag-edge-overlay")

        # Cross into narrow fallback WHILE the drag is still held.
        page.set_viewport_size({"width": 500, "height": 900})
        page.wait_for_function("() => window.prksWorkspaceSnapshot().mode !== 'tiled' || window.prksWorkspaceVisualTiled() === false")

        _assert_no_drag_residue(self, page, "drag must be cancelled before the narrow transition completes")
        page.mouse.up()  # the drag already ended; this mouseup must be inert
        _assert_no_drag_residue(self, page, "still clean after the now-inert mouseup")

        leaves = page.evaluate("() => window.collectLeafTabIds(window.prksWorkspaceSnapshot().secondaryTree)")
        self.assertEqual(sorted(leaves), sorted([b_id, c_id]), "responsive cancellation must not mutate the tree")

        page.set_viewport_size({"width": 1600, "height": 900})
        page.wait_for_function("() => window.prksWorkspaceVisualTiled() === true")
        self.assertEqual(page.evaluate("() => window.prksTabContextDebugSnapshot().mountedCount"), 3)

    def test_drag_cancel_active_drag_cleans_up_without_mutation(self):
        """Covers defensive cancellation: prksWorkspaceCancelActiveDrag (also used when the
        shell tears down stale tiles or crosses responsive fallback) must end an in-flight HTML5
        drag without mutating workspace state. Native pointercancel is not reliably
        synthesizable in Playwright; this asserts the exported cancel hook directly."""
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        person_id = server.ids["person"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.evaluate(
            """(id) => window.prksNavigate('#/people/' + id, { target: 'new-tab', activate: false })""",
            arg=person_id,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 2")
        before = page.evaluate("() => window.prksWorkspaceSnapshot()")
        b_id = before["tabs"][1]["id"]

        b_box = _tab_box(page, b_id)
        _begin_pointer_drag(page, _center(b_box))
        page.mouse.move(b_box["x"] + 200, b_box["y"], steps=10)
        page.wait_for_function(
            "() => document.body.classList.contains('prks-workspace-dragging')"
        )

        page.evaluate("() => window.prksWorkspaceCancelActiveDrag()")
        _assert_no_drag_residue(self, page, "after a defensive cancel mid-drag")
        page.mouse.up()  # inert: pending is already null
        _assert_no_drag_residue(self, page, "still clean after the now-inert mouseup")

        after = page.evaluate("() => window.prksWorkspaceSnapshot()")
        self.assertEqual([t["id"] for t in after["tabs"]], [t["id"] for t in before["tabs"]])
        self.assertEqual(after["mainTabId"], before["mainTabId"])

    def test_drag_tab_strip_autoscroll(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1100, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.evaluate(
            """(id) => {
                const jobs = [];
                for (let i = 0; i < 14; i++) {
                    jobs.push(window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false }));
                }
                return Promise.all(jobs);
            }""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length >= 15")
        overflow = page.evaluate(
            """() => {
                const list = document.getElementById('prks-workspace-tabs');
                return !!(list && list.scrollWidth > list.clientWidth + 2);
            }"""
        )
        self.assertTrue(overflow)

        first_id = page.evaluate("() => window.prksWorkspaceSnapshot().tabs[0].id")
        last_id = page.evaluate("() => window.prksWorkspaceSnapshot().tabs.slice(-1)[0].id")
        strip = page.locator("#prks-workspace-tabs").bounding_box()
        scroll_before = page.evaluate("() => document.getElementById('prks-workspace-tabs').scrollLeft")

        first_box = _tab_box(page, first_id)
        _begin_pointer_drag(page, _center(first_box))
        # Hold near the right edge of the strip long enough for several autoscroll frames.
        edge_x = strip["x"] + strip["width"] - 10
        edge_y = strip["y"] + strip["height"] / 2
        page.mouse.move(edge_x, edge_y, steps=5)
        page.wait_for_function(
            "(before) => document.getElementById('prks-workspace-tabs').scrollLeft > before",
            arg=scroll_before,
        )
        scroll_mid = page.evaluate("() => document.getElementById('prks-workspace-tabs').scrollLeft")
        self.assertGreater(scroll_mid, scroll_before)

        # Keep holding at the edge until autoscroll has actually brought the last tab into
        # view (a handful of RAF frames is not enough by itself for a strip this long).
        # Short of the end, the last tab still overhangs the strip, and a drop at its
        # right edge lands on the toolbar button next to the strip.
        page.wait_for_function(
            """() => {
                const l = document.getElementById('prks-workspace-tabs');
                return l.scrollLeft >= l.scrollWidth - l.clientWidth - 1;
            }""",
            timeout=15000,
        )

        # Drop onto the last tab, now scrolled into view under the still-stationary pointer.
        last_box_now = _tab_box(page, last_id)
        page.mouse.move(last_box_now["x"] + last_box_now["width"] - 4, last_box_now["y"] + last_box_now["height"] / 2, steps=6)
        page.mouse.up()

        page.wait_for_function(
            """(id) => window.prksWorkspaceSnapshot().tabs.slice(-1)[0].id === id""",
            arg=first_id,
        )
        _assert_no_drag_residue(self, page, "after an autoscrolled reorder")

        # Autoscroll must actually stop once the drag ends (no further scrollLeft growth).
        scroll_after_drop = page.evaluate("() => document.getElementById('prks-workspace-tabs').scrollLeft")
        page.wait_for_timeout(200)
        self.assertEqual(
            page.evaluate("() => document.getElementById('prks-workspace-tabs').scrollLeft"),
            scroll_after_drop,
            "autoscroll RAF must stop after drop",
        )

    def test_drag_pane_parking_does_not_autoscroll_tab_strip(self):
        """Distinct from test_drag_tab_strip_autoscroll (tab-source dragging DOES autoscroll):
        a pane's grip only ever targets the tab strip as a Park drop, so its insertion position
        within the strip is irrelevant and edge autoscroll must not fire for that drag."""
        server, page, _collector = self._start_app(seed_fn=seed_graph_context_library)
        page.set_viewport_size({"width": 1600, "height": 900})
        person_id = server.ids["person"]
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        page.evaluate("(id) => window.prksNavigate('#/people/' + id, { target: 'tile' })", arg=person_id)
        page.wait_for_function(
            "() => window.prksWorkspaceSnapshot().secondaryTree && window.prksWorkspaceSnapshot().secondaryTree.type === 'leaf'"
        )
        b_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        page.evaluate(
            """(id) => {
                const jobs = [];
                for (let i = 0; i < 24; i++) {
                    jobs.push(window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false }));
                }
                return Promise.all(jobs);
            }""",
            arg=work_b,
        )
        page.wait_for_function("() => document.querySelectorAll('.prks-workspace-tab').length >= 26")
        overflow = page.evaluate(
            """() => {
                const list = document.getElementById('prks-workspace-tabs');
                return !!(list && list.scrollWidth > list.clientWidth + 2);
            }"""
        )
        self.assertTrue(overflow)

        strip = page.locator("#prks-workspace-tabs").bounding_box()
        scroll_before = page.evaluate("() => document.getElementById('prks-workspace-tabs').scrollLeft")

        b_grip = _grip_box(page, b_id)
        _begin_pointer_drag(page, _center(b_grip))
        edge_x = strip["x"] + strip["width"] - 10
        edge_y = strip["y"] + strip["height"] / 2
        page.mouse.move(edge_x, edge_y, steps=5)
        page.wait_for_selector("#prks-workspace-tabs.is-drop-target-park")
        # Hold at the edge briefly -- long enough for several autoscroll animation frames to
        # have fired if they were (incorrectly) still running for a pane-source drag.
        page.wait_for_timeout(250)
        self.assertEqual(
            page.evaluate("() => document.getElementById('prks-workspace-tabs').scrollLeft"),
            scroll_before,
            "a pane-source drag must never autoscroll the tab strip",
        )

        page.mouse.up()
        page.wait_for_function(
            "(id) => window.prksWorkspaceSnapshot().secondaryTree === null",
            arg=b_id,
        )
        _assert_no_drag_residue(self, page, "after parking near the overflowing strip's edge")
        self.assertTrue(page.locator('.prks-workspace-tab[data-tab-id="%s"].is-parked' % b_id).count() == 1)

    def test_move_tab_context_menu_left_right(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1600, "height": 900})
        work_b = server.ids["work_b"]
        _open_work_from_home(page, WORK_A_TITLE)
        page.evaluate(
            """(id) => window.prksNavigate('#/works/' + id, { target: 'new-tab', activate: false })""",
            arg=work_b,
        )
        page.wait_for_function("() => window.prksWorkspaceSnapshot().tabs.length === 2")
        a_id, b_id = [t["id"] for t in page.evaluate("() => window.prksWorkspaceSnapshot().tabs")]

        # Main (A, idx 0): "Move tab left" must be disabled at the start.
        page.locator('.prks-workspace-tab[data-tab-id="%s"]' % a_id).click(button="right")
        page.wait_for_selector("#prks-workspace-menu:not([hidden])")
        left_item = page.locator("#prks-workspace-menu .prks-workspace-menu__item", has_text="Move tab left")
        self.assertEqual(left_item.count(), 1)
        self.assertTrue(left_item.get_attribute("aria-disabled") == "true" or left_item.is_disabled())
        page.keyboard.press("Escape")
        page.wait_for_selector("#prks-workspace-menu[hidden]", state="attached")

        # Parked (B, idx 1): "Move tab right" must be disabled at the end; "Move tab left" works.
        page.locator('.prks-workspace-tab[data-tab-id="%s"]' % b_id).click(button="right")
        page.wait_for_selector("#prks-workspace-menu:not([hidden])")
        right_item = page.locator("#prks-workspace-menu .prks-workspace-menu__item", has_text="Move tab right")
        self.assertTrue(right_item.get_attribute("aria-disabled") == "true" or right_item.is_disabled())
        page.keyboard.press("End")
        focused = page.evaluate(
            """() => ({
                text: document.activeElement && document.activeElement.textContent,
                disabled: !!(document.activeElement && document.activeElement.disabled)
            })"""
        )
        self.assertFalse(focused["disabled"])
        self.assertIn("Move tab left", focused["text"] or "")
        page.keyboard.press("Enter")
        page.wait_for_function(
            "(ids) => window.prksWorkspaceSnapshot().tabs.map(t => t.id).join(',') === ids",
            arg=",".join([b_id, a_id]),
        )
        self.assertEqual(page.evaluate("() => window.prksWorkspaceSnapshot().mainTabId"), a_id)

        # Existing non-drag Split/Hide/Make main workflows remain available alongside drag.
        page.locator('.prks-workspace-tab[data-tab-id="%s"]' % a_id).click(button="right")
        page.wait_for_selector("#prks-workspace-menu:not([hidden])")
        labels = page.locator("#prks-workspace-menu .prks-workspace-menu__item").all_text_contents()
        self.assertTrue(any("split view" in t for t in labels), labels)
        page.keyboard.press("Escape")


class WorkCreateWorkflowTests(_BrowserE2E):
    def test_unified_create_control_and_menu(self):
        _server, page, _collector = self._start_app()
        page.wait_for_selector("#prks-ribbon-create")
        self.assertEqual(page.locator("#prks-ribbon-new-file").count(), 1)
        self.assertEqual(page.locator("#prks-ribbon-new-more").count(), 1)
        self.assertIn("New File", page.locator("#prks-ribbon-new-file").inner_text())
        self.assertEqual(page.locator(".top-ribbon__center .ribbon-btn__label", has_text="New…").count(), 0)
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        self.assertTrue(page.locator("#work-create-source-heading").is_visible())
        self.assertTrue(page.locator("#save-work-btn").is_visible())
        page.locator("#work-modal-cancel").click()
        page.locator("#work-modal").wait_for(state="hidden")
        page.locator("#prks-ribbon-new-more").click()
        page.wait_for_selector("#prks-create-menu:not([hidden])")
        labels = [t.strip() for t in page.locator("#prks-create-menu [role='menuitem']").all_text_contents()]
        self.assertEqual(labels, ["New File", "New Folder", "New Person", "New Group", "New Project", "Import PDFs or citations"])
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Enter")
        page.wait_for_selector("#folder-modal:not(.hidden)")
        self.assertTrue(page.locator("#work-modal").evaluate("el => el.classList.contains('hidden')"))

    def test_create_menu_tab_and_shift_tab_follow_the_chevron(self):
        _server, page, _collector = self._start_app()
        chevron = page.locator("#prks-ribbon-new-more")
        chevron.focus()
        page.keyboard.press("Tab")
        mark = "() => { const el = document.activeElement; el.dataset.prksTabProbe = '1'; return el !== document.body; }"
        self.assertTrue(page.evaluate(mark))

        chevron.click()
        page.wait_for_selector("#prks-create-menu [data-create-id='new-file']:focus")
        page.keyboard.press("Shift+Tab")
        page.locator("#prks-create-menu").wait_for(state="detached")
        self.assertTrue(page.evaluate("() => document.activeElement && document.activeElement.id === 'prks-ribbon-new-more'"))
        self.assertEqual(chevron.get_attribute("aria-expanded"), "false")

        chevron.click()
        page.wait_for_selector("#prks-create-menu [data-create-id='new-file']:focus")
        page.keyboard.press("Tab")
        page.locator("#prks-create-menu").wait_for(state="detached")
        self.assertTrue(
            page.evaluate("() => !!(document.activeElement && document.activeElement.dataset.prksTabProbe === '1')"),
            "Tab from the menu moves to the element after the chevron",
        )

    def test_modal_hierarchy_source_state_and_sticky_footer(self):
        _server, page, _collector = self._start_app()
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        self.assertTrue(page.locator("#work-title").is_visible())
        self.assertTrue(page.locator("#work-folder-search").is_visible())
        self.assertFalse(page.locator("#work-doi").is_visible())
        self.assertFalse(page.locator("#work-abstract").is_visible())
        self.assertEqual(
            page.evaluate("() => document.getElementById('work-upload-biblio-details').open"),
            False,
        )
        self.assertEqual(
            page.evaluate(
                "() => document.querySelector('#work-upload-biblio-details .work-upload-meta__details-body').hasAttribute('inert')"
            ),
            True,
        )
        page.fill("#work-title", "Kept Title")
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        self.assertIn("minimal.pdf", page.locator("#upload-selected-file-name").inner_text())
        self.assertFalse(page.locator("#drop-zone-prompt").is_visible())
        self.assertTrue(page.locator("#upload-drop-zone").evaluate("el => el.classList.contains('preview-pane--compact')"))
        page.evaluate(
            """() => {
                const d = document.getElementById('work-upload-biblio-details');
                d.open = true;
                const m = document.getElementById('work-upload-more-details');
                m.open = true;
            }"""
        )
        page.fill("#work-doi", "10.1000/e2e")
        page.locator("#work-abstract").fill("Abstract for scroll")
        page.evaluate(
            """() => {
                const body = document.querySelector('#work-modal .modal-body--scroll');
                body.scrollTop = body.scrollHeight;
            }"""
        )
        footer_visible = page.evaluate(
            """() => {
                const f = document.querySelector('#work-modal .modal-footer');
                const r = f.getBoundingClientRect();
                return r.height > 0 && r.top < window.innerHeight && r.bottom > 0;
            }"""
        )
        self.assertTrue(footer_visible)
        page.locator("#work-abstract").focus()
        covered = page.evaluate(
            """() => {
                const el = document.getElementById('work-abstract');
                const footer = document.querySelector('#work-modal .modal-footer');
                const er = el.getBoundingClientRect();
                const fr = footer.getBoundingClientRect();
                return er.bottom > fr.top + 8 && er.top < fr.bottom;
            }"""
        )
        self.assertFalse(covered)
        self.assertEqual(page.locator("#work-doi").input_value(), "10.1000/e2e")
        page.evaluate(
            """() => {
                document.getElementById('work-upload-biblio-details').open = false;
            }"""
        )
        # The disclosure's toggle event re-syncs inert.
        page.wait_for_function(
            "() => document.querySelector('#work-upload-biblio-details .work-upload-meta__details-body').hasAttribute('inert')"
        )
        page.evaluate(
            """() => {
                document.getElementById('work-upload-biblio-details').open = true;
            }"""
        )
        self.assertEqual(page.locator("#work-doi").input_value(), "10.1000/e2e")
        page.locator("#upload-pdf-change-btn").click()
        page.locator("#drop-zone-prompt").wait_for(state="visible")
        self.assertEqual(page.locator("#work-title").input_value(), "Kept Title")
        self.assertEqual(
            page.locator("#upload-selected-file").is_visible(),
            False,
        )

    def test_kind_switch_clears_stale_source(self):
        _server, page, _collector = self._start_app()
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        page.fill("#work-title", "Switch Title")
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file").wait_for(state="visible")
        page.locator(".prks-kind-toggle__btn[data-kind='video']").click()
        page.locator("#work-video-url").wait_for(state="visible")
        self.assertFalse(page.locator("#upload-source-pdf").is_visible())
        self.assertFalse(page.locator("#upload-selected-file").is_visible())
        page.evaluate(
            "() => { document.getElementById('work-video-url').value = 'https://example.com/watch?v=stale'; }"
        )
        page.locator(".prks-kind-toggle__btn[data-kind='pdf']").click()
        page.locator("#upload-source-pdf").wait_for(state="visible")
        # Back on PDF: the file chosen before the switch is gone, not hidden.
        self.assertFalse(page.locator("#upload-selected-file").is_visible())
        self.assertTrue(page.locator("#drop-zone-prompt").is_visible())
        self.assertEqual(page.locator("#work-video-url").input_value(), "")
        self.assertEqual(page.locator("#work-title").input_value(), "Switch Title")

    def test_validation_keeps_input_then_create_navigates(self):
        _server, page, _collector = self._start_app()
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        page.fill("#work-title", "E2E Created Work")
        page.locator("#save-work-btn").click()
        page.locator("#work-file-error", has_text="Choose a PDF file.").wait_for()
        self.assertFalse(page.locator("#work-modal").evaluate("el => el.classList.contains('hidden')"))
        self.assertEqual(page.locator("#work-title").input_value(), "E2E Created Work")
        focused = page.evaluate("() => document.activeElement && document.activeElement.id")
        self.assertEqual(focused, "upload-drop-zone")
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        page.locator(".prks-pdf-toolbar__title, h2.page-header--work-title", has_text="E2E Created Work").first.wait_for()
        self.assertTrue(page.locator("#work-modal").evaluate("el => el.classList.contains('hidden')"))

    def test_an_empty_or_non_pdf_file_is_refused_when_chosen(self):
        """#772: the dialog says why before Create File, and keeps what was typed."""
        _server, page, _collector = self._start_app()
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        page.fill("#work-title", "Kept Title")
        page.set_input_files("#work-file", {"name": "zero.pdf", "mimeType": "application/pdf", "buffer": b""})
        page.locator("#work-file-error", has_text="This file is empty. Choose another PDF.").wait_for()
        self.assertFalse(page.locator("#upload-selected-file").is_visible())
        page.set_input_files("#work-file", {"name": "notapdf.pdf", "mimeType": "application/pdf",
                                            "buffer": b"This is not a PDF at all"})
        page.locator("#work-file-error", has_text="This file doesn't look like a PDF. Choose another file.").wait_for()
        self.assertFalse(page.locator("#upload-selected-file").is_visible())
        self.assertEqual(page.locator("#work-title").input_value(), "Kept Title")
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        self.assertEqual(page.locator("#work-file-error").inner_text().strip(), "")
        # A refused replacement does not leave the earlier PDF chosen under the refusal.
        page.set_input_files("#work-file", {"name": "zero.pdf", "mimeType": "application/pdf", "buffer": b""})
        page.locator("#work-file-error", has_text="This file is empty. Choose another PDF.").wait_for()
        page.locator("#upload-selected-file").wait_for(state="hidden")

    def test_create_button_blocks_duplicate_post(self):
        _server, page, _collector = self._start_app()
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        page.fill("#work-title", "E2E Once")
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        held = []

        def hold_create(route):
            req = route.request
            path = urlparse(req.url).path
            if req.method == "POST" and path == "/api/processing-items":
                held.append(route)
                return
            route.fallback()

        page.route("**/api/processing-items", hold_create)
        try:
            page.locator("#save-work-btn").click()
            page.wait_for_function("() => document.getElementById('save-work-btn').disabled === true")
            self.assertEqual(page.locator("#save-work-btn").inner_text().strip(), "Creating…")
            page.locator("#save-work-btn").click(force=True)
            deadline = time.time() + 8
            while time.time() < deadline and len(held) < 1:
                page.wait_for_timeout(50)
            self.assertEqual(len(held), 1)
        finally:
            _continue_held_routes(held)
            try:
                page.unroute("**/api/processing-items", hold_create)
            except Exception:
                pass
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        titles = page.evaluate(
            """async () => {
                const rows = await fetchWorks();
                return rows.filter(w => w.title === 'E2E Once').length;
            }"""
        )
        self.assertEqual(titles, 1)

    # -- Folder destination semantics ---------------------------------------

    def _create_folder_via_api(self, page, title, parent_id=None):
        return page.evaluate(
            """async (a) => {
                const res = await prksRequest('/api/folders', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ title: a.title, parent_id: a.parentId || null }),
                });
                const data = await res.json();
                return data.id;
            }""",
            arg={"title": title, "parentId": parent_id},
        )

    def _wait_work_modal_folder(self, page, folder_id, folder_label):
        """Wait for the New File opening to populate folder fields.

        `#work-modal:not(.hidden)` appears before the form's `prepare()`
        finishes and writes `#work-folder-id`. A bare `input_value()` read races
        that continuation under parallel load (#64). For the Uncategorized
        default, folder_id is "" and folder_label is "Uncategorized" — waiting
        on the label avoids the vacuous-empty pass before the continuation runs.
        """
        # The New File reset already writes the Uncategorized default before the
        # async continuation runs, so the values alone can match while the
        # modal is still inert -- and a fill into an inert field is dropped.
        page.wait_for_function(
            """(expected) => {
                const modal = document.getElementById('work-modal');
                const idEl = document.getElementById('work-folder-id');
                const searchEl = document.getElementById('work-folder-search');
                return !!(modal && !modal.hasAttribute('inert') && idEl && searchEl
                    && idEl.value === expected.id
                    && searchEl.value === expected.label);
            }""",
            arg={"id": folder_id, "label": folder_label},
        )

    def _wait_work_modal_uncategorized(self, page):
        """Settle on the default Uncategorized destination after modal open."""
        self._wait_work_modal_folder(page, "", "Uncategorized")

    def _work_folder_title(self, page, work_id):
        return page.evaluate(
            """async (id) => {
                const res = await prksRequest('/api/works/' + encodeURIComponent(id));
                const w = await res.json();
                if (!w.folder_id) return null;
                const fres = await prksRequest('/api/folders');
                const folders = await fres.json();
                const row = folders.find(f => f.id === w.folder_id);
                return row ? row.title : null;
            }""",
            arg=work_id,
        )

    def test_new_file_destination_stays_above_the_phone_keyboard(self):
        _server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 320, "height": 720})
        page.locator("#prks-ribbon-new-file").click()
        self._wait_work_modal_uncategorized(page)
        page.locator("#work-folder-search").fill("unc")
        page.wait_for_selector("#folder-results.is-open .result-item")
        try:
            page.evaluate("""() => {
                const v = window.visualViewport;
                Object.defineProperty(v, 'height', {value: 420, configurable: true});
                Object.defineProperty(v, 'offsetTop', {value: 52, configurable: true});
                v.dispatchEvent(new Event('resize'));
                v.dispatchEvent(new Event('scroll'));
            }""")
            page.wait_for_function("""() => {
                const rect = selector => document.querySelector(selector).getBoundingClientRect();
                const body = rect('#work-modal .modal-body--scroll');
                const first = rect('#folder-results .result-item');
                return rect('#work-modal').top >= 52 && rect('#save-work-btn').bottom <= 472
                    && rect('#work-folder-search').top >= body.top && first.height > 0
                    && first.bottom <= body.bottom;
            }""")
        finally:
            page.evaluate("""() => {
                delete window.visualViewport.height;
                delete window.visualViewport.offsetTop;
                window.visualViewport.dispatchEvent(new Event('resize'));
            }""")

    def test_default_folder_visible_destination_matches_stored_destination(self):
        _server, page, _collector = self._start_app()
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        self._wait_work_modal_uncategorized(page)
        self.assertEqual(page.locator("#work-folder-search").input_value(), "Uncategorized")
        self.assertEqual(page.locator("#work-folder-id").input_value(), "")
        page.fill("#work-title", "Default Folder E2E Work")
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        work_id = unquote(page.evaluate("() => location.hash")).split("/")[-1]
        self.assertEqual(self._work_folder_title(page, work_id), "Uncategorized")

    def test_new_file_folder_results_span_the_input_and_create_action(self):
        _server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 320, "height": 720})
        folder_id = self._create_folder_via_api(page, "Survey methods")
        page.locator("#prks-ribbon-new-file").click()
        self._wait_work_modal_uncategorized(page)
        search = page.locator("#work-folder-search")
        search.fill("survey")
        row = page.locator("#folder-results.is-open .result-item", has_text="Survey methods")
        row.wait_for()
        action = page.locator("#work-modal .prks-file-create-folder")
        action.wait_for()
        # The create action must not take a column from the results.
        right = action.evaluate("el => el.getBoundingClientRect().right")
        self.assertGreaterEqual(row.evaluate("el => el.getBoundingClientRect().right"), right - 1)
        search.press("Enter")
        self._wait_work_modal_folder(page, folder_id, "Survey methods")
        self.assertFalse(action.is_visible())

    def test_typed_unselected_folder_blocks_submit_then_selection_succeeds(self):
        _server, page, _collector = self._start_app()
        philosophy_id = self._create_folder_via_api(page, "Philosophy")
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        self._wait_work_modal_uncategorized(page)
        page.fill("#work-title", "Typed Folder E2E Work")
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.fill("#work-folder-search", "Philosophy")
        self.assertEqual(page.locator("#work-folder-id").input_value(), "")
        page.locator("#save-work-btn").click()
        page.locator("#work-folder-error", has_text="Choose a folder").wait_for()
        self.assertFalse(page.locator("#work-modal").evaluate("el => el.classList.contains('hidden')"))
        focused = page.evaluate("() => document.activeElement && document.activeElement.id")
        self.assertEqual(focused, "work-folder-search")
        self.assertEqual(page.locator("#work-title").input_value(), "Typed Folder E2E Work")
        self.assertEqual(page.locator("#upload-selected-file-name").is_visible(), True)
        titles = page.evaluate(
            """async () => (await fetchWorks()).map(w => w.title)"""
        )
        self.assertNotIn("Typed Folder E2E Work", titles)

        page.locator("#folder-results .result-item", has_text="Philosophy").first.click()
        self._wait_work_modal_folder(page, philosophy_id, "Philosophy")
        self.assertEqual(page.locator("#work-folder-id").input_value(), philosophy_id)
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        work_id = unquote(page.evaluate("() => location.hash")).split("/")[-1]
        self.assertEqual(self._work_folder_title(page, work_id), "Philosophy")

    def test_explicit_default_after_typing_commits_uncategorized(self):
        _server, page, _collector = self._start_app()
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        self._wait_work_modal_uncategorized(page)
        page.fill("#work-title", "Explicit Default E2E Work")
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.click("#work-folder-search")
        page.fill("#work-folder-search", "unc")
        page.locator("#folder-results .result-item", has_text="Uncategorized").first.click()
        self.assertEqual(page.locator("#work-folder-search").input_value(), "Uncategorized")
        self.assertEqual(
            page.evaluate("() => document.getElementById('work-folder-search').dataset.prksFolderDefault"),
            "1",
        )
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        work_id = unquote(page.evaluate("() => location.hash")).split("/")[-1]
        self.assertEqual(self._work_folder_title(page, work_id), "Uncategorized")

    # -- Split-context folder inheritance -----------------------------------

    def _focus_secondary_leaf(self, page):
        page.wait_for_function(
            """() => {
                const snap = window.prksWorkspaceSnapshot();
                return snap && snap.secondaryTree && snap.secondaryTree.type === 'leaf';
            }"""
        )
        secondary_id = page.evaluate("() => window.prksWorkspaceSnapshot().secondaryTree.tabId")
        page.evaluate("(id) => window.prksWorkspaceFocusTab(id)", arg=secondary_id)
        page.wait_for_function(
            "(id) => window.prksWorkspaceSnapshot().focusedTabId === id", arg=secondary_id
        )
        return secondary_id

    def test_focused_folder_route_context_is_inherited(self):
        # Folder is not a tile-capable route (works/people/concepts/positions/
        # arguments/playlists only), so a real Folder Secondary pane cannot be
        # constructed. Exercise the same contract New File actually consumes --
        # prksFocusedRouteRecord() -- by stubbing the focused route directly,
        # which is exactly what a focused Secondary Folder leaf would report.
        server, page, _collector = self._start_app()
        folder_id = self._create_folder_via_api(page, "Split Secondary Folder")
        page.evaluate("(wid) => window.prksNavigate('#/works/' + wid)", arg=server.ids["work_a"])
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
        page.evaluate(
            """(fid) => {
                window.__prksRealFocusedRouteRecord = window.prksFocusedRouteRecord;
                window.prksFocusedRouteRecord = () => ({
                    name: 'folder-detail',
                    params: { folderId: fid },
                });
            }""",
            arg=folder_id,
        )
        try:
            page.locator("#prks-ribbon-new-file").click()
            page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
            self._wait_work_modal_folder(page, folder_id, "Split Secondary Folder")
            self.assertEqual(page.locator("#work-folder-id").input_value(), folder_id)
            self.assertEqual(
                page.locator("#work-folder-search").input_value(), "Split Secondary Folder"
            )
        finally:
            page.evaluate(
                "() => { window.prksFocusedRouteRecord = window.__prksRealFocusedRouteRecord; }"
            )

    def test_main_folder_but_secondary_work_focused_defaults_to_uncategorized(self):
        server, page, _collector = self._start_app()
        folder_id = self._create_folder_via_api(page, "Main Folder Not Inherited")
        # Main = Folder A, Secondary = Work B, focus Secondary (Work B).
        page.evaluate("(fid) => window.prksNavigate('#/folders/' + fid)", arg=folder_id)
        page.wait_for_function("() => location.hash.indexOf('#/folders/') === 0")
        page.evaluate(
            "(wid) => window.prksNavigate('#/works/' + wid, { target: 'tile' })",
            arg=server.ids["work_b"],
        )
        self._focus_secondary_leaf(page)
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        self._wait_work_modal_uncategorized(page)
        self.assertEqual(page.locator("#work-folder-id").input_value(), "")
        self.assertEqual(page.locator("#work-folder-search").input_value(), "Uncategorized")

    def test_single_pane_focused_folder_is_inherited(self):
        _server, page, _collector = self._start_app()
        folder_id = self._create_folder_via_api(page, "Single Pane Folder")
        page.evaluate("(fid) => window.prksNavigate('#/folders/' + fid)", arg=folder_id)
        page.wait_for_function("() => location.hash.indexOf('#/folders/') === 0")
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        self._wait_work_modal_folder(page, folder_id, "Single Pane Folder")
        self.assertEqual(page.locator("#work-folder-id").input_value(), folder_id)
        self.assertEqual(page.locator("#work-folder-search").input_value(), "Single Pane Folder")

    # -- Video (YouTube-only) source validation ------------------------------

    def _open_video_mode(self, page):
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        page.locator(".prks-kind-toggle__btn[data-kind='video']").click()
        page.locator("#work-video-url").wait_for(state="visible")

    def test_video_blank_url_shows_inline_error(self):
        _server, page, _collector = self._start_app()
        self._open_video_mode(page)
        page.fill("#work-title", "Video Blank URL Work")
        page.locator("#save-work-btn").click()
        page.locator("#work-video-url-error", has_text="valid YouTube URL").wait_for()
        self.assertFalse(page.locator("#work-modal").evaluate("el => el.classList.contains('hidden')"))

    def test_video_malformed_url_shows_inline_error_and_retains_input(self):
        _server, page, _collector = self._start_app()
        self._open_video_mode(page)
        page.fill("#work-title", "Video Malformed URL Work")
        page.fill("#work-video-url", "javascript:alert(1)")
        page.locator("#save-work-btn").click()
        page.locator("#work-video-url-error", has_text="valid YouTube URL").wait_for()
        self.assertEqual(page.locator("#work-video-url").input_value(), "javascript:alert(1)")
        self.assertEqual(page.locator("#work-title").input_value(), "Video Malformed URL Work")

    def test_video_non_youtube_url_shows_inline_error(self):
        _server, page, _collector = self._start_app()
        self._open_video_mode(page)
        page.fill("#work-title", "Video Non YouTube URL Work")
        page.fill("#work-video-url", "https://example.com/video")
        page.locator("#save-work-btn").click()
        page.locator("#work-video-url-error", has_text="valid YouTube URL").wait_for()
        titles = page.evaluate("""async () => (await fetchWorks()).map(w => w.title)""")
        self.assertNotIn("Video Non YouTube URL Work", titles)

    def test_video_valid_watch_and_short_urls_accepted(self):
        _server, page, _collector = self._start_app()

        # Stub youtube.com network (oEmbed metadata + iframe embed) so this
        # regression exercises URL/creation validation without depending on
        # (or being flagged for) real external network access.
        def _stub_youtube(route):
            url = route.request.url
            if "oembed" in url:
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps({"title": "Stub Video", "author_name": "Stub Channel"}),
                )
            else:
                route.fulfill(status=200, content_type="text/html", body="<html></html>")

        # Keep the stub for the page's whole life: the last Work's embed
        # iframe can still load after the loop, and an unrouted request
        # would reach the context's external-network block.
        page.route("https://www.youtube.com/**", _stub_youtube)

        for url, title in (
            ("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "Video Watch URL Work"),
            ("https://youtu.be/dQw4w9WgXcQ", "Video Short URL Work"),
        ):
            self._open_video_mode(page)
            page.fill("#work-title", title)
            page.fill("#work-video-url", url)
            page.locator("#save-work-btn").click()
            page.wait_for_function("() => location.hash.indexOf('#/works/') === 0")
            page.wait_for_selector("#work-modal", state="hidden")

    # -- Error accessibility -------------------------------------------------

    def test_inline_errors_use_aria_describedby_not_for(self):
        _server, page, _collector = self._start_app()
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_selector("#work-modal:not(.hidden):not([inert])")
        page.locator("#save-work-btn").click()
        page.locator("#work-file-error", has_text="Choose a PDF file.").wait_for()
        self.assertIn(
            "work-file-error",
            page.locator("#upload-drop-zone").get_attribute("aria-describedby") or "",
        )
        self.assertEqual(page.locator("#upload-drop-zone").get_attribute("aria-invalid"), "true")
        self.assertIsNone(page.locator("#work-file-error").get_attribute("for"))
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        self.assertIsNone(page.locator("#upload-drop-zone").get_attribute("aria-invalid"))

    # -- Ingestion V1 (#85): essentials first, enrichment on demand ----------

    def _open_new_file_ready(self, page):
        """Open New File and wait until openModal's continuation has run."""
        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_function(
            """() => {
                const m = document.getElementById('work-modal');
                return !!(m && !m.classList.contains('hidden') && !m.hasAttribute('inert')
                    && m.dataset.prksDialogReady === 'true');
            }"""
        )

    def _open_disclosure(self, page, details_id):
        page.locator("#%s > summary" % details_id).click()
        page.wait_for_selector("#%s .work-upload-meta__details-body:not([inert])" % details_id)

    def _close_disclosure(self, page, details_id):
        page.locator("#%s > summary" % details_id).click()
        page.wait_for_selector("#%s .work-upload-meta__details-body[inert]" % details_id, state="attached")

    def _work_detail(self, page, work_id):
        return page.evaluate(
            """async (id) => {
                const res = await prksRequest('/api/works/' + encodeURIComponent(id));
                return await res.json();
            }""",
            work_id,
        )

    def _created_work_id(self, page):
        page.wait_for_function("() => location.hash.indexOf('#/works/') === 0", timeout=20000)
        return unquote(page.evaluate("() => location.hash").split("#/works/", 1)[1].split("?", 1)[0])

    def _create_person_via_api(self, page, first, last, aliases=""):
        return page.evaluate(
            """async (p) => {
                const res = await prksRequest('/api/persons', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(p),
                });
                return (await res.json()).id;
            }""",
            {"first_name": first, "last_name": last, "aliases": aliases},
        )

    def _assert_modal_fits_without_scrolling(self, page):
        geo = page.evaluate(
            """() => {
                const body = document.querySelector('#work-modal .modal-body--scroll');
                const btn = document.getElementById('save-work-btn').getBoundingClientRect();
                return {scrollH: body.scrollHeight, clientH: body.clientHeight,
                        btnTop: btn.top, btnBottom: btn.bottom, vh: innerHeight};
            }"""
        )
        self.assertLessEqual(geo["scrollH"], geo["clientH"] + 1, geo)
        self.assertGreaterEqual(geo["btnTop"], 0, geo)
        self.assertLessEqual(geo["btnBottom"], geo["vh"], geo)

    def test_fast_path_pdf_essentials_fit_and_create_without_enrichment(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1280, "height": 800})
        folder_id = self._create_folder_via_api(page, "E2E Daily Reading")
        self._open_new_file_ready(page)

        # Essentials and Create are all on screen; enrichment is collapsed and
        # no role surface exists before there is a person.
        self._assert_modal_fits_without_scrolling(page)
        for sel in ("#work-title", "#work-folder-search", "#work-doc-type-trigger",
                    "#upload-person-search", "#save-work-btn"):
            self.assertTrue(page.locator(sel).is_visible(), sel)
        self.assertEqual(page.locator("#work-modal .prks-field__required").count() >= 2, True)
        self.assertFalse(page.locator("#upload-roles-list").is_visible())
        self.assertFalse(page.locator("#upload-role-credit-wrap").is_visible())
        self.assertEqual(page.locator("#work-modal select").count(), 0)
        for details_id in ("work-upload-biblio-details", "work-upload-more-details"):
            self.assertFalse(page.evaluate("id => document.getElementById(id).open", details_id))

        # Daily ingestion: file, title, folder (keyboard), Enter to create.
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        self.assertEqual(page.locator("#work-title").input_value(), "minimal")
        self._assert_modal_fits_without_scrolling(page)
        page.locator("#work-folder-search").click()
        page.keyboard.type("Daily Read")
        # Rows can be in the DOM a frame before keyboard treats the panel as
        # open; wait for the open marker the app sets with the rows.
        page.wait_for_selector("#folder-results.is-open .result-item")
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Enter")
        page.wait_for_function(
            "id => document.getElementById('work-folder-id').value === id", arg=folder_id
        )
        page.fill("#work-title", "E2E Fast Path Work")
        page.locator("#work-title").press("Enter")
        work_id = self._created_work_id(page)
        page.locator("#work-modal").wait_for(state="hidden")
        work = self._work_detail(page, work_id)
        self.assertEqual(work["title"], "E2E Fast Path Work")
        self.assertEqual(work["folder_id"], folder_id)
        self.assertEqual(work.get("roles") or [], [])

    def test_new_file_status_labels_fit_on_a_small_phone(self):
        _server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 320, "height": 720})
        self._open_new_file_ready(page)
        self._open_disclosure(page, "work-upload-more-details")
        buttons = page.locator("#work-modal .prks-segmented--status button")
        self.assertEqual(buttons.count(), 5)
        for button in buttons.all():
            button.click()
            self.assertEqual(button.get_attribute("aria-checked"), "true")
            self.assertEqual(page.locator("#work-status").input_value(), button.get_attribute("data-value"))
            self.assertTrue(button.evaluate("""button => {
                const label = button.querySelector('.prks-segmented__btn-label');
                const range = document.createRange();
                range.selectNodeContents(label);
                return button.getBoundingClientRect().height >= 44
                    && button.scrollWidth <= button.clientWidth + 1
                    && range.getClientRects().length === 1;
            }"""), button.inner_text())

    def test_enriched_creation_people_roles_credit_and_details(self):
        server, page, _collector = self._start_app()
        ada_id = self._create_person_via_api(page, "Ada", "Lovelace", "A. A. Lovelace, Augusta King")
        author_id = server.ids["person"]
        self._open_new_file_ready(page)
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.fill("#work-title", "E2E Enriched Work")

        # Keyboard pick: the first ArrowDown skips "Quick-create" and lands on a match.
        page.locator("#upload-person-search").click()
        page.keyboard.type("E2E Auth")
        page.wait_for_selector("#person-results.is-open .result-item--person-pick")
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Enter")
        rows = page.locator("#upload-roles-list .prks-upload-person-row")
        rows.first.wait_for()
        self.assertEqual(page.locator("#upload-role-row-0").input_value(), "Author")
        self.assertEqual(page.locator("#upload-person-search").input_value(), "")
        self.assertEqual(page.evaluate("document.activeElement.id"), "upload-person-search")

        # Pointer pick adds a second person immediately.
        page.fill("#upload-person-search", "Lovel")
        page.locator("#person-results .result-item--person-pick", has_text="Ada Lovelace").click()
        page.wait_for_function("() => document.querySelectorAll('#upload-roles-list li').length === 2")
        self.assertEqual(page.evaluate("document.activeElement.id"), "upload-person-search")
        page.select_option("#upload-role-row-1", "Translator")

        # The same person again takes the next free role, and a duplicate
        # person+role change is refused at the row.
        page.fill("#upload-person-search", "E2E Auth")
        page.locator("#person-results .result-item--person-pick", has_text=PERSON_DISPLAY).click()
        page.wait_for_function("() => document.querySelectorAll('#upload-roles-list li').length === 3")
        self.assertEqual(page.locator("#upload-role-row-2").input_value(), "Editor")
        page.select_option("#upload-role-row-2", "Author")
        page.locator("#upload-people-error", has_text="already on this file as Author").wait_for()
        self.assertEqual(page.locator("#upload-role-row-2").input_value(), "Editor")
        page.locator("[data-upload-role-remove='2']").click()
        page.wait_for_function("() => document.querySelectorAll('#upload-roles-list li').length === 2")

        # Credit: the shared picker opens under the row; an alias becomes credit_name.
        page.locator("[data-upload-role-credit='1']").click()
        page.locator("#upload-role-credit-wrap").wait_for(state="visible")
        self.assertEqual(
            page.locator("[data-upload-role-credit='1']").get_attribute("aria-expanded"), "true"
        )
        # Tapping the visible label beside the checkbox must enable credit
        # editing without changing which contributor owns the panel.
        viewport = page.viewport_size
        page.set_viewport_size({"width": 320, "height": 720})
        row = rows.nth(1)
        toggle = row.locator('label[for="upload-role-credit-enable"]')
        self.assertTrue(row.evaluate("""row => row.scrollWidth <= row.clientWidth &&
            [...row.querySelectorAll('select, button, label[for="upload-role-credit-enable"]')]
                .filter(el => el.offsetWidth).every(el => el.offsetHeight >= 44)"""))
        toggle.click(position={"x": 60, "y": 20})
        self.assertTrue(page.locator("#upload-role-credit-enable").is_checked())
        self.assertTrue(page.locator("#upload-role-credit-input").is_enabled())
        page.set_viewport_size(viewport)
        page.locator(".prks-role-credit-picker__alias-chip", has_text="A. A. Lovelace").click()
        page.locator("#upload-role-credit-done").click()
        page.locator("#upload-role-credit-wrap").wait_for(state="hidden")
        page.locator(
            "#upload-roles-list [data-upload-role-idx='1'] .prks-upload-person-row__credit",
            has_text="A. A. Lovelace",
        ).wait_for()

        # Optional details, then collapsed with a visible count.
        self._open_disclosure(page, "work-upload-biblio-details")
        page.fill("#work-date", "12/10/1843")
        page.fill("#work-doi", "10.1000/e2e-enriched")
        self._close_disclosure(page, "work-upload-biblio-details")
        page.locator(
            "[data-prks-count-for='work-upload-biblio-details']", has_text="2 set"
        ).wait_for()
        self._open_disclosure(page, "work-upload-more-details")
        page.locator("#work-upload-more-details .prks-segmented__btn[data-value='Planned']").click()
        page.fill("#work-private-notes", "Read before Thursday")

        page.keyboard.press("Control+Enter")
        work_id = self._created_work_id(page)
        work = self._work_detail(page, work_id)
        self.assertEqual(work["title"], "E2E Enriched Work")
        self.assertEqual(work["published_date"], "1843-10-12")
        self.assertEqual(work["doi"], "10.1000/e2e-enriched")
        self.assertEqual(work["status"], "Planned")
        self.assertEqual(work["private_notes"], "Read before Thursday")
        roles = sorted(
            (r["id"], r["role_type"], r.get("credit_name") or "") for r in work["roles"]
        )
        self.assertEqual(
            roles,
            sorted([(author_id, "Author", ""), (ada_id, "Translator", "A. A. Lovelace")]),
        )

    def test_new_file_status_is_one_tab_stop_that_arrow_keys_move(self):
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        self._open_disclosure(page, "work-upload-more-details")
        buttons = page.locator("#work-upload-more-details .prks-segmented--status .prks-segmented__btn")

        def stops():
            return buttons.evaluate_all("els => els.map(el => el.getAttribute('tabindex'))")

        def focused():
            return page.evaluate("() => document.activeElement && document.activeElement.dataset.value")

        self.assertEqual(stops(), ["0", "-1", "-1", "-1", "-1"])
        buttons.first.focus()
        page.keyboard.press("ArrowRight")
        self.assertEqual(focused(), "Planned")
        self.assertEqual(page.locator("#work-status").input_value(), "Planned")
        self.assertEqual(stops(), ["-1", "0", "-1", "-1", "-1"])
        page.keyboard.press("End")
        self.assertEqual(focused(), "Paused")
        page.keyboard.press("ArrowDown")
        self.assertEqual(focused(), "Not Started")
        page.keyboard.press("ArrowLeft")
        self.assertEqual(focused(), "Paused")
        self.assertEqual(page.locator("#work-status").input_value(), "Paused")
        page.keyboard.press("Tab")
        self.assertIsNone(focused())
        page.keyboard.press("Shift+Tab")
        self.assertEqual(focused(), "Paused")

    def test_state_survives_disclosures_validation_and_opens_hidden_errors(self):
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        page.fill("#work-title", "E2E Kept State")
        page.fill("#upload-person-search", "E2E Auth")
        page.locator("#person-results .result-item--person-pick", has_text=PERSON_DISPLAY).click()
        page.locator("#upload-roles-list .prks-upload-person-row").first.wait_for()
        self._open_disclosure(page, "work-upload-biblio-details")
        page.fill("#work-publisher", "E2E Press")
        page.fill("#work-date", "31/31/2020")
        page.locator("#work-journal").click()  # leaving the date checks it early
        page.locator("#work-date-error", has_text="dd/mm/yyyy").wait_for()
        self._close_disclosure(page, "work-upload-biblio-details")

        # Missing source: nothing is cleared.
        page.locator("#save-work-btn").click()
        page.locator("#work-file-error", has_text="Choose a PDF file.").wait_for()
        self.assertEqual(page.locator("#work-title").input_value(), "E2E Kept State")
        self.assertEqual(page.locator("#work-publisher").input_value(), "E2E Press")
        self.assertEqual(page.locator("#upload-roles-list .prks-upload-person-row").count(), 1)

        # With a source, the error inside the collapsed disclosure opens it and is focused.
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.fill("#work-title", "E2E Kept State")
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => document.getElementById('work-upload-biblio-details').open")
        page.wait_for_function("() => document.activeElement && document.activeElement.id === 'work-date'")
        self.assertEqual(page.locator("#work-date").get_attribute("aria-invalid"), "true")
        page.fill("#work-date", "01/02/2020")
        self.assertIsNone(page.locator("#work-date").get_attribute("aria-invalid"))
        page.locator("#save-work-btn").click()
        work = self._work_detail(page, self._created_work_id(page))
        self.assertEqual(work["publisher"], "E2E Press")
        self.assertEqual(work["published_date"], "2020-02-01")
        self.assertEqual(len(work["roles"]), 1)

    def test_folder_query_errors_on_leave_and_stale_folder_creates_nothing(self):
        server, page, collector = self._start_app()
        self._open_new_file_ready(page)
        page.fill("#work-folder-search", "No Such Folder zz")
        page.locator("#work-title").click()
        page.locator("#work-folder-error", has_text="Choose a folder from the list").wait_for()
        page.locator("#work-folder-search").click()
        page.locator("#work-folder-search").fill("Uncategorized")
        page.locator("#folder-results .result-item", has_text="Uncategorized").first.click()
        page.locator("#work-folder-error").wait_for(state="hidden")
        # Selecting the default "Uncategorized" does not make the form dirty;
        # create an actual unsaved draft before exercising the leave guard.
        page.locator("#work-title").fill("E2E Discarded Folder Draft")
        page.locator("#work-modal-cancel").click()
        # A dirty title must produce a discard confirmation; a missing guard
        # must fail rather than being bypassed conditionally.
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for(
            state="visible", timeout=15000
        )
        page.locator("#prks-modal-unsaved-confirm-discard").click()
        page.locator("#work-modal").wait_for(state="hidden")

        # A destination deleted after it was chosen is refused before anything
        # is created, and reported on the Folder field with input kept.
        folder_id = self._create_folder_via_api(page, "E2E Soon Gone")
        self._open_new_file_ready(page)
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.fill("#work-title", "E2E Stale Folder Work")
        page.locator("#work-folder-search").fill("Soon Gone")
        page.wait_for_selector("#folder-results.is-open .result-item")
        page.locator("#work-folder-search").press("ArrowDown")
        page.locator("#work-folder-search").press("Enter")
        page.wait_for_function(
            "id => document.getElementById('work-folder-id').value === id", arg=folder_id
        )
        page.evaluate(
            """async (id) => { await prksRequest('/api/folders/' + encodeURIComponent(id), { method: 'DELETE' }); }""",
            folder_id,
        )
        try:
            page.locator("#save-work-btn").click()
            page.locator("#work-folder-error", has_text="no longer exists").wait_for()
            page.locator("#upload-status-msg", has_text="The PDF stays in Files for Processing.").wait_for()
            self.assertEqual(page.locator("#work-title").input_value(), "E2E Stale Folder Work")
            self.assertTrue(page.locator("#work-modal").is_visible())
            titles = page.evaluate("async () => (await fetchWorks()).map(w => w.title)")
            self.assertNotIn("E2E Stale Folder Work", titles)
        finally:
            # The draft write names the deleted Folder: FOLDER_NOT_FOUND is a 409.
            collector.console_errors[:] = [
                e for e in collector.console_errors
                if not ("409 (Conflict)" in e and "/api/processing-items/" in e)
            ]

    def test_escape_layers_cancel_and_fresh_reopen(self):
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        # An open result list is its own Escape layer.
        page.locator("#upload-person-search").click()
        page.wait_for_selector("#person-results.is-open")
        self.assertEqual(page.locator("#upload-person-search").get_attribute("aria-expanded"), "true")
        page.keyboard.press("Escape")
        page.wait_for_selector("#person-results.is-open", state="detached")
        self.assertTrue(page.locator("#work-modal").is_visible())
        # One ArrowDown reopens the list AND highlights the first real match.
        page.keyboard.press("ArrowDown")
        page.wait_for_selector("#person-results.is-open .result-item--active")
        self.assertTrue(page.locator("#upload-person-search").get_attribute("aria-activedescendant"))
        page.keyboard.press("Escape")
        page.wait_for_selector("#person-results.is-open", state="detached")

        # Enter data in essentials and enrichment, then discard.
        page.fill("#work-title", "E2E Discarded")
        page.locator("#upload-person-search").fill("E2E Auth")
        page.locator("#person-results .result-item--person-pick", has_text=PERSON_DISPLAY).click()
        page.locator("#upload-roles-list .prks-upload-person-row").first.wait_for()
        # The open "Name on file" panel is the next layer: Escape closes it
        # and returns focus to its row's button, not the dialog.
        page.locator('[data-upload-role-credit="0"]').click()
        page.locator("#upload-role-credit-panel").wait_for(state="visible")
        page.keyboard.press("Escape")
        page.locator("#upload-role-credit-panel").wait_for(state="hidden")
        self.assertTrue(page.locator("#work-modal").is_visible())
        page.wait_for_function(
            "() => document.activeElement && document.activeElement.getAttribute('data-upload-role-credit') === '0'"
        )
        self._open_disclosure(page, "work-upload-more-details")
        page.fill("#work-abstract", "Discard me")
        page.locator("#work-modal-cancel").click()
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-unsaved-confirm-discard").click()
        page.locator("#work-modal").wait_for(state="hidden")
        page.wait_for_function(
            "() => document.activeElement && document.activeElement.id === 'prks-ribbon-new-file'"
        )

        # Reopening starts fresh.
        self._open_new_file_ready(page)
        self.assertEqual(page.locator("#work-title").input_value(), "")
        self.assertEqual(page.locator("#work-abstract").input_value(), "")
        self.assertFalse(page.locator("#upload-roles-list").is_visible())
        self.assertEqual(page.locator("#upload-roles-list li").count(), 0)
        self.assertFalse(page.evaluate("() => document.getElementById('work-upload-more-details').open"))
        self.assertTrue(page.locator("[data-prks-count-for='work-upload-more-details']").is_hidden())
        page.keyboard.press("Escape")
        page.locator("#work-modal").wait_for(state="hidden")

    def test_youtube_source_details_and_playlist_live_in_disclosures(self):
        server, page, _collector = self._start_app()

        def _stub_youtube(route):
            if "oembed" in route.request.url:
                route.fulfill(status=200, content_type="application/json",
                              body=json.dumps({"title": "Stub Lecture", "author_name": "Stub Channel"}))
            else:
                route.fulfill(status=200, content_type="text/html", body="<html></html>")

        # Keep the stub for the page's whole life: the last Work's embed
        # iframe can still load after the loop, and an unrouted request
        # would reach the context's external-network block.
        page.route("https://www.youtube.com/**", _stub_youtube)
        self._open_new_file_ready(page)
        page.locator(".prks-kind-toggle__btn[data-kind='video']").click()
        page.locator("#work-video-url").wait_for(state="visible")
        self._assert_modal_fits_without_scrolling(page)
        self.assertFalse(page.locator("#work-video-channel").is_visible())
        self.assertFalse(page.locator("#work-video-playlist-search").is_visible())
        page.locator("#work-upload-more-title", has_text="Playlist").wait_for()

        page.fill("#work-video-url", "https://example.com/not-youtube")
        page.locator("#work-title").click()
        page.locator("#work-video-url-error", has_text="valid YouTube URL").wait_for()
        page.fill("#work-video-url", "https://youtu.be/dQw4w9WgXcQ")
        page.locator("#work-video-url-error").wait_for(state="hidden")
        page.locator("#work-title").click()  # blur fetches oEmbed metadata
        page.wait_for_function("() => document.getElementById('work-title').value === 'Stub Lecture'")
        page.locator("[data-prks-count-for='work-upload-biblio-details']", has_text="1 set").wait_for()
        self._open_disclosure(page, "work-upload-biblio-details")
        self.assertEqual(page.locator("#work-video-channel").input_value(), "Stub Channel")
        self.assertFalse(page.locator("#work-date").is_visible())
        utc_today = "() => new Date().toISOString().slice(0, 10)"
        date_before = page.evaluate(utc_today)
        page.locator("#save-work-btn").click()
        work_id = self._created_work_id(page)
        date_after = page.evaluate(utc_today)
        wait_for_async(
            page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=60000,
        )
        work = self._work_detail(page, work_id)
        self.assertEqual(work["title"], "Stub Lecture")
        self.assertEqual(work["author_text"], "Stub Channel")
        self.assertEqual(work["source_kind"], "video")
        # The accessed date is stored, not left empty (owner review on #151).
        # Submission may straddle UTC midnight: accept either side of it.
        self.assertIn(work.get("urldate"), {date_before, date_after})

    def test_enter_waits_for_tag_results_of_the_latest_query(self):
        """Codex review on #151: Enter must not pick a row left over from the previous query."""
        _server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        self._open_disclosure(page, "work-upload-more-details")
        page.evaluate(
            """() => {
                const real = window.fetchTags;
                window.__prksRealFetchTags = real;
                window.__prksTagGate = null;
                const tags = [{ id: 'tag-alpha', name: 'alpha' }, { id: 'tag-beta', name: 'beta' }];
                window.fetchTags = async () => {
                    if (window.__prksTagGate) await window.__prksTagGate.promise;
                    return tags.map((t) => ({ ...t }));
                };
            }"""
        )
        self.addCleanup(lambda: page.evaluate(
            "() => { if (window.__prksRealFetchTags) window.fetchTags = window.__prksRealFetchTags; }"
        ))
        page.locator("#upload-tag-search").click()
        page.locator("#upload-tag-results .result-item", has_text="alpha").wait_for()
        page.evaluate(
            """() => {
                let release;
                const promise = new Promise((resolve) => { release = resolve; });
                window.__prksTagGate = { promise, release };
            }"""
        )
        page.keyboard.type("bet")
        page.keyboard.press("Enter")  # the open rows still belong to the empty query
        self.assertEqual(page.locator("#upload-tags-list .work-tag-chip").count(), 0)
        page.evaluate("() => { const g = window.__prksTagGate; window.__prksTagGate = null; g.release(); }")
        page.wait_for_function(
            """() => {
                const rows = [...document.querySelectorAll(
                    '#upload-tag-results .result-item:not(.result-item--create)')];
                return rows.length === 1 && rows[0].textContent === 'beta';
            }"""
        )
        page.keyboard.press("Enter")
        page.wait_for_function(
            """() => [...document.querySelectorAll('#upload-tags-list .work-tag-chip')]
                .map((chip) => chip.firstChild.textContent.trim()).join() === 'beta'"""
        )

    def _hold_youtube_oembed(self, page):
        """Route the preview iframe; hold every oEmbed fetch until released."""
        def _stub_youtube(route):
            route.fulfill(status=200, content_type="text/html", body="<html></html>")

        page.route("https://www.youtube.com/embed/**", _stub_youtube)
        self.addCleanup(lambda: page.unroute("https://www.youtube.com/embed/**", _stub_youtube))
        page.evaluate(
            """() => {
                const realFetch = window.fetch;
                window.__e2eOembedWaiters = [];
                window.__e2eReleaseOembed = () => {
                    const body = JSON.stringify({ title: 'Late Title', author_name: 'Late Channel' });
                    window.__e2eOembedWaiters.splice(0).forEach((resolve) =>
                        resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })));
                };
                window.fetch = (input, init) => {
                    const url = typeof input === 'string' ? input : (input && input.url) || '';
                    if (url.indexOf('youtube.com/oembed') >= 0) {
                        return new Promise((resolve) => { window.__e2eOembedWaiters.push(resolve); });
                    }
                    return realFetch(input, init);
                };
            }"""
        )

    def _discard_and_reopen(self, page):
        page.locator("#work-modal-cancel").click()
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-unsaved-confirm-discard").click()
        page.locator("#work-modal").wait_for(state="hidden")
        self._open_new_file_ready(page)

    def test_youtube_details_fetch_never_fills_a_reopened_form(self):
        """Owner review on #151: Create on a cold YouTube URL, discard during the
        details (oEmbed) wait, reopen: the late result leaves the new form blank."""
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        self._hold_youtube_oembed(page)
        page.locator(".prks-kind-toggle__btn[data-kind='video']").click()
        page.locator("#work-video-url").wait_for(state="visible")
        page.fill("#work-video-url", "https://youtu.be/dQw4w9WgXcQ")
        page.fill("#work-title", "E2E Discarded Video")
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => document.getElementById('save-work-btn').disabled === true")
        page.wait_for_function("() => window.__e2eOembedWaiters.length > 0")
        self._discard_and_reopen(page)
        page.evaluate("() => window.__e2eReleaseOembed()")
        page.wait_for_function("() => !document.querySelector('#work-modal [data-prks-create-in-flight]')")
        state = page.evaluate(
            """() => ({
                title: document.getElementById('work-title').value,
                channel: (document.getElementById('work-video-channel') || {}).value || '',
                preview: !document.getElementById('upload-viewer').classList.contains('hidden'),
                statusHidden: document.getElementById('upload-status-msg').classList.contains('hidden'),
            })"""
        )
        self.assertEqual(state, {"title": "", "channel": "", "preview": False, "statusHidden": True})
        titles = page.evaluate(
            """async () => (await (await prksRequest('/api/works')).json()).map((w) => w.title)"""
        )
        self.assertNotIn("E2E Discarded Video", titles)

    def test_failed_youtube_create_never_reports_into_a_reopened_form(self):
        """Owner review on #151: a durable YouTube create that fails after a
        discard and reopen writes no error into the new form."""
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        self._hold_youtube_oembed(page)
        page.locator(".prks-kind-toggle__btn[data-kind='video']").click()
        page.locator("#work-video-url").wait_for(state="visible")
        page.fill("#work-video-url", "https://youtu.be/dQw4w9WgXcQ")
        page.locator("#work-title").click()  # blur: details fetch starts
        page.wait_for_function("() => window.__e2eOembedWaiters.length > 0")
        page.evaluate("() => window.__e2eReleaseOembed()")
        page.wait_for_function("() => document.getElementById('work-title').value === 'Late Title'")
        page.evaluate(
            """() => {
                window.__e2eRejectCreate = null;
                window.prksCreateWorkDurably = () => new Promise((_resolve, reject) => {
                    window.__e2eRejectCreate = () => reject(new Error('Enter a valid YouTube URL'));
                });
            }"""
        )
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => typeof window.__e2eRejectCreate === 'function'")
        self._discard_and_reopen(page)
        page.evaluate("() => window.__e2eRejectCreate()")
        page.wait_for_function("() => !document.querySelector('#work-modal [data-prks-create-in-flight]')")
        state = page.evaluate(
            """() => ({
                statusHidden: document.getElementById('upload-status-msg').classList.contains('hidden'),
                urlErrHidden: document.getElementById('work-video-url-error').classList.contains('hidden'),
                btnDisabled: document.getElementById('save-work-btn').disabled,
            })"""
        )
        self.assertEqual(state, {"statusHidden": True, "urlErrHidden": True, "btnDisabled": False})

    def test_older_youtube_details_never_overwrite_a_newer_url(self):
        """Owner review on #151: URL A then URL B in one opening; B's details
        arrive first, A's last. Only B's details may survive."""
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)

        def _stub_youtube(route):
            route.fulfill(status=200, content_type="text/html", body="<html></html>")

        page.route("https://www.youtube.com/embed/**", _stub_youtube)
        self.addCleanup(lambda: page.unroute("https://www.youtube.com/embed/**", _stub_youtube))
        page.evaluate(
            """() => {
                const realFetch = window.fetch;
                window.__e2eOembed = [];
                window.__e2eResolveOembed = (i, title, author) => {
                    const body = JSON.stringify({ title, author_name: author });
                    window.__e2eOembed[i].resolve(
                        new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }));
                };
                window.fetch = (input, init) => {
                    const url = typeof input === 'string' ? input : (input && input.url) || '';
                    if (url.indexOf('youtube.com/oembed') >= 0) {
                        return new Promise((resolve) => { window.__e2eOembed.push({ url, resolve }); });
                    }
                    return realFetch(input, init);
                };
            }"""
        )
        url_a = "https://youtu.be/dQw4w9WgXcQ"
        url_b = "https://youtu.be/9bZkp7q19f0"
        page.locator(".prks-kind-toggle__btn[data-kind='video']").click()
        page.locator("#work-video-url").wait_for(state="visible")
        page.fill("#work-video-url", url_a)
        page.locator("#work-title").click()  # blur: fetch A starts
        page.wait_for_function("() => window.__e2eOembed.length === 1")
        page.fill("#work-video-url", url_b)
        page.locator("#work-title").click()  # blur: fetch B starts
        page.wait_for_function("() => window.__e2eOembed.length === 2")
        page.evaluate("() => window.__e2eResolveOembed(1, 'Title B', 'Channel B')")
        page.wait_for_function("() => document.getElementById('work-title').value === 'Title B'")
        page.evaluate("() => window.__e2eResolveOembed(0, 'Title A', 'Channel A')")
        page.evaluate("() => new Promise((resolve) => { setTimeout(resolve, 300); })")
        state = page.evaluate(
            """() => ({
                title: document.getElementById('work-title').value,
                channel: document.getElementById('work-video-channel').value,
                embed: (document.querySelector('#upload-viewer iframe') || {}).src || '',
            })"""
        )
        self.assertEqual(state, {
            "title": "Title B", "channel": "Channel B", "embed": "https://www.youtube.com/embed/9bZkp7q19f0",
        })

    def test_create_waits_for_an_in_flight_quick_create(self):
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.fill("#work-title", "E2E Quick Create Race")
        # Hold the durable person create so Create is pressed while it is pending.
        page.evaluate(
            """() => {
                const real = window.prksCreatePersonDurably;
                window.__e2eReleasePerson = null;
                window.prksCreatePersonDurably = (fields) => new Promise((resolve, reject) => {
                    window.__e2eReleasePerson = () => real(fields).then(resolve, reject);
                });
            }"""
        )
        page.fill("#upload-person-search", "Zed Quickmade")
        page.locator("#person-results .result-item--create").click()
        page.wait_for_function("() => typeof window.__e2eReleasePerson === 'function'")
        self.assertTrue(page.evaluate("() => document.getElementById('upload-person-search').readOnly"))
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => document.getElementById('save-work-btn').disabled === true")
        self.assertIn("#/folders", page.evaluate("() => location.hash"))
        page.evaluate("() => window.__e2eReleasePerson()")
        work = self._work_detail(page, self._created_work_id(page))
        names = [(r.get("first_name"), r.get("last_name"), r["role_type"]) for r in work["roles"]]
        self.assertEqual(names, [("Zed", "Quickmade", "Author")])

    def test_people_enter_quick_creates_only_without_a_match(self):
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        # A matching person: Enter picks them, never a duplicate.
        page.fill("#upload-person-search", "E2E Auth")
        page.wait_for_selector("#person-results.is-open .result-item--person-pick")
        page.keyboard.press("Enter")
        rows = page.locator("#upload-roles-list .prks-upload-person-row")
        rows.first.wait_for()
        self.assertIn(PERSON_DISPLAY, rows.first.inner_text())
        # Nothing matches: Enter quick-creates the typed person.
        page.fill("#upload-person-search", "Novel Enterperson")
        page.wait_for_selector("#person-results.is-open .result-item--create")
        page.keyboard.press("Enter")
        page.wait_for_function(
            "() => document.querySelectorAll('#upload-roles-list .prks-upload-person-row').length === 2",
            timeout=15000,
        )
        self.assertIn("Novel Enterperson", rows.nth(1).inner_text())

    def test_source_switch_is_a_keyboard_radio_group(self):
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        self.assertEqual(page.get_attribute(".prks-kind-toggle", "role"), "radiogroup")
        self.assertEqual(page.get_attribute("[data-kind='pdf']", "aria-checked"), "true")
        self.assertEqual(page.get_attribute("[data-kind='video']", "tabindex"), "-1")
        page.focus("[data-kind='pdf']")
        page.keyboard.press("ArrowRight")
        page.locator("#work-video-url").wait_for(state="visible")
        self.assertEqual(page.get_attribute("[data-kind='video']", "aria-checked"), "true")
        self.assertEqual(page.evaluate("() => document.activeElement.dataset.kind"), "video")
        page.keyboard.press("Home")
        page.locator("#drop-zone-prompt").wait_for(state="visible")
        self.assertEqual(page.evaluate("() => document.activeElement.dataset.kind"), "pdf")

    def test_a_typed_person_never_picked_blocks_create(self):
        """Like the Folder field, typed People text is a choice not yet made:
        Create refuses it inline instead of silently dropping the person."""
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.fill("#work-title", "E2E Unpicked Person")
        page.fill("#upload-person-search", "Never Picked")
        page.locator("#work-title").click()
        posts = []
        page.on("request", lambda r: posts.append(r.url) if r.method == "POST" and "/api/processing-items" in r.url else None)
        page.locator("#save-work-btn").click()
        page.locator("#upload-people-error", has_text="Pick this person").wait_for()
        self.assertEqual(page.locator("#upload-person-search").get_attribute("aria-invalid"), "true")
        page.wait_for_function(
            "() => document.activeElement && document.activeElement.id === 'upload-person-search'"
        )
        self.assertTrue(page.locator("#work-modal").is_visible())
        self.assertEqual(posts, [])
        # Clearing the field retracts the error and Create goes through.
        page.fill("#upload-person-search", "")
        page.locator("#upload-people-error").wait_for(state="hidden")
        page.locator("#save-work-btn").click()
        work = self._work_detail(page, self._created_work_id(page))
        self.assertEqual(work["title"], "E2E Unpicked Person")
        self.assertEqual(work["roles"], [])

    def test_quick_create_from_a_discarded_form_never_blocks_the_next(self):
        """Codex review on #151: a quick-create left over from a closed form
        neither locks, fills nor refuses the freshly reopened one."""
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        page.evaluate(
            """() => {
                const real = window.prksCreatePersonDurably;
                window.__e2eReleasePerson = null;
                window.prksCreatePersonDurably = (fields) => new Promise((resolve, reject) => {
                    window.__e2eReleasePerson = () => real(fields).then(resolve, reject);
                });
            }"""
        )
        page.fill("#upload-person-search", "Old Leftover")
        page.locator("#person-results .result-item--create").click()
        page.wait_for_function("() => typeof window.__e2eReleasePerson === 'function'")
        page.locator("#work-modal-cancel").click()
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-unsaved-confirm-discard").click()
        page.locator("#work-modal").wait_for(state="hidden")

        self._open_new_file_ready(page)
        self.assertFalse(page.evaluate("() => document.getElementById('upload-person-search').readOnly"))
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.fill("#work-title", "E2E Fresh After Discard")
        page.fill("#upload-person-search", "Fresh Typing")
        # The old create finishes now: the new form's People field is left alone.
        page.evaluate("() => window.__e2eReleasePerson()")
        page.wait_for_function(
            "() => (window.allPersons || []).some((p) => p.last_name === 'Leftover')"
        )
        self.assertEqual(page.locator("#upload-person-search").input_value(), "Fresh Typing")
        self.assertEqual(page.locator("#upload-person-id").input_value(), "")
        self.assertEqual(page.locator("#upload-roles-list .prks-upload-person-row").count(), 0)
        page.fill("#upload-person-search", "")
        page.locator("#save-work-btn").click()
        work = self._work_detail(page, self._created_work_id(page))
        self.assertEqual(work["title"], "E2E Fresh After Discard")
        self.assertEqual(work.get("roles") or [], [])

    def test_discarding_while_people_sync_cancels_the_create(self):
        """Codex review on #151: a create waiting for People to reach the server
        is void once the form is discarded; nothing is posted afterwards."""
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.fill("#work-title", "E2E Discarded While Syncing")
        page.evaluate(
            """() => {
                window.__e2eReleasePeople = null;
                window.prksWaitForPeopleOnServer = () => new Promise((resolve) => {
                    window.__e2eReleasePeople = () => resolve(true);
                });
            }"""
        )
        posts = []
        page.on(
            "request",
            lambda req: posts.append(req.url)
            if req.method == "POST" and "/api/processing-items" in req.url else None,
        )
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => typeof window.__e2eReleasePeople === 'function'")
        page.locator("#work-modal-cancel").click()
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-unsaved-confirm-discard").click()
        page.locator("#work-modal").wait_for(state="hidden")
        hash_before = page.evaluate("() => location.hash")
        page.evaluate("() => window.__e2eReleasePeople()")
        page.wait_for_function("() => !document.querySelector('#work-modal [data-prks-create-in-flight]')")
        self.assertEqual(posts, [])
        self.assertEqual(page.evaluate("() => location.hash"), hash_before)
        titles = page.evaluate(
            """async () => (await (await prksRequest('/api/works')).json()).map((w) => w.title)"""
        )
        self.assertNotIn("E2E Discarded While Syncing", titles)

    def test_create_waits_for_an_in_flight_tag_quick_create(self):
        """Codex review on #151: Ctrl+Enter right after "Create tag" creates the
        Work with that tag, not before the tag is attached."""
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.fill("#work-title", "E2E Tag Race")
        self._open_disclosure(page, "work-upload-more-details")
        page.evaluate(
            """() => {
                const real = window.prksCreateTagDurably;
                window.__e2eReleaseTag = null;
                window.prksCreateTagDurably = (...args) => new Promise((resolve, reject) => {
                    window.__e2eReleaseTag = () => real(...args).then(resolve, reject);
                });
            }"""
        )
        page.locator("#upload-tag-search").click()
        page.keyboard.type("racetag")
        # The row for the full query: Enter on rows still rendering is ignored.
        # Require `.is-open` — Playwright can see clipped rows before keyboard
        # treats the panel as open (same race as folder/person keyboard picks).
        page.locator(
            "#upload-tag-results.is-open .result-item--create", has_text='"racetag"'
        ).wait_for()
        page.keyboard.press("Enter")
        page.wait_for_function("() => typeof window.__e2eReleaseTag === 'function'")
        page.keyboard.press("Control+Enter")
        page.wait_for_function("() => document.getElementById('save-work-btn').disabled === true")
        self.assertNotIn("#/works/", page.evaluate("() => location.hash"))
        # Frozen while it waits: no second quick-create can start that this
        # submit would not wait for (Codex review on #151); Cancel stays live.
        self.assertTrue(page.evaluate(
            "() => document.querySelector('#work-modal .modal-body--scroll').hasAttribute('inert')"))
        self.assertTrue(page.locator("#work-modal-cancel").is_enabled())
        # Hold sync so the Tag's CREATE_TAG reaches the server only when
        # released: the draft that names the Tag must wait for it.
        held = []
        tag_drafts = []

        def hold_sync(route):
            held.append(route)

        def record(request):
            if request.method == "PATCH" and urlparse(request.url).path.startswith("/api/processing-items/"):
                if (request.post_data_json or {}).get("tags"):
                    tag_drafts.append(request.url)

        page.route("**/api/sync/operations", hold_sync)
        page.on("request", record)
        # Count the form reaching its Tag step, so the check below runs
        # after it, not before.
        page.evaluate(
            """() => {
                const real = window.prksWaitForTagsOnServer;
                window.__e2eTagWaits = 0;
                window.prksWaitForTagsOnServer = (...args) => {
                    window.__e2eTagWaits += 1;
                    return real(...args);
                };
            }"""
        )
        try:
            page.evaluate("() => window.__e2eReleaseTag()")
            # The form is at its Tag step while sync is held, so the
            # CREATE_TAG cannot have been acknowledged.
            page.wait_for_function("() => window.__e2eTagWaits >= 1")
            wait_for_async(
                page,
                """() => prksSync.store.listOperations().then(rows => rows.some(
                    r => r && r.operation === 'CREATE_TAG' && r.status !== 'acknowledged'))""",
            )
            self.assertEqual(tag_drafts, [])
        finally:
            for route in held:
                route.continue_()
            page.unroute("**/api/sync/operations", hold_sync)
        work = self._work_detail(page, self._created_work_id(page))
        self.assertEqual([t.get("name") for t in work.get("tags") or []], ["racetag"])
        self.assertEqual(len(tag_drafts), 1)
        page.remove_listener("request", record)

    def test_submit_waiting_on_a_person_never_touches_the_reopened_form(self):
        """Owner review on #151: Create waiting on a Person quick-create, then
        discard and reopen: the old submit leaves the new form alone."""
        server, page, _collector = self._start_app()
        self._open_new_file_ready(page)
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.fill("#work-title", "E2E Old Submit")
        page.evaluate(
            """() => {
                const real = window.prksCreatePersonDurably;
                window.__e2eReleasePerson = null;
                window.prksCreatePersonDurably = (fields) => new Promise((resolve, reject) => {
                    window.__e2eReleasePerson = () => real(fields).then(resolve, reject);
                });
            }"""
        )
        page.fill("#upload-person-search", "Held Person")
        page.locator("#person-results .result-item--create").click()
        page.wait_for_function("() => typeof window.__e2eReleasePerson === 'function'")
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => document.getElementById('save-work-btn').disabled === true")
        page.locator("#work-modal-cancel").click()
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-unsaved-confirm-discard").click()
        page.locator("#work-modal").wait_for(state="hidden")

        self._open_new_file_ready(page)
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.fill("#work-title", "E2E New Form")
        page.evaluate("() => window.__e2eReleasePerson()")
        page.wait_for_function(
            "() => (window.allPersons || []).some((p) => p.last_name === 'Person')"
        )
        state = page.evaluate(
            """() => ({
                peopleErr: document.getElementById('upload-people-error').textContent.trim(),
                statusHidden: document.getElementById('upload-status-msg').classList.contains('hidden'),
                btnDisabled: document.getElementById('save-work-btn').disabled,
                btnText: document.getElementById('save-work-btn').textContent.trim(),
                frozen: document.querySelector('#work-modal .modal-body--scroll').hasAttribute('inert'),
                title: document.getElementById('work-title').value,
            })"""
        )
        self.assertEqual(state, {
            "peopleErr": "", "statusHidden": True, "btnDisabled": False,
            "btnText": "Create File", "frozen": False, "title": "E2E New Form",
        })
        # And the new form creates normally: nothing is left holding Create.
        page.locator("#save-work-btn").click()
        work = self._work_detail(page, self._created_work_id(page))
        self.assertEqual(work["title"], "E2E New Form")
        self.assertEqual(work.get("roles") or [], [])
        titles = page.evaluate(
            """async () => (await (await prksRequest('/api/works')).json()).map((w) => w.title)"""
        )
        self.assertNotIn("E2E Old Submit", titles)

    def test_failed_quick_create_stops_create_instead_of_dropping_the_person(self):
        server, page, collector = self._start_app()
        # The simulated storage failure is logged by the quick-create on purpose.
        self.addCleanup(lambda: collector.console_errors.__setitem__(
            slice(None), [e for e in collector.console_errors if "store unavailable" not in e]))
        self._open_new_file_ready(page)
        page.set_input_files("#work-file", str(MINIMAL_PDF))
        page.locator("#upload-selected-file-name").wait_for(state="visible")
        page.fill("#work-title", "E2E Failed Quick Create")
        page.evaluate(
            """() => {
                window.__e2eFailPerson = null;
                window.prksCreatePersonDurably = () => new Promise((_resolve, reject) => {
                    window.__e2eFailPerson = () => reject(new Error('store unavailable'));
                });
            }"""
        )
        page.fill("#upload-person-search", "Nora Neverstored")
        page.locator("#person-results .result-item--create").click()
        page.wait_for_function("() => typeof window.__e2eFailPerson === 'function'")
        page.locator("#save-work-btn").click()
        page.wait_for_function("() => document.getElementById('save-work-btn').disabled === true")
        page.evaluate("() => window.__e2eFailPerson()")
        page.locator("#prks-modal-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-confirm-ok").click()
        page.locator("#upload-people-error", has_text="file was not created").wait_for()
        page.locator("#upload-status-msg", has_text="Nothing was saved.").wait_for()
        self.assertTrue(page.locator("#work-modal").is_visible())
        self.assertEqual(page.locator("#work-title").input_value(), "E2E Failed Quick Create")
        self.assertIn("#/folders", page.evaluate("() => location.hash"))
        titles = page.evaluate("async () => (await fetchWorks()).map(w => w.title)")
        self.assertNotIn("E2E Failed Quick Create", titles)
        self.assertFalse(page.evaluate("() => document.getElementById('save-work-btn').disabled"))

    def test_short_viewport_scrolls_body_and_keeps_create_visible(self):
        server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 900, "height": 560})
        self._open_new_file_ready(page)
        geo = page.evaluate(
            """() => {
                const body = document.querySelector('#work-modal .modal-body--scroll');
                const btn = document.getElementById('save-work-btn').getBoundingClientRect();
                return {scrollH: body.scrollHeight, clientH: body.clientHeight,
                        btnBottom: btn.bottom, vh: innerHeight,
                        hscroll: document.documentElement.scrollWidth > innerWidth};
            }"""
        )
        self.assertGreater(geo["scrollH"], geo["clientH"], geo)
        self.assertLessEqual(geo["btnBottom"], geo["vh"], geo)
        self.assertFalse(geo["hscroll"], geo)
        page.locator("#upload-person-search").scroll_into_view_if_needed()
        self.assertTrue(page.locator("#save-work-btn").is_visible())


def _open_settings(page):
    page.locator("button.settings-btn").click()
    page.wait_for_selector("#settings-modal:not(.hidden)")


def _settings_nav_orientation_on_open(page, stale_orientation):
    # Force the pre-open attribute stale, then open and inspect in the *same*
    # browser task. The matchMedia 'change' callback cannot rescue a missing
    # synchronous modal-open update between these statements.
    return page.evaluate(
        """stale => {
            const nav = document.getElementById('prks-settings-nav');
            nav.setAttribute('aria-orientation', stale);
            openModal('settings-modal');
            return {
                flex: getComputedStyle(nav).flexDirection,
                aria: nav.getAttribute('aria-orientation'),
                visible: !document.getElementById('settings-modal').classList.contains('hidden')
            };
        }""",
        arg=stale_orientation,
    )


def _wait_settings_nav_orientation(page, orientation, direction):
    # CSS media-query layout can update before the matchMedia change handler
    # updates the ARIA state. Treat both as one observable accessibility
    # contract, not as unrelated instantaneous reads after modal visibility.
    page.wait_for_function(
        """expected => {
            const nav = document.getElementById('prks-settings-nav');
            return nav &&
                getComputedStyle(nav).flexDirection === expected.direction &&
                nav.getAttribute('aria-orientation') === expected.orientation;
        }""",
        arg={"orientation": orientation, "direction": direction},
    )


def _diagnostics_requests(page):
    return [
        r
        for r in page.evaluate(
            "() => performance.getEntriesByType('resource').map(e => e.name)"
        )
        if urlparse(r).path == "/api/diagnostics/performance"
    ]


class SettingsCategoryWorkflowTests(_BrowserE2E):
    def test_click_navigation_switches_categories_and_state_retained(self):
        _server, page, _collector = self._start_app()
        _open_settings(page)
        page.fill("#annotation-author-input", "E2E Author")
        page.locator("#prks-settings-tab-reading").click()
        page.wait_for_selector("#prks-settings-panel-reading:not([hidden])")
        self.assertTrue(page.locator("#prks-settings-panel-general").is_hidden())
        self.assertTrue(page.locator("#prks-setting-force-mobile").is_visible())
        page.locator("#prks-settings-tab-general").click()
        page.wait_for_selector("#prks-settings-panel-general:not([hidden])")
        self.assertEqual(page.locator("#annotation-author-input").input_value(), "E2E Author")

    def test_keyboard_category_navigation(self):
        _server, page, _collector = self._start_app()
        _open_settings(page)
        page.locator("#prks-settings-tab-general").focus()
        page.keyboard.press("ArrowDown")
        self.assertEqual(
            page.evaluate("() => document.activeElement && document.activeElement.id"),
            "prks-settings-tab-account",
        )
        page.wait_for_selector("#prks-settings-panel-account:not([hidden])")
        page.keyboard.press("End")
        self.assertEqual(
            page.evaluate("() => document.activeElement && document.activeElement.id"),
            "prks-settings-tab-deployment",
        )
        page.wait_for_selector("#prks-settings-panel-deployment:not([hidden])")
        page.keyboard.press("Home")
        self.assertEqual(
            page.evaluate("() => document.activeElement && document.activeElement.id"),
            "prks-settings-tab-general",
        )
        page.wait_for_selector("#prks-settings-panel-general:not([hidden])")

    def test_diagnostics_lazy_load_contract(self):
        _server, page, _collector = self._start_app()
        _open_settings(page)
        self.assertEqual(_diagnostics_requests(page), [])
        page.locator("#prks-settings-tab-diagnostics").click()
        page.wait_for_function(
            "() => performance.getEntriesByType('resource').some("
            "e => e.name.indexOf('/api/diagnostics/performance') !== -1)"
        )
        self.assertEqual(len(_diagnostics_requests(page)), 1)
        page.locator("#prks-settings-tab-general").click()
        page.locator("#prks-settings-tab-diagnostics").click()
        page.wait_for_timeout(200)
        self.assertEqual(len(_diagnostics_requests(page)), 1)
        page.locator("#prks-perf-refresh-btn").click()
        page.wait_for_function(
            "() => performance.getEntriesByType('resource').filter("
            "e => e.name.indexOf('/api/diagnostics/performance') !== -1).length >= 2"
        )
        self.assertEqual(len(_diagnostics_requests(page)), 2)

    def test_deployment_settings_are_shown_read_only(self):
        _server, page, _collector = self._start_app()
        _open_settings(page)
        page.locator("#prks-settings-tab-deployment").click()
        page.wait_for_selector("#prks-deployment-settings [data-prks-setting='PRKS_HTTP_THREADS']")
        panel = page.locator("#prks-settings-panel-deployment")
        # The testing database URL is set, and only that it is set shows.
        self.assertIn("(set, hidden)", panel.locator("[data-prks-setting='PRKS_DATABASE_URL']").inner_text())
        self.assertEqual(panel.locator("input, select, textarea").count(), 0)
        self.assertIn("needs a restart", panel.inner_text())

    def test_the_api_reference_renders_under_the_csp(self):
        server, page, _collector = self._start_app()
        _open_settings(page)
        page.locator("#prks-settings-tab-deployment").click()
        link = page.locator("#prks-api-docs-link")
        link.wait_for()
        with page.context.expect_page() as opened:
            link.click()
        tab = opened.value
        tab.wait_for_load_state()
        self.assertEqual(urlparse(tab.url).path, "/api/docs")
        tab.close()
        # The same page, so the collector fails the test on a CSP refusal or an off-site request.
        with page.expect_response(lambda r: urlparse(r.url).path == "/api/openapi.json") as info:
            response = page.goto(server.origin + link.get_attribute("href"))
        self.assertEqual(response.status, 200)
        self.assertEqual(response.headers.get("cache-control"), "no-store")
        self.assertEqual(info.value.status, 200)
        page.locator("#prks-api-docs h3.opblock-tag", has_text="annotations").wait_for()
        self.assertEqual(page.title(), "PRKS API reference")
        # Try it out is offered on reads only: a mutation needs the Library epoch header.
        read = page.locator("#prks-api-docs .opblock-get").first
        read.locator(".opblock-summary").click()
        read.locator(".try-out__btn").wait_for()
        write = page.locator("#prks-api-docs .opblock-post").first
        write.locator(".opblock-summary").click()
        write.locator(".opblock-section-header").first.wait_for()
        self.assertEqual(write.locator(".try-out__btn").count(), 0)
        toggle = page.locator("#prks-api-docs .json-schema-2020-12-accordion").first
        toggle.scroll_into_view_if_needed()
        toggle.focus()
        page.keyboard.press("Shift+Tab")
        page.keyboard.press("Tab")
        ring = toggle.evaluate(
            "e => { const s = getComputedStyle(e); return [s.outlineStyle, s.outlineWidth, s.outlineColor]; }")
        self.assertEqual(ring, ["solid", "2px", "rgb(109, 108, 247)"])

    def test_storage_status_is_shown_read_only(self):
        server, page, _collector = self._start_app()
        _open_settings(page)
        with page.expect_response(lambda r: urlparse(r.url).path == "/api/storage-status") as info:
            page.locator("#prks-settings-tab-storage").click()
        self.assertEqual(info.value.status, 200)
        self.assertEqual(info.value.headers.get("cache-control"), "no-store")
        panel = page.locator("#prks-settings-panel-storage")
        panel.locator("[data-prks-storage='files']").wait_for()
        self.assertIn(os.path.realpath(server.storage_root), panel.locator("[data-prks-storage='files']").inner_text())
        self.assertIn("PostgreSQL", panel.locator("[data-prks-storage='database']").inner_text())
        self.assertRegex(panel.locator("[data-prks-storage='storage_root_id']").inner_text(), r"SR-[0-9a-f]{32}")
        self.assertEqual(panel.locator("[data-prks-storage='missing'] dd").inner_text(), "0")
        self.assertEqual(panel.locator("input, select, textarea").count(), 0)

    def test_diagnostics_table_remains_usable(self):
        _server, page, _collector = self._start_app()
        _open_settings(page)
        page.locator("#prks-settings-tab-diagnostics").click()
        page.wait_for_selector("#prks-perf-summary")
        self.assertTrue(page.locator("#prks-perf-routes").is_visible())
        self.assertTrue(page.locator("#prks-perf-client").is_visible())
        self.assertTrue(page.locator("#prks-perf-refresh-btn").is_visible())
        self.assertTrue(page.locator("#prks-perf-reset-btn").is_visible())
        self.assertTrue(page.locator("#prks-perf-copy-btn").is_visible())

    def test_export_summary_updates_with_toggle_state(self):
        _server, page, _collector = self._start_app()
        _open_settings(page)
        page.locator("#prks-settings-tab-export").click()
        page.set_viewport_size({"width": 320, "height": 720})
        fields = page.locator("#prks-bibtex-export-fields")
        switches = fields.get_by_role("switch")
        switches.first.click(trial=True)
        total = switches.count()
        self.assertTrue(fields.evaluate("""group => {
            const buttons = [...group.querySelectorAll('button[role=switch]')]
            const columns = new Set(buttons.map(b => b.offsetLeft))
            return columns.size === 2 && group.scrollWidth <= group.clientWidth &&
                buttons.every(b => b.offsetHeight >= 44 && b.scrollWidth <= b.clientWidth)
        }"""))
        summary_before = page.locator("#prks-bibtex-export-summary").inner_text()
        self.assertIn(f"of {total} fields included", summary_before)
        switches.first.locator(".prks-setting-row__label").click()
        page.wait_for_function(
            "total => document.getElementById('prks-bibtex-export-summary').textContent"
            ".indexOf((total - 1) + ' of ' + total) !== -1",
            arg=total,
        )
        switches.first.press("Space")
        self.assertEqual(page.locator("#prks-bibtex-export-summary").inner_text(), summary_before)

    def test_device_local_setting_persists_across_reload(self):
        _server, page, _collector = self._start_app()
        _open_settings(page)
        before = page.evaluate(
            "() => document.getElementById('prks-setting-ui-hints').getAttribute('aria-checked')"
        )
        page.locator("#prks-setting-ui-hints").click()
        after_click = page.evaluate(
            "() => document.getElementById('prks-setting-ui-hints').getAttribute('aria-checked')"
        )
        self.assertNotEqual(before, after_click)
        page.reload(wait_until="domcontentloaded")
        _open_settings(page)
        page.wait_for_selector("#prks-settings-panel-general:not([hidden])")
        after_reload = page.evaluate(
            "() => document.getElementById('prks-setting-ui-hints').getAttribute('aria-checked')"
        )
        self.assertEqual(after_reload, after_click)

    def test_library_wide_setting_persists_via_server(self):
        _server, page, _collector = self._start_app()
        _open_settings(page)
        # The field saves after a debounce; wait for that PATCH to answer
        # rather than guessing how long the debounce and the request take.
        with page.expect_response(
            lambda r: (
                r.request.method == "PATCH" and urlparse(r.url).path == "/api/settings"
            ),
        ) as saved:
            page.fill("#annotation-author-input", "Persisted Author")
        self.assertTrue(saved.value.ok)
        page.wait_for_function(
            """() => window.__prksAnnotationAuthor === 'Persisted Author'"""
        )
        server_value = page.evaluate(
            """async () => {
                const res = await prksRequest('/api/settings');
                const data = await res.json();
                return data.annotation_author;
            }"""
        )
        self.assertEqual(server_value, "Persisted Author")
        page.reload(wait_until="domcontentloaded")
        _open_settings(page)
        page.wait_for_selector("#prks-settings-panel-general:not([hidden])")
        self.assertEqual(
            page.locator("#annotation-author-input").input_value(), "Persisted Author"
        )

    def test_reopening_settings_in_same_session_returns_to_last_category(self):
        _server, page, _collector = self._start_app()
        _open_settings(page)
        page.locator("#prks-settings-tab-backup").click()
        page.wait_for_selector("#prks-settings-panel-backup:not([hidden])")
        page.locator("#settings-modal .close-btn").click()
        page.locator("#settings-modal").wait_for(state="hidden")
        _open_settings(page)
        page.wait_for_selector("#prks-settings-panel-backup:not([hidden])")

    def test_close_restores_focus_to_launcher_not_category_tab(self):
        _server, page, _collector = self._start_app()
        _open_settings(page)
        page.locator("#prks-settings-tab-backup").click()
        page.wait_for_selector("#prks-settings-panel-backup:not([hidden])")
        page.locator("#settings-modal .close-btn").click()
        page.locator("#settings-modal").wait_for(state="hidden")
        self.assertEqual(
            page.evaluate(
                "() => document.activeElement && document.activeElement.className"
            ),
            "prks-icon-btn prks-icon-btn--ghost settings-btn",
        )

    def test_responsive_narrow_category_strip(self):
        _server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 420, "height": 800})
        state = _settings_nav_orientation_on_open(page, "vertical")
        self.assertEqual(state, {"flex": "row", "aria": "horizontal", "visible": True})
        page.locator("#prks-settings-tab-reading").click()
        page.wait_for_selector("#prks-settings-panel-reading:not([hidden])")
        overflow = page.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth")
        self.assertFalse(overflow)
        active_visible = page.evaluate(
            """() => {
                const nav = document.getElementById('prks-settings-nav');
                const tab = document.getElementById('prks-settings-tab-reading');
                const navRect = nav.getBoundingClientRect();
                const tabRect = tab.getBoundingClientRect();
                return tabRect.left >= navRect.left - 1 && tabRect.right <= navRect.right + 1;
            }"""
        )
        self.assertTrue(active_visible)

    def test_desktop_category_layout_two_columns(self):
        _server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1280, "height": 800})
        state = _settings_nav_orientation_on_open(page, "horizontal")
        self.assertEqual(state, {"flex": "column", "aria": "vertical", "visible": True})
        workspace_display = page.evaluate(
            "() => getComputedStyle(document.getElementById('prks-settings-nav').parentElement).display"
        )
        self.assertEqual(workspace_display, "flex")

    def test_nav_orientation_updates_on_runtime_viewport_transition(self):
        _server, page, _collector = self._start_app()
        page.set_viewport_size({"width": 1280, "height": 800})
        _open_settings(page)
        _wait_settings_nav_orientation(page, "vertical", "column")
        page.set_viewport_size({"width": 420, "height": 800})
        _wait_settings_nav_orientation(page, "horizontal", "row")
        page.set_viewport_size({"width": 1280, "height": 800})
        _wait_settings_nav_orientation(page, "vertical", "column")
