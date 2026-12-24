"""A CSL file with a document type or entity declaration is refused before it is parsed (ASVS 1.5.1)."""

from __future__ import annotations

import unittest
from unittest import mock
from xml.etree import ElementTree

from backend.domain.works.custom_citation_styles import StyleRefused, check_style

_NS = 'xmlns="http://purl.org/net/xbiblio/csl"'
_BODY = (f'<style {_NS} class="in-text" version="1.0"><info><title>T</title></info>'
         '<citation><layout><text variable="title"/></layout></citation>'
         '<bibliography><layout><text variable="title"/></layout></bibliography></style>')


class CslDeclarationTests(unittest.TestCase):
    def test_a_plain_style_is_accepted(self) -> None:
        self.assertEqual(check_style(_BODY)[0], "T")

    def test_every_declaration_is_refused_and_never_parsed(self) -> None:
        declarations = (
            '<!DOCTYPE style SYSTEM "file:///etc/passwd">',
            '<!DOCTYPE style [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>',
            '<!DOCTYPE style [<!ENTITY % p SYSTEM "http://example.test/p.dtd"> %p;]>',
            '<!DOCTYPE style [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;&a;">]>',
            "<!doctype style>",
            "<! DOCTYPE style>",
            '<!ENTITY a "x">',
        )
        for declaration in declarations:
            with self.subTest(declaration=declaration), mock.patch.object(ElementTree, "fromstring") as parse:
                with self.assertRaises(StyleRefused) as refused:
                    check_style('<?xml version="1.0"?>\n' + declaration + _BODY.replace("<title>T", "<title>&xxe;T"))
                self.assertEqual(str(refused.exception), "The file is not a CSL style.")
                parse.assert_not_called()

    def test_an_undeclared_entity_is_invalid_xml(self) -> None:
        with self.assertRaises(StyleRefused) as refused:
            check_style(_BODY.replace("<title>T", "<title>&xxe;T"))
        self.assertEqual(str(refused.exception), "The file is not valid XML, so it is not a CSL style.")


if __name__ == "__main__":
    unittest.main()
