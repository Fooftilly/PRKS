"""Node selftest and module boundaries of the durable local store (local-store.js).

Durable user-owned state lives in a different IndexedDB database from the
disposable download cache, so no bug in cache clearing can reach
unsynchronized work.
"""
import os
import re
import shutil
import subprocess
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_JS = os.path.join(_PROJECT_DIR, "frontend", "js")
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_local_store_selftest.js")


def _code(name: str) -> str:
    """The module without comments: prose names the other database to explain it."""
    with open(os.path.join(_JS, name), encoding="utf-8") as fh:
        src = fh.read()
    src = re.sub(r"/\*[\s\S]*?\*/", "", src)
    return re.sub(r"//[^\n]*", "", src)


class FrontendLocalStoreTests(unittest.TestCase):
    def test_the_cache_modules_cannot_reach_durable_state(self):
        for name in ("offline-store.js", "offline-runtime.js"):
            with self.subTest(module=name):
                self.assertNotRegex(
                    _code(name),
                    r"createPrksLocalStore|resetDurableLocalState|prks-local|dbName\('local'\)",
                )

    def test_the_durable_store_only_persists(self):
        self.assertNotRegex(
            _code("local-store.js"),
            r"\bdocument\.|\bfetch\s*\(|prksRequest|prksNavigate|prksOfflineRuntimeState|"
            r"createPrksOfflineStore|prks-offline|dbName\('offline'\)",
        )

    def test_the_device_id_is_not_derived_from_the_device(self):
        self.assertNotRegex(
            _code("local-store.js"), r"userAgent|navigator\.platform|hostname|\bscreen\."
        )

    def test_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for local store tests"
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
