"""The outside sources as a whole (``docs/sources.md``): what is true for every adapter."""

from __future__ import annotations

import inspect
import json
import re
import sys
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import urlsplit

from backend.domain.sources import registry
from backend.domain.sources.interface import Item, NotOffered, Pdf, Unavailable, Wait
from backend.domain.works import citation, lifecycle_rules, source_rules, video_details, video_sites
from backend.media import person_image
from backend.runtime import outbound
from scripts import write_sources
from tests.source_fixtures import LANTERN, VAULT, invented

ROOT = Path(__file__).resolve().parents[1]
#: `frontend-app/src/domain/sources.test.ts` reads the same file.
KNOWN = json.loads((ROOT / "tests" / "fixtures" / "sources.json").read_text(encoding="utf-8"))


class AdapterTests(unittest.TestCase):
    def test_every_address_names_the_same_item_as_in_the_browser(self) -> None:
        self.assertEqual({one["source"] for one in KNOWN["items"]}, set(registry.SOURCES))
        for one in KNOWN["items"]:
            for address in [*one["addresses"], one["page"]]:
                with self.subTest(address=address):
                    self.assertEqual(registry.read_address(address), (one["source"], one["id"]))
            self.assertEqual(registry.SOURCES[one["source"]].page_of(one["id"]), one["page"])
        for address in KNOWN["others"]:
            with self.subTest(address=address):
                self.assertIsNone(registry.read_address(address))

    def test_the_rules_of_the_browser_are_current(self) -> None:
        self.assertEqual(write_sources.ARTIFACT.read_text(encoding="utf-8"), write_sources.render(),
                         "run python scripts/write_sources.py")

    def test_an_adapter_names_no_host_that_it_does_not_declare(self) -> None:
        for source in registry.SOURCES.values():
            hosts = {*source.hosts, *(host for service in source.services for host in service.hosts)}
            pages = [source.page, *([source.player.address] if source.player else [])]
            module = inspect.getsource(sys.modules[source.describe.__module__])
            # `{http://…}` is the namespace of an XML element.
            for address in [*pages, *re.findall(r"(?<!\{)https?://[A-Za-z0-9.-]+", module)]:
                with self.subTest(source=source.id, address=address):
                    self.assertIn(urlsplit(address).hostname, hosts)

    def test_a_picture_of_a_source_counts_in_its_limit_wherever_it_is_loaded(self) -> None:
        from backend.api import common, persons, remote_images

        source = next(iter(registry.SOURCES.values()))
        url = f"https://{source.hosts[0]}/picture"
        for module, load in ((person_image, common.picture_preview), (remote_images, remote_images._prepare), (persons, persons._fetched)):
            for address, limit in ((url, source.limit), ("https://pictures.example/a", None), ("https://[", None)):
                with self.subTest(load=load.__name__, address=address), \
                        mock.patch.object(module, "fetch_and_prepare", return_value=None) as fetch:
                    load(address)
                    self.assertIs(fetch.call_args.kwargs["limit"], limit)

    def test_an_adapter_declares_what_belongs_together(self) -> None:
        for source in registry.SOURCES.values():
            with self.subTest(source=source.id):
                self.assertEqual(source.saving == "automatic", source.open_pdf is not None)
                for service in source.services:
                    self.assertIs(service.limit, source.limit)

    def test_only_an_adapter_knows_the_name_of_a_source(self) -> None:
        names = "|".join(re.escape(one) for source in registry.SOURCES.values() for one in (source.id, source.name))
        asked = re.compile(r"(?:provider|source|kind)\S*\s*(?:===?|!==?|in)\s*\W?['\"](?:%s)['\"]" % names)
        for folder, endings in (("backend", (".py",)), ("frontend-app/src", (".ts", ".vue")), ("frontend/js", (".js",))):
            for path in (ROOT / folder).rglob("*"):
                if path.suffix not in endings or ".test." in path.name or path.is_relative_to(ROOT / "backend/domain/sources"):
                    continue
                with self.subTest(path=path.name):
                    self.assertIsNone(asked.search(path.read_text(encoding="utf-8")))


class InventedSourceTests(unittest.TestCase):
    """A source that no code of PRKS knows goes the whole way (the database part: ``tests/pg/test_http_sources.py``)."""

    def test_its_addresses_are_read_and_written(self) -> None:
        with invented():
            for address, identifier in (("https://lantern.example/b/moth", "moth"), ("http://LANTERN.example/b/moth/2?x=1", "moth/2"),
                                        ("https://lantern.example/read?book=moth", "moth")):
                self.assertEqual(registry.read_address(address), ("lantern", identifier))
                self.assertEqual(video_sites.read_video(address), ("lantern", identifier))
            for address in ("https://lantern.example/b/Moth!", "https://lantern.example/b", "https://lantern.example/read",
                            "https://not-lantern.example/b/moth"):
                self.assertIsNone(registry.read_address(address))
            # It is an outside source, but it plays nothing.
            self.assertEqual(registry.read_address("https://vault.example/id/abc.12"), ("vault", "abc.12"))
            self.assertIsNone(video_sites.read_video("https://vault.example/id/abc.12"))
            self.assertIn("https://view.lantern.example", video_sites.player_origins())
        self.assertIsNone(registry.read_address("https://lantern.example/b/moth"))

    def test_it_is_described_played_and_cited_as_a_book(self) -> None:
        address = "https://lantern.example/b/moth/1"
        with invented() as asked:
            details = video_details.video_details(address)
            assert details is not None
            self.assertEqual((details.title, details.author), ("Volume one", "Ada Lantern"))
            self.assertEqual(asked, ["https://api.lantern.example/moth.json"])
            self.assertEqual(source_rules.canonical_source({"kind": "video", "url": address}),
                             {"source_kind": "video", "provider": "lantern", "provider_id": "moth/1", "source_url": address})
            for doc_type, video in (("book", False), ("online", True)):
                self.assertEqual(citation.cites_as_video({"source_kind": "video", "provider": "lantern", "doc_type": doc_type}), video)
            payload = {name: "" for name in lifecycle_rules.CREATE_FIELDS} | {
                "title": "Moths", "doc_type": "book", "roles": [], "publisher": "Coast Press",
                "source": {"kind": "video", "url": address}}
            self.assertEqual(lifecycle_rules.canonical_create_payload(payload)["doc_type"], "book")

    def test_only_what_it_offers_now_is_downloaded(self) -> None:
        with invented() as asked:
            with registry.take_pdf(LANTERN, "moth/1", "whole.pdf") as (stream, origin):
                self.assertEqual(stream.read(5), b"%PDF-")
            self.assertEqual(origin, registry.SavedFrom("lantern", "moth", "v2", "public"))
            self.assertEqual(asked[1], "https://files.lantern.example/moth/whole.pdf")
            for source, name in ((LANTERN, "other.pdf"), (VAULT, "whole.pdf")):
                with self.assertRaises(NotOffered), registry.take_pdf(source, "moth", name):
                    self.fail("opened")
            self.assertEqual(len(asked), 3)

    def test_an_item_that_is_closed_now_is_not_downloaded(self) -> None:
        closed = Item("moth", "book", pdfs=(Pdf("whole.pdf"),), saving="none", why_not="closed")
        with invented() as asked, mock.patch.object(registry, "describe", return_value=closed), self.assertRaises(NotOffered), \
                registry.take_pdf(LANTERN, "moth", "whole.pdf"):
            self.fail("opened")
        self.assertEqual(asked, [])

    def test_a_failure_is_no_answer_and_a_wait_says_how_long(self) -> None:
        for failure, seconds in ((OSError("down"), None), (outbound.Paused("Lantern Library", 40), 40)):
            with invented(answer=failure), self.assertRaises(Unavailable) as raised:
                registry.describe(LANTERN, "moth")
            self.assertEqual(getattr(raised.exception, "seconds", None), seconds)
            self.assertEqual(isinstance(raised.exception, Wait), seconds is not None)

    def test_a_person_can_name_only_a_source_that_is_saved_by_hand(self) -> None:
        with invented():
            self.assertEqual(registry.stated("vault", "abc.12", "", "Public\n domain"),
                             registry.SavedFrom("vault", "abc.12", "", "Public domain"))
            for source, identifier in (("lantern", "moth"), ("vault", "../x"), ("nobody", "abc.12")):
                with self.assertRaises(ValueError):
                    registry.stated(source, identifier, "", "")


if __name__ == "__main__":
    unittest.main()
