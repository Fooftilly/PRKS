"""Structural guards for the pinned local PRKS PDF viewer."""
import hashlib
import json
import os
import re
import subprocess
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_VENDOR = os.path.join(_FRONTEND, "vendor", "prks-pdf-viewer")
_TOOLS = os.path.join(_PROJECT_DIR, "tools", "pdf-viewer")
_INDEX = os.path.join(_FRONTEND, "index.html")
_RUNTIME = os.path.join(_FRONTEND, "js", "pdf-viewer-runtime.js")
_VIEWER_SRC = os.path.join(_TOOLS, "src", "viewer.tsx")
_PAGE_VIEW_SRC = os.path.join(_TOOLS, "src", "page-view.tsx")
_PLUGINS_SRC = os.path.join(_TOOLS, "src", "plugins.ts")
_PACKAGE = os.path.join(_TOOLS, "package.json")
_LOCK = os.path.join(_TOOLS, "package-lock.json")
_FIXTURE = os.path.join(_PROJECT_DIR, "tests", "browser", "pdf_viewer.html")
_POINTER = os.path.join(_PROJECT_DIR, "tests", "browser", "pointer_capture.py")
_SERVE = os.path.join(_PROJECT_DIR, "tests", "browser", "serve.py")
_MINIMAL_PDF = os.path.join(_PROJECT_DIR, "tests", "browser", "assets", "minimal.pdf")
_LARGE_PDF = os.path.join(_PROJECT_DIR, "tests", "browser", "assets", "large.pdf")
_PARITY = os.path.join(_PROJECT_DIR, "tests", "PDF_VIEWER_PARITY.md")
_MANUAL = os.path.join(_PROJECT_DIR, "tests", "PDF_VIEWER_MANUAL.md")
_COVERAGE_TOKEN = re.compile(r"^(browser|playwright|python|e2e|manual):([a-z0-9-]+)$")
_COVERAGE_EMPTY = frozenset({"", "—", "-", "–"})

_BANNED = ("@embedpdf/snippet", "@embedpdf/react-pdf-viewer")
_CDN_MARKERS = (
    "cdn.jsdelivr.net/npm/@embedpdf/snippet",
    "fonts.googleapis.com",
    "fonts.gstatic.com",
)


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def _parity_marker(kind: str, slug: str) -> str:
    if kind == "browser":
        return f'data-parity="{slug}"'
    if kind in ("playwright", "python", "e2e"):
        return f"# parity: {slug}"
    if kind == "manual":
        return f"[manual:{slug}]"
    raise AssertionError(kind)


def _parity_artifact_text(kind: str) -> str:
    if kind == "browser":
        return _read(_FIXTURE)
    if kind == "playwright":
        return _read(_POINTER)
    if kind == "manual":
        return _read(_MANUAL)
    if kind == "e2e":
        e2e_dir = os.path.join(_PROJECT_DIR, "tests", "e2e")
        return "\n".join(
            _read(os.path.join(e2e_dir, name))
            for name in sorted(os.listdir(e2e_dir))
            if name.startswith("test_") and name.endswith(".py")
        )
    if kind == "python":
        tests_dir = os.path.join(_PROJECT_DIR, "tests")
        chunks = []
        for name in sorted(os.listdir(tests_dir)):
            if name.startswith("test_") and name.endswith(".py"):
                chunks.append(_read(os.path.join(tests_dir, name)))
        return "\n".join(chunks)
    raise AssertionError(kind)


def _parse_parity_rows(md: str):
    rows = []
    in_table = False
    header = None
    for line in md.splitlines():
        stripped = line.strip()
        if stripped.startswith("|") and "Classification" in stripped and "Coverage" in stripped:
            header = [c.strip() for c in stripped.strip("|").split("|")]
            in_table = True
            continue
        if in_table:
            if not stripped.startswith("|"):
                in_table = False
                header = None
                continue
            cells = [c.strip() for c in stripped.strip("|").split("|")]
            if cells and set(cells[0]) <= set("-: "):
                continue
            if header and len(cells) >= 3:
                rec = dict(zip(header, cells))
                rows.append(rec)
    return rows


def _iter_production_js():
    js = os.path.join(_FRONTEND, "js")
    for root, _dirs, files in os.walk(js):
        for name in files:
            if name.endswith(".js"):
                yield os.path.join(root, name)



def _assert_node_checks_ran(test, stdout):
    """A Node runner that exits 0 must also have run checks, and failed none."""
    summary = re.search(r"(\d+) passed, (\d+) failed", stdout)
    test.assertIsNotNone(summary, stdout)
    assert summary is not None
    test.assertGreater(int(summary.group(1)), 0, stdout)
    test.assertEqual(int(summary.group(2)), 0, stdout)

class PdfViewerIntegrationTests(unittest.TestCase):
    def test_vendor_bundle_and_manifest_pins(self):
        manifest = json.loads(_read(os.path.join(_VENDOR, "BUILD-MANIFEST.json")))
        version = _read(os.path.join(_VENDOR, "VERSION"))
        pkg = json.loads(_read(_PACKAGE))
        deps = pkg["dependencies"]
        embed = deps["@embedpdf/react"]
        self.assertEqual(deps["@embedpdf/engine"], embed)
        self.assertEqual(manifest["embedpdf"], embed)
        self.assertEqual(manifest["react"], deps["react"])
        self.assertEqual(manifest["reactDom"], deps["react-dom"])
        self.assertEqual(deps["react"], deps["react-dom"])
        self.assertIsNone(manifest["fontFallback"])
        self.assertNotIn("builtAt", manifest)
        self.assertNotIn("embedpdfPatches", manifest)
        self.assertIn(f"embedpdf {embed}", version)
        self.assertIn(f"react {deps['react']}", version)
        self.assertIn("fontFallback null", version)
        self.assertEqual(
            manifest["engineFiles"],
            {"wasm": "embedpdf.wasm", "worker": "embedpdf-worker.js", "encoderWorker": "encoder-worker.js"},
        )
        outputs = {"js": "prks-pdf-viewer.js", "css": "prks-pdf-viewer.css", **manifest["engineFiles"]}
        for key, name in outputs.items():
            path = os.path.join(_VENDOR, name)
            self.assertTrue(os.path.isfile(path), name)
            with open(path, "rb") as fh:
                digest = hashlib.sha256(fh.read()).hexdigest()
            self.assertEqual(manifest["outputSha256"][key], digest, name)
        self.assertGreater(os.path.getsize(os.path.join(_VENDOR, "prks-pdf-viewer.js")), 100000)
        self.assertGreater(os.path.getsize(os.path.join(_VENDOR, "embedpdf.wasm")), 100000)
        chunks = manifest["chunks"]
        self.assertTrue(chunks)
        on_disk = set(os.listdir(os.path.join(_VENDOR, "chunks")))
        self.assertEqual(set(chunks), on_disk)
        for name, digest in chunks.items():
            with open(os.path.join(_VENDOR, "chunks", name), "rb") as fh:
                self.assertEqual(hashlib.sha256(fh.read()).hexdigest(), digest, name)
        self.assertTrue(os.path.isfile(os.path.join(_VENDOR, "LICENSES", "react-LICENSE")))
        self.assertTrue(os.path.isfile(os.path.join(_VENDOR, "THIRD_PARTY.md")))
        self.assertFalse(os.path.exists(os.path.join(_TOOLS, "patches")))
        self.assertNotIn("postinstall", pkg.get("scripts", {}))
        esbuild_pin = (pkg.get("devDependencies") or {}).get("esbuild")
        self.assertEqual(manifest.get("esbuild"), esbuild_pin)

    def test_annotation_model_in_node(self):
        result = subprocess.run(
            ["node", os.path.join(_PROJECT_DIR, "tests", "browser", "run_pdf_annotation_model_selftest.js")],
            cwd=_PROJECT_DIR,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        _assert_node_checks_ran(self, result.stdout)

    def test_annotation_load_states_in_node(self):
        result = subprocess.run(
            ["node", os.path.join(_PROJECT_DIR, "tests", "browser", "run_pdf_viewer_annotation_load_selftest.js")],
            cwd=_PROJECT_DIR,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        _assert_node_checks_ran(self, result.stdout)

    def test_search_reveal_in_node(self):
        result = subprocess.run(
            ["node", os.path.join(_PROJECT_DIR, "tests", "browser", "run_pdf_search_reveal_selftest.js")],
            cwd=_PROJECT_DIR,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
        _assert_node_checks_ran(self, result.stdout)

    def test_failed_open_destroys_the_partial_viewer(self):
        """A rejected `ready` destroys the React root and host before the
        error reaches the caller, who never gets a handle to release."""
        src = _read(_VIEWER_SRC)
        factory = src.split("export async function createPrksPdfViewer(", 1)[1]
        guarded = re.search(
            r"try \{\s*await controller\.ready;\s*\} catch \(error\) \{(?P<body>.*?)\}\s*options\.onReady",
            factory,
            re.S,
        )
        assert guarded is not None, "controller.ready must be awaited inside a cleanup guard"
        body = guarded.group("body")
        self.assertIn("handle.destroy();", body)
        self.assertIn("throw error;", body)
        self.assertLess(factory.index("handle.destroy = () =>"), factory.index("await controller.ready"))

    def test_react_bundled_once_in_metafile_inputs(self):
        manifest = json.loads(_read(os.path.join(_VENDOR, "BUILD-MANIFEST.json")))
        inputs = manifest["reactMetafileInputs"]
        norm = [p.replace("\\", "/") for p in inputs]
        react = [p for p in norm if "/node_modules/react/" in f"/{p}"]
        react_dom = [p for p in norm if "/node_modules/react-dom/" in f"/{p}"]
        self.assertTrue(react, inputs)
        self.assertTrue(react_dom, inputs)
        self.assertTrue(any(p.endswith("/react.production.js") for p in react), react)
        self.assertTrue(
            any(p.endswith("/react-dom-client.production.js") for p in react_dom), react_dom
        )

    def test_lockfile_unique_react_and_no_banned_packages(self):
        lock = json.loads(_read(_LOCK))
        pkg = json.loads(_read(_PACKAGE))
        for banned in _BANNED:
            self.assertNotIn(banned, pkg.get("dependencies", {}))
            self.assertNotIn(banned, pkg.get("devDependencies", {}))
        packages = lock.get("packages") or {}
        react_versions = set()
        react_dom_versions = set()
        names = []
        for key, meta in packages.items():
            name = meta.get("name") or key.rsplit("node_modules/", 1)[-1]
            names.append(name)
            if name == "react" and meta.get("version"):
                react_versions.add(meta["version"])
            if name == "react-dom" and meta.get("version"):
                react_dom_versions.add(meta["version"])
        for banned in _BANNED:
            self.assertNotIn(banned, names)
        self.assertEqual(react_versions, {pkg["dependencies"]["react"]})
        self.assertEqual(react_dom_versions, {pkg["dependencies"]["react-dom"]})

    def test_engine_files_stay_local_and_gestures_stay_native(self):
        viewer = _read(_VIEWER_SRC)
        plugins = _read(_PLUGINS_SRC)
        self.assertIn("defaultFallbackFonts: false", plugins)
        self.assertIn("fetch(`${assetBase}embedpdf.wasm`", plugins)
        self.assertNotIn("wasmUrl", plugins)
        self.assertIn("worker: `${assetBase}embedpdf-worker.js`", plugins)
        self.assertIn("encoderWorker: `${assetBase}encoder-worker.js`", plugins)
        # parity: fit-width-default
        self.assertIn("buildPlugins(options.initialZoom || 'fit-width')", viewer)
        self.assertIn("zoom: { mode: initialZoom }", plugins)
        # parity: wheel-zoom
        src_dir = os.path.join(_TOOLS, "src")
        self.assertFalse(os.path.exists(os.path.join(src_dir, "gestures.tsx")))
        for name in os.listdir(src_dir):
            text = _read(os.path.join(src_dir, name))
            for patch in ("WheelZoom", "onDragStartCapture", "setInterval", "wheel"):
                self.assertNotIn(patch, text, f"{name}: the engine owns {patch}")

    def test_no_cjk_font_packs_in_vendor_output(self):
        for root, dirs, files in os.walk(_VENDOR):
            names = dirs + files
            for name in names:
                low = name.lower()
                self.assertNotIn("fonts-sc", low)
                self.assertNotIn("fonts-tc", low)
                self.assertNotIn("fonts-jp", low)
                self.assertNotIn("fonts-kr", low)
                self.assertNotIn("fonts-latin", low)

    def test_runtime_caches_one_import(self):
        src = _read(_RUNTIME)
        self.assertIn("prks-pdf-viewer.js", src)
        self.assertIn("loaders", src)
        self.assertNotIn("@embedpdf/snippet", src)

    def test_production_js_has_no_react_or_embedpdf_imports(self):
        for path in _iter_production_js():
            src = _read(path)
            self.assertNotIn("from 'react'", src, path)
            self.assertNotIn('from "react"', src, path)
            self.assertNotIn("from '@embedpdf", src, path)
            self.assertNotIn('from "@embedpdf', src, path)
            self.assertNotIn("@embedpdf/snippet", src, path)

    def test_no_snippet_cdn_in_loaders(self):
        html = _read(_INDEX)
        self.assertNotIn("cdn.jsdelivr.net/npm/@embedpdf/snippet", html)
        for path in _iter_production_js():
            src = _read(path)
            for marker in _CDN_MARKERS:
                self.assertNotIn(marker, src, f"{path} contains {marker}")

    def test_cdn_react_guard_catches_every_url_shape(self):
        """The build guard must survive the shapes a bundler actually emits."""
        cases = {
            "flag": [
                'fetch("https://unpkg.com/react@18/umd/react.production.min.js")',
                'import("//unpkg.com/react@18/umd/react.production.min.js")',
                'src="cdn.jsdelivr.net/npm/react@18/umd/react.js"',
                'var u="https:\\/\\/cdn.jsdelivr.net\\/npm\\/react@18\\/react.js"',
                'fetch("https://cdn.jsdelivr.net/npm/lib?dep=react")',
                'fetch("https://UNPKG.COM/React@18/umd/react.js")',
                'fetch("https://unpkg.com:443/react@18/react.js")',
                # Trailing-dot FQDNs name the same DNS host.
                'fetch("https://unpkg.com./react@18/react.js")',
                'fetch("https://cdn.jsdelivr.net./npm/react@18/react.js")',
                # WHATWG treats '\\' as a separator for special schemes, so
                # these name the CDN host and really do load from it.
                'fetch("https:\\unpkg.com\\react@18\\react.js")',
                'fetch("https:\\\\cdn.jsdelivr.net\\\\npm\\\\react@18\\\\react.js")',
            ],
            "allow": [
                'fetch("/vendor/prks-pdf-viewer/pdfium.wasm")',
                'fetch("https://cdn.jsdelivr.net/npm/@embedpdf/pdfium@2.15.1/dist/pdfium.wasm")',
                # Exact-hostname matching, not substring: lookalikes must not
                # trip the guard.
                'fetch("https://evil-unpkg.com/react@18/react.js")',
                'fetch("https://unpkg.com.example.org/react@18/react.js")',
                'fetch("https://unpkg.com.example.org./react@18/react.js")',
                'const react = require("./react-shim.js");',
                # Backslash normalisation must not invent a CDN host.
                'require("C:\\\\node_modules\\\\react\\\\index.js")',
            ],
        }
        script = """
import { bundleReferencesCdnReact } from './tools/pdf-viewer/scripts/cdn-react-guard.mjs';
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  const cases = JSON.parse(raw);
  const bad = [];
  for (const text of cases.flag) {
    if (!bundleReferencesCdnReact(text)) bad.push('missed: ' + text);
  }
  for (const text of cases.allow) {
    if (bundleReferencesCdnReact(text)) bad.push('false positive: ' + text);
  }
  if (bad.length) { console.error(bad.join('\\n')); process.exit(1); }
  console.log('ok');
});
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", script],
            cwd=_PROJECT_DIR,
            input=json.dumps(cases),
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("ok", proc.stdout)

    def test_cdn_react_guard_scan_is_linear(self):
        """A long dotted token must not make the guard scan quadratically.

        A host-like token that never reaches the required '/' used to be
        re-scanned from every offset inside itself, so a generated bundle
        carrying one could stall the build: 32k labels took ~11.6s before
        the pattern rejected mid-token start positions, ~4ms after.
        """
        script = """
import { bundleReferencesCdnReact } from './tools/pdf-viewer/scripts/cdn-react-guard.mjs';
const chain = Array(64000).fill('ab').join('.');
const started = Date.now();
bundleReferencesCdnReact(chain);
console.log(String(Date.now() - started));
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", script],
            cwd=_PROJECT_DIR,
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        elapsed_ms = int(proc.stdout.strip())
        # Linear scanning lands in single-digit milliseconds; the quadratic
        # form needed ~46s at this size. The bound is deliberately loose so
        # a slow CI runner cannot flake it.
        self.assertLess(elapsed_ms, 15000, f"guard scan took {elapsed_ms}ms")

    def test_cdn_react_guard_passes_the_shipped_bundle(self):
        """The guard must not fail the build on the bundle we actually ship."""
        bundle = os.path.join(_VENDOR, "prks-pdf-viewer.js")
        if not os.path.isfile(bundle):
            self.skipTest("vendored bundle not built")
        script = """
import { readFileSync } from 'node:fs';
import { bundleReferencesCdnReact } from './tools/pdf-viewer/scripts/cdn-react-guard.mjs';
const text = readFileSync(process.argv[1], 'utf8');
if (bundleReferencesCdnReact(text)) {
  console.error('guard flagged the shipped bundle');
  process.exit(1);
}
console.log('ok');
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", script, bundle],
            cwd=_PROJECT_DIR,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("ok", proc.stdout)

    def test_fixture_and_assets(self):
        html = _read(_FIXTURE)
        self.assertTrue(os.path.isfile(_MINIMAL_PDF))
        self.assertTrue(os.path.isfile(_LARGE_PDF))
        self.assertGreater(os.path.getsize(_MINIMAL_PDF), 400)
        self.assertGreater(os.path.getsize(_LARGE_PDF), 10000)
        self.assertIn("pdf_viewer.html", _read(_SERVE))
        self.assertIn(".wasm", _read(_SERVE))
        self.assertIn("application/wasm", _read(_SERVE))
        self.assertIn("createPrksPdfViewer", html)
        self.assertIn("font/wasm CDN", html)
        self.assertIn("goToPage(2)", html)
        self.assertIn("createAnnotation", html)
        self.assertIn("createAnnotation API", html)
        self.assertNotIn("popup fallback", html)
        self.assertIn("highlight committed", html)
        self.assertIn("toolbar highlight equals popup highlight", html)
        self.assertIn("toolbar underline equals popup underline", html)
        self.assertIn("reload highlight markup persists", html)
        self.assertIn("initialPage restores page", html)
        self.assertIn("scrollWidth", html)
        self.assertIn("isSelecting", html)
        self.assertIn("pointer clears markup tool", html)
        self.assertIn("pointer exclusive vs highlight", html)
        self.assertIn("pointercancel", html)
        self.assertIn("does not prove", html)
        self.assertIn(".prks-pdf-page img", html)
        self.assertIn("draggable === false", html)
        self.assertTrue(os.path.isfile(_POINTER))
        self.assertIn("Not collected by python run_tests.py", _read(_POINTER))
        self.assertIn("__prksNativeDragStarts", _read(_POINTER))

    def test_parity_keep_coverage_markers(self):
        self.assertTrue(os.path.isfile(_PARITY))
        self.assertTrue(os.path.isfile(_MANUAL))
        rows = _parse_parity_rows(_read(_PARITY))
        keep = [r for r in rows if r.get("Classification") == "KEEP"]
        self.assertGreaterEqual(len(keep), 8, keep)
        for row in keep:
            cap = row.get("Capability", "")
            coverage = row.get("Coverage", "")
            self.assertNotIn(coverage, _COVERAGE_EMPTY, cap)
            tokens = [t.strip() for t in coverage.split(",") if t.strip()]
            self.assertTrue(tokens, cap)
            for token in tokens:
                match = _COVERAGE_TOKEN.fullmatch(token)
                assert match is not None, f"{cap}: {token}"
                kind, slug = match.group(1), match.group(2)
                marker = _parity_marker(kind, slug)
                self.assertIn(marker, _parity_artifact_text(kind), f"{cap}: missing {marker}")

        types_src = _read(os.path.join(_TOOLS, "src", "types.ts"))
        self.assertIn("deleteAnnotation", types_src)
        self.assertNotIn("requestZoom", types_src)
        # parity: delete-annotation-api
        plugins = _read(_PLUGINS_SRC)
        markup = _read(os.path.join(_TOOLS, "src", "markup.ts"))
        menu = _read(os.path.join(_TOOLS, "src", "selection-menu.tsx"))
        toolbar = _read(os.path.join(_TOOLS, "src", "toolbar.tsx"))
        # parity: markup-source-parity
        self.assertIn("{ id: 'highlight', defaults: PRKS_TOOL_DEFAULTS.highlight }", plugins)
        self.assertIn("{ id: 'underline', defaults: PRKS_TOOL_DEFAULTS.underline }", plugins)
        self.assertIn("annotation.createFromSelection(tool,", menu)
        self.assertIn("interaction.activateTool('highlight')", toolbar)
        self.assertIn("interaction.activateTool('underline')", toolbar)
        self.assertIn("color: '#ffcd45'", markup)
        self.assertIn("color: '#2563eb'", markup)
        self.assertIn("blendMode: 'multiply'", markup)
        self.assertNotIn("#E44234", plugins)
        self.assertNotIn("#E44234", menu)
        works = _read(os.path.join(_FRONTEND, "js", "components", "works-pdf.js"))
        self.assertIn("onAnnotationCommentRequest", works)
        self.assertNotIn("onAnnotationSelect:", works)
        # Initial Work mount starts in 'preview'; live capability then
        # reconciles via prksPdfDesiredMode / setMutationEnabled.
        self.assertIn("lastPage.initialPage, 'preview'", works)
        self.assertIn("initialPage: initialPage,", works)
        self.assertIn("prksPdfDesiredMode(runtime)", works)
        self.assertIn("if (!alive) return", works)
        self.assertIn("document.visibilityState === 'hidden'", works)
        self.assertIn("stage.goToPage(Math.floor(initialPage as number) - 1, { behavior: 'instant' })", _read(_VIEWER_SRC))
        self.assertIn("initialPage?: number", types_src)

        css = _read(os.path.join(_TOOLS, "src", "styles.css"))
        # parity: responsive-toolbar
        self.assertIn("container-type: inline-size", css)
        self.assertIn("@container (max-width: 640px)", css)
        self.assertIn("prks-pdf-toolbar__more", css)
        self.assertNotIn("overflow-x: auto", css)
        self.assertIn('title="Zoom level"', toolbar)
        self.assertIn("Fit width", toolbar)
        self.assertIn("Fit page", toolbar)
        self.assertIn("const pointerActive = toolId === 'pointer'", toolbar)
        self.assertIn("aria-pressed={pointerActive}", toolbar)
        menu = _read(os.path.join(_TOOLS, "src", "floating-menu.tsx"))
        self.assertIn("onClick", menu)
        self.assertIn("onActivate", menu)
        # parity: selection-handles
        self.assertIn("<SelectionHandles />", _read(_VIEWER_SRC))
        src_dir = os.path.join(_TOOLS, "src")
        # parity: touch-selection-api-probe
        for name in os.listdir(src_dir):
            if not name.endswith((".ts", ".tsx")):
                continue
            text = _read(os.path.join(src_dir, name))
            self.assertNotIn(".setSelection(", text, name)

    def test_viewer_names_pages_zoom_and_scroll_region(self):
        # WCAG 1.1.1, 2.5.3 and 2.1.1 (axe image-alt, label-content-name-mismatch,
        # scrollable-region-focusable).
        page_view = _read(_PAGE_VIEW_SRC)
        self.assertIn('role="group"', page_view)
        self.assertIn("aria-label={`Page ${page.pageIndex + 1}`}", page_view)
        toolbar = _read(os.path.join(_TOOLS, "src", "toolbar.tsx"))
        zoom = toolbar[toolbar.find('className="prks-pdf-toolbar__zoom"') :]
        zoom = zoom[: zoom.find("</button>")]
        self.assertIn('<span className="prks-pdf-toolbar__zoom-pct">{pct}%</span>', zoom)
        self.assertRegex(zoom, r"aria-label=\{`\$\{pct\}%[^`]*`\}")
        viewer = _read(_VIEWER_SRC)
        viewport = viewer[viewer.find('<div className="prks-pdf-viewport"') :]
        viewport = viewport[: viewport.find(">")]
        self.assertIn('className="prks-pdf-viewport"', viewport)
        self.assertIn('role="region"', viewport)
        self.assertIn('aria-label="PDF pages"', viewport)
        self.assertIn("tabIndex={0}", viewport)
        self.assertIn(".prks-pdf-viewport:focus-visible", _read(os.path.join(_TOOLS, "src", "styles.css")))
        bundle = _read(os.path.join(_VENDOR, "prks-pdf-viewer.js"))
        for shipped in ('"PDF pages"', "% zoom`", "`Page ${"):
            self.assertIn(shipped, bundle, "rebuild frontend/vendor/prks-pdf-viewer")

    def test_annotation_action_locks(self):
        src = _read(os.path.join(_TOOLS, "src", "annotation-actions.ts"))
        # parity: annotation-action-locks
        self.assertIn("deletable: isPrksMarkup && !input.structurallyLocked", src)
        self.assertIn("commentable: isPrksMarkup && !input.contentLocked", src)
        self.assertIn(
            "editable: isPrksMarkup && !input.structurallyLocked && !input.contentLocked",
            src,
        )
        self.assertIn("type === HIGHLIGHT || type === UNDERLINE", src)
        highlight, underline, link, widget, freetext = 9, 10, 2, 20, 3

        def actions(type_, structurally_locked, content_locked):
            is_prks = type_ in (highlight, underline)
            return {
                "deletable": is_prks and not structurally_locked,
                "commentable": is_prks and not content_locked,
                "editable": is_prks and not structurally_locked and not content_locked,
            }

        cases = (
            ("hl unlocked", highlight, False, False, True, True, True),
            ("hl structurallyLocked", highlight, True, False, False, True, False),
            ("hl contentLocked", highlight, False, True, True, False, False),
            ("hl both locks", highlight, True, True, False, False, False),
            ("ul unlocked", underline, False, False, True, True, True),
            ("ul structurallyLocked", underline, True, False, False, True, False),
            ("ul contentLocked", underline, False, True, True, False, False),
            ("ul both locks", underline, True, True, False, False, False),
            ("link", link, False, False, False, False, False),
            ("widget", widget, False, False, False, False, False),
            ("freetext", freetext, False, False, False, False, False),
        )
        for name, type_, struct_lock, content_lock, deletable, commentable, editable in cases:
            got = actions(type_, struct_lock, content_lock)
            want = {
                "deletable": deletable,
                "commentable": commentable,
                "editable": editable,
            }
            self.assertEqual(got, want, name)

    def test_notes_and_argument_insert_do_not_remount_pdf(self):
        works = _read(os.path.join(_FRONTEND, "js", "components", "works.js"))
        args = _read(os.path.join(_FRONTEND, "js", "components", "arguments.js"))
        lifecycle = _read(
            os.path.join(
                _PROJECT_DIR,
                "frontend-app",
                "src",
                "features",
                "work",
                "detail-lifecycle.ts",
            )
        )
        self.assertIn("pdfModule.initPdfViewerForWork", lifecycle)
        self.assertIn("initPdf(ctx, current)", lifecycle)
        save_block = works.split("function prksEnqueueWorkResearchNotesSave", 1)[1].split(
            "function prksFlushPendingWorkResearchNotes", 1
        )[0]
        self.assertNotIn("initPdfViewerForWork", save_block)
        self.assertNotIn("prksNavigate", save_block)
        create = args.split("async function createArgumentFromWork", 1)[1].split(
            "const api =", 1
        )[0]
        self.assertNotIn("prksNavigate", create)
        self.assertNotIn("initPdfViewerForWork", create)
        picker = works.split("function prksOpenArgumentPicker", 1)[1].split(
            "async function deleteWork", 1
        )[0]
        self.assertNotIn("prksNavigate", picker)
        self.assertIn("prksInsertNotesMarkup", picker)


if __name__ == "__main__":
    unittest.main()
