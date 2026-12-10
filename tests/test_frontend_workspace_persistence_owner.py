"""Named workspace storage has one owner, and its decisions have one source.

``frontend/js/workspace-persistence.js`` is the only module that names the
workspace autosave keys, the write-ahead entries, the named workspace
database or its channel. It takes every save, link, switch, archive and
recovery decision from ``frontend-app/src/workspace/named-decisions.ts``
through the workspace model. Behaviour: ``run_workspace_named_selftest.js``,
``run_workspace_persistence_model_selftest.js``.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FRONTEND_JS = ROOT / "frontend" / "js"
FRONTEND_APP = ROOT / "frontend-app" / "src"
PERSISTENCE = FRONTEND_JS / "workspace-persistence.js"
DECISIONS = FRONTEND_APP / "workspace" / "named-decisions.ts"
# Built from frontend-app/src/workspace; it holds the decisions it was built from.
MODEL_BUNDLE = FRONTEND_JS / "workspace-model.js"

STORAGE_NAMES = re.compile(
    r"""['"`](?:prks\.workspace\.(?:v1|active\.v1|unsaved\.v1:|named\.v1:|pending\.v1:)"""
    r"""|prks-workspaces-v1|prks-workspaces)['"`]"""
)
DECISION_NAMES = ("decideChange", "decideDamagedChange", "decideSwitchLink", "observeLink",
                  "obligationApplies", "archivesAfter")
DEFINES = re.compile(r"\bfunction\s+(%s)\s*\(|\b(?:const|let|var)\s+(%s)\s*=" % (
    "|".join(DECISION_NAMES), "|".join(DECISION_NAMES)))


def production_sources():
    for path in list(FRONTEND_JS.rglob("*.js")) + list(FRONTEND_APP.rglob("*.ts")) + list(FRONTEND_APP.rglob("*.vue")):
        if ".test." in path.name or "test-support" in path.parts or path.name.endswith(".d.ts"):
            continue
        yield path


class WorkspacePersistenceOwnerTests(unittest.TestCase):
    def test_only_the_persistence_module_names_the_workspace_storage(self):
        for path in production_sources():
            if path == PERSISTENCE:
                continue
            with self.subTest(path=path.relative_to(ROOT).as_posix()):
                self.assertIsNone(STORAGE_NAMES.search(path.read_text(encoding="utf-8")))
        self.assertGreaterEqual(len(STORAGE_NAMES.findall(PERSISTENCE.read_text(encoding="utf-8"))), 7)

    def test_persistence_takes_each_decision_from_the_model(self):
        source = PERSISTENCE.read_text(encoding="utf-8")
        for name in DECISION_NAMES:
            with self.subTest(decision=name):
                self.assertIn("model.%s(" % name, source)
        for path in production_sources():
            if path in (DECISIONS, MODEL_BUNDLE):
                continue
            with self.subTest(path=path.relative_to(ROOT).as_posix()):
                self.assertIsNone(DEFINES.search(path.read_text(encoding="utf-8")))

    def test_the_guards_see_another_owner(self):
        self.assertIsNotNone(STORAGE_NAMES.search("root.localStorage.setItem('prks.workspace.v1', text);"))
        self.assertIsNotNone(STORAGE_NAMES.search("indexedDB.open(\"prks-workspaces-v1\", 1)"))
        self.assertIsNotNone(STORAGE_NAMES.search("new BroadcastChannel('prks-workspaces')"))
        self.assertIsNone(STORAGE_NAMES.search('<div class="form-pane prks-workspaces">'))
        self.assertIsNotNone(DEFINES.search("function decideChange(state, change) {"))
        self.assertIsNotNone(DEFINES.search("const observeLink = (link, state) => null;"))
        self.assertIsNone(DEFINES.search("const d = model.decideChange(state, change);"))


if __name__ == "__main__":
    unittest.main()
