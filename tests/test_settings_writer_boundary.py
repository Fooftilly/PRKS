"""The browser sends a settings PATCH from one place, `prksPatchAppSettings`."""
from __future__ import annotations

import os
import re
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


_SETTINGS_REQUEST = re.compile(r"""['"`]/api/settings['"`]\s*,\s*\{""")
_PATCH_METHOD = re.compile(r"""\bmethod:\s*['"]PATCH['"]""", re.IGNORECASE)
_SETTINGS_PATH = re.compile(r"""['"`]/api/settings['"`?]""")
_COMMENT_LINE = re.compile(r"^\s*(?://|/\*|\*)")
_FRONTEND_APP_SRC = os.path.join(_PROJECT_DIR, "frontend-app", "src")


def _code_lines(src: str) -> str:
    """The source without whole comment lines; a line of code stays whole."""
    return "\n".join(line for line in src.splitlines() if not _COMMENT_LINE.match(line))


def _frontend_sources() -> dict[str, str]:
    """Every frontend source, without whole comment lines."""
    sources = {}
    for base in (os.path.join(_FRONTEND, "js"), _FRONTEND_APP_SRC):
        for root, dirs, files in os.walk(base):
            dirs[:] = [d for d in dirs if d not in ("vendor", "generated")]
            for name in files:
                if name.endswith((".js", ".ts", ".vue")) and not name.endswith(".test.ts"):
                    path = os.path.join(root, name)
                    sources[os.path.relpath(path, _PROJECT_DIR)] = _code_lines(_read(path))
    return sources


def _options(src: str, start: int) -> str:
    """The object literal whose ``{`` is at ``start``, nested objects included."""
    depth = 0
    for i in range(start, len(src)):
        depth += {"{": 1, "}": -1}.get(src[i], 0)
        if depth == 0:
            return src[start:i + 1]
    return src[start:]


def _settings_patches(src: str) -> int:
    """How many requests in ``src`` send a PATCH to the settings path."""
    return sum(1 for request in _SETTINGS_REQUEST.finditer(src)
               if _PATCH_METHOD.search(_options(src, request.end() - 1)))


def _settings_writers() -> list[str]:
    """Every frontend source that sends a settings PATCH itself."""
    return [path for path, src in _frontend_sources().items() for _ in range(_settings_patches(src))]


class SettingsWriterTests(unittest.TestCase):
    def test_prks_patch_app_settings_is_the_only_settings_writer(self):
        self.assertEqual(_settings_writers(), ["frontend/js/api.js"])
        api = _read(os.path.join(_FRONTEND, "js", "api.js"))
        writer = api[api.index("async function prksPatchAppSettings("):]
        self.assertEqual(_settings_patches(writer[:writer.index("\n}\n")]), 1)

    def test_only_the_settings_owner_and_the_probe_name_the_settings_path(self):
        """A path kept in a constant would hide a second writer from the PATCH check."""
        named = sorted(path for path, src in _frontend_sources().items() if _SETTINGS_PATH.search(src))
        self.assertEqual(named, ["frontend/js/api.js", "frontend/js/offline-runtime.js"])
        runtime = _frontend_sources()["frontend/js/offline-runtime.js"]
        self.assertEqual(len(_SETTINGS_PATH.findall(runtime)), 1)
        self.assertIn("const PROBE_PATH = '/api/settings';", runtime)

    def test_a_second_settings_patch_is_found(self):
        source = "prksRequest('/api/settings', {\n    method: 'PATCH',\n    body: '{}',\n});\n"
        self.assertEqual(_settings_patches(source), 1)
        self.assertEqual(_settings_patches(source.replace("'PATCH'", "'patch'")), 1)
        self.assertEqual(_settings_patches("prksRequest('/api/settings')"), 0)
        headers_first = "fetch('/api/settings', { headers: { 'Content-Type': 'application/json' }, method: 'PATCH' })"
        self.assertEqual(_settings_patches(headers_first), 1)
        self.assertEqual(_settings_patches("fetch('/api/settings', { headers: {} }); x({ method: 'PATCH' })"), 0)
        self.assertTrue(_SETTINGS_PATH.search("const SETTINGS = '/api/settings';"))
        self.assertIsNone(_SETTINGS_PATH.search(_code_lines(" * reads `/api/settings` once\n")))
        glob_then_call = "load('./locales/*.json')\nprksRequest('/api/settings', { method: 'PATCH' })\n/** doc */\n"
        self.assertEqual(_settings_patches(_code_lines(glob_then_call)), 1)
