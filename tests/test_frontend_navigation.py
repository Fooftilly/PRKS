"""Structural + Node regressions for hash-route navigation."""
import os
import shutil
import subprocess
import unittest

from tests.english_messages import with_english

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_INDEX = os.path.join(_FRONTEND, "index.html")
_SIDEBAR = os.path.join(_PROJECT_DIR, "frontend-app", "src", "app-shell", "SidebarNav.vue")
_NAV = os.path.join(_FRONTEND, "js", "navigation.js")
_APP = os.path.join(_FRONTEND, "js", "app.js")
_SELFTEST = os.path.join(_PROJECT_DIR, "tests", "browser", "navigation_selftest.js")
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_navigation_selftest.js")
_MISSING_LEAVE_RUNNER = os.path.join(
    _PROJECT_DIR, "tests", "browser", "run_missing_tab_leave_selftest.js"
)
_BACK_LOCALE_RUNNER = os.path.join(
    _PROJECT_DIR, "tests", "browser", "run_contextual_back_locale_selftest.js"
)
_FIXTURE = os.path.join(_PROJECT_DIR, "tests", "browser", "navigation.html")
_PEOPLE = os.path.join(_FRONTEND, "js", "components", "people.js")
_FOLDERS = os.path.join(_FRONTEND, "js", "components", "folders.js")


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class FrontendNavigationTests(unittest.TestCase):
    def test_navigation_module_exists_and_loads_before_app(self):
        html = _read(_INDEX)
        nav_at = html.find('src="/js/navigation.js"')
        app_at = html.find('src="/js/app.js"')
        self.assertNotEqual(nav_at, -1)
        self.assertNotEqual(app_at, -1)
        self.assertLess(nav_at, app_at)
        self.assertTrue(os.path.isfile(_NAV))
        src = _read(_NAV)
        self.assertIn("const prksParseRoute = prksRouteModel.parseRoute;", src)
        self.assertIn("function prksNavigate", src)
        self.assertIn("function prksSyncSidebarActive", src)
        self.assertIn("prks.routeStates.v1", src)

    def test_handle_route_uses_parser_not_hash_split_dispatch(self):
        app = _read(_APP)
        self.assertIn("prksParseRoute(", app)
        self.assertIn("switch (route.name)", app)
        self.assertIn("function prksReadTabLeave()", app)
        self.assertIn("leaveApi.run", app)
        self.assertNotIn("prksHasPendingWorkAnnotationSync", app)
        self.assertIn("prksMaybeFlushPdfLastPageOnRouteChange", app)
        self.assertIn("prksCaptureCurrentRouteState", app)
        self.assertIn("prksFinishRouteRender", app)
        self.assertNotIn("hash.split('/')[3]", app)
        self.assertNotIn("hash.startsWith('#/people/groups/')", app)

    def test_contextual_back_is_in_app_hash_not_history_back(self):
        nav = _read(_NAV)
        self.assertIn("prks-nav-back", nav)
        self.assertIn("Back to ", nav)
        self.assertNotIn("history.back()", nav)
        app = _read(_APP)
        run_at = app.find("leaveApi.run")
        commit_at = app.find("async function prksCommitTabRouteRender")
        finish_at = app.find("prksFinishRouteRender")
        self.assertNotEqual(run_at, -1)
        self.assertLess(run_at, commit_at)
        self.assertLess(commit_at, finish_at)
        self.assertNotIn("prksHasPendingWorkAnnotationSync", app)

    def test_component_filter_keys_remain(self):
        people_vue = _read(
            os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "people", "PeopleIndexRoute.vue")
        )
        folders = _read(_FOLDERS)
        self.assertIn("PEOPLE_LIBRARY_FILTER_KEY as FILTER_KEY", people_vue)
        people_types = _read(os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "people", "types.ts"))
        self.assertIn("PEOPLE_LIBRARY_FILTER_KEY = 'prks-people-library-filter'", people_types)
        self.assertNotIn("PRKS_PEOPLE_LIBRARY_FILTER_KEY", _read(_PEOPLE))
        # The Folder Library filter key is owned by the Vue route.
        self.assertNotIn("PRKS_FOLDER_LIBRARY_FILTER_KEY", folders)
        folder_types = _read(
            os.path.join(_PROJECT_DIR, "frontend-app", "src", "features", "folder-library", "types.ts")
        )
        self.assertIn("FOLDER_LIBRARY_FILTER_KEY = 'prks-folder-library-filter'", folder_types)
        self.assertNotIn("PRKS_PEOPLE_LIBRARY_FILTER_KEY", _read(_NAV))

    def test_sidebar_removes_duplicate_disclosure_headings(self):
        html = with_english(_read(_SIDEBAR))
        shell = _read(_INDEX)
        self.assertIn('id="sidebar"', shell)
        self.assertNotIn('<li class="nav-section">People</li>', html)
        self.assertNotIn('<li class="nav-section">Research</li>', html)
        self.assertNotIn('<li class="nav-section">Progress</li>', html)
        self.assertIn('<li class="nav-section">Library</li>', html)
        self.assertIn('<li class="nav-section">Organize</li>', html)
        self.assertIn('nav-disclosure--section-break', html)

    def test_sidebar_research_progress_are_full_row_buttons(self):
        html = _read(_SIDEBAR)
        # People keeps a real link plus a separate chevron toggle.
        self.assertIn('data-nav-disclosure="people"', html)
        self.assertIn('href="#/people" class="nav-link nav-disclosure__link"', html)
        # Research/Progress have no useful landing page: the whole row is one button.
        research_at = html.find('data-nav-disclosure="research"')
        progress_at = html.find('data-nav-disclosure="progress"')
        self.assertNotEqual(research_at, -1)
        self.assertNotEqual(progress_at, -1)
        research_block = html[research_at : research_at + 600]
        progress_block = html[progress_at : progress_at + 900]
        self.assertIn('nav-disclosure__toggle--full', research_block)
        self.assertIn('nav-disclosure__toggle--full', progress_block)
        self.assertNotIn('nav-disclosure__label', research_block)
        self.assertNotIn('nav-disclosure__label', progress_block)

    def test_fixture_loads_production_navigation(self):
        html = _read(_FIXTURE)
        self.assertIn("/frontend/js/navigation.js", html)
        self.assertIn("/tests/browser/navigation_selftest.js", html)
        self.assertTrue(os.path.isfile(_SELFTEST))

    def test_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for navigation parser tests"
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

    def test_missing_tab_leave_script_cancels_direct_route(self):
        node = shutil.which("node")
        assert node is not None, "node is required for the missing leave-script test"
        proc = subprocess.run(
            [node, _MISSING_LEAVE_RUNNER],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)

    def test_mounted_back_link_follows_the_language(self):
        node = shutil.which("node")
        assert node is not None, "node is required for the Back label test"
        proc = subprocess.run(
            [node, _BACK_LOCALE_RUNNER],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn(", 0 failed", proc.stdout)
        self.assertNotIn("FAIL  ", proc.stdout)


if __name__ == "__main__":
    unittest.main()
