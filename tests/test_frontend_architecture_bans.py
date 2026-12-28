"""Bans that the frontend agent instructions name in one line.

Vue Router and Pinia would add a second route or state model. A second
QueryClient or a hand-written query key would split the server-read cache.
A type-check opt-out would hide errors in the durable sync scripts.
"""
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FRONTEND_APP = ROOT / "frontend-app"
FRONTEND_JS = ROOT / "frontend" / "js"
QUERY_CLIENT = FRONTEND_APP / "src" / "query" / "client.ts"
CHECKED_SYNC_SCRIPTS = ("local-store.js", "sync-runtime.js", "offline-runtime.js")

BANNED_PACKAGES = ("vue-router", "pinia", "vuex")
_BANNED = "|".join(BANNED_PACKAGES)
BANNED_IMPORT = re.compile(
    r"""(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"`](?:@[\w.-]+/)?(?:%s)(?:/[^'"`]*)?['"`]""" % _BANNED)
QUERY_CLIENT_CREATED = re.compile(r"\bnew\s+QueryClient\b")
LITERAL_QUERY_KEY = re.compile(r"\b(?:query|mutation)Key\s*:\s*\[")
TYPE_CHECK_OPT_OUT = re.compile(r"@ts-(?:ignore|nocheck)\b")


def banned_dependencies(package):
    names = set()
    for group in ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies"):
        names.update(package.get(group, {}))
    return sorted(name for name in names if name.rsplit("/", 1)[-1] in BANNED_PACKAGES)


def vue_sources():
    for pattern in ("*.ts", "*.vue"):
        for path in (FRONTEND_APP / "src").rglob(pattern):
            if ".test." in path.name or ".stories." in path.name or "test-support" in path.parts:
                continue
            yield path


def files_matching(pattern, paths):
    return sorted(path.relative_to(ROOT).as_posix() for path in paths
                  if pattern.search(path.read_text(encoding="utf-8")))


class FrontendArchitectureBanTests(unittest.TestCase):
    def test_no_vue_router_or_pinia(self):
        package = json.loads((FRONTEND_APP / "package.json").read_text(encoding="utf-8"))
        self.assertEqual(banned_dependencies(package), [])
        self.assertEqual(files_matching(BANNED_IMPORT, vue_sources()), [])

    def test_one_query_client(self):
        created = [path for path in vue_sources()
                   for _ in QUERY_CLIENT_CREATED.finditer(path.read_text(encoding="utf-8"))]
        self.assertEqual(created, [QUERY_CLIENT])

    def test_query_keys_come_from_the_key_module(self):
        self.assertEqual(files_matching(LITERAL_QUERY_KEY, vue_sources()), [])

    def test_the_durable_sync_scripts_keep_their_type_check(self):
        self.assertEqual(
            files_matching(TYPE_CHECK_OPT_OUT, [FRONTEND_JS / name for name in CHECKED_SYNC_SCRIPTS]), [])

    def test_the_bans_see_a_violation(self):
        self.assertEqual(banned_dependencies({"dependencies": {"vue": "3", "pinia": "3"},
                                              "devDependencies": {"vue-router": "5"}}), ["pinia", "vue-router"])
        self.assertEqual(banned_dependencies({"dependencies": {"@pinia/nuxt": "1", "@x/pinia": "1"}}), ["@x/pinia"])
        for text in ("import { createRouter } from 'vue-router'", 'import "pinia"', "await import('pinia')",
                     "export { useRoute } from 'vue-router/auto'", "const p = require('vuex')"):
            with self.subTest(text=text):
                self.assertIsNotNone(BANNED_IMPORT.search(text))
        self.assertIsNone(BANNED_IMPORT.search("import { route } from './vue-router-names'"))
        self.assertIsNotNone(QUERY_CLIENT_CREATED.search("const own = new QueryClient({})"))
        self.assertIsNotNone(LITERAL_QUERY_KEY.search("useQuery({ queryKey: ['/api/publishers'], queryFn })"))
        self.assertIsNone(LITERAL_QUERY_KEY.search("useQuery({ queryKey: prksQueryKeys.publishers.inUse() })"))
        self.assertIsNotNone(TYPE_CHECK_OPT_OUT.search("// @ts-ignore"))


if __name__ == "__main__":
    unittest.main()
