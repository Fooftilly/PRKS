"""``POST /api/works/alike`` and ``POST /api/works/facts`` (#2245, #2261)."""

from __future__ import annotations

import io
import json
import uuid
from typing import Any
from unittest import mock

import psycopg

from backend.domain.annotations import annotation_commands
from backend.domain.identity.library_scope import library_query
from backend.domain.organization import folder_commands, tag_commands
from backend.domain.people import role_commands
from backend.domain.processing import commands as processing
from backend.domain.works import alike, facts, player_sites, work_commands
from tests import people_fixtures, works_fixtures
from tests.pg.server_api_fixtures import ServerApiTestCase
from tests.pg.test_annotations import annotation
from tests.pg.test_page_labels import pdf
from tests.pg.test_search_text import TextTestCase

_TITLE = "Facing Up to the Problem of Consciousness"
_TABLES = ("prks.works", "prks.manifestations", "prks.roles", "prks.persons", "prks.folder_files", "prks.folders",
           "prks.processing_items", "prks.assets", "prks.work_notes", "prks.annotations", "prks.work_tags",
           "derived.work_search", "derived.asset_text", "prks.player_sites")


class AlikeTestCase(TextTestCase):
    def work(self, title: str = _TITLE, ctx: Any = None, **fields: Any) -> str:
        return works_fixtures.add_work(self.db, ctx or self.ctx, self.storage, title, **fields)

    def find(self, ctx: Any = None, **probe: Any) -> list[tuple[str, str]]:
        return [(row["id"], row["match"]) for row in alike.read(self.db, ctx or self.ctx, alike.Probe(**probe))]

    def item(self, data: bytes, ctx: Any = None) -> str:
        return processing.upload(self.db, ctx or self.ctx, self.objects, upload_key=str(uuid.uuid4()),
                                 filename="a.pdf", body=io.BytesIO(data), content_length=len(data),
                                 max_bytes=len(data)).item["id"]

    def without_row_security(self) -> None:
        with psycopg.connect(self.harness.fixture_conninfo(self.database_name), autocommit=True) as conn:
            for table in _TABLES:
                conn.execute(f"ALTER TABLE {table} DISABLE ROW LEVEL SECURITY")  # pyright: ignore


class AlikeWorkTests(AlikeTestCase):
    def test_a_title_with_its_author_or_year_is_found_in_any_spelling(self) -> None:
        work = self.work(author_text="Chalmers, David", year="1995")
        for probe, match in (
                ({"title": _TITLE.upper() + "!", "author": "David Chálmers"}, "same"),
                ({"title": _TITLE, "year": "1995"}, "same"),
                ({"title": _TITLE.replace("Conscious", "Concious"), "author": "Chalmers"}, "similar"),
                ({"title": _TITLE, "author": "Dennett", "year": "1996"}, None),
                ({"title": _TITLE}, None),
                ({"title": "The Conscious Mind", "author": "Chalmers"}, None),
                ({}, None)):
            with self.subTest(probe=probe):
                self.assertEqual(self.find(**probe), [(work, match)] if match else [])

    def test_many_files_of_one_title_do_not_hide_the_one_that_fits(self) -> None:
        for n in range(6):
            self.work("Introduction", author_text=f"Author{n}", year="1980")
        by_year = self.work("Introduction", author_text="Marin, Ana", year="1974")
        by_author = self.work("Introduction", author_text="Kovac, Boris", year="1975")
        with mock.patch.object(alike, "_CANDIDATES", 1):
            self.assertEqual(self.find(title="Introduction", year="1974"), [(by_year, "same")])
            self.assertEqual(self.find(title="Introduction", author="Boris Kovač"), [(by_author, "same")])

    def test_one_mistake_in_a_short_title_is_found(self) -> None:
        for stored, typed in (("Dune", "Dnue"), ("Emma", "Emam"), ("Persuasion", "Presuasion")):
            work = self.work(stored, author_text="Marin, Ana")
            with self.subTest(title=stored):
                self.assertEqual(self.find(title=typed, author="Marin"), [(work, "similar")])

    def test_a_linked_author_and_the_folder_are_named(self) -> None:
        work = self.work(year="1995")
        role_commands.add(self.db, self.ctx, people_fixtures.add_person(self.db, self.ctx, "David", "Chalmers"),
                          work, "Author")
        folder = folder_commands.create(self.db, self.ctx, "The hard problem")
        folder_commands.move_work(self.db, self.ctx, work, folder)
        self.assertEqual(alike.read(self.db, self.ctx, alike.Probe(title=_TITLE, author="Chalmers")), [{
            "id": work, "title": _TITLE, "author": "David Chalmers", "year": "1995",
            "folder": {"id": folder, "title": "The hard problem"}, "match": "same"}])

    def test_the_person_interviewed_counts_until_an_author_is_linked(self) -> None:
        work = self.work(year="1995")
        def link(name: str, role: str) -> None:
            role_commands.add(self.db, self.ctx, people_fixtures.add_person(self.db, self.ctx, "Ana", name), work, role)
        def found(author: str) -> list[str]:
            return [one["author"] for one in alike.read(self.db, self.ctx, alike.Probe(title=_TITLE, author=author))]
        link("Horvat", "Interviewee")
        link("Novak", "Interviewer")
        self.assertEqual((found("Horvat"), found("Novak")), (["Ana Horvat"], []))
        link("Zec", "Author")
        self.assertEqual((found("Horvat"), found("Zec")), ([], ["Ana Zec"]))

    def test_a_person_interviewed_in_another_library_is_never_matched(self) -> None:
        other = self.other_actor().context
        for ctx in (self.ctx, other):
            work = self.work(ctx=ctx)
            role_commands.add(self.db, ctx, people_fixtures.add_person(self.db, ctx, "Ana", "Horvat" if ctx is other else "Kos"),
                              work, "Interviewee")
        self.without_row_security()
        probe = alike.Probe(title=_TITLE, author="Horvat")
        self.assertEqual([one["author"] for one in alike.read(self.db, other, probe)], ["Ana Horvat"])
        self.assertEqual(alike.read(self.db, self.ctx, probe), [])

    def test_parts_of_one_work_are_not_alike(self) -> None:
        self.work("A History of Philosophy, Part 1", author_text="Copleston", year="1946")
        self.assertEqual(self.find(title="A History of Philosophy, Part 2", author="Copleston", year="1946"), [])

    def test_a_doi_or_isbn_is_enough_in_any_spelling(self) -> None:
        article = self.work("Some article", doi="https://doi.org/10.1000%2FABC.1")
        book = self.work("A book", isbn="0-14-032872-6", doc_type="book")
        self.work("Another", doi="10.1000/abc.12")
        self.assertEqual(self.find(doi="doi:10.1000/abc.1"), [(article, "same")])
        self.assertEqual(self.find(isbn="978-0-14-032872-1"), [(book, "same")])
        # A chapter carries its book's ISBN.
        self.assertEqual(self.find(isbn="978-0-14-032872-1", doc_type="incollection"), [])

    def test_the_same_bytes_come_first_and_three_are_named(self) -> None:
        data = pdf(2)
        holder = works_fixtures.add_work_with_pdf(self.db, self.ctx, self.storage, "a.pdf",
                                                  lambda handle: handle.write(data), title="Scan 0001")
        others = [self.work(year="1995") for _ in range(4)]
        found = self.find(item_id=self.item(data), title=_TITLE, year="1995")
        self.assertEqual(found, [(holder, "file"), (others[0], "same"), (others[1], "same")])

    def test_the_same_bytes_from_the_same_address_are_the_same_file(self) -> None:
        data, page = pdf(2), "https://archive.org/details/harbour"
        holder = works_fixtures.add_work_with_pdf(self.db, self.ctx, self.storage, "a.pdf",
                                                  lambda handle: handle.write(data), title="Scan 0001", source_url=page)
        self.assertEqual(self.find(video_url=page), [(holder, "same")])
        self.assertEqual(self.find(item_id=self.item(data), video_url=page), [(holder, "file")])

    def test_another_address_of_the_same_video_is_found_in_this_library_only(self) -> None:
        def video(ctx: Any, url: str) -> str:
            return works_fixtures.add_work(self.db, ctx, self.storage, "Clocks", source_kind="video", source_url=url)

        other = self.other_actor().context
        theirs = video(other, "https://vimeo.com/12")
        self.without_row_security()
        self.assertEqual(self.find(video_url="https://player.vimeo.com/video/12"), [])
        ours = video(self.ctx, "https://vimeo.com/12?share=copy")
        self.assertEqual(self.find(video_url="https://player.vimeo.com/video/12"), [(ours, "same")])
        self.assertEqual(self.find(ctx=other, video_url="https://vimeo.com/12"), [(theirs, "same")])
        self.assertEqual(self.find(video_url="https://vimeo.com/12/abcdef"), [])

    def test_each_address_of_a_video_on_an_added_site_names_one_video_in_this_library_only(self) -> None:
        short, long = "kkGMgK9ZtnKfYAgnEtQxbv", "9c9de5e8-0a1e-484a-b099-e80766180a6d"
        other = self.other_actor().context
        self.without_row_security()
        for ctx in (self.ctx, other):
            player_sites.added(self.db, ctx, player_sites.Learned(
                "tube.example", "/w/{id}", "https://tube.example/videos/embed/{id}", "https://tube.example/videos/embed/a"))
            player_sites.added(self.db, ctx, player_sites.Learned(
                "view.example", "/see?v={id}", "https://view.example/e/{id}", "https://view.example/e/a"))

        def entry(ctx: Any, url: str) -> str:
            work = self.work("Clocks", ctx)
            with psycopg.connect(self.harness.fixture_conninfo(self.database_name), autocommit=True) as conn:
                conn.execute("UPDATE prks.manifestations SET url = %s WHERE work_id = %s", (url, work))
            return work

        theirs = entry(other, f"https://tube.example/w/{short}")
        self.assertEqual(self.find(video_url=f"https://tube.example/w/{short}"), [])
        ours = entry(self.ctx, f"https://tube.example/w/{short}?start=1m")
        plain = entry(self.ctx, f"https://view.example/see?v={short}")
        entry(self.ctx, "https://tube.example/about")
        for address in (f"https://tube.example/videos/watch/{long}", f"https://www.tube.example/w/{long.upper()}",
                        f"http://tube.example/w/{short}?autoplay=1"):
            with self.subTest(address=address):
                self.assertEqual(self.find(video_url=address), [(ours, "same")])
        self.assertEqual(self.find(ctx=other, video_url=f"https://tube.example/w/{long}"), [(theirs, "same")])
        self.assertEqual(self.find(video_url=f"https://tube.example/w/{long}", doi="10.48550/arXiv.2410.11112"), [(ours, "same")])
        # Only PeerTube writes one video in two ways.
        self.assertEqual(self.find(video_url=f"https://view.example/see?lang=en&v={short}"), [(plain, "same")])
        for address in (f"https://view.example/see?v={long}", f"https://tube.example/w/{short[:-1]}c",
                        "https://tube.example/about", "https://else.example/w/" + short, "https://[", "tube.example"):
            with self.subTest(address=address):
                self.assertEqual(self.find(video_url=address), [])

        def holding(address: str) -> list[str]:
            return library_query(self.db, self.ctx, lambda scope: player_sites.holding(scope, address))

        self.assertEqual(holding(f"https://tube.example/w/{long}"), [ours])
        player_sites.added(self.db, other, player_sites.Learned(
            "theirs.example", "/v/{id}", "https://theirs.example/e/{id}", "https://theirs.example/e/a"))
        entry(self.ctx, "https://theirs.example/v/1")
        self.assertEqual(holding("https://theirs.example/v/1"), [])

    def test_an_item_of_the_internet_archive_is_found_by_its_page_and_its_recordings(self) -> None:
        def add(ctx: Any, **source: str) -> str:
            return works_fixtures.add_work(self.db, ctx, self.storage, "Talks", **source)

        page = "https://archive.org/details/talks"
        other = self.other_actor().context
        add(other, source_kind="video", source_url=page + "/a1.mp3")
        add(other, doc_type="book", source_url=page)
        self.without_row_security()
        self.assertEqual(self.find(video_url=page), [])
        entry = add(self.ctx, doc_type="book", source_url=page)
        first = add(self.ctx, source_kind="video", source_url=page + "/a1.mp3")
        add(self.ctx, source_kind="video", source_url="https://archive.org/details/talks-2")
        self.assertEqual(self.find(video_url=page + "?q=x"), [(entry, "same"), (first, "same")])
        self.assertEqual(self.find(video_url=page + "/a1.mp3"), [(entry, "same"), (first, "same")])
        self.assertEqual(self.find(video_url=page + "/b.mp3"), [(entry, "same")])

    def test_the_versions_of_a_preprint_are_one_item(self) -> None:
        def add(ctx: Any, identifier: str, form: str = "https://arxiv.org/abs/") -> str:
            return works_fixtures.add_work(self.db, ctx, self.storage, "A preprint", doc_type="unpublished", source_kind="pdf", source_url=form + identifier)

        add(self.other_actor().context, "hep-th/9901001v1")
        self.without_row_security()
        self.assertEqual(self.find(video_url="https://arxiv.org/abs/hep-th/9901001v2"), [])
        first, plain = add(self.ctx, "hep-th/9901001v1"), add(self.ctx, "hep-th/9901001")
        for other in ("hep-th/9901001v1x", "hep-th/9901002v1", "xhep-th/9901001v1"):
            add(self.ctx, other)
        saved = works_fixtures.add_work_with_pdf(self.db, self.ctx, self.storage, "a.pdf", lambda handle: handle.write(pdf(2)), title="Scan")
        self.sql("UPDATE prks.assets SET origin_source = 'arxiv', origin_ref = '2410.11112v1', "
                 "origin_url = 'https://arxiv.org/abs/2410.11112v1', captured_at = now() WHERE work_id = %s", (saved,))
        self.assertEqual(self.find(video_url="https://arxiv.org/abs/2410.11112v2"), [(saved, "same")])
        old = add(self.ctx, "math.GT/0309136v1.pdf", "http://www.arxiv.org/pdf/")
        self.assertEqual(self.find(video_url="https://arxiv.org/abs/math/0309136v2"), [(old, "same")])
        add(self.other_actor().context, "math/0309137v1.pdf", "https://arxiv.org/pdf/")
        self.assertEqual(self.find(video_url="https://arxiv.org/abs/math/0309137"), [])
        for asked in ("abs/hep-th/9901001v2", "abs/hep-th/9901001", "pdf/hep-th/9901001v1.pdf"):
            with self.subTest(asked=asked):
                self.assertEqual(self.find(video_url="https://arxiv.org/" + asked), [(first, "same"), (plain, "same")])

    def test_a_preprint_is_found_by_every_stored_spelling_among_many_others(self) -> None:
        def add(ctx: Any, **fields: str) -> str:
            return works_fixtures.add_work(self.db, ctx, self.storage, "A preprint", doc_type="unpublished", source_kind="pdf", **fields)

        spellings = ({"source_url": "https://arxiv.org/abs/2410%2E11112v1"}, {"doi": "10.48550/arXiv.2410.11112"},
                     {"doi": "https://doi.org/10.48550%2FarXiv.2410%2E11112"},
                     {"source_url": "https://doi.org/10.48550/arXiv.2410.11112"})
        other = self.other_actor().context
        for fields in spellings:
            add(other, **fields)
        self.without_row_security()
        asked = "https://arxiv.org/abs/2410.11112v2"
        self.assertEqual(self.find(video_url=asked), [])
        for n in range(4):
            add(self.ctx, source_url=f"https://example.org/{n}/2410.11112")
        with mock.patch.object(alike, "_CANDIDATES", 1), mock.patch.object(alike, "LIMIT", 9):
            ours = [add(self.ctx, **fields) for fields in spellings]
            self.assertEqual(self.find(video_url=asked), [(one, "same") for one in ours])
            self.assertEqual(self.find(doi="arXiv.2410.11112"), [])
            self.assertEqual(self.find(doi="10.48550/arXiv.2410.11112"), [(one, "same") for one in ours])

    def test_another_library_is_never_searched(self) -> None:
        other = self.other_actor().context
        data = pdf(1)
        self.work(ctx=other, year="1995", doi="10.1/x", isbn="9780140328721")
        works_fixtures.add_work_with_pdf(self.db, other, self.storage, "a.pdf",
                                         lambda handle: handle.write(data), title="Theirs")
        theirs, mine = self.item(data, other), self.item(data)
        self.without_row_security()
        self.assertEqual(len(self.find(other, item_id=theirs, title=_TITLE, year="1995")), 2)
        for probe in ({"title": _TITLE, "year": "1995"}, {"doi": "10.1/x"}, {"isbn": "9780140328721"},
                      {"item_id": mine}, {"item_id": theirs}):
            with self.subTest(probe=probe):
                self.assertEqual(self.find(**probe), [])
        # An item of another Library names no Work here, even one with its bytes.
        works_fixtures.add_work_with_pdf(self.db, self.ctx, self.storage, "a.pdf",
                                         lambda handle: handle.write(data), title="Ours")
        self.assertEqual(self.find(item_id=theirs), [])
        self.assertEqual(len(self.find(item_id=mine)), 1)


class WorkFactsTests(AlikeTestCase):
    def test_the_facts_tell_two_works_apart(self) -> None:
        full = self.pdf_work("Same title", "words on a page")
        bare = self.work("Same title")
        folder = folder_commands.create(self.db, self.ctx, "Reading")
        folder_commands.move_work(self.db, self.ctx, full, folder)
        tag_commands.tag_work(self.db, self.ctx, full, tag_commands.create(self.db, self.ctx, "One")["id"])
        work_commands.update_metadata(self.db, self.ctx, full, {"text_content": "Three short words",
                                                                "private_notes": "and  two"})
        annotation_commands.save(self.db, self.ctx, full, json.dumps(
            [annotation(id="a"), annotation(id="b", type=10), annotation(id="c", type=1)]), base_set_revision=0)
        [before, _] = facts.read(self.db, self.ctx, [full, bare])
        self.assertIsNone(before["pages"])
        self.run_jobs()
        [first, second] = facts.read(self.db, self.ctx, [full, "W-NONE", bare, full])
        self.assertRegex(first.pop("created_at"), r"^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$")
        self.assertEqual(first, {"id": full, "folder": {"id": folder, "title": "Reading"}, "pages": 1,
                                 "note_words": 5, "highlights": 2, "other_marks": 1, "tags": 1})
        second.pop("created_at")
        self.assertEqual(second, {"id": bare, "folder": None, "pages": None, "note_words": 0, "highlights": 0,
                                  "other_marks": 0, "tags": 0})
        preview = work_commands.merge_preview(self.db, self.ctx, bare, full)
        self.assertEqual((preview["target"]["highlights"], preview["source"]["title"]), (2, "Same title"))

    def test_another_librarys_work_is_left_out(self) -> None:
        other = self.other_actor().context
        theirs = self.work(ctx=other)
        self.without_row_security()
        self.assertEqual(facts.read(self.db, self.ctx, [theirs]), [])
        self.assertEqual(len(facts.read(self.db, other, [theirs])), 1)


class RouteTests(ServerApiTestCase):
    def test_the_check_answers_and_changes_nothing(self) -> None:
        work = self.create_work(_TITLE, year="1995")["id"]
        answer = self.ok(self.send("POST", "/api/works/alike", {"title": _TITLE, "year": "1995", "status": "x"}))
        self.assertEqual([(row["id"], row["match"]) for row in answer["works"]], [(work, "same")])
        self.assertEqual(self.ok(self.send("POST", "/api/works/facts", {"work_ids": [work]}))["works"][0]["id"], work)
        self.assertEqual(len(self.titles()), 1)

    def test_a_long_or_odd_value_is_no_error(self) -> None:
        for body in ({"title": "word " * 20000, "year": "1"}, {"title": "%_\\", "year": "1"},
                     {"doi": "10.1/%_", "isbn": "x"}, {"processing_item_id": "nothing"}):
            with self.subTest(keys=sorted(body)):
                self.assertEqual(self.ok(self.send("POST", "/api/works/alike", body)), {"works": []})

    def test_refusals(self) -> None:
        self.refused(self.send("POST", "/api/works/alike", {"title": 5}), 400)
        for ids in ([], ["W-1"] * 51, "W-1"):
            self.refused(self.send("POST", "/api/works/facts", {"work_ids": ids}), 400)

    def test_a_reader_adds_and_merges_nothing_so_asks_nothing(self) -> None:
        work = self.create_work(_TITLE)["id"]
        self.user("Reader", library=self.lib, role="reader")
        cookies = self.session_cookie("Reader")
        for path, body in (("alike", {"title": _TITLE}), ("facts", {"work_ids": [work]})):
            self.refused(self.call("POST", f"/api/works/{path}", body=body, cookies=cookies,
                                   epoch=self.library_epoch()), 403)
