"""Each workspace tab keeps its own state in its TabContext. No page code keeps it on `window`."""
import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FRONTEND_JS = ROOT / "frontend" / "js"

STATE_OF_ONE_TAB = re.compile(
    r"window\.(?:currentWork|currentFolder|currentPerson|currentPersonGroup"
    r"|currentPlaylist|currentPdfViewer|workNotesEasyMDE|saveNotesTimeout"
    r"|annotationSyncInterval|__prks(?:RouteGen|RouteAbortController"
    r"|LastResolvedHash|RouteSidebar|WorkAnnotationSyncState"
    r"|PdfAnnotationEditorState|WikiTitleMap|WikiWorkList"
    r"|ConceptHintList|ArgumentHintList"
    r"|PdfPageSession|PdfLastPageDetach|PdfLastPageDebounceClear|AnnotationListCache"
    r"|FlushWorkAnnotationPersistence|PersonDetailEditing|PersonWorksEditing"
    r"|PlaylistDetailEditing|ArgumentDetailEditing|WorkFolderEdit"
    r"|WorkPlaylistEdit|PersonGroupDetailEditing))"
    r"|__prks(?:PersonEditSelectedGroups|WorkFolderEdit|WorkPlaylistEdit|PersonGroupDetailEditing)"
    r"|window\.(?:__prks)?(?:Person|Work|person|work)\w*[dD]irty"
)
# The Work that a tab shows changes through its own context, also while another tab has focus.
FOCUSED_WORK_WRITE = re.compile(r"prksSetFocusedEntity\(\s*['\"]work['\"]")
PAGE_CONTENT = re.compile(r"getElementById\(\s*['\"]page-content['\"]\s*\)")
# These files own the workspace host or a control outside every pane.
PAGE_CONTENT_HOSTS = {
    "app.js", "tab-context.js", "work-selection.js", "workspace-tabs.js", "workspace-tiling.js"}


def files_with(pattern: re.Pattern[str]) -> set[str]:
    return {path.relative_to(FRONTEND_JS).as_posix() for path in FRONTEND_JS.rglob("*.js")
            if pattern.search(path.read_text(encoding="utf-8"))}


class TabContextTests(unittest.TestCase):
    def test_selftests(self):
        for name in ("tab_context", "pdf_runtime", "work_notes_layout"):
            with self.subTest(selftest=name):
                result = subprocess.run(
                    ["node", str(ROOT / "tests" / "browser" / f"run_{name}_selftest.js")],
                    capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_no_window_global_holds_the_state_of_one_tab(self):
        self.assertEqual(files_with(STATE_OF_ONE_TAB), set())
        self.assertEqual(files_with(FOCUSED_WORK_WRITE), set())
        for planted in ("window.currentWork = work;", "window.__prksPersonDetailEditing", "window.__prksWorkMetaDirty = 1"):
            self.assertRegex(planted, STATE_OF_ONE_TAB)

    def test_a_feature_draws_in_its_pane_and_not_in_the_page(self):
        self.assertEqual(files_with(PAGE_CONTENT) - PAGE_CONTENT_HOSTS, set())


if __name__ == "__main__":
    unittest.main()
