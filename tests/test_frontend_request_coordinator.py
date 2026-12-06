"""Structural + Node regressions for the client request coordinator."""
import os
import re
import shutil
import subprocess
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_INDEX = os.path.join(_FRONTEND, "index.html")
_COORD = os.path.join(_FRONTEND, "js", "request-coordinator.js")
_API = os.path.join(_FRONTEND, "js", "api.js")
_APP = os.path.join(_FRONTEND, "js", "app.js")
_WORK_LIFECYCLE = os.path.join(
    _PROJECT_DIR, "frontend-app", "src", "features", "work", "detail-lifecycle.ts"
)
_TAB_CONTEXT = os.path.join(_FRONTEND, "js", "tab-context.js")
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_request_coordinator_selftest.js")

_FETCH_RE = re.compile(r"\bfetch\s*\(")

# Deliberate raw-fetch bypass contract. New first-party /api fetch() must be added here on purpose.
_ALLOWED_FETCH = (
    (_COORD, "return fetch(url, init);"),
    (_API, "fetch('/api/client-errors',"),
    (_API, "fetch('/api/backups/progress',"),
    (_API, "fetch('/api/backups/stage',"),
    (_API, "fetch('/api/backups/restore',"),
    (os.path.join(_FRONTEND, "js", "ui.js"), "fetch(oembed, { method: 'GET' })"),
)


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def _frontend_js_files():
    root = os.path.join(_FRONTEND, "js")
    out = []
    for dirpath, _dirnames, filenames in os.walk(root):
        for name in filenames:
            if name.endswith(".js"):
                out.append(os.path.join(dirpath, name))
    out.sort()
    return out


def _line_at(src: str, index: int) -> str:
    start = src.rfind("\n", 0, index) + 1
    end = src.find("\n", index)
    if end < 0:
        end = len(src)
    return src[start:end]


class FrontendRequestCoordinatorTests(unittest.TestCase):
    def test_coordinator_loads_before_api_before_app(self):
        html = _read(_INDEX)
        coord_at = html.find('src="/js/request-coordinator.js"')
        api_at = html.find('src="/js/api.js"')
        app_at = html.find('src="/js/app.js"')
        self.assertNotEqual(coord_at, -1)
        self.assertNotEqual(api_at, -1)
        self.assertNotEqual(app_at, -1)
        self.assertLess(coord_at, api_at)
        self.assertLess(api_at, app_at)
        self.assertTrue(os.path.isfile(_COORD))
        self.assertTrue(os.path.isfile(_RUNNER))

    def test_coordinator_does_not_monkeypatch_fetch(self):
        src = _read(_COORD)
        self.assertIn("function createPrksRequestCoordinator", src)
        self.assertIn("function defaultFetch", src)
        self.assertIn("return fetch(url, init);", src)
        self.assertNotRegex(src, r"\b(?:window|globalThis|self)\.fetch\s*=")
        self.assertNotIn("window.fetch =", src)
        self.assertNotIn("root.fetch =", src)

    def test_old_works_inflight_dedupe_is_absent(self):
        self.assertNotIn("_prksFetchWorksInFlight", _read(_API))
        self.assertNotIn("_prksFetchWorksInFlight", _read(_APP))
        self.assertNotIn("_prksFetchWorksInFlight", _read(_COORD))

    def test_route_generation_and_abort_controller_remain(self):
        app = _read(_APP)
        tab_ctx = _read(_TAB_CONTEXT)
        self.assertIn("const generation = ctx.beginRoute(route)", app)
        self.assertIn("const routeAbort = ctx.abortController", app)
        self.assertIn("return new AbortController();", tab_ctx)
        self.assertIn("ctx.abortController.abort()", tab_ctx)

    def test_work_hint_publish_checks_stale_after_await(self):
        lifecycle = _read(_WORK_LIFECYCLE)
        concept_await = lifecycle.find(
            "const concepts = await fetchConcepts({ signal: routeSignal } as never)"
        )
        self.assertNotEqual(concept_await, -1)
        concept_stale = lifecycle.find("if (!isCurrent()) return", concept_await)
        concept_pub = lifecycle.find(
            "ctx.setResource('conceptHintList', concepts)", concept_await
        )
        self.assertNotEqual(concept_stale, -1)
        self.assertNotEqual(concept_pub, -1)
        self.assertLess(concept_await, concept_stale)
        self.assertLess(concept_stale, concept_pub)

        arg_await = lifecycle.find(
            "const argumentsList = await fetchArguments(undefined as never, { signal: routeSignal } as never)"
        )
        self.assertNotEqual(arg_await, -1)
        arg_stale = lifecycle.find("if (!isCurrent()) return", arg_await)
        arg_pub = lifecycle.find(
            "ctx.setResource('argumentHintList', argumentsList)", arg_await
        )
        self.assertNotEqual(arg_stale, -1)
        self.assertNotEqual(arg_pub, -1)
        self.assertLess(arg_await, arg_stale)
        self.assertLess(arg_stale, arg_pub)

    def test_cache_cap_requires_known_content_length(self):
        src = _read(_COORD)
        self.assertIn("PRKS_REQUEST_CACHE_MAX_BYTES", src)
        self.assertIn("size == null || size < 0 || size > PRKS_REQUEST_CACHE_MAX_BYTES", src)

    def test_reachability_reporters_are_transport_only_dynamic_lookups(self):
        src = _read(_COORD)
        self.assertIn("function reportPrksReachable(issuedAtGeneration)", src)
        self.assertIn("onTransportStart", src)
        self.assertIn("function reportPrksUnreachable(error)", src)
        self.assertIn("root.prksOfflineNoteRequestSuccess", src)
        self.assertIn("root.prksOfflineNoteRequestFailure", src)
        self.assertIn("if (prksIsAbortError(error)) return;", src)
        # The dedicated offline-runtime reachability probe owns its own
        # settlement and must not invoke coordinator health callbacks. Every
        # ordinary request still reports at the transport boundary.
        self.assertIn("const reportReachability = pol.reportReachability !== false;", src)
        self.assertIn(
            "if (reportReachability && !isManagedPdfHref(href)) reportPrksReachable(issuedAtGeneration);",
            src,
        )
        self.assertIn(
            "if (reportReachability && !isManagedPdfHref(href)) reportPrksUnreachable(err);",
            src,
        )
        self.assertIn(
            "if (reportReachability && !isManagedPdfHref(href)) reportPrksUnreachable(lastError);",
            src,
        )
        self.assertIn("reportReachability: reportReachability,", src)
        self.assertNotIn("indexedDB", src)
        self.assertNotIn("localStorage", src)

    def test_raw_fetch_bypass_contract(self):
        leftover = []
        for path in _frontend_js_files():
            src = _read(path)
            for match in _FETCH_RE.finditer(src):
                line = _line_at(src, match.start())
                allowed = False
                for allowed_path, snippet in _ALLOWED_FETCH:
                    if path == allowed_path and snippet in line:
                        allowed = True
                        break
                if not allowed:
                    rel = os.path.relpath(path, _PROJECT_DIR)
                    leftover.append("%s: %s" % (rel, line.strip()))
        self.assertEqual(
            leftover,
            [],
            "raw fetch() outside the reviewed bypass contract:\n" + "\n".join(leftover),
        )

    def test_retired_query_families_stay_out_of_prks_request(self):
        """Publishers, Saved Views, Processing Files, and Performance Diagnostics
        already own their reads outside the coordinator. A prksRequest of those
        paths would be a second client."""
        retired = (
            "/api/publishers",
            "/api/saved-views",
            "/api/processing-files",
            "/api/diagnostics",
        )
        hits = []
        for path in _frontend_js_files():
            src = _read(path)
            start = 0
            while True:
                at = src.find("prksRequest(", start)
                if at < 0:
                    break
                end = src.find(";", at)
                if end < 0:
                    end = min(len(src), at + 500)
                call = src[at:end]
                for token in retired:
                    if token in call:
                        rel = os.path.relpath(path, _PROJECT_DIR)
                        hits.append("%s: %s" % (rel, token))
                start = at + len("prksRequest(")
        self.assertEqual(hits, [], "retired family drifted back into prksRequest:\n" + "\n".join(hits))
        coord = _read(_COORD)
        for token in ("publishers", "saved-views", "savedViews", "processing-files", "performance-diagnostics"):
            self.assertNotIn(token, coord)

    def test_dead_coordinator_wrappers_stay_removed(self):
        api = _read(_API)
        for name in (
            "function fetchConcept(",
            "function fetchPosition(",
            "function fetchArgument(",
            "function fetchArgumentVerdicts(",
            "function fetchRecent(",
            "function fetchRecentlyAdded(",
            "function fetchPersonGroupDetails(",
            "window.fetchConcept =",
            "window.fetchPosition =",
            "window.fetchArgument =",
            "window.fetchArgumentVerdicts",
        ):
            self.assertNotIn(name, api)
        for name, marker in (
            ("fetchFolders", "async function fetchFolders("),
            ("fetchConcepts", "async function fetchConcepts("),
            ("fetchPositions", "async function fetchPositions("),
            ("fetchArguments", "async function fetchArguments("),
        ):
            body = api.split(marker, 1)[1].split("\nasync function ", 1)[0]
            self.assertNotIn("prksRequest(", body, name)
        # Live owners that the audit kept.
        for snippet in (
            "prksRequest('/api/works'",
            "prksRequest('/api/folders/'",
            "prksRequest('/api/persons'",
            "prksRequest('/api/person-groups'",
            "prksRequest('/api/search?'",
            "prksRequest('/api/tags'",
            "prksRequest('/api/settings'",
            "prksRequest('/api/works/reindex-pdf-text'",
            "prksRequest('/api/works/linearize-existing-pdfs'",
            "prksRequest('/api/works/bulk'",
            "window.fetchConcepts = fetchConcepts",
            "window.fetchPositions = fetchPositions",
            "window.fetchArguments = fetchArguments",
        ):
            self.assertIn(snippet, api)

    def test_only_route_reads_skip_retries_offline(self):
        # A read that needs the server's answer must keep its retries.
        users = sorted(os.path.relpath(path, os.path.join(_FRONTEND, "js")) for path in _frontend_js_files()
                       if "offlineFallback" in _read(path))
        self.assertEqual(users, ["app.js", "request-coordinator.js"])
        app = _read(os.path.join(_FRONTEND, "js", "app.js"))
        self.assertEqual(
            app.count("requestPolicy: opts.routeDisplay === true ? { offlineFallback: true } : undefined,"), 2)
        self.assertEqual(app.count("offlineFallback"), 2)
        start = app.index("\nasync function prksCommitTabRouteRender(")
        end = app.index("\n}\n", start)
        route_render = app[start:end]
        self.assertGreater(route_render.count("routeDisplay: true"), 0)
        self.assertEqual(app.count("routeDisplay: true"), route_render.count("routeDisplay: true"))

    def test_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for request coordinator tests"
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
