"""The offline runtime owns what a discarded durable operation stales.

A user discards a refused operation from Sync diagnostics, an editor or a
feature panel. Each of them calls ``prksSync.resolveConflict(op, choice)``,
the one way out of a conflict. On a discard it asks
``prksOfflineDiscardOperation`` for the cache consequences before the row
leaves the queue. No surface names a cached kind, a domain or the discard
itself. The runtime's rule table covers every durable operation type.
Behaviour: ``tests/browser/run_discard_consequences_selftest.js``.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FRONTEND_JS = ROOT / "frontend" / "js"
FRONTEND_APP = ROOT / "frontend-app" / "src"
RUNTIME = FRONTEND_JS / "offline-runtime.js"

# The queue's own resolver: only the sync runtime calls it.
STORE_RESOLVE = re.compile(r"\bstore\??\.resolveConflict\b|\bstore\b[^\n;]*\bresolveConflict\s*\(")
DISCARD = re.compile(r"\bprksOfflineDiscardOperation\b")
ADOPTED = re.compile(r"'adopted'")
RECONCILE = re.compile(r"\bprksOfflineReconcile\w*\(")
MARK = re.compile(r"\bprksOfflineMark\w*\(")
NAMED_FUNCTION = re.compile(r"\bfunction\s+\w+\s*\(")
SYNC_RUNTIME = FRONTEND_JS / "sync-runtime.js"
# The modules that may name a discard: its owner and the one entry point.
DISCARD_HOMES = {RUNTIME, SYNC_RUNTIME}
# Conflict surfaces whose only cache work is the discard rule.
POLICY_FREE = ("sync-diagnostics.js", "work-metadata-editor.js", "work-source-editor.js",
               "work-tag-editor.js", "folder-tag-editor.js")
# Resolvers that reconcile the server's answer first and then resolve as adopted.
ADOPTERS = ("work-metadata-editor.js", "work-tag-editor.js", "folder-tag-editor.js", "components/works-pdf.js")


def code(path):
    return path.read_text(encoding="utf-8")


def operation_types():
    store = (FRONTEND_JS / "local-store.js").read_text(encoding="utf-8")
    listed = store[store.index("const OPERATION_TYPES = Object.freeze(["):]
    return re.findall(r"'([A-Z_]+)'", listed[: listed.index("]);")])


def discard_rules(runtime):
    table = runtime[runtime.index("const DISCARD_CONSEQUENCES = Object.freeze({"):]
    return re.findall(r"^\s+([A-Z_]+):", table[: table.index("});")], re.MULTILINE)


def production_sources():
    for path in list(FRONTEND_JS.rglob("*.js")) + list(FRONTEND_APP.rglob("*.ts")) + list(FRONTEND_APP.rglob("*.vue")):
        if ".test." in path.name or "test-support" in path.parts or path.name == "local-store.js":
            continue
        if path.name.endswith(".d.ts"):
            continue
        yield path


def adopted_without_reconcile(text):
    """Each 'adopted' resolution whose block reconciles nothing before it."""
    found = []
    for match in ADOPTED.finditer(text):
        before = text[: match.start()]
        reconciled = [m.end() for m in RECONCILE.finditer(before)]
        if not reconciled or NAMED_FUNCTION.search(before[reconciled[-1]:]):
            found.append(match.start())
    return found


class DiscardOwnerTests(unittest.TestCase):
    def test_the_runtime_has_one_rule_per_durable_operation(self):
        rules = discard_rules(RUNTIME.read_text(encoding="utf-8"))
        self.assertEqual(len(rules), len(set(rules)), "one rule per operation")
        self.assertEqual(sorted(rules), sorted(operation_types()))

    def test_only_the_sync_runtime_takes_a_row_out_of_conflict(self):
        for path in production_sources():
            if path == SYNC_RUNTIME:
                continue
            with self.subTest(path=path.relative_to(ROOT).as_posix()):
                self.assertIsNone(STORE_RESOLVE.search(code(path)))
        self.assertRegex(code(SYNC_RUNTIME),
                         r"await store\.resolveConflict\(op\.op_id, false, row => \{ discardOperation\(row\); \}\);")

    def test_the_discard_runs_inside_the_transaction_that_removes_the_row(self):
        store = code(FRONTEND_JS / "local-store.js")
        resolve = store[store.index("function resolveConflict(opId, apply, beforeDiscard)"):]
        resolve = resolve[: resolve.index("setResult(reapplied);")]
        self.assertRegex(resolve, r"row\.status !== STATUS_CONFLICT\) throw [^;]*;[\s\S]*"
                                  r"if \(beforeDiscard\) beforeDiscard\(row\);[\s\S]*s\.delete\(opId\)")

    def test_no_conflict_surface_names_the_discard_itself(self):
        for path in production_sources():
            if path in DISCARD_HOMES:
                continue
            with self.subTest(path=path.relative_to(ROOT).as_posix()):
                self.assertIsNone(DISCARD.search(code(path)))

    def test_an_adopted_resolution_follows_a_reconciliation(self):
        users = [p for p in production_sources() if p != SYNC_RUNTIME and ADOPTED.search(code(p))]
        self.assertEqual(sorted(p.relative_to(FRONTEND_JS).as_posix() for p in users), sorted(ADOPTERS))
        for path in users:
            with self.subTest(path=path.relative_to(ROOT).as_posix()):
                self.assertEqual(adopted_without_reconcile(code(path)), [])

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
        for raw in ("await root.prksSync.store.resolveConflict(op.op_id, false);",
                    "const resolve = window.prksSync?.store?.resolveConflict",
                    "return store.resolveConflict(op.op_id, apply)"):
            with self.subTest(raw=raw):
                self.assertIsNotNone(STORE_RESOLVE.search(raw))
        self.assertIsNone(STORE_RESOLVE.search("await root.prksSync.resolveConflict(op, 'discard');"))
        self.assertIsNotNone(DISCARD.search("// root.prksOfflineDiscardOperation(op);"))
        late = ("if (!apply) {\n    choice = 'adopted';\n}\nawait root.prksOfflineReconcileWorkTag(ack);")
        self.assertEqual(len(adopted_without_reconcile(late)), 1)
        other = ("await root.prksOfflineReconcileWorkTag(ack);\n}\nfunction later() {\n    choice = 'adopted';\n}")
        self.assertEqual(len(adopted_without_reconcile(other)), 1)
        kept = "if (!await root.prksOfflineReconcileWorkTag(ack)) throw new Error();\nchoice = 'adopted';"
        self.assertEqual(adopted_without_reconcile(kept), [])
        runtime = "const DISCARD_CONSEQUENCES = Object.freeze({\n    A_B: x,\n    A_B: y,\n});"
        self.assertEqual(discard_rules(runtime), ["A_B", "A_B"])


if __name__ == "__main__":
    unittest.main()
