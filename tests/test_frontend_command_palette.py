"""Structural + Node regressions for the command palette and simplified chrome."""
import os
import shutil
import subprocess
import unittest

from tests.english_messages import with_english

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_INDEX = os.path.join(_FRONTEND, "index.html")
_APP = os.path.join(_FRONTEND, "js", "app.js")
_NAV = os.path.join(_FRONTEND, "js", "navigation.js")
_PALETTE = os.path.join(_FRONTEND, "js", "command-palette.js")
_PALETTE_VUE = os.path.join(
    _PROJECT_DIR, "frontend-app", "src", "palette", "CommandPalette.vue"
)
_CSS = os.path.join(_FRONTEND, "css", "style.css")
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_command_palette_selftest.js")
_WIKI_USER = os.path.join(_PROJECT_DIR, "docs", "wiki", "User-Guide.md")
_AGENTS = os.path.join(_PROJECT_DIR, "frontend", "AGENTS.md")


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class FrontendCommandPaletteTests(unittest.TestCase):
    def test_palette_module_loads_before_app(self):
        html = _read(_INDEX)
        pal_at = html.find('src="/js/command-palette.js"')
        app_at = html.find('src="/js/app.js"')
        sel_at = html.find('src="/js/work-selection.js"')
        codec_at = html.find('src="/js/search-query-codec.js"')
        self.assertNotEqual(pal_at, -1)
        self.assertNotEqual(app_at, -1)
        self.assertNotEqual(codec_at, -1)
        self.assertLess(sel_at, codec_at)
        self.assertLess(codec_at, pal_at)
        self.assertLess(pal_at, app_at)
        self.assertTrue(os.path.isfile(_PALETTE))

    def test_old_sidebar_search_removed(self):
        html = _read(_INDEX)
        app = _read(_APP)
        self.assertNotIn('id="global-search"', html)
        self.assertNotIn("id=\"prks-global-search-mode\"", html)
        self.assertNotIn("id=\"prks-global-search-run\"", html)
        self.assertNotIn("id=\"prks-global-search\"", html)
        self.assertNotIn("function initSearch(", app)
        self.assertNotIn("prks.search.mode", app)

    def test_ribbon_is_launcher_new_file_and_create_menu(self):
        html = _read(_INDEX)
        ribbon = with_english(_read(os.path.join(_PROJECT_DIR, "frontend-app", "src", "app-shell", "TopRibbon.vue")))
        actions = _read(os.path.join(_PROJECT_DIR, "frontend-app", "src", "app-shell", "chrome.ts"))
        self.assertIn('id="prks-top-ribbon"', html)
        self.assertNotIn('src="/js/ribbon-create.js"', html)
        self.assertIn('id="prks-command-palette-launch"', ribbon)
        self.assertIn("Search or jump", ribbon)
        self.assertIn('id="prks-ribbon-create"', ribbon)
        self.assertIn('id="prks-ribbon-new-file"', ribbon)
        self.assertIn("openModal?.('work-modal', { returnFocus:", ribbon)
        self.assertIn('id="prks-ribbon-new-more"', ribbon)
        self.assertIn("<DropdownMenuTrigger as-child>", ribbon)
        center = ribbon.split("top-ribbon__center", 1)[1].split("top-ribbon__right", 1)[0]
        self.assertNotIn("New…", center)
        self.assertIn("New File", center)
        self.assertEqual(center.count('id="prks-ribbon-new-file"'), 1)
        self.assertEqual(center.count('id="prks-ribbon-new-more"'), 1)
        self.assertNotIn("Link Person to Work", center)
        self.assertNotIn("folder-modal", center)
        self.assertNotIn("person-modal", center)
        self.assertNotIn("group-modal", center)
        self.assertIn("modalId: 'folder-modal'", actions)
        self.assertIn("modalId: 'person-modal'", actions)
        self.assertIn("modalId: 'group-modal'", actions)
        self.assertIn('id="prks-mobile-nav-btn"', ribbon)
        self.assertIn('id="prks-mobile-details-btn"', ribbon)
        self.assertIn('<ModalDialog id="role-modal" dialog-class="modal--create-record" body-class="modal-body--scroll" title-icon="link" title="Link Person to Work" with-footer>', with_english(_read(os.path.join(
            _PROJECT_DIR, "frontend-app", "src", "features", "create-forms", "CreateFormsHost.vue"))))
        self.assertIn("work-link-person-btn", _read(os.path.join(_FRONTEND, "js", "ui.js")))
        self.assertIn('src="/js/command-palette.js"', html)

    def test_people_and_progress_disclosures(self):
        html = with_english(_read(os.path.join(_PROJECT_DIR, "frontend-app", "src", "app-shell", "SidebarNav.vue")))
        catalog = with_english(_read(os.path.join(_PROJECT_DIR, "frontend-app", "src", "app-shell", "catalog.ts")))
        nav = _read(_NAV)
        src = _read(_PALETTE)
        self.assertIn('data-nav-disclosure="people"', html)
        self.assertIn('data-nav-disclosure-toggle="people"', html)
        self.assertIn('id="prks-nav-people-children"', html)
        self.assertIn('aria-controls="prks-nav-people-children"', html)
        self.assertIn('data-nav-disclosure="progress"', html)
        self.assertIn('id="prks-nav-progress-children"', html)
        self.assertIn("prks.nav.peopleExpanded", nav)
        self.assertIn("prks.nav.progressExpanded", nav)
        self.assertIn("prks.nav.researchExpanded", nav)
        self.assertIn('data-nav-disclosure="research"', html)
        self.assertIn('id="prks-nav-research-children"', html)
        self.assertIn("navigate-concepts", src)
        self.assertIn("prksSyncNavDisclosures", nav)
        self.assertIn("prksNoteShellChrome", nav)
        self.assertNotIn("prksInitNavDisclosures", nav)
        self.assertIn("labelKey: 'Folders'", catalog)
        self.assertIn("Organize", html)
        self.assertNotIn("All Folders", html)
        self.assertNotIn("All tags", html)

    def test_palette_allowlist_and_no_backend_api(self):
        src = with_english(_read(_PALETTE))
        self.assertIn("prksNavigate", src)
        self.assertIn("prksOpenCommandPalette", src)
        self.assertIn("Open in split view", src)
        self.assertIn("prksWorkspaceTileTab", src)
        self.assertIn("prksWorkspaceFindTabByRoute", src)
        self.assertIn("splitPaletteEmptyMessage", src)
        self.assertIn("findMatchedNonTileableDestination", src)
        self.assertIn("can’t open in split view", src)
        self.assertIn("detail page that supports split", src)
        self.assertIn("No matching pages that can open in split view", src)
        # Greptile P2: weak/short queries must not name a blocked destination.
        self.assertIn("score >= 600", src)
        self.assertIn("q.length < 3", src)
        self.assertNotIn("innerHTML", src)
        self.assertNotIn("setHidden(parts.status", src)
        self.assertIn("prksCommandPaletteView", src)
        self.assertIn("prksCommandPaletteSubscribe", src)
        vue = _read(_PALETTE_VUE)
        self.assertIn('id="prks-command-palette"', vue)
        self.assertIn('id="prks-command-palette-status"', vue)
        self.assertIn('aria-live="polite"', vue)
        self.assertIn('role="listbox"', vue)
        self.assertIn('role="option"', vue)
        self.assertNotIn("prks-command-palette-launch", vue)
        css = _read(_CSS)
        self.assertIn(".prks-command-palette__status:empty", css)
        self.assertNotIn(".prks-command-palette__status[hidden]", css)
        # Loading must win over split empty guidance while catalog fetch is in flight.
        loading_idx = src.index("return T('Searching library…')")
        split_empty_idx = src.index("return splitPaletteEmptyMessage()")
        self.assertLess(loading_idx, split_empty_idx)
        self.assertNotIn("emptyGuidanceHtml", src)
        self.assertNotIn("PRKS_TILE_ROUTE_NAMES", src)
        self.assertNotIn("eval(", src)
        self.assertNotIn("new Function", src)
        self.assertNotIn("window[", src)
        self.assertNotIn("/api/command-palette", src)
        self.assertNotIn("/api/quick-open", src)
        self.assertNotIn("Fuse.js", src)
        self.assertNotIn("MiniSearch", src)
        self.assertNotIn("localStorage.setItem", src)
        self.assertIn("prksSearchQueryCodec", src)
        self.assertNotIn("new URLSearchParams", src)
        self.assertNotIn("prksNavigate(hash, { replace: true })", src)
        self.assertNotIn("prksNavigate(cmd.hash, { replace: true })", src)

    def test_docs(self):
        wiki = _read(_WIKI_USER)
        agents = _read(_AGENTS)
        self.assertIn("## Command palette", wiki)
        self.assertIn("Ctrl+K", wiki)
        self.assertIn("command palette", agents.lower())
        self.assertIn("prksNavigate()", agents)
        self.assertIn("ephemeral", agents.lower())

    def test_css_has_palette_and_disclosure(self):
        css = _read(_CSS)
        self.assertIn("#prks-command-palette", css)
        self.assertIn(".nav-disclosure__toggle", css)
        self.assertIn(".prks-palette-launch", css)
        self.assertNotIn(".prks-global-search__chip", css)

    def test_palette_follows_the_shared_keyboard_viewport(self):
        app = _read(_APP)
        self.assertIn("classList.toggle('prks-reduced-dialog-viewport', !!reduced)", app)
        css = _read(_CSS)
        rule = css[css.index(".prks-reduced-dialog-viewport #prks-command-palette {"):]
        rule = rule[: rule.index("}")]
        self.assertIn("top: var(--prks-dialog-top);", rule)
        self.assertIn("height: var(--prks-dialog-height);", rule)
        self.assertNotIn("visualViewport", _read(_PALETTE_VUE))

    def test_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for command-palette tests"
        proc = subprocess.run(
            [node, _RUNNER],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn("passed", proc.stdout)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)


if __name__ == "__main__":
    unittest.main()
