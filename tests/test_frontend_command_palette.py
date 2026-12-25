"""Script order and Node selftest of the command palette."""
import os
import shutil
import subprocess
import unittest

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_FRONTEND = os.path.join(_PROJECT_DIR, "frontend")
_INDEX = os.path.join(_FRONTEND, "index.html")
_PALETTE = os.path.join(_FRONTEND, "js", "command-palette.js")
_RUNNER = os.path.join(_PROJECT_DIR, "tests", "browser", "run_command_palette_selftest.js")


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class FrontendCommandPaletteTests(unittest.TestCase):
    def test_palette_module_loads_before_app(self):
        html = _read(_INDEX)
        pal_at = html.find('src="/js/command-palette.js"')
        app_at = html.find('src="/js/app.js"')
        sel_at = html.find('src="/js/work-selection.js"')
        codec_at = html.find('src="/js/search-query-codec.js"')
        self.assertNotEqual(pal_at, -1)
        self.assertNotEqual(app_at, -1)
        self.assertNotEqual(codec_at, -1)
        self.assertLess(sel_at, codec_at)
        self.assertLess(codec_at, pal_at)
        self.assertLess(pal_at, app_at)
        self.assertTrue(os.path.isfile(_PALETTE))

    def test_node_selftest(self):
        node = shutil.which("node")
        assert node is not None, "node is required for command-palette tests"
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
