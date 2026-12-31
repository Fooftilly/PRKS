"""Structural guards for the pinned local PRKS PDF viewer."""
import hashlib
import json
import os
import re
import subprocess
import unittest

import pymupdf

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_VENDOR = os.path.join(_FRONTEND, "vendor", "prks-pdf-viewer")
_TOOLS = os.path.join(_PROJECT_DIR, "tools", "pdf-viewer")
_INDEX = os.path.join(_FRONTEND, "index.html")
_PACKAGE = os.path.join(_TOOLS, "package.json")
_LOCK = os.path.join(_TOOLS, "package-lock.json")
_FIXTURE = os.path.join(_PROJECT_DIR, "tests", "browser", "pdf_viewer.html")
_POINTER = os.path.join(_PROJECT_DIR, "tests", "browser", "pointer_capture.py")
_OUTLINE_PDF = os.path.join(_PROJECT_DIR, "tests", "browser", "assets", "outline.pdf")
_OUTLINE = [
    [1, "Part One", 1],
    [2, "Chapter 1.1", 2],
    [3, "Section 1.1.1", 3],
    [2, "Chapter 1.2", 4],
    [1, "Part Two", 5],
]
_PARITY = os.path.join(_PROJECT_DIR, "tests", "PDF_VIEWER_PARITY.md")
_MANUAL = os.path.join(_PROJECT_DIR, "tests", "PDF_VIEWER_MANUAL.md")
_COVERAGE_TOKEN = re.compile(r"^(browser|playwright|python|e2e|manual):([a-z0-9-]+)$")
_COVERAGE_EMPTY = frozenset({"", "—", "-", "–"})

_BANNED = ("@embedpdf/snippet", "@embedpdf/react-pdf-viewer")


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

    def test_viewer_rules_in_node(self):
        # parity: pdf-outline-model
        # parity: pdf-page-label-rules
        for name in (
            "annotation_model", "markup_join", "viewer_annotation_load", "search_reveal", "outline", "page_labels", "passage_selection",
            "reading_keys", "reading_aids", "reading_text", "sentences", "document_map", "look_up",
        ):
            with self.subTest(name):
                result = subprocess.run(
                    ["node", os.path.join(_PROJECT_DIR, "tests", "browser", f"run_pdf_{name}_selftest.js")],
                    cwd=_PROJECT_DIR,
                    capture_output=True,
                    text=True,
                    timeout=60,
                    check=False,
                )
                self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
                _assert_node_checks_ran(self, result.stdout)

    def test_outline_fixture_is_nested(self):
        with pymupdf.open(_OUTLINE_PDF) as doc:
            self.assertEqual(doc.page_count, 5)
            self.assertEqual(doc.get_toc(simple=True), _OUTLINE)
            section = doc.get_toc(simple=False)[2][3]
            self.assertEqual((section["page"], section["to"].y), (2, 400.0))
            self.assertIn("quokka", doc[1].get_text())
            self.assertIn("quokka", doc[3].get_text())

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
                self.assertTrue(marker in _parity_artifact_text(kind), f"{cap}: missing {marker}")

    def test_viewer_keeps_to_its_boundaries(self):
        # parity: touch-selection-api-probe
        """The engine owns gestures and the text selection; the host owns every PRKS request."""
        src = os.path.join(_TOOLS, "src")
        for name in sorted(os.listdir(src)):
            text = _read(os.path.join(src, name))
            for banned in ("/api/", ".setSelection(", "setPointerCapture", "onWheel", "addEventListener('wheel'"):
                self.assertNotIn(banned, text, name)

    def test_only_the_viewer_bundle_holds_react_and_embedpdf(self):
        banned = re.compile(
            r"""from\s*['"](?:react|react-dom|@embedpdf)\b|@embedpdf/snippet|fonts\.(?:googleapis|gstatic)\.com"""
        )
        for path in [_INDEX, *_iter_production_js()]:
            self.assertIsNone(banned.search(_read(path)), path)


if __name__ == "__main__":
    unittest.main()
