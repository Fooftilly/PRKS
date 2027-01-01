"""Items of Gallica, read from answers of the gateway of the BnF of 2026-12-31. No test reaches the BnF."""

from __future__ import annotations

import ssl
import unittest
from pathlib import Path
from typing import Optional, Union
from unittest import mock

from backend.domain.sources import gallica, registry
from backend.domain.sources.interface import Item, NotOffered, Unavailable, Wait
from backend.runtime import outbound

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "gallica"
RECORD = "https://openapi.bnf.fr/document/oaidc/gallica/1.0.0/OAIRecord?ark="
PICTURE = "https://openapi.bnf.fr/image/gallica/1.0.0/ark:/12148/%s.lowres"


def saved(name: str) -> bytes:
    return (FIXTURES / f"{name}.xml").read_bytes()


def item(identifier: str, answer: Union[bytes, Exception, None]) -> Optional[Item]:
    said = mock.Mock(side_effect=[answer])
    with mock.patch.object(outbound, "fetch", said):
        try:
            return registry.describe(gallica.SOURCE, identifier)
        finally:
            said.assert_called_once_with(gallica.RECORD, RECORD + identifier.split("/")[0])


def known(identifier: str, answer: Union[bytes, str]) -> Item:
    found = item(identifier, saved(answer) if isinstance(answer, str) else answer)
    assert found is not None
    return found


class ItemTests(unittest.TestCase):
    def test_a_book_in_the_public_domain_is_saved_by_hand(self) -> None:
        self.assertEqual(known("bpt6k70861t", "book"), Item(
            "bpt6k70861t", "book", {
                "title": "Les fleurs du mal", "doc_type": "book", "author_text": "Baudelaire, Charles",
                "publisher": "Poulet-Malassis et De Broise", "location": "Paris", "year": "1857"},
            "public", pages=248, saving="by_hand", why_not="not_by_program", picture_url=PICTURE % "bpt6k70861t"))

    def test_the_years_and_the_volumes_of_a_set_are_not_those_of_one_volume(self) -> None:
        found = known("bpt6k9735486s", "volumes")
        self.assertEqual((found.fields["title"], found.fields["author_text"], found.fields.get("year"), found.pages),
                         ("Histoire du droit civil de Rome et du droit français. Tome 6", "Laferrière, Firmin", None, None))

    def test_a_manuscript_is_unpublished_and_names_each_of_its_people(self) -> None:
        found = known("btv1b8449691v", "manuscript")
        self.assertEqual((found.medium, found.saving, found.fields), ("other", "by_hand", {
            "title": "Grande Bible historiale complétée", "doc_type": "unpublished",
            "author_text": "Maître du livre d'heures de Johannette Ravenelle; Maître du Couronnement de la Vierge"}))

    def test_an_issue_has_its_day_in_the_title(self) -> None:
        found = known("bpt6k285007b", "issue")
        self.assertEqual((found.saving, found.fields), ("by_hand", {
            "title": "Figaro : journal non politique, 01 janvier 1900", "doc_type": "misc", "publisher": "Figaro",
            "location": "Paris", "year": "1900", "published_date": "1900-01-01"}))

    def test_a_periodical_is_not_one_document(self) -> None:
        for asked, kept in (("cb34355551z", "cb34355551z/date"), ("cb34355551z/date", "cb34355551z/date"),
                            ("cb34355551z/date19000101", "cb34355551z/date19000101")):
            with self.subTest(asked=asked):
                found = known(asked, "periodical")
                self.assertEqual((found.id, found.saving, found.why_not, found.picture_url, found.fields["title"]),
                                 (kept, "none", "issue", "", "Le Figaro (Paris. 1854)"))

    def test_a_day_belongs_to_a_periodical_only(self) -> None:
        self.assertEqual(known("bpt6k70861t/date1900", "book").id, "bpt6k70861t")

    def test_a_sound_has_no_pdf(self) -> None:
        found = known("bpt6k127780h", "sound")
        self.assertEqual((found.medium, found.saving, found.why_not, found.fields["doc_type"]), ("audio", "none", "no_pdf", "online"))

    def test_only_what_the_record_calls_public_domain_can_be_saved(self) -> None:
        found = known("bpt6k3321984z", "restricted")
        self.assertEqual((found.saving, found.why_not, found.rights, found.pages, found.fields["author_text"], found.fields["isbn"]), (
            "none", "not_public", "conditions spécifiques d'utilisation - Projet de numérisation des indisponibles", 125,
            "Tadjo, Véronique", "2218023121"))
        silent = saved("book").replace(b"<dc:rights", b"<dc:other").replace(b"</dc:rights>", b"</dc:other>")
        found = known("bpt6k70861t", silent)
        self.assertEqual((found.saving, found.why_not, found.rights), ("none", "not_public", ""))

    def test_the_conditions_of_a_lender_stand_beside_public_domain(self) -> None:
        found = known("btv1b525095741", "conditions")
        self.assertEqual((found.saving, found.rights), (
            "by_hand", "Conditions spécifiques d'utilisation (sous convention BnF-ADM-2024-011823-01); domaine public"))

    def test_an_item_that_not_everybody_may_see_is_closed(self) -> None:
        found = known("bpt6k70861t", saved("book").replace(b"<visibility_rights>all<", b"<visibility_rights>bnf<"))
        self.assertEqual((found.saving, found.why_not), ("none", "closed"))

    def test_a_name_loses_its_years_and_its_roles(self) -> None:
        for named, author in (("Dumas, A. Auteur du texte. Illustrateur", "Dumas, A"), ("Paris. Conseil municipal. Auteur du texte", "Paris. Conseil municipal"),
                              ("Pervititch, Jacques (188.-19..). Fonction indéterminée", "Pervititch, Jacques"),
                              ("Amato, Pasquale (1878-1942). Baryton (voix)", "Amato, Pasquale"), ("Ivry (Val-de-Marne). Auteur du texte", "Ivry (Val-de-Marne)"),
                              ("Académie du Morvan", "Académie du Morvan"), ("One; Two. Auteur du texte", None), ("(1" * 400, None)):
            with self.subTest(named=named[:50]):
                found = known("bpt6k70861t", saved("book").replace("Baudelaire, Charles. Auteur du texte".encode(), named.encode()))
                self.assertEqual(found.fields.get("author_text"), author)

    def test_no_item_is_none(self) -> None:
        # The gateway answers 404 for a document it does not know.
        self.assertIsNone(item("bpt6k0000000x", None))

    def test_another_answer_is_no_answer(self) -> None:
        for broken in (b"", b"<html>", b"<results/>", b'{"status":429}', saved("volumes"), saved("book")[:2000],
                       saved("book").replace(b"oai:bnf.fr:gallica/", b"oai:example/"), saved("book").replace(b"bpt6k70861t</identifier>", b"</identifier>"),
                       b"<!DOCTYPE results [<!ENTITY a 'b'>]>" + saved("book").split(b"?>", 1)[1], OSError("answer too large")):
            with self.subTest(broken=broken[:60] if isinstance(broken, bytes) else broken), self.assertRaises(Unavailable):
                item("bpt6k70861t", broken)

    def test_the_wait_after_a_429_is_told(self) -> None:
        with self.assertRaises(Wait) as caught:
            item("bpt6k70861t", outbound.Paused("Gallica", 40))
        self.assertEqual(caught.exception.seconds, 40)

    def test_a_refused_certificate_is_reported(self) -> None:
        with mock.patch.object(registry.security_events, "record") as record, self.assertRaises(Unavailable):
            item("bpt6k70861t", ssl.SSLCertVerificationError("no"))
        record.assert_called_once()


class SavingTests(unittest.TestCase):
    def test_no_program_downloads_its_pdf(self) -> None:
        with mock.patch.object(outbound, "download") as download, mock.patch.object(outbound, "fetch") as fetch, \
                self.assertRaises(NotOffered), registry.take_pdf(gallica.SOURCE, "bpt6k70861t", "bpt6k70861t.pdf"):
            pass
        download.assert_not_called()
        fetch.assert_not_called()

    def test_a_person_says_that_a_pdf_is_from_it(self) -> None:
        origin = registry.stated("gallica", "bpt6k70861t", "", "public")
        self.assertEqual(origin.columns(), {
            "origin_source": "gallica", "origin_ref": "bpt6k70861t", "origin_url": "https://gallica.bnf.fr/ark:/12148/bpt6k70861t",
            "origin_version": None, "origin_rights": "public"})

    def test_requests_stay_below_the_fifty_pictures_a_minute(self) -> None:
        self.assertLessEqual(60 / gallica.LIMIT.seconds_between, 50)
        self.assertIs(registry.limit_of(PICTURE % "bpt6k70861t"), gallica.LIMIT)


class IdentifierTests(unittest.TestCase):
    def test_an_identifier_has_small_ascii_letters_and_digits_only(self) -> None:
        for identifier in ("bpt6k70861t", "btv1b8449691v", "cb34355551z/date", "cb34355551z/date1900"):
            self.assertTrue(gallica.SOURCE.is_id(identifier))
        for identifier in ("bpt6k7٠861t", "BPT6K70861T", "bpt6k70861t/f1", "cb34355551z/date190001011", "bpt6k70861t\n", "../bpt6k", "bpt6k"):
            with self.subTest(identifier=identifier):
                self.assertFalse(gallica.SOURCE.is_id(identifier))
