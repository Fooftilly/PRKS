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

    def test_a_name_stands_under_the_letter_that_the_order_gives_it(self):
        names = {'Baars': 'B', 'đilas': 'D', 'Čolić': 'C', 'Łukasz': 'L', 'Ærø': 'A', 'Øster': 'O', 'ßa': 'S',
                 'Žižek': 'Z', 'Þór': 'Þ', '': '#', '50 Cent': '#', "'t Hooft": '#', 'Андрић': 'Cyrl',
                 'Ωmega': 'Grek', '孔子': 'Hani', 'ক': 'Beng', 'ก': 'Thai', 'ཀ': 'Tibt',
                 'ひ': 'Jpan', 'ʿAbduh': 'A', 'ʾIbrāhīm': 'I', 'ʻOkina': 'O', 'ʿعبده': 'Arab', 'ʿ': 'Zzzz', '\U00010400': 'Zzzz'}
        script = ('const { nameLetter } = require(process.argv[1]);'
                  'process.stdout.write(JSON.stringify(JSON.parse(process.argv[2]).map(nameLetter)));')
        proc = subprocess.run(
            ['node', '-e', script, str(ROOT / 'frontend' / 'js' / 'name-order.js'), json.dumps(list(names))],
            cwd=ROOT, capture_output=True, text=True, encoding='utf-8', timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout), list(names.values()))

    def test_the_page_loads_it_before_every_script_that_uses_it(self):
        frontend = ROOT / 'frontend'
        scripts = re.findall(r'<script src="(/js/[^"]+)"', (frontend / 'index.html').read_text(encoding='utf-8'))
        users = [name for name in scripts if re.search(
            r'\bprksCompareNames\b', (frontend / name[1:]).read_text(encoding='utf-8'))]
        self.assertGreater(len(users), 2)
        self.assertEqual(users[0], '/js/name-order.js')


if __name__ == '__main__':
    unittest.main()
