"""`python-text.js` strips and splits exactly as Python's `str.strip()` and `str.split()` do."""
import json
import pathlib
import subprocess
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]

# Every code point each helper treats as whitespace, for comparison with str.isspace().
_SCRIPT = """
const { pythonStrip, pythonWords } = require(process.argv[1]);
const stripped = [];
const split = [];
for (let c = 0; c <= 0x10ffff; c += 1) {
    if (c >= 0xd800 && c <= 0xdfff) continue;
    const ch = String.fromCodePoint(c);
    if (pythonStrip('a' + ch) === 'a') stripped.push(c);
    if (pythonWords('a' + ch + 'b') === 'a b') split.push(c);
}
process.stdout.write(JSON.stringify({ stripped, split }));
"""


class PythonTextTests(unittest.TestCase):
    def test_strip_and_split_match_python(self):
        proc = subprocess.run(
            ['node', '-e', _SCRIPT, str(ROOT / 'frontend' / 'js' / 'python-text.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        expected = [c for c in range(sys.maxunicode + 1)
                    if not 0xD800 <= c <= 0xDFFF and chr(c).isspace()]
        found = json.loads(proc.stdout)
        self.assertEqual(found['stripped'], expected)
        self.assertEqual(found['split'], expected)
        self.assertEqual([c for c in expected if ' '.join(('a' + chr(c) + 'b').split()) != 'a b'], [])

    def test_words_match_python_join_split(self):
        cases = ['', ' ', 'a', ' Beta ', 'Beta \u3000Gamma', '\u0085Beta', '\ufeffOne', 'a\t\n b  c ']
        proc = subprocess.run(
            ['node', '-e', 'const { pythonWords } = require(process.argv[1]);'
             'process.stdout.write(JSON.stringify(JSON.parse(process.argv[2]).map(pythonWords)));',
             str(ROOT / 'frontend' / 'js' / 'python-text.js'), json.dumps(cases)],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout), [' '.join(case.split()) for case in cases])


if __name__ == '__main__':
    unittest.main()
