"""What a queued PDF says about itself, on its item and in its draft (#2246; ``processing.pdf_facts``)."""

from __future__ import annotations

import tempfile
from typing import Any, Optional
from unittest import mock

import psycopg
from psycopg.rows import dict_row

from backend.db.database import Isolation, Transaction
from backend.domain.organization import folder_commands
from backend.domain.processing import commands, facts, items
from backend.jobs import queue
from backend.jobs.handlers import REGISTRY
from backend.jobs.runner import Outcome, run_job
from backend.pdf import pdf_facts
from backend.runtime.restricted_process import ProcessingUnavailable
from tests.narrowing import require
from tests.pg.jobs_fixtures import LEASE
from tests.pg.test_processing_queue import QueueTestCase
from tests.test_pdf_facts import pdf_file

FOUND = pdf_facts.PdfFacts("read", 4, "The Structure of Attention", "Jane Okafor", "2019", "10.1000/x", "Abstract", True)


class PdfFactsTests(QueueTestCase):
    def run_jobs(self, found: Any = FOUND) -> list[Outcome]:
        registry = REGISTRY.copy()
        facts.attach(registry, self.objects)
        outcomes = []
        with mock.patch.object(pdf_facts, "read", side_effect=[found] * 9):
            while (job := queue.claim(self.db, "test-worker", lease=LEASE)) is not None:
                outcome = run_job(self.db, job, registry=registry, lease=LEASE)
                if job.kind == facts.KIND:
                    outcomes.append(outcome)
        return outcomes

    def draft(self, item_id: str) -> dict[str, Any]:
        return require(self.get(item_id))["draft"]

    def test_an_upload_is_read_once_and_fills_the_empty_draft(self) -> None:
        item = self.ready()
        self.assertIsNone(item["pdf"])
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        found = require(self.get(item["id"]))
        self.assertEqual(found["pdf"], FOUND.as_dict())
        self.assertEqual({name: found["draft"][name] for name in ("title", "author_text", "year", "doi")},
                         {"title": "The Structure of Attention", "author_text": "Jane Okafor", "year": "2019",
                          "doi": "10.1000/x"})
        self.assertEqual(found["revision"], 0)
        self.assertFalse(self.serializable(lambda scope: facts.store(scope, item["id"], pdf_facts.PdfFacts())))
        self.assertEqual(self.import_(item["id"]).title, "The Structure of Attention")

    def test_a_folder_from_the_upload_does_not_stop_the_fill(self) -> None:
        folder = folder_commands.create(self.db, self.ctx, "Harbour")
        item = self.ready(folder_id=folder)
        self.run_jobs()
        draft = self.draft(item["id"])
        self.assertEqual((draft["title"], draft["target_folder_id"]), ("The Structure of Attention", folder))

    def test_an_edited_draft_keeps_every_field(self) -> None:
        item = self.ready()
        self.edit(item["id"], 0, {"title": "Mine", "author_text": ""})
        self.run_jobs()
        found = require(self.get(item["id"]))
        self.assertEqual(found["pdf"]["author_text"], "Jane Okafor")
        self.assertEqual((found["draft"]["title"], found["draft"]["author_text"], found["draft"]["year"]),
                         ("Mine", "", ""))

    def test_a_page_painted_before_the_read_still_saves(self) -> None:
        item = self.ready()
        self.run_jobs()
        self.edit(item["id"], item["revision"], {"title": "Typed", "author_text": "", "year": "", "doi": ""})
        draft = self.draft(item["id"])
        self.assertEqual((draft["title"], draft["author_text"], draft["year"], draft["doi"]), ("Typed", "", "", ""))

    def test_a_removed_or_imported_item_is_left_alone(self) -> None:
        removed, imported = self.ready(), self.ready()
        self.delete(removed["id"])
        self.import_(imported["id"])
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED, Outcome.SUCCEEDED])
        self.assertIsNone(self.row(removed["id"])["pdf_facts"])
        self.assertIsNone(self.row(imported["id"])["pdf_facts"])

    def test_a_marker_keeps_nothing_of_the_pdf(self) -> None:
        removed, imported = self.ready(), self.ready()
        self.run_jobs()
        self.assertIsNotNone(self.row(removed["id"])["pdf_facts"])
        self.delete(removed["id"])
        self.import_(imported["id"])
        self.assertEqual([self.row(one["id"])["pdf_facts"] for one in (removed, imported)], [None, None])

    def test_a_file_nobody_can_read_stays_in_the_queue(self) -> None:
        item = self.ready()
        self.run_jobs(pdf_facts.PdfFacts("protected"))
        found = require(self.get(item["id"]))
        self.assertEqual((found["pdf"]["state"], found["draft"]["title"]), ("protected", ""))

    def test_a_host_that_cannot_read_records_nothing(self) -> None:
        item = self.ready()
        self.assertNotIn(Outcome.SUCCEEDED, self.run_jobs(ProcessingUnavailable()))
        self.assertIsNone(require(self.get(item["id"]))["pdf"])

    def test_the_real_reader_reads_the_stored_object(self) -> None:
        with tempfile.TemporaryDirectory() as folder, \
                open(pdf_file(folder, info={"title": "Being and Attention"}), "rb") as handle:
            item = self.ready(handle.read())
        self.assertEqual(facts.run(self.serializable, self.objects, item["id"]), "read")
        self.assertEqual(self.draft(item["id"])["title"], "Being and Attention")

    def test_another_library_neither_reads_nor_writes_it(self) -> None:
        item = self.ready()
        other: Optional[Any] = self.other_actor().context
        self.assertFalse(self.serializable(lambda scope: facts.store(scope, item["id"], FOUND), other))
        self.serializable(lambda scope: scope.execute(facts._FILL_SQL, {
            "item_id": item["id"], "title": "x", "author_text": "x", "year": "1", "doi": "x", "isbn": "x", "publisher": "x"}), other)
        with mock.patch.object(pdf_facts, "read", return_value=FOUND) as reader:
            self.assertEqual(facts.run(lambda fn: self.serializable(fn, other), self.objects, item["id"]), "nothing")
        reader.assert_not_called()
        self.assertEqual((self.row(item["id"])["pdf_facts"], self.draft(item["id"])["title"]), (None, ""))

    def test_a_restore_reads_the_items_of_its_library_only(self) -> None:
        mine, other = self.ready(), self.other_actor().context
        theirs = self.ready(ctx=other)
        library_id = require(self.ctx.library_id)
        conninfo = self.harness.fixture_conninfo(self.database_name)
        with psycopg.Connection[dict[str, Any]].connect(conninfo, row_factory=dict_row) as conn:
            conn.execute("DELETE FROM prks.jobs")
            epoch = conn.execute("SELECT epoch FROM prks.libraries WHERE id = %s",
                                 (library_id,)).fetchone()
            tx = Transaction(conn, isolation=Isolation.SERIALIZABLE, read_only=False, attempt=1)
            facts.enqueue_for_host(tx, library_id, int(require(epoch)["epoch"]))
            tx.close()
            asked = conn.execute("SELECT library_id, payload FROM prks.jobs WHERE kind = %s", (facts.KIND,)).fetchall()
        self.assertEqual([(row["library_id"], row["payload"]["item_id"]) for row in asked],
                         [(library_id, mine["id"])])
        self.assertIsNone(self.get(theirs["id"]))

    def test_another_library_cannot_remove_or_import_an_item_with_facts(self) -> None:
        item = self.ready()
        self.run_jobs()
        before = self.row(item["id"])
        self.assertIsNotNone(before["pdf_facts"])
        other = self.other_actor().context
        for revision in (None, before["revision"], before["revision"] + 1):
            with self.subTest(revision=revision):
                refused = self.assert_refused(
                    items.NOT_FOUND, lambda: commands.delete(self.db, other, item["id"], revision))  # noqa: B023
                self.assertIsNone(refused.item)
        self.assert_refused(items.NOT_FOUND, lambda: self.import_(item["id"], ctx=other))
        self.assertEqual(self.row(item["id"]), before)
