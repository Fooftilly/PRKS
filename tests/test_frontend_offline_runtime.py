"""Boundary bans and Node behavior tests for the offline runtime
(offline-runtime.js). The per-route offline pages are tested in tests/e2e."""
import re
import shutil
import subprocess
import unittest
from pathlib import Path

_PROJECT = Path(__file__).resolve().parents[1]
_FRONTEND = _PROJECT / "frontend"
_JS = _FRONTEND / "js"
_RUNTIME = _JS / "offline-runtime.js"

# Records that change only through a queued operation, on every device state.
# Tag aliases have no operation: no cached page shows them.
_DIRECT_WRITE = re.compile(
    r"/api/(?:folders|playlists|persons|person-groups|concepts|positions|arguments|roles"
    r"|tags(?![^,;]*/aliases))\b"
    r"(?:(?!/api/)[^;]){0,240}?\bmethod:\s*['\"](?:POST|PUT|PATCH|DELETE)['\"]")


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _shipped_sources() -> dict[str, str]:
    """Every hand-written frontend source file, by path."""
    app = _PROJECT / "frontend-app" / "src"
    paths = [*_JS.rglob("*.js"), *app.rglob("*.ts"), *app.rglob("*.vue")]
    return {
        path.relative_to(_PROJECT).as_posix(): _read(path)
        for path in paths
        if ".test." not in path.name and "generated" not in path.parts
    }


def _braced(src, start):
    """The `{...}` block that starts at the first brace from `start`."""
    open_at = src.index("{", start)
    depth = 0
    for index in range(open_at, len(src)):
        if src[index] == "{":
            depth += 1
        elif src[index] == "}":
            depth -= 1
            if depth == 0:
                return src[open_at:index + 1]
    raise AssertionError("unbalanced braces")


class OfflineBoundaryTests(unittest.TestCase):
    """Rules that hold for every file, which no single behavior test can show."""

    @classmethod
    def setUpClass(cls):
        cls.sources = _shipped_sources()

    def files_with(self, pattern: str) -> set[str]:
        return {name for name, source in self.sources.items() if re.search(pattern, source)}

    def test_the_runtime_loads_between_its_store_and_its_callers(self):
        html = _read(_FRONTEND / "index.html")
        order = [html.index(f'src="/js/{name}.js"') for name in ("offline-store", "offline-runtime", "api")]
        self.assertEqual(order, sorted(order))

    def test_only_the_store_modules_open_the_browser_database(self):
        for name in ("request-coordinator.js", "offline-runtime.js"):
            self.assertNotRegex(_read(_JS / name), r"indexedDB\s*\.\s*open", name)
        self.assertNotIn("createPrksOfflineStore", _read(_JS / "request-coordinator.js"))

    def test_the_offline_cache_holds_no_image_bytes(self):
        for path in (_RUNTIME, _JS / "offline-store.js", _FRONTEND / "sw.js"):
            self.assertNotRegex(_read(path), r"profile-image|/thumbnail|image/", path.name)

    def test_only_the_runtime_drops_cached_pages(self):
        self.assertEqual(self.files_with(r"\bentityKinds:"), {"frontend/js/offline-runtime.js"})
        self.assertLessEqual(self.files_with(r"\.deleteList\("),
                             {"frontend/js/offline-runtime.js", "frontend/js/offline-store.js"})

    def test_no_page_writes_a_queued_record_directly(self):
        """A direct write works only online and skips the revision a conflict needs."""
        self.assertRegex("prksRequest('/api/folders/' + id, { signal, method: 'DELETE' })", _DIRECT_WRITE)
        self.assertRegex("fetch(`/api/persons`, {\n  method: \"POST\",", _DIRECT_WRITE)
        self.assertRegex("prksRequest('/api/tags/' + id, { method: 'DELETE' })", _DIRECT_WRITE)
        self.assertNotRegex("prksRequest('/api/tags/' + id + '/aliases', { method: 'POST' })", _DIRECT_WRITE)
        for name, source in self.sources.items():
            with self.subTest(module=name):
                self.assertNotRegex(source, _DIRECT_WRITE)

    def test_only_the_work_route_records_an_open(self):
        """An internal refresh of a file must not make it look recently opened."""
        self.assertEqual(self.files_with(r"\bprksRecordWorkOpened\("), {"frontend/js/app.js"})
        self.assertEqual(self.sources["frontend/js/app.js"].count("prksRecordWorkOpened("), 1)
        self.assertEqual(self.files_with(r"/opened['\"`]"), set())

    def test_a_raw_work_read_enters_the_cache_only_through_the_api_module(self):
        """That caller holds the mark taken before its request, so an old answer
        cannot replace what another tab read later."""
        self.assertEqual(self.files_with(r"\bprksOfflineCacheEntityIfCurrent\(") - {"frontend/js/offline-runtime.js"},
                         {"frontend/js/api.js"})

    def test_ack_handlers_reach_the_cache_only_through_their_unit(self):
        src = _read(_RUNTIME)
        head = "function cacheScope(store, afterCommit, since)"
        scope_at = src.index(head)
        scope = _braced(src, scope_at)
        outer = src[:scope_at] + src[scope_at + len(head) + len(scope):]
        declared = set(re.findall(r"\bfunction (\w+)\(", scope))
        bodies = {}
        for match in re.finditer(r"\n        (?:async )?function (\w+)\(", outer):
            bodies[match.group(1)] = _braced(outer, match.end())
        # Outer functions that reach the page's store, directly or through another.
        reach = {name for name, body in bodies.items() if re.search(r"\b(store|requireStore)\b", body)}
        grown = True
        while grown:
            grown = False
            for name, body in bodies.items():
                if name not in reach and any(re.search(r"\b" + other + r"\(", body) for other in reach):
                    reach.add(name)
                    grown = True
        for name in sorted(reach - declared):
            calls = re.findall(r".*\b" + name + r"\(.*", scope)
            for line in calls:
                # A refill reads the server after the ACK committed, never inside its unit.
                self.assertIn("afterCommit(function () { " + name + "(", line, name)
        self.assertIn("refillDroppedWork", reach)
        # Every handler the runtime exports runs in an ACK unit.
        destructured = src[src.index("const base = cacheScope(store"):src.index("} = base;")]
        self.assertNotRegex(destructured, r"\breconcile\w+,")
        exported = set(re.findall(r"^        const (reconcile\w+) = inAckUnit\(scope => scope\.\1(?:, \w+)?\);$", src, re.M))
        self.assertGreaterEqual(len(exported), 45)
        returned = src[src.rindex("        return {"):]
        for name in re.findall(r"^            (reconcile\w+)[,:]", returned, re.M):
            self.assertIn(name, exported, name)


class OfflineRuntimeNodeTests(unittest.TestCase):
    def run_selftest(self, name: str, passed: str):
        node = shutil.which("node")
        assert node is not None, "node is required for offline runtime tests"
        proc = subprocess.run(
            [node, str(_PROJECT / "tests" / "browser" / f"run_{name}_selftest.js")],
            cwd=_PROJECT, capture_output=True, text=True, check=False, timeout=60,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn(passed, proc.stdout)

    def test_node_selftest(self):
        self.run_selftest("offline_runtime", "offline runtime checks passed, 0 failed")

    def test_each_ack_changes_exactly_the_domains_that_show_it(self):
        self.run_selftest("offline_instance_marks", "offline instance domain mark checks passed")

    def test_the_runtime_decides_what_cached_values_it_serves(self):
        self.run_selftest("cache_acceptance", "cache acceptance checks passed")

    def test_the_runtime_decides_what_a_discard_stales(self):
        self.run_selftest("discard_consequences", "discard consequence checks passed")

    def test_a_workspace_record_404_drops_the_cached_record(self):
        self.run_selftest("workspace_record_existence", "workspace record existence checks passed")


if __name__ == "__main__":
    unittest.main()
