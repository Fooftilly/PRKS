"""`name-order.js` sorts names as `prks.name_order` does (tests/pg/test_name_order.py has the same list)."""
import json
import pathlib
import re
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
NAMES = ROOT / 'tests' / 'fixtures' / 'name_order.json'

_SCRIPT = """
const { compareNames } = require(process.argv[1]);
const names = require(process.argv[2]);
process.stdout.write(JSON.stringify(names.slice().reverse().sort(compareNames)));
"""


class NameOrderTests(unittest.TestCase):
    def test_numbers_accents_and_other_scripts(self):
        proc = subprocess.run(
            ['node', '-e', _SCRIPT, str(ROOT / 'frontend' / 'js' / 'name-order.js'), str(NAMES)],
            cwd=ROOT, capture_output=True, text=True, encoding='utf-8', timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout), json.loads(NAMES.read_text(encoding='utf-8')))

    def test_the_page_loads_it_before_every_script_that_uses_it(self):
        frontend = ROOT / 'frontend'
        scripts = re.findall(r'<script src="(/js/[^"]+)"', (frontend / 'index.html').read_text(encoding='utf-8'))
        users = [name for name in scripts if re.search(
            r'\bprks(CompareNames|PersonSortName)\b', (frontend / name[1:]).read_text(encoding='utf-8'))]
        self.assertGreater(len(users), 2)
        self.assertEqual(users[0], '/js/name-order.js')


if __name__ == '__main__':
    unittest.main()
