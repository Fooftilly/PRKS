"""The offline runtime owns what a discarded durable operation stales.

A user discards a refused operation from Sync diagnostics, an editor or a
feature panel. Each of them asks ``prksOfflineDiscardOperation`` for the cache
consequences, and none of them names a cached kind or a domain itself. The
runtime's rule table covers every durable operation type the queue accepts.
Behaviour: ``tests/browser/run_discard_consequences_selftest.js``.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FRONTEND_JS = ROOT / "frontend" / "js"
FRONTEND_APP = ROOT / "frontend-app" / "src"
RUNTIME = FRONTEND_JS / "offline-runtime.js"

RESOLVE = re.compile(r"\.resolveConflict\(|\bresolveConflict\b\s*=\s*window\.prksSync|store\?\.resolveConflict\b")
DISCARD = re.compile(r"\bprksOfflineDiscardOperation\b|\bdiscardOperation\(")
MARK = re.compile(r"\bprksOfflineMark\w*\(")
# Conflict surfaces whose only cache work is the discard rule.
POLICY_FREE = ("sync-diagnostics.js", "work-metadata-editor.js", "work-source-editor.js",
               "work-tag-editor.js", "folder-tag-editor.js")


def code(path):
    return path.read_text(encoding="utf-8")


def operation_types():
    store = (FRONTEND_JS / "local-store.js").read_text(encoding="utf-8")
    listed = store[store.index("const OPERATION_TYPES = Object.freeze(["):]
    return re.findall(r"'([A-Z_]+)'", listed[: listed.index("]);")])


def discard_rules(runtime):
    table = runtime[runtime.index("const DISCARD_CONSEQUENCES = Object.freeze({"):]
    return re.findall(r"^\s+([A-Z_]+):", table[: table.index("});")], re.MULTILINE)


def conflict_resolvers():
    """Non-test modules that resolve a conflict in the durable queue."""
    found = []
    for path in list(FRONTEND_JS.rglob("*.js")) + list(FRONTEND_APP.rglob("*.ts")) + list(FRONTEND_APP.rglob("*.vue")):
        name = path.name
        if name == "local-store.js" or ".test." in name or "test-support" in path.parts:
            continue
        if RESOLVE.search(code(path)):
            found.append(path)
    return found


class DiscardOwnerTests(unittest.TestCase):
    def test_the_runtime_has_one_rule_per_durable_operation(self):
        rules = discard_rules(RUNTIME.read_text(encoding="utf-8"))
        self.assertEqual(len(rules), len(set(rules)), "one rule per operation")
        self.assertEqual(sorted(rules), sorted(operation_types()))

    def test_every_conflict_discard_asks_the_runtime(self):
        resolvers = conflict_resolvers()
        self.assertGreaterEqual(len(resolvers), 8, [p.name for p in resolvers])
        for path in resolvers:
            with self.subTest(path=path.relative_to(ROOT).as_posix()):
                self.assertRegex(code(path), DISCARD)

    def test_conflict_surfaces_name_no_cache_consequence(self):
        for name in POLICY_FREE:
            with self.subTest(module=name):
                self.assertEqual(MARK.findall(code(FRONTEND_JS / name)), [])
        diagnostics = code(FRONTEND_JS / "sync-diagnostics.js")
        self.assertNotIn("DISCARD_INVALIDATES", diagnostics)
        self.assertNotIn("function invalidate(", diagnostics)

    def test_the_guards_see_a_policy_outside_the_runtime(self):
        self.assertEqual(MARK.findall("root.prksOfflineMarkEntityChanged('work', id);"),
                         ["prksOfflineMarkEntityChanged("])
        self.assertIsNone(DISCARD.search("await root.prksSync.store.resolveConflict(op.op_id, false);"))
        self.assertIsNotNone(RESOLVE.search("const resolve = window.prksSync?.store?.resolveConflict"))
        runtime = "const DISCARD_CONSEQUENCES = Object.freeze({\n    A_B: x,\n    A_B: y,\n});"
        self.assertEqual(discard_rules(runtime), ["A_B", "A_B"])


if __name__ == "__main__":
    unittest.main()
