"""The text of a highlight (#2332) and ``GET /api/highlights`` (#2333).

The job reads the marked text from the stored PDF and writes it beside the
annotation, never into it: no revision moves and no edit conflicts. A place
that moved is read again, a replaced PDF keeps the text, and a replacement
or an edit during the read is not overwritten. The list shows one scope of
one Library.
"""

from __future__ import annotations

import contextvars
import json
import threading
import uuid
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Optional
from unittest import mock
from urllib.parse import quote

import psycopg

from backend.domain.annotations import annotation_commands, highlights, marked_text, search_words
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import library_command
from backend.domain.organization import folder_commands
from backend.domain.page_labels import materialize as page_labels
from backend.domain.passages import passages
from backend.domain.search import rebuild
from backend.jobs import queue
from backend.jobs.handlers import HandlerRegistry
from backend.jobs.runner import Outcome, run_job
from backend.pdf.pdf_marked_text import Mark
from backend.pdf.pdf_text import PDFTextExtractionError, PDFTextExtractorUnavailable
from tests import people_fixtures, works_fixtures
from tests.pg.jobs_fixtures import LEASE
from tests.pg.test_annotations_materialize import writing
from tests.pg.test_page_labels import native, pdf
from tests.pg.test_passages import PassageTestCase
from backend.domain.people import role_commands


def mark(page: int = 3, **more: Any) -> dict[str, Any]:
    box = {"origin": {"x": 40, "y": 45}, "size": {"width": 80, "height": 20}}
    return {"id": f"ann-{uuid.uuid4().hex[:8]}", "type": 9, "pageIndex": page, "contents": "", "color": "#FFCD45",
            "segmentRects": [box], "rect": box, "custom": None, **more}


class HighlightTestCase(PassageTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.reads: list[int] = []
        self.before_answer: Optional[Callable[[], Any]] = None
        self.fails: Optional[Exception] = None

    def reader(self, path: str, marks: Sequence[Mark]) -> list[Optional[str]]:
        self.reads.append(len(marks))
        if self.fails is not None:
            raise self.fails
        found = marked_text.read_marks(path, marks)
        if self.before_answer is not None:
            act, self.before_answer = self.before_answer, None
            act()
        return found

    def run_marks(self, *more: Callable[[HandlerRegistry], Any]) -> list[Outcome]:
        """Run the queued jobs of the marked text, and drop the others."""
        registry = HandlerRegistry()
        marked_text.attach(registry, self.objects).reader = self.reader
        for attach in more:
            attach(registry)
        outcomes = []
        while True:
            self.sql("DELETE FROM prks.jobs WHERE NOT kind = ANY(%s)", (sorted(registry.kinds()),))
            job = queue.claim(self.db, "test-worker", lease=LEASE)
            if job is None:
                return outcomes
            outcomes.append(run_job(self.db, job, registry=registry, lease=LEASE))

    def queued_reads(self) -> int:
        return len(self.sql("SELECT 1 AS one FROM prks.jobs WHERE kind = %s AND state = 'queued'", (marked_text.KIND,)))

    def save(self, work_id: str, *items: dict[str, Any]) -> None:  # type: ignore[override]
        annotation_commands.save(self.db, self.ctx, work_id, json.dumps(items))

    def texts(self, work_id: str) -> dict[str, tuple[str, str]]:
        found = self.ok("GET", f"/api/highlights?work_id={work_id}")
        return {row["id"]: (row["text"], row["text_state"]) for row in found["highlights"]}


class MarkedTextTests(HighlightTestCase):
    def test_a_highlight_gets_the_text_it_marks_and_no_revision_moves(self) -> None:
        work_id, _asset = self.book()
        item = mark()
        self.save(work_id, item)
        self.assertEqual(self.texts(work_id), {item["id"]: ("", "unread")})
        before = annotation_commands.snapshot(self.db, self.ctx, work_id)
        self.assertEqual(self.run_marks(), [Outcome.SUCCEEDED])
        self.assertEqual(self.texts(work_id), {item["id"]: ("page 3", "read")})
        self.assertEqual(annotation_commands.snapshot(self.db, self.ctx, work_id), before)

    def test_an_edit_reads_again_only_when_the_place_changed(self) -> None:
        work_id, _asset = self.book()
        item = mark()
        self.save(work_id, item)
        self.run_marks()
        self.save(work_id, {**item, "contents": "My comment", "color": "#000000"})
        self.assertEqual(self.queued_reads(), 0)
        self.assertEqual(self.texts(work_id), {item["id"]: ("page 3", "read")})
        self.save(work_id, {**item, "pageIndex": 4})
        self.assertEqual(self.texts(work_id), {item["id"]: ("", "unread")})
        self.run_marks()
        self.assertEqual(self.texts(work_id), {item["id"]: ("page 4", "read")})

    def test_only_a_text_markup_with_a_page_is_read(self) -> None:
        work_id, _asset = self.book()
        note = {**mark(), "type": 1}
        del note["segmentRects"]
        self.save(work_id, note, {**mark(), "pageIndex": None})
        self.assertEqual((self.queued_reads(), self.texts(work_id)), (0, {}))

    def test_a_markup_without_lines_is_read_under_its_rectangle(self) -> None:
        work_id, _asset = self.book()
        empty, missing = mark(3, segmentRects=[]), mark(4)
        del missing["segmentRects"]
        self.save(work_id, empty, missing)
        self.run_marks()
        self.assertEqual(self.texts(work_id), {empty["id"]: ("page 3", "read"), missing["id"]: ("page 4", "read")})
        self.save(work_id, empty, {**missing, "rect": {"origin": {"x": 40, "y": 300}, "size": {"width": 80, "height": 20}}})
        self.assertEqual(self.texts(work_id)[missing["id"]], ("", "unread"))

    def test_a_replaced_file_keeps_the_text_and_a_scan_is_read_again(self) -> None:
        work_id = self.add(pdf(7, text="old"))
        kept, empty = mark(3), mark(4, segmentRects=[{"origin": {"x": 40, "y": 300}, "size": {"width": 80, "height": 20}}])
        self.save(work_id, kept, empty)
        self.run_marks()
        self.assertEqual(self.texts(work_id), {kept["id"]: ("old 3", "read"), empty["id"]: ("", "read")})
        self.reads.clear()
        annotation_commands.replace_pdf(self.db, self.ctx, self.objects, work_id, writing(pdf(7, text="new")))
        self.assertEqual(self.texts(work_id), {kept["id"]: ("old 3", "earlier"), empty["id"]: ("", "unread")})
        self.assertEqual(self.run_marks(), [Outcome.SUCCEEDED])
        self.assertEqual(self.reads, [1])
        self.assertEqual(self.texts(work_id), {kept["id"]: ("old 3", "earlier"), empty["id"]: ("", "read")})

    def test_a_repaired_file_is_read_again(self) -> None:
        work_id, asset_id = self.book()
        item = mark()
        self.save(work_id, item)
        self.fails = PDFTextExtractionError("extraction_failed")
        self.run_marks()
        self.assertEqual(self.texts(work_id)[item["id"]][0], "")
        self.fails = None
        self.sql("UPDATE prks.assets SET source_locator = 'pristine.pdf', repaired_sha256 = %s WHERE id = %s",
                 ("b" * 64, asset_id))
        library_command(self.db, self.ctx, Capability.EDIT_LIBRARY, lambda scope: marked_text.queue_unread(scope, asset_id))
        self.run_marks()
        self.assertEqual(self.texts(work_id), {item["id"]: ("page 3", "read")})

    def test_a_replacement_during_the_read_wins(self) -> None:
        work_id = self.add(pdf(7, text="old"))
        item = mark()
        self.save(work_id, item)
        self.before_answer = lambda: annotation_commands.replace_pdf(
            self.db, self.ctx, self.objects, work_id, writing(pdf(7, text="new")))
        self.run_marks()
        self.assertEqual(self.texts(work_id), {item["id"]: ("new 3", "read")})

    def test_a_mark_that_moves_or_goes_during_the_read_is_not_overwritten(self) -> None:
        work_id, _asset = self.book()
        moves, goes, stays = mark(3), mark(3), mark(5)
        self.save(work_id, moves, goes, stays)
        self.before_answer = lambda: self.save(work_id, {**moves, "pageIndex": 4}, stays)
        self.run_marks()
        self.assertEqual(self.texts(work_id), {moves["id"]: ("page 4", "read"), stays["id"]: ("page 5", "read")})

    def test_a_file_that_cannot_be_read_leaves_marks_without_text_and_is_not_tried_forever(self) -> None:
        work_id, _asset = self.book()
        item = mark()
        self.save(work_id, item)
        self.fails = PDFTextExtractionError("extraction_timeout")
        self.assertEqual(self.run_marks(), [Outcome.SUCCEEDED])
        self.assertEqual((self.reads, self.texts(work_id)), ([1], {item["id"]: ("", "failed")}))
        self.fails = None
        later = mark(4)
        self.save(work_id, item, later)
        self.run_marks()
        self.assertEqual(self.texts(work_id), {item["id"]: ("", "failed"), later["id"]: ("page 4", "read")})

        self.command(lambda scope: rebuild.enqueue(scope, ("text",)))
        self.run_marks(lambda registry: rebuild.attach(registry, self.objects))
        self.assertEqual(self.texts(work_id)[item["id"]], ("page 3", "read"))

    def test_of_two_readers_the_one_that_found_the_text_wins(self) -> None:
        work_id, asset_id = self.book()

        def failing(path: str, marks: Sequence[Mark]) -> list[Optional[str]]:
            raise PDFTextExtractionError("extraction_timeout")

        def other_reader(reader: marked_text.Reader) -> Callable[[], None]:
            registry = HandlerRegistry()
            marked_text.attach(registry, self.objects).reader = reader

            def run() -> None:
                self.command(lambda scope: queue.enqueue_library_job(scope, marked_text.KIND, {"asset_id": asset_id}))
                job = queue.claim(self.db, "other-worker", lease=LEASE)
                assert job is not None
                self.assertEqual(run_job(self.db, job, registry=registry, lease=LEASE), Outcome.SUCCEEDED)
            return run

        def slow_failure(path: str, marks: Sequence[Mark]) -> list[Optional[str]]:
            other_reader(marked_text.read_marks)()
            return failing(path, marks)

        for first, second in ((slow_failure, None), (None, failing)):
            with self.subTest(late="failure" if first else "text"):
                item = mark()
                self.save(work_id, item)
                self.sql("DELETE FROM prks.jobs")
                if second is not None:
                    self.before_answer = other_reader(second)
                other_reader(first or self.reader)()
                self.assertEqual(self.texts(work_id), {item["id"]: ("page 3", "read")})

    def test_a_page_that_cannot_be_read_does_not_cost_the_others(self) -> None:
        work_id, _asset = self.book()
        bad, good = mark(3), mark(4)
        self.save(work_id, bad, good)
        with mock.patch.object(marked_text, "read_marks", return_value=[None, "page 4"]):
            self.run_marks()
        self.assertEqual(self.texts(work_id), {bad["id"]: ("", "failed"), good["id"]: ("page 4", "read")})

    def test_a_missing_extractor_records_nothing(self) -> None:
        work_id, _asset = self.book()
        item = mark()
        self.save(work_id, item)
        self.fails = PDFTextExtractorUnavailable()
        self.assertNotIn(Outcome.SUCCEEDED, self.run_marks())
        self.assertEqual(self.texts(work_id)[item["id"]][1], "unread")

    def test_many_marks_are_read_in_batches(self) -> None:
        work_id, _asset = self.book()
        self.save(work_id, *(mark(page % 7) for page in range(5)))
        with mock.patch.object(marked_text, "BATCH", 2):
            self.run_marks()
        self.assertEqual(self.reads, [2, 2, 1])
        self.assertEqual({state for _text, state in self.texts(work_id).values()}, {"read"})

    def test_a_rebuild_reads_the_marks_no_job_is_left_for(self) -> None:
        work_id, _asset = self.book()
        item = mark()
        self.save(work_id, item)
        self.sql("DELETE FROM prks.jobs")
        self.command(lambda scope: rebuild.enqueue(scope, ("text",)))
        self.run_marks(lambda registry: rebuild.attach(registry, self.objects))
        self.assertEqual(self.texts(work_id), {item["id"]: ("page 3", "read")})

    def test_adopted_markup_gets_its_text_and_the_page_label(self) -> None:
        work_id, _asset = self.book()
        item = mark(1)
        works_fixtures.adopt_markup(self.db, self.ctx, work_id, [item])
        self.run_marks(lambda registry: page_labels.attach(registry, self.objects))
        [found] = self.ok("GET", f"/api/highlights?work_id={work_id}")["highlights"]
        self.assertEqual((found["text"], found["page_index"], found["page_label"]), ("page 1", 1, "ii"))


class HighlightListTests(HighlightTestCase):
    def work(self, title: str, *items: dict[str, Any], text: str = "page") -> str:
        work_id = works_fixtures.add_work_with_pdf(
            self.db, self.ctx, self.storage, "book.pdf", lambda sink: sink.write(pdf(7, text=text)), title=title)
        self.save(work_id, *items)
        return work_id

    def list(self, query: str = "") -> dict[str, Any]:
        return self.ok("GET", f"/api/highlights{query}")

    def ids(self, query: str = "") -> list[str]:
        return [row["id"] for row in self.list(query)["highlights"]]

    def test_the_list_goes_by_title_then_by_place(self) -> None:
        low = {"origin": {"x": 40, "y": 200}, "size": {"width": 80, "height": 20}}
        first, second, third, other = mark(1), mark(3), mark(3, segmentRects=[low]), mark(0)
        self.work("Zebra", other)
        self.work("Apple", third, second, first)
        self.assertEqual(self.ids(), [first["id"], second["id"], third["id"], other["id"]])
        part = self.list("?limit=2&offset=1")
        self.assertEqual(([row["id"] for row in part["highlights"]], part["total"]), ([second["id"], third["id"]], 4))
        self.assertEqual((self.ids("?offset=9"), self.list("?offset=9")["total"]), ([], 4))

    def test_a_highlight_names_what_a_quote_needs(self) -> None:
        item = mark(3, contents="Check this", custom={"prksMeaning": "important"})
        work_id = self.work("Facing up", item)
        person = people_fixtures.add_person(self.db, self.ctx, "David", "Chalmers")
        role_commands.add(self.db, self.ctx, person, work_id, "Author")
        self.run_marks()
        found = self.list()
        self.assertEqual(found["highlights"], [{
            "id": item["id"], "passage_id": "", "passage": None, "work_id": work_id, "type": "9", "page_index": 3, "page_label": "", "chapter": None, "color": "#FFCD45",
            "meaning": "important", "comment": "Check this", "text": "page 3", "text_state": "read",
            "revision": 0}])
        self.save(work_id, {**item, "contents": "Check that"})
        changed = self.list()["highlights"][0]
        state = self.ok("GET", f"/api/works/{work_id}/annotations-state")
        self.assertEqual((changed["comment"], changed["revision"]), ("Check that", state["annotations"][0]["revision"]))
        self.assertGreater(changed["revision"], 0)
        [work] = found["works"]
        self.assertEqual((work["id"], work["title"]), (work_id, "Facing up"))
        self.assertEqual(work["linked_people"], [{"person_id": person, "role_type": "Author", "credit_name": "",
                                                  "first_name": "David", "last_name": "Chalmers"}])

    def test_the_search_reads_the_marked_text_and_the_comment(self) -> None:
        wide = [{"origin": {"x": 40, "y": 45}, "size": {"width": 200, "height": 20}}]
        commented, marked = mark(3, contents="Đurić o svesti, naïve", segmentRects=wide), mark(4, segmentRects=wide)
        self.work("Book", commented, marked, text="Qualia overnight")
        self.run_marks()
        for query, found in (("overnight 4", [marked]), ("OVERN", [commented, marked]), ("durić", [commented]),
                             ("djuric", [commented]), ("Ђурић", [commented]), ("naive qualia", [commented]),
                             ("book", []), ("%25", []), ("overnight missing", [])):
            with self.subTest(query=query):
                self.assertEqual(self.ids(f"?q={query.replace(' ', '%20')}"), [item["id"] for item in found])

    def test_a_phrase_stands_in_one_text_in_its_order(self) -> None:
        wide = [{"origin": {"x": 40, "y": 45}, "size": {"width": 300, "height": 20}}]
        item = mark(3, contents="Šta je well-known, said O’Neil to Đurić", segmentRects=wide)
        work_id = self.work("Book", item, text="Qualia of the bat")
        self.run_marks()
        alone = self.capture(self.asset(work_id)["id"], 2, quote="Rivers bend slowly", title="Meander north")
        for query, found in (
                ('"of the bat"', [item]), ('"the of bat"', []), ("the of bat", [item]), ('"bat 3"', [item]),
                ('"3 šta"', []), ('"sta je" qualia', [item]), ('"sta je" missing', []), ('"qual"', []), ("qual", [item]),
                ("„well known“", [item]), ('"well-known"', [item]), ('"wellknown"', []), ('"known said"', [item]),
                ("o'neil", [item]), ('"o\'neil to duric"', [item]), ('"to djuric"', [item]), ('"to đurić"', [item]),
                ('"bend slowly"', [alone]), ('"slowly bend"', []), ('"north rivers"', []), ('"slowly meander"', []),
                ('"—"', []), ('""', []), ('"  "', []), ('-', []), ('  ', [alone, item])):
            with self.subTest(query=query):
                self.assertEqual(self.ids(f"?passages=1&q={quote(query)}"), [row["id"] for row in found])

    def test_a_passage_goes_with_its_highlight_or_stands_alone(self) -> None:
        noted, plain = mark(3, contents="On memory"), mark(4)
        work_id = self.work("Book", noted, plain)
        self.run_marks()
        asset_id = self.asset(work_id)["id"]
        kept = self.capture(asset_id, 3, annotation_id=noted["id"], quote="The žuta patka", title="Keep")
        alone = self.capture(asset_id, 2, quote="Rivers bend", title="Meander")
        self.assertEqual(self.ids(), [noted["id"], plain["id"]])
        self.assertEqual([row["passage_id"] for row in self.list()["highlights"]], ["", ""])
        found = self.list("?passages=1")
        self.assertEqual(([(row["id"], row["passage_id"], row["type"]) for row in found["highlights"]], found["total"]), (
            [(alone["id"], alone["id"], "passage"), (noted["id"], kept["id"], "9"), (plain["id"], "", "9")], 3))
        self.assertEqual({name: found["highlights"][0][name] for name in
                          ("text", "comment", "page_index", "page_label", "text_state")},
                         {"text": "Rivers bend", "comment": "Meander", "page_index": 2,
                          "page_label": alone["page_label_start"], "text_state": "read"})
        for query, expected in (("zuta", [kept["id"]]), ("memory", [noted["id"]]), ("meander rivers", [alone["id"]]),
                                ("keep", [kept["id"]]), ("page 3", [noted["id"]]), ("absent", [])):
            with self.subTest(query=query):
                self.assertEqual(self.ids(f"?passages=1&q={query.replace(' ', '%20')}"), expected)
        [found] = self.list("?passages=1&q=patka")["highlights"]
        self.assertEqual((found["type"], found["text"], found["comment"]), ("passage", "The žuta patka", "Keep"))
        self.assertEqual(self.ids("?q=zuta"), [])
        self.assertEqual(self.ids("?passages=1&meaning=question"), [])
        self.assertEqual(self.ids("?passages=1&work_id=W-MISSING"), [])
        self.save(work_id, plain)
        self.assertEqual(self.ids("?passages=1&q=patka"), [kept["id"]])
        self.assertEqual(highlights.highlights(self.db, self.other_actor().context, q="patka", passages=True),
                         {"total": 0, "highlights": [], "works": []})

    def test_the_newest_passage_of_a_highlight_is_named(self) -> None:
        item = mark()
        asset_id = self.asset(self.work("Book", item))["id"]
        for quote in ("first quote", "second quote"):
            newest = self.capture(asset_id, annotation_id=item["id"], quote=quote)
        [found] = self.list("?passages=1")["highlights"]
        self.assertEqual((found["id"], found["passage_id"]), (item["id"], newest["id"]))
        self.assertEqual(found["passage"], {"title": newest["title"], "text": "second quote", "page_index": newest["page_index_start"],
                                            "page_label": newest["page_label_start"], "chapter": None, "text_state": "read"})

    def test_a_passage_of_a_repaired_file_is_compared_with_the_repaired_document(self) -> None:
        item = mark()
        asset_id = self.asset(self.work("Book", item))["id"]
        self.capture(asset_id, quote="before the repair")
        self.sql("UPDATE prks.assets SET source_locator = 'pristine.pdf', repaired_sha256 = %s WHERE id = %s", ("b" * 64, asset_id))
        self.capture(asset_id, quote="after it")
        self.capture(asset_id, annotation_id=item["id"], quote="on the highlight")
        found = self.list("?passages=1")["highlights"]
        self.assertEqual({row["text"]: row["text_state"] for row in found if row["type"] == "passage"},
                         {"before the repair": "earlier", "after it": "read"})
        self.assertEqual([row["passage"]["text_state"] for row in found if row["passage"]], ["read"])

    def old_rows(self) -> list[Any]:
        """The annotations and Passages without the row of their text."""
        return self.sql("SELECT n.id FROM prks.annotations n" + search_words.ANNOTATION_ROW
                        + " WHERE ns.words IS DISTINCT FROM prks.search_norm(prks.search_words(n.marked_text || ' ' || n.content))"
                        " UNION ALL SELECT p.id FROM prks.passages p" + search_words.PASSAGE_ROW
                        + " WHERE ps.words IS DISTINCT FROM prks.search_norm(prks.search_words(p.title || ' ' || p.quote))")

    def test_every_change_of_a_text_writes_its_folded_words(self) -> None:
        item = mark(contents="Ćilim")
        work_id = self.work("Book", item)
        self.assertEqual(self.old_rows(), [])
        self.run_marks()
        self.assertEqual(self.old_rows(), [])
        passage = self.capture(self.asset(work_id)["id"], annotation_id=item["id"], title="Žaba")
        self.assertEqual(self.old_rows(), [])
        self.ok("PATCH", f"/api/passages/{passage['id']}", {"title": "Šuma", "base_revision": 0})
        self.save(work_id, {**item, "contents": "Škola"})
        self.assertEqual(self.old_rows(), [])
        self.assertEqual(self.ids("?passages=1&q=skola"), [item["id"]])
        self.assertEqual(self.ids("?passages=1&q=suma"), [passage["id"]])

    def test_a_missing_or_old_row_hides_nothing_and_a_rebuild_writes_it(self) -> None:
        item = mark(contents="Ćilim")
        work_id = self.work("Book", item)
        passage = self.capture(self.asset(work_id)["id"], annotation_id=item["id"], title="Žaba")
        self.sql("DELETE FROM derived.annotation_search")
        self.sql("UPDATE derived.passage_search SET words = 'old', source = ''")
        self.assertEqual(self.ids("?passages=1&q=cilim"), [item["id"]])
        self.assertEqual(self.ids("?passages=1&q=zaba"), [passage["id"]])
        self.sql("UPDATE derived.passage_search SET words = 'folded otherwise', "
                 "source = sha256(convert_to('Žaba ' || (SELECT quote FROM prks.passages), 'UTF8'))")
        self.command(lambda scope: rebuild.enqueue(scope, ("text",)))
        self.run_marks(lambda registry: rebuild.attach(registry, self.objects))
        self.assertEqual(self.old_rows(), [])

    def test_two_titles_of_one_file_are_saved_at_the_same_time_without_its_words(self) -> None:
        asset_id = self.asset(self.work("Mine", mark(contents="note")))["id"]
        ids = [self.capture(asset_id)["id"] for _ in range(2)]
        self.sql("DELETE FROM derived.passage_search")
        both = threading.Barrier(2, timeout=10)
        real = passages.set_title

        def together(*args: Any) -> None:
            both.wait()
            real(*args)

        def save(passage_id: str) -> str:
            return str(library_command(self.db, self.ctx, Capability.EDIT_LIBRARY, lambda scope: passages.update(
                scope, passage_id, 0, {"title": "Šuma " + passage_id}))["title"])

        with mock.patch.object(passages, "set_title", together), ThreadPoolExecutor(2) as pool:
            titles = list(pool.map(lambda run: run[0].run(save, run[1]),
                                   [(contextvars.copy_context(), each) for each in ids]))
        self.assertEqual(titles, ["Šuma " + each for each in ids])
        self.assertCountEqual(self.ids("?passages=1&q=suma"), ids)

    def test_another_library_does_not_write_the_words(self) -> None:
        asset_id = self.asset(self.work("Mine", mark(contents="secret")))["id"]
        self.capture(asset_id)
        self.sql("DELETE FROM derived.annotation_search")
        self.sql("DELETE FROM derived.passage_search")
        library_command(self.db, self.other_actor().context, Capability.EDIT_LIBRARY,
                        lambda scope: search_words.refresh(scope, [asset_id], again=True))
        self.assertEqual(len(self.old_rows()), 2)

    def test_a_row_of_another_library_is_not_replaced(self) -> None:
        asset_id = self.asset(self.work("Mine", mark(contents="secret")))["id"]
        self.capture(asset_id)
        # The key and the row security refuse this too; the statement does it by itself.
        with psycopg.connect(self.harness.fixture_conninfo(self.database_name)) as owner:
            owner.execute("ALTER TABLE derived.annotation_search DISABLE ROW LEVEL SECURITY,"
                          " DROP CONSTRAINT annotation_search_annotation_fkey")
            owner.execute("ALTER TABLE derived.passage_search DISABLE ROW LEVEL SECURITY,"
                          " DROP CONSTRAINT passage_search_passage_fkey")
            owner.execute("UPDATE derived.annotation_search SET library_id = 'other', words = 'theirs'")
            owner.execute("UPDATE derived.passage_search SET library_id = 'other', words = 'theirs'")
        self.command(lambda scope: search_words.refresh(scope, [asset_id], again=True))
        self.assertEqual([row["words"] for row in self.sql(
            "SELECT words FROM derived.annotation_search UNION ALL SELECT words FROM derived.passage_search")], ["theirs"] * 2)

    def test_a_page_the_file_no_longer_has_gets_no_number(self) -> None:
        item = mark(5)
        work_id = self.work("Book", item)
        annotation_commands.replace_pdf(self.db, self.ctx, self.objects, work_id, writing(pdf(2, native((0, "r", "", 1)))))
        self.command(lambda scope: page_labels.bytes_rewritten(scope, self.asset(work_id)["id"]))
        self.run_marks(lambda registry: page_labels.attach(registry, self.objects))
        [found] = self.list()["highlights"]
        self.assertEqual((found["page_index"], found["page_label"]), (5, ""))

    def test_a_meaning_and_a_scope_narrow_the_list(self) -> None:
        meant, plain, filed = mark(custom={"prksMeaning": "question"}), mark(), mark()
        first, second = self.work("First", meant, plain), self.work("Second", filed)
        folder = folder_commands.create(self.db, self.ctx, "Reading")
        self.ok("PATCH", f"/api/works/{second}", {"folder_id": folder})
        self.assertEqual(self.ids("?meaning=question"), [meant["id"]])
        self.assertEqual(self.ids(f"?folder_id={folder}"), [filed["id"]])
        self.assertEqual(self.ids(f"?work_id={second}&meaning=question"), [])
        self.assertEqual(self.ids("?work_id=W-MISSING"), [])
        self.assertEqual(sorted(self.ids(f"?work_id={first}")), sorted([meant["id"], plain["id"]]))

    def test_a_project_has_the_highlights_of_its_works_and_of_the_works_its_passages_quote(self) -> None:
        linked, quoted, other = mark(), mark(), mark()
        work_id = self.work("Linked", linked)
        quoted_work, _other = self.work("Quoted", quoted), self.work("Other", other)
        project = self.ok("POST", "/api/projects", {"title": "Qualia"}, 201)["id"]
        passage = self.ok("POST", "/api/passages", self.body(self.asset(quoted_work)["id"]), 201)["id"]
        for kind, target in (("work", work_id), ("passage", passage)):
            self.ok("POST", f"/api/projects/{project}/links", {"target": {"type": kind, "id": target}}, 201)
        self.assertEqual(self.ids(f"?project_id={project}"), [linked["id"], quoted["id"]])

    def test_a_filter_that_cannot_be_read_is_refused(self) -> None:
        for query in ("?work_id=a&folder_id=b", "?limit=0", "?limit=201", "?limit=x", "?offset=-1", "?offset=%C2%B2",
                      "?offset=9999999999", "?meaning=%00", "?q=%00", "?passages=2"):
            with self.subTest(query=query):
                self.refused(400, "INVALID_FILTER", "GET", f"/api/highlights{query}")
        self.refused(400, "QUERY_TOO_LONG", "GET", "/api/highlights?q=" + "a" * 501)

    def test_another_library_shows_none_of_them(self) -> None:
        item = mark(contents="secret")
        work_id = self.work("Mine", item)
        self.run_marks()
        project = self.ok("POST", "/api/projects", {"title": "Mine"}, 201)["id"]
        self.ok("POST", f"/api/projects/{project}/links", {"target": {"type": "work", "id": work_id}}, 201)
        other = self.other_actor().context
        for where in (None, ("work_id", work_id), ("project_id", project)):
            for q in ("", "secret"):
                with self.subTest(where=where, q=q):
                    self.assertEqual(highlights.highlights(self.db, other, where=where, q=q),
                                     {"total": 0, "highlights": [], "works": []})
        self.assertEqual(self.ids(), [item["id"]])

    def test_each_library_has_its_own_revisions(self) -> None:
        item = mark(contents="first")
        mine = self.work("Mine", item)
        other = self.other_actor().context
        theirs = works_fixtures.add_work_with_pdf(
            self.db, other, self.storage, "book.pdf", lambda sink: sink.write(pdf(7, text="page")), title="Theirs")
        for contents in ("first", "second", "third"):
            annotation_commands.save(self.db, other, theirs, json.dumps([{**item, "contents": contents}]))

        def rows(ctx: Any) -> list[tuple[str, str, int]]:
            return [(row["work_id"], row["comment"], row["revision"])
                    for row in highlights.highlights(self.db, ctx)["highlights"]]

        self.assertEqual((rows(self.ctx), rows(other)), ([(mine, "first", 0)], [(theirs, "third", 2)]))

    def test_another_library_neither_queues_nor_writes_a_read(self) -> None:
        work_id = self.work("Mine", mark())
        asset_id = self.asset(work_id)["id"]
        sha256 = self.ingested(asset_id)
        self.sql("DELETE FROM prks.jobs")
        other = self.other_actor().context
        library_command(self.db, other, Capability.EDIT_LIBRARY,
                        lambda scope: marked_text.queue_unread(scope, asset_id))
        self.assertEqual(self.queued_reads(), 0)
        [row] = self.sql("SELECT id, page_index, geometry->'segmentRects' AS segments FROM prks.annotations")
        written = library_command(self.db, other, Capability.EDIT_LIBRARY, lambda scope: marked_text._write(
            scope, asset_id, sha256, [{**row, "marked_text": "stolen"}]))
        self.assertEqual(written, 0)

    def test_another_library_does_not_reset_a_failed_read(self) -> None:
        item = mark()
        work_id = self.work("Mine", item)
        self.fails = PDFTextExtractionError("extraction_timeout")
        self.run_marks()
        asset_id = self.asset(work_id)["id"]
        reset = library_command(self.db, self.other_actor().context, Capability.EDIT_LIBRARY, lambda scope: scope.execute(
            marked_text._FAILED_AGAIN, {"asset_id": asset_id}).rowcount)
        self.assertEqual((reset, self.texts(work_id)), (0, {item["id"]: ("", "failed")}))

    def test_another_library_never_opens_the_file(self) -> None:
        item = mark()
        work_id = self.work("Mine", item)
        asset_id = self.asset(work_id)["id"]
        self.sql("DELETE FROM prks.jobs")
        library_command(self.db, self.other_actor().context, Capability.EDIT_LIBRARY, lambda scope: (
            queue.enqueue_library_job(scope, marked_text.KIND, {"asset_id": asset_id}),
            rebuild.enqueue(scope, ("text",))))
        opened: list[str] = []

        def attach(registry: HandlerRegistry) -> None:
            rebuild.attach(registry, self.objects).marks_reader = lambda path, marks: opened.append(path) or []

        self.assertEqual(self.run_marks(attach), [Outcome.SUCCEEDED, Outcome.SUCCEEDED])
        self.assertEqual((self.reads, opened, self.texts(work_id)), ([], [], {item["id"]: ("", "unread")}))
