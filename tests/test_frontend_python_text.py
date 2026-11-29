"""`python-text.js` strips exactly what Python's `str.strip()` strips."""
import json
import pathlib
import subprocess
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]

# Every code point the helper strips, for comparison with str.isspace().
_SCRIPT = """
const strip = require(process.argv[1]).pythonStrip;
const out = [];
for (let c = 0; c <= 0x10ffff; c += 1) {
    if (c >= 0xd800 && c <= 0xdfff) continue;
    if (strip('a' + String.fromCodePoint(c)) === 'a') out.push(c);
}
process.stdout.write(JSON.stringify(out));
"""


class PythonTextTests(unittest.TestCase):
    def test_strip_matches_python(self):
        proc = subprocess.run(
            ['node', '-e', _SCRIPT, str(ROOT / 'frontend' / 'js' / 'python-text.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        expected = [c for c in range(sys.maxunicode + 1)
                    if not 0xD800 <= c <= 0xDFFF and chr(c).isspace()]
        self.assertEqual(json.loads(proc.stdout), expected)


if __name__ == '__main__':
    unittest.main()
