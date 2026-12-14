"""Structural + Node regressions for Saved Views."""
import os
import re
import unittest

from tests.english_messages import with_english

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_INDEX = os.path.join(_FRONTEND, "index.html")
_APP = os.path.join(_FRONTEND, "js", "app.js")
_ROUTE_MODEL = os.path.join(_PROJECT_DIR, "frontend-app", "src", "routing", "route-model.ts")
_SV = os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "saved-views", "SavedViewForm.vue")
_SV_EDITOR = os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "saved-views", "editor.ts")
_CREATE_HOST = os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "create-forms", "CreateFormsHost.vue")
_SEARCH = os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "search", "SearchRoute.vue")
_SEARCH_INTENTS = os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "search", "intents.ts")
_SV_DETAIL = os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "saved-views", "SavedViewDetailRoute.vue")
_SV_INDEX = os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "saved-views", "SavedViewsIndexRoute.vue")
_SV_INTENTS = os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "saved-views", "intents.ts")
_SV_PROJECTION = os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "saved-views", "projection.ts")
_CODEC = os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "search", "codec.ts")
_CODEC_JS = os.path.join(_FRONTEND, "js", "search-query-codec.js")
_PALETTE = os.path.join(_FRONTEND, "js", "command-palette.js")
_SW = os.path.join(_FRONTEND, "sw.js")
_MAIN = os.path.join(_PROJECT_DIR, "frontend-app", "src", "main.ts")
_TAB_CONTEXT = os.path.join(_FRONTEND, "js", "tab-context.js")
_API = os.path.join(_FRONTEND, "js", "api.js")
_WIKI_USER = os.path.join(_PROJECT_DIR, "docs", "wiki", "User-Guide.md")
_AGENTS = os.path.join(_PROJECT_DIR, "frontend", "AGENTS.md")


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        text = fh.read()
    return with_english(text) if "frontend-app" in path else text


class FrontendSavedViewsTests(unittest.TestCase):
    def test_module_and_chrome(self):
        html = _read(_INDEX)
        catalog = (_read(os.path.join(_PROJECT_DIR, "frontend-app", "src", "app-shell", "catalog.ts")))
        sidebar = _read(os.path.join(_PROJECT_DIR, "frontend-app", "src", "app-shell", "SidebarNav.vue"))
        self.assertNotIn('/js/saved-views.js', html)
        self.assertFalse(os.path.exists(os.path.join(_FRONTEND, "js", "saved-views.js")))
        self.assertIn("href: '#/views'", catalog)
        self.assertIn("labelKey: 'Saved Views'", catalog)
        self.assertIn("LIBRARY_LINKS", sidebar)
        self.assertLess(catalog.find("href: '#/recent'"), catalog.find("href: '#/views'"))
        self.assertEqual(catalog.count("href: '#/views'"), 1)
        self.assertNotIn('id="saved-view-modal"', html)
        self.assertIn('<ModalDialog id="saved-view-modal" :title="savedViewTitle">', _read(_CREATE_HOST))
        app = _read(_APP)
        self.assertIn("saved-views", app)
        self.assertIn("saved-view-detail", app)
        self.assertIn("fetchSearch(", app)
        self.assertNotIn("/api/saved-views/:id/results", app)
        model = _read(_ROUTE_MODEL)
        self.assertIn("'saved-views'", model)
        self.assertIn("'saved-view-detail'", model)
        self.assertIn("#/views", model)
        search = (_read(_SEARCH))
        self.assertIn("prks-save-view-btn", search)
        self.assertIn("Save View", search)
        api = _read(_API)
        for name in ("fetchSavedViews", "fetchSavedView", "createSavedView", "updateSavedView",
                     "deleteSavedView", "prksGuardSavedViewMutation", "saved-views.fetch", "/api/saved-views"):
            self.assertNotIn(name, api)
        src = _read(_SV) + _read(_SV_EDITOR)
        self.assertIn("definitionFromRoute(parseRoute(hash))", src)
        self.assertNotIn("function prksSearchDefinitionFromRoute", src)
        self.assertNotIn("function prksSearchHashFromDefinition", src)
        self.assertNotIn("saved_view_works", src)
        self.assertNotIn(":id/results", src)

    def test_search_and_saved_view_detail_share_one_result_read(self):
        """Search and Saved View detail run one coordinator read and one Vue
        result collection. The replaced painters are gone."""
        html = _read(_INDEX)
        self.assertNotIn("/js/components/search.js", html)
        self.assertFalse(os.path.exists(os.path.join(_FRONTEND, "js", "components", "search.js")))
        app = _read(_APP)
        self.assertIn("async function prksEffectiveSearchResults(", app)
        for marker in ("case 'search': {", "case 'saved-view-detail': {"):
            at = app.index(marker)
            body = app[at: at + 2400]
            self.assertIn("prksEffectiveSearchResults(", body, marker)
            self.assertNotIn("await fetchSearch(", body, marker)
        self.assertIn("ctx.setEntity('savedView'", app)
        self.assertNotIn("currentSavedView", app)
        self.assertNotIn("currentSavedView", _read(_TAB_CONTEXT))
        for name in ("renderSearch(", "renderSavedViewDetail", "renderSavedViewNotFound"):
            self.assertNotIn(name, app)
        src = _read(_SV) + _read(_SV_EDITOR)
        for name in ("function renderSavedViewDetail", "function renderSavedViewNotFound",
                     "prksSearchResultCardsHtml", "__prksCurrentSavedView"):
            self.assertNotIn(name, src)
        self.assertNotIn("prksDeleteSavedViewFromDetail", src)
        detail = _read(_SV_DETAIL)
        search = (_read(_SEARCH))
        for vue in (detail, search):
            self.assertIn("SearchResultsCollection", vue)
        self.assertNotIn("prksDeleteSavedViewFromDetail", _read(_SV_INTENTS))
        self.assertIn("records.remove(viewId)", _read(_SV_INTENTS))
        intents = _read(_SEARCH_INTENTS)
        self.assertIn("hashFromDefinition", intents)
        self.assertNotIn("window.prksSearchHashFromDefinition", intents)
        detail = _read(_SV_DETAIL)
        self.assertIn("Delete Saved View", detail)
        self.assertIn('variant="danger"', detail)
        self.assertIn("Deleting…", detail)
        self.assertIn("work-html-slot", detail)
        self.assertNotIn('style="display: contents"', detail)
        self.assertNotIn('style="display: contents"', search)
        self.assertIn("work-html-slot", search)
        self.assertIn("confirmLabel: t('Delete Saved View')", _read(_SV_INTENTS))
        self.assertIn("data-sv-delete-error", detail)
        self.assertIn("data-prks-saved-view-load-error", detail)
        policy = _read(os.path.join(_PROJECT_DIR, "tests", "e2e", "policy.py"))
        self.assertNotIn("frontend/js/components/search.js", policy)

    def test_saved_views_index_is_a_vue_surface(self):
        """The index is the Vue list and reads its own records. The replaced
        painter and its edit/delete helpers are gone. Delete refreshes through
        the shared list query."""
        app = _read(_APP)
        self.assertNotIn("function prksPresentVueSavedViewsIndex(", app)
        case_at = app.index("case 'saved-views': {")
        case_body = app[case_at: app.index("case 'saved-view-detail': {")]
        self.assertIn("prksOfflineRenderUnavailable(", case_body)
        self.assertIn("prksPresentVueRoute(ctx, contentDiv, 'saved-views'", case_body)
        self.assertNotIn("await ", case_body)
        self.assertNotIn("views:", case_body)
        detail_at = app.index("case 'saved-view-detail': {")
        detail_body = app[detail_at: detail_at + 2400]
        self.assertIn("window.prksSavedViewRecords.get(viewId, routeSignal)", detail_body)
        self.assertIn("availability: 'error'", detail_body)
        detail_case = app[detail_at: app.index("case 'progress': {", detail_at)]
        follow_at = detail_case.index("prksFollowSavedViewDetail(ctx, route, view, routeSignal, stale);")
        self.assertLess(follow_at, detail_case.index("prksEffectiveSearchResults("))
        helper_at = app.index("function prksFollowSavedViewDetail(")
        helper = app[helper_at: app.index("\n}\n", helper_at)]
        self.assertIn("window.prksSavedViewRecords.follow(view, routeSignal,", helper)
        self.assertIn("prksRenderTabRoute(ctx, route.canonicalHash)", helper)
        self.assertNotIn("leaveApproved", helper)
        self.assertNotIn("renderSavedViewsIndex", app)
        src = _read(_SV) + _read(_SV_EDITOR)
        for name in (
            "function renderSavedViewsIndex",
            "function bindIndexActions",
            "function openEditById",
            "function confirmDelete",
            "prksOpenSavedViewIndexEdit",
        ):
            self.assertNotIn(name, src)
        self.assertNotIn("prksDeleteSavedViewFromIndex", src)
        self.assertNotIn("prksCurrentCanonicalHash", src)
        self.assertIn("window.prksSavedViewRecords", src)
        self.assertIn("records.create(", src)
        self.assertIn("records.update(", src)
        for name in ("window.createSavedView", "window.updateSavedView", "window.deleteSavedView"):
            self.assertNotIn(name, src)
        palette = _read(_PALETTE)
        self.assertIn("records: 'prksSavedViewRecords'", palette)
        self.assertNotIn("fetchSavedViews", palette)
        index = _read(_SV_INDEX)
        self.assertIn("saved-views-page", index)
        self.assertIn("SAVED_VIEWS_EMPTY", index)
        self.assertIn("useSavedViewsList", index)
        self.assertIn("data-saved-views-load-error", index)
        self.assertIn("data-saved-views-refresh-error", index)
        self.assertIn("work-html-slot", index)
        self.assertNotIn('style="display: contents"', index)
        self.assertIn("PrksInlineMessage", index)
        self.assertIn('tone="error"', index)
        message = _read(os.path.join(_PROJECT_DIR, "frontend-app", "src", "components", "PrksInlineMessage.vue"))
        self.assertIn("prks-inline-message--error", message)
        self.assertIn("data-sv-index-error", index)
        self.assertIn('variant="quiet-danger"', index)
        self.assertIn('busy-label="Deleting…"', index)
        self.assertIn("usePendingAction", index)
        projection = _read(_SV_PROJECTION)
        self.assertIn("No Saved Views yet.", projection)
        self.assertIn("removeFromIndex", _read(_SV_INTENTS))
        self.assertIn("summaryText", projection)
        self.assertNotIn("window.prksSearchSummaryText", projection)
        sv_dir = os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "saved-views")
        for name in os.listdir(sv_dir):
            if name.endswith(".test.ts"):
                continue
            text = _read(os.path.join(sv_dir, name))
            self.assertIsNone(re.search(r"(?<![A-Za-z])fetch\(", text), name)
            self.assertNotIn("'/api/", text, name)
            self.assertNotIn("['saved-views'", text, name)
        records = _read(os.path.join(sv_dir, "records.ts"))
        self.assertIn("prksQueryKeys.savedViews.all()", records)
        self.assertIn("new MutationObserver(", records)
        agents = _read(_AGENTS)
        self.assertIn("window.prksSavedViewRecords", agents)
        self.assertFalse(os.path.exists(os.path.join(_PROJECT_DIR, "frontend", "js", "saved-views.js")))
        js_root = os.path.join(_PROJECT_DIR, "frontend", "js")
        js_files = [
            os.path.join(dirpath, f)
            for dirpath, _dirs, files in os.walk(js_root)
            for f in files
            if f.endswith(".js")
        ]
        self.assertTrue(js_files)
        for name in ("renderSavedViewsIndex", "bindIndexActions", "openEditById", "renderSavedViewDetail"):
            for path in js_files:
                with self.subTest(removed=name, file=os.path.relpath(path, js_root)):
                    self.assertNotIn(name, _read(path))

    def test_search_query_codec_has_one_owner(self):
        """The query codec is the typed module. Legacy JS keeps one bridge."""
        html = _read(_INDEX)
        codec_at = html.find('src="/js/search-query-codec.js"')
        pal_at = html.find('src="/js/command-palette.js"')
        app_at = html.find('src="/js/app.js"')
        vue_at = html.find('src="/vue/prks-vue.js"')
        self.assertGreater(codec_at, 0)
        self.assertLess(codec_at, pal_at)
        self.assertLess(pal_at, app_at)
        self.assertLess(app_at, vue_at)
        sw = _read(_SW)
        self.assertIn("'/js/search-query-codec.js'", sw)
        self.assertNotIn("'/js/saved-views.js'", sw)
        codec = _read(_CODEC)
        self.assertIn("This search combination cannot be saved as a view.", codec)
        self.assertIn("function definitionFromRoute", codec)
        self.assertIn("function hashFromDefinition", codec)
        self.assertIn("function optionsFromDefinition", codec)
        self.assertIn("function summaryText", codec)
        self.assertNotIn("prksParseRoute(", codec)
        saved = _read(_SV) + _read(_SV_EDITOR)
        app = _read(_APP)
        palette = _read(_PALETTE)
        intents = _read(_SEARCH_INTENTS)
        projection = _read(_SV_PROJECTION)
        main = _read(_MAIN)
        for name in (
            "function prksSearchDefinitionFromRoute",
            "function prksSearchHashFromDefinition",
            "function prksSearchOptionsFromDefinition",
            "function prksSearchSummaryText",
            "window.prksSearchDefinitionFromRoute",
            "window.prksSearchHashFromDefinition",
            "window.prksSearchOptionsFromDefinition",
            "window.prksSearchSummaryText",
        ):
            for label, text in (
                ("SavedViewForm.vue", saved),
                ("app.js", app),
                ("command-palette.js", palette),
                ("intents.ts", intents),
                ("projection.ts", projection),
                ("main.ts", main),
            ):
                self.assertNotIn(name, text, label)
        self.assertNotIn("prksSearchQueryCodec", saved)
        self.assertIn("from '../search/codec'", saved)
        self.assertIn("from '../../routing/route-model'", saved)
        self.assertNotIn("prksSearchDefinitionFromRoute:", saved)
        self.assertIn("prksSearchQueryCodec.optionsFromDefinition", app)
        self.assertIn("prksSearchQueryCodec.hashFromDefinition", app)
        self.assertIn("root.prksSearchQueryCodec", palette)
        self.assertIn("codec.hashFromDefinition", palette)
        self.assertNotIn("new URLSearchParams", palette)
        self.assertIn("prksSearchQueryCodec.definitionFromRoute", palette)
        self.assertIn("from './codec'", intents)
        self.assertIn("from '../search/codec'", projection)
        self.assertNotIn("codec-browser-entry", main)
        self.assertTrue(os.path.isfile(_CODEC_JS))
        built = _read(_CODEC_JS)
        self.assertIn("var prksSearchQueryCodec", built)
        self.assertNotIn("function prksSearchHashFromDefinition", built)

    def test_docs(self):
        wiki = _read(_WIKI_USER)
        agents = _read(_AGENTS)
        self.assertIn("## Saved Views", wiki)
        self.assertIn("Save View", wiki)
        self.assertIn("search definition", wiki.lower())
        self.assertIn("Saved Views store search definitions", agents)
        self.assertIn("never cached work membership", agents)

    def test_dialog_is_the_vue_form(self):
        """The Saved View dialog is Vue: ModalHost renders its shell, whose
        heading reads the form's exposed title. The form installs the openers
        (#1036)."""
        html = _read(_INDEX)
        self.assertNotIn('id="saved-view-modal"', html)
        self.assertNotIn('id="saved-view-name"', html)
        host = _read(_CREATE_HOST)
        self.assertIn('<ModalDialog id="saved-view-modal" :title="savedViewTitle">', host)
        self.assertIn("savedViewRef.value?.title", host)
        form = _read(_SV)
        self.assertNotIn("<Teleport", form)
        self.assertIn("useDialogLifecycle({ focusInitial, closed: dialogClosed })", form)
        self.assertIn("defineExpose({ title })", form)
        for name in (
            "window.prksOpenSavedViewModal = openWith",
            "window.prksOpenSavedViewModalFromCurrentSearch = openFromSearch",
            "window.prksOpenSavedViewModalForCurrentView = openForCurrentView",
            "SAVED_VIEW_OFFLINE_MESSAGE",
            "prksAlertDialog",
        ):
            self.assertIn(name, form)
        self.assertNotIn("prksInitSavedViews", _read(_APP))
        self.assertFalse(os.path.exists(os.path.join(_PROJECT_DIR, "tests", "browser", "run_saved_views_selftest.js")))


if __name__ == "__main__":
    unittest.main()
