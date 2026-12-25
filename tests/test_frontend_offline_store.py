"""Structural + Node regressions for the disposable IndexedDB client cache (offline-store.js)."""
import os
import shutil
import subprocess
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_STORE = os.path.join(_FRONTEND, "js", "offline-store.js")
_INDEX = os.path.join(_FRONTEND, "index.html")
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_offline_store_selftest.js")
_UNIT_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_offline_store_unit_selftest.js")


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class FrontendOfflineStoreTests(unittest.TestCase):
    def test_files_exist(self):
        self.assertTrue(os.path.isfile(_STORE))
        self.assertTrue(os.path.isfile(_RUNNER))

    def test_loaded_before_api_after_request_coordinator(self):
        html = _read(_INDEX)
        coord_at = html.find('src="/js/request-coordinator.js"')
        idb_at = html.find('src="/vendor/idb/idb.min.js"')
        store_at = html.find('src="/js/offline-store.js"')
        api_at = html.find('src="/js/api.js"')
        self.assertNotEqual(coord_at, -1)
        self.assertNotEqual(idb_at, -1)
        self.assertNotEqual(store_at, -1)
        self.assertNotEqual(api_at, -1)
        self.assertLess(coord_at, idb_at)
        self.assertLess(idb_at, store_at)
        self.assertLess(store_at, api_at)

    def test_every_write_commits_through_one_transaction(self):
        self.assertEqual(_read(_STORE).count("'readwrite'"), 2)  # commit() and the epoch fence

    def test_unit_node_selftest(self):
        proc = subprocess.run(
            ["node", _UNIT_RUNNER],
            cwd=_PROJECT_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
            timeout=120,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + "\n" + proc.stderr)
        self.assertIn("offline store unit checks passed", proc.stdout)

    def test_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for offline store tests"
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
