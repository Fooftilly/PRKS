"""Formatted citations: a ``format_csl`` item through the shipped citeproc-js and CSL styles."""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

from backend.domain.works.csl_format import format_csl

_VENDOR = Path(__file__).resolve().parents[1] / "frontend" / "vendor"

_FORMAT_JS = r"""
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const vendor = process.argv[1]
const read = (path) => readFileSync(join(vendor, path), 'utf8')
const CSL = new Function(read('citeproc/citeproc.js') + '\nreturn CSL')()
const locale = read('csl/locales-en-US.xml')
const { items, style } = JSON.parse(readFileSync(0).toString('utf8'))
const styleText = read(`csl/${style}.csl`)
const entries = items.map((item) => {
  const sys = { retrieveLocale: () => locale, retrieveItem: () => item }
  const engine = new CSL.Engine(sys, styleText, 'en-US')
  engine.setOutputFormat('text')
  engine.updateItems([item.id])
  return engine.makeBibliography()[1][0].trim()
})
process.stdout.write(JSON.stringify(entries))
"""


def formatted(style: str, dois: list[str], **fields: str) -> list[str]:
    """One bibliography entry per stored DOI, each formatted on its own."""
    node = shutil.which("node")
    assert node is not None, "node is required for formatted citation tests"
    work = {"doc_type": "article", "title": "Sample title", "author_text": "Doe, Jane", "year": "2020",
            "journal": "Journal", **fields}
    items = [format_csl("W-1", {**work, "doi": doi}, [], video=False) for doi in dois]
    proc = subprocess.run([node, "-e", _FORMAT_JS, str(_VENDOR)], input=json.dumps({"items": items, "style": style}),
                          capture_output=True, text=True, encoding="utf-8", timeout=60, check=False)
    if proc.returncode:
        raise AssertionError(proc.stderr)
    return json.loads(proc.stdout)


class FormattedDoiTests(unittest.TestCase):
    SPELLINGS = ["10.1234/abc", "doi:10.1234/abc", "DOI: 10.1234/abc", "https://doi.org/10.1234/abc",
                 "http://dx.doi.org/10.1234/abc"]
    INVALID = ["", "not a doi", "10.1234/a b", "https://doi.org/10.1234/abc?x=1"]

    def assert_entries(self, style: str, dois: list[str], expected: str, **fields: str) -> None:
        for doi, entry in zip(dois, formatted(style, dois, **fields), strict=True):
            with self.subTest(style=style, doi=doi):
                self.assertEqual(entry, expected)

    def test_apa_prints_one_resolver_prefix_for_every_doi_spelling(self):
        self.assert_entries("apa", self.SPELLINGS,
                            "Doe, J. (2020). Sample title. Journal. https://doi.org/10.1234/abc")

    def test_nlm_prints_one_doi_label_for_every_doi_spelling(self):
        self.assert_entries("nlm-citation-sequence", self.SPELLINGS,
                            "1. Doe J. Sample title. Journal. 2020. doi:10.1234/abc")

    def test_an_invalid_doi_prints_no_doi_and_leaves_the_url(self):
        self.assert_entries("apa", self.INVALID, "Doe, J. (2020). Sample title. Journal. https://example.org/a",
                            source_url="https://example.org/a")
        for entry in formatted("nlm-citation-sequence", self.INVALID, source_url="https://example.org/a"):
            self.assertNotIn("doi", entry)
            self.assertTrue(entry.endswith("https://example.org/a"), entry)


if __name__ == "__main__":
    unittest.main()
