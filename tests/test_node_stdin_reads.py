"""Node helpers read a pipe as bytes, then decode.

On Node 24, a utf8 `readFileSync` of a large pipe aborts with glibc heap
corruption in about 1 of 100 runs. Reading a Buffer first does not.
"""

import pathlib
import re
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
DECODING_READ = re.compile(r"""readFileSync\(\s*(0|['"]/dev/stdin['"])\s*,""")


class NodeStdinReadTests(unittest.TestCase):
    def test_no_helper_decodes_while_it_reads_a_pipe(self):
        tracked = subprocess.run(['git', 'ls-files', '*.py', '*.js', '*.mjs', '*.cjs', '*.ts'],
                                 cwd=ROOT, capture_output=True, text=True, check=True).stdout.split()
        found = [path for path in tracked
                 if 'node_modules/' not in path and DECODING_READ.search((ROOT / path).read_text(errors='replace'))]
        self.assertEqual(found, [])


if __name__ == '__main__':
    unittest.main()
