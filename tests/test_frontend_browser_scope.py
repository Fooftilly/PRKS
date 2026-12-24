"""Browser store scoping and the sync auth hold (#629 L-F-1, PR 2).

The Node selftest covers behavior; these checks pin the structure that keeps
every store scoped: only the scope module names the databases and the PDF cache,
it loads before the stores, and the worker reads the same scope record the page
writes.
"""

import os
import re
import shutil
import subprocess
import unittest

from tests.narrowing import must_search

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_JS = os.path.join(_FRONTEND, "js")
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_browser_scope_selftest.js")


def _read(*parts: str) -> str:
    with open(os.path.join(*parts), encoding="utf-8") as fh:
        return fh.read()


def _code(src: str) -> str:
    """Source without comments."""
    src = re.sub(r"/\*.*?\*/", "", src, flags=re.S)
    return re.sub(r"(?m)//[^\n]*$", "", src)


class BrowserScopeSelftest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_node_selftest(self) -> None:
        result = subprocess.run(
            ["node", _RUNNER], cwd=_PROJECT_DIR, capture_output=True, text=True, timeout=120
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(" 0 failed", result.stdout)


class BrowserScopeStructure(unittest.TestCase):
    def test_only_the_scope_module_names_the_stores(self) -> None:
        """A store opened by a base name alone would be shared by every account."""
        named = []
        for folder, _dirs, names in os.walk(_JS):
            for name in names:
                if name.endswith(".js") and re.search(r"prks-(?:local|offline|pdf)-v\d", _code(_read(folder, name))):
                    named.append(name)
        self.assertEqual(named, ["browser-scope.js"])

    def test_scope_loads_before_the_stores(self) -> None:
        html = _read(_FRONTEND, "index.html")
        scope_at = html.find('src="/js/browser-scope.js"')
        self.assertGreater(scope_at, 0)
        for later in ("offline-store.js", "offline-runtime.js", "local-store.js", "sync-runtime.js"):
            with self.subTest(script=later):
                self.assertGreater(html.find('src="/js/%s"' % later), scope_at)

    def test_worker_reads_the_record_the_page_writes(self) -> None:
        scope = _read(_JS, "browser-scope.js")
        sw = _read(_FRONTEND, "sw.js")
        for page_const, sw_const in (
            ("POINTER_DB_NAME", "SCOPE_POINTER_DB"),
            ("POINTER_STORE", "SCOPE_POINTER_STORE"),
            ("CLIENTS_STORE", "SCOPE_CLIENTS_STORE"),
            ("POINTER_KEY", "SCOPE_POINTER_KEY"),
            ("BIND_MESSAGE", "SCOPE_BIND_MESSAGE"),
        ):
            page_value = must_search(r"const %s = '([^']+)';" % page_const, scope).group(1)
            sw_value = must_search(r"const %s = '([^']+)';" % sw_const, sw).group(1)
            with self.subTest(constant=page_const):
                self.assertEqual(page_value, sw_value)
        self.assertEqual(
            must_search(r"pdf: '([^']+)'", scope).group(1),
            must_search(r"const PDF_CACHE_BASE = '([^']+)';", sw).group(1),
        )
        self.assertEqual(
            must_search(r"const POINTER_DB_VERSION = (\d+);", scope).group(1),
            must_search(r"const SCOPE_POINTER_DB_VERSION = (\d+);", sw).group(1),
        )
        self.assertEqual(
            must_search(r"ID_PATTERN = (/[^;]+/);", scope).group(1),
            must_search(r"SCOPE_ID_PATTERN = (/[^;]+/);", sw).group(1),
        )


if __name__ == "__main__":
    unittest.main()
