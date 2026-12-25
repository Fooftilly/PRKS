"""Structural + Node regressions for the app-shell/PDF service worker (sw.js)."""
import json
import os
import random
import re
import shutil
import subprocess
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_SW = os.path.join(_FRONTEND, "sw.js")
_INDEX_HTML = os.path.join(_FRONTEND, "index.html")
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_sw_selftest.js")

_RANGE_PIECES = ["", "0", "00", "1", "7", "10", "99", "100", "4095", "4096", "9" * 16, "9" * 40,
                 "-", "-", "-", ",", " ", "\t", "+1", "٤", "a", "=", "bytes", "BYTES"]


def _range_headers(count: int) -> list[str]:
    rng = random.Random(523)
    headers = ["bytes=0-", "bytes=-0", "bytes=0-0", "bytes= 5-9 ", "bytes=5-9,", "bytes=,5-9", " bytes=1-2\t"]
    positions = [piece for piece in _RANGE_PIECES if piece.isascii() and piece.isdigit()] + [""]
    headers += ["bytes=%s-%s" % (first, last) for first in positions for last in positions]
    for _ in range(count):
        unit = rng.choice(["bytes", "Bytes", "items", "", "bytes "])
        spec = "".join(rng.choice(_RANGE_PIECES) for _ in range(rng.randint(1, 5)))
        headers.append(unit + rng.choice(["=", "=", ""]) + spec)
    return headers

# Same-origin assets the ordinary shell needs that do not appear as a direct
# <script src>/<link href>/<img src> in index.html:
#   - '/' and '/index.html' are the navigation documents themselves.
#   - the Inter variable-font file is only reachable via a CSS url().
#   - pdf-viewer-runtime.js, pdf-managed-write.js, pdf-annotation-edits.js, pdf-annotation-catch-up.js,
#     pdf-viewer-replacement.js and pdf-cache-install.js are
#     statically import()ed by works-pdf.js and pdf-managed-write.js (a type="module" script), so the browser's module graph
#     fetches them eagerly even though no <script> tag names them directly.
#   - icon-512.png is only referenced from manifest.webmanifest (a separate
#     JSON file, not index.html markup), for PWA install/splash icons.
#   - logo.svg is the sidebar brand image painted by Vue app-shell, not an
#     index.html tag.
_SHELL_EXTRAS_NOT_IN_HTML = {
    "/",
    "/index.html",
    "/vendor/inter/InterVariable.woff2",
    "/js/pdf-viewer-runtime.js",
    "/js/pdf-cache-install.js",
    "/js/pdf-managed-write.js",
    "/js/pdf-annotation-edits.js",
    "/js/pdf-annotation-catch-up.js",
    "/js/pdf-viewer-replacement.js",
    "/icons/icon-512.png",
    "/logo.svg",
}


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def _extract_manifest_list(sw_src: str, const_name: str) -> list:
    m = re.search(re.escape(const_name) + r"\s*=\s*\[(.*?)\];", sw_src, re.S)
    if not m:
        raise AssertionError("could not find %s array literal in sw.js" % const_name)
    body = m.group(1)
    return re.findall(r"'([^']+)'", body)


def _extract_index_html_local_assets() -> set:
    html = _read(_INDEX_HTML)
    paths = set()
    for m in re.finditer(r'<script[^>]*\bsrc="([^"]+)"', html):
        paths.add(m.group(1))
    for m in re.finditer(r'<link[^>]*\bhref="([^"]+)"', html):
        href = m.group(1)
        if href.startswith("/"):
            paths.add(href)
    for m in re.finditer(r'<img[^>]*\bsrc="([^"]+)"', html):
        src = m.group(1)
        if src.startswith("/"):
            paths.add(src)
    return paths


class FrontendServiceWorkerTests(unittest.TestCase):
    def test_files_exist(self):
        self.assertTrue(os.path.isfile(_SW))
        self.assertTrue(os.path.isfile(_RUNNER))

    def test_shell_manifest_covers_every_index_html_local_asset(self):
        """Anti-drift regression: a new <script src>/<link href> in index.html
        that is not added to sw.js's static-shell manifest must fail here,
        instead of silently working online-only until someone notices the
        shell can't boot offline."""
        sw_src = _read(_SW)
        shell_paths = set(_extract_manifest_list(sw_src, "SHELL_PRECACHE_PATHS"))
        static_paths = set(_extract_manifest_list(sw_src, "STATIC_PRECACHE_PATHS"))
        manifest = shell_paths | static_paths
        html_assets = _extract_index_html_local_assets()
        missing = html_assets - manifest
        self.assertEqual(
            missing,
            set(),
            "index.html references a local asset that sw.js does not precache: %s" % missing,
        )

    def test_shell_manifest_has_no_stale_entries(self):
        """The inverse of the drift check: every manifest entry is either an
        actual index.html asset or one of the small set of documented
        exceptions (nav documents, a CSS-only font, or works-pdf.js's one
        static import) -- never a leftover for a file that no longer exists
        on the shell's startup path."""
        sw_src = _read(_SW)
        shell_paths = set(_extract_manifest_list(sw_src, "SHELL_PRECACHE_PATHS"))
        static_paths = set(_extract_manifest_list(sw_src, "STATIC_PRECACHE_PATHS"))
        manifest = shell_paths | static_paths
        html_assets = _extract_index_html_local_assets()
        allowed = html_assets | _SHELL_EXTRAS_NOT_IN_HTML
        stale = manifest - allowed
        self.assertEqual(stale, set(), "sw.js precaches a path index.html no longer references: %s" % stale)

    def test_shell_manifest_excludes_lazy_pdf_viewer_bundle(self):
        # The heavy EmbedPDF/pdfium bundle must stay cache-on-first-PDF-use,
        # not part of the eager shell-boot manifest.
        sw_src = _read(_SW)
        shell_paths = set(_extract_manifest_list(sw_src, "SHELL_PRECACHE_PATHS"))
        static_paths = set(_extract_manifest_list(sw_src, "STATIC_PRECACHE_PATHS"))
        manifest = shell_paths | static_paths
        for path in manifest:
            self.assertNotIn("prks-pdf-viewer", path, path)
            self.assertNotIn("pdfium", path, path)

    def test_every_local_manifest_file_actually_exists_on_disk(self):
        sw_src = _read(_SW)
        shell_paths = _extract_manifest_list(sw_src, "SHELL_PRECACHE_PATHS")
        static_paths = _extract_manifest_list(sw_src, "STATIC_PRECACHE_PATHS")
        for path in shell_paths + static_paths:
            if path in ("/", "/index.html"):
                continue
            on_disk = os.path.join(_FRONTEND, path.lstrip("/"))
            self.assertTrue(os.path.isfile(on_disk), "manifest path missing on disk: %s" % path)

    def test_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for service worker tests"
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

    def test_offline_range_answers_equal_the_server(self):
        from backend.web.byte_range import parse_byte_range

        node = shutil.which("node")
        assert node is not None, "node is required for service worker tests"
        cases = [(header, size) for header in _range_headers(3000) for size in (0, 1, 10, 4096)]
        script = (
            "const sw = require(process.argv[1]);"
            "const cases = JSON.parse(require('fs').readFileSync(0).toString('utf8'));"
            "process.stdout.write(JSON.stringify(cases.map(([h, n]) => sw.byteRangeAnswer(h, n))));"
        )
        proc = subprocess.run([node, "-e", script, _SW], input=json.dumps(cases), capture_output=True,
                              text=True, check=True)
        for (header, size), got in zip(cases, json.loads(proc.stdout), strict=True):
            want = parse_byte_range(header, size)
            expected = {"status": 416} if want.status == 416 else {
                "status": want.status, "start": want.start, "end": want.end}
            self.assertEqual(got, expected, (header, size))


if __name__ == "__main__":
    unittest.main()
