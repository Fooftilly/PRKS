"""Volumes of HathiTrust, read from answers of its Bibliographic API of 2027-01-01. No test reaches HathiTrust."""

from __future__ import annotations

import json
import ssl
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any, Optional, Union
from unittest import mock

from backend.domain.sources import hathitrust, registry
from backend.domain.sources.interface import Item, NotOffered, Unavailable, Wait
from backend.runtime import outbound

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "hathitrust"
API = "https://catalog.hathitrust.org/api/volumes/full/"
BOOK, GOOGLE, COPIES = "loc.ark:/13960/t8z89nm2r", "uc1.$b33751", "001509778"


def saved(name: str) -> bytes:
    return (FIXTURES / f"{name}.json").read_bytes()


def changed(name: str, change: Callable[[dict[str, Any]], object]) -> bytes:
    answer = json.loads(saved(name))
    change(answer)
    return json.dumps(answer).encode()


def coded(code: str, said: str = "Full view") -> bytes:
    return changed("partner", lambda answer: answer["items"][0].update(rightsCode=code, usRightsString=said))


def marc(old: str, new: str, name: str = "partner") -> bytes:
    def change(answer: dict[str, Any]) -> None:
        for record in answer["records"].values():
            assert old in record["marc-xml"], old
            record["marc-xml"] = record["marc-xml"].replace(old, new)
    return changed(name, change)


def item(identifier: str, answer: Union[bytes, Exception, None], address: str = "") -> Optional[Item]:
    said = mock.Mock(side_effect=[answer])
    with mock.patch.object(outbound, "fetch", said), mock.patch.object(outbound, "download") as download:
        try:
            return registry.describe(hathitrust.SOURCE, identifier)
        finally:
            said.assert_called_once_with(hathitrust.RECORD, API + (address or f"htid/{identifier}") + ".json")
            download.assert_not_called()


def known(identifier: str, answer: Union[bytes, str], address: str = "") -> Item:
    found = item(identifier, saved(answer) if isinstance(answer, str) else answer, address)
    assert found is not None
    return found


class ItemTests(unittest.TestCase):
    def test_a_volume_that_google_did_not_digitize_is_saved_by_hand(self) -> None:
        self.assertEqual(known(BOOK, "partner"), Item(
            BOOK, "book", {
                "title": "The whisky insurrection; a general view", "doc_type": "book", "author_text": "Wiley, Richard Taylor",
                "publisher": "Herald printing house", "location": "Elizabeth, Pa.", "year": "1912"},
            "public", pages=59, saving="by_hand", why_not="not_by_program", view="full"))

    def test_pages_are_counted_when_the_word_is_written_out(self) -> None:
        self.assertEqual(known(BOOK, marc("59 p.", "59 pages")).pages, 59)

    def test_only_members_get_the_whole_pdf_of_a_volume_from_google(self) -> None:
        found = known(GOOGLE, "google", "htid/uc1.%24b33751")
        self.assertEqual((found.id, found.saving, found.why_not, found.view, found.pages), (GOOGLE, "by_hand", "members", "full", 462))

    def test_a_volume_without_its_digitizer_promises_no_whole_pdf(self) -> None:
        self.assertEqual(known(BOOK, marc('<subfield code="s">ia</subfield>', "")).why_not, "members")

    def test_a_volume_of_a_set_has_its_number_and_no_year_of_the_set(self) -> None:
        found = known("nyp.33433081838165", "volume")
        self.assertTrue(found.fields["title"].endswith("Babylon, Media, and Persia, v. 2"), found.fields["title"])
        self.assertEqual((found.fields.get("year"), found.pages, found.saving), (None, None, "by_hand"))

    def test_a_volume_that_can_only_be_searched_has_no_pdf(self) -> None:
        found = known("mdp.39015025315527", "search_only")
        self.assertEqual((found.view, found.saving, found.why_not, found.rights, found.fields["isbn"], found.fields["author_text"]),
                         ("search", "none", "search_only", "In copyright", "0030110408", "Hirschman, I. I."))

    def test_a_volume_of_a_journal_can_be_open_in_one_country_only(self) -> None:
        found = known("osu.32435026719484", "journal")
        self.assertEqual((found.medium, found.fields["doc_type"], found.view, found.saving, found.rights),
                         ("other", "misc", "us", "by_hand", "Public domain in the United States"))
        self.assertEqual(known("uc1.31822020399747", "journal").view, "search")

    def test_the_view_and_the_rights_follow_the_code(self) -> None:
        for code, said, view, rights in (
                ("pd", "Full view", "full", "public"), ("cc-zero", "Full view", "full", "public"),
                ("cc-by-nc-4.0", "Full view", "full", "CC BY-NC 4.0"), ("ic-world", "Full view", "full", "In copyright, open by permission"),
                ("icus", "Limited (search-only)", "not_us", "In copyright in the United States"),
                ("und", "Limited (search-only)", "search", ""), ("orph", "Limited (search-only)", "search", "In copyright"),
                ("later", "Full view", "full", ""), ("later", "Something else", "search", "")):
            with self.subTest(code=code, said=said):
                found = known(BOOK, coded(code, said))
                self.assertEqual((found.view, found.rights, found.saving), (view, rights, "none" if view == "search" else "by_hand"))

    def test_a_record_of_one_volume_is_that_volume(self) -> None:
        found = known("100510805", "one_volume", "recordnumber/100510805")
        self.assertEqual((found.id, found.saving, found.fields["author_text"]), ("hvd.hnpucm", "by_hand", "Cionini, Alete"))

    def test_a_record_of_several_volumes_is_not_one_document(self) -> None:
        found = known(COPIES, "copies", f"recordnumber/{COPIES}")
        self.assertEqual((found.id, found.saving, found.why_not, found.view, found.fields["title"]),
                         (COPIES, "none", "volume", "", "Hunting and adventure in the Arctic"))
        # The same record, as an old address writes it.
        self.assertEqual(known("1509778", "copies", "recordnumber/1509778").id, COPIES)

    def test_a_name_keeps_the_number_of_a_ruler_and_the_offices_of_a_government(self) -> None:
        old = '<subfield code="a">Wiley, Richard Taylor,</subfield>'
        king = '<subfield code="a">Frederick</subfield><subfield code="b">II,</subfield><subfield code="c">King of Prussia,</subfield>'
        self.assertEqual(known(BOOK, marc(old, king)).fields["author_text"], "Frederick II")
        office = ('<datafield tag="110" ind1="1" ind2=" "><subfield code="a">United States.</subfield>'
                  '<subfield code="b">Department of State.</subfield><subfield code="b">Historical Office.</subfield></datafield>')
        found = known(BOOK, marc('<datafield tag="100"', office + '<datafield tag="199"'))
        self.assertEqual(found.fields["author_text"], "United States. Department of State. Historical Office")

    def test_a_manuscript_is_unpublished(self) -> None:
        found = known(BOOK, marc("<leader>00697nam", "<leader>00697ntm"))
        self.assertEqual((found.medium, found.fields["doc_type"]), ("other", "unpublished"))

    def test_no_volume_is_none(self) -> None:
        self.assertIsNone(item("mdp.1", saved("not_found")))
        self.assertIsNone(item("mdp.1", None))

    def test_another_answer_is_no_answer(self) -> None:
        entity = marc("<collection", "<!DOCTYPE collection [<!ENTITY a 'b'>]><collection")
        for broken in (b"", b"<html>", b"[]", b"{}"[:1], saved("google"), saved("partner")[:900], marc("</record>", ""), entity,
                       changed("partner", lambda answer: answer.update(records=[])), changed("partner", lambda answer: answer.update(items=[])),
                       changed("partner", lambda answer: answer["items"][0].update(fromRecord="000000001")),
                       marc('<controlfield tag="001">', '<controlfield tag="001">9'), OSError("answer too large")):
            with self.subTest(broken=broken[:60] if isinstance(broken, bytes) else broken), self.assertRaises(Unavailable):
                item(BOOK, broken)

    def test_the_wait_after_a_429_is_told(self) -> None:
        with self.assertRaises(Wait) as caught:
            item(BOOK, outbound.Paused("HathiTrust", 40))
        self.assertEqual(caught.exception.seconds, 40)

    def test_a_refused_certificate_is_reported(self) -> None:
        with mock.patch.object(registry.security_events, "record") as record, self.assertRaises(Unavailable):
            item(BOOK, ssl.SSLCertVerificationError("no"))
        record.assert_called_once()


class SavingTests(unittest.TestCase):
    def test_no_program_downloads_its_pdf(self) -> None:
        with mock.patch.object(outbound, "download") as download, mock.patch.object(outbound, "fetch") as fetch, \
                self.assertRaises(NotOffered), registry.take_pdf(hathitrust.SOURCE, BOOK, "book.pdf"):
            pass
        download.assert_not_called()
        fetch.assert_not_called()

    def test_only_the_api_for_records_is_declared(self) -> None:
        self.assertEqual([one.hosts for one in hathitrust.SOURCE.services], [{"catalog.hathitrust.org"}])
        self.assertEqual((hathitrust.LIMIT.at_once, hathitrust.SOURCE.saving, hathitrust.SOURCE.open_pdf), (1, "by_hand", None))

    def test_a_person_says_that_a_pdf_is_from_it(self) -> None:
        origin = registry.stated("hathitrust", BOOK, "", "public")
        self.assertEqual(origin.columns(), {
            "origin_source": "hathitrust", "origin_ref": BOOK, "origin_url": f"https://babel.hathitrust.org/cgi/pt?id={BOOK}",
            "origin_version": None, "origin_rights": "public"})


class IdentifierTests(unittest.TestCase):
    def test_an_identifier_is_a_library_and_its_number_or_a_record(self) -> None:
        for identifier in (BOOK, GOOGLE, COPIES, "mdp.39015067258833", "coo1.ark:/13960/t1kh1586f"):
            self.assertTrue(hathitrust.SOURCE.is_id(identifier))
        for identifier in ("mdp", "mdp.", "mdp.1/2", "mdp.ark:/13960/../x", "mdp.1?x", "mdp.1&x", "MDP.1", "mdp.1٠", "mdp.1\n", "12345", "$b1.2"):
            with self.subTest(identifier=identifier):
                self.assertFalse(hathitrust.SOURCE.is_id(identifier))
